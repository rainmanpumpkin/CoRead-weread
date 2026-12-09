import { baseBookId, chapterKey } from '../shared/data.js'
import { characterId } from '../shared/characters.js'

// Canonical identity of a conversation thread. Kept as the serialized form so
// existing callers (message history) can key on a single string.
export function threadKey(context = {}) {
  return JSON.stringify([characterId(context), baseBookId(context.bookId), chapterKey(context)])
}

// Normalized thread fields for an entry, computed once so a scan over many rows
// can compare strings directly instead of re-serializing each row.
export function threadTarget(context = {}) {
  return { characterId: characterId(context), bookId: baseBookId(context.bookId), chapter: chapterKey(context) }
}

export function sameThread(row, target) {
  return characterId(row) === target.characterId &&
    baseBookId(row.bookId) === target.bookId &&
    chapterKey(row) === target.chapter
}

// True when `row` belongs to `target`'s thread and was recorded no later than
// `entry`. The timestamp fallback matches the historical predicate exactly.
export function earlierShare(row, entry, target) {
  return (row.receivedAt || row.timestamp * 1000) <= entry.timestamp && sameThread(row, target)
}
