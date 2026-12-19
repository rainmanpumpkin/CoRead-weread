import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, cp, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { modelRoute } from './model-settings.js'
import { resolveConfig } from './model-client.js'

const agentPath = fileURLToPath(new URL('./index.js', import.meta.url))
const receiverPath = fileURLToPath(new URL('../receiver/index.js', import.meta.url))
const storagePath = fileURLToPath(new URL('../receiver/scripts/storage.js', import.meta.url))
const sqliteSupported = Boolean((await import('node:sqlite').catch(error => {
  if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error
}))?.StatementSync.prototype.iterate)
const now = Date.UTC(2026, 0, 1, 12)
const book = { bookId: 'fixture-book', bookTitle: '共读测试', chapter: '第一章' }
const streams = {
  annotation: { log: 'annotations.jsonl', cursor: '.agent_cursor' },
  chat: { log: 'chat_input.jsonl', cursor: '.chat_input_cursor' },
}
const replyFile = 'chat_output.jsonl'
const roster = {
  activeId: 'default', switchedAt: 0,
  profiles: [{ id: 'default', revision: 1, name: '已保存搭子', traits: '已保存的口吻' }],
}

// The real CLI reads its normal files and assembles real model requests. Only
// the transport and wall clock are replaced, so a test can hold each response.
const modelStub = `
  import { EventEmitter } from 'node:events'
  import fs from 'node:fs'
  let clock = ${now}
  Date.now = () => clock
  if (process.env.FIXTURE_WATCH_FAILURE) fs.watch = () => {
    const error = new Error('simulated watcher failure')
    if (process.env.FIXTURE_WATCH_FAILURE === 'startup') throw error
    const watcher = new EventEmitter()
    watcher.close = () => {}
    setImmediate(() => watcher.emit('error', error))
    return watcher
  }
  let nextId = 0
  const pending = new Map()
  globalThis.fetch = (_url, { body, signal }) => new Promise((resolve, reject) => {
    const id = nextId++
    const abort = () => {
      pending.delete(id)
      reject(signal.reason)
    }
    if (signal?.aborted) return abort()
    signal?.addEventListener('abort', abort, { once: true })
    pending.set(id, (content, status) => {
      signal?.removeEventListener('abort', abort)
      resolve(status ? Response.json({ error: { message: content } }, { status })
        : Response.json({ choices: [{ message: { content } }] }))
    })
    process.send({ type: 'request', id, payload: JSON.parse(body) })
  })
  process.on('message', ({ id, content, appends = [], advance, status }) => {
    const reply = pending.get(id)
    pending.delete(id)
    // Place a foreground append and a background response in the same turn,
    // so the file watcher cannot cancel the response before delivery.
    for (const { file, row } of appends) fs.appendFileSync(file, JSON.stringify(row) + '\\n')
    clock += advance ?? 0
    reply?.(content, status)
    // The in-memory body and the agent's synchronous publication run in the
    // promise chain before this turn. This is not a network timing assertion.
    setImmediate(() => process.send({ type: 'settled', id, delivered: Boolean(reply) }))
  })
`
const preload = `data:text/javascript,${encodeURIComponent(modelStub)}`

async function sandbox(t, { defaultData = false } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'coread-lifecycle-'))
  const inbox = path.join(dir, ...(defaultData ? ['receiver', 'inbox'] : ['inbox']))
  const file = name => path.join(inbox, name)
  const jsonl = rows => rows.map(row => JSON.stringify(row) + '\n').join('')
  const write = async (name, value) => {
    await writeFile(file(`${name}.fixture`), JSON.stringify(value))
    await rename(file(`${name}.fixture`), file(name))
  }
  const read = async name => {
    try { return await readFile(file(name), 'utf8') }
    catch (error) { if (error.code !== 'ENOENT') throw error; return '' }
  }
  const readRows = async name => (await read(name)).split('\n').filter(Boolean).map(line => JSON.parse(line))
  const agents = []
  t.after(async () => {
    await Promise.all(agents.map(agent => agent.stop('SIGKILL')))
    await rm(dir, { recursive: true, force: true })
  })
  await mkdir(file('character-jobs'), { recursive: true })
  let script = agentPath
  if (defaultData) {
    for (const folder of ['agent', 'shared']) {
      const source = path.resolve(path.dirname(agentPath), '..', folder)
      await cp(source, path.join(dir, folder), { recursive: true, filter: file => file === source || file === path.join(source, 'scripts') ||
        (file.endsWith('.js') && !file.endsWith('.test.js')) || file === path.join(source, 'package.json') })
    }
    script = path.join(dir, 'agent', 'index.js')
  } else {
    // A saved default profile prevents the CLI from reading checkout-local notes.
    await write('characters.json', roster)
  }

  const modelEnv = { COREAD_PROVIDER: 'ollama', COREAD_API_BASE: 'http://127.0.0.1:0/v1' }
  await write('model-route.json', { route: modelRoute(resolveConfig(modelEnv)).id })
  function start(env = {}) {
    const child = fork(script, [], {
      execArgv: ['--import', preload], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { COREAD_DATA_DIR: defaultData ? '' : dir, ...modelEnv, TZ: 'UTC', ...env },
    })
    const requests = []
    const settled = new Map()
    let stdout = '', stderr = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    child.on('message', message => {
      if (message.type === 'request') requests.push(message)
      if (message.type === 'settled') settled.set(message.id, message.delivered)
    })
    const exited = once(child, 'exit')
    const closed = once(child, 'close')
    async function stop(signal = 'SIGTERM') {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal)
      return exited
    }
    async function waitFor(description, observe) {
      const deadline = performance.now() + 3_000
      while (performance.now() < deadline) {
        const value = await observe()
        if (value !== undefined) return value
        if (child.exitCode !== null || child.signalCode !== null) break
        await pause(5)
      }
      assert.fail(`Did not observe ${description}; ${requests.length} model calls; agent stderr: ${stderr}`)
    }
    const agent = {
      requests, stop, waitFor, closed, exited,
      get stdout() { return stdout },
      get stderr() { return stderr },
      request: index => waitFor(`model request ${index + 1}`, () => requests[index]),
      async respond(request, content, changes = {}) {
        child.send({ id: request.id, content, ...changes })
        assert.equal(await waitFor(`model response ${request.id + 1} to settle`, () => settled.get(request.id)), true)
      },
    }
    agents.push(agent)
    return agent
  }

  return {
    dir, file, read, readRows, start, write,
    append: (kind, rows) => appendFile(file(streams[kind].log), jsonl(rows)),
  }
}

function queued(kind, timestamps, { offset = 0, legacy = -1 } = {}) {
  return timestamps.map((time, position) => {
    const index = offset + position
    const id = `${kind}-${index}`
    const marker = `⟦${id}⟧`
    const identity = index === legacy ? {} : { id }
    const row = kind === 'chat' ? { content: marker, timestamp: time }
      : { selectedText: marker, ...(index % 2 ? { receivedAt: 0, timestamp: time / 1000 } : { receivedAt: time, timestamp: 99 }) }
    return { time, marker, row: { ...book, ...identity, ...row }, requestId: `${kind}:${identity.id || `legacy-${index}`}` }
  })
}

// The oracle consumes FIFO heads, not a sorted union. It uses the fixture's
// intended millisecond values, independent of the production timestamp parser.
function mergeHeads(annotations, chats) {
  const pendingAnnotations = [...annotations]
  const pendingChats = [...chats]
  const result = []
  while (pendingAnnotations.length && pendingChats.length) {
    const first = pendingAnnotations[0].time <= pendingChats[0].time ? pendingAnnotations : pendingChats
    result.push(first.shift())
  }
  return result.concat(pendingAnnotations, pendingChats)
}

function seededTimes(seed) {
  let state = seed
  const next = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) >>> 16
  const times = () => Array.from({ length: 2 + next() % 4 }, () => 1000 + next() % 4)
  return [times(), times()]
}

async function answerInOrder(agent, order, { fail = '', beforeFirstReply } = {}) {
  for (const [index, entry] of order.entries()) {
    const request = await agent.request(index)
    const prompt = request.payload.messages.at(-1).content
    assert.equal(prompt.match(/⟦(?:annotation|chat)-\d+⟧/gu)?.at(-1), entry.marker, `model call ${index + 1}`)
    if (!index) await beforeFirstReply?.()
    await agent.respond(request, entry.requestId === fail ? '' : `回复 ${entry.marker}`)
  }
}

async function waitForCursors(fixture, agent, annotations, chats) {
  for (const [name, count] of [[streams.annotation.cursor, annotations], [streams.chat.cursor, chats]]) {
    await agent.waitFor(`${name} = ${count}`, async () => Number(await fixture.read(name)) === count || undefined)
  }
}

test('agent consumes only the two JSONL heads, choosing annotations on timestamp ties', { concurrency: 4 }, async t => {
  const cases = [
    ['out-of-order tail and tie', [[1004, 1001, 1003], [1003, 1004, 1000]]],
    ['ties including legacy timestamp fallback', [[1000, 1000], [1000, 1000]]],
    ['annotation stream only', [[1004, 1001], []]],
    ['chat stream only', [[], [1004, 1001]]],
    ...[1, 7, 17, 47, 113, 413, 1217, 8128].map(seed => [`seed ${seed}`, seededTimes(seed)]),
  ]
  await Promise.all(cases.map(([name, times]) => t.test(name, { timeout: 8_000 }, async child => {
    const fixture = await sandbox(child)
    const annotations = queued('annotation', times[0], { legacy: 1 })
    const chats = queued('chat', times[1], { legacy: 1 })
    await fixture.append('annotation', annotations.map(entry => entry.row))
    await fixture.append('chat', chats.map(entry => entry.row))
    const order = mergeHeads(annotations, chats)
    const agent = fixture.start()
    await answerInOrder(agent, order, { beforeFirstReply: async () => {
      assert.deepEqual(await fixture.readRows(replyFile), [])
      for (const { cursor } of Object.values(streams)) {
        assert.equal(Number(await fixture.read(cursor)), 0, 'cursor cannot advance while the first reply is pending')
      }
    } })
    await waitForCursors(fixture, agent, annotations.length, chats.length)
    const replies = await fixture.readRows(replyFile)
    assert.deepEqual(replies.map(row => row.requestId), order.map(entry => entry.requestId))
    assert.deepEqual(replies.map(row => row.content), order.map(entry => `回复 ${entry.marker}`))
    assert.equal(agent.requests.length, order.length)
  })))
})

test('a restart advances a missing or lagging JSONL cursor without repeating a published answer', { concurrency: 4 }, async t => {
  const cases = [
    { kind: 'annotation', prior: 0, legacy: true, error: false },
    { kind: 'chat', prior: 0, legacy: false, error: true },
    { kind: 'annotation', prior: 1, legacy: false, error: true },
    { kind: 'chat', prior: 1, legacy: true, error: false },
  ]
  await Promise.all(cases.map(({ kind, prior, legacy, error }) => t.test(
    `${kind}, prior=${prior}, legacy=${legacy}, error=${error}`, { timeout: 8_000 }, async child => {
      const fixture = await sandbox(child)
      const initial = queued(kind, prior ? [1000, 1001] : [1001], { legacy: legacy ? prior : -1 })
      await fixture.append(kind, initial.map(entry => entry.row))
      const published = initial.at(-1)
      const first = fixture.start()
      await answerInOrder(first, initial, { fail: error ? published.requestId : '' })
      await waitForCursors(fixture, first, kind === 'annotation' ? initial.length : 0, kind === 'chat' ? initial.length : 0)
      assert.deepEqual(await first.stop(), [0, null])
      const previous = await fixture.readRows(replyFile)
      assert.equal(previous.at(-1).requestId, published.requestId)
      assert.equal(previous.at(-1).kind, error ? 'error' : undefined)

      // Recreate exactly the persisted crash cut: one published request whose
      // cursor write did not happen. We don't rely on killing between syscalls.
      if (prior) await fixture.write(streams[kind].cursor, prior)
      else await rm(fixture.file(streams[kind].cursor))
      const annotations = queued('annotation', [2000], { offset: kind === 'annotation' ? initial.length : 0 })
      const chats = queued('chat', [2000], { offset: kind === 'chat' ? initial.length : 0 })
      await fixture.append('annotation', annotations.map(entry => entry.row))
      await fixture.append('chat', chats.map(entry => entry.row))
      const restarted = fixture.start()
      await answerInOrder(restarted, [annotations[0], chats[0]])
      await waitForCursors(fixture, restarted, 1 + (kind === 'annotation' ? initial.length : 0), 1 + (kind === 'chat' ? initial.length : 0))
      const replies = await fixture.readRows(replyFile)
      assert.deepEqual(replies.slice(0, previous.length), previous)
      assert.deepEqual(replies.slice(previous.length).map(row => row.requestId), [annotations[0].requestId, chats[0].requestId])
      assert.equal(restarted.requests.length, 2)
    },
  )))
})

test('a graceful shutdown during inference leaves both queue heads for the next agent', { timeout: 8_000 }, async t => {
  const fixture = await sandbox(t)
  const [annotation] = queued('annotation', [now])
  const [chat] = queued('chat', [now + 1])
  await fixture.append('annotation', [annotation.row])
  await fixture.append('chat', [chat.row])
  const interrupted = fixture.start()
  const held = await interrupted.request(0)
  assert.ok(held.payload.messages.at(-1).content.includes(annotation.marker))
  assert.equal(JSON.parse(await fixture.read('agent-status.json')).busy, true)
  assert.deepEqual(await interrupted.stop(), [0, null])
  await interrupted.closed
  assert.equal(await fixture.read('agent-status.json'), '')
  assert.equal(await fixture.read(streams.annotation.cursor), '')
  assert.equal(await fixture.read(streams.chat.cursor), '')
  assert.deepEqual(await fixture.readRows(replyFile), [])
  assert.equal(interrupted.requests.length, 1)

  const restarted = fixture.start()
  await answerInOrder(restarted, [annotation, chat])
  await waitForCursors(fixture, restarted, 1, 1)
  assert.deepEqual((await fixture.readRows(replyFile)).map(({ requestId, content }) => [requestId, content]),
    [annotation, chat].map(({ requestId, marker }) => [requestId, `回复 ${marker}`]))
  assert.equal(restarted.requests.length, 2)
  assert.equal(JSON.parse(await fixture.read('agent-status.json')).busy, false)
})

test('only one assistant owns a data root, including concurrent takeover after a crash', { timeout: 8_000 }, async t => {
  for (const backend of ['jsonl', 'sqlite']) await t.test(backend, { skip: backend === 'sqlite' && !sqliteSupported }, async child => {
    const fixture = await sandbox(child)
    const [chat] = queued('chat', [now])
    await fixture.append('chat', [chat.row])
    if (backend === 'sqlite') {
      const importer = spawn(process.execPath, [...process.execArgv, storagePath, 'import'], {
        env: { COREAD_DATA_DIR: fixture.dir }, stdio: 'ignore',
      })
      assert.deepEqual(await once(importer, 'exit'), [0, null])
    }
    const alias = path.join(fixture.dir, 'alias')
    await symlink(fixture.dir, alias, 'junction')
    async function startTogether() {
      const agents = [fixture.dir, alias].map(COREAD_DATA_DIR => fixture.start({ COREAD_DATA_DIR, COREAD_STORAGE: backend }))
      const refused = await Promise.race(agents.map(async agent => {
        assert.deepEqual(await agent.exited, [1, null])
        return agent
      }))
      await refused.closed
      assert.match(refused.stderr, /共读助手已在此数据目录运行/u)
      assert.equal(refused.requests.length, 0)
      assert.doesNotMatch(refused.stdout, /已启动/u)
      const owner = agents.find(agent => agent !== refused)
      const request = await owner.request(0)
      assert.match(request.payload.messages.at(-1).content, /chat-0/u)
      assert.equal(JSON.parse(await fixture.read('agent-status.json')).busy, true)
      return { owner, request }
    }

    const first = await startTogether()
    assert.deepEqual(await first.owner.stop('SIGKILL'), [null, 'SIGKILL'])
    const resumed = await startTogether()
    await resumed.owner.respond(resumed.request, '恢复了这条回复。')
    assert.deepEqual(await resumed.owner.stop(), [0, null])
    assert.equal(await fixture.read('agent-status.json'), '')
    if (backend === 'sqlite') {
      const { openConversationStore } = await import('../shared/store.js')
      const store = openConversationStore(fixture.dir)
      try {
        assert.deepEqual(store.rows('reply').map(row => row.requestId), [chat.requestId])
        assert.equal(store.next(), undefined)
      } finally { store.close() }
    } else {
      assert.deepEqual((await fixture.readRows(replyFile)).map(row => row.requestId), [chat.requestId])
      assert.equal(await fixture.read(streams.chat.cursor), '1')
    }
  })
})

test('polling picks up both JSONL streams after the queue watcher fails', { concurrency: 2 }, async t => {
  await Promise.all(['startup', 'asynchronous'].map(failure => t.test(failure, { timeout: 8_000 }, async child => {
    const fixture = await sandbox(child)
    const agent = fixture.start({ FIXTURE_WATCH_FAILURE: failure })
    await agent.waitFor('watcher failure', () => agent.stderr.includes('[CoRead queue watcher] simulated watcher failure') || undefined)
    for (const [index, kind] of ['chat', 'annotation'].entries()) {
      const [entry] = queued(kind, [now])
      await fixture.append(kind, [entry.row])
      const request = await agent.request(index)
      assert.ok(request.payload.messages.at(-1).content.includes(entry.marker))
      await agent.respond(request, `Reply ${entry.marker}`)
      await waitForCursors(fixture, agent, kind === 'annotation' ? 1 : 0, 1)
      assert.equal((await fixture.readRows(replyFile)).at(-1).requestId, entry.requestId)
    }
    assert.equal(agent.requests.length, 2)
  })))
})

test('an in-flight note rechecks reading, profile and foreground work before publication', { concurrency: 4 }, async t => {
  const settings = { enabled: true, enabledAt: now - 180_000 }
  const reading = { ...book, active: true, since: now - 90_000, updatedAt: now, location: 'page-a', tabId: 1 }
  const cases = [
    { name: 'current context', publishes: true },
    { name: 'changed location', change: ['reading.json', { ...reading, location: 'page-b' }] },
    { name: 'changed tab', change: ['reading.json', { ...reading, tabId: 2 }] },
    { name: 'changed opt-in epoch', change: ['settings.json', { ...settings, enabledAt: now - 150_000 }] },
    { name: 'edited active profile', change: ['characters.json', { ...roster, profiles: [{ ...roster.profiles[0], revision: 2 }] }] },
    { name: 'foreground input at response delivery', foregroundRace: true },
    { name: 'last valid reading millisecond at response delivery', advance: 6_000, publishes: true },
    { name: 'expired reading at response delivery', advance: 6_001 },
  ]
  await Promise.all(cases.map(({ name, change, publishes, foregroundRace, advance }) => t.test(name, { timeout: 8_000 }, async child => {
    const fixture = await sandbox(child)
    const passage = { ...book, id: 'shared', receivedAt: now - 120_000, selectedText: '她把蓝杯推到窗台。' }
    const earlier = { ...book, role: 'assistant', requestId: 'annotation:shared', timestamp: now - 100_000, content: '杯子离手更远了。' }
    await fixture.append('annotation', [passage])
    await fixture.write(streams.annotation.cursor, 1)
    await fixture.write('settings.json', settings)
    await fixture.write('reading.json', reading)
    await writeFile(fixture.file(replyFile), JSON.stringify(earlier) + '\n')
    const agent = fixture.start()
    const note = await agent.request(0)
    assert.deepEqual(JSON.parse(note.payload.messages.at(-1).content), {
      书名: book.bookTitle, 选段: passage.selectedText, 你刚才说过的看法: earlier.content,
    })
    assert.deepEqual(JSON.parse(await fixture.read('last-note-attempt.json')), { at: now, passageId: passage.id })
    if (change) await fixture.write(...change)

    // The clock advances in the same turn as delivery, so the idle validity
    // poll cannot cancel the call before publication's own recheck.
    const content = '她得起身才能再拿到杯子。'
    // Old enough to preserve the note's quiet-period eligibility; only the
    // presence of pending reader work should disqualify the racing note.
    const [foreground] = queued('chat', [now - 80_000])
    const appends = foregroundRace ? [{ file: fixture.file(streams.chat.log), row: foreground.row }] : []
    await agent.respond(note, content, { appends, advance })
    if (!foregroundRace) await fixture.append('chat', [foreground.row])
    const request = await agent.request(1)
    assert.equal(request.payload.messages.at(-1).content, foreground.marker)
    await agent.respond(request, '读者消息的回复。')
    await waitForCursors(fixture, agent, 1, 1)
    const replies = await fixture.readRows(replyFile)
    assert.deepEqual(replies[0], earlier)
    assert.equal(replies.at(-1).requestId, foreground.requestId)
    assert.deepEqual(replies.slice(1, -1).map(row => [row.kind, row.passageId, row.content]), publishes ? [['note', passage.id, content]] : [])
  })))
})

test('a character preview uses the submitted draft and persists only the job result', { concurrency: 2 }, async t => {
  const cases = [
    ['passage', '蓝杯留在窗台上，说话的人先走了。'],
    ['question-shaped passage', '你觉得谁把蓝杯放在窗台上？'],
    ['unsaved Default', '你觉得谁把蓝杯放在窗台上？', 'default'],
  ]
  await Promise.all(cases.map(([name, passage, id]) => t.test(name, { timeout: 8_000 }, async child => {
    const fixture = await sandbox(child)
    const jobPath = 'character-jobs/00000000-0000-4000-8000-000000000001.json'
    const profile = { name: '预览草稿', traits: '先留意谁把杯子拿走', ...(id && { id, revision: 1 }) }
    const job = { kind: 'preview', timestamp: now, profile, passage }
    const history = JSON.stringify({ ...book, role: 'assistant', content: '已有历史', timestamp: now - 1000 }) + '\n'
    await fixture.write(jobPath, job)
    await writeFile(fixture.file(replyFile), history)
    const savedCharacters = await fixture.read('characters.json')

    const agent = fixture.start()
    const request = await agent.request(0)
    const { messages, response_format: json } = request.payload
    assert.ok(messages[0].content.includes(job.profile.traits))
    assert.ok(!messages[0].content.includes(roster.profiles[0].traits))
    assert.equal(messages.length, 2, 'preview does not consume the saved conversation')
    assert.deepEqual(JSON.parse(await fixture.read(jobPath)), job)
    const content = '杯子留在窗台上，回来的人得走到窗边。'
    assert.equal(JSON.parse(messages[1].content.split('\n').at(-1)).选段, passage)
    assert.deepEqual(json, id === 'default' ? undefined : { type: 'json_object' })
    await agent.respond(request, id === 'default' ? content : JSON.stringify({ observation: '私下的观察', reply: content }))
    const savedJob = await agent.waitFor('preview result', async () => {
      const value = JSON.parse(await fixture.read(jobPath))
      if (value.result) return value
    })
    assert.deepEqual(savedJob, { timestamp: now, result: { content } })
    assert.equal(await fixture.read('characters.json'), savedCharacters)
    assert.equal(await fixture.read(replyFile), history)
  })))
})

test('a preview response racing a burst waits for both foreground queues to drain', { timeout: 8_000 }, async t => {
  const fixture = await sandbox(t)
  const path = 'character-jobs/preview.json'
  const job = { kind: 'preview', timestamp: now, profile: { name: 'Draft' }, passage: '你觉得谁拿走了蓝杯？' }
  await fixture.write(path, job)
  const agent = fixture.start()
  const preview = await agent.request(0)
  assert.equal(JSON.parse(preview.payload.messages.at(-1).content.split('\n').at(-1)).选段, job.passage)

  const annotations = queued('annotation', [now + 1, now + 3])
  const chats = queued('chat', [now + 1, now - 1])
  const order = mergeHeads(annotations, chats)
  const appends = Object.entries({ chat: chats, annotation: annotations })
    .flatMap(([kind, entries]) => entries.map(({ row }) => ({ row, file: fixture.file(streams[kind].log) })))
  // All four writes and the completed preview arrive before the watcher can
  // abort the transport. Publication must notice the backlog on its own.
  await agent.respond(preview, 'Obsolete preview answer.', { appends })
  for (const [index, entry] of order.entries()) {
    const request = await agent.request(index + 1)
    assert.deepEqual(JSON.parse(await fixture.read(path)), job, `preview is pending before ${entry.requestId}`)
    const prompt = request.payload.messages.at(-1).content
    assert.equal(prompt.match(/⟦(?:annotation|chat)-\d+⟧/gu)?.at(-1), entry.marker, `model call ${index + 2}`)
    // Let the next idle tick check for background work after the last reply.
    await agent.respond(request, `Reply ${entry.marker}`, { advance: index === order.length - 1 ? 500 : 0 })
  }
  const resumed = await agent.request(order.length + 1)
  assert.equal(JSON.parse(resumed.payload.messages.at(-1).content.split('\n').at(-1)).选段, job.passage)
  assert.deepEqual(JSON.parse(await fixture.read(path)), job)
  await waitForCursors(fixture, agent, annotations.length, chats.length)
  assert.deepEqual((await fixture.readRows(replyFile)).map(row => [row.requestId, row.content]),
    order.map(({ requestId, marker }) => [requestId, `Reply ${marker}`]))
  const content = 'Resumed preview answer.'
  await agent.respond(resumed, content)
  assert.deepEqual(JSON.parse(await fixture.read(path)), { timestamp: job.timestamp, result: { content } })
  assert.equal(agent.requests.length, order.length + 2)
})

test('queued chat follows the saved persona edit, keeps its thread, and ignores a later active switch', { timeout: 8_000 }, async t => {
  const fixture = await sandbox(t)
  const agent = fixture.start()
  const token = 'fixture-persona-token'
  const clock = `data:text/javascript,${encodeURIComponent(`Date.now = () => ${now}`)}`
  const receiver = spawn(process.execPath, ['--import', clock, receiverPath], {
    env: { COREAD_DATA_DIR: fixture.dir, COREAD_PORT: '0', COREAD_AUTH_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = once(receiver, 'close')
  t.after(async () => {
    if (receiver.exitCode === null && receiver.signalCode === null) receiver.kill()
    await closed
  })
  let stdout = '', stderr = ''
  receiver.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  receiver.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const endpoint = await agent.waitFor('receiver to listen', () => {
    assert.equal(receiver.exitCode, null, `receiver exited before readiness: ${stderr}`)
    return stdout.match(/http:\/\/127\.0\.0\.1:\d+\n/u)?.[0].trim()
  })
  const request = async (route, body) => {
    const response = await fetch(endpoint + route, {
      method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', 'X-CoRead-Token': token },
      body: body ? JSON.stringify(body) : undefined,
    })
    const result = await response.json()
    assert.equal(response.status, 200, `${route}: ${JSON.stringify(result)}`)
    return result
  }
  const asked = ['你觉得谁先拿到了杯子？', '你觉得杯子为什么留在窗台？', '你怎么看桌上那张收据？']
  const replies = ['A first reply.', 'A edited reply.', 'B reply.']
  const state = () => request(`/state?bookId=${book.bookId}`)
  const send = async index => {
    assert.deepEqual(await request('/chat', { ...book, id: `persona-${index}`, content: asked[index] }), { ok: true })
  }
  const oldExample = { reader: 'Old example input.', reply: 'Old example response.' }
  const newExample = { reader: 'Edited example input.', reply: 'Edited example response.' }
  const initial = await request('/characters', { name: 'Old A', traits: 'OLD-VOICE', tone: 'warm', examples: [oldExample] })
  const other = await request('/characters', { name: 'Persona B', traits: 'OTHER-VOICE' })
  await request('/characters/active', { id: initial.id })
  await send(0)
  const first = await agent.request(0)
  assert.match(first.payload.messages[0].content, /【说话方式】OLD-VOICE\n/u)
  assert.deepEqual(first.payload.messages.slice(1), [
    { role: 'user', content: oldExample.reader }, { role: 'assistant', content: oldExample.reply }, { role: 'user', content: asked[0] },
  ])

  await send(1)
  const edited = await request('/characters', { ...initial, name: 'Edited A', traits: 'EDITED-VOICE', examples: [newExample] })
  assert.equal(edited.revision, initial.revision + 1)
  await request('/characters/active', { id: other.id })
  await send(2)
  const pending = await state()
  assert.deepEqual(pending.character, { id: other.id, name: 'Persona B', revision: 1 })
  assert.equal(pending.agent, 'working')
  assert.deepEqual(pending.messages.map(({ role, content }) => [role, content]), asked.map(content => ['user', content]))
  await agent.respond(first, replies[0])

  const second = await agent.request(1)
  const [instruction, ...turns] = second.payload.messages
  assert.match(instruction.content, /【说话方式】EDITED-VOICE\n/u)
  assert.match(instruction.content, /当前性格和口吻优先于旧对话和示例/u)
  assert.doesNotMatch(instruction.content, /OLD-VOICE|OTHER-VOICE|Old example|【搭子风格】/u)
  assert.deepEqual(turns, [
    { role: 'user', content: newExample.reader }, { role: 'assistant', content: newExample.reply },
    { role: 'user', content: asked[0] }, { role: 'assistant', content: replies[0] }, { role: 'user', content: asked[1] },
  ])
  await agent.respond(second, replies[1])

  const third = await agent.request(2)
  assert.match(third.payload.messages[0].content, /【说话方式】OTHER-VOICE\n/u)
  assert.deepEqual(third.payload.messages.slice(1), [{ role: 'user', content: asked[2] }])
  await agent.respond(third, replies[2])
  await waitForCursors(fixture, agent, 0, 3)
  const finished = await state()
  assert.equal(finished.agent, 'ready')
  assert.deepEqual(finished.messages.filter(row => row.role === 'assistant')
    .map(({ requestId, characterId, characterName, content }) => [requestId, characterId, characterName, content]), [
    ['chat:persona-0', initial.id, 'Old A', replies[0]],
    ['chat:persona-1', initial.id, 'Edited A', replies[1]],
    ['chat:persona-2', other.id, 'Persona B', replies[2]],
  ])
  assert.equal(agent.requests.length, 3)
})

test('queued character jobs expire at 85 seconds and are removed after five minutes', { timeout: 8_000 }, async t => {
  const fixture = await sandbox(t)
  const jobs = [
    ['queued', 84_000], ['expired', 85_000], ['retained', 300_000], ['removed', 300_001],
  ].map(([name, age]) => ({
    path: `character-jobs/${name}.json`,
    job: { kind: 'memory', timestamp: now - age, exchange: { reader: name, reply: 'Synthetic answer' } },
  }))
  await Promise.all(jobs.map(({ path, job }) => fixture.write(path, job)))
  const agent = fixture.start()
  const request = await agent.request(0)
  assert.deepEqual(JSON.parse(request.payload.messages.at(-1).content), jobs[0].job.exchange)
  assert.deepEqual(JSON.parse(await fixture.read(jobs[0].path)), jobs[0].job)
  for (const { path, job } of jobs.slice(1, 3)) {
    const expired = await fixture.read(path)
    assert.ok(expired, `${path} must remain pollable until the five-minute retention boundary passes`)
    assert.deepEqual(JSON.parse(expired), { timestamp: job.timestamp, result: { error: true } })
  }
  assert.equal(await fixture.read(jobs[3].path), '')
  await agent.respond(request, 'SKIP。')
  assert.deepEqual(JSON.parse(await fixture.read(jobs[0].path)), { timestamp: jobs[0].job.timestamp, result: { content: '' } })
  assert.deepEqual(await fixture.readRows(replyFile), [], 'a memory draft is not added to the conversation')
  assert.equal(agent.requests.length, 1)
})

test('an in-flight memory job discards a model response at the expiry boundary', { timeout: 8_000 }, async t => {
  for (const advance of [999, 1_000, 1_001]) {
    await t.test(`clock advances by ${advance} ms`, async child => {
      const fixture = await sandbox(child)
      const path = 'character-jobs/memory.json'
      const timestamp = now - 84_000
      await fixture.write(path, { kind: 'memory', timestamp, exchange: { reader: 'Synthetic reader', reply: 'Synthetic reply' } })
      const agent = fixture.start()
      await agent.respond(await agent.request(0), 'Synthetic memory', { advance })
      assert.deepEqual(JSON.parse(await fixture.read(path)), { timestamp,
        result: advance < 1_000 ? { content: 'Synthetic memory' } : { error: true } })
    })
  }
})

test('a stalled character job settles without a model response when its remaining time runs out', { timeout: 8_000 }, async t => {
  const fixture = await sandbox(t)
  const jobPath = 'character-jobs/stalled.json'
  const timestamp = now - 84_250
  const job = { kind: 'memory', timestamp, exchange: { reader: 'Synthetic reader', reply: 'Synthetic reply' } }
  await fixture.write(jobPath, job)
  const agent = fixture.start()
  const pending = await agent.request(0)
  assert.deepEqual(JSON.parse(pending.payload.messages.at(-1).content), job.exchange)
  // Keep Date.now frozen and never answer the call. Only the running job's
  // deadline can settle it, rather than a clock check after model completion.
  const settled = await agent.waitFor('stalled job to expire', async () => {
    const saved = JSON.parse(await fixture.read(jobPath))
    return saved.result ? saved : undefined
  })
  assert.deepEqual(settled, { timestamp, result: { error: true } })
  assert.deepEqual(await fixture.readRows(replyFile), [])

  const [chat] = queued('chat', [now])
  await fixture.append('chat', [chat.row])
  const foreground = await agent.request(1)
  assert.equal(foreground.payload.messages.at(-1).content, chat.marker)
  await agent.respond(foreground, 'Foreground reply after expiry')
  await waitForCursors(fixture, agent, 0, 1)
  assert.deepEqual((await fixture.readRows(replyFile)).map(row => row.requestId), [chat.requestId])
  assert.equal(agent.requests.length, 2)
})

test('chapter UID isolates same-title reply history and prior shares', { timeout: 8_000 }, async t => {
  const fixture = await sandbox(t)
  const selected = { ...book, chapterUid: '101' }
  const legacy = { ...book, id: 'legacy', content: 'Legacy chapter chat', timestamp: now - 5 }
  const other = { ...legacy, chapterUid: '102', id: 'other', content: 'Other chapter chat' }
  const current = { ...selected, id: 'current', content: 'Reader message', timestamp: now }
  await fixture.append('chat', [legacy, other, current])
  await fixture.write(streams.chat.cursor, 2)
  const history = [legacy, other].map(row => JSON.stringify({ ...row, role: 'assistant', requestId: `chat:${row.id}`, content: `Reply to ${row.id}` }))
  await writeFile(fixture.file(replyFile), history.join('\n') + '\n')
  await fixture.append('annotation', [
    { ...selected, id: 'matching', selectedText: 'Matching passage', receivedAt: now - 4 },
    { ...book, id: 'legacy-passage', selectedText: 'Legacy passage', receivedAt: now - 3 },
    { ...book, chapterUid: '102', id: 'other-passage', selectedText: 'Other chapter passage', receivedAt: now - 2 },
    { ...selected, id: 'future', selectedText: 'Future passage', receivedAt: now + 1 },
  ])
  await fixture.write(streams.annotation.cursor, 4)

  const agent = fixture.start()
  const request = await agent.request(0)
  assert.deepEqual(request.payload.messages.slice(1), [
    { role: 'user', content: '之前分享的选段："Matching passage"\n读者说：Reader message' },
  ])
  await agent.respond(request, 'Current reply')
  await waitForCursors(fixture, agent, 4, 3)
  assert.equal((await fixture.readRows(replyFile)).at(-1).chapterUid, selected.chapterUid)
})

test('agent terminal output exposes published text only with debug set to 1', { concurrency: 3 }, async t => {
  await Promise.all([undefined, 'true', '1'].map(debug => t.test(`COREAD_DEBUG=${debug}`, { timeout: 8_000 }, async child => {
    const fixture = await sandbox(child)
    const privateReply = 'PRIVATE-REPLY-BODY'
    const privateTakeaway = 'PRIVATE-TAKEAWAY-BODY'
    const privateError = 'PRIVATE-PROVIDER-DETAIL'
    const [share] = queued('annotation', [now])
    const [chat] = queued('chat', [now + 1])
    await fixture.append('annotation', [share.row])
    await fixture.append('chat', [chat.row])
    const agent = fixture.start(debug === undefined ? {} : { COREAD_DEBUG: debug })
    await agent.respond(await agent.request(0), `${privateReply}\n【TAKEAWAY】${privateTakeaway}`)
    await agent.respond(await agent.request(1), privateError, { status: 401 })
    await waitForCursors(fixture, agent, 1, 1)
    const [success, failure] = await fixture.readRows(replyFile)
    assert.equal(success.content, privateReply)
    assert.equal(failure.kind, 'error')
    const takeaway = JSON.parse(await readFile(path.join(fixture.dir, 'books', book.bookId, 'discussions.jsonl'), 'utf8'))
    assert.equal(takeaway.takeaway, privateTakeaway)
    assert.equal(agent.requests.length, 2)
    assert.deepEqual(await agent.stop(), [0, null])
    await agent.closed

    const replies = debug === '1' ? [privateReply, failure.content]
      : [share, chat].map(({ requestId }) => `[CoRead] 回复 ${requestId} | ${book.bookId} | ${book.chapter}`)
    assert.deepEqual(agent.stdout.split('\n').filter(Boolean), ['CoRead 共读助手已启动', ...replies])
    assert.equal(agent.stderr.trim(), `[模型请求失败] Error HTTP 401 ${chat.requestId}`)
  })))
})

test('sidebar chat stays in chat mode after a prior excerpt is prepended', { timeout: 8_000 }, async t => {
  const fixture = await sandbox(t)
  const profile = { ...roster.profiles[0], id: 'custom', name: '共读角色' }
  const context = { ...book, chapterUid: '101', characterId: profile.id }
  await fixture.write('characters.json', { ...roster, activeId: profile.id, profiles: [...roster.profiles, profile] })
  await fixture.append('annotation', [{ ...context, id: 'excerpt', selectedText: '桌上还有收据。', userNote: '留意是谁签的字。', receivedAt: now - 1 }])
  await fixture.write(streams.annotation.cursor, 1)
  await fixture.append('chat', [{ ...context, id: 'direct', content: '你觉得她为什么留下收据？', timestamp: now },
    { ...context, id: 'statement', content: '我觉得她是有意留下收据的。', timestamp: now + 1 }])
  const agent = fixture.start()
  for (let i = 0; i < 2; i++) {
    const request = await agent.request(i)
    assert.equal(request.payload.response_format, undefined)
    const prompt = request.payload.messages.at(-1).content
    assert.match(prompt, /之前分享的选段.*桌上还有收据[\s\S]+当时的附言.*留意是谁签的字/u)
    assert.ok(prompt.endsWith(i ? '我觉得她是有意留下收据的。' : '你觉得她为什么留下收据？'))
    await agent.respond(request, '收据没有被扔掉，之后还能对账。')
  }
  await waitForCursors(fixture, agent, 1, 2)
  assert.deepEqual((await fixture.readRows(replyFile)).map(row => row.requestId), ['chat:direct', 'chat:statement'])
})

test('default installation reads legacy profile notes and shuts down without rewriting them', { timeout: 8_000 }, async t => {
  const fixture = await sandbox(t, { defaultData: true })
  const profile = path.join(fixture.dir, 'agent', 'profile.md')
  const soul = path.join(fixture.dir, 'agent', 'soul.md')
  await writeFile(profile, 'legacy-profile-sentinel\n')
  await writeFile(soul, 'legacy-voice-sentinel\n')
  await fixture.append('chat', queued('chat', [now, now + 1]).map(({ row }) => row))
  const agent = fixture.start()
  for (let i = 0; i < 2; i++) {
    const request = await agent.request(i)
    assert.match(request.payload.messages[0].content, /legacy-profile-sentinel[\s\S]*legacy-voice-sentinel/u)
    await agent.respond(request, `Visible reply ${i}`)
  }
  await waitForCursors(fixture, agent, 0, 2)
  const closed = agent.stop()
  const rewrite = await Promise.race([closed.then(() => null), agent.request(2)])
  assert.equal(rewrite, null, 'Shutdown must not send recent replies to the model for an automatic rewrite')
  assert.deepEqual(await closed, [0, null])
  assert.equal(await readFile(profile, 'utf8'), 'legacy-profile-sentinel\n')
  assert.equal(await readFile(soul, 'utf8'), 'legacy-voice-sentinel\n')
  assert.equal(agent.requests.length, 2)
})
