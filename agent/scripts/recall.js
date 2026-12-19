#!/usr/bin/env node
/**
 * scripts/recall.js <查询文字>
 * 在所有书的 discussions.jsonl 里检索相关 takeaway，输出最多 3 条。
 * 供 agent 在讨论新标注前调用，做跨书记忆检索。
 */

import fs from 'fs'
import path from 'path'
import { pathToFileURL } from 'node:url'
import { baseBookId, booksDir, configuredConversationStore, readJsonl } from '../../shared/data.js'

function* legacyRows(excludedBook) {
  if (!fs.existsSync(booksDir)) return
  for (const bookId of fs.readdirSync(booksDir)) {
    if (excludedBook && baseBookId(bookId) === excludedBook) continue
    for (const row of readJsonl(path.join(booksDir, bookId, 'discussions.jsonl'))) yield { bookId, row }
  }
}

export function recall(query, exclude = {}, store, include = () => true) {
  const excludedBook = baseBookId(exclude.bookId)
  const excludedTitle = exclude.bookTitle?.replace(/\s+/g, '')
  const keywords = query.toLowerCase().split(/[\s，。？！、"'《》]+/).filter(word => word.length >= 2)
  if (!keywords.length) return []
  const results = []
  for (const { bookId, row } of store ? store.recallRows() : legacyRows(excludedBook)) {
    if (excludedBook && baseBookId(bookId) === excludedBook) continue
    if (typeof row?.takeaway !== 'string') continue
    if (excludedTitle && row.bookTitle != null) {
      if (typeof row.bookTitle !== 'string' || row.bookTitle.replace(/\s+/g, '') === excludedTitle) continue
    }
    const text = row.takeaway.toLowerCase()
    const score = keywords.filter(word => text.includes(word)).length
    if (!score || (results.length === 3 && score <= results[2].score)) continue
    if (!include(row)) continue
    const index = results.findIndex(result => result.score < score)
    results.splice(index === -1 ? results.length : index, 0, { row, score })
    if (results.length > 3) results.pop()
  }
  return results.map(({ row }) => {
    const book = row.bookTitle || row.bookId || '未知书目'
    return `《${book}》${row.chapter ? `·${row.chapter}` : ''}：${row.takeaway}`
  })
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const query = process.argv.slice(2).join(' ').trim()
  if (!query) console.log('用法: node scripts/recall.js <关键词或原文片段>')
  else {
    try {
      const store = await configuredConversationStore()
      try {
        if (!store && !fs.existsSync(booksDir)) console.log('无阅读记录')
        else {
          const matches = recall(query, { bookId: process.env.COREAD_EXCLUDE_BOOK_ID, bookTitle: process.env.COREAD_EXCLUDE_BOOK_TITLE }, store)
          console.log(matches.length ? ['【阅读记忆】', ...matches].join('\n') : '无相关历史记录')
        }
      } finally { store?.close() }
    } catch (error) {
      console.error('[storage]', error.code || error.message)
      process.exitCode = 1
    }
  }
}
