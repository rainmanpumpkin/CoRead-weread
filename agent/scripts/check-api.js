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

import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { createModelClient, ModelConfigError, ModelReplyError, ModelTransportError } from '../model-client.js'
import { effectiveModelEnv } from '../model-settings.js'

// Provider responses and configuration values may contain private data.
// CLI diagnostics use only fixed messages, a known error type, or an HTTP status.
export function modelDiagnostic(error) {
  if (error instanceof ModelConfigError) {
    return '模型配置无效，请检查 COREAD_PROVIDER、COREAD_API_BASE、COREAD_API_PATH、COREAD_MODEL 和 COREAD_API_KEY。'
  }
  if (error?.name === 'TimeoutError') return '模型请求超时，请检查网络和模型服务状态后重试。'
  if (error?.name === 'AbortError') return '模型请求已取消。'
  if (error?.name === 'BodyTooLargeError') return '模型响应过大，请检查接口是否返回了预期的模型回复。'
  if (error instanceof ModelTransportError) return '无法连接模型接口或连接中断，请检查网络、接口地址或本地模型服务。'
  if (error instanceof ModelReplyError) {
    const prefix = '模型接口已响应，但未收到可用回复。'
    switch (error.miniMaxCode) {
      case 1002: return `${prefix}MiniMax 限流，请稍后重试并检查调用限额。`
      case 1004: return `${prefix}MiniMax 鉴权失败，请检查 COREAD_API_KEY 和服务地域。`
      case 1008: return `${prefix}MiniMax 账户余额不足，请检查账户余额。`
      default: return `${prefix}请检查接口协议、模型和输出限制。`
    }
  }
  const status = error?.status
  if (!Number.isInteger(status) || status < 400 || status > 599) {
    return '无法连接模型接口或未收到可用回复，请检查网络、接口地址和模型配置。'
  }
  const prefix = `HTTP ${status}：`
  switch (status) {
    case 401:
    case 403: return `${prefix}请检查 COREAD_API_KEY 是否有效，以及账户是否已开通该模型。`
    case 402: return `${prefix}请检查账户余额、账单及模型服务是否已开通。`
    case 404: return `${prefix}请检查 COREAD_MODEL、COREAD_API_BASE 与 COREAD_API_PATH。`
    case 413: return `${prefix}请求过大，请检查接口的请求大小限制。`
    case 429: return `${prefix}请稍后重试，并检查账户额度或限流设置。`
    default: return prefix + (status >= 500 ? '模型服务暂时不可用，请稍后重试。' : '模型接口拒绝了请求，请检查模型和接口配置。')
  }
}

function setupDiagnostic(error) {
  if (error instanceof ModelConfigError) {
    // The resolver has no structured missing-field code. Match its fixed
    // messages exactly and fall back to the generic diagnostic for other errors.
    switch (error.message) {
      case '请设置 COREAD_API_BASE，例如 https://api.openai.com/v1':
        return '模型配置缺少接口地址：请设置 COREAD_API_BASE，或选择带默认地址的 COREAD_PROVIDER。'
      case '请设置 COREAD_API_KEY；本地模型接口可省略':
        return '模型配置缺少 COREAD_API_KEY：请为云端接口设置密钥（本地接口可省略）。'
    }
  }
  return modelDiagnostic(error)
}

export function probeModel(client) {
  return client.chat({
    instruction: '你是接口连通性检查。只回复 OK。',
    messages: [{ role: 'user', content: 'ping' }],
    // Some models count reasoning against the same budget as visible text.
    maxTokens: 512,
  })
}

async function main() {
  const client = createModelClient(effectiveModelEnv())
  console.log('正在发送测试请求…')
  const started = performance.now()
  try {
    await probeModel(client)
    console.log(`✅ 已收到可显示的测试回复（${Math.round(performance.now() - started)} ms）`)
  } catch (error) {
    console.error(`❌ 模型接口检查未通过（${Math.round(performance.now() - started)} ms）：${modelDiagnostic(error)}`)
    process.exitCode = 1
  }
}

function isMain() {
  if (!process.argv[1]) return false
  if (pathToFileURL(process.argv[1]).href === import.meta.url) return true
  try { return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url } catch { return false }
}

if (isMain()) {
  main().catch(error => {
    console.error(`❌ ${setupDiagnostic(error)}`)
    process.exitCode = 1
  })
}
