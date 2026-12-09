#!/usr/bin/env node
/**
 * scripts/recall.js <查询文字>
 * 在所有书的 discussions.jsonl 里检索相关 takeaway，输出最多 3 条。
 * 供 agent 在讨论新标注前调用，做跨书记忆检索。
 */

import fs from 'fs'
import path from 'path'
import { pathToFileURL } from 'node:url'
import { baseBookId, booksDir, readJsonl } from '../../shared/data.js'

export function recall(query, exclude = {}) {
  const excludedBook = baseBookId(exclude.bookId)
  const excludedTitle = exclude.bookTitle?.replace(/\s+/g, '')
  const keywords = query.toLowerCase().split(/[\s，。？！、"'《》]+/).filter(word => word.length >= 2)
  if (!keywords.length || !fs.existsSync(booksDir)) return []
  const results = []
  for (const bookId of fs.readdirSync(booksDir)) {
    if (excludedBook && baseBookId(bookId) === excludedBook) continue
    const rows = readJsonl(path.join(booksDir, bookId, 'discussions.jsonl'))
    for (const row of rows) {
      if (typeof row?.takeaway !== 'string') continue
      if (excludedTitle && row.bookTitle != null) {
        if (typeof row.bookTitle !== 'string' || row.bookTitle.replace(/\s+/g, '') === excludedTitle) continue
      }
      const text = row.takeaway.toLowerCase()
      const score = keywords.filter(word => text.includes(word)).length
      if (score > 0) results.push({ row, score })
    }
  }
  return results.sort((a, b) => b.score - a.score).slice(0, 3).map(({ row }) => {
    const book = row.bookTitle || row.bookId || '未知书目'
    return `《${book}》${row.chapter ? `·${row.chapter}` : ''}：${row.takeaway}`
  })
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const query = process.argv.slice(2).join(' ').trim()
  if (!query) console.log('用法: node scripts/recall.js <关键词或原文片段>')
  else if (!fs.existsSync(booksDir)) console.log('无阅读记录')
  else {
    const matches = recall(query, { bookId: process.env.COREAD_EXCLUDE_BOOK_ID, bookTitle: process.env.COREAD_EXCLUDE_BOOK_TITLE })
    console.log(matches.length ? ['【阅读记忆】', ...matches].join('\n') : '无相关历史记录')
  }
}
