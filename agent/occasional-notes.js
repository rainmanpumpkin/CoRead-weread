import { baseBookId, chapterKey, READING_TIMEOUT_MS } from '../shared/data.js'

const COOLDOWN_MS = 15 * 60_000
const PAUSE_MS = 60_000
const PASSAGE_LIFETIME_MS = 30 * 60_000
const DAILY_LIMIT = 2

export function eligiblePassage({ settings, reading, annotations, inputs, replies, attempt, now }) {
  if (!settings?.enabled || !reading?.active || now - reading.updatedAt > READING_TIMEOUT_MS) return null
  if (now - reading.since < PAUSE_MS || now - (attempt?.at ?? -Infinity) < COOLDOWN_MS) return null

  const day = new Date(now).toDateString()
  const recentNotes = replies.filter(reply => reply.kind === 'note' && new Date(reply.timestamp).toDateString() === day)
  if (recentNotes.length >= DAILY_LIMIT) return null
  const lastNote = replies.findLast(reply => reply.kind === 'note')
  if (lastNote && now - lastNote.timestamp < COOLDOWN_MS) return null

  const latestShare = annotations.at(-1)
  const latestMessage = inputs.at(-1)
  const latestReply = replies.at(-1)
  const lastInteraction = Math.max(latestShare?.receivedAt || 0, latestMessage?.timestamp || 0, latestReply?.timestamp || 0)
  if (now - lastInteraction < PAUSE_MS) return null

  // The reader's page and chapter signals are timing hints, not proof that
  // the reader has seen any surrounding text. A shared passage is the anchor.
  const passage = annotations.findLast(entry => entry.id && entry.selectedText &&
    baseBookId(entry.bookId) === reading.bookId && chapterKey(entry) === chapterKey(reading) &&
    entry.receivedAt >= settings.enabledAt && now - entry.receivedAt <= PASSAGE_LIFETIME_MS)
  if (!passage || attempt?.passageId === passage.id || replies.some(reply => reply.kind === 'note' && reply.passageId === passage.id)) return null
  return passage
}

export function notePrompt(passage, earlierReply) {
  return JSON.stringify({
    书名: passage.bookTitle, 选段: passage.selectedText,
    读者的感受: passage.userNote || undefined,
    你刚才说过的看法: earlierReply || undefined,
  })
}

export function cleanNote(reply) {
  const text = reply.trim()
  if (!text || /^\s*(SKIP|跳过)[。.!！]?\s*$/i.test(text) || text.length > 160 || /[?？\n]/.test(text)) return ''
  return text
}
