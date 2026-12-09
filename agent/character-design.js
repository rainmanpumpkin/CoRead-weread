import { definition, text } from '../shared/characters.js'
import { DESIGN_PROMPT, DIALOGUE_EXAMPLE, DIALOGUE_VOICE_PROMPT, LENS_RETRY_PROMPT, readingLenses, REFERENCE_VOICE_PROMPT, REVIEW_VOICE_PROMPT } from './character-prompts.js'
import { characterReferences } from './character-references.js'

const aspects = { lens: '留意', stance: '接话', rhythm: '节奏', avoid: '避免' }
const auditions = [
  [
    { reader: '他替邻居垫了钱，把收据放桌上，说什么时候还都行。邻居把收据折好塞进口袋。我觉得这事已经过去了。', cues: ['收据', '口袋', '垫'] },
    { reader: '他把备用钥匙摆在桌边，等她走了又往里推。我觉得他是想把钥匙还给她。', cues: ['钥匙', '桌边', '往里推'] },
  ],
  [
    { reader: '她听完，先把椅子往旁边挪了挪。我觉得她是想让他坐下说。', cues: ['椅子', '坐下', '挪'] },
    { reader: '他回了一声「行」，手还按在门把上。我看他已经答应了。', cues: ['门把', '答应', '「行」'] },
  ],
  [
    { reader: '她只收走了空杯，把那杯没喝完的留下。我觉得她还给人留了点时间。', cues: ['空杯', '没喝完', '留下'] },
    { reader: '他说「不急」，转脸看了一眼钟。我觉得他是真不在意。', cues: ['不急', '钟', '在意'] },
  ],
]

function modelObject(content) {
  const body = content.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')
  try { return JSON.parse(body) } catch {
    const parts = body.split('\n').filter(line => line.trim())
    if (parts.length < 2 || !parts.every(line => /^\s*\{.*\}\s*$/u.test(line))) return null
    try { return Object.assign({}, ...parts.map(part => JSON.parse(part))) } catch { return null }
  }
}

function comparable(value) {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
}

const dialogueKind = '目标角色对白（带条件）'

function evidenceLines({ kind, content }) {
  return (kind === dialogueKind ? content.split('\n') : content.split(/\n+|(?<=[。！？])|(?<=[.!?])\s+/u))
    .map(line => line.trim()).filter(line => line.length >= 8).slice(0, 32)
}

function containsName(value, name) {
  if (name.length < 2) return false
  if (/\p{Script=Han}/u.test(name)) return value.includes(name)
  return new RegExp(`(?<![\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(value)
}

function materialFilter(names, passages) {
  const subjects = names.map(comparable)
  const compactText = value => comparable(value).replace(/[\p{P}\s]/gu, '')
  const sources = passages.map(compactText)
  return value => {
    const candidate = comparable(value)
    if (subjects.some(name => containsName(candidate, name))) return false
    // Exclude substantial verbatim overlap, while allowing ordinary short phrases.
    const compact = compactText(candidate)
    const limit = /\p{Script=Han}/u.test(compact) ? 14 : 24
    for (let i = 0; i <= compact.length - limit; i++) {
      const fragment = compact.slice(i, i + limit)
      if (sources.some(source => source.includes(fragment))) return false
    }
    return true
  }
}

function properNames(sources) {
  return sources.flatMap(source => [...source.matchAll(/\b(?:[A-Z][a-z]+[A-Z][a-z]+|[A-Z][a-z]+)(?:[’'][a-z]+)?(?: [A-Z][a-z]+)*\b/g)]
    .filter(match => match.index > 0 && !/[.!?\n]\s*$/u.test(source.slice(Math.max(0, match.index - 4), match.index)))
    .map(match => match[0].replace(/[’']s$/u, '')))
}

function sourceTerms(sources) {
  const storyTerms = /\b(?:amnesia(?:c)?|vampires?|gnomes?|tadpoles?|mind flayers?|party members?|goddess|game mechanics)\b/giu
  return sources.flatMap(source => [...source.matchAll(storyTerms)].map(match => match[0]))
}

function maskNames(value, names) {
  for (const name of names) {
    if (!name || !/^[a-z][\p{L}\p{N}'’ -]+$/iu.test(name)) continue
    const key = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    value = value.replace(new RegExp(`(?<![\\p{L}])${key}(?![\\p{L}])`, 'giu'), 'the person')
  }
  return value
}

const habitMeta = /(?:角色|玩家|原型|演员|声优|配音|作者|编剧|创作者|制作组?|设计师?|设定|剧情|故事|作品|原作|系列|粉丝|观众|读者|评论|评价|媒体|游戏|动画|漫画|电影|小说|台词|战斗|技能|关卡|对话)/u
const habitAnalytic = /这(?:反映|体现|折射|象征|代表)了?/u
const habitDisposition = /(?:避免|拒绝|不愿|不敢|不轻易)(?:直接)?(?:说出|表达|谈论|提及|承认|面对)(?:自己的|我的)?(?:真实)?(?:感受|想法|情感|过去|需要|脆弱)|(?:保持|拉开|维持)(?:一定|一段|适当)?的?(?:距离|界限|边界)|(?:先|首先)(?:肯定|认同|同意|附和|承认|迎合|赞美|夸奖)(?:一下)?(?:对方|你|读者|他人)?的?(?:观点|看法|说法|假设|判断|结论|立场|情绪|感受|担忧)|别轻易(?:相信|信任|透露|交出)/u
const habitMindReading = /(?:寻找|猜测|揣测|推测|判断|评估|检验|验证|观察)[^。]{0,10}(?:动机|弱点|内心|心思|真实想法|真实感受|真实意图|真诚|性格)|(?:观察|看|留意)[^。]{0,6}(?:表情|肢体|反应|神态)/u
const habitBiography = /(?:奴隶|吸血鬼|精灵|矮人|地精|种族|童年|往事|身世|故乡|王国|城堡|过去的生活|过去的经历|过去的记忆)/u
const sentenceMove = /先|再|然后|最后|开头|收尾|结尾|句尾|半句|一句|句|短句|长句|反问|停顿|转折|改口|重复|措辞|字眼|语气|点明|点破|拆穿|顺着|接住|接话|说|问|答|停|补|落|收|把|拿|用/u
const turnRemark = /话|句|说|问|答|结论|说法|判断|观点|措辞|字眼|半句|反问|接|点明|点破|拆穿|改口|把|拿|判断/u
const rhythmShape = /句|半句|半拍|开头|结尾|收尾|反问|停顿|转折|短句|长句|判断|后果|代价|措辞|字眼|语气|句尾/u
const lensOpening = /^(?:我)?(?:留[意心]|注意|看|读|找|盯|观察)/u

function directionalHabit(aspect, line) {
  if (habitMeta.test(line) || habitAnalytic.test(line) || habitDisposition.test(line) || habitMindReading.test(line) || habitBiography.test(line)) return false
  if (/^先(?:听|等)(?:他|她|对方|你|读者)/u.test(line)) return false
  if (aspect === 'lens') return lensOpening.test(line)
  if (aspect === 'stance') return !/^(?:我|本人)/u.test(line) && sentenceMove.test(line) && turnRemark.test(line)
  if (aspect === 'rhythm') return !/^(?:我|本人)/u.test(line) && sentenceMove.test(line) && rhythmShape.test(line)
  return true
}

function derivedRhythm(lines) {
  const speeches = lines.map(([, kind, content]) => kind === dialogueKind ? content.split('|').slice(1).join('|').trim() : content)
    .map(speech => speech.replace(/\s*\([^()]*\)\s*$/u, '').replace(/^["“「『]|["”」』]$/gu, '').trim())
    .filter(Boolean)
  const sentences = speeches.flatMap(speech => speech.split(/[。！？!?]+/u).map(line => line.trim()).filter(Boolean))
  if (!sentences.length) return ''
  const average = sentences.reduce((total, line) => total + line.length, 0) / sentences.length
  const questions = (speeches.join('').match(/[？?]/gu) || []).length / sentences.length
  const exclaims = (speeches.join('').match(/[！!]/gu) || []).length / sentences.length
  const opening = average >= 24 ? '句子偏长，一句话里再套一层解释' : average <= 10 ? '多用短句' : '句子长短相间'
  const closing = questions >= 0.3 ? '用反问收尾' : exclaims >= 0.2 ? '偶尔用感叹加重语气' : '说完判断就停'
  return `${opening}；${closing}。`
}

function definiteSpeech(value) {
  return value
    .replace(/^(?:这(?:说明|意味着|表明|表示)|所以|因此)[，,]?\s*/u, '')
    .replace(/^确实[，,]\s*/u, '')
    .replace(/(?:可能|也许|或许|似乎|大概)/gu, '')
    .replace(/(?:有时候|有时)/gu, '')
    .replace(/\s{2,}/gu, ' ')
    .trim()
}

function sharesContent(value, reader) {
  const compact = input => comparable(input).replace(/[^\p{Script=Han}\p{L}\p{N}]/gu, '')
  const source = compact(reader)
  const candidate = compact(value)
  const skip = /[的了是我他她你它这那就也还又在和与把被给对从到说看里上下中一二两不没有]/u
  for (let i = 0; i <= candidate.length - 2; i++) {
    const pair = candidate.slice(i, i + 2)
    if (skip.test(pair[0]) || skip.test(pair[1])) continue
    if (source.includes(pair)) return true
  }
  return false
}

function checkedExample({ reader, cues }, observation, reply, safe) {
  const insight = comparable(observation)
  if (!insight || insight === comparable(reply) || insight.length < 8) return null
  const copied = comparable(reader).includes(insight)
  const onTopic = cues.some(cue => reply.includes(cue)) || sharesContent(reply, reader)
  if (!onTopic || comparable(reply).includes(comparable(reader))) return null
  if (copied && !/(?:不能|失去|再也|就得|只能|无法|没|不用|不必|晚了|错过)/u.test(reply)) return null
  if (reply.length > 100 || reply.length < 6 || /[?？\n]|(?:你这样|你多心|读者[：:]|搭子[：:]|回复[：:]|可用细节[：:])|https?:\/\/|```|【/u.test(reply) || !safe(reader) || !safe(reply)) return null
  const hedged = /(?:未必|不一定|某种程度上|在某种程度上)/u
  const analytic = /(?:这(?:反映|体现|折射|象征|代表|说明|意味着|表明|表示)了?|双刃剑|取决于|见仁见智|因人而异)/u
  const biography = /(?:奴隶|吸血鬼|精灵|矮人|地精|种族|童年|往事|身世|角色|玩家|台词|战斗技能)/u
  if (hedged.test(observation) || hedged.test(reply) || analytic.test(observation) || analytic.test(reply)) return null
  if (biography.test(observation) || biography.test(reply)) return null
  if (reader.split(/[。！？]/u).some(sentence => sentence.length >= 8 && reply.includes(sentence))) return null
  const restatement = reader.split(/[。！？]/u).findLast(Boolean)?.replace(/^我(?:觉得|看)/u, '')
  if (restatement?.length >= 5 && reply.includes(restatement)) return null
  return { reader, reply }
}

export async function designCharacter(job, signal, callModel, lookup = characterReferences) {
  const { name, book, author, excerpt, sources, choices, notices, aliases = [] } = await lookup(job.reference || '', job.name || '', signal,
    undefined, { workTitle: job.workTitle, sourceUrl: job.sourceUrl, inspirationOnly: job.inspirationOnly })
  const selected = job.excerpts || []
  const references = { sources: sources.map(({ title, url }) => ({ title, url })), choices, notices: [...notices],
    hasExcerpt: Boolean(excerpt), selectedCount: selected.length, subjectKind: sources.find(source => source.kind)?.kind }
  if (notices.includes('confirm-match')) return { references }
  if (!job.brief && !book && !name && !excerpt && !selected.length && !sources.length) return { references }

  const ask = async (instruction, material, maxTokens, temperature) => {
    signal.throwIfAborted()
    const reply = await callModel([{ role: 'user', content: JSON.stringify(material) }], { instruction, maxTokens, signal, temperature, json: true })
    signal.throwIfAborted()
    return modelObject(reply)
  }
  const passages = [
    ...selected.map(content => ({ kind: '亲选场景', content: content.slice(0, Math.floor(2400 / selected.length)) })),
    ...(excerpt ? [{ kind: '粘贴参考', content: excerpt.slice(0, 1800) }] : []),
    ...sources.filter(source => source.content).map(({ content, evidence }) => ({
      kind: { dialogue: dialogueKind, personality: '角色性格' }[evidence] || '公开资料',
      content: content.slice(0, evidence ? 3300 : 1250),
    })),
  ]
  const sourceText = passages.map(({ content }) => content)
  const knownNames = [name, book, author, ...aliases].map(value => text(value, 80)).filter(Boolean)
  const personality = passages.filter(passage => passage.kind === '角色性格').map(passage => passage.content)
  const hasWikiVoice = sources.some(source => source.evidence)
  const usable = hasWikiVoice ? passages.filter(passage => passage.kind !== '公开资料') : passages
  const lines = usable.flatMap(passage => evidenceLines(passage).map(content => ({ kind: passage.kind, content })))
  const numbered = lines.map(({ kind, content }, i) => [i + 1, kind, hasWikiVoice && !/^(?:亲选场景|粘贴参考)$/u.test(kind) ? maskNames(content, knownNames) : content])
  const ordinaryDialogue = content => !/\b(?:greetings|romance|flirting|partnered|broken up)\b/i.test(content.split('|', 1)[0])
  const dialogue = numbered.filter(([, kind, content]) => kind === dialogueKind && ordinaryDialogue(content))
  const reading = numbered.filter(([, kind]) => kind !== dialogueKind)
  const readingMaterial = { subject: hasWikiVoice ? undefined : name, work: hasWikiVoice ? undefined : book,
    author, kind: references.subjectKind, evidence: reading.length ? reading : dialogue }
  const evidence = await Promise.all([
    readingMaterial.evidence.length && ask(REFERENCE_VOICE_PROMPT, readingMaterial, 460, 0.1),
    dialogue.length && ask(DIALOGUE_VOICE_PROMPT, { evidence: dialogue }, 165, 0.1),
  ])
  const names = new Set([...knownNames, ...properNames(personality), ...sourceTerms(personality)])
  const habits = {}
  let stanceSource
  const addNames = result => {
    if (Array.isArray(result?.names)) {
      for (const value of result.names.slice(0, 24)) {
        const name = text(value, 80)
        if (name) names.add(name)
      }
    }
  }
  const addHabits = (result, offered, only) => {
    if (!Array.isArray(result?.habits)) return
    const ids = new Set(offered.map(([id]) => id))
    const safe = materialFilter([...names], sourceText)
    for (const candidate of result.habits.slice(0, 6).sort((a, b) => (a?.source ?? Infinity) - (b?.source ?? Infinity))) {
      const { aspect, source, habit } = candidate || {}
      const line = text(habit, 201)
      if (!ids.has(source) || (only && aspect !== only) || !Object.hasOwn(aspects, aspect) || habits[aspect]) continue
      if (!line || line.length > 200 || line === DIALOGUE_EXAMPLE || !safe(line)) continue
      if (/\b(?:the character|the original (?:person|speaker)|the role|the player)\b|(?:该|这个|原作)角色/iu.test(line)) continue
      if (!/\p{Script=Han}/u.test(line)) continue
      if (/\bmy (?:own )?(?:childhood|past|identity|backstory|origins|memories|mother|father|family|life)\b|(?:我的|自己的|本人的)(?:童年|过去|身世|记忆|母亲|父亲|家庭|经历)/iu.test(line)) continue
      if (!directionalHabit(aspect, line)) continue
      if (/[‘’‚‛]|重复使用|口头禅|常说|那句|台词|增强.*(?:真实感|张力|戏剧性)|角色(?:形象|塑造|真实感)|演技|观众|内心(?:矛盾|挣扎)|展示(?:我的|自己的)|显示(?:我的|自己的)|显出我的|显得自己/iu.test(line)) continue
      if (/["“”「」『』\n]|\.{3}|…|\bfor example\b|例如|比如|如[说同]|(?:^|\s)['‘][^'’]+['’](?=\s|[.,!?]|$)/iu.test(line)) continue
      if (/(?:轻视|贬低|歧视|瞧不起|看不起|鄙视|憎恨|仇视)[^。]{0,16}(?:种族|精灵|人类|矮人|地精|兽人|侏儒|族群|外族|平民|贵族|弱者|穷人|富人)/u.test(line)) continue
      if (/种族(?:主义|歧视)|(?:保持|拉开)(?:距离|界限)|不(?:会|愿|想|肯)?轻易(?:透露|分享|信任|相信)|直到[^。]{0,8}(?:信任|相信)|(?:避免|拒绝)(?:直接)?(?:说出|表达|谈论|提及)(?:自己的|我的)?(?:真实)?(?:感受|想法|情感|过去)/u.test(line)) continue
      if (/^我?先(?:肯定|认同|同意|附和|承认)(?:一下)?(?:对方|你|读者)?的?(?:观点|看法|说法|假设|判断|结论|立场)/u.test(line)) continue
      habits[aspect] = line
      if (aspect === 'stance') stanceSource = source
    }
  }
  evidence.forEach(addNames)
  addHabits(evidence[0], readingMaterial.evidence)
  addHabits(evidence[1], dialogue, 'rhythm')
  const rhythmIsDirection = value => Boolean(value) && !/(?:内心|情感|情绪|无奈|痛苦|真实感|角色|演技|观众|语气中充满)/u.test(value) && /(?:先|再|然后|最后|开头|收尾|结尾|反问|短句|长句|半句|一句|停顿|转折|重复)/u.test(value)
  if (hasWikiVoice && dialogue.length && !rhythmIsDirection(habits.rhythm)) {
    const derived = derivedRhythm(dialogue)
    if (derived) habits.rhythm = derived
    else delete habits.rhythm
  }
  if (hasWikiVoice && readingMaterial.evidence.length && !habits.lens) {
    const retry = await ask(LENS_RETRY_PROMPT, readingMaterial, 160, 0)
    if (Object.hasOwn(readingLenses, retry?.lens) && readingMaterial.evidence.some(([id]) => id === retry.source)) {
      const [lens, stance] = readingLenses[retry.lens]
      habits.lens = lens
      if (!stanceSource || stanceSource >= retry.source) habits.stance = stance
    }
  }
  const safe = materialFilter([...names], sourceText)
  for (const aspect of Object.keys(habits)) if (!safe(habits[aspect])) delete habits[aspect]
  const raw = Object.keys(habits).length || hasWikiVoice ? habits : await ask(DESIGN_PROMPT, {
    读者偏好: job.brief,
    ...(!passages.length && !sources.length ? { 灵感名字: name, 灵感作品名: book } : {}),
  }, 750, 0.55)
  const voice = Object.entries(aspects).flatMap(([key, label]) => {
    const proposed = text(raw?.[key], 200)
    const line = safe(proposed) && !/^(?:阅读习惯|说话节奏|接话方式|容易走样的写法)[。.]?$/u.test(proposed) && directionalHabit(key, proposed) ? proposed : ''
    return line ? [`${label}：${line}`] : []
  })
  if (hasWikiVoice && !habits.lens) return { references: { ...references, notices: [...references.notices, 'voice-unavailable'] } }
  if (!voice.length) return { references: { ...references, notices: [...references.notices, 'draft-incomplete'] } }

  const preferences = text(job.brief, 350)
  const safePreference = preferences && materialFilter([], sourceText)(preferences)
  const traits = [...(safePreference ? [`读者偏好（优先）：${preferences}`] : []), ...voice].reduce((result, line) =>
    result.length + line.length + 1 > 900 ? result : result ? `${result}\n${line}` : line, '')
  const sample = async (scene, index, retry = false) => {
    const cue = `reply 里必须出现「${scene.cues[0]}」，说一句你会当面说的话：点明这个动作让谁少了什么选择，或者接下来谁必须做什么。${index ? '还要给出一个具体的反对理由。' : '补一个读者没有说出的推断。'} observation 只写这段选段里已经出现的动作，不能拿设定、往事或身份来补。reply 只用一句陈述：不要用「可能」「也许」「或许」「似乎」「大概」「未必」，不要用「因此」「这让他/她」「失去了……的机会」这类分析句式，不要以「这说明」「这意味着」「这反映了」开头，也不要提问。`
    const retryHint = retry ? ' Make one statement ending in 。 rather than asking or repeating the object. Do not reuse the reader\'s sentence in observation. 用中文写一句确定的后果，不要用「可能」「也许」「或许」「似乎」「大概」「未必」，不要用「这说明」「这意味着」「这反映了」开头。' : ''
    const result = await ask(`${REVIEW_VOICE_PROMPT}\nActing directions:\n${traits}\n${cue}${retryHint}`, { 读者: scene.reader }, 250, retry ? 0.2 : 0.35).catch(() => null)
    signal.throwIfAborted()
    const observation = definiteSpeech(text(result?.observation, 160)), reply = definiteSpeech(text(result?.reply, 240))
    return checkedExample(scene, observation, reply, safe)
  }
  const kept = []
  for (const pair of auditions) {
    if (kept.length >= 2) break
    const scenes = pair.filter(scene => safe(scene.reader))
    if (scenes.length < 2) continue
    const first = await Promise.all(scenes.map((scene, index) => sample(scene, index)))
    const examples = (await Promise.all(first.map((example, index) => example || sample(scenes[index], index, true)))).filter(Boolean)
    for (const example of examples) if (kept.length < 2 && !kept.some(kept => kept.reader === example.reader)) kept.push(example)
  }
  references.voiceFound = Boolean(habits.lens && (habits.rhythm || (!hasWikiVoice && habits.stance)) && kept.length === 2)
  if (kept.length < 2) references.notices.push('draft-incomplete')
  else if (hasWikiVoice && !habits.rhythm) references.notices.push('cadence-unavailable')
  const generatedName = text(raw?.name, 32)
  const draft = { ...definition({ traits, examples: kept }), name: text(name, 32) || (safe(generatedName) && generatedName) || '共读搭子', tone: 'custom' }
  return { draft, references }
}
