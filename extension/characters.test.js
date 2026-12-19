import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { deferred, event, fixtureDocument } from './test-fixtures.mjs'

const script = readFileSync(new URL('./characters.js', import.meta.url), 'utf8').replace('export function', 'function')
const roster = { profiles: [{ id: 'default', name: '搭子' }], activeId: 'default' }
const profile = { ...roster.profiles[0], revision: 1 }

function editor(reply) {
  const document = fixtureDocument()
  const get = document.getElementById
  const dialog = get('characters')
  dialog.showModal = () => { dialog.open = true; get('close-characters').focus() }
  const calls = []
  const timers = new Map()
  let id = 0
  const setup = runInNewContext(`${script}\ncharacterEditor`, {
    document, AbortController, crypto: { randomUUID }, window: { confirm: () => true },
    Option: function (label, value) { return Object.assign(document.createElement('option'), { textContent: label, value }) },
    chrome: { storage: { onChanged: { addListener() {} } } },
    setTimeout(fn) { timers.set(++id, fn); return id }, clearTimeout(id) { timers.delete(id) },
  })
  const open = setup(async (action, data) => {
    calls.push([action, data])
    return reply(action, data) ?? { characters: roster, character: profile, characterCaptures: { entries: [] } }[action]
  }, () => {}, () => 1)
  const onClose = dialog.close
  dialog.close = () => { dialog.open = false; onClose() }
  return { get, calls, open, close: () => dialog.cancel(event()), timers, document,
    tick() { for (const fn of [...timers.values()]) fn() } }
}

test('closing while loading the roster skips detail work and keeps the reopened editor', async () => {
  for (const reject of [false, true]) {
    const old = deferred()
    let loads = 0
    const panel = editor(action => action === 'characters' && ++loads === 1 ? old.promise : undefined)
    const opener = panel.get('companion')
    opener.focus()
    panel.open()
    panel.close()
    assert.equal(panel.document.activeElement, opener)
    panel.open()
    await setImmediate()
    if (reject) old.reject(new Error('offline'))
    else old.resolve({ profiles: [], activeId: 'obsolete' })
    await setImmediate()
    assert.deepEqual(panel.calls.filter(([action]) => action === 'character').map(([, data]) => data.id), ['default'])
    assert.equal(panel.get('character-name').value, '搭子')
    assert.equal(panel.get('character-feedback').textContent, '')
  }
})

test('closing preview cancels polling and ignores obsolete completions', async () => {
  for (const phase of ['enqueue', 'pending', 'result', 'failed poll']) {
    const old = deferred()
    let queued = 0
    const panel = editor((action, data) => {
      if (action === 'characterJob') {
        queued++
        assert.equal(data.job.profile.traits, queued === 1 ? '未保存的口吻' : '')
        return phase === 'enqueue' && queued === 1 ? old.promise : { id: queued }
      }
      if (action === 'characterResult') {
        if (data.id !== 1) return { content: 'new preview' }
        if (phase === 'pending') return { pending: true }
        if (phase === 'failed poll') return Promise.reject(new Error('temporary failure'))
        return old.promise
      }
    })
    const opener = panel.get('companion')
    opener.focus()
    const preview = () => {
      panel.get('preview-passage').value = '试聊选段'
      panel.get('preview-character').click()
    }
    panel.open()
    await setImmediate()
    panel.get('traits').value = '未保存的口吻'
    preview()
    await setImmediate()
    assert.equal(panel.timers.size, ['pending', 'failed poll'].includes(phase) ? 1 : 0)
    panel.close()
    assert.equal(panel.timers.size, 0)
    assert.equal(panel.document.activeElement, opener)
    panel.open()
    await setImmediate()
    preview()
    await setImmediate()
    old.resolve(phase === 'enqueue' ? { id: 1 } : { content: 'obsolete preview' })
    panel.tick()
    await setImmediate()
    assert.equal(panel.get('preview-result').textContent, 'new preview')
    assert.equal(panel.get('character-feedback').textContent, '试聊完成。')
    const polls = panel.calls.filter(([action]) => action === 'characterResult').map(([, data]) => data.id)
    assert.deepEqual(polls, phase === 'enqueue' ? [2] : [1, 2])
    assert.ok(panel.calls.every(([action]) => action !== 'saveCharacter'))
  }
})

test('an open preview retries transient polls and settles on the answer', async () => {
  for (const failures of [0, 1, 2]) {
    let remaining = failures
    const panel = editor(action => {
      if (action === 'characterJob') return { id: 'preview' }
      if (action === 'characterResult') {
        if (remaining > 0) { remaining--; return Promise.reject(new Error('temporary failure')) }
        return { content: 'preview answer' }
      }
    })
    panel.open()
    await setImmediate()
    panel.get('preview-passage').value = '试聊选段'
    panel.get('preview-character').click()
    await setImmediate()
    for (let attempt = 0; attempt < failures; attempt++) {
      assert.equal(panel.get('character-feedback').textContent, '正在试聊…')
      assert.equal(panel.timers.size, 1)
      panel.tick()
      await setImmediate()
    }
    assert.equal(panel.get('preview-result').textContent, 'preview answer')
    assert.equal(panel.get('character-feedback').textContent, '试聊完成。')
    assert.equal(panel.timers.size, 0)
  }
})

test('changing the passage or voice invalidates the previous test reply', async () => {
  const panel = editor(action => {
    if (action === 'characterJob') return { id: 'preview' }
    if (action === 'characterResult') return { content: 'Answer for the earlier draft' }
  })
  panel.open()
  await setImmediate()
  panel.get('preview-passage').value = 'Original passage'
  panel.get('preview-character').click()
  await setImmediate()
  assert.equal(panel.get('preview-result').textContent, 'Answer for the earlier draft')
  panel.get('traits').value = 'New voice'
  panel.get('character-form').input(event())
  assert.equal(panel.get('preview-result').textContent, '')
  assert.match(panel.get('character-feedback').textContent, /重新试聊/u)
})

test('source options expire when generation inputs change', async () => {
  const panel = editor(action => {
    if (action === 'characterJob') return { id: 'design' }
    if (action === 'characterResult') return { references: { choices: [{ url: 'https://example.com/book', title: 'First book' }] } }
  })
  panel.open()
  await setImmediate()
  panel.get('new-character').click()
  panel.get('character-name').value = 'Character'
  panel.get('work-title').value = 'First book'
  await panel.get('generate-character').click()
  const choice = panel.get('reference-options').querySelector('button')
  assert.equal(choice.textContent, 'First book')
  panel.get('design-brief').value = 'Changed input'
  panel.get('character-form').input(event())
  assert.equal(panel.get('design-suggestion').hidden, true)
  await choice.click()
  assert.equal(panel.calls.filter(([action]) => action === 'characterJob').length, 1)
  await panel.get('generate-character').click()
  assert.equal(panel.calls.filter(([action]) => action === 'characterJob').at(-1)[1].job.sourceUrl, '')
})

test('capture removal completion belongs to the editor session that started it', async () => {
  for (const reject of [false, true]) {
    const removing = deferred()
    let loads = 0
    const panel = editor(action => {
      if (action === 'characterCaptures') {
        const title = ++loads === 1 ? 'first session' : 'second session'
        return { entries: [{ id: title, title, text: 'passage' }] }
      }
      if (action === 'removeCharacterCaptures') return removing.promise
    })
    panel.open()
    await setImmediate()
    const list = panel.get('capture-list')
    const removal = list.querySelector('button').click()
    panel.close()
    panel.open()
    await setImmediate()
    const focus = panel.get('character-name')
    focus.focus()
    if (reject) removing.reject(new Error('offline'))
    else removing.resolve({ entries: [] })
    await removal
    assert.match(list.textContent, /second session/u)
    assert.equal(panel.get('character-feedback').textContent, '')
    assert.equal(panel.document.activeElement, focus)
  }
})

test('a suggested memory is saved only after the reader adds it and saves the profile', async () => {
  for (const action of ['dismiss', 'save without adding', 'add and save']) {
    const panel = editor((name, data) => {
      if (name === 'character') return { ...profile, memory: '既有记忆' }
      if (name === 'characterJob') return { id: 'memory-job' }
      if (name === 'characterResult') return { content: '模型建议' }
      if (name === 'saveCharacter') return { ...data.profile, revision: 2 }
    })
    const field = panel.get('reading-memory')
    field.maxLength = 900
    panel.open({ kind: 'memory', characterId: 'default', requestId: 'chat:example' })
    await setImmediate()
    assert.equal(panel.get('memory-draft').value, '模型建议')
    assert.equal(field.value, '既有记忆')
    if (action === 'add and save') {
      panel.get('memory-draft').value = '读者改写的记忆'
      const add = panel.get('add-memory')
      add.focus()
      await add.click()
      assert.equal(field.value, '既有记忆\n读者改写的记忆')
      assert.ok(panel.document.activeElement === field, 'Focus moves to the updated memory field')
    }
    assert.ok(panel.calls.every(([name]) => name !== 'saveCharacter'))
    if (action === 'dismiss') panel.close()
    else {
      panel.get('character-name').value = '新名字'
      panel.get('character-form').input(event())
      await panel.get('character-form').submit(event())
      await setImmediate()
    }
    assert.deepEqual(panel.calls.filter(([name]) => name === 'saveCharacter').map(([, data]) => data.profile.memory),
      action === 'dismiss' ? [] : [action === 'add and save' ? '既有记忆\n读者改写的记忆' : '既有记忆'])
  }
})

test('a concurrent profile edit retains a memory proposal for review before saving again', async () => {
  let revision = 1
  const panel = editor((action, data) => {
    if (action === 'character') return { ...profile, revision, memory: revision === 1 ? 'Old memory' : 'Newer memory' }
    if (action === 'characterJob') return { id: 'memory' }
    if (action === 'characterResult') return { content: 'Suggested memory' }
    if (action === 'saveCharacter') {
      if (data.profile.revision !== revision) throw Object.assign(new Error('Changed'), { status: 409 })
      return { ...data.profile, revision: ++revision }
    }
  })
  panel.get('reading-memory').maxLength = 900
  panel.open({ characterId: 'default', requestId: 'chat:example' })
  await setImmediate()
  panel.get('memory-draft').value = 'Reviewed proposal'
  await panel.get('add-memory').click()
  revision = 2
  await panel.get('character-form').submit(event())
  assert.equal(panel.get('reading-memory').value, 'Newer memory')
  assert.equal(panel.get('memory-draft').value, 'Reviewed proposal')
  assert.equal(panel.get('memory-suggestion').hidden, false)
  assert.equal(panel.get('save-character').disabled, true)
  assert.equal(panel.document.activeElement, panel.get('memory-draft'))
  await panel.get('add-memory').click()
  await panel.get('character-form').submit(event())
  assert.deepEqual(panel.calls.filter(([action]) => action === 'saveCharacter').map(([, { profile }]) => [profile.revision, profile.memory]), [
    [1, 'Old memory\nReviewed proposal'], [2, 'Newer memory\nReviewed proposal'],
  ])
})

test('committing an IME composition does not generate a draft from the character name', async () => {
  const panel = editor(action => {
    if (action === 'characterJob') return { id: 'design-job' }
    if (action === 'characterResult') return { draft: { name: '收页人', traits: '先说动作，再落一句短判断', examples: [] } }
  })
  panel.open()
  await setImmediate()
  panel.get('new-character').click()
  const name = panel.get('character-name')
  assert.equal(panel.document.activeElement, name)
  name.value = '收页人'
  for (const composition of [{ isComposing: true }, { keyCode: 229 }]) {
    name.keydown(event({ key: 'Enter', ...composition, preventDefault() { assert.fail('IME commit was intercepted') } }))
  }
  assert.ok(panel.calls.every(([action]) => action !== 'characterJob'))
  name.keydown(event({ key: 'Enter' }))
  await setImmediate()
  const [, { job }] = panel.calls.find(([action]) => action === 'characterJob')
  assert.equal(job.kind, 'design')
  assert.equal(job.name, '收页人')
  assert.equal(job.workTitle, '')
  assert.equal(job.reference, '')
  assert.equal(job.brief, '')
  assert.equal(panel.get('traits').value, '先说动作，再落一句短判断')
  assert.ok(panel.calls.every(([action]) => action !== 'saveCharacter'))
})

test('the roster only opens on request, and renaming keeps editing separate from activation', async () => {
  const another = { id: 'second', name: '页灯', revision: 1 }
  const panel = editor((action, data) => {
    if (action === 'characters') return { ...roster, profiles: [...roster.profiles, another] }
    if (action === 'character' && data.id === another.id) return another
    if (action === 'saveCharacter') return { ...data.profile, id: data.profile.id || 'new', revision: 2 }
  })
  panel.open()
  await setImmediate()
  const chooser = panel.get('choose-character'), list = panel.get('character-list')
  const title = panel.get('character-title'), field = panel.get('character-name-field'), name = panel.get('character-name')
  assert.equal(title.textContent, '搭子')
  assert.equal(list.hidden, true)
  assert.equal(field.hidden, true)
  chooser.click()
  assert.equal(chooser.getAttribute('aria-expanded'), 'true')
  await list.children[1].firstElementChild.click()
  assert.equal(list.hidden, true)
  assert.equal(title.textContent, '页灯')
  assert.equal(panel.document.activeElement, chooser)
  panel.get('rename-character').click()
  assert.equal(title.textContent, '重命名角色')
  assert.equal(field.hidden, false)
  assert.equal(panel.document.activeElement, name)
  name.value = '新页灯'
  panel.get('character-form').input(event())
  await panel.get('character-form').submit(event())
  assert.equal(field.hidden, true)
  assert.equal(title.textContent, '新页灯')
  panel.get('new-character').click()
  assert.equal(field.hidden, false)
  name.value = '只填名字'
  panel.get('character-form').input(event())
  await panel.get('character-form').submit(event())
  assert.equal(title.textContent, '只填名字')
  assert.deepEqual(panel.calls.filter(([action]) => ['characterJob', 'useCharacter'].includes(action)), [])
})
