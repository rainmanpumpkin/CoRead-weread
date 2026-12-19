// Optional child preload for compare.mjs. Do not emit payloads or paths.
import fs from 'node:fs'
import { DatabaseSync, StatementSync } from 'node:sqlite'

const events = []
const writes = new WeakSet()
const agent = process.env.COREAD_BENCH_ROLE.startsWith('agent-')
let wake = 'other'
let writing = false
const now = () => Number(process.hrtime.bigint()) / 1e6

function timed(name, operation, detail) {
  const start = now()
  let result
  try { return (result = operation()) }
  finally {
    const end = now()
    events.push({ name, ms: end, durationMs: end - start, ...detail?.(result) })
  }
}

const exec = DatabaseSync.prototype.exec
DatabaseSync.prototype.exec = function (sql) {
  if (sql === 'BEGIN IMMEDIATE') {
    const result = timed('writeBegin', () => exec.call(this, sql))
    writes.add(this)
    writing = true
    return result
  }
  if ((sql === 'COMMIT' || sql === 'ROLLBACK') && writes.delete(this)) {
    writing = false
    return timed(sql === 'COMMIT' ? 'writeCommit' : 'writeRollback', () => exec.call(this, sql))
  }
  return exec.call(this, sql)
}

if (!agent) {
  const statements = [
    ['MAX(ordinal)', 'nextOrdinal'], ['INSERT INTO entry', 'insertEntry'],
    ['explicit_id = ?', 'lookupExplicitId'], ['original_id = ?', 'lookupOriginalId'], ['request = ?', 'lookupReply'],
  ]
  for (const method of ['get', 'run']) {
    const original = StatementSync.prototype[method]
    StatementSync.prototype[method] = function (...args) {
      if (writing) {
        const name = statements.find(([sql]) => this.sourceSQL.includes(sql))?.[1] ?? 'otherWriteStatement'
        return timed('writeStatement', () => original.apply(this, args), () => ({ statement: name }))
      }
      return original.apply(this, args)
    }
  }
}

const all = StatementSync.prototype.all
StatementSync.prototype.all = function (...args) {
  if (agent && this.sourceSQL.includes('AS completed')) {
    return timed('queueHeads', () => all.apply(this, args), rows => ({ wake, hit: rows?.length > 0 }))
  }
  return all.apply(this, args)
}

if (agent) {
  function wokenBy(source, callback, args) {
    const previous = wake
    wake = source
    try { return callback(...args) } finally { wake = previous }
  }
  const watch = fs.watch
  fs.watch = (...args) => {
    const callback = args.at(-1)
    if (typeof callback === 'function') args[args.length - 1] = (...event) => wokenBy('watch', callback, event)
    return watch(...args)
  }
  const interval = globalThis.setInterval
  globalThis.setInterval = (callback, ms, ...args) => interval(() => wokenBy('timer', callback, args), ms)
  const fetch = globalThis.fetch
  globalThis.fetch = (...args) => timed('fetchStart', () => fetch(...args))
}

function saveTrace() {
  fs.writeFileSync(process.env.COREAD_BENCH_TRACE, JSON.stringify(events))
}

process.on('exit', saveTrace)
if (!agent) process.once('SIGTERM', () => {
  saveTrace()
  process.kill(process.pid, 'SIGTERM')
})
