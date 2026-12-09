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

import { createModelClient } from '../model-client.js'

let client
try {
  client = createModelClient(process.env)
} catch (error) {
  console.error(`❌ ${error.message}`)
  process.exit(1)
}

console.log(`服务商：${client.label}`)
console.log(`接口：${client.base}`)
console.log(`模型：${client.model}`)
console.log('正在测试连接…')

try {
  const reply = await client.chat({
    instruction: '你是接口连通性检查。只回复 OK。',
    messages: [{ role: 'user', content: 'ping' }],
    maxTokens: 64,
    temperature: 0,
    signal: AbortSignal.timeout(60_000),
  })
  console.log(`✅ 连接成功，模型返回：${reply.replace(/\s+/gu, ' ').slice(0, 80)}`)
} catch (error) {
  console.error(`❌ 连接失败：${error.message}`)
  process.exit(1)
}
