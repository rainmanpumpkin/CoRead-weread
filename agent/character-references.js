import { readPublicReference, referenceUrl } from './public-reference.js'
import { plain, searchWikiPages, subjectName as normalized, wikiApi, wikiLead, wikiOwner, wikiPath, wikiSite, wikiTitle, wikiVoice } from './wiki-voice.js'

const BOOK_LINE = /^(?:([^｜|《]+)[｜|]\s*)?《([^》]+)》(\s*作者[：:]\s*\S.*)?$/u
const URL_LINE = /^[\w+.-]+:\/\//i
const FICTIONAL = /\b(?:fictional character|protagonist|video game character|is a character (?:in|from))\b|虚构角色|虚构人物|虛構角色|虛構人物|角色之一|主角(?:兼|之一)/iu
const PERSON = /\b(?:born|novelist|writer|author|actor|actress|musician|poet|artist|director|philosopher|comedian|politician|scientist|athlete|historian|journalist|entrepreneur|composer|singer|professor)\b|\(\d{4}[^)]{0,45}[–—]\s*\d{4}|(?:出生|生于|生於|笔名|筆名)|作家|诗人|詩人|演员|演員|歌手|导演|導演|主持人|教授|运动员|運動員|政治家|科学家|科學家|企业家|企業家/iu
const GIVEN_NAME = /\b(?:is|was) (?:a|an) (?:(?:unisex|gender-neutral|male|female|masculine|feminine|English|French|German) )?(?:given )?name\b/iu
const STYLE = /\b(?:speech|mannerisms?|personality|humou?r|sarcas\w*|witty|wit|colloquial|dialogue|prose|writing style|speaks?|understatement|diction|deadpan|irony|ironic|temperament|reserved|aloof|stoic|perception of time)\b|性格|口语|口語|京味|方言|语言风格|語言風格|作品风格|作品風格|对白|對白|措辞|措辭|说话|說話|幽默|讽刺|諷刺|俏皮|犀利|直率|冷淡|淡漠|寡言|沉默|冷静|冷靜|时间观|時間觀|时间流动的观念|時間流動的觀念|文笔|文筆|笔调|筆調|笔法|筆法|诙谐|詼諧/iu
const MAX_FAN_WIKI_CANDIDATES = 4

function excerpt(content, character) {
  const index = character ? content.toLowerCase().indexOf(character.toLowerCase()) : -1
  const start = Math.max(0, index - 160)
  return content.slice(start, start + 1100)
}

async function wikiArticle(url, signal, read, intro = false) {
  const { query } = await wikiApi(url, read, signal, { action: 'query', titles: wikiTitle(url),
    redirects: '1', prop: 'extracts|info', inprop: 'url', explaintext: '1', exlimit: '1',
    exsectionformat: 'plain', ...(intro ? { exintro: '1' } : {}), ...(url.hostname === 'zh.wikipedia.org' ? { variant: 'zh-hans' } : {}) })
  const page = query?.pages?.[0]
  if (!page?.extract || !referenceUrl(page.fullurl)) return null
  const introduction = page.extract.split(/\n\s*\n\s*\n/, 1)[0]
  const kind = subjectKind(introduction)
  return { title: page.title, url: page.fullurl, introduction, kind,
    content: voiceEvidence(page.extract) || (kind ? '' : introduction) }
}

async function pageReference(url, character, signal, read) {
  try {
    const target = referenceUrl(url)
    if (target && wikiSite(target)) {
      const [owner, subpage] = target.pathname.slice(6).split('/')
      const [sources, root] = await Promise.all([
        wikiVoice(target, signal, read),
        subpage ? wikiVoice(new URL(`/wiki/${owner}`, target), signal, read, { follow: false }) : [],
      ])
      if (sources.length) {
        const ownerTitle = source => normalized(wikiTitle(new URL(source.url)).split('/')[0])
        return [...root.filter(source => source.evidence === 'personality' && ownerTitle(source) === ownerTitle(sources[0])), ...sources]
          .map(source => ({ ...source, aliases: [wikiTitle(target).split('/')[0]] }))
      }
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

function voiceEvidence(content) {
  const section = content.match(/(?:^|\n)[ \t]*(?:性格(?:特点|特征)?|人物性格|角色(?:塑造|设定|設定)|语言(?:风格|特色)|語言(?:風格|特色)|创作(?:风格|特色)|創作(?:風格|特色)|作品风格|作品風格|Personality|Characterization|Writing style|Literary style|Style and themes)[ \t]*\n([\s\S]{30,})/i)?.[1]
  if (section?.trim()) return section.trim().split(/\n\s*\n\s*\n/, 1)[0].slice(0, 800)
  const sentences = content.split(/(?<=[。！？])|(?<=[.!?])\s+|\n/u)
  return [...new Set(sentences.map(line => line.trim()).filter(line => line.length >= 12 && STYLE.test(line)))].join('\n').slice(0, 1250)
}

function subjectKind(value) {
  const lead = value.slice(0, 320).split(/[。\n]|\.\s+/u, 1)[0]
  if (FICTIONAL.test(lead)) return 'fictional'
  if (PERSON.test(lead)) return 'person'
  return ''
}

function workFromLead(page) {
  const opening = (page?.extract || '').slice(0, 450)
  const lead = opening.split(/[。\n]|\.\s+/u, 1)[0]
  // Use the identity statement, not the search result's hostname or an incidental work mention.
  const titled = lead.match(/(?:in|from|of) (?:the )?(?:\d{4} )?(?:(?:role-playing |visual )?(?:video game|game|novel)|manga(?: series)?|anime(?: series)?|film|(?:television|TV) series) ([\p{Lu}\d][^,;()。]{1,100})/u)?.[1]
  const premiere = opening.match(/(?:first appearance|debut) in (?:the )?(?:\d{4}(?:['’]s)? )?([\p{Lu}\d][^,;()。.]{1,100})/u)?.[1]
  const localized = lead.match(/(?:来自|來自|出自|登场|登場)(?:于|於)?《([^》]{2,100})》/u)?.[1] ||
    lead.match(/《([^》]{2,100})》[^。]{0,24}(?:主角|角色|人物)/u)?.[1]
  return titled?.trim() || premiere?.trim() || localized || ''
}

async function exactIdentity(book, name, signal, read) {
  const aliases = [name, book]
  const query = async (language, titles) => {
    const api = new URL(`https://${language}.wikipedia.org`)
    const { query } = await wikiApi(api, read, signal, {
      action: 'query', titles: titles.filter(Boolean).map(title => title.replaceAll('|', ' ')).join('|'), redirects: '1',
      prop: 'extracts|info|pageprops|langlinks|extlinks', inprop: 'url', ppprop: 'disambiguation', exintro: '1', explaintext: '1', exlimit: 'max',
      lllang: 'en', ellimit: 'max', ...(language === 'zh' ? { variant: 'zh-hans' } : {}),
    })
    const redirects = new Map([...(query?.normalized || []), ...(query?.redirects || [])].map(({ from, to }) => [normalized(from), normalized(to)]))
    return titles.map(title => {
      let key = normalized(title)
      for (let i = 0; i < 5 && redirects.has(key); i++) key = redirects.get(key)
      return query?.pages?.find(page => !page.missing && !Object.hasOwn(page.pageprops || {}, 'disambiguation') && normalized(page.title) === key)
    })
  }
  let localSubject
  if (/\p{Script=Han}/u.test(`${name}${book}`)) {
    const localized = await query('zh', aliases)
    localSubject = localized[0]
    localized.forEach((page, i) => { aliases[i] = page?.langlinks?.find(link => link.lang === 'en')?.title || aliases[i] })
  }
  const needsEnglish = aliases[0] !== name || aliases[1] !== book || !/\p{Script=Han}/u.test(name)
  const [englishSubject, work] = needsEnglish ? await query('en', aliases) : []
  const subject = englishSubject || localSubject
  const localWork = !book && !englishSubject && workFromLead(localSubject)
  const [translatedWork] = localWork && aliases[0] !== name ? await query('zh', [localWork]) : []
  return { subject, localSubject, work, aliases, translatedWork: translatedWork?.langlinks?.find(link => link.lang === 'en')?.title }
}

function fanWikiIdentity(book, name, identity, match) {
  const { subject, work, aliases, translatedWork } = identity
  if ([match, subject].some(page => subjectKind(page?.extract || '') === 'person')) return null
  const canonical = wikiOwner(aliases[0] !== name ? aliases[0] : (match?.title || subject?.title || name))
  const exactMatch = normalized(wikiOwner(subject?.title || '')) === normalized(canonical)
  const inferred = !book && ((exactMatch && workFromLead(subject)) || workFromLead(match))
  const title = work?.title || aliases[1] || translatedWork || inferred
  if (!canonical || !title) return null
  const abbreviations = work?.extract?.match(/^[^(\n]+\((?:also known as|abbreviated(?: as)?)\s+([^)]+)\)/iu)?.[1].match(/\b[A-Z][A-Z\d]*\d+[A-Z\d]*\b|\b[A-Z]{3,}\b/g) || []
  const workAliases = [...new Set([title, aliases[1], inferred, ...abbreviations].filter(Boolean))]
  const matchesWork = exactMatch && (Boolean(inferred) || confirmsWork(subject?.extract || '', canonical, workAliases))
  return { name: canonical, work: title, workAliases, links: matchesWork ? subject?.extlinks || [] : [], abbreviations }
}

function mentions(lead, value) {
  const word = value.normalize('NFKC')
  const text = lead.normalize('NFKC')
  if (/\p{Script=Han}/u.test(word)) return text.includes(word)
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/gu, '\\s+')
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'iu').test(text)
}

const workPrefix = /^(?:the )?(?:\d{4}(?:['’]s)? )?(?:(?:role-playing |visual )?(?:video game|game|novel)|manga(?: series)?|anime(?: series)?|film|(?:television|TV) series) /iu

function confirmsWork(introduction, name, workAliases) {
  return introduction.split(/\n|(?<=[。！？])|\.\s+/u).some(line => {
    if (!mentions(line, name)) return false
    const relation = line.match(/\b(?:character|protagonist|antagonist|companion|appears?|appearance|debuts?)\s+(?:in|from|of)\s+(.+)/iu)?.[1]
    if (relation) {
      const title = relation.replace(workPrefix, '').replace(/^["“'‘]/u, '').normalize('NFKC').toLowerCase()
      return workAliases.some(alias => {
        const work = alias.normalize('NFKC').toLowerCase()
        return title.startsWith(work) && /^(?:\s*$|\s*[.,;()"”'’]|\s+(?:and|where|who|which)\b)/u.test(title.slice(work.length))
      })
    }
    const localized = line.match(/(?:来自|來自|出自|登场|登場)(?:于|於)?《([^》]+)》/u)?.[1] ||
      line.match(/《([^》]+)》[^。]{0,24}(?:主角|角色|人物)/u)?.[1]
    return localized && workAliases.some(alias => normalized(alias) === normalized(localized))
  })
}

async function franchiseWiki(work, name, signal, read) {
  const { query } = await wikiApi(new URL('https://en.wikipedia.org'), read, signal, {
    action: 'query', titles: work.replaceAll('|', ' '), redirects: '1', prop: 'extracts', exintro: '1', explaintext: '1', exlimit: '1',
  })
  const lead = query?.pages?.[0]?.extract?.slice(0, 500) || ''
  const franchise = lead.match(/\bspin[- ]off (?:of|from) the ([A-Z][\w ]{1,46}) (?:series|franchise)\b/u)?.[1]
  return franchise ? [new URL(wikiPath(name), `https://${franchise.toLowerCase().replaceAll(' ', '')}.fandom.com`)] : []
}

async function fanWikiReferences({ work, name, workAliases, links, abbreviations }, signal, read) {
  const ownerMatches = title => normalized(wikiOwner(title)) === normalized(name)
  const readHere = async (value, options) => {
    const response = await read(value, options)
    if (response.url && new URL(response.url).hostname !== new URL(value).hostname) throw new Error('Wiki host changed')
    return response
  }
  const verify = async url => {
    // Fandom's MediaWiki API does not provide the extracts extension.
    const page = url.hostname.endsWith('.fandom.com') ? await wikiLead(url, signal, readHere) : await wikiArticle(url, signal, readHere, true)
    const article = referenceUrl(page?.url)
    return article && article.hostname === url.hostname && wikiSite(article) && ownerMatches(page.title) &&
      confirmsWork(page.introduction, name, workAliases) ? { ...page, article } : null
  }
  const seen = new Set()
  const take = (urls, limit) => {
    const candidates = [...new Map(urls.map(url => [url.href, url])).values()].filter(url => !seen.has(url.href)).slice(0, limit)
    candidates.forEach(url => seen.add(url.href))
    return candidates
  }
  const voice = article => wikiVoice(article, signal, readHere, { expectedOwner: wikiTitle(article).split('/')[0] })
  const linkedArticles = links.map(({ url }) => referenceUrl(url)).filter(url => url && wikiSite(url) &&
    ownerMatches(wikiTitle(url)))
  // An exact subject's own Wikipedia link corroborates the target without relying on its host name.
  const linked = (await Promise.all(take(linkedArticles, 2).map(voice))).find(sources => sources.length)
  if (linked) return linked
  const slug = work.toLowerCase().replace(/[^a-z0-9]/g, '')
  const hosts = abbreviations.filter(alias => alias.length >= 3).slice(0, 2).map(alias => `${alias.toLowerCase()}.wiki`)
  if (/^[a-z\d][ -~]*$/i.test(work) && slug.length >= 2 && slug.length <= 48) hosts.push(`${slug}.wiki.gg`, `${slug}.fandom.com`)
  const guessed = hosts.map(host => new URL(wikiPath(name), `https://${host}`))
  const found = await searchWikiPages(name, work, signal, read)
  const franchise = !found.length && guessed.length && seen.size < MAX_FAN_WIKI_CANDIDATES ? await franchiseWiki(work, name, signal, read) : []
  const verified = (await Promise.all(take([...found, ...franchise, ...guessed], MAX_FAN_WIKI_CANDIDATES - seen.size).map(verify))).filter(Boolean)
  for (const page of verified) {
    const sources = await voice(page.article)
    if (sources.length) return sources
  }
  const fallback = verified.map(page => ({ ...page, content: page.content || voiceEvidence(page.introduction) })).find(page => page.content)
  return fallback ? [{ title: `${fallback.title} · ${fallback.article.hostname}`, url: fallback.url, kind: 'fictional', content: fallback.content }] : []
}

async function detailedVoice(url, page, signal, read) {
  const detail = new URL(url)
  detail.search = new URLSearchParams({ action: 'query', pageids: String(page.pageid), prop: 'extracts', explaintext: '1',
    exsectionformat: 'plain', ...(url.hostname === 'zh.wikipedia.org' ? { variant: 'zh-hans' } : {}), format: 'json', formatversion: '2' })
  try {
    const response = await read(detail.href, { signal, json: true })
    return voiceEvidence(JSON.parse(response.body).query?.pages?.[0]?.extract || '')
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
    const baseTitle = page => normalized(wikiOwner(page.title))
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
    if (work && !legacyBook && characters.length > 1) {
      const qualified = characters.filter(page => normalized(page.title.match(/[（(]([^）)]+)/u)?.[1] || '') === work)
      if (qualified.length) characters.splice(0, characters.length, ...qualified)
    }
    if (name && !legacyBook && !characters.length) characters.push(...books.filter(page => has(page, name)))
    const matches = name ? characters : books
    const available = matches.filter(page => page.extract?.length >= 30 && (!writer || has(page, writer) ||
      (matches.length === 1 && (authorPage || (name && books.some(book => has(book, writer)))))))
    const ambiguous = available.length > 1
    const matched = ambiguous ? [] : available
    const sources = matched.map(page => ({
      title: page.title, url: page.fullurl, content: excerpt(page.extract, character),
    }))
    const match = matched[0]
    if (match) sources[0].kind = books.includes(match) ? '' : subjectKind(match.extract)
    const candidates = available.length ? available : [...new Set([...matches, ...books])]
    const choices = sources.length ? [] : candidates.slice(0, 3)
      .map(page => ({ title: page.title, url: page.fullurl }))
    // For a shared given name, offer search results as options without attributing any of them automatically.
    const givenNameChoices = !work && !matches.length && pages.some(page => baseTitle(page) === name && GIVEN_NAME.test(page.extract?.slice(0, 180) || ''))
      ? pages.filter(page => subjectKind(page.extract || '') && (mentions(page.title, character) || mentions(page.extract || '', character)))
        .slice(0, 3).map(({ title, fullurl }) => ({ title, url: fullurl })) : []
    return { sources, choices: givenNameChoices.length ? givenNameChoices : choices, match, api: url,
      notice: ambiguous || givenNameChoices.length ? 'confirm-match' : sources.length ? '' : 'no-match' }
  } catch {
    signal.throwIfAborted()
    return { sources: [], choices: [], notice: 'lookup-failed' }
  }
}

function reconcileNameLookup(lookup, identity, name) {
  const subject = identity?.subject
  const kind = subjectKind(subject?.extract || '')
  const url = referenceUrl(subject?.fullurl)
  if (!kind || !url || !subject.title || lookup.notice === 'confirm-match') return lookup
  if (lookup.match) {
    const sameSubject = [subject, identity.localSubject].some(page => page && normalized(page.title) === normalized(lookup.match.title))
    if (sameSubject) return lookup
    const choices = [...lookup.sources.map(({ title, url }) => ({ title, url })), { title: subject.title, url: url.href }]
    return { notice: 'confirm-match', sources: [], choices }
  }
  const source = { title: subject.title, url: url.href, kind, content: excerpt(subject.extract, name) }
  return { notice: '', sources: [source], choices: [], match: subject, api: new URL('/w/api.php', url) }
}

export async function characterReferences(reference, character, signal, fetchPage = readPublicReference,
  { workTitle = '', sourceUrl = '', inspirationOnly = false } = {}) {
  signal.throwIfAborted()
  const reads = new Map()
  const read = (value, options) => {
    signal.throwIfAborted()
    const key = `${options.json ? 'json' : 'page'}:${referenceUrl(value)?.href || value}`
    if (!reads.has(key)) reads.set(key, fetchPage(value, options))
    return reads.get(key)
  }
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
  const [pages, searched, identity] = await Promise.all([
    Promise.all(urls.map(url => pageReference(url, name, signal, read))),
    !inspirationOnly && !urls.length && (book || name) ? workReferences(book, name, author, signal, read, Boolean(book && !workTitle)) : empty,
    !inspirationOnly && name && !urls.length && !bookEntry ? exactIdentity(book, name, signal, read) : null,
  ])
  const lookup = book ? searched : reconcileNameLookup(searched, identity, name)
  const verifiedIdentity = identity && lookup.notice !== 'confirm-match' && fanWikiIdentity(book, name, identity, lookup.match)
  const fan = verifiedIdentity ? await fanWikiReferences(verifiedIdentity, signal, read) : []
  if (lookup.match) {
    const { match, api, sources: [source] } = lookup
    const detail = !fan.some(source => source.evidence) && match.pageid ? await detailedVoice(api, match, signal, read) : ''
    source.content = detail || voiceEvidence(match.extract) || (source.kind ? '' : source.content)
  }
  signal.throwIfAborted()
  const linkedSources = pages.flat()
  const automatic = lookup.notice === 'confirm-match' ? [] : [...fan.map(source => ({ ...source, kind: 'fictional' })), ...lookup.sources]
  const candidates = [...linkedSources, ...automatic]
  const sources = candidates.filter((source, index) => candidates.findIndex(candidate => candidate.url === source.url) === index).slice(0, 3)
  return { sources, choices: sources.length ? [] : lookup.choices,
    notices: [sources.length ? '' : lookup.notice, pages.some(page => !page.length) ? 'link-failed' : ''].filter(Boolean),
    excerpt: notes.join('\n'), book, author, name,
    aliases: [verifiedIdentity?.name, verifiedIdentity?.work, identity?.aliases[0], identity?.aliases[1], identity?.subject?.title,
      identity?.localSubject?.title, ...sources.flatMap(source => source.aliases || [])].filter(Boolean) }
}
