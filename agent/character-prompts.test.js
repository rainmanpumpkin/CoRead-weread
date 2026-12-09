import assert from 'node:assert/strict'
import { test } from 'node:test'
import { characterFields } from '../shared/characters.js'
import {
  characterVoice, DESIGN_PROMPT, DIALOGUE_VOICE_PROMPT, directQuestion, memoryRewrite, naturalVoice,
  readingReply, READING_REPLY_PROMPT, REFERENCE_VOICE_PROMPT, REVIEW_VOICE_PROMPT, spokenReply,
} from './character-prompts.js'

test('the displayed character reply excludes its private observation and JSON fields', () => {
  for (const [start, end] of [['', ''], ['```json\n', '\n```']]) {
    assert.equal(readingReply(start + JSON.stringify({ observation: 'A private intermediate judgment.', reply: '收据还在，这笔账就没完。' }) + end),
      '收据还在，这笔账就没完。')
    assert.equal(readingReply(start + JSON.stringify({ observation: 'Private analysis only.' }) + end), '')
    assert.equal(readingReply(start + JSON.stringify({ observation: 'A private judgment.', reply: '她这样改，是想给自己留退路。' }) + end),
      '她这样改，是想给自己留退路。')
    assert.equal(readingReply(start + JSON.stringify({ observation: 'A private judgment.', reply: '她这样改，是不是更容易说出口？' }) + end), '')
  }
})

test('code fences are filtered for display while raw model metadata remains parseable', () => {
  for (const language of ['', 'text', 'md', 'json']) {
    for (const padding of ['', ' ', '\n', '\n\n  ']) {
      const block = '```' + language + '\n【PROFILE_REWRITE】' + padding + '读者喜欢短句。\n【SOUL_REWRITE】' + padding + '留意反差。\n```'
      assert.deepEqual(memoryRewrite(block), ['读者喜欢短句。', '留意反差。'])
      assert.equal(spokenReply(`看这里。\n${block}\n再看下一句。`), '看这里。\n\n再看下一句。')
      assert.equal(spokenReply(block), '')
      assert.equal(memoryRewrite(block.replace('留意反差。', '')), null)
    }
  }
})

const presets = {
  warm: '温和、自在',
  direct: '直率、有主见',
  close: '细读型',
}

test('chat strips generic bookends and inline model metadata without removing a specific question', () => {
  assert.equal(spokenReply('搭子：这挺有意思的。她把杯子往里推了一寸。你觉得呢？【TAKEAWAY】留意杯子。'), '她把杯子往里推了一寸。')
  assert.equal(spokenReply('确实，她先挪了杯子。前一句里也有第二只杯子吗？'), '她先挪了杯子。前一句里也有第二只杯子吗？')
  assert.equal(spokenReply('我认为法律并非完美。你对法律有什么看法呢？'), '我认为法律并非完美。')
  assert.equal(spokenReply('你怎么看？'), '你怎么看？')
  assert.equal(spokenReply('确实有两只杯子。'), '确实有两只杯子。')
})

test('displayed character replies drop hedges that would make the judgment sound evasive', () => {
  assert.equal(readingReply(JSON.stringify({
    observation: 'A private judgment.', reply: '法律可能保护弱者，但有时候也会限制自由。',
  })), '法律保护弱者，但也会限制自由。')
  assert.equal(readingReply(JSON.stringify({ observation: 'x', reply: '她这样改，是想给自己留退路。' })),
    '她这样改，是想给自己留退路。')
})

test('a direct question gets an answer instead of a bounced-back follow-up', () => {
  assert.equal(spokenReply('我更倾向于从实际效果来考量法律。你怎么看法律呢？'), '我更倾向于从实际效果来考量法律。')
  assert.equal(readingReply(JSON.stringify({
    observation: 'A private judgment.', reply: '我看法律先看它保护了谁。你认为法律公平吗？',
  })), '我看法律先看它保护了谁。')
  assert.equal(spokenReply('她先挪了杯子。前一句里也有第二只杯子吗？'), '她先挪了杯子。前一句里也有第二只杯子吗？')
  assert.equal(spokenReply('你怎么看？'), '你怎么看？')
})

test('voice and design prompts ban dispositional, meta and hedge filler', () => {
  for (const prompt of [naturalVoice, READING_REPLY_PROMPT, REFERENCE_VOICE_PROMPT, DIALOGUE_VOICE_PROMPT, DESIGN_PROMPT, REVIEW_VOICE_PROMPT]) {
    assert.match(prompt, /(?:可能|也许|或许|似乎|大概|未必)/u)
  }
  for (const phrase of ['我寻找角色的矛盾之处', '我观察玩家', '我主动提出亲密行为', '我避免直接说出自己的真实感受', '我先肯定对方观点', '我保持距离', '这反映了']) {
    assert.ok(REFERENCE_VOICE_PROMPT.includes(phrase), phrase)
  }
  assert.match(DIALOGUE_VOICE_PROMPT, /must not begin with 我/u)
  assert.match(REFERENCE_VOICE_PROMPT, /only discuss how the role was written, voiced, played or received/u)
  assert.match(DESIGN_PROMPT, /lens 以「留意」开头/u)
  assert.match(DESIGN_PROMPT, /不写「我是一个……的人」/u)
  assert.match(READING_REPLY_PROMPT, /示例只示范判断怎样落到后果，不是当前选段或问题/u)
  assert.match(READING_REPLY_PROMPT, /第一句就回答，不要只讲一般道理，不要先问读者/u)
  assert.match(READING_REPLY_PROMPT, /先用「留意」挑一个判断/u)
  assert.match(REVIEW_VOICE_PROMPT, /不要用「因此」「这让他\/她」「失去了……的机会」/u)
  const prompt = characterVoice(characterFields({ name: '小岚', tone: 'custom', traits: '语气冷淡。' }))
  assert.match(prompt, /不用「取决于」「双刃剑」/u)
  assert.match(prompt, /不先问读者/u)
  assert.match(prompt, /结尾不把问题抛回去/u)
})

test('a question typed as a test passage is answered instead of treated as a quotation', () => {
  for (const value of ['你怎么看待法律', '你怎么看待法律？', '请问，你会怎么选？', '你觉得他该走吗?']) {
    assert.equal(directQuestion(value), true, value)
  }
  for (const value of ['法律应当服务于社会。', '他问：“你怎么看？”', '你怎么看待法律？然后他走了。', '《你怎么看》是一本书。', '']) {
    assert.equal(directQuestion(value), false, value)
  }
})

test('written personality takes precedence over every preset in chat and occasional notes', () => {
  const traits = '语气冷淡，避免安抚；用短句指出分歧。'
  const makePrompt = (tone, traits, note) => characterVoice(characterFields({ name: '小岚', tone, traits }), { note })
  for (const note of [false, true]) {
    const custom = makePrompt('custom', traits, note)
    assert.ok(custom.includes(traits))
    for (const [tone, label] of Object.entries(presets)) {
      assert.equal(makePrompt(tone, traits, note), custom)
      assert.ok(makePrompt(tone, '  ', note).includes(label))
    }
  }
})

test('occasional notes preserve the voice without offering chat follow-ups or using reading memory', () => {
  for (const length of ['short', 'roomy']) {
    const profile = characterFields({ length, traits: '喜欢抓住没说完的半句。', memory: '读者习惯先读序言。',
      examples: [{ reader: '我没看懂。', reply: '你留意到他改口了吗？' }] })
    const chat = characterVoice(profile)
    const note = characterVoice(profile, { note: true })
    for (const prompt of [chat, note]) {
      assert.ok(prompt.includes(profile.traits))
      assert.ok(prompt.includes(profile.examples[0].reply))
    }
    assert.ok(chat.includes(profile.memory))
    assert.match(chat, /没法回应时才问一个具体问题/)
    assert.ok(!note.includes(profile.memory))
    assert.match(note, /不提问，不请读者回应，即使示例中有问句/)
    assert.doesNotMatch(note, /没法回应时才问|平常一两句|有必要时展开/)
  }
})
