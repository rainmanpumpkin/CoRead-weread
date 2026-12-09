import assert from 'node:assert/strict'
import { test } from 'node:test'
import { baseBookId, validBookId } from './data.js'

test('normalizing WeRead suffixes preserves a nonempty, stable book key', () => {
  for (let n = 0; n < 160; n++) {
    const suffix = `k${n.toString(16).padStart(16 + n % 24, '0')}`
    const canonical = `book-${n}`
    for (const id of [canonical, canonical + suffix, suffix, canonical + suffix + suffix, suffix + suffix]) {
      assert.ok(validBookId(id))
      const normalized = baseBookId(id)
      assert.ok(validBookId(normalized))
      assert.equal(baseBookId(normalized), normalized)
      if (id.startsWith(canonical)) assert.equal(normalized, canonical)
    }
  }
})
