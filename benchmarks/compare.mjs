import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const { values: args } = parseArgs({ options: {
  candidate: { type: 'string', default: '.' }, baseline: { type: 'string', default: 'ece41a4' },
  'baseline-repo': { type: 'string' }, 'sqlite-queue-trace': { type: 'boolean' }, 'launch-timing': { type: 'boolean' },
  rows: { type: 'string', default: '1000,100000' }, profiles: { type: 'string', default: 'spread,skew' },
  books: { type: 'string', default: '32' }, samples: { type: 'string', default: '20' },
  restarts: { type: 'string', default: '5' }, 'source-books': { type: 'string', default: '24' },
  'sources-per-book': { type: 'string', default: '8' }, 'sqlite-flag': { type: 'boolean' },
  variants: { type: 'string', default: 'baseline,jsonl,sqlite' }, 'temp-root': { type: 'string', default: os.tmpdir() },
} })

function integer(value, name, minimum = 1) {
  const number = Number(value)
  assert.ok(Number.isSafeInteger(number) && number >= minimum, `Invalid ${name}: ${value}`)
  return number
}

const sizes = args.rows.split(',').map(value => integer(value, 'rows'))
const profiles = args.profiles.split(',')
assert.ok(profiles.every(profile => ['spread', 'skew'].includes(profile)), 'Profiles must be spread,skew')
const variants = args.variants.split(',')
assert.ok(variants.every(variant => ['baseline', 'jsonl', 'sqlite'].includes(variant)), 'Variants must be baseline,jsonl,sqlite')
assert.ok(!args['sqlite-queue-trace'] || variants.includes('sqlite'), '--sqlite-queue-trace requires the sqlite variant')
const bookCount = integer(args.books, 'books', 2)
const samples = integer(args.samples, 'samples')
const starts = integer(args.restarts, 'restarts', 2)
const sourceBookCounts = args['source-books'].split(',').map(value => integer(value, 'source-books', 0))
const sourcesPerBook = integer(args['sources-per-book'], 'sources-per-book', 0)
const nodeFlags = args['sqlite-flag'] ? ['--experimental-sqlite'] : []
const root = fs.mkdtempSync(path.join(path.resolve(args['temp-root']), 'coread-compare-'))
const token = 'synthetic-comparison-token'
const logs = ['annotations.jsonl', 'chat_input.jsonl', 'chat_output.jsonl']
const passage = '测试语料：他站在门口，并没有交出钥匙。'.repeat(4)
const modelReply = '这是一条合成回复。'
const traceModule = fileURLToPath(new URL('./sqlite-queue-trace.mjs', import.meta.url))
const round = number => Number(number.toFixed(3))
// Use one host monotonic clock for parent samples and child trace events.
const timeOrigin = Number(process.hrtime.bigint()) / 1e6
const now = () => Number(process.hrtime.bigint()) / 1e6 - timeOrigin
const elapsed = start => now() - start

function digestCheckout(checkout) {
  const hash = createHash('sha256')
  function visit(directory) {
    for (const name of fs.readdirSync(path.join(checkout, directory)).sort()) {
      const relative = path.join(directory, name)
      const file = path.join(checkout, relative)
      if (fs.statSync(file).isDirectory()) visit(relative)
      else hash.update(relative).update('\0').update(fs.readFileSync(file)).update('\0')
    }
  }
  visit('')
  return hash.digest('hex')
}

function stageCandidate(source) {
  const checkout = path.join(root, 'candidate')
  for (const dir of ['agent', 'agent/scripts', 'receiver', 'receiver/scripts', 'shared']) {
    const from = path.join(source, dir)
    if (!fs.existsSync(from)) continue
    const to = path.join(checkout, dir)
    fs.mkdirSync(to, { recursive: true })
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const name = entry.name
      if (name === 'package.json' || name === 'AGENT.md' || name.endsWith('.js') && !name.endsWith('.test.js')) {
        fs.copyFileSync(path.join(from, name), path.join(to, name))
      }
    }
  }
  return checkout
}

function stageBaseline(source) {
  const git = (command, ...params) => execFileSync('git', ['-C', source, command, ...params])
  const ref = git('rev-parse', '--verify', `${args.baseline}^{commit}`).toString().trim()
  const files = git('ls-tree', '-r', '--name-only', ref, '--', 'agent', 'receiver', 'shared').toString().trim().split('\n')
    .filter(file => /^(?:agent|receiver|shared)\/(?:scripts\/)?(?:package\.json|AGENT\.md|[\w.-]+\.js)$/.test(file) && !file.endsWith('.test.js'))
  const checkout = path.join(root, 'baseline')
  fs.mkdirSync(checkout)
  execFileSync('tar', ['-xf', '-', '-C', checkout], { input: git('archive', ref, '--', ...files) })
  return { checkout, ref }
}

function seed(directory, count, profile, sourceBooks) {
  const inbox = path.join(directory, 'inbox')
  fs.mkdirSync(inbox, { recursive: true, mode: 0o700 })
  const hot = profile === 'skew' ? Math.round(count * 0.95) : 0
  const sizes = []
  const bookRows = Array(bookCount).fill(0)
  for (const [stream, name] of logs.entries()) {
    const file = path.join(inbox, name)
    const fd = fs.openSync(file, 'wx', 0o600)
    try {
      let batch = ''
      for (let i = 0; i < count; i++) {
        // Interleave the cold books across the full history rather than place them in one time range.
        const cold = Math.floor((i + 1) * (count - hot) / count)
        const book = profile === 'spread' ? i % bookCount : cold === Math.floor(i * (count - hot) / count) ? 0 : 1 + (cold - 1) % (bookCount - 1)
        if (stream === 0) bookRows[book]++
        const row = { bookId: `book-${book}`, bookTitle: `测试书 ${book}`, chapter: '第一章', chapterUid: '1', characterId: 'default' }
        if (stream === 0) Object.assign(row, { id: `share-${i}`, selectedText: passage, userNote: '合成批注', receivedAt: i + 1 })
        if (stream === 1) Object.assign(row, { id: `chat-${i}`, role: 'user', content: passage, timestamp: i + 1 })
        if (stream === 2) Object.assign(row, { requestId: `chat:chat-${i}`, role: 'assistant', characterName: '共读搭子', content: passage, timestamp: i + 1 })
        batch += JSON.stringify(row) + '\n'
        if (batch.length >= 256 * 1024) {
          fs.writeFileSync(fd, batch)
          batch = ''
        }
      }
      fs.writeFileSync(fd, batch)
    } finally { fs.closeSync(fd) }
    sizes.push(fs.statSync(file).size)
  }
  for (const file of ['.agent_cursor', '.chat_input_cursor']) fs.writeFileSync(path.join(inbox, file), String(count))
  const sources = Array.from({ length: sourcesPerBook }, (_, index) =>
    JSON.stringify({ takeaway: `钥匙与门口的合成摘记 ${index}`, timestamp: index + 1 })).join('\n')
  for (let i = 0; i < sourceBooks; i++) {
    const book = path.join(directory, 'books', `source-${String(i).padStart(5, '0')}`)
    fs.mkdirSync(book, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(book, 'discussions.jsonl'), sources ? sources + '\n' : '')
  }
  return { rowsPerStream: count, bytesPerStream: Object.fromEntries(logs.map((name, i) => [name, sizes[i]])),
    bookRowsPerStream: bookRows, sourceBooks, sourcesPerBook, takeawayRows: sourceBooks * sourcesPerBook }
}

function childEnvironment(directory, variant, extra = {}) {
  return { COREAD_DATA_DIR: directory, COREAD_PORT: '0', COREAD_AUTH_TOKEN: token,
    COREAD_STORAGE: variant === 'sqlite' ? 'sqlite' : 'jsonl', ...extra }
}

function launch(checkout, script, env, readyPattern, flags = []) {
  const start = now()
  const child = spawn(process.execPath, [...flags, script], { cwd: checkout, env, stdio: ['ignore', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })
  let stop
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out starting ${script}`)), 15000)
    lines.on('line', line => {
      const match = line.match(readyPattern)
      if (match) {
        clearTimeout(timer)
        resolve({ line: match[0], start, ms: elapsed(start) })
      }
    })
    exit.then(result => reject(new Error(`${script} exited: ${JSON.stringify(result)}`)), reject).finally(() => clearTimeout(timer))
  })
  return { pid: child.pid, ready, stop() {
    if (stop) return stop
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
    return (stop = exit.finally(() => clearTimeout(timer)))
  } }
}

function rss(pid) {
  try {
    const kib = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim())
    return kib > 0 ? round(kib / 1024) : null
  } catch { return null }
}

function httpClient(origin) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  function request(route, body) {
    const data = body && JSON.stringify(body)
    const start = now()
    return new Promise((resolve, reject) => {
      const req = http.request(origin + route, { agent, method: data ? 'POST' : 'GET', headers: {
        'X-CoRead-Token': token, 'X-CoRead-Client': 'extension',
        ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
      } }, response => {
        const chunks = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('error', reject)
        response.on('end', () => {
          try {
            assert.equal(response.statusCode, 200, route)
            const buffer = Buffer.concat(chunks)
            const result = JSON.parse(buffer)
            const end = now()
            resolve({ ms: end - start, start, end, bytes: buffer.length, result })
          } catch (error) { reject(error) }
        })
      })
      req.setTimeout(10000, () => req.destroy(new Error(`Request timed out: ${route}`)))
      req.on('error', reject)
      req.end(data)
    })
  }
  return {
    request, state: (book, revision) => request(`/state?bookId=book-${book}${revision === undefined ? '' : `&historyRevision=${encodeURIComponent(revision)}`}`),
    close: () => agent.destroy(),
  }
}

function metrics() {
  const paths = {}
  return { paths, add(name, sample) { (paths[name] ??= []).push(sample) } }
}

function summarize(paths) {
  return Object.fromEntries(Object.entries(paths).map(([name, values]) => {
    const series = {}
    for (const field of ['ms', 'bytes', 'rssMiB']) {
      const sorted = values.map(value => value[field]).filter(Number.isFinite).sort((a, b) => a - b)
      if (!sorted.length) continue
      const quantile = p => sorted[Math.ceil(sorted.length * p) - 1]
      series[field] = { n: sorted.length, median: quantile(0.5), p95: quantile(0.95), min: sorted[0], max: sorted.at(-1) }
    }
    return [name, { ...series, samples: values }]
  }))
}

function summarizeTrace(posts, events) {
  const stats = metrics()
  const wakes = {}
  for (const { label, postStart, postAck, mockReceipt } of posts) {
    const end = Math.max(postAck, mockReceipt)
    const during = events.filter(event => event.ms >= postStart && event.ms - event.durationMs <= end)
    const find = (name, test) => during.find(event => event.name === name && test(event))
    const begin = find('writeBegin', event => event.role === 'receiver')
    const commit = find('writeCommit', event => event.role === 'receiver')
    const head = find('queueHeads', event => event.hit)
    const fetch = find('fetchStart', () => true)
    const missing = Object.entries({ begin, commit, head, fetch }).filter(([, event]) => !event).map(([name]) => name)
    assert.equal(missing.length, 0, `Missing SQLite trace events for ${label}: ${missing.join(', ')}`)
    wakes[label] ??= {}
    wakes[label][head.wake] = (wakes[label][head.wake] ?? 0) + 1
    for (const [suffix, ms] of Object.entries({
      PostToWriteBegin: begin.ms - postStart,
      WriteBegin: begin.durationMs,
      WriteCommit: commit.durationMs,
      WriteTxn: commit.ms - (begin.ms - begin.durationMs),
      CommitToAck: postAck - commit.ms,
      CommitToHead: head.ms - commit.ms,
      HeadQuery: head.durationMs,
      HeadToFetch: fetch.ms - fetch.durationMs - head.ms,
      FetchToReceipt: mockReceipt - (fetch.ms - fetch.durationMs),
    })) stats.add(`${label}${suffix}`, { ms: round(ms) })
    for (const event of during) {
      if (event.name === 'writeStatement' && event.role === 'receiver') {
        stats.add(`${label}:${event.statement}`, { ms: round(event.durationMs) })
      }
    }
  }
  return { wakes, paths: summarize(stats.paths) }
}

const measure = ({ ms, bytes }) => ({ ms: round(ms), bytes })
const messagesHash = messages => createHash('sha256').update(JSON.stringify(messages)).digest('hex')
const chat = (id, book) => ({ id, bookId: `book-${book}`, bookTitle: `测试书 ${book}`, chapter: '第一章', chapterUid: '1', content: id })

function checkSeededHistory(known, book, state) {
  const hash = messagesHash(state.result.messages)
  known[book] ??= hash
  assert.equal(hash, known[book], `Visible seeded history for book ${book} differs across variants or receiver restarts`)
}

async function historyRun(startReceiver, stats, known) {
  let server, client
  try {
    for (let start = 0; start < starts; start++) {
      await server?.stop()
      client?.close()
      server = startReceiver()
      const { line: origin, start: launched, ms } = await server.ready
      client = httpClient(origin)
      const readyRss = args['launch-timing'] ? {} : { rssMiB: rss(server.pid) }
      stats.add(start ? 'receiverRestart' : 'receiverStart', { ms: round(ms), ...readyRss })
      // Establish the same authenticated TCP connection without reading any history.
      stats.add('firstSettings', measure(await client.request('/settings')))
      const first = await client.state(0)
      checkSeededHistory(known, 0, first)
      stats.add(start ? 'stateFirstAfterRestart' : 'stateFirst', { ...measure(first), rssMiB: rss(server.pid) })
      if (args['launch-timing']) {
        stats.add(start ? 'receiverRestartToFirstState' : 'receiverStartToFirstState', { ms: round(first.end - launched) })
      }
    }

    const full = await client.state(0, 'initial')
    const revision = full.result.historyRevision ?? 'initial'
    for (let i = 0; i < samples; i++) {
      stats.add('stateWarmFull', measure(await client.state(0)))
      const state = await client.state(0, revision)
      const unchanged = state.result.historyUnchanged === true
      assert.equal(unchanged, full.result.historyRevision !== undefined)
      if (unchanged) assert.equal(state.result.messages, undefined)
      stats.add('stateWarmConditional', { ...measure(state), unchanged })
      stats.add('settingsWarm', measure(await client.request('/settings')))
    }
    for (let i = 0; i < samples; i++) {
      for (const book of [1 + i % (bookCount - 1), 0]) {
        const state = await client.state(book)
        checkSeededHistory(known, book, state)
        stats.add(book ? 'stateSwitchOther' : 'stateSwitchHot', measure(state))
      }
    }
    for (let i = 0; i < samples; i++) {
      const row = chat(`history-${i}`, 0)
      stats.add(i ? 'chatPostWarm' : 'chatPostFirst', measure(await client.request('/chat', row)))
      stats.add('chatPostDuplicate', measure(await client.request('/chat', row)))
      const state = await client.state(0, revision)
      assert.equal(state.result.messages.filter(message => message.requestId === `chat:${row.id}`).length, 1)
      stats.add('stateAfterVisiblePost', measure(state))
    }
    const before = await client.state(0, 'initial')
    assert.equal((await client.request('/chat', chat('other-book-change', 1))).result.ok, true)
    const after = await client.state(0, before.result.historyRevision ?? 'initial')
    if (!after.result.historyUnchanged) assert.deepEqual(after.result.messages, before.result.messages)
    stats.add('stateAfterOtherBookPost', { ...measure(after), unchanged: after.result.historyUnchanged === true })
    stats.add('receiverEndRss', { rssMiB: rss(server.pid) })
  } finally {
    client?.close()
    await server?.stop()
  }
}

async function queueRun(startReceiver, checkout, env, flags, stats, count, directory, variant, trace) {
  let receipt, server, worker, client
  const model = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const time = now()
    const body = JSON.parse(Buffer.concat(chunks))
    receipt?.({ time, content: body.messages.at(-1).content })
    response.end(JSON.stringify({ choices: [{ message: { content: modelReply } }] }))
  })
  await new Promise((resolve, reject) => { model.once('error', reject); model.listen(0, '127.0.0.1', resolve) })
  const checks = { chat: count, annotation: count }
  async function measureQueue(kind, id, label) {
    const row = chat(id, 0)
    if (kind === 'annotation') row.selectedText = `钥匙 ${id}`
    const landed = Promise.withResolvers()
    receipt = landed.resolve
    const timer = setTimeout(() => landed.reject(new Error('Timed out waiting for mock provider receipt')), 15000)
    try {
      const [post, event] = await Promise.all([client.request(`/${kind}`, row), landed.promise])
      assert.ok(event.content.includes(id), 'Mock provider received a different queue entry')
      stats.add(label, { ms: round(event.time - post.start) })
      stats.add(`${label}AfterAck`, { ms: round(event.time - post.end) })
      stats.add(`${label}PostAck`, measure(post))
      let visible
      for (;;) {
        const state = await client.state(0)
        if (state.result.agent === 'ready' && state.result.messages.some(message => message.role === 'assistant' &&
          message.requestId === `${kind}:${id}` && message.content === modelReply)) {
          visible = state.end
          stats.add(`${label}Visible`, { ms: round(visible - post.start) })
          break
        }
        assert.ok(elapsed(post.start) < 15000, 'Queue result did not become visible')
        await delay(10)
      }
      if (variant !== 'sqlite') {
        const cursor = kind === 'chat' ? '.chat_input_cursor' : '.agent_cursor'
        assert.equal(Number(fs.readFileSync(path.join(directory, 'inbox', cursor), 'utf8')), ++checks[kind])
      }
      if (trace) trace.posts.push({ label, postStart: post.start, postAck: post.end, mockReceipt: event.time })
      return { received: event.time, visible }
    } finally { clearTimeout(timer); receipt = undefined }
  }
  try {
    server = startReceiver()
    client = httpClient((await server.ready).line)
    // The queue metric includes the receiver's first chat lookup, but not a cold TCP connection.
    await client.request('/settings')
    for (let start = 0; start < starts; start++) {
      await worker?.stop()
      worker = launch(checkout, 'agent/index.js', { ...env, ...trace?.env(`agent-${start}`), COREAD_PROVIDER: 'custom', COREAD_API_KEY: 'fixture',
        COREAD_API_BASE: `http://127.0.0.1:${model.address().port}/v1`, COREAD_API_PATH: '/chat/completions', COREAD_MODEL: 'synthetic' }, /共读助手已启动/, flags)
      const { start: launched, ms } = await worker.ready
      const readyRss = args['launch-timing'] ? {} : { rssMiB: rss(worker.pid) }
      stats.add(start ? 'agentRestart' : 'agentStart', { ms: round(ms), ...readyRss })
      const { received, visible } = await measureQueue('chat', `queue-first-${start}`, start ? 'queueChatAfterRestart' : 'queueChatFirst')
      if (args['launch-timing']) {
        const prefix = start ? 'agentRestart' : 'agentStart'
        stats.add(`${prefix}ToFirstChatReceipt`, { ms: round(received - launched) })
        stats.add(`${prefix}ToFirstChatVisible`, { ms: round(visible - launched) })
      }
      await measureQueue('annotation', `queue-share-first-${start}`, start ? 'queueAnnotationAfterRestart' : 'queueAnnotationFirst')
    }
    for (let i = 0; i < samples; i++) {
      // Wait at distinct, deterministic offsets so polling is not tested only at one phase.
      await delay((i * 37) % 100)
      await measureQueue('chat', `queue-warm-${i}`, 'queueChatWarm')
      await measureQueue('annotation', `queue-share-warm-${i}`, 'queueAnnotationWarm')
    }
    stats.add('queueAgentEndRss', { rssMiB: rss(worker.pid) })
    stats.add('queueReceiverEndRss', { rssMiB: rss(server.pid) })
  } finally {
    client?.close()
    await worker?.stop()
    await server?.stop()
    model.closeAllConnections()
    await new Promise(resolve => model.close(resolve))
  }
}

async function run(checkout, seedDirectory, variant, corpus, known) {
  const stats = metrics()
  const count = corpus.rowsPerStream
  let traceResults
  for (const phase of ['history', 'queue']) {
    const directory = path.join(root, `data-${variant}-${phase}`)
    fs.cpSync(seedDirectory, directory, { recursive: true })
    try {
      const env = childEnvironment(directory, variant)
      const flags = variant === 'sqlite' ? [...nodeFlags] : []
      if (variant === 'sqlite') {
        const start = now()
        const output = execFileSync(process.execPath, [...flags, 'receiver/scripts/storage.js', 'import'], { cwd: checkout, env, encoding: 'utf8' })
        const imported = JSON.parse(output)
        assert.deepEqual(imported.rows, { annotation: count, chat: count, reply: count })
        assert.equal(imported.takeaways, corpus.takeawayRows)
        stats.add(`${phase}OfflineImport`, { ms: round(elapsed(start)), bytes: fs.statSync(path.join(directory, 'inbox', 'conversation.sqlite')).size })
      }
      let trace
      if (variant === 'sqlite' && phase === 'queue' && args['sqlite-queue-trace']) {
        flags.push('--import', traceModule)
        trace = {
          posts: [],
          env: role => ({ COREAD_BENCH_TRACE: path.join(directory, `${role}.json`), COREAD_BENCH_ROLE: role }),
        }
      }
      const startReceiver = () => launch(checkout, 'receiver/index.js', { ...env, ...trace?.env('receiver') }, /http:\/\/127\.0\.0\.1:\d+/, flags)
      if (phase === 'history') await historyRun(startReceiver, stats, known)
      else await queueRun(startReceiver, checkout, env, flags, stats, count, directory, variant, trace)
      if (trace) {
        const roles = ['receiver', ...Array.from({ length: starts }, (_, i) => `agent-${i}`)]
        const events = roles.flatMap(role => JSON.parse(fs.readFileSync(trace.env(role).COREAD_BENCH_TRACE))
          .map(event => ({ ...event, role, ms: event.ms - timeOrigin })))
          .sort((left, right) => left.ms - right.ms)
        traceResults = { sqliteQueueTrace: { ...summarizeTrace(trace.posts, events), events } }
      }
    } finally { fs.rmSync(directory, { recursive: true, force: true }) }
  }
  return { ...summarize(stats.paths), ...traceResults }
}

try {
  const candidateDir = path.resolve(args.candidate)
  const candidate = variants.some(variant => variant !== 'baseline') && stageCandidate(candidateDir)
  const baseline = variants.includes('baseline') && stageBaseline(path.resolve(args['baseline-repo'] ?? candidateDir))
  const report = { schema: 1, argv: process.argv.slice(2), settings: args,
    environment: { node: process.version, platform: process.platform, arch: process.arch, release: os.release(), cpu: os.cpus()[0]?.model },
    baselineRef: baseline ? baseline.ref : null, candidateSourceSha256: candidate ? digestCheckout(candidate) : null, cases: [] }
  for (const count of sizes) {
    for (const profile of profiles) {
      for (const sourceBooks of sourceBookCounts) {
        const directory = path.join(root, 'seed')
        const corpus = seed(directory, count, profile, sourceBooks)
        const result = { profile, corpus, variants: {} }
        const known = {}
        for (const variant of variants) {
          console.error(`Measuring ${variant}: ${count} rows/stream, ${profile}, ${sourceBooks} source books`)
          result.variants[variant] = await run(variant === 'baseline' ? baseline.checkout : candidate, directory, variant, corpus, known)
        }
        result.visibleHistorySha256ByBook = known
        report.cases.push(result)
        fs.rmSync(directory, { recursive: true, force: true })
      }
    }
  }
  console.log(JSON.stringify(report, null, 2))
} finally { fs.rmSync(root, { recursive: true, force: true }) }
