import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

export function required(key) {
  const value = process.env[key]?.trim()
  if (!value) throw new Error('Missing ' + key + '.')
  return value
}

const snowflake = /^[1-9]\d{16,19}$/
const validLabel = /^[^\p{Cc}\u2028\u2029]+$/u
export const MAX_SPEAKERS = 12
export function sessionTitle(value) {
  const title = value?.trim()
  return title && title.length <= 140 && validLabel.test(title) ? title : 'Studio session'
}

export function discordId(key, value = required(key)) {
  const id = value.trim()
  if (!snowflake.test(id)) throw new Error('Invalid ' + key + '.')
  return id
}

export function roster(value) {
  let ids
  try {
    ids = Object.entries(JSON.parse(value))
  } catch {
    /* validate below */
  }
  try {
    return validateSpeakers(ids?.map(([discordId, name]) => ({ discordId, name })))
  } catch {
    throw new Error('Set RECORDER_SPEAKERS to a JSON object mapping 1–12 Discord IDs to distinct handles.')
  }
}

// A recording journal can include guests or just the person who started it.
export function validateSpeakers(entries) {
  if (
    !Array.isArray(entries) ||
    entries.length < 1 ||
    entries.length > MAX_SPEAKERS ||
    entries.some(
      (s) =>
        typeof s?.discordId !== 'string' ||
        !snowflake.test(s.discordId) ||
        typeof s.name !== 'string' ||
        !s.name.trim() ||
        s.name.length > 64 ||
        !validLabel.test(s.name),
    ) ||
    new Set(entries.map((s) => s.discordId)).size !== entries.length ||
    new Set(entries.map((s) => s.name.trim().toLowerCase())).size !== entries.length
  ) {
    throw new Error('Invalid recording speaker list.')
  }
  return entries.map(({ discordId, name }) => ({ discordId, name: name.trim() }))
}

export const root = process.env.RECORDER_DIR
  ? resolve(process.env.RECORDER_DIR)
  : fileURLToPath(new URL('../.local/design-sessions/prepared/', import.meta.url))

// Reserve every configured name, even when its owner hasn't joined yet.
// A Discord username is a display label only. Identity always follows the ID.
function guestName(state, used) {
  const username = state.member?.user?.username?.trim()
  const base = username && username.length <= 48 && validLabel.test(username) ? username : undefined
  if (base && !used.has(base.toLowerCase())) return base
  for (let n = 1; ; n++) {
    const name = base ? base + ' (guest ' + n + ')' : 'Guest ' + n
    if (!used.has(name.toLowerCase())) return name
  }
}

export function controls(guildId, channelId, speakers) {
  const authorized = (id) => speakers.some((s) => s.discordId === id)
  const inChannel = (event) => event.guildId === guildId && event.channelId === channelId
  return {
    authorized,
    inChannel,
    allowed(event) {
      return inChannel(event) && authorized(event.user.id)
    },
    // Reuse the original track label on rejoin, including after a rename.
    attendance(states, botId, recorded = []) {
      const known = new Map([...speakers, ...recorded].map((s) => [s.discordId, s]))
      const used = new Set([...known.values()].map((s) => s.name.toLowerCase()))
      const distinct = new Set(recorded.map((s) => s.discordId))
      const present = new Map()
      for (const state of states) {
        if (state.channelId !== channelId || state.id === botId || state.member?.user?.bot) continue
        const discordId = state.id
        if (present.has(discordId)) continue
        if (!snowflake.test(discordId) || distinct.add(discordId).size > MAX_SPEAKERS) return null
        const speaker = known.get(discordId) ?? { discordId, name: guestName(state, used) }
        present.set(discordId, speaker)
        used.add(speaker.name.toLowerCase())
      }
      return [...present.values()]
    },
  }
}

// Discord's voice cache may enumerate the same participants in a different order.
export function sameParticipants(present, expectedIds) {
  if (!present || !expectedIds || present.length !== expectedIds.length) return false
  const ids = new Set(expectedIds)
  return ids.size === present.length && present.every((s) => ids.has(s.discordId))
}

export function recorderSettings() {
  const applicationId = discordId('DISCORD_APPLICATION_ID')
  const guildId = discordId('DISCORD_GUILD_ID')
  const channelId = discordId('DISCORD_VOICE_CHANNEL_ID')
  const token = required('DISCORD_BOT_TOKEN')
  if (/^Bot\s|\s/.test(token)) throw Error('Supply DISCORD_BOT_TOKEN without spaces or a Bot prefix.')
  const speakers = roster(required('RECORDER_SPEAKERS'))
  const cloudId = process.env.RECORDER_CLOUD_ID
  const uploadMode = process.env.RECORDER_UPLOAD ?? '0'
  if (!['0', '1'].includes(uploadMode)) throw Error('Set RECORDER_UPLOAD to 0 or 1.')
  const upload = uploadMode === '1'
  if (cloudId && (!upload || !/^discord-[0-9a-f-]{36}$/.test(cloudId)))
    throw Error('Invalid hosted recorder settings.')
  let origin
  if (upload) {
    origin = required('STUDIO_ORIGIN')
    if (!origin.startsWith('https://') || !URL.canParse(origin) || new URL(origin).origin !== origin)
      throw Error('Set STUDIO_ORIGIN to the HTTPS workspace origin, without a trailing slash.')
    if (!cloudId) {
      if (
        !/^https:\/\/[a-f0-9]{32}(\.(eu|fedramp))?\.r2\.cloudflarestorage\.com\/?$/.test(required('R2_ENDPOINT'))
      )
        throw Error('Set R2_ENDPOINT to your R2 S3 API endpoint.')
      if (!/^[a-z0-9-]{3,63}$/.test(required('R2_BUCKET'))) throw Error('Invalid R2_BUCKET.')
      required('R2_ACCESS_KEY_ID')
      required('R2_SECRET_ACCESS_KEY')
    }
  }
  return { applicationId, token, guildId, channelId, speakers, origin, upload, cloudId }
}

export function checkFFmpeg() {
  try {
    execFileSync(process.env.FFMPEG || 'ffmpeg', ['-version'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 10000,
    })
  } catch {
    throw Error('Install FFmpeg on PATH or set FFMPEG to its full executable path.')
  }
}
