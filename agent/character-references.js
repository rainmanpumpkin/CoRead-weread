import { readPublicReference, referenceUrl } from './public-reference.js'
import { plain, searchWikiPages, subjectName as normalized, wikiApi, wikiPath, wikiSite, wikiVoice } from './wiki-voice.js'

const BOOK_LINE = /^(?:([^｜|《]+)[｜|]\s*)?《([^》]+)》(\s*作者[：:]\s*\S.*)?$/u
const URL_LINE = /^[\w+.-]+:\/\//i
const FICTIONAL = /\b(?:fictional character|protagonist|video game character|is a character (?:in|from))\b|虚构角色|虚构人物|虛構角色|虛構人物|角色之一|主角(?:兼|之一)/iu
const PERSON = /\b(?:born|novelist|writer|author|actor|actress|musician|poet|artist|director|philosopher|comedian|politician|scientist|athlete|historian|journalist|entrepreneur|composer|singer|professor)\b|\(\d{4}[^)]{0,45}[–—]\s*\d{4}|(?:出生|生于|生於|笔名|筆名)|作家|诗人|詩人|演员|演員|歌手|导演|導演|主持人|教授|运动员|運動員|政治家|科学家|科學家|企业家|企業家/iu
const STYLE = /\b(?:speech|mannerisms?|personality|humou?r|sarcas\w*|witty|wit|colloquial|dialogue|prose|writing style|speaks?|understatement|diction|deadpan|irony|ironic|temperament|reserved|aloof|stoic|perception of time)\b|性格|口语|口語|京味|方言|语言风格|語言風格|作品风格|作品風格|对白|對白|措辞|措辭|说话|說話|幽默|讽刺|諷刺|俏皮|犀利|直率|冷淡|淡漠|寡言|沉默|冷静|冷靜|时间观|時間觀|时间流动的观念|時間流動的觀念|文笔|文筆|笔调|筆調|笔法|筆法|诙谐|詼諧/iu

function excerpt(content, character) {
  const index = character ? content.toLowerCase().indexOf(character.toLowerCase()) : -1
  const start = Math.max(0, index - 160)
  return content.slice(start, start + 1100)
}

async function wikiArticle(url, signal, read, intro = false) {
  const { query } = await wikiApi(url, read, signal, { action: 'query', titles: decodeURIComponent(url.pathname.slice(6)).replaceAll('_', ' '),
    redirects: '1', meta: 'siteinfo', siprop: 'general', prop: 'extracts|info', inprop: 'url', explaintext: '1', exlimit: '1',
    exsectionformat: 'plain', ...(intro ? { exintro: '1' } : {}), ...(url.hostname === 'zh.wikipedia.org' ? { variant: 'zh-hans' } : {}) })
  const page = query?.pages?.[0]
  if (!page?.extract || !referenceUrl(page.fullurl)) return null
  const introduction = page.extract.split(/\n\s*\n\s*\n/, 1)[0]
  const kind = subjectKind(introduction)
  return { title: page.title, url: page.fullurl, introduction, site: query.general?.sitename || '', kind,
    content: voiceEvidence(page.extract) || (kind ? '' : introduction) }
}

async function pageReference(url, character, signal, read) {
  try {
    const target = referenceUrl(url)
    if (target && wikiSite(target)) {
      const [owner, subpage] = target.pathname.slice(6).split('/')
      const [sources, root] = await Promise.all([
        wikiVoice(target, signal, read, character),
        subpage ? wikiVoice(new URL(`/wiki/${owner}`, target), signal, read, character, false) : [],
      ])
      if (sources.length) return [...root.filter(source => source.evidence === 'personality'), ...sources]
        .map(source => ({ ...source, aliases: [decodeURIComponent(owner).replaceAll('_', ' ')] }))
    }
    if (target && (wikiSite(target) || target.hostname.endsWith('.wikipedia.org') && target.pathname.startsWith('/wiki/'))) {
      const wiki = await wikiArticle(target, signal, read).catch(() => null)
      if (wiki) return [{ title: wiki.title, url: wiki.url, kind: wiki.kind, content: wiki.content.slice(0, 1250) }]
    }
    const page = await read(url, { signal })
    const markup = page.body.replace(/<!--[\s\S]*?(?:-->|$)/g, '')
      .replace(/<(script|style|noscript|template|nav|footer|svg)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    const title = page.html ? plain(markup.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '') : ''
    const article = markup.match(/<(main|article)\b[^>]*>([\s\S]*?)(?:<\/\1\s*>|$)/i)?.[2] ||
      markup.match(/<body\b[^>]*>([\s\S]*?)(?:<\/body\s*>|$)/i)?.[1] || markup
    const paragraphs = page.html ? [...article.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/gi)]
      .map(match => plain(match[1])).filter(paragraph => paragraph.length >= 30) : []
    const descriptionTag = markup.match(/<meta\b[^>]*(?:name|property)=["'](?:og:description|description)["'][^>]*>/i)?.[0]
    const description = plain(descriptionTag?.match(/\bcontent=(["'])(.*?)\1/i)?.[2] || '')
    const content = excerpt(paragraphs.join(' ') || description || (page.html ? plain(article) : page.body.trim()), character)
    if (content.length < 30) return []
    return [{ title: title.slice(0, 140) || new URL(page.url).hostname, url: page.url, content }]
  } catch {
    signal.throwIfAborted()
    return []
  }
}

function personality(content) {
  const section = content.match(/(?:^|\n)[ \t]*(?:性格(?:特点|特征)?|人物性格|角色(?:塑造|设定|設定)|语言(?:风格|特色)|語言(?:風格|特色)|创作(?:风格|特色)|創作(?:風格|特色)|作品风格|作品風格|Personality|Characterization|Writing style|Literary style|Style and themes)[ \t]*\n([\s\S]{30,})/i)?.[1]
  return section?.trim().split(/\n\s*\n\s*\n/, 1)[0].slice(0, 800) || ''
}

function voiceEvidence(content) {
  const section = personality(content)
  if (section) return section
  const sentences = content.split(/(?<=[。！？])|(?<=[.!?])\s+|\n/u)
  return [...new Set(sentences.map(line => line.trim()).filter(line => line.length >= 12 && STYLE.test(line)))].join('\n').slice(0, 1250)
}

function subjectKind(value) {
  const lead = value.slice(0, 320).split(/[。\n]|\.\s+/u, 1)[0]
  if (FICTIONAL.test(lead)) return 'fictional'
  if (PERSON.test(lead)) return 'person'
  return ''
}

async function exactIdentity(book, name, signal, read) {
  const aliases = [name, book]
  const query = async (language, titles) => {
    const api = new URL(`https://${language}.wikipedia.org`)
    const { query } = await wikiApi(api, read, signal, {
      action: 'query', titles: titles.filter(Boolean).map(title => title.replaceAll('|', ' ')).join('|'), redirects: '1',
      prop: 'extracts|pageprops|langlinks|extlinks', ppprop: 'disambiguation', exintro: '1', explaintext: '1', exlimit: 'max',
      lllang: 'en', ellimit: 'max', ...(language === 'zh' ? { variant: 'zh-hans' } : {}),
    })
    const redirects = new Map([...(query?.normalized || []), ...(query?.redirects || [])].map(({ from, to }) => [normalized(from), normalized(to)]))
    return titles.map(title => {
      let key = normalized(title)
      for (let i = 0; i < 5 && redirects.has(key); i++) key = redirects.get(key)
      return query?.pages?.find(page => !page.missing && !Object.hasOwn(page.pageprops || {}, 'disambiguation') && normalized(page.title) === key)
    })
  }
  if (/\p{Script=Han}/u.test(`${name}${book}`)) {
    const localized = await query('zh', aliases)
    localized.forEach((page, i) => { aliases[i] = page?.langlinks?.find(link => link.lang === 'en')?.title || aliases[i] })
    if (aliases[0] === name && aliases[1] === book && /\p{Script=Han}/u.test(name)) return { name, work: book, workAliases: [], links: [] }
  }
  const [subject, work] = await query('en', aliases)
  const title = work?.title || aliases[1]
  const abbreviations = work?.extract?.match(/^[^(\n]+\((?:also known as|abbreviated(?: as)?)\s+([^)]+)\)/iu)?.[1].match(/\b[A-Z][A-Z\d]*\d+[A-Z\d]*\b|\b[A-Z]{3,}\b/g) || []
  const workAliases = [title, aliases[1], ...abbreviations]
    .filter(Boolean).map(normalized)
  const canonical = subject?.title.split(/\s*\(/u, 1)[0] || aliases[0]
  const sameWork = !book || workAliases.some(alias => normalized(subject?.extract || '').includes(alias))
  const links = sameWork && subjectKind(subject?.extract || '') !== 'person' ? (subject?.extlinks || []).map(({ url }) => referenceUrl(url)).filter(url => url && wikiSite(url)) : []
  return { name: canonical, work: title, workAliases, links, abbreviations }
}

async function fanWikiReferences({ work, name, workAliases, links, abbreviations = [] }, signal, read) {
  if (!name) return []
  const fromLink = async link => {
    const sources = await wikiVoice(link, signal, read, name)
    return sources.map(source => ({ ...source, aliases: [decodeURIComponent(link.pathname.slice(6)).split('/')[0].replaceAll('_', ' ')] }))
  }
  const linked = (await Promise.all(links.slice(0, 2).map(fromLink))).find(sources => sources.length)
  if (linked) return linked
  const slug = work.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!work) return []
  const hosts = abbreviations.filter(alias => alias.length >= 3).map(alias => `${alias.toLowerCase()}.wiki`)
  if (/^[a-z\d][ -~]*$/i.test(work) && slug.length >= 2 && slug.length <= 48) hosts.push(`${slug}.wiki.gg`, `${slug}.fandom.com`)
  const guessed = hosts.map(host => new URL(wikiPath(name), `https://${host}`))
  const verify = async url => {
    const page = await wikiArticle(url, signal, read, true)
    return page && normalized(page.title.split(/\s*\(/u, 1)[0]) === normalized(name) &&
      workAliases.some(alias => normalized(`${page.site} ${page.introduction}`).includes(alias)) ? page : null
  }
  const dedicated = searchWikiPages(name, work, signal, read)
    .then(async urls => (await Promise.all(urls.filter(url => !guessed.some(guess => guess.hostname === url.hostname)).map(verify))).filter(Boolean))
  const [found, fallback] = await Promise.all([dedicated, Promise.all(guessed.map(verify))])
  for (const page of [...found, ...fallback].filter(Boolean)) {
    const sources = await fromLink(new URL(page.url))
    if (sources.length) return sources
    if (page.content) return [{ title: `${page.title} · ${new URL(page.url).hostname}`, url: page.url, kind: 'fictional', content: page.content.slice(0, 1250) }]
  }
  return []
}

async function detailedVoice(url, page, signal, read) {
  if (!page.pageid) return ''
  const detail = new URL(url)
  detail.search = new URLSearchParams({ action: 'query', pageids: String(page.pageid), prop: 'extracts', explaintext: '1',
    exsectionformat: 'plain', ...(url.hostname === 'zh.wikipedia.org' ? { variant: 'zh-hans' } : {}), format: 'json', formatversion: '2' })
  try {
    const response = await read(detail.href, { signal, json: true })
    const content = JSON.parse(response.body).query?.pages?.[0]?.extract || ''
    return voiceEvidence(content)
  } catch {
    signal.throwIfAborted()
    return ''
  }
}

async function workReferences(book, character, author, signal, read, legacyBook) {
  const lang = /\p{Script=Han}/u.test(`${book}${character}`) ? 'zh' : 'en'
  const url = new URL(`https://${lang}.wikipedia.org/w/api.php`)
  url.search = new URLSearchParams({
    action: 'query', generator: 'search', gsrsearch: [character, book, author].filter(Boolean).join(' '), gsrlimit: '6',
    prop: 'extracts|info|pageprops|redirects', inprop: 'url', ppprop: 'disambiguation', rdlimit: 'max', exintro: '1', explaintext: '1',
    exsentences: '4', exlimit: 'max', ...(lang === 'zh' ? { variant: 'zh-hans' } : {}), format: 'json', formatversion: '2',
  })
  try {
    const response = await read(url.href, { signal, json: true })
    const result = JSON.parse(response.body)
    if (result.error) throw new Error('Wikipedia query failed')
    const pages = (result.query?.pages || []).sort((a, b) => a.index - b.index)
      .filter(page => page.title && referenceUrl(page.fullurl) && !Object.hasOwn(page.pageprops || {}, 'disambiguation'))
    const work = normalized(book)
    const name = normalized(character)
    const writer = normalized(author)
    const baseTitle = page => normalized(page.title.split(/[（(]/u, 1)[0])
    const has = (page, word) => normalized(page.extract || '').includes(word)
    const books = pages.filter(page => (baseTitle(page) === work || (work && normalized(page.extract?.match(/^《([^》]+)》/u)?.[1] || '') === work)) && (!legacyBook || (
      /(?:\b(?:novel|book|novella|memoir|short story)\b|小说|小說|书籍|書籍|散文集|回忆录|回憶錄|著作)/iu.test(page.extract?.slice(0, 180) || '') &&
      !/(?:\b(?:film|series|opera|song|album)\b|电影|電視|电视|动画|動畫)/iu.test(page.title.slice(book.length)))))
    const authorPage = writer && pages.some(page => baseTitle(page) === writer && has(page, work))
    const characters = name ? pages.filter(page => {
      const extract = page.extract || ''
      const openingName = normalized(extract.split(/[（(，,]/u, 1)[0])
      const alias = page.redirects?.some(redirect => normalized(redirect.title) === name)
      return (baseTitle(page) === name || openingName === name || alias) && (work ? has(page, work) : subjectKind(extract))
    }) : []
    if (!legacyBook && characters.length > 1) {
      const qualified = characters.filter(page => normalized(page.title.match(/[（(]([^）)]+)/u)?.[1] || '') === work)
      if (qualified.length) characters.splice(0, characters.length, ...qualified)
    }
    if (name && !legacyBook && !characters.length) characters.push(...books.filter(page => has(page, name)))
    const matches = name ? characters : books
    const available = matches.filter(page => page.extract?.length >= 30 && (!writer || has(page, writer) ||
      (matches.length === 1 && (authorPage || (name && books.some(book => has(book, writer)))))))
    const ambiguous = available.length > 1
    const sources = (ambiguous ? [] : available).map(page => ({
      title: page.title, url: page.fullurl, content: excerpt(page.extract, character),
    }))
    if (sources.length) {
      const evidence = await detailedVoice(url, available[0], signal, read) || voiceEvidence(available[0].extract)
      sources[0].kind = books.includes(available[0]) ? '' : subjectKind(available[0].extract)
      sources[0].content = evidence || (sources[0].kind ? '' : sources[0].content)
    }
    const candidates = available.length ? available : [...new Set([...matches, ...books])]
    const choices = sources.length ? [] : candidates.slice(0, 3)
      .map(page => ({ title: page.title, url: page.fullurl }))
    return { sources, choices, notice: ambiguous ? 'confirm-match' : sources.length ? '' : 'no-match' }
  } catch {
    signal.throwIfAborted()
    return { sources: [], choices: [], notice: 'lookup-failed' }
  }
}

export async function characterReferences(reference, character, signal, read = readPublicReference,
  { workTitle = '', sourceUrl = '', inspirationOnly = false } = {}) {
  const empty = { sources: [], choices: [], notice: '' }
  const lines = reference.split('\n').map(line => line.trim()).filter(Boolean)
  const urls = inspirationOnly ? [] : [...new Set([sourceUrl, ...lines.filter(line => URL_LINE.test(line))].filter(Boolean))].slice(0, 3)
  const notes = lines.filter(line => !URL_LINE.test(line))
  const bookLine = workTitle ? -1 : notes.findIndex(line => BOOK_LINE.test(line))
  const bookEntry = bookLine === -1 ? '' : notes.splice(bookLine, 1)[0]
  const [, subject = '', title = '', byline = ''] = bookEntry.match(BOOK_LINE) || []
  const name = subject.trim().slice(0, 48) || character
  const book = (workTitle || title).trim().replace(/^《|》$/g, '').slice(0, 150)
  const author = byline.replace(/^\s*作者[：:]\s*/, '').slice(0, 80)
  const [pages, lookup, identity] = await Promise.all([
    Promise.all(urls.map(url => pageReference(url, name, signal, read))),
    !inspirationOnly && !urls.length && (book || name) ? workReferences(book, name, author, signal, read, Boolean(book && !workTitle)) : empty,
    !inspirationOnly && name && !urls.length && !bookEntry ? exactIdentity(book, name, signal, read) : null,
  ])
  const fan = identity && lookup.notice !== 'confirm-match' ? await fanWikiReferences(identity, signal, read) : []
  const linkedSources = pages.flat()
  const automatic = lookup.notice === 'confirm-match' ? [] : [...fan.map(source => ({ ...source, kind: 'fictional' })), ...lookup.sources]
  const sources = [...new Map([...linkedSources, ...automatic].map(source => [source.url, source])).values()].slice(0, 3)
  return { sources, choices: sources.length ? [] : lookup.choices,
    notices: [sources.length ? '' : lookup.notice, pages.some(page => !page.length) ? 'link-failed' : ''].filter(Boolean),
    excerpt: notes.join('\n'), book, author, name, aliases: [identity?.name, identity?.work, ...sources.flatMap(source => source.aliases || [])].filter(Boolean) }
}
