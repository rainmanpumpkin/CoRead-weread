const get = id => document.getElementById(id)
function waitForPoll(signal) {
  return new Promise(resolve => {
    const timer = setTimeout(finish, 700)
    function finish() {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    if (signal.aborted) finish()
    else signal.addEventListener('abort', finish, { once: true })
  })
}

const referenceNotices = {
  'link-failed': '有链接读不到。可以贴相关摘录再试。',
  'lookup-failed': '暂时无法查找公开资料。可以加链接或摘录。',
  'no-match': '没有找到吻合的公开资料。可以加链接或摘录。',
  'confirm-match': '找到几个可能的版本。',
  'voice-unavailable': '找到了原型，但没提炼出有辨识度的读法。可以补一段参考再试。',
  'cadence-unavailable': '提炼出了读法，但还没找到有辨识度的说话方式。',
  'draft-incomplete': '试听样例不足。可以先试聊，或重新生成。',
}

export function characterEditor(request, onUse, windowId) {
  const dialog = get('characters')
  const form = get('character-form')
  const list = get('character-list')
  const chooser = get('choose-character')
  const title = get('character-title')
  const nameInput = get('character-name')
  const nameField = get('character-name-field')
  const rename = get('rename-character')
  const fields = get('character-fields')
  const add = get('new-character')
  const save = get('save-character')
  const use = get('use-character')
  const notice = get('character-feedback')
  const exampleList = get('example-list')
  const avatarInput = get('avatar-file')
  const avatarPreview = get('draft-avatar')
  const removeAvatar = get('remove-avatar')
  const design = get('design-section')
  const reference = get('reference')
  const brief = get('design-brief')
  const work = get('work-title')
  const materials = get('design-materials')
  const toggleReferences = get('toggle-references')
  const designSuggestion = get('design-suggestion')
  const previewSection = get('preview-section')
  const previewPassage = get('preview-passage')
  const previewResult = get('preview-result')
  let roster, profile, avatar, creationId, resolvedSource
  let designBasis, previewBasis
  let addedMemory
  let captures = []
  let capturesVersion = 0
  let usedCaptureIds = []
  let baseline = ''
  let session
  let busy = false
  let saving = false
  let renaming = false
  let returnFocus

  function restoreFocus() {
    const target = returnFocus && returnFocus !== document.body && returnFocus.isConnected ? returnFocus : get('companion')
    returnFocus = undefined
    if (target) target.focus()
  }

  function readProfile() {
    return {
      id: profile?.id, revision: profile?.revision, creationId, avatar, name: get('character-name').value.trim(),
      tone: get('tone').value, length: get('length').value, traits: get('traits').value.trim(),
      backstory: get('backstory').value.trim(), memory: get('reading-memory').value.trim(),
      examples: [...exampleList.children].map(row => {
        const [reader, reply] = row.querySelectorAll('textarea')
        return { reader: reader.value.trim(), reply: reply.value.trim() }
      }).filter(example => example.reader || example.reply),
    }
  }

  function dirty() { return profile && JSON.stringify(readProfile()) !== baseline }

  function designInputs() {
    return { name: nameInput.value.trim(), workTitle: work.value.trim(), brief: brief.value.trim(), reference: reference.value.trim(),
      excerpts: captures.map(entry => entry.text) }
  }

  get('design-preview').addEventListener('click', () => {
    previewSection.open = true
    previewPassage.focus()
  })
  get('design-tune').addEventListener('click', () => {
    get('tune-section').open = true
    get('traits').focus()
  })

  function previewInputs() {
    const { avatar, revision, creationId, ...draft } = readProfile()
    return { profile: draft, passage: previewPassage.value.trim() }
  }

  function checkResults() {
    if (designBasis && designBasis !== JSON.stringify(designInputs())) {
      designBasis = resolvedSource = undefined
      designSuggestion.hidden = true
    }
    if (previewBasis && previewBasis !== JSON.stringify(previewInputs())) {
      previewBasis = undefined
      previewResult.textContent = ''
      if (notice.textContent === '试聊完成。') notice.textContent = '设定或选段已更改，可以重新试聊。'
    }
  }

  function updateControls() {
    checkResults()
    fields.hidden = !profile
    fields.disabled = busy || !profile
    fields.setAttribute('aria-busy', String(busy))
    const hasWrittenVoice = Boolean(get('traits').value.trim())
    get('tone').disabled = hasWrittenVoice
    get('tone-hint').hidden = !hasWrittenVoice
    chooser.disabled = add.disabled = busy || !roster
    for (const item of list.children) item.firstElementChild.disabled = busy
    title.textContent = !profile ? '角色设定' : !profile.id ? '新角色' : renaming ? '重命名角色' : profile.name
    nameField.hidden = !profile || Boolean(profile.id && !renaming)
    rename.hidden = !profile?.id || renaming
    save.disabled = busy || !dirty() || !get('character-name').value.trim()
    use.hidden = !profile?.id
    use.disabled = busy || !profile?.id || profile.id === roster?.activeId || dirty()
    use.textContent = profile?.id && profile.id === roster?.activeId ? '共读中' : '切换到此角色'
    get('close-characters').disabled = saving
    const count = exampleList.children.length
    get('example-count').textContent = count ? `${count}/4` : ''
    get('add-example').disabled = count >= 4
  }

  function setAvatar(value = '') {
    avatar = value
    avatarPreview.hidden = removeAvatar.hidden = !value
    if (value) avatarPreview.src = value
    else avatarPreview.removeAttribute('src')
  }

  function addExample(example = {}) {
    const row = document.createElement('div')
    row.className = 'example'
    for (const [name, label, limit] of [['reader', '读者说', 180], ['reply', '搭子回', 240]]) {
      const field = document.createElement('label')
      field.className = 'field'
      const text = document.createElement('textarea')
      text.rows = 2
      text.maxLength = limit
      text.value = example[name] || ''
      field.append(label, text)
      row.append(field)
    }
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'plain'
    remove.textContent = '移除这组'
    remove.addEventListener('click', () => {
      row.remove()
      updateControls()
      get('add-example').focus()
    })
    row.append(remove)
    exampleList.append(row)
    return row
  }

  function setExamples(examples = []) {
    exampleList.replaceChildren()
    for (const example of examples) addExample(example)
  }

  function loadFields(value) {
    profile = value
    renaming = false
    addedMemory = undefined
    showChooser(false)
    creationId = value.id ? undefined : crypto.randomUUID()
    get('character-name').value = value.name || ''
    get('tone').value = value.tone || 'warm'
    get('length').value = value.length || 'short'
    get('traits').value = value.traits || ''
    get('backstory').value = value.backstory || ''
    get('reading-memory').value = value.memory || ''
    setAvatar(value.avatar)
    setExamples(value.examples)
    // Keep the sample passage when switching editor profiles for easy comparison.
    work.value = brief.value = reference.value = previewResult.textContent = ''
    designBasis = previewBasis = resolvedSource = undefined
    usedCaptureIds = []
    get('memory-suggestion').hidden = designSuggestion.hidden = true
    get('generate-character').classList.remove('quiet')
    for (const section of fields.querySelectorAll('details')) section.open = false
    design.classList.toggle('new-design', !value.id)
    design.open = !value.id
    setMaterialsOpen(false)
    baseline = JSON.stringify(readProfile())
    populateList()
  }

  function populateList() {
    list.replaceChildren(...roster.profiles.map(item => {
      const row = document.createElement('li')
      const option = document.createElement('button')
      option.type = 'button'
      option.className = 'plain'
      option.textContent = item.name + (item.id === roster.activeId ? ' · 共读中' : '')
      if (item.id === profile?.id) option.setAttribute('aria-current', 'true')
      option.addEventListener('click', () => selectCharacter(item.id))
      row.append(option)
      return row
    }))
  }

  function showChooser(open) {
    list.hidden = !open
    chooser.setAttribute('aria-expanded', String(open))
  }

  async function run(label, task, failure, write = false) {
    const signal = session.signal
    const current = () => dialog.open && !signal.aborted
    busy = true
    saving = write
    notice.textContent = label
    updateControls()
    try {
      await task(current, signal)
    } catch (error) {
      if (current()) notice.textContent = error.status === 409 ? '这个角色已在另一处修改。请保留草稿中的文字，重新打开后再保存。' : failure
    } finally {
      if (current()) {
        busy = saving = false
        updateControls()
      }
    }
  }

  async function result(job, signal) {
    if (signal.aborted) return
    const { id } = await request('characterJob', { job })
    const deadline = Date.now() + 90_000
    let failures = 0
    while (!signal.aborted && Date.now() < deadline) {
      let reply
      try {
        reply = await request('characterResult', { id })
        failures = 0
      } catch (error) {
        if (signal.aborted) return
        if (++failures >= 3) throw error
        await waitForPoll(signal)
        continue
      }
      if (signal.aborted) return
      if (reply.error) throw new Error('Character request failed')
      if (!reply.pending) return reply
      await waitForPoll(signal)
    }
    if (!signal.aborted) throw new Error('Character request expired')
  }

  function open(memory) {
    if (dialog.open) return
    returnFocus = document.activeElement
    session = new AbortController()
    roster = profile = null
    showChooser(false)
    list.replaceChildren()
    previewPassage.value = ''
    dialog.showModal()
    get('companion').setAttribute('aria-expanded', 'true')
    run('正在读取角色…', async (current, signal) => {
      const saved = await request('characters')
      if (!current()) return
      const selected = await request('character', { id: memory?.characterId || saved.activeId })
      if (!current()) return
      roster = saved
      loadFields(selected)
      updateControls()
      refreshCaptures(current)
      notice.textContent = ''
      if (!memory) return
      get('tune-section').open = get('memory-section').open = true
      get('memory-section').scrollIntoView({ block: 'nearest' })
      notice.textContent = '正在提炼记忆…'
      const reply = await result({ ...memory, kind: 'memory' }, signal)
      if (!current()) return
      notice.textContent = reply.content ? '确认后加入记忆，再点保存。' : '这轮对话没有值得长期保留的记忆。'
      get('memory-draft').value = reply.content.slice(0, 900)
      get('memory-suggestion').hidden = !reply.content
      if (reply.content) get('memory-suggestion').scrollIntoView({ block: 'nearest' })
    }, memory ? '未能提炼记忆。请确认共读助手在线后重试。' : '未能读取角色。请确认共读助手已连接后重试。')
  }

  function discard() { return !dirty() || window.confirm('放弃未保存的角色改动？') }

  function close() {
    if (saving || !discard()) return
    session.abort()
    dialog.close()
  }

  get('companion').addEventListener('click', () => open())
  get('close-characters').addEventListener('click', close)
  dialog.addEventListener('cancel', event => { event.preventDefault(); close() })
  dialog.addEventListener('close', () => {
    if (dialog.open) return
    get('companion').setAttribute('aria-expanded', 'false')
    restoreFocus()
  })
  form.addEventListener('input', updateControls)
  chooser.addEventListener('click', () => showChooser(list.hidden))
  rename.addEventListener('click', () => {
    renaming = true
    updateControls()
    nameInput.focus()
  })
  async function selectCharacter(id) {
    if (busy) return
    if (id === profile?.id) {
      showChooser(false)
      chooser.focus()
      return
    }
    if (!discard()) return
    const currentSession = session
    await run('正在读取角色…', async current => {
      const selected = await request('character', { id })
      if (!current()) return
      loadFields(selected)
      notice.textContent = ''
    }, '未能打开角色，请重试。')
    if (session === currentSession && dialog.open && list.hidden) chooser.focus()
  }
  add.addEventListener('click', () => {
    if (!discard()) return
    loadFields({})
    notice.textContent = ''
    updateControls()
    get('character-name').focus()
  })
  get('add-example').addEventListener('click', () => {
    addExample().querySelector('textarea').focus()
    updateControls()
  })

  function completeExamples(value) {
    if (value.examples.every(example => example.reader && example.reply)) return true
    get('tune-section').open = get('example-section').open = true
    notice.textContent = '每组示例需要读者和搭子各说一句。'
    return false
  }

  form.addEventListener('submit', async event => {
    event.preventDefault()
    if (busy || save.disabled) return
    const value = readProfile()
    if (!value.name) { notice.textContent = '请给角色取个名字。'; return }
    if (!completeExamples(value)) return
    const changedName = !nameField.hidden
    const currentSession = session
    let reviewMemory = false
    await run('正在保存…', async () => {
      let saved
      try { saved = await request('saveCharacter', { profile: value }) }
      catch (error) {
        const previous = JSON.parse(baseline)
        const memoryOnly = JSON.stringify({ ...value, memory: previous.memory }) === baseline
        if (error.status !== 409 || !addedMemory || !memoryOnly || value.memory !== addedMemory.combined) throw error
        const latest = await request('character', { id: value.id }).catch(() => null)
        if (!latest) throw error
        const proposal = addedMemory.suggestion
        loadFields(latest)
        get('tune-section').open = get('memory-section').open = true
        get('memory-draft').value = proposal
        get('memory-suggestion').hidden = false
        reviewMemory = true
        notice.textContent = '已读取最新角色。记忆建议仍在，请核对后重新加入。'
        return
      }
      const summary = { id: saved.id, name: saved.name, revision: saved.revision }
      const index = roster.profiles.findIndex(item => item.id === saved.id)
      if (index === -1) roster.profiles.push(summary)
      else roster.profiles[index] = summary
      profile = saved
      nameInput.value = saved.name
      renaming = false
      addedMemory = undefined
      creationId = undefined
      baseline = JSON.stringify(readProfile())
      populateList()
      design.classList.remove('new-design')
      if (usedCaptureIds.length) {
        const ids = usedCaptureIds
        usedCaptureIds = []
        await request('removeCharacterCaptures', { ids }).catch(() => {})
      }
      if (saved.id === roster.activeId) onUse(saved)
      notice.textContent = '已保存。'
    }, '未能保存，改动仍在这里。请重试。', true)
    if (session !== currentSession || !dialog.open) return
    if (reviewMemory) get('memory-draft').focus()
    else if (changedName && !rename.hidden) rename.focus()
  })
  use.addEventListener('click', () => {
    run('正在切换…', async () => {
      await request('useCharacter', { id: profile.id })
      roster.activeId = profile.id
      onUse(profile)
      session.abort()
      returnFocus = get('companion')
      dialog.close()
    }, '切换失败，请重试。', true)
  })

  avatarInput.addEventListener('change', () => {
    const [file] = avatarInput.files
    avatarInput.value = ''
    if (!file) return
    if (file.size > 10_000_000) { notice.textContent = '请选择 10 MB 以内的图片。'; return }
    run('正在读取头像…', async current => {
      const bitmap = await createImageBitmap(file)
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 96
      const size = Math.min(bitmap.width, bitmap.height)
      canvas.getContext('2d').drawImage(bitmap, (bitmap.width - size) / 2, (bitmap.height - size) / 2, size, size, 0, 0, 96, 96)
      bitmap.close()
      const value = canvas.toDataURL('image/webp', 0.8)
      if (value.length > 28_000) throw new Error('Avatar too large')
      if (current()) { setAvatar(value); notice.textContent = '' }
    }, '无法读取图片，请换一张。')
  })
  removeAvatar.addEventListener('click', () => { setAvatar(); notice.textContent = ''; updateControls() })

  function setMaterialsOpen(open) {
    materials.hidden = !open
    toggleReferences.setAttribute('aria-expanded', String(open))
  }
  toggleReferences.addEventListener('click', () => setMaterialsOpen(materials.hidden))

  function showCaptures(entries) {
    captures = entries
    checkResults()
    toggleReferences.textContent = entries.length ? `参考 · ${entries.length} 段` : '添加参考'
    get('capture-list').replaceChildren(...entries.map(({ id, title, chapter, text }) => {
      const item = document.createElement('li')
      const caption = document.createElement('div')
      const snippet = document.createElement('strong')
      snippet.textContent = text.length > 52 ? `${text.slice(0, 52)}…` : text
      snippet.title = text
      const context = document.createElement('span')
      context.className = 'muted'
      context.textContent = [title, chapter].filter(Boolean).join(' · ')
      caption.append(snippet, context)
      const remove = document.createElement('button')
      remove.className = 'plain'
      remove.type = 'button'
      remove.textContent = '移除'
      remove.setAttribute('aria-label', `移除：${text.slice(0, 20)}`)
      remove.addEventListener('click', async () => {
        if (!dialog.open) return
        const signal = session.signal
        const version = ++capturesVersion
        try {
          const { entries } = await request('removeCharacterCaptures', { ids: [id] })
          if (!dialog.open || signal.aborted) return
          if (version === capturesVersion) showCaptures(entries)
          if ([remove, document.body].includes(document.activeElement)) toggleReferences.focus()
          if (usedCaptureIds.includes(id)) notice.textContent = '已移除。重新生成可更新草稿。'
        } catch {
          if (dialog.open && !signal.aborted) notice.textContent = '未能移除选段。请重试。'
        }
      })
      item.append(caption, remove)
      return item
    }))
  }

  async function refreshCaptures(current) {
    const version = ++capturesVersion
    const { entries } = await request('characterCaptures').catch(() => ({}))
    if (entries && current() && version === capturesVersion) showCaptures(entries)
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    const change = changes[`characterReferences:${windowId()}`]
    if (area === 'session' && change) {
      capturesVersion++
      showCaptures(change.newValue || [])
    }
  })

  function showReferences(draft, { sources = [], choices = [], hasExcerpt, selectedCount = 0, notices = [], voiceFound, subjectKind } = {}) {
    const entries = sources.map(source => {
      const item = document.createElement('li')
      const link = document.createElement('a')
      link.href = source.url
      link.textContent = source.title
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      item.append(link)
      return item
    })
    const options = choices.filter(choice => !sources.some(source => source.url === choice.url)).map(choice => {
      const item = document.createElement('li')
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'plain'
      button.textContent = choice.title
      const basis = designBasis
      button.addEventListener('click', () => {
        if (basis === JSON.stringify(designInputs())) generate(choice.url)
      })
      item.append(button)
      return item
    })
    get('reference-sources').replaceChildren(...entries)
    get('reference-sources').hidden = !entries.length
    get('reference-options').replaceChildren(...options)
    get('reference-choice-hint').hidden = !options.length
    get('inspiration-draft').hidden = !options.length && !notices.includes('voice-unavailable')
    get('reference-excerpt').textContent = [selectedCount ? `微信读书选段 · ${selectedCount} 段` : '', hasExcerpt ? '你粘贴的内容' : ''].filter(Boolean).join('、')
    get('reference-excerpt').hidden = !hasExcerpt && !selectedCount
    get('design-references').hidden = !entries.length && !hasExcerpt && !selectedCount
    get('design-references').open = false
    const basis = draft ? (voiceFound ? '参考草稿' : '灵感草稿') : ''
    const prototype = subjectKind === 'person' ? '真人启发' : ''
    get('design-basis').textContent = [basis, prototype, ...notices.map(warning => referenceNotices[warning])].filter(Boolean).join(' · ')
  }

  async function generate(sourceUrl = '', inspirationOnly = false) {
    if (busy) return
    checkResults()
    const inputs = designInputs()
    const basis = JSON.stringify(inputs)
    const { name } = inputs
    const selected = captures.slice()
    if (!name && !inputs.workTitle && !inputs.brief && !inputs.reference && !inputs.excerpts.length) {
      nameInput.focus()
      notice.textContent = '输入名字，或加一点灵感。'
      return
    }
    const currentSession = session
    let generated = false
    await run('正在写草稿、试听口吻…', async (current, signal) => {
      const reply = await result({ kind: 'design', ...inputs, sourceUrl: inspirationOnly ? '' : sourceUrl || resolvedSource || '', inspirationOnly }, signal)
      if (!current()) return
      if (basis !== JSON.stringify(designInputs())) {
        notice.textContent = '参考已更改，请重新生成。'
        return
      }
      const { draft } = reply
      generated = Boolean(draft)
      get('design-next').hidden = !draft
      get('design-draft').hidden = !draft?.examples.length
      get('design-draft').textContent = draft?.examples.map(example => `读者：${example.reader}\n搭子：${example.reply}`).join('\n\n') || ''
      if (draft) {
        get('generate-character').classList.add('quiet')
        if (sourceUrl) resolvedSource = sourceUrl
        if (inspirationOnly) resolvedSource = ''
        if (!name && draft.name) nameInput.value = draft.name
        if (draft.tone) get('tone').value = draft.tone
        get('traits').value = draft.traits
        if (reply.references?.subjectKind === 'person') get('backstory').value = ''
        else if (draft.backstory) get('backstory').value = draft.backstory
        setExamples(draft.examples)
        usedCaptureIds = selected.map(entry => entry.id)
      }
      designBasis = JSON.stringify(designInputs())
      showReferences(draft, reply.references)
      designSuggestion.hidden = false
      designSuggestion.scrollIntoView({ block: 'start' })
      notice.textContent = draft ? (draft.examples.length ? '草稿已生成。可试聊、微调或保存。' : '口吻草稿已生成。先用一段文字试聊。')
        : reply.references?.choices?.length ? '请选择来源，或直接写灵感草稿。'
          : reply.references?.notices?.includes('voice-unavailable') ? referenceNotices['voice-unavailable'] : '没写出可用的试听样例。可以重新生成或补一段参考。'
    }, '未能生成设定。请确认共读助手在线后重试。')
    if (generated && session === currentSession && dialog.open && !designSuggestion.hidden) get('design-preview').focus({ preventScroll: true })
  }
  get('generate-character').addEventListener('click', () => generate())
  get('inspiration-draft').addEventListener('click', () => {
    if (designBasis === JSON.stringify(designInputs())) generate('', true)
  })
  for (const field of [work, get('character-name')]) field.addEventListener('keydown', event => {
    if (field === nameInput && renaming) return
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || !design.open) return
    event.preventDefault()
    generate()
  })

  get('preview-character').addEventListener('click', () => {
    if (busy) return
    const inputs = previewInputs()
    if (!inputs.profile.name) { nameInput.focus(); notice.textContent = '试聊前请给角色取个名字。'; return }
    if (!inputs.passage) { previewPassage.focus(); return }
    if (!completeExamples(inputs.profile)) return
    previewResult.textContent = ''
    const basis = JSON.stringify(inputs)
    run('正在试聊…', async (current, signal) => {
      const reply = await result({ kind: 'preview', ...inputs }, signal)
      if (!current()) return
      if (basis !== JSON.stringify(previewInputs())) {
        notice.textContent = '设定或选段已更改，可以重新试聊。'
        return
      }
      previewBasis = basis
      previewResult.textContent = reply.content
      previewResult.scrollIntoView({ block: 'nearest' })
      notice.textContent = '试聊完成。'
    }, '试聊失败。请确认共读助手在线后重试。')
  })

  get('add-memory').addEventListener('click', () => {
    const field = get('reading-memory')
    const suggestion = get('memory-draft').value.trim()
    if (!suggestion) { get('memory-draft').focus(); return }
    const combined = [field.value.trim(), suggestion].filter(Boolean).join('\n')
    if (combined.length > field.maxLength) { notice.textContent = '共读记忆最多 900 字，请先精简。'; return }
    field.value = combined
    addedMemory = { suggestion, combined }
    field.focus()
    get('memory-suggestion').hidden = true
    notice.textContent = '已加入，保存后生效。'
    updateControls()
  })

  return open
}
