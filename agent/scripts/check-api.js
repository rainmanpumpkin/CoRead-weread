#!/usr/bin/env node
/**
 * 检查模型接口是否可用。
 *
 * 使用：
 *   npm run check-api
 * 或在项目根目录：
 *   node --env-file-if-exists=agent/.env agent/scripts/check-api.js
 *
 * 只发送一句用于连通性检查的短提示，不会发送任何阅读记录或角色设定，也不会打印密钥。
 */

import { createModelClient, redactText } from '../model-client.js'

const secret = process.env.COREAD_API_KEY
function safe(value) {
  return redactText(value, secret)
}

function displayBase(base) {
  try {
    // 只展示 origin + pathname，避免把查询串或 userinfo 里的凭据打印出来。
    const url = new URL(base)
    return `${url.origin}${url.pathname}`
  } catch {
    return safe(base)
  }
}

let client
try {
  client = createModelClient(process.env)
} catch (error) {
  console.error(`❌ ${safe(error.message)}`)
  process.exit(1)
}

console.log(`服务商：${client.label}（${client.provider}）`)
console.log(`接口：${displayBase(client.base)}`)
console.log(`模型：${client.model}`)
console.log('正在测试连接…')

const started = Date.now()
try {
  const reply = await client.chat({
    instruction: '你是接口连通性检查。只回复 OK。',
    messages: [{ role: 'user', content: 'ping' }],
    maxTokens: 64,
    temperature: 0,
    signal: AbortSignal.timeout(60_000),
  })
  console.log(`✅ 连接成功（${Date.now() - started} ms），模型返回：${reply.replace(/\s+/gu, ' ').slice(0, 80)}`)
} catch (error) {
  const hint = error.status === 401 || error.status === 403 ? '请检查 COREAD_API_KEY 是否有效，以及账户是否已开通该模型。'
    : error.status === 404 ? '请检查 COREAD_MODEL、COREAD_API_BASE 与 COREAD_API_PATH。'
      : error.status === 429 ? '请稍后重试，并检查账户额度/限流。'
        : ''
  console.error(`❌ 连接失败（${Date.now() - started} ms）：${safe(error.message)}`)
  if (hint) console.error(`提示：${hint}`)
  process.exit(1)
}
