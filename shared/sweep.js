import fs from 'node:fs'
import path from 'node:path'
import { booksDir, inboxDir } from './data.js'

// Conservative defaults: a job is only abandoned for this long, and a temp file
// only exists for milliseconds, so anything older is safe to remove.
export const STALE_JOB_MAX_AGE_MS = 24 * 60 * 60 * 1000
export const STALE_TMP_MAX_AGE_MS = 60 * 60 * 1000

function removeIfOlder(file, maxAgeMs, now) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || now - stat.mtimeMs <= maxAgeMs) return false
    fs.rmSync(file, { force: true })
    return true
  } catch {
    return false
  }
}

function sweepTmpFiles(dir, maxAgeMs, now, removed) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) sweepTmpFiles(file, maxAgeMs, now, removed)
    else if (entry.isFile() && entry.name.endsWith('.tmp') && removeIfOlder(file, maxAgeMs, now)) removed.tmp++
  }
}

/**
 * Remove abandoned character jobs and orphaned writeJson temp files.
 * Only files whose mtime is older than the thresholds are touched, so a job or
 * temp file being written or processed right now is kept.
 */
export function sweepStaleFiles({
  jobsDir = path.join(inboxDir, 'character-jobs'),
  tmpDirs = [inboxDir, booksDir],
  jobMaxAgeMs = STALE_JOB_MAX_AGE_MS,
  tmpMaxAgeMs = STALE_TMP_MAX_AGE_MS,
  now = Date.now(),
} = {}) {
  const removed = { jobs: 0, tmp: 0 }
  let names
  try { names = fs.readdirSync(jobsDir) } catch { names = [] }
  for (const name of names) {
    if (name.endsWith('.json') && removeIfOlder(path.join(jobsDir, name), jobMaxAgeMs, now)) removed.jobs++
  }
  for (const dir of tmpDirs) sweepTmpFiles(dir, tmpMaxAgeMs, now, removed)
  return removed
}
