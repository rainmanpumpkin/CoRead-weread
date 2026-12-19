import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { inbox } from '../shared/data.js'

function ownerIsAlive(pid) {
  try { process.kill(pid, 0) }
  catch (error) {
    if (error.code === 'ESRCH') return false
    if (error.code !== 'EPERM') throw error
  }
  return true
}

function readOwner(slot) {
  let owner
  try { owner = JSON.parse(fs.readFileSync(slot, 'utf8')) }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || !/^[a-f\d-]{36}$/u.test(owner.token)) {
    throw new Error('无法读取共读助手的运行锁。')
  }
  return owner
}

export function claimAssistant() {
  const token = randomUUID()
  const temporary = inbox(`.agent-owner-${token}.tmp`)
  let slot = inbox('.agent-owner')
  try {
    fs.writeFileSync(temporary, JSON.stringify({ pid: process.pid, token }), { flag: 'wx', mode: 0o600 })
    for (;;) {
      try {
        fs.linkSync(temporary, slot)
        process.once('exit', () => { fs.rmSync(slot, { force: true }) })
        return
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }

      const owner = readOwner(slot)
      if (!owner) continue
      const successor = inbox(`.agent-owner-${owner.token}`)
      if (fs.existsSync(successor)) {
        slot = successor
        continue
      }
      const alive = ownerIsAlive(owner.pid)
      // If it exited cleanly after our first read, compete for the original
      // slot again. Never follow a stale token into an orphaned slot.
      if (readOwner(slot)?.token !== owner.token) continue
      if (alive) {
        throw new Error('共读助手已在此数据目录运行。')
      }
      // A crashed owner's slot is immutable. Racing replacements contend for
      // its one successor, so neither can accidentally unlink a live lock.
      slot = successor
    }
  } finally { fs.rmSync(temporary, { force: true }) }
}
