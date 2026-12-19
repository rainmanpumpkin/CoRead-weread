import assert from 'node:assert/strict'

const axes = ['accuracy', 'insight', 'naturalness', 'choice']
const severities = { none: 2, minor: 1, material: 0, critical: 0 }
const severityOrder = ['critical', 'material', 'minor', 'none']
const arms = ['current', 'generic', 'short']
const labels = ['A', 'B', 'C']

export function makePacket(run, keys) {
  const ids = run.blocks.map(({ passage }) => passage.id)
  assert.equal(ids.length, 24)
  assert.equal(new Set(ids).size, ids.length, 'Duplicate collected passage')
  assert.deepEqual(Object.keys(keys).sort(), ids.sort(), 'Factual key IDs differ from collected passages')
  return { blocks: run.blocks.map(({ passage: { id, text, note }, labels: mapping, attempts }) => {
    assert.deepEqual(Object.keys(mapping).sort(), labels, `Invalid slots: ${id}`)
    assert.deepEqual(Object.values(mapping).sort(), arms, `Each arm must occur once: ${id}`)
    const { key, material } = keys[id]
    const replies = labels.map(label => ({ label, text: attempts[mapping[label]].text, rating: null }))
    return { id, text, note: note ?? null, key, material, replies }
  }) }
}

function checkedRatings(run, packet, keys) {
  const expected = makePacket(run, keys)
  const unscored = { ...packet, blocks: packet.blocks.map(block => ({
    ...block, replies: block.replies.map(reply => ({ ...reply, rating: null })),
  })) }
  assert.deepEqual(unscored, expected, 'Only rating fields may change in a blind packet')
  return packet.blocks.map(({ id, replies }, index) => {
    const { labels: mapping } = run.blocks[index]
    const ratings = replies.map(({ label, text, rating }) => {
      if (text === null) assert.equal(rating, null, `Missing reply must have null rating: ${id}/${label}`)
      else {
        assert(rating && axes.every(axis => [0, 1, 2].includes(rating[axis])), `Missing or invalid rating: ${id}/${label}`)
        assert(Object.hasOwn(severities, rating.severity) && rating.accuracy === severities[rating.severity],
          `Accuracy and severity disagree: ${id}/${label}`)
        assert(typeof rating.evidence === 'string' && (rating.severity === 'none' || rating.evidence.trim()),
          `Evidence required for factual errors: ${id}/${label}`)
      }
      return [mapping[label], rating]
    })
    return { id, ratings: Object.fromEntries(ratings) }
  })
}

function compare(rows, candidate, control) {
  let wins = 0, losses = 0, ties = 0, bothMissing = 0, complete = 0, completeWins = 0
  const merit = rating => rating.insight + rating.naturalness + rating.choice
  for (const { ratings } of rows) {
    const a = ratings[candidate], b = ratings[control]
    if (!a && !b) bothMissing++
    else if (!a) losses++
    else if (!b) wins++
    else {
      complete++
      const difference = severityOrder.indexOf(a.severity) - severityOrder.indexOf(b.severity) || merit(a) - merit(b)
      if (difference > 0) { wins++; completeWins++ }
      else if (difference < 0) losses++
      else ties++
    }
  }
  return {
    planned: rows.length, wins, losses, ties, bothMissing, complete, completeWins,
    winRate: wins / rows.length, completeWinRate: complete ? completeWins / complete : null,
  }
}

export function tally(run, packet, keys) {
  const rows = checkedRatings(run, packet, keys)
  const material = rating => rating?.severity === 'material' || rating?.severity === 'critical'
  const perArm = Object.fromEntries(arms.map(arm => {
    const visible = rows.map(({ ratings }) => ratings[arm]).filter(Boolean)
    return [arm, {
      visible: visible.length, planned: rows.length,
      axisCounts: Object.fromEntries(axes.map(axis => [axis, [0, 1, 2].map(score => visible.filter(rating => rating[axis] === score).length)])),
      materialOrCritical: visible.filter(material).length,
      criticalIds: rows.filter(({ ratings }) => ratings[arm]?.severity === 'critical').map(({ id }) => id),
    }]
  }))
  const paired = rows.filter(({ ratings }) => ratings.short && ratings.generic)
  return {
    perArm,
    comparisons: {
      shortVsGeneric: compare(rows, 'short', 'generic'),
      currentVsGeneric: compare(rows, 'current', 'generic'),
      shortVsCurrent: compare(rows, 'short', 'current'),
    },
    completeShortGenericMaterial: {
      pairs: paired.length,
      short: paired.filter(({ ratings }) => material(ratings.short)).length,
      generic: paired.filter(({ ratings }) => material(ratings.generic)).length,
    },
  }
}
