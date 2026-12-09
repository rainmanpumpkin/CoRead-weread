import { referenceUrl } from './public-reference.js'

export const subjectName = value => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
export const wikiPath = title => `/wiki/${encodeURIComponent(title.replaceAll(' ', '_')).replaceAll('%2F', '/')}`
const dialogueTitle = /^(?:party banter|banter|quotes?|dialogue(?: lines)?|voice lines|台[词詞]|对白|對白|对话|對話)$/iu
const personalityTitle = /^(?:personality|characteri[sz]ation|writing style|literary style|性格(?:特点|特征)?|人物性格|角色设定|角色設定|语言风格|語言風格)$/iu
const lateBranch = /\b(?:epilogue|endings?|finale|post[- ]game|after completing|act (?:three|3|iii)|confront\w*|palace|transforms?|reveals?|betray\w*|black mask)\b|结局|結局|尾声|尾聲|决战|決戰|宫殿|宮殿|变身|變身|背叛/iu
const entities = { amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', mdash: '—', ndash: '–' }

export function plain(markup) {
  return markup.replace(/<[^>]*>/g, ' ').replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, name) => {
    if (!name.startsWith('#')) return Object.hasOwn(entities, name) ? entities[name] : entity
    const code = name[1].toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1))
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity
  }).replace(/\s+/g, ' ').trim()
}

export function wikiSite(url) {
  return url.pathname.startsWith('/wiki/') && /(?:^|\.)(?:wiki|wiki\.gg|fandom\.com|miraheze\.org|wikidot\.com)$/i.test(url.hostname)
}

export async function wikiApi(url, read, signal, params) {
  const routes = url.hostname.endsWith('.fandom.com') ? ['/api.php'] : ['/w/api.php', '/api.php']
  for (const route of routes) {
    try {
      const api = new URL(route, url)
      api.search = new URLSearchParams({ ...params, format: 'json', formatversion: '2' })
      const { body } = await read(api.href, { signal, json: true })
      return JSON.parse(body)
    } catch { signal.throwIfAborted() }
  }
  return {}
}

const titleOf = url => decodeURIComponent(url.pathname.slice(6)).replaceAll('_', ' ')
const parse = async (url, read, signal, params) => (await wikiApi(url, read, signal, {
  action: 'parse', page: titleOf(url), redirects: '1', ...params,
})).parse

function clean(html) {
  return html.replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<(style|script|sup|picture)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<span\b[^>]*class="mw-editsection"[^>]*>[\s\S]*?(?=<\/h[2-6]>)/gi, '')
    .split(/<(?:div|ol)\b[^>]*class="(?:mw-references-wrap|references)\b/i, 1)[0]
}

function dialogueRows(html, names, heading, allowUnlabeled) {
  const rows = []
  let context = '', subsection = '', columns = []
  const isTarget = speaker => names.has(subjectName(speaker))
  function add(line, condition, implicit = allowUnlabeled) {
    const spoken = line.match(/^([^:：]{1,65})\s*[:：]\s*(.+)$/u)
    const quoted = /^["“‘「『]/u.test(line)
    if (spoken && !quoted ? !isTarget(spoken[1]) : !implicit || !quoted) return
    const speech = spoken && !quoted ? spoken[2] : line
    const setting = [heading, subsection, condition].filter(Boolean).join(' / ')
    const parenthetical = speech.match(/\(([^()]*)\)\s*$/u)?.[1] || ''
    if (!lateBranch.test(setting) && !lateBranch.test(parenthetical) && speech.length >= 6 && speech.length <= 340) rows.push({ setting, speech })
  }
  const blocks = /<(h[2-6]|p|dt|dd|li|tr)\b[^>]*>([\s\S]*?)<\/\1\s*>|<hr\b[^>]*>/gi
  for (const match of clean(html).matchAll(blocks)) {
    const [, tag, markup = ''] = match
    const value = plain(markup.split(/<(?:ul|ol|dl)\b/i, 1)[0])
    if (!tag) context = ''
    else if (tag.startsWith('h')) {
      subsection = value === heading ? '' : value
      context = ''
    } else if (tag === 'tr') {
      const cells = [...markup.matchAll(/<(th|td)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)]
      if (!cells.length) continue
      const values = cells.map(cell => plain(cell[2]))
      const headers = values.map(value => value.toLowerCase())
      const speakerColumn = headers.findIndex(value => /^(?:speaker|character|说话人|角色)$/u.test(value))
      if (speakerColumn !== -1) {
        columns = [speakerColumn, headers.findIndex(value => /^(?:dialogue|line|quote|text|台[词詞]|对白|對白)$/u.test(value)),
          headers.findIndex(value => /^(?:context|condition|branch|relationship|条件|條件|场景|場景)$/u.test(value))]
        continue
      }
      const [speaker = 0, quote = 1, condition = 2] = columns
      const setting = values[condition] || context
      if (isTarget(values[speaker] || '') && values[quote]) add(`${values[speaker]}: ${values[quote]}`, setting, false)
      else if (values.length === 1) add(values[0], context, false)
    } else if (tag === 'p' || tag === 'dt') {
      if (/^[（(]|[:：]$/u.test(value) || (tag === 'dt' && value.length <= 80)) context = value.slice(0, 140)
      else add(value, context, false)
    } else add(value, context)
  }
  return rows
}

async function dialogue(url, page, names, signal, read, subpage) {
  const sections = page.sections || []
  const roots = sections.filter(section => dialogueTitle.test(plain(section.line)))
  const children = root => sections.filter(section => section.number?.startsWith(`${root.number}.`) && Number(section.level) === Number(root.level) + 1)
  const greetings = subpage && sections.find(section => /^(?:greetings|问候|問候)$/iu.test(plain(section.line)))
  const conversations = roots.flatMap(root => children(root).length ? children(root).slice(0, 2) : [root])
  const selected = [...conversations, ...(greetings ? [greetings] : [])].filter(section => /^\d+$/.test(section.index) && !lateBranch.test(plain(section.line))).slice(0, 3)
  if (!selected.length && subpage) selected.push(...sections.filter(section => /^\d+$/.test(section.index) && !lateBranch.test(plain(section.line))).slice(0, 2))
  if (!selected.length && !subpage) return null
  if (!selected.length) selected.push({ index: '0', line: page.title })
  const batches = await Promise.all(selected.map(async section => {
    const heading = plain(section.line)
    const text = (await parse(url, read, signal, { prop: 'text', section: section.index }))?.text
    return typeof text === 'string' ? dialogueRows(text, names, heading, subpage && !conversations.includes(section)) : []
  }))
  const lines = []
  const battle = /\b(?:in-battle|battle|navigator|unused|persona skill|all-out attack|ambush|combat)\b|战斗|戰鬥|战斗语音|戰鬥語音/iu
  const groups = batches.flatMap(rows => [...Map.groupBy(rows, row => row.setting).entries()])
  const isCombat = ([setting, group]) => battle.test(`${setting} ${group[0]?.speech || ''}`)
  const conversational = groups.filter(group => !isCombat(group))
  const combat = groups.filter(group => isCombat(group))
  const chosen = conversational.reduce((count, [, group]) => count + group.length, 0) >= 4
    ? conversational : [...conversational, ...combat.slice(0, 2)]
  for (const [setting, group] of chosen.slice(0, 6)) {
    for (const { speech } of group.slice(0, 4)) lines.push(`${setting} | ${speech}`)
  }
  const content = [...new Set(lines)].slice(0, 24).reduce((text, line) =>
    text.length + line.length + 1 > 3300 ? text : text ? `${text}\n${line}` : line, '')
  return content ? { title: page.title, url: url.href, kind: 'fictional', evidence: 'dialogue', content } : null
}

export async function wikiVoice(url, signal, read, name, follow = true) {
  const page = await parse(url, read, signal, { prop: 'sections|links' })
  if (!page?.title) return []
  const [owner, suffix] = page.title.split('/')
  const names = new Set([owner, owner.split(/\s*\(/u, 1)[0], titleOf(url).split('/')[0], name].filter(Boolean).map(subjectName))
  const article = new URL(wikiPath(page.title), url)
  if (suffix && dialogueTitle.test(suffix)) return [await dialogue(article, page, names, signal, read, true)].filter(Boolean)
  const section = page.sections?.find(section => personalityTitle.test(plain(section.line)))
  const linkedDialogue = follow && page.links?.find(link => link.exists !== false && link.title?.startsWith(`${page.title}/`) && dialogueTitle.test(link.title.slice(page.title.length + 1)))
  const [profile, quotes] = await Promise.all([
    section && parse(article, read, signal, { prop: 'text', section: section.index }),
    linkedDialogue ? wikiVoice(new URL(wikiPath(linkedDialogue.title), article), signal, read, name, false) : dialogue(article, page, names, signal, read, false).then(source => source ? [source] : []),
  ])
  const personality = typeof profile?.text === 'string' && [...clean(profile.text).matchAll(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/gi)]
    .map(match => plain(match[1])).filter(Boolean).join('\n').slice(0, 1950)
  const anchor = section?.anchor ? `#${encodeURIComponent(section.anchor)}` : ''
  return [...(personality ? [{ title: `${page.title} · ${plain(section.line)}`, url: article.href + anchor, evidence: 'personality', content: personality }] : []), ...quotes]
}

export async function searchWikiPages(name, work, signal, read) {
  if (!name) return []
  const search = new URL('https://html.duckduckgo.com/html/')
  search.searchParams.set('q', [name, work].filter(Boolean).map(value => `"${value.replace(/["\r\n]/g, ' ')}"`).join(' ') + ' wiki')
  try {
    const { body } = await read(search.href, { signal })
    const links = [...body.matchAll(/<a\b[^>]*class="result__a"[^>]*href="([^"]+)"/gi)].map(match => {
      const target = URL.parse(match[1], search)
      return referenceUrl(target?.searchParams.get('uddg') || target?.href)
    })
    return links.filter(url => url && wikiSite(url) && !titleOf(url).includes('/') &&
      subjectName(titleOf(url).split(/\s*\(/u, 1)[0]) === subjectName(name)).slice(0, 2)
  } catch { signal.throwIfAborted(); return [] }
}
