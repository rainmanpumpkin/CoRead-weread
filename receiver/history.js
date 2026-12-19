import { annotationTime, baseBookId, indexLog, logRows, requestId } from '../shared/data.js'

export const HISTORY_LIMIT = 100
const byTimestamp = (left, right) => left.timestamp - right.timestamp
const times = [annotationTime, row => row.timestamp, row => row.timestamp]

export function historyMessage(stream, row, index, bookId) {
  if (stream === 2) return { ...row, bookId, key: `reply-${index}` }
  if (stream === 1) return { key: `user-${index}`, role: 'user', content: row.content, timestamp: row.timestamp,
    bookId, requestId: requestId('chat', row, index), retryOf: row.retryOf }
  return { key: `annotation-${index}`, role: 'annotation', content: `《${row.bookTitle}》${row.chapter || ''}`,
    selectedText: row.selectedText, userNote: row.userNote, timestamp: annotationTime(row),
    bookId, requestId: requestId('annotation', row, index), retryOf: row.retryOf }
}

function recentByBook(file, time) {
  const get = indexLog(file, (books, row, index) => {
    const book = baseBookId(row.bookId)
    if (!books.has(book)) books.set(book, { recent: [], version: 0, count: 0 })
    const group = books.get(book)
    const { recent } = group
    group.count++
    const timestamp = Number(time(row))
    // The legacy sort treats NaN comparisons as ties; they are not a total order.
    if (!recent) return
    if (!Number.isFinite(timestamp)) { group.recent = null; group.version++; return }
    if (recent.length === HISTORY_LIMIT && timestamp < recent[0].timestamp) return
    const record = { row, index, timestamp }
    let position = recent.length
    while (position && recent[position - 1].timestamp > timestamp) position--
    recent.splice(position, 0, record)
    if (recent.length > HISTORY_LIMIT) recent.shift()
    group.version++
  })
  return book => get().get(book)
}

export function readerHistory(annotations, chats, replies) {
  const streams = [annotations, chats, replies].map((file, stream) => ({ file, recent: recentByBook(file, times[stream]) }))

  const cache = new Map()
  return book => {
    const groups = streams.map(stream => stream.recent(book))
    const legacy = groups.some(group => group?.recent === null)
    const versions = groups.map(group => legacy ? group?.count : group?.version)
    const cached = cache.get(book)
    if (cached && groups.every((group, i) => group === cached.groups[i] && versions[i] === cached.versions[i])) {
      return cached.messages
    }
    const messages = []
    for (const [streamIndex, { file }] of streams.entries()) {
      if (legacy) {
        // Preserve the original concatenation and sort for legacy missing timestamps.
        logRows(file).forEach((row, index) => {
          if (baseBookId(row.bookId) === book) messages.push(historyMessage(streamIndex, row, index, book))
        })
      } else {
        for (const { row, index } of groups[streamIndex]?.recent || []) messages.push(historyMessage(streamIndex, row, index, book))
      }
    }
    const visible = messages.sort(byTimestamp).slice(-HISTORY_LIMIT)
    cache.delete(book)
    if (cache.size === 16) cache.delete(cache.keys().next().value)
    cache.set(book, { groups, versions, messages: visible })
    return visible
  }
}
