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
    const host = new URL(address).hostname
    if (host.endsWith('wiki.gg')) throw new Error('Unavailable')
    const query = host.endsWith('fandom.com') ? { general: { sitename: 'Hades Wiki' }, pages: [fandom] } : { pages: [myth, game] }
    return { body: JSON.stringify({ query }) }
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
        return { body: JSON.stringify({ query: { pages: [{ title: character, extract: `Astarion is a fictional character from ${game}.`, extlinks: [{ url: target }] }, { title: game }] } }) }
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
    for (const options of [{ workTitle }, { sourceUrl: `${target}/Banter` }]) {
      const result = await characterReferences('', name, signal, read, options)
      assert.equal(result.name, name)
      assert.ok(result.aliases.includes(character))
      if (options.workTitle) assert.equal(result.sources[0].content, paragraph)
      const dialogue = result.sources.find(source => source.evidence === 'dialogue')
      assert.ok(dialogue.content.includes(`${relationship} | ${line}`))
      assert.match(dialogue.content, /If challenged\) \| That was the polite version\./)
      assert.doesNotMatch(dialogue.content, /Wrong speaker|Ending spoiler/)
      assert.ok(requests.every(host => ['zh.wikipedia.org', 'en.wikipedia.org', 'bg3.wiki'].includes(host)))
    }
  }
})
