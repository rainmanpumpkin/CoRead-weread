import assert from 'node:assert/strict'
import { test } from 'node:test'
import { designCharacter } from './character-design.js'
import { characterVoice, DESIGN_PROMPT, DIALOGUE_VOICE_PROMPT, LENS_RETRY_PROMPT, REFERENCE_VOICE_PROMPT, REVIEW_VOICE_PROMPT } from './character-prompts.js'
import { characterFields } from '../shared/characters.js'

const sample = {
  name: '小满', lens: '留心小动作。', rhythm: '用两句短话。', stance: '听完再说自己的看法。',
  replies: ['那张收据写着谁欠谁呢，还没过去。', '我倒觉得钥匙留在桌边，是等她来拿的。'],
}
const sources = [{ title: 'Public reference', url: 'https://example.com/style', content: '他喜欢慢慢说，会在一句里含进两层意思。' }]
const privateExcerpt = '费先生把第三根蜡烛轻轻移到窗边，拿纸片盖住它的光，仿佛在等楼下某个脚步声。'
const base = { name: '原型', book: '', author: '', excerpt: '', choices: [], notices: [], sources }
const signal = new AbortController().signal

test('all subject kinds use one evidence-to-voice flow with source priority and reviewed examples', async () => {
  for (const kind of ['person', 'fictional', '']) {
    const calls = []
    const result = await designCharacter({ name: base.name, excerpts: [privateExcerpt] }, signal, async ([{ content }], options) => {
      calls.push(options.instruction)
      if (options.instruction === REFERENCE_VOICE_PROMPT) {
        const material = JSON.parse(content)
        assert.deepEqual(material.evidence[0], [1, '亲选场景', privateExcerpt])
        return JSON.stringify({ names: ['费先生'], habits: [
          { aspect: 'lens', source: 2, habit: '留意句子有没有第二层意思。' },
          { aspect: 'lens', source: 1, habit: '留意手上动作和嘴上说法是否对得上。' },
          { aspect: 'stance', source: 100, habit: '永远反驳。' },
          { aspect: 'stance', source: 2, habit: '先让对方把话讲完，再说哪一层意思被省掉了。' },
          { aspect: 'avoid', source: 1, habit: '沿用费先生的动作。' },
          { aspect: 'rhythm', source: 1, habit: privateExcerpt.replace('费先生', '他') },
          { aspect: 'rhythm', source: 2, habit: '模仿他那句“我是不是在和你一起散步？”' },
        ] })
      }
      assert.doesNotMatch(content, /第三根蜡烛|费先生|慢慢说|原型|永远反驳/)
      assert.match(options.instruction, /留意手上动作和嘴上说法是否对得上/)
      if (options.instruction.includes(REVIEW_VOICE_PROMPT)) {
        return JSON.stringify({ observation: 'Focus on which way the object goes.', reply: JSON.parse(content).读者.includes('收据')
          ? '收据揣进兜里，这笔账就还在。' : sample.replies[1] })
      }
      return sample.replies[Number(!content.includes('收据'))]
    }, async () => ({ ...base, sources: sources.map(source => ({ ...source, kind })) }))
    assert.equal(calls[0], REFERENCE_VOICE_PROMPT)
    assert.ok(!calls.includes(DESIGN_PROMPT))
    assert.equal(calls.filter(prompt => prompt.includes(REVIEW_VOICE_PROMPT)).length, 2)
    assert.equal(result.references.voiceFound, true)
    assert.equal(result.draft.backstory, '')
    assert.equal(result.draft.examples.length, 2)
    const saved = characterFields(result.draft)
    for (const prompt of [characterVoice(saved), characterVoice(saved, { note: true })]) {
      assert.match(prompt, /收据揣进兜里/)
      assert.doesNotMatch(prompt, /照亮生命|第三根蜡烛|费先生|编造的经历|一起散步/)
    }
  }
})

test('a copied observation can pass the structural checks when the reply adds a consequence', async () => {
  const personality = { ...sources[0], evidence: 'personality', kind: 'fictional', content: 'The host decides who may leave the room.' }
  let reviews = 0
  const result = await designCharacter({ name: 'Mira' }, signal, async ([{ content }], { instruction }) => {
    if (instruction === REFERENCE_VOICE_PROMPT) {
      return JSON.stringify({ habits: [
        { aspect: 'lens', source: 1, habit: '留意谁替别人做了决定。' },
        { aspect: 'stance', source: 1, habit: '先听完，再点明谁没有选择。' },
        { aspect: 'rhythm', source: 1, habit: '一句里先给判断，再补一个具体后果。' },
      ] })
    }
    if (!instruction.includes(REVIEW_VOICE_PROMPT)) assert.fail('unexpected prompt')
    reviews++
    const reader = JSON.parse(content).读者
    return JSON.stringify(reader.includes('收据')
      ? { observation: '邻居把收据折好塞进口袋。', reply: '收据进了邻居口袋，这笔钱就只能等他开口。' }
      : { observation: '他把备用钥匙摆在桌边。', reply: '钥匙还在桌边，她就得回来拿。' })
  }, async () => ({ ...base, name: 'Mira', sources: [personality] }))
  assert.equal(reviews, 2)
  assert.equal(result.draft.examples.length, 2)
  assert.equal(result.references.voiceFound, true)
})

test('audition does not delete uncertainty or analytic prefixes to accept a reply', async () => {
  const personality = { ...sources[0], evidence: 'personality', kind: 'fictional', content: 'The host decides who may leave the room.' }
  let reviews = 0
  const result = await designCharacter({ name: 'Mira' }, signal, async ([{ content }], { instruction }) => {
    if (instruction === REFERENCE_VOICE_PROMPT) {
      return JSON.stringify({ habits: [
        { aspect: 'lens', source: 1, habit: '留意谁替别人做了决定。' },
        { aspect: 'stance', source: 1, habit: '先听完，再点明谁没有选择。' },
        { aspect: 'rhythm', source: 1, habit: '一句里先给判断，再补一个具体后果。' },
      ] })
    }
    if (!instruction.includes(REVIEW_VOICE_PROMPT)) assert.fail('unexpected prompt')
    reviews++
    const reader = JSON.parse(content).读者
    const receipt = reader.includes('收据')
    if (!instruction.includes('Make one statement ending')) {
      return JSON.stringify(receipt
        ? { observation: '他没有问邻居什么时候还钱。', reply: '这说明收据还在他兜里，这笔账可能没清。' }
        : { observation: '他把备用钥匙推到桌子里面。', reply: '钥匙可能还在桌上，她回来就会看见。' })
    }
    return JSON.stringify({ observation, reply: receipt ? '收据留在邻居手里，什么时候还还是他说了算。' : '钥匙是往回推的，她走的时候可没拿到。' })
  }, async () => ({ ...base, name: 'Mira', sources: [personality] }))
  assert.equal(reviews, 4)
  assert.equal(result.draft.examples.length, 2)
  assert.equal(result.draft.examples[0].reply, '收据留在邻居手里，什么时候还还是他说了算。')
  assert.equal(result.draft.examples[1].reply, '钥匙是往回推的，她走的时候可没拿到。')
  assert.equal(result.references.voiceFound, true)
})

test('auditions retry hedged or analytic replies until each kept example is concrete', async () => {
  const personality = { ...sources[0], evidence: 'personality', kind: 'fictional', content: 'The host decides who may leave the room.' }
  const attempts = new Map()
  let reviews = 0
  const result = await designCharacter({ name: 'Mira' }, signal, async ([{ content }], { instruction }) => {
    if (instruction === REFERENCE_VOICE_PROMPT) {
      return JSON.stringify({ habits: [
        { aspect: 'lens', source: 1, habit: '留意谁替别人做了决定。' },
        { aspect: 'stance', source: 1, habit: '先听完，再点明谁没有选择。' },
        { aspect: 'rhythm', source: 1, habit: '一句里先给判断，再补一个具体后果。' },
      ] })
    }
    if (instruction === DIALOGUE_VOICE_PROMPT || instruction === LENS_RETRY_PROMPT) assert.fail('no extra evidence call expected')
    if (!instruction.includes(REVIEW_VOICE_PROMPT)) assert.fail('unexpected prompt')
    reviews++
    const reader = JSON.parse(content).读者
    attempts.set(reader, (attempts.get(reader) || 0) + 1)
    const retry = instruction.includes('Make one statement ending in 。')
    if (!retry) {
      return JSON.stringify(reader.includes('收据')
        ? { observation: '他可能不想催。', reply: '这说明他不在意这笔钱。' }
        : { observation: '她似乎想留他。', reply: '钥匙可能还在桌边。' })
    }
    return JSON.stringify(reader.includes('收据')
      ? { observation: '他没提什么时候还。', reply: '收据还在他兜里，这笔账就没清。' }
      : { observation: '他把钥匙推到桌角。', reply: '钥匙留在桌边，她回来就得先开口。' })
  }, async () => ({ ...base, name: 'Mira', sources: [personality] }))
  assert.equal(reviews, 4)
  assert.deepEqual([...attempts.values()], [2, 2])
  assert.equal(result.draft.examples.length, 2)
  assert.equal(result.references.voiceFound, true)
  for (const { reply } of result.draft.examples) {
    assert.doesNotMatch(reply, /可能|也许|或许|似乎|大概|未必|^这(?:说明|表明|意味|表示)|这反映了/u)
  }
})

test('mid-sentence analytic labels are rejected before an example is kept', async () => {
  const personality = { ...sources[0], evidence: 'personality', kind: 'fictional', content: 'The host decides who may leave the room.' }
  let reviews = 0
  const result = await designCharacter({ name: 'Mira' }, signal, async ([{ content }], { instruction }) => {
    if (instruction === REFERENCE_VOICE_PROMPT) {
      return JSON.stringify({ habits: [
        { aspect: 'lens', source: 1, habit: '留意谁替别人做了决定。' },
        { aspect: 'stance', source: 1, habit: '先听完，再点明谁没有选择。' },
        { aspect: 'rhythm', source: 1, habit: '一句里先给判断，再补一个具体后果。' },
      ] })
    }
    if (!instruction.includes(REVIEW_VOICE_PROMPT)) assert.fail('unexpected prompt')
    reviews++
    const reader = JSON.parse(content).读者
    const receipt = reader.includes('收据')
    if (reviews <= 2) {
      return JSON.stringify(receipt
        ? { observation: '邻居把收据折好塞进口袋。', reply: '收据进了邻居口袋，这说明这笔钱只能等他开口。' }
        : { observation: '他把备用钥匙摆在桌边。', reply: '钥匙还在桌边，这意味着她就得回来拿。' })
    }
    return JSON.stringify(receipt
      ? { observation: '邻居把收据折好塞进口袋。', reply: '收据进了邻居口袋，这笔钱就只能等他开口。' }
      : { observation: '他把备用钥匙摆在桌边。', reply: '钥匙还在桌边，她就得回来拿。' })
  }, async () => ({ ...base, name: 'Mira', sources: [personality] }))
  assert.equal(reviews, 4)
  assert.equal(result.draft.examples.length, 2)
  for (const { reply } of result.draft.examples) assert.doesNotMatch(reply, /这说明|这意味着/u)
})

test('generated audition outcomes stop at two examples and retry each rejected scene once', async () => {
  const details = new Map([
    ['收据', '收据进了邻居口袋，这笔钱就只能等他开口。'], ['钥匙', '钥匙还在桌边，她就得回来拿。'],
    ['椅子', '椅子挪开了，他还是得先开口。'], ['门把', '手还扣着门把，他就随时能走。'],
    ['空杯', '她只收空杯，那个人就不用立刻走。'], ['不急', '嘴上说不急，钟一响他就得走。'],
  ])
  const sceneOrder = [...details.keys()]
  for (let mask = 0; mask < 64; mask++) {
    const calls = new Map()
    const result = await designCharacter({ name: 'Mira' }, signal, async ([{ content }], { instruction }) => {
      if (instruction === REFERENCE_VOICE_PROMPT) return JSON.stringify({ habits: [
        { aspect: 'lens', source: 1, habit: '留意谁替别人做了决定。' },
        { aspect: 'rhythm', source: 1, habit: '一句里先给判断，再补一个具体后果。' },
      ] })
      assert.ok(instruction.includes(REVIEW_VOICE_PROMPT))
      const scene = sceneOrder.find(cue => JSON.parse(content).读者.includes(cue))
      const attempt = (calls.get(scene) || 0) + 1
      calls.set(scene, attempt)
      const passes = Boolean(mask & (1 << sceneOrder.indexOf(scene)))
      const observation = '有人把原来的安排变了。'
      return JSON.stringify({ observation, reply: passes && attempt === 2 ? details.get(scene) : '不着边际的回复。' })
    }, async () => ({ ...base, name: 'Mira' }))
    let expected = []
    let attempted = 0
    for (let index = 0; index < sceneOrder.length && expected.length < 2; index += 2) {
      attempted += 2
      expected.push(...sceneOrder.slice(index, index + 2).filter((_, offset) => mask & (1 << (index + offset))))
    }
    expected = expected.slice(0, 2)
    assert.deepEqual([...calls.keys()], sceneOrder.slice(0, attempted), `case ${mask}`)
    assert.ok([...calls.values()].every(count => count === 2))
    assert.deepEqual(result.draft.examples.map(example => example.reply), expected.map(scene => details.get(scene)))
    assert.equal(result.references.voiceFound, expected.length === 2)
  }
})

const scenes = [
  ['收据', '收据进了邻居口袋，这笔钱就只能等他开口。'], ['钥匙', '钥匙还在桌边，她就得回来拿。'],
  ['椅子', '椅子挪开了，他还是得先开口。'], ['门把', '手还扣着门把，他就随时能走。'],
  ['空杯', '她只收空杯，那个人就不用立刻走。'], ['不急', '嘴上说不急，钟一响他就得走。'],
]
const habits = JSON.stringify({ habits: [
  { aspect: 'lens', source: 1, habit: '留意谁替别人做了决定。' },
  { aspect: 'rhythm', source: 1, habit: '一句里先给判断，再补一个具体后果。' },
] })
const observation = '有人把原来的安排变了。'

test('malformed citations cannot override reader-selected evidence or stop draft generation', async () => {
  for (const invalidSource of ['unknown', { valueOf: null, toString: null }]) {
    const result = await designCharacter({ name: 'Mira', excerpts: [privateExcerpt] }, signal, async ([{ content }], { instruction }) => {
      if (instruction === REFERENCE_VOICE_PROMPT) {
        assert.deepEqual(JSON.parse(content).evidence.map(([id, kind]) => [id, kind]),
          [[1, '亲选场景'], [2, '粘贴参考'], [3, '公开资料']])
        return JSON.stringify({ habits: [
          { aspect: 'lens', source: 3, habit: '留意一句话有几层意思。' },
          { aspect: 'lens', source: invalidSource, habit: '留意谁先说话。' },
          { aspect: 'lens', source: 2, habit: '留意一句话漏掉了哪个字。' },
          ...JSON.parse(habits).habits,
        ] })
      }
      assert.ok(instruction.includes(REVIEW_VOICE_PROMPT))
      const reader = JSON.parse(content).读者
      return JSON.stringify({ observation, reply: scenes.find(([cue]) => reader.includes(cue))[1] })
    }, async () => ({ ...base, name: 'Mira', excerpt: '她听见最后一句少了一个字。' }))
    assert.match(result.draft.traits, /留意谁替别人做了决定/u)
    assert.equal(result.references.voiceFound, true)
  }
})

test('every first/retry outcome preserves the accepted prefix while skipping a retry that cannot make the draft', async () => {
  let baselineCalls = 0
  let actualCalls = 0
  let casesSavingOneCall = 0
  // The model may accept a scene immediately, only on retry, or never.
  for (let code = 0; code < 3 ** scenes.length; code++) {
    const outcomes = scenes.map((_, i) => Math.floor(code / 3 ** i) % 3)
    const attempts = Array(scenes.length).fill(0)
    const result = await designCharacter({ name: 'Mira' }, signal, async ([{ content }], { instruction }) => {
      if (instruction === REFERENCE_VOICE_PROMPT) return habits
      const reader = JSON.parse(content).读者
      const index = scenes.findIndex(([cue]) => reader.includes(cue))
      const attempt = ++attempts[index]
      if (index % 2 === 0) await Promise.resolve() // The later scene can finish first.
      return JSON.stringify({ observation, reply: attempt === outcomes[index] ? scenes[index][1] : '不着边际的回复。' })
    }, async () => ({ ...base, name: 'Mira' }))
    const accepted = outcomes.flatMap((attempt, index) => attempt ? [index] : []).slice(0, 2)
    const lastPair = accepted.length === 2 ? Math.floor(accepted[1] / 2) : 2
    const expectedAttempts = outcomes.map((attempt, index) => {
      if (Math.floor(index / 2) > lastPair) return 0
      return attempt === 1 || (index % 2 === 1 && accepted[1] === index - 1 && outcomes[index - 1] === 1) ? 1 : 2
    })
    const previousAttempts = outcomes.map((attempt, index) => index >= (lastPair + 1) * 2 ? 0 : attempt === 1 ? 1 : 2)
    assert.deepEqual(attempts, expectedAttempts, `case ${code}`)
    assert.deepEqual(result.draft.examples.map(example => example.reply), accepted.map(index => scenes[index][1]), `case ${code}`)
    assert.equal(result.references.voiceFound, accepted.length === 2)
    const before = previousAttempts.reduce((sum, count) => sum + count, 0)
    const after = attempts.reduce((sum, count) => sum + count, 0)
    baselineCalls += before
    actualCalls += after
    if (after < before) casesSavingOneCall++
  }
  assert.deepEqual({ baselineCalls, actualCalls, casesSavingOneCall }, { baselineCalls: 4050, actualCalls: 3962, casesSavingOneCall: 88 })
})

test('cancellation before or during lookup, extraction, first attempt, or retry cannot produce a draft', async () => {
  for (const stop of ['before lookup', 'lookup', 'extraction', 'first attempt', 'retry']) {
    const controller = new AbortController()
    const steps = []
    const cancel = new Error(stop)
    if (stop === 'before lookup') controller.abort(cancel)
    await assert.rejects(designCharacter({ name: 'Mira' }, controller.signal, async (_messages, options) => {
      const step = options.instruction === REFERENCE_VOICE_PROMPT ? 'extraction'
        : options.instruction.includes('Make one statement ending') ? 'retry' : 'first attempt'
      steps.push([step, options.signal, controller.signal.aborted])
      if (step === stop) controller.abort(cancel)
      return step === 'extraction' ? habits : '{}'
    }, async (_reference, _name, lookupSignal) => {
      steps.push(['lookup', lookupSignal, controller.signal.aborted])
      if (stop === 'lookup') controller.abort(cancel)
      return { ...base, name: 'Mira' }
    }), error => error === cancel)
    assert.deepEqual(steps.map(([step]) => step), {
      'before lookup': [], lookup: ['lookup'], extraction: ['lookup', 'extraction'],
      'first attempt': ['lookup', 'extraction', 'first attempt'], retry: ['lookup', 'extraction', 'first attempt', 'first attempt', 'retry'],
    }[stop])
    assert.ok(steps.every(([, actualSignal, aborted]) => actualSignal === controller.signal && !aborted))
  }
})

test('receipt scene rejects known contradiction patterns without establishing factual entailment', async () => {
  const privateDetail = '难得一遇的午夜列车穿过山谷和荒原'
  const replies = [
    [reader => reader.split('。')[0] + '。', false],
    [() => '收据？', false],
    [() => '收据藏在雪原剧场的红幕布里面。', false],
    [() => `收据，${privateDetail.split('').join('，')}。`, false],
    [() => '有垫钱这回事，这笔账还在。', false], // The prompt asks for the specific receipt cue.
    [() => '收据还在，邻居得按时还钱。', false],
    [() => '邻居没拿收据，这笔钱就全指望他认账了。', false],
    [() => '收据只是个凭据，又不必按时还。', true],
    [() => scenes[0][1], true],
    [() => '收据还在，周五之前这笔账就得结清。', true], // Unsupported specifics outside the lexical guard can still pass.
  ]
  for (const [replyFor, accepted] of replies) {
    const result = await designCharacter({ name: 'Mira' }, signal, async ([{ content }], { instruction }) => {
      if (instruction === REFERENCE_VOICE_PROMPT) return JSON.stringify({ ...JSON.parse(habits), names: ['雪原剧场'] })
      const reader = JSON.parse(content).读者
      if (reader.includes('收据')) assert.match(instruction, /没有还款期限/u)
      const reply = reader.includes('收据') ? replyFor(reader) : reader.includes('钥匙') ? scenes[1][1] : ''
      return JSON.stringify({ observation, reply })
    }, async () => ({ ...base, name: 'Mira', excerpt: `他搭上${privateDetail}。` }))
    assert.equal(result.draft.examples.some(example => example.reader.includes('收据')), accepted)
    assert.equal(result.references.voiceFound, accepted)
  }
})

test('ambiguous identities do no inference; biography-only and original drafts cannot claim a sourced voice', async () => {
  const never = () => assert.fail('Ambiguous identities should not start generation')
  const ambiguous = await designCharacter({ excerpts: [privateExcerpt] }, signal, never,
    async () => ({ ...base, notices: ['confirm-match'] }))
  assert.ok(!ambiguous.draft)
  assert.equal(ambiguous.references.voiceFound, false)
  for (const kind of ['person', '']) {
    const result = await designCharacter({ name: 'Mira', inspirationOnly: !kind }, signal, async ([{ content }], { instruction }) => {
      if (instruction === DESIGN_PROMPT) return JSON.stringify({ ...sample,
        stance: '把对方的话接过来，拿个例子回应：‘那次聚会，张三没来。’',
        rhythm: '先听，再用一句「对，你说得对」来收尾。' })
      assert.notEqual(instruction, REFERENCE_VOICE_PROMPT)
      return sample.replies[Number(!content.includes('收据'))]
    }, async () => ({ ...base, name: 'Mira', sources: kind ? [{ ...sources[0], kind, content: '' }] : [] }))
    assert.equal(result.draft.name, 'Mira')
    assert.equal(result.references.voiceFound, false)
    assert.doesNotMatch(result.draft.traits, /张三|你说得对/u)
  }
})

test('two audition samples do not turn one repeated conversational line into cadence evidence', async () => {
  const dialogue = { ...sources[0], evidence: 'dialogue', kind: 'fictional', content:
    'Friends | I could have sworn you wanted a favor.\nIf wary | I could have sworn you wanted a favor!\nBattle | Keep your eyes on your enemy.' }
  const result = await designCharacter({ name: 'Mira' }, signal, async ([{ content }], { instruction }) => {
    if (instruction === REFERENCE_VOICE_PROMPT) {
      assert.doesNotMatch(content, /Battle|enemy/)
      return habits
    }
    assert.ok(instruction.includes(REVIEW_VOICE_PROMPT))
    const reader = JSON.parse(content).读者
    return JSON.stringify({ observation, reply: scenes[Number(!reader.includes('收据'))][1] })
  }, async () => ({ ...base, name: 'Mira', sources: [dialogue] }))
  assert.equal(result.draft.examples.length, 2)
  assert.equal(result.references.voiceFound, false)
  assert.deepEqual(result.references.notices, ['cadence-unavailable'])
  assert.doesNotMatch(result.draft.traits, /节奏：/u)
})

test('a cadence present in extraction but dropped by the traits limit cannot qualify a sourced draft', async () => {
  const directions = JSON.parse(habits)
  directions.habits[0].habit = directions.habits[0].habit.padEnd(195, '甲')
  directions.habits[1].habit = directions.habits[1].habit.padEnd(195, '乙')
  directions.habits.push({ aspect: 'stance', source: 1, habit: '拿具体的字眼说事。'.padEnd(195, '丙') })
  const personality = { ...sources[0], evidence: 'personality', kind: 'fictional' }
  const result = await designCharacter({ name: 'Mira', brief: '丁'.repeat(350) }, signal, async ([{ content }], { instruction }) => {
    if (instruction === REFERENCE_VOICE_PROMPT) return JSON.stringify(directions)
    const reader = JSON.parse(content).读者
    return JSON.stringify({ observation, reply: scenes[Number(!reader.includes('收据'))][1] })
  }, async () => ({ ...base, name: 'Mira', sources: [personality] }))
  assert.ok(result.draft.traits.length < 900)
  assert.equal(result.draft.examples.length, 2)
  assert.equal(result.references.voiceFound, false)
  assert.deepEqual(result.references.notices, ['cadence-unavailable'])
  assert.doesNotMatch(result.draft.traits, /节奏：/u)
})

test('review rejects off-topic replies, leaked names and model labels; cancellation stops the draft', async () => {
  const controller = new AbortController()
  const noSources = async () => ({ ...base, sources: [] })
  const makeDraft = async ([{ content }], { instruction }) => {
    if (instruction === DESIGN_PROMPT) return JSON.stringify(sample)
    if (!instruction.includes(REVIEW_VOICE_PROMPT)) return '不着边际的回复。'
    return JSON.stringify({ observation: 'New interpretation', reply: content.includes('收据')
      ? '她把收据那只留给自己。可用细节：收据' : '他把钥匙放这儿，因为原型以前来过。' })
  }
  const invalid = await designCharacter({ name: base.name }, signal, makeDraft, noSources)
  assert.deepEqual(invalid.draft.examples, [])
  assert.ok(invalid.references.notices.includes('draft-incomplete'))
  await assert.rejects(designCharacter({ name: base.name }, controller.signal, async (messages, options) => {
    if (options.instruction.includes(REVIEW_VOICE_PROMPT)) controller.abort()
    return makeDraft(messages, options)
  }, noSources), { name: 'AbortError' })
})

test('a linked wiki without a usable lens does not silently produce a generic sourced profile', async () => {
  const link = { ...sources[0], evidence: 'dialogue', kind: 'fictional', content: 'Friends | I could have sworn you wanted a favor.' }
  const result = await designCharacter({ name: base.name }, signal, async (_messages, options) => {
    assert.ok([REFERENCE_VOICE_PROMPT, DIALOGUE_VOICE_PROMPT, LENS_RETRY_PROMPT].includes(options.instruction))
    return JSON.stringify({ habits: [{ aspect: 'rhythm', source: 1, habit: 'Use polite understatement to deflect a pointed question.' }] })
  }, async () => ({ ...base, sources: [link] }))
  assert.equal(result.draft, undefined)
  assert.deepEqual(result.references.notices, ['voice-unavailable'])
  assert.equal(result.references.sources[0].url, link.url)
})

test('a wiki lens rejected by validation is retried using only the evidence offered for that lens', async () => {
  const personality = { ...sources[0], evidence: 'personality', kind: 'fictional', content: 'The host conceals private amnesia and keeps the only key.' }
  const dialogue = { ...sources[0], evidence: 'dialogue', content: 'Friends | Do you want a favor?\nFriends | Well. Save it for later.' }
  for (const [source, habit, aspect] of [[1, 'Follow the host and say “I know best.”'], [2, 'Notice which decisions the host reserves.'],
    [1, 'I look for the amnesia concealed by everyday politeness.'], [1, 'I look for clues to my identity.'],
    [1, 'I recall my own lonely childhood and feel empathy for the rejected.'],
    [1, '我反复强调‘无论我如何努力’这句台词，以增强真实感。'],
    [1, '我用言辞和行动展示我的聪明和机智。'],
    [1, '我轻视小种族，尤其是精灵，用言语贬低他们。'],
    [1, '我保持距离，不轻易透露个人信息，直到确信对方值得信任。'],
    [1, '我不会轻易透露自己的过去，但会通过旁敲侧击的方式让朋友猜出一些线索。'],
    [1, '我避免直接说出自己的真实感受，而是通过暗示和微妙的言辞来表达。'],
    [1, '先肯定对方观点，再引入新话题。'],
    [1, '我主动提出亲密行为，但并非出于真心，而是为了获得对方的好感。'],
    [1, '我愿意为了自己的利益牺牲他人，即使这违背了我的原则。'],
    [1, '我寻找角色的矛盾之处，尤其是表面友好与内心真实态度之间的差异。'],
    [1, '我观察玩家如何通过互动揭示我的真实性格。'],
    [1, '这反映了她在掩饰自己的真实感受。'],
    [1, '留意他提到过去的奴隶生活时的语气。'],
    [1, '留意读者是否批评他被动攻击的性格。'],
    [1, '先听他说话，再评估他的言辞是否真诚。', 'stance'],
    [1, '先听他说话，再观察他的表情和肢体语言。', 'stance'],
    [1, '别轻易相信他的话，把他的言辞与行为对比。', 'stance'],
    [1, '先重复对方的担忧，再用幽默化解。', 'rhythm']]) {
    let attempts = 0
    const result = await designCharacter({ name: 'Mira' }, signal, async ([{ content }], { instruction }) => {
      if (instruction === REFERENCE_VOICE_PROMPT) return JSON.stringify({ habits: [{ aspect: aspect || 'lens', source, habit }] })
      if (instruction === DIALOGUE_VOICE_PROMPT) return '{"habits":[]}'
      if (instruction === LENS_RETRY_PROMPT) {
        attempts++
        assert.deepEqual(JSON.parse(content).evidence.map(([id]) => id), [1])
        return '{"lens":"autonomy","source":1}'
      }
      return JSON.stringify({ observation: 'Notice who keeps the choice open.', reply: sample.replies[Number(!content.includes('收据'))] })
    }, async () => ({ ...base, name: 'Mira', sources: [personality, dialogue] }))
    assert.equal(attempts, 1)
    assert.match(result.draft.traits, /谁能说不、反悔或者离开/u)
    assert.doesNotMatch(result.draft.traits, /I know best|host reserves|amnesia|童年|台词|真实感|展示我的|轻视|贬低|保持距离|透露个人信息|轻易透露|真实感受|先肯定对方|亲密行为|牺牲他人|寻找角色|观察玩家|这反映了|奴隶生活|评估他的言辞|用幽默化解|别轻易相信|读者是否批评/u)
    assert.match(result.draft.traits, /多用短句；先点出疑处，再说判断/u)
    assert.doesNotMatch(result.draft.traits, /常在一句里|落到一句判断就停/u)
    assert.equal(result.references.voiceFound, true)
  }
})
