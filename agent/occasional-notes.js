import { baseBookId, READING_TIMEOUT_MS, sameReadingChapter } from '../shared/data.js'
import { characterId, DEFAULT_CHARACTER } from '../shared/characters.js'

const COOLDOWN_MS = 15 * 60_000
const PAUSE_MS = 60_000
const PASSAGE_LIFETIME_MS = 30 * 60_000
const DAILY_LIMIT = 2

export function eligiblePassage({ settings, reading, annotations, inputs, replies, attempt, now,
  latestShare = annotations.at(-1), latestMessage = inputs.at(-1), latestReply = replies.at(-1),
  findPassage = predicate => annotations.findLast(predicate),
  activeId = DEFAULT_CHARACTER.id, switchedAt = 0 }) {
  if (!settings?.enabled || !reading?.active || now - reading.updatedAt > READING_TIMEOUT_MS) return null
  if (now - reading.since < PAUSE_MS || now - (attempt?.at ?? -Infinity) < COOLDOWN_MS) return null

  const lastInteraction = Math.max(latestShare?.receivedAt || 0, latestMessage?.timestamp || 0, latestReply?.timestamp || 0)
  if (now - lastInteraction < PAUSE_MS) return null

  // The reader's page and chapter signals are timing hints, not proof that
  // the reader has seen any surrounding text. A shared passage is the anchor.
  const passage = findPassage(entry => entry.id && entry.selectedText && characterId(entry) === activeId &&
    entry.receivedAt >= switchedAt && entry.receivedAt >= settings.enabledAt && now - entry.receivedAt <= PASSAGE_LIFETIME_MS &&
    baseBookId(entry.bookId) === reading.bookId && sameReadingChapter(entry, reading))
  if (!passage || attempt?.passageId === passage.id) return null

  const day = new Date(now).toDateString()
  let recentNotes = 0
  let lastNote = null
  for (let index = replies.length - 1; index >= 0; index--) {
    const reply = replies[index]
    if (reply.kind !== 'note') continue
    lastNote ||= reply
    if (now - lastNote.timestamp < COOLDOWN_MS || reply.passageId === passage.id) return null
    if (new Date(reply.timestamp).toDateString() === day && ++recentNotes >= DAILY_LIMIT) return null
  }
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
