import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanNote, eligiblePassage } from './occasional-notes.js'

const now = new Date(2026, 0, 1, 12).getTime()
const passage = { id: 'share', bookId: 'book', chapter: 'Chapter 1', selectedText: 'Test passage', receivedAt: now - 120_000 }
const reading = { active: true, bookId: 'book', chapter: 'Chapter 1', since: now - 90_000, updatedAt: now }
const settings = { enabled: true, enabledAt: now - 200_000 }
const state = { now, settings, reading, annotations: [passage], inputs: [], replies: [{ timestamp: now - 75_000 }] }

test('notes require a recent shared passage and a quiet, current reading position', () => {
  assert.equal(eligiblePassage(state), passage)
  for (const change of [
    { settings: { ...settings, enabled: false } },
    { settings: { ...settings, enabledAt: now - 30_000 } },
    { reading: { ...reading, active: false } },
    { reading: { ...reading, updatedAt: now - 6_001 } },
    { reading: { ...reading, since: now - 59_999 } },
    { reading: { ...reading, bookId: 'other' } },
    { reading: { ...reading, chapter: 'Chapter 2' } },
    { inputs: [{ timestamp: now - 10_000 }] },
    { annotations: [{ ...passage, receivedAt: now - 31 * 60_000 }] },
  ]) {
    assert.equal(eligiblePassage({ ...state, ...change }), null)
  }
})

test('attempt and delivery cooldowns, daily limit and passage deduplication are enforced', () => {
  assert.equal(eligiblePassage({ ...state, attempt: { at: now - 900_000, passageId: 'other' } }), passage)
  assert.equal(eligiblePassage({ ...state, replies: [{ kind: 'note', passageId: 'other', timestamp: now - 900_000 }] }), passage)
  assert.equal(eligiblePassage({ ...state, attempt: { at: now - 899_999, passageId: 'other' } }), null)
  assert.equal(eligiblePassage({ ...state, attempt: { at: now - 900_001, passageId: passage.id } }), null)
  assert.equal(eligiblePassage({ ...state, replies: [{ kind: 'note', passageId: 'other', timestamp: now - 899_999 }] }), null)
  assert.equal(eligiblePassage({ ...state, replies: [{ kind: 'note', passageId: passage.id, timestamp: now - 900_001 }] }), null)
  assert.equal(eligiblePassage({ ...state, replies: [1_900_000, 920_000].map(age => ({ kind: 'note', timestamp: now - age })) }), null)
})

test('switching companions requires a newly shared passage and keeps the global note limits', () => {
  const shared = { ...passage, characterId: 'second' }
  const second = { ...state, activeId: 'second', switchedAt: now - 125_000 }
  assert.equal(eligiblePassage(second), null)
  assert.equal(eligiblePassage({ ...second, annotations: [shared] }), shared)
  assert.equal(eligiblePassage({ ...second, annotations: [shared], switchedAt: now - 119_000 }), null)
  assert.equal(eligiblePassage({ ...second, annotations: [shared], replies: [
    { characterId: 'default', kind: 'note', timestamp: now - 899_999 },
  ] }), null)
})

test('a skip or an unsuitable reply stays silent', () => {
  for (const reply of ['', ' SKIP. ', '跳过。', '你怎么看？', '一\n二', '长'.repeat(161)]) assert.equal(cleanNote(reply), '')
  assert.equal(cleanNote(' 它把安静写得有重量。 '), '它把安静写得有重量。')
})

test('note eligibility matches timing boundaries for any active companion', () => {
  for (const activeId of ['default', 'one', 'two']) {
    for (const quiet of [59_999, 60_000, 60_001]) {
      for (const freshness of [5_999, 6_000, 6_001]) {
        for (const cooldown of [899_999, 900_000, 900_001]) {
          for (const shareAge of [1_799_999, 1_800_000, 1_800_001]) {
            const entry = { ...passage, characterId: activeId, receivedAt: now - shareAge }
            const result = eligiblePassage({ ...state, activeId, switchedAt: now - 2_000_000,
              annotations: [entry], settings: { enabled: true, enabledAt: now - 2_000_000 },
              reading: { ...reading, since: now - quiet, updatedAt: now - freshness },
              replies: [{ kind: 'note', passageId: 'different', timestamp: now - cooldown }],
            })
            assert.equal(result, quiet >= 60_000 && freshness <= 6_000 && cooldown >= 900_000 && shareAge <= 1_800_000 ? entry : null)
          }
        }
      }
    }
  }
})

test('same-titled chapters cannot share a note when their UIDs disagree or one UID is unknown', () => {
  for (const chapter of ['序', '前言', 'Epilogue', '']) {
    for (const sharedUid of ['', '101', '102']) for (const readingUid of ['', '101', '102']) {
      const entry = { ...passage, chapter, chapterUid: sharedUid }
      const active = { ...reading, chapter, chapterUid: readingUid }
      assert.equal(eligiblePassage({ ...state, annotations: [entry], reading: active }), sharedUid === readingUid ? entry : null)
    }
  }
})
