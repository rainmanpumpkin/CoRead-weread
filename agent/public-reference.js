import { lookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { BlockList, isIP } from 'node:net'

const blocked = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) blocked.addSubnet(address, prefix)
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blocked.addSubnet(address, prefix, 'ipv6')
}

function isPublic({ address, family }) {
  return family === 4 ? !blocked.check(address) : globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6')
}

export function referenceUrl(value) {
  const url = URL.parse(value)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.port || url.username || url.password) return null
  url.hash = ''
  return url
}

async function request(url, signal) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const literal = isIP(hostname)
  if (!literal && (!hostname.includes('.') || /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa)\.?$/i.test(hostname))) {
    throw new Error('Non-public reference host')
  }
  const addresses = literal ? [{ address: hostname, family: literal }] : await lookup(hostname, { all: true })
  signal.throwIfAborted()
  if (!addresses.length || addresses.some(address => !isPublic(address))) throw new Error('Non-public reference address')
  // Connect only to the addresses we checked, preserving the original host for TLS and HTTP.
  const transport = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    transport.get(url, {
      agent: false, signal, lookup: (_hostname, options, done) => {
        if (options.all) done(null, addresses)
        else done(null, addresses[0].address, addresses[0].family)
      },
      headers: { 'User-Agent': 'CoRead/0.4 (https://github.com/rainmanpumpkin/CoRead-weread)', Accept: 'text/html, text/plain, application/json' },
    }, resolve).on('error', reject)
  })
}

export async function readPublicReference(value, { signal, json = false }) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)])
  let url = referenceUrl(value)
  for (let redirects = 0; url && redirects <= 3; redirects++) {
    deadline.throwIfAborted()
    const response = await request(url, deadline)
    if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
      const target = response.headers.location
      response.destroy()
      const next = target && referenceUrl(URL.parse(target, url)?.href)
      // Wiki API URLs carry lookup terms. Validate the redirect before sending it.
      if (json && next && (next.hostname !== url.hostname || (url.protocol === 'https:' && next.protocol !== 'https:'))) {
        throw new Error('Unsafe reference redirect')
      }
      url = next
      continue
    }
    const type = (response.headers['content-type'] || '').toLowerCase()
    const allowed = json ? type.startsWith('application/json') : /^(?:text\/(?:html|plain)|application\/xhtml\+xml)(?:;|$)/.test(type)
    if (response.statusCode !== 200 || !allowed) {
      response.destroy()
      throw new Error('Reference unavailable or unsupported')
    }
    const chunks = []
    let size = 0
    for await (const chunk of response) {
      chunks.push(chunk.subarray(0, 300_000 - size))
      size += chunk.length
      if (size >= 300_000) break
    }
    const charset = type.match(/charset=["']?([\w-]+)/)?.[1] || 'utf-8'
    return { url: url.href, html: /html|xhtml/.test(type), body: new TextDecoder(charset).decode(Buffer.concat(chunks)) }
  }
  throw new Error('Invalid reference or too many redirects')
}
