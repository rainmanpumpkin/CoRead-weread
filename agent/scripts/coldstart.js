#!/usr/bin/env node
/**
 * CoRead 冷启动脚本
 * 用途：通过 weread API 拉取书架和划线样本，生成 profile.md 阅读画像初稿。
 *
 * 使用：
 *   export WEREAD_API_KEY=wrk-xxxxxxxx
 *   export COREAD_API_KEY=...
 *   export COREAD_API_BASE=https://api.openai.com/v1
 *   node agent/scripts/coldstart.js
 */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createModelClient, resolveConfig } from '../model-client.js'
import { approvedRoute, effectiveModelEnv, modelRoute, savedModelSettings } from '../model-settings.js'
import { modelDiagnostic } from './check-api.js'

const SKILL_VERSION = '1.0.6'
const GATEWAY = 'https://i.weread.qq.com/api/agent/gateway'
const MAX_GATEWAY_BODY_BYTES = 8 * 1024 * 1024
const GATEWAY_TIMEOUT = '微信读书接口请求超时，请检查网络后重试。'
const GATEWAY_UPGRADE = '微信读书接口要求升级，请更新 CoRead 后重试。'
const GATEWAY_UPGRADE_NOTICE = '微信读书提示可升级，请更新 CoRead。'

class WeReadError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

function gatewayStatus(status) {
  const hint = status === 401 || status === 403 ? '请检查 WEREAD_API_KEY 是否有效并已获得授权。'
    : status === 429 ? '请求过于频繁，请稍后重试。'
      : status >= 500 ? '服务暂时不可用，请稍后重试。'
        : '请求未成功，请检查微信读书接口状态。'
  return `微信读书接口（HTTP ${status}）：${hint}`
}

async function readGatewayBody(response) {
  const tooLarge = '微信读书接口响应过大，无法读取。'
  if (Number(response.headers.get('content-length')) > MAX_GATEWAY_BODY_BYTES) {
    await response.body?.cancel().catch(() => {})
    throw new WeReadError(tooLarge)
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body || []) {
    size += chunk.byteLength
    if (size > MAX_GATEWAY_BODY_BYTES) throw new WeReadError(tooLarge)
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
}

// Keep gateway details out of diagnostics; responses may include reading data.
async function wereadCall(key, params, warnUpgrade) {
  const signal = AbortSignal.timeout(20_000)
  let response
  try {
    response = await fetch(GATEWAY, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...params, skill_version: SKILL_VERSION }),
      redirect: 'error',
      signal,
    })
  } catch {
    throw new WeReadError(signal.aborted ? GATEWAY_TIMEOUT : '无法连接微信读书接口，请检查网络和接口状态。')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if (response.status === 426) throw new WeReadError(GATEWAY_UPGRADE, response.status)
    throw new WeReadError(gatewayStatus(response.status), response.status)
  }
  let data
  try {
    data = await readGatewayBody(response)
  } catch (error) {
    if (error instanceof WeReadError) throw error
    throw new WeReadError(signal.aborted ? GATEWAY_TIMEOUT : '微信读书接口未返回可用数据。')
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new WeReadError('微信读书接口未返回可用数据。')
  }
  if (data.errcode && data.errcode !== '0') {
    throw new WeReadError('微信读书接口拒绝了请求，请检查 WEREAD_API_KEY 和接口状态。')
  }
  // Successful replies can carry an advisory alongside usable business data.
  if (data.upgrade_info) warnUpgrade()
  return data
}

function readingRows(rows) {
  if (rows == null) return []
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw new WeReadError('微信读书接口未返回可用数据。')
  }
  return rows
}

async function fetchAllNotebooks(callGateway) {
  const books = []
  const seenCursors = new Set()
  let lastSort
  while (true) {
    const params = { api_name: '/user/notebooks', count: 100 }
    if (lastSort !== undefined) params.lastSort = lastSort
    const data = await callGateway(params)
    const page = readingRows(data.books)
    for (const book of page) books.push(book)
    if (!data.hasMore || data.hasMore === '0') break
    lastSort = page.at(-1)?.sort
    if (!(Number.isFinite(lastSort) || (typeof lastSort === 'string' && lastSort.length)) || seenCursors.has(String(lastSort))) {
      throw new WeReadError('微信读书接口未能继续拉取笔记本，请稍后重试。')
    }
    seenCursors.add(String(lastSort))
    await new Promise(r => setTimeout(r, 200))
  }
  return books
}

async function distillProfile(client, shelfBooks, notebookBooks, sampleHighlights) {
  const shelfSummary = shelfBooks.slice(0, 50).map(b =>
    `- 《${b.title}》${b.author || ''}`
  ).join('\n')

  const notesSummary = notebookBooks.slice(0, 30).map(b =>
    `- 《${b.book?.title || b.bookId}》 划线${b.noteCount}条 想法${b.reviewCount}条 进度${b.readingProgress || 0}%`
  ).join('\n')

  const highlightsSample = sampleHighlights.slice(0, 80).map(h =>
    `[${h.bookTitle}] "${h.markText}"`
  ).join('\n')

  const prompt = `你是一个阅读画像分析师。基于以下用户的微信读书数据，生成一份精准的阅读画像。

## 书架（最多50本）
${shelfSummary}

## 有笔记的书（按笔记数排序，最多30本）
${notesSummary}

## 划线样本（最多80条）
${highlightsSample}

请生成以下格式的 Markdown 文档（约300-400字，精准具体，不要废话）：

# 用户阅读画像

## 关注主题
（列出3-5个核心关注领域，具体而非泛泛）

## 阅读品味
（什么类型的书/写作风格特别感兴趣，什么不读）

## 思维习惯
（从划线内容推断：偏爱什么类型的论证/观点，对什么感到着迷）

## 对话偏好
（根据内容特征推断：喜欢直接还是迂回，倾向具体例子还是抽象原则）

## 书架概览
（列出在读 + 读过的代表性书目，附简短说明）`

  return client.chat({ messages: [{ role: 'user', content: prompt }], maxTokens: 1024, temperature: 0.4 })
}

async function main() {
  const key = process.env.WEREAD_API_KEY?.trim()
  if (!key) throw new WeReadError('请设置 WEREAD_API_KEY 环境变量。')
  const saved = savedModelSettings()
  const env = effectiveModelEnv(saved)
  const route = modelRoute(resolveConfig(env))
  function checkApproval() {
    if (approvedRoute() !== route.id || (savedModelSettings()?.revision ?? null) !== (saved?.revision ?? null)) {
      throw new WeReadError('模型设置未确认或已变更。请在侧栏核对地址和模型，再运行阅读画像导入。')
    }
  }
  checkApproval()
  console.log(`阅读样本将发送至 ${route.provider} · ${route.model} · ${route.endpoint}${route.hasQuery ? '（查询参数已隐藏）' : ''}`)
  const client = createModelClient(env)
  let upgradeAvailable = false
  const callGateway = params => wereadCall(key, params, () => { upgradeAvailable = true })
  console.log('📚 拉取微信读书书架…')
  const shelf = readingRows((await callGateway({ api_name: '/shelf/sync' })).books)
  console.log('📝 拉取笔记本列表…')
  const notebooks = await fetchAllNotebooks(callGateway)

  // 按笔记数排序，拉取 top 20 本书的划线
  const topBooks = notebooks
    .sort((a, b) => (b.noteCount + b.reviewCount) - (a.noteCount + a.reviewCount))
    .slice(0, 20)

  console.log('📖 拉取划线样本…')
  const allHighlights = []
  const skipped = new Set()
  for (const nb of topBooks) {
    const bookId = nb.bookId
    const title = nb.book?.title || bookId
    try {
      const data = await callGateway({ api_name: '/book/bookmarklist', bookId })
      for (const mark of readingRows(data.updated)) allHighlights.push({ bookTitle: title, markText: mark.markText })
    } catch (error) {
      if (!(error instanceof WeReadError) || error.status === 426) throw error
      skipped.add(error.message)
      if (error.status === 429) break
    }
    await new Promise(r => setTimeout(r, 150))
  }
  if (skipped.size) console.warn(`部分划线样本未能读取，继续使用已取得的数据。${[...skipped].join(' ')}`)

  checkApproval()
  console.log('🤖 正在生成阅读画像…')
  const profileContent = await distillProfile(client, shelf, notebooks, allHighlights)
  const profile = fileURLToPath(new URL('../profile.md', import.meta.url))
  const temporary = `${profile}.${randomUUID()}.tmp`
  try {
    const dated = `${profileContent}\n\n---\n_冷启动于 ${new Date().toISOString().slice(0, 10)}_\n`
    fs.writeFileSync(temporary, dated, { mode: 0o600, flag: 'wx' })
    fs.renameSync(temporary, profile)
  } catch {
    try { fs.rmSync(temporary, { force: true }) } catch { /* best-effort cleanup */ }
    console.error('❌ 无法写入 agent/profile.md，请检查目录权限和磁盘空间。')
    process.exitCode = 1
    return
  }
  console.log('✅ 阅读画像已保存到 agent/profile.md。')
  if (upgradeAvailable) console.warn(GATEWAY_UPGRADE_NOTICE)
}

main().catch(error => {
  console.error(`❌ ${error instanceof WeReadError ? error.message : modelDiagnostic(error)}`)
  process.exitCode = 1
})
