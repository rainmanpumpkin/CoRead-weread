import assert from 'node:assert/strict'
import { test } from 'node:test'
import { errorSummary, replyLog } from './logging.js'

const privateReply = 'PRIVATE-REPLY-MARKER'
const privateDetail = 'PRIVATE-PROVIDER-DETAIL'

test('reply logging omits model content unless COREAD_DEBUG=1', () => {
  const meta = { requestId: 'chat:1', bookId: 'book-1', chapter: 'Chapter 1' }
  const quiet = replyLog(privateReply, meta, {})
  assert.equal(quiet.includes(privateReply), false)
  assert.equal(quiet.includes('chat:1'), true)
  assert.equal(quiet.includes('book-1'), true)
  assert.equal(replyLog(privateReply, meta, { COREAD_DEBUG: '1' }).includes(privateReply), true)
})

test('model errors log class and status instead of the provider detail', () => {
  const error = Object.assign(new Error(privateDetail), { name: 'Error', status: 401 })
  const line = errorSummary(error)
  assert.equal(line, 'Error HTTP 401')
  assert.equal(line.includes(privateDetail), false)
})
