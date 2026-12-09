function debugEnabled(env) {
  return env?.COREAD_DEBUG === '1'
}

/**
 * Terminal output for a published reply. The reply is private reading-derived
 * content, so it is only printed when COREAD_DEBUG=1. Otherwise log metadata.
 */
export function replyLog(content, metadata = {}, env = process.env) {
  if (debugEnabled(env)) return `\n${content}\n`
  const where = [metadata.requestId, metadata.bookId, metadata.chapter].filter(Boolean).join(' | ')
  return where ? `[CoRead] 回复 ${where}` : '[CoRead] 回复'
}

/** Provider messages can contain book excerpts, so log only class and status. */
export function errorSummary(error) {
  const status = Number(error?.status)
  return `${error?.name || 'Error'}${Number.isFinite(status) ? ` HTTP ${status}` : ''}`
}
