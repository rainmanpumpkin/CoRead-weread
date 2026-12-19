import { annotationTime, baseBookId, chapterKey } from '../shared/data.js'
import { characterId } from '../shared/characters.js'

export function threadKey(context = {}) {
  return JSON.stringify([characterId(context), baseBookId(context.bookId), chapterKey(context), context.chapterUid || ''])
}

export const shareBefore = (sharesInThread, timestamp) => sharesInThread?.findLast(row => annotationTime(row) <= timestamp)
