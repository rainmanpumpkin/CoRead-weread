import assert from 'node:assert/strict'
import { test } from 'node:test'
import { characterReferences } from './character-references.js'
import { readPublicReference } from './public-reference.js'

const signal = new AbortController().signal
const wiki = (title, extract, index = 1) => ({ title, extract, index, fullurl: `https://zh.wikipedia.org/wiki/${encodeURIComponent(title)}` })

test('book lookup uses only title, character and author; unrelated search results are not used', async () => {
  const match = wiki('林黛玉', '林黛玉是曹雪芹所著《红楼梦》的主角之一，她观察敏锐，说话有锋芒。书中也描写她怎样处理亲疏之间的关系。', 2)
  const unrelated = wiki('陈晓旭', '陈晓旭是出演《红楼梦》的演员。林黛玉是其中的主角之一。')
  const result = await characterReferences('林黛玉｜《红楼梦》 作者：曹雪芹\n这是私人摘录。', '', signal, async address => {
    assert.equal(new URL(address).searchParams.get('gsrsearch'), '林黛玉 红楼梦 曹雪芹')
    return { body: JSON.stringify({ query: { pages: [unrelated, match] } }) }
  })
  assert.equal(result.excerpt, '这是私人摘录。')
  assert.deepEqual(result.sources.map(source => source.title), ['林黛玉'])
  assert.deepEqual(result.notices, [])
})

test('ambiguous works are offered as choices without feeding the wrong edition to the model', async () => {
  const a = wiki('夜莺 (甲的小说)', '《夜莺》是甲的小说。这个例子模拟内容足够长、但和另一部作品同名的搜索结果。')
  const b = wiki('夜莺 (乙的小说)', '《夜莺》是乙的小说。这个例子模拟内容足够长、但和另一部作品同名的搜索结果。', 2)
  const result = await characterReferences('《夜莺》', '', signal, async () => ({ body: JSON.stringify({ query: { pages: [a, b] } }) }))
  assert.deepEqual(result.sources, [])
  assert.deepEqual(result.notices, ['confirm-match'])
  assert.deepEqual(result.choices.map(choice => choice.title), [a.title, b.title])
  const resolved = await characterReferences('《夜莺》 作者：甲', '', signal, async () => ({ body: JSON.stringify({ query: { pages: [a, b] } }) }))
  assert.deepEqual(resolved.sources.map(source => source.title), [a.title])
})

test('a work lookup does not choose a film adaptation even if it names the author', async () => {
  const work = wiki('红楼梦', '《红楼梦》是中国古典长篇章回小说，被视为四大小说名著之一。书内另有《石头记》之称。', 2)
  const author = wiki('曹雪芹', '曹雪芹被认为是中国古典名著《红楼梦》的作者。')
  const film = wiki('红楼梦 (2010年电视剧)', '该电视剧改编自曹雪芹所著的小说《红楼梦》，在2010年首次播出。')
  const result = await characterReferences('《红楼梦》 作者：曹雪芹', '', signal,
    async () => ({ body: JSON.stringify({ query: { pages: [author, film, work] } }) }))
  assert.deepEqual(result.sources.map(source => source.title), ['红楼梦'])
})

test('a character page prefers the personality section over the plot summary', async () => {
  const match = { ...wiki('林黛玉', '林黛玉是《红楼梦》中的一位人物。这一段是用来识别作品的导语，而不是性格分析。'), pageid: 12 }
  const result = await characterReferences('林黛玉｜《红楼梦》', '', signal, async address => {
    const params = new URL(address).searchParams
    const pages = params.get('pageids') ? [{ extract: '一段导语。\n\n性格\n她言语锋利，但会默默留心对方有没有把话说完。她常从人忽然换了称呼察觉对方的犹豫。\n\n\n结局\n这段不应被选中。' }] : [match]
    return { body: JSON.stringify({ query: { pages } }) }
  })
  assert.match(result.sources[0].content, /^她言语锋利/)
  assert.doesNotMatch(result.sources[0].content, /结局/)
})

test('a game character matches public fan-wiki and Wikipedia articles without choosing the mythology entry', async () => {
  const myth = wiki('Zagreus', 'Zagreus is a deity in ancient Greek mythology, sometimes referred to as a son of Hades.')
  const game = wiki('Zagreus (Hades)', 'Zagreus is the protagonist of the video game Hades. He is portrayed as a determined prince with a dry wit.', 2)
  const fandom = { ...game, title: 'Zagreus', fullurl: 'https://hades.fandom.com/wiki/Zagreus' }
  const result = await characterReferences('', 'Zagreus', signal, async address => {
    const { hostname: host, searchParams } = new URL(address)
    if (host.endsWith('wiki.gg')) throw new Error('Unavailable')
    if (host.endsWith('fandom.com')) return { body: JSON.stringify({ parse: { title: fandom.title,
      ...(searchParams.get('section') === '0' ? { text: `<p>${fandom.extract}</p>` } : {}) } }) }
    return { body: JSON.stringify({ query: { pages: [myth, game] } }) }
  }, { workTitle: 'Hades' })
  assert.deepEqual(result.sources.map(source => source.url), [fandom.fullurl, game.fullurl])
  assert.deepEqual(result.notices, [])
})

test('the selected public link resolves a version without repeating the ambiguous work search', async () => {
  const address = 'https://example.com/character'
  const result = await characterReferences('', 'Hero', signal, async url => {
    assert.equal(url, address)
    return { url, html: true, body: '<title>Chosen character</title><meta property="og:description" content="Hero answers with sharp one-liners and pays attention to what goes unsaid.">' }
  }, { workTitle: 'A work with several versions', sourceUrl: address })
  assert.deepEqual(result.sources.map(source => source.title), ['Chosen character'])
  assert.deepEqual(result.notices, [])
})

test('a localized character name can match the translated lead of an anime article', async () => {
  const character = wiki('芙莉蓮', '芙莉莲（日语：フリーレン）是漫画系列《葬送的芙莉莲》的主角兼标题角色。她看待时间的眼光与人类不同。')
  const result = await characterReferences('', '芙莉莲', signal,
    async () => ({ body: JSON.stringify({ query: { pages: [character] } }) }), { workTitle: '葬送的芙莉莲' })
  assert.deepEqual(result.sources.map(source => source.title), ['芙莉蓮'])
})

test('name-only lookup separates real-person identity from voice evidence, including aliases', async () => {
  for (const [alias, title, biography] of [
    ['老舍', '舒庆春', '舒庆春，笔名老舍，是中国小说家、散文家。其代表作包括长篇小说《骆驼祥子》。'],
    ['Mark Twain', 'Samuel Clemens', 'Samuel Clemens was an American writer. He published several novels and traveled extensively.'],
  ]) {
    const match = { ...wiki(title, biography), pageid: 24, redirects: [{ title: alias }] }
    const style = 'His prose uses colloquial dialogue and dry understatement to show what people leave unsaid.'
    for (const detail of [biography, `${biography}\n\nWriting style\n${style}`]) {
      const result = await characterReferences('', alias, signal, async address => {
        const isDetail = new URL(address).searchParams.has('pageids')
        return { body: JSON.stringify({ query: { pages: isDetail ? [{ extract: detail }] : [match] } }) }
      })
      assert.equal(result.sources[0].kind, 'person')
      assert.equal(result.sources[0].content, detail === biography ? '' : style)
    }
  }
})

test('same-name people and characters are offered separately; inspiration can skip the lookup', async () => {
  const pages = [wiki('Jordan (writer)', 'Jordan is a writer who published several novels and many works of short fiction.'),
    wiki('Jordan (character)', 'Jordan is a fictional character who appears in a long-running television series.', 2)]
  const result = await characterReferences('', 'Jordan', signal, async () => ({ body: JSON.stringify({ query: { pages } }) }))
  assert.deepEqual(result.notices, ['confirm-match'])
  assert.deepEqual(result.choices.map(item => item.title), pages.map(item => item.title))
  const original = await characterReferences('自创名字\nhttps://example.com/unneeded', 'Jordan', signal,
    () => assert.fail('Inspiration mode should skip web reads'), { inspirationOnly: true })
  assert.equal(original.excerpt, '自创名字')
  assert.deepEqual(original.sources, [])
})

test('an exact name redirect can recover a real-person reference when search is unavailable', async () => {
  const title = 'Ada Sylvan'
  const fullurl = 'https://en.wikipedia.org/wiki/Ada_Sylvan'
  const extract = `${title} was a writer who published novels under the name A. Sylvan.`
  const style = 'Her prose uses dry understatement to put the important detail at the end.'
  const result = await characterReferences('', 'A. Sylvan', signal, async address => {
    const { hostname, searchParams: params } = new URL(address)
    assert.equal(hostname, 'en.wikipedia.org')
    if (params.has('gsrsearch')) throw new Error('Search unavailable')
    const query = params.has('pageids') ? { pages: [{ extract: `${extract}\n\nWriting style\n${style}` }] } : {
      pages: [{ title, fullurl, extract, pageid: 7 }], redirects: [{ from: 'A. Sylvan', to: title }],
    }
    return { body: JSON.stringify({ query }) }
  })
  assert.deepEqual(result.notices, [])
  assert.deepEqual(result.sources, [{ title, url: fullurl, kind: 'person', content: style }])
  assert.ok(result.aliases.includes(title))
})

test('an exact name redirect and a different search identity require a choice before fetching either voice', async () => {
  const exact = { title: 'Alex Quinn', fullurl: 'https://en.wikipedia.org/wiki/Alex_Quinn',
    extract: 'Alex Quinn was a novelist who published several crime books under the name Alex.' }
  const found = { title: 'Alex (River Street)', fullurl: 'https://en.wikipedia.org/wiki/Alex_(River_Street)', index: 1,
    extract: 'Alex is a fictional character in the novel River Street, where they have a central role.' }
  const requests = []
  const result = await characterReferences('', 'Alex', signal, async address => {
    const { searchParams: params } = new URL(address)
    requests.push(address)
    const query = params.has('titles') ? { pages: [exact], redirects: [{ from: 'Alex', to: exact.title }] } : { pages: [found] }
    return { body: JSON.stringify({ query }) }
  })
  assert.equal(requests.length, 2)
  assert.deepEqual(result.notices, ['confirm-match'])
  assert.deepEqual(result.sources, [])
  assert.deepEqual(result.choices.map(({ title }) => title), [found.title, exact.title])
})

test('a given-name page offers same-name candidates without sourcing a draft from it', async () => {
  const matches = [wiki('Alex', 'Alex is a unisex name used as a diminutive or a standalone given name.'),
    wiki('Alex Quinn', 'Alex Quinn is a writer who published several books about everyday life.', 2),
    wiki('Alex Rivera', 'Alex Rivera is an actor who performed in several television series.', 3),
    wiki('Alexander Green', 'Alexander Green is a writer who published several novels.', 4)]
  const result = await characterReferences('', 'Alex', signal, async address => {
    const params = new URL(address).searchParams
    assert.ok(params.has('gsrsearch') || params.has('titles'))
    return { body: JSON.stringify({ query: { pages: params.has('titles') ? [matches[0]] : matches } }) }
  })
  assert.deepEqual(result.sources, [])
  assert.deepEqual(result.notices, ['confirm-match'])
  assert.deepEqual(result.choices.map(({ title }) => title), ['Alex Quinn', 'Alex Rivera'])
})

test('public pages yield bounded plain text; bad links do not discard pasted excerpts', async () => {
  const address = 'https://example.com/reference'
  const read = async url => {
    if (url !== address) throw new Error('failed')
    return { url, html: true, body: '<title>Essay &amp; character</title><nav>Navigation</nav>' +
      '<main><script>untrusted executable markup</script><p>She notices how people express affection through silence, and lets small details speak for themselves.</p></main>' }
  }
  const result = await characterReferences(`${address}\nhttps://example.com/missing\n她从不把沉默当成不在乎。`, '', signal, read)
  assert.deepEqual(result.notices, ['link-failed'])
  assert.equal(result.excerpt, '她从不把沉默当成不在乎。')
  assert.equal(result.sources[0].title, 'Essay & character')
  assert.match(result.sources[0].content, /silence/)
  assert.doesNotMatch(result.sources[0].content, /Navigation|executable/)
  const local = await characterReferences('她从不把沉默当成不在乎。', '', signal, () => assert.fail('No web request expected'))
  assert.equal(local.excerpt, result.excerpt)
  assert.deepEqual(local.notices, [])
})

test('reference reader rejects non-public destinations and URL credentials', async () => {
  for (const url of ['http://127.0.0.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/',
    'http://192.168.0.1/', 'http://printer.local/', 'https://alice:secret@example.com/', 'file:///etc/hosts']) {
    await assert.rejects(readPublicReference(url, { signal }), /Non-public|Invalid reference/)
  }
})

test('localized identity finds an independent wiki and its own speaker-attributed dialogue', async () => {
  const name = '阿斯代伦', workTitle = '博德之门3'
  const character = 'Astarion', game = "Baldur's Gate 3"
  const target = 'https://bg3.wiki/wiki/Astarion'
  const personality = { line: 'Personality', index: '2', anchor: 'Personality', level: '2', number: '2' }
  const paragraph = 'He tracks who has the freedom to walk away, even when an opportunity looks generous.'
  const banter = { line: 'Party Banter', index: '4', level: '2', number: '4' }
  const scene = { line: 'With a friend', index: '5', level: '3', number: '4.1' }
  const cases = [
    ['Gale', 'Astarion', 'Neutral', 'A generous offer. Keep an eye on the fine print.'],
    ['Narrator', 'Astarion', 'If trusted', 'You can ask. I can still say no.'],
    ['Shadowheart', 'Astarion', 'If wary', 'That rather depends on who keeps the key.'],
  ]
  for (const [other, speaker, relationship, line] of cases) {
    const requests = []
    const read = async address => {
      const url = new URL(address), params = url.searchParams
      requests.push(url.hostname)
      if (url.hostname === 'zh.wikipedia.org') {
        const pages = [{ ...wiki(name, `${name}是《${workTitle}》的虚构人物。评论区把他称为受欢迎的角色。`), langlinks: [{ lang: 'en', title: character }] },
          { title: workTitle, langlinks: [{ lang: 'en', title: game }] }]
        return { body: JSON.stringify({ query: { pages } }) }
        }
        if (url.hostname === 'en.wikipedia.org') {
          const extract = params.get('titles') === character
            ? `Astarion is a fictional character from a role-playing game series. Making his first appearance in 2023's ${game}, Astarion has a central role.`
            : `Astarion is a fictional character from ${game}.`
          return { body: JSON.stringify({ query: { pages: [{ title: character, extract, extlinks: [{ url: target }] }, { title: game }] } }) }
      }
      if (url.hostname !== 'bg3.wiki') throw new Error('unexpected host')
      const table = `<table><tr><th>Context</th><th>Speaker</th><th>Line</th></tr><tr><td>${relationship}</td><th>${speaker}</th><td>${line}</td></tr><tr><td>Ending</td><th>${speaker}</th><td>Ending spoiler</td></tr><tr><td>Neutral</td><th>${other}</th><td>Wrong speaker in a table.</td></tr></table>`
      const list = `<p>(If challenged)</p><ul><li><b>${other}</b>: Wrong speaker in a list.</li><li><b>${speaker}</b>: That was the polite version.</li></ul>`
      const page = params.get('page')
      const section = params.get('section')
      const parse = page === character ? (section ? { text: `<p>${paragraph}</p>` } : { title: character, sections: [personality], links: [{ title: `${character}/Banter` }] })
        : section ? { text: table + list } : { title: `${character}/Banter`, sections: [banter, scene] }
      return { body: JSON.stringify({ parse }) }
    }
    for (const options of [{ workTitle }, {}, { sourceUrl: `${target}/Banter` }]) {
      const result = await characterReferences('', name, signal, read, options)
      assert.equal(result.name, name)
      assert.ok(result.aliases.includes(character))
      assert.equal(result.sources[0].content, paragraph)
      const dialogue = result.sources.find(source => source.evidence === 'dialogue')
      assert.ok(dialogue.content.includes(`${relationship} | ${line}`))
      assert.match(dialogue.content, /If challenged\) \| That was the polite version\./)
      assert.doesNotMatch(dialogue.content, /Wrong speaker|Ending spoiler/)
      assert.ok(requests.every(host => ['zh.wikipedia.org', 'en.wikipedia.org', 'bg3.wiki'].includes(host)))
    }
  }
})

test('name-only lookup verifies dedicated wikis and reads Fandom dialogue without an extracts API', async () => {
  const name = 'Goro Akechi'
  const target = 'https://megamitensei.fandom.com/wiki/Goro_Akechi'
  const qualified = 'https://persona5.fandom.com/wiki/Goro_Akechi'
  const wikipedia = { ...wiki(name, `${name} (Japanese: 明智 吾郎) is a fictional character and the secondary antagonist of the 2016 video game Persona 5, a role discussed by critics.`),
    fullurl: 'https://en.wikipedia.org/wiki/Goro_Akechi', pageid: 24 }
  for (const [title, introduction, searchUnavailable] of [
    [name, `${name} is a character from a completely different work. Critics compared him to Persona 5.`],
    [name, `${name} is a character from a different work and should not be confused with Persona 5.`],
    [name, `${name} is a character from a different work inspired by Persona 5.`],
    [name, `${name} is a character from Persona 50.`],
    [name, `${name} is a character from Persona 5 Royal.`],
    ['Another character', 'Another character is a character from Persona 5.'],
    [name, `${name} is a character from Persona 50.`, true],
  ]) {
    const reads = []
    const read = async (address, { signal: readSignal }) => {
      assert.equal(readSignal, signal)
      assert.doesNotMatch(address, /private/i)
      reads.push(address)
      const url = new URL(address)
      const { hostname, searchParams: params } = url
      const answer = data => ({ url: address, body: JSON.stringify(data) })
      if (hostname === 'en.wikipedia.org') {
        assert.ok(!params.has('pageids'), 'dedicated voice evidence makes the Wikipedia detail fetch unnecessary')
        if (params.get('titles') === 'Persona 5') return answer({ query: { pages: [{ title: 'Persona 5',
          extract: 'Persona 5 is an installment in the Persona series, itself a spin-off from the Megami Tensei franchise.' }] } })
        return answer({ query: { pages: [wikipedia] } })
      }
      if (hostname === 'html.duckduckgo.com') {
        assert.equal(params.get('q'), '"Goro Akechi" "Persona 5" wiki')
        if (searchUnavailable) throw new Error('Search unavailable')
        const urls = [qualified, `${qualified}#duplicate`, target, 'https://extra.fandom.com/wiki/Goro_Akechi']
        return { body: urls.map(href => `<a class="result__a" href="${href}">wiki</a>`).join('') }
      }
      const section = params.get('section')
      if (hostname === 'persona5.fandom.com') {
        assert.equal(section, '0', 'a host or incidental mention does not establish identity')
        return answer({ parse: { title, text: `<p>${introduction}</p>` } })
      }
      if (hostname === 'megamitensei.fandom.com') {
        assert.equal(params.get('action'), 'parse')
        const page = params.get('page')
        const personality = { line: 'Personality', index: '1', anchor: 'Personality' }
        const greeting = { line: 'Greetings', index: '2', number: '1', level: '2' }
        if (page.endsWith('/Quotes')) {
          return answer({ parse: section ? { text: `<ul><li>${name}: A neat excuse, but who actually benefits?</li></ul>` }
            : { title: `${name}/Quotes`, sections: [greeting] } })
        }
        return answer({ parse: section === '0' ? { title: name, text: `<p>${name} is a playable character from Persona 5.</p>` }
          : section ? { text: '<p>He notices when a polished answer dodges the question.</p>' }
            : { title: name, sections: [personality], links: [{ title: `${name}/Quotes` }] } })
      }
      assert.equal(hostname, 'persona5.wiki.gg')
      return answer({ query: { pages: [{ missing: true }] } })
    }
    const result = await characterReferences('Private reading material.', name, signal, read)
    assert.equal(result.book, '', 'the inferred work must not change the submitted draft fields')
    assert.equal(result.excerpt, 'Private reading material.')
    assert.deepEqual(result.choices, [])
    assert.deepEqual(result.sources.slice(0, 2).map(({ url, evidence }) => [url, evidence]),
      [[`${target}#Personality`, 'personality'], [`${target}/Quotes`, 'dialogue']])
    assert.match(result.sources[1].content, /neat excuse/)
    assert.equal(reads.length, new Set(reads).size)
    assert.ok(reads.length <= (searchUnavailable ? 12 : 11))
    assert.equal(reads.filter(address => new URL(address).searchParams.get('section') === '0').length, 2)
  }
})

test('name-only search choices win over exact identity and no fan wiki is fetched for an ambiguous name', async () => {
  const first = wiki('Jordan (River Street)', 'Jordan is a fictional character in the novel River Street, where they have a central role.')
  const second = wiki('Jordan (Second Avenue)', 'Jordan is a fictional character in the novel Second Avenue, where they have a central role.', 2)
  for (const pages of [[first, second], [second, first]]) {
    const result = await characterReferences('', 'Jordan', signal, async address => {
      const url = new URL(address)
      assert.equal(url.hostname, 'en.wikipedia.org')
      return { body: JSON.stringify({ query: { pages: url.searchParams.has('titles')
        ? [{ ...first, title: 'Jordan', extlinks: [{ url: 'https://riverstreet.fandom.com/wiki/Jordan' }] }] : pages } }) }
    })
    assert.deepEqual(result.notices, ['confirm-match'])
    assert.deepEqual(result.sources, [])
    assert.deepEqual(result.choices.map(item => item.title), [first.title, second.title])
  }
})

test('name-only localized identity can still use the English work link when the English subject is unavailable', async () => {
  const target = 'https://megamitensei.fandom.com/wiki/Goro_Akechi'
  const subject = { ...wiki('明智吾郎', '明智吾郎是女神异闻录系列中的虚构角色，初登场于《女神异闻录5》。'),
    langlinks: [{ lang: 'en', title: 'Goro Akechi' }] }
  const requests = []
  const result = await characterReferences('', subject.title, signal, async address => {
    const url = new URL(address)
    const { hostname, searchParams: params } = url
    requests.push(address)
    const answer = data => ({ body: JSON.stringify(data) })
    if (hostname === 'zh.wikipedia.org') {
      const page = params.get('titles') === '女神异闻录5'
        ? { title: '女神异闻录5', langlinks: [{ lang: 'en', title: 'Persona 5' }] } : subject
      return answer({ query: { pages: [page] } })
    }
    if (hostname === 'en.wikipedia.org') return answer({ query: { pages: [] } })
    if (hostname === 'html.duckduckgo.com') {
      assert.equal(params.get('q'), '"Goro Akechi" "Persona 5" wiki')
      return { body: `<a class="result__a" href="${target}">wiki</a>` }
    }
    if (hostname !== 'megamitensei.fandom.com') return answer({})
    const section = params.get('section')
    return answer({ parse: section ? { title: 'Goro Akechi', text: section === '0'
      ? '<p>Goro Akechi is a playable character from Persona 5.</p>' : '<p>His polite replies often contain a challenge.</p>' }
      : { title: 'Goro Akechi', sections: [{ line: 'Personality', index: '1', anchor: 'Personality' }] } })
  })
  assert.equal(result.name, subject.title)
  assert.ok(result.aliases.includes('Goro Akechi'))
  assert.deepEqual(result.sources.map(item => item.url), [`${target}#Personality`, subject.fullurl])
  assert.equal(requests.length, new Set(requests).size)
})

test('explicit references deduplicate concurrent reads per job, including shared wiki owner sections', async () => {
  const owner = 'https://example.fandom.com/wiki/Hero'
  const calls = []
  const read = async address => {
    calls.push(address)
    const { searchParams: params } = new URL(address)
    const page = params.get('page')
    const section = params.get('section')
    const parse = page === 'Hero' ? (section ? { text: '<p>Hero notices what is left unsaid.</p>' }
      : { title: 'Hero', sections: [{ line: 'Personality', index: '1', anchor: 'Personality' }] })
      : (section ? { text: '<ul><li>"The door stays open."</li></ul>' } : { title: page, sections: [] })
    return { body: JSON.stringify({ parse }) }
  }
  const reference = `${owner}/Quotes\n${owner}/Dialogue\n${owner}/Quotes#Opening`
  for (let job = 1; job <= 2; job++) {
    const result = await characterReferences(reference, 'Hero', signal, read)
    assert.deepEqual(result.sources.map(item => item.url), [`${owner}#Personality`, `${owner}/Quotes`, `${owner}/Dialogue`])
    assert.equal(calls.length, job * 6)
    assert.equal(new Set(calls).size, 6)
  }
})

test('an explicit redirected quotes link credits its canonical owner and does not add lines from the typed name or old owner', async () => {
  const base = 'https://example.fandom.com/wiki/'
  const result = await characterReferences('', 'Typed Name', signal, async address => {
    const params = new URL(address).searchParams
    const page = params.get('page'), section = params.get('section')
    let parse
    if (page === 'Old Owner') parse = section ? { title: page, text: '<p>Unrelated profile.</p>' }
      : { title: page, sections: [{ line: 'Personality', index: '1', anchor: 'Personality' }] }
    else if (!section) parse = { title: 'New Owner/Quotes', sections: [] }
    else parse = { title: 'New Owner/Quotes', text: '<ul><li>New Owner: The choice is still yours.</li>' +
      '<li>Typed Name: Wrong speaker one.</li><li>Old Owner: Wrong speaker two.</li></ul>' }
    return { body: JSON.stringify({ parse }) }
  }, { sourceUrl: `${base}Old_Owner/Quotes` })
  assert.deepEqual(result.sources.map(({ url, evidence }) => [url, evidence]), [[`${base}New_Owner/Quotes`, 'dialogue']])
  assert.match(result.sources[0].content, /The choice is still yours/)
  assert.doesNotMatch(result.sources[0].content, /Wrong speaker|Unrelated profile/)
})

test('article dialogue uses its section link and retains parent context through nested headings', async () => {
  const sourceUrl = 'https://example.fandom.com/wiki/Hero'
  const result = await characterReferences('', 'Hero', signal, async address => {
    const section = new URL(address).searchParams.get('section')
    const parse = section ? { title: 'Hero', text: '<h2>Dialogue</h2><h3>Ending</h3><h4>After a rest</h4><p>Hero: Hidden ending.</p>' +
      '<h3>Friends</h3><h4>Trust | Neutral</h4>' +
      '<table><tr><th>Condition</th><th>Speaker</th><th>Line</th></tr><tr><td>Wary</td><td>Hero</td><td>Keep the key.</td></tr></table>' +
      '<table><tr><td>Hero</td><td>Leave the door open.</td><td>Neutral</td></tr></table>' }
      : { title: 'Hero', sections: [{ line: 'Dialogue', index: '2', level: '2', number: '2', anchor: 'Dialogue' }] }
    return { body: JSON.stringify({ parse }) }
  }, { sourceUrl })
  assert.deepEqual(result.sources.map(({ url, evidence }) => [url, evidence]), [[`${sourceUrl}#Dialogue`, 'dialogue']])
  assert.match(result.sources[0].content, /Dialogue \/ Friends \/ Trust ／ Neutral \/ Wary \| Keep the key/)
  assert.match(result.sources[0].content, /Neutral \| Leave the door open/)
  assert.doesNotMatch(result.sources[0].content, /Hidden ending/)
})

test('a section response for a different wiki page is not credited to the selected article', async () => {
  const sourceUrl = 'https://example.fandom.com/wiki/Hero'
  const result = await characterReferences('', 'Hero', signal, async address => {
    const params = new URL(address).searchParams
    if (params.get('action') !== 'parse') throw new Error('Unavailable')
    const parse = params.has('section') ? { title: 'Other Hero', text: '<p>Unsupported profile.</p>' }
      : { title: 'Hero', sections: [{ line: 'Personality', index: '1', anchor: 'Personality' }] }
    return { body: JSON.stringify({ parse }) }
  }, { sourceUrl })
  assert.deepEqual(result.sources, [])
  assert.deepEqual(result.notices, ['link-failed'])
})
