import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { readPublicReference } from './public-reference.js'

const original = 'https://93.184.216.34/w/api.php?titles=fixture-character'
const other = 'https://1.1.1.1/reference'
const signal = new AbortController().signal

function transport(t, locations, contentType) {
  const requests = []
  const get = (url, _options, respond) => {
    requests.push(url.href)
    const response = Readable.from([Buffer.from('fixture')])
    const location = locations.get(url.href)
    response.statusCode = location ? 302 : 200
    response.headers = location ? { location } : { 'content-type': contentType }
    respond(response)
    return new EventEmitter()
  }
  t.mock.method(http, 'get', get)
  t.mock.method(https, 'get', get)
  return requests
}

test('wiki API redirects cannot send a request to another host or downgrade HTTPS', async t => {
  const locations = new Map()
  const requests = transport(t, locations, 'application/json')
  for (const target of [`${other}?titles=fixture-character`, original.replace('https:', 'http:')]) {
    locations.set(original, target)
    requests.length = 0
    await assert.rejects(readPublicReference(original, { signal, json: true }), /Unsafe reference redirect/)
    assert.deepEqual(requests, [original])
  }
})

test('same-host wiki redirects, including HTTP to HTTPS, still work', async t => {
  const locations = new Map([[original, '/api.php']])
  const requests = transport(t, locations, 'application/json')
  const upgraded = original.replace('https:', 'http:')
  locations.set(upgraded, original)
  const api = await readPublicReference(upgraded, { signal, json: true })
  assert.equal(api.url, new URL('/api.php', original).href)
  assert.deepEqual(requests, [upgraded, original, api.url])
})

test('ordinary public page redirects can change hosts and validate each destination', async t => {
  const page = 'https://93.184.216.34/reference'
  const locations = new Map([[page, other]])
  const requests = transport(t, locations, 'text/html')
  const result = await readPublicReference(page, { signal })
  assert.deepEqual(result, { url: other, html: true, body: 'fixture' })
  assert.deepEqual(requests, [page, other])

  locations.set(other, 'http://127.0.0.1/')
  requests.length = 0
  await assert.rejects(readPublicReference(page, { signal }), /Non-public reference address/)
  assert.deepEqual(requests, [page, other])
})
