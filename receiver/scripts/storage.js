#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { dataDir, loadSqliteStore } from '../../shared/data.js'

const logNames = { annotation: 'annotations.jsonl', chat: 'chat_input.jsonl', reply: 'chat_output.jsonl' }
const cursorNames = { annotation: '.agent_cursor', chat: '.chat_input_cursor' }
const configNames = ['.auth-token', 'characters.json', 'settings.json', 'last-note-attempt.json', 'model-settings.json', 'model-route.json']
const jobName = /^[a-f\d-]{36}\.json$/

function stat(file) {
  try { return fs.lstatSync(file) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

function readOptional(file) {
  const info = stat(file)
  if (!info) return
  if (!info.isFile()) throw new Error('Expected a regular data file')
  return fs.readFileSync(file)
}

function names(directory) {
  const info = stat(directory)
  if (!info) return []
  if (!info.isDirectory()) throw new Error('Expected a regular data directory')
  return fs.readdirSync(directory, { withFileTypes: true })
}

// Match Buffer's legacy UTF-8 decoding, including replacement for malformed
// bytes. Keep complete JSON values at EOF and skip non-JSON lines as before.
function* jsonLines(file, onSkipped) {
  const info = stat(file)
  if (!info) return
  if (!info.isFile()) throw new Error('Expected a regular JSONL file')
  const fd = fs.openSync(file, 'r')
  const buffer = Buffer.alloc(64 * 1024)
  const tail = []
  let lineNumber = 0
  function parse(bytes) {
    const line = bytes.toString('utf8')
    lineNumber++
    if (!line) return
    try { JSON.parse(line) } catch { onSkipped(lineNumber); return }
    return line
  }
  try {
    for (;;) {
      const size = fs.readSync(fd, buffer, 0, buffer.length, null)
      if (!size) break
      const chunk = buffer.subarray(0, size)
      let start = 0
      for (let newline = chunk.indexOf(0x0a); newline >= 0; newline = chunk.indexOf(0x0a, start)) {
        const prefix = chunk.subarray(start, newline)
        const row = parse(tail.length ? Buffer.concat([...tail, prefix]) : prefix)
        if (row !== undefined) yield row
        tail.length = 0
        start = newline + 1
      }
      // Save the unread suffix before the buffer is overwritten by the next read.
      if (start < size) tail.push(Buffer.from(chunk.subarray(start)))
    }
    if (tail.length) {
      const row = parse(Buffer.concat(tail))
      if (row !== undefined) yield row
    }
  } finally { fs.closeSync(fd) }
}

function importLegacy(root, { importConversationStore }) {
  if (!fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('Storage import requires an existing data directory; check COREAD_DATA_DIR')
  }
  const inbox = path.join(root, 'inbox')
  const books = path.join(root, 'books')
  if (!fs.statSync(inbox, { throwIfNoEntry: false })?.isDirectory() &&
      !stat(books)?.isDirectory() &&
      fs.readdirSync(root).length) {
    throw new Error('Storage import requires an empty directory or a legacy root with inbox or books; check COREAD_DATA_DIR')
  }
  const report = { rows: { annotation: 0, chat: 0, reply: 0 }, takeaways: 0, skipped: { annotation: 0, chat: 0, reply: 0, takeaways: 0 } }
  const firstSkipped = []
  function skipped(kind, line) {
    report.skipped[kind]++
    if (firstSkipped.length < 20) firstSkipped.push({ kind, line })
  }
  importConversationStore(root, {
    *rows(kind) {
      for (const row of jsonLines(path.join(inbox, logNames[kind]), line => skipped(kind, line))) {
        report.rows[kind]++
        yield row
      }
    },
    cursor(kind, count) {
      const value = readOptional(path.join(inbox, cursorNames[kind]))?.toString('utf8')
      if (value === undefined) return 0
      if (!/^\s*\d+\s*$/.test(value)) throw new Error(`Legacy ${kind} cursor is malformed`)
      const position = Number(value)
      if (!Number.isSafeInteger(position) || position > count) throw new Error(`Legacy ${kind} cursor is past the end of the log`)
      return position
    },
    *books() {
      for (const entry of names(books)) {
        if (entry.isDirectory() && stat(path.join(books, entry.name, 'discussions.jsonl'))) yield entry.name
      }
    },
    *takeaways(book) {
      for (const row of jsonLines(path.join(books, book, 'discussions.jsonl'), line => skipped('takeaways', line))) {
        report.takeaways++
        yield row
      }
    },
  })
  return { ...report, firstSkipped }
}

function writeFile(file, data) {
  fs.writeFileSync(file, data, { mode: 0o600, flag: 'wx', flush: true })
}

function writeLines(file, rows) {
  const fd = fs.openSync(file, 'wx', 0o600)
  try {
    let batch = ''
    function flush() {
      const data = Buffer.from(batch, 'utf8')
      let offset = 0
      while (offset < data.length) {
        const written = fs.writeSync(fd, data, offset, data.length - offset)
        if (!written) throw new Error('Could not write export data')
        offset += written
      }
      batch = ''
    }
    for (const row of rows) {
      batch += row + '\n'
      if (batch.length >= 64 * 1024) flush()
    }
    flush()
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
}

function copyOptional(source, destination) {
  const value = readOptional(source)
  if (value !== undefined) writeFile(destination, value)
}

function exportLegacy(root, destination, { openConversationStore, syncDirectory }, forOldAssistant) {
  if (stat(destination)) throw new Error('Export destination must not exist')
  const parent = path.dirname(destination)
  const staging = fs.mkdtempSync(path.join(parent, '.coread-legacy-'))
  const sourceInbox = path.join(root, 'inbox')
  const inbox = path.join(staging, 'inbox')
  const books = path.join(staging, 'books')
  try {
    for (const dir of [inbox, books]) fs.mkdirSync(dir, { mode: 0o700 })
    // Read committed WAL frames without checkpointing the source on close.
    const store = openConversationStore(root, { readOnly: true })
    try {
      if (forOldAssistant && store.next()) throw new Error('Resolve the pending queue with the current assistant before exporting for CoRead 0.6.1')
      store.exportLegacy({
        rows: (kind, rows) => writeLines(path.join(inbox, logNames[kind]), rows),
        cursor: (kind, position) => writeFile(path.join(inbox, cursorNames[kind]), String(position)),
        takeaways(book, rows) {
          if (!book || book === '.' || book === '..' || /[\0/\\]/.test(book)) throw new Error('Invalid legacy book directory name')
          const directory = path.join(books, book)
          fs.mkdirSync(directory, { mode: 0o700 })
          writeLines(path.join(directory, 'discussions.jsonl'), rows)
          syncDirectory(directory)
        },
      })
    } finally { store.close() }
    for (const name of configNames) copyOptional(path.join(sourceInbox, name), path.join(inbox, name))
    const jobs = path.join(inbox, 'character-jobs')
    fs.mkdirSync(jobs, { mode: 0o700 })
    if (!forOldAssistant) {
      const sourceJobs = path.join(sourceInbox, 'character-jobs')
      for (const entry of names(sourceJobs)) {
        if (entry.isFile() && jobName.test(entry.name)) copyOptional(path.join(sourceJobs, entry.name), path.join(jobs, entry.name))
      }
    }
    // A previously active page or heartbeat must not survive downgrade.
    writeFile(path.join(inbox, 'reading.json'), '{"active":false}')
    for (const dir of [jobs, books, inbox, staging]) syncDirectory(dir)
    if (stat(destination)) throw new Error('Export destination must not exist')
    fs.renameSync(staging, destination)
    syncDirectory(parent)
  } finally { fs.rmSync(staging, { recursive: true, force: true }) }
}

process.umask(0o077)
const [command, destination, ...extra] = process.argv.slice(2)
try {
  if (command === 'import' && destination === undefined) console.log(JSON.stringify(importLegacy(dataDir, await loadSqliteStore())))
  else if (command === 'export-legacy' && destination && (!extra.length || extra.length === 1 && extra[0] === '--for-0.6.1')) {
    exportLegacy(dataDir, path.resolve(destination), await loadSqliteStore(), extra.length === 1)
    console.log(JSON.stringify({ exported: true }))
  } else throw new Error('Usage: node receiver/scripts/storage.js import | export-legacy <new-root> [--for-0.6.1] (stop receiver and agent first)')
} catch (error) {
  // System exceptions include private paths. Operation errors use fixed text.
  console.error(error.code ? `Storage operation failed (${error.code})` : error.message)
  process.exitCode = 1
}
