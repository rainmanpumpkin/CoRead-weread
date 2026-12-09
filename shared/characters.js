import path from 'node:path'
import { inbox, readJson } from './data.js'

export const DEFAULT_CHARACTER = { id: 'default', name: '共读搭子', tone: 'warm', length: 'short', avatar: '', revision: 0 }
export const CHARACTERS_FILE = inbox('characters.json')
export const CHARACTER_JOBS = inbox('character-jobs')
export const CHARACTER_JOB_TIMEOUT_MS = 85_000
export const characterJobFile = id => path.join(CHARACTER_JOBS, `${id}.json`)
export const characterId = row => row?.characterId || DEFAULT_CHARACTER.id

export function characters() {
  return readJson(CHARACTERS_FILE) || { activeId: DEFAULT_CHARACTER.id, switchedAt: 0, profiles: [] }
}

export function findCharacter(id, roster) {
  return roster.profiles.find(profile => profile.id === id) || (id === DEFAULT_CHARACTER.id ? DEFAULT_CHARACTER : undefined)
}

export function activeCharacter(roster) {
  return findCharacter(roster.activeId, roster) || DEFAULT_CHARACTER
}

export function text(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : ''
}

export function definition(value) {
  return {
    traits: text(value?.traits, 900),
    backstory: text(value?.backstory, 900),
    examples: (Array.isArray(value?.examples) ? value.examples : []).slice(0, 4).map(example => ({
      reader: text(example?.reader, 180), reply: text(example?.reply, 240),
    })).filter(example => example.reader && example.reply),
  }
}

export function characterFields(value) {
  const avatar = text(value?.avatar, 28_001)
  return {
    name: text(value?.name, 32),
    tone: ['warm', 'direct', 'close', 'custom'].includes(value?.tone) ? value.tone : 'warm',
    length: value?.length === 'roomy' ? 'roomy' : 'short',
    ...definition(value),
    memory: text(value?.memory, 900),
    avatar: avatar.length <= 28_000 && /^data:image\/(webp|png|jpeg);base64,[\w+/]+={0,2}$/.test(avatar) ? avatar : '',
  }
}

export function characterSummary(profile) {
  const { id, name, revision } = profile
  return { id, name, revision }
}
