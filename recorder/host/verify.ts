import { z } from 'zod'
import type { Settings } from './control.ts'

type VerificationSettings = Pick<
  Settings,
  | 'DISCORD_PUBLIC_KEY'
  | 'DISCORD_APPLICATION_ID'
  | 'DISCORD_GUILD_ID'
  | 'DISCORD_VOICE_CHANNEL_ID'
  | 'RECORDER_SPEAKERS'
>

export type VerifiedInteraction = {
  kind: 'start' | 'stop' | 'guestStop' | 'button' | 'confirm' | 'cancel'
  id: string
  applicationId: string
  token: string
  userId: string
  channelId: string
  guildId: string
  title?: string
  messageId?: string
  customId?: string
  createdTimestamp: number
}

const maxBody = 64 * 1024
const headers = { 'cache-control': 'no-store' }
const reject = (status: number) => new Response(null, { status, headers })
const deny = () =>
  Response.json(
    {
      type: 4,
      data: {
        flags: 64,
        content: 'Use the configured voice chat. Only enrolled members can start recordings.',
      },
    },
    { headers },
  )

const snowflake = z
  .string()
  .regex(/^[1-9]\d{16,19}$/)
  .refine((id) => id.length < 20 || id <= '18446744073709551615')
const user = z.object({ id: snowflake, bot: z.literal(false).optional() })
const speakers = z.record(snowflake, z.string().trim().min(1).max(64))
const base = z.object({
  id: snowflake,
  application_id: snowflake,
  token: z.string().min(1).max(1024),
  channel_id: snowflake,
  channel: z.object({ id: snowflake, type: z.number() }).optional(),
  context: z.number().optional(),
  guild_id: snowflake,
  member: z.object({ user }),
  user: user.optional(),
})
const title = z.object({ name: z.literal('title'), type: z.literal(3), value: z.string().min(1).max(140) })
const interaction = z.discriminatedUnion('type', [
  base.extend({
    type: z.literal(2),
    data: z.object({
      type: z.literal(1),
      name: z.enum(['start', 'stop']),
      guild_id: snowflake.optional(),
      options: z.array(title).max(1).optional(),
    }),
  }),
  base.extend({
    type: z.literal(3),
    message: z.object({ id: snowflake }),
    data: z.object({
      component_type: z.literal(2),
      custom_id: z
        .string()
        .regex(
          /^studio:(?:stop:discord-|confirm:|cancel:|agree:|decline:)[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ),
    }),
  }),
])

// Discord signs the timestamp immediately followed by the exact bytes it sent.
// Keep this bound even if the upstream service omits or misstates Content-Length.
async function signedBytes(req: Request, timestamp: string) {
  const reader = req.body?.getReader()
  if (!reader) throw Error()
  const bytes = new Uint8Array(timestamp.length + maxBody)
  bytes.set(new TextEncoder().encode(timestamp))
  let size = timestamp.length
  while (true) {
    const chunk = await reader.read()
    if (chunk.done) return bytes.subarray(0, size)
    if (size + chunk.value.length > bytes.length) {
      await reader.cancel()
      return
    }
    bytes.set(chunk.value, size)
    size += chunk.value.length
  }
}

function hex(value: string) {
  return Uint8Array.from(value.match(/../g)!, (pair) => Number.parseInt(pair, 16))
}

export async function verifyInteraction(
  req: Request,
  env: VerificationSettings,
  now = Date.now(),
): Promise<Response | VerifiedInteraction> {
  if (req.method !== 'POST' || req.url !== 'https://recorder/interactions') return reject(404)
  const timestamp = req.headers.get('x-signature-timestamp') ?? ''
  const signature = req.headers.get('x-signature-ed25519') ?? ''
  const createdTimestamp = Number(timestamp) * 1000
  if (
    !/^\d{10}$/.test(timestamp) ||
    Math.abs(now - createdTimestamp) > 60_000 ||
    !/^[a-f0-9]{128}$/i.test(signature) ||
    !/^[a-f0-9]{64}$/i.test(env.DISCORD_PUBLIC_KEY)
  )
    return reject(401)
  if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
    return reject(400)
  if (Number(req.headers.get('content-length')) > maxBody) return reject(413)
  let bytes
  try {
    bytes = await signedBytes(req, timestamp)
    if (!bytes) return reject(413)
    const key = await crypto.subtle.importKey('raw', hex(env.DISCORD_PUBLIC_KEY), 'Ed25519', false, ['verify'])
    if (!(await crypto.subtle.verify('Ed25519', key, hex(signature), bytes))) return reject(401)
  } catch {
    return reject(401)
  }

  let payload
  try {
    payload = JSON.parse(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes.subarray(timestamp.length)),
    )
  } catch {
    return reject(400)
  }
  if (payload?.application_id !== undefined && payload.application_id !== env.DISCORD_APPLICATION_ID)
    return reject(401)
  if (payload?.type === 1) return Response.json({ type: 1 }, { headers })
  const parsed = interaction.safeParse(payload)
  if (!parsed.success) return deny()
  const event = parsed.data
  const guildId = event.guild_id
  const channelId = event.channel_id
  const userId = event.member.user.id
  if (
    guildId !== env.DISCORD_GUILD_ID ||
    channelId !== env.DISCORD_VOICE_CHANNEL_ID ||
    (event.channel && event.channel.id !== channelId) ||
    (event.context ?? 0) !== 0 ||
    (event.channel?.type ?? 2) !== 2 ||
    event.user
  )
    return deny()
  let enrolled: boolean
  try {
    const roster = speakers.parse(JSON.parse(env.RECORDER_SPEAKERS))
    enrolled = Object.hasOwn(roster, userId)
  } catch {
    return deny()
  }
  const result = {
    id: event.id,
    applicationId: event.application_id,
    token: event.token,
    userId,
    channelId,
    guildId,
    createdTimestamp,
  }
  if (event.type === 3) {
    const customId = event.data.custom_id
    const kind = customId.startsWith('studio:confirm:')
      ? 'confirm'
      : customId.startsWith('studio:cancel:')
        ? 'cancel'
        : 'button'
    if (kind !== 'button' && !enrolled) return deny()
    return { ...result, kind, customId, messageId: event.message.id }
  }
  const { name, options, guild_id } = event.data
  if ((guild_id && guild_id !== guildId) || (name === 'stop' && options?.length)) return deny()
  // Guests can stop a live session they participated in. Only enrolled
  // members can start a session or cancel a pending confirmation.
  if (!enrolled) return name === 'stop' ? { ...result, kind: 'guestStop' } : deny()
  return { ...result, kind: name, ...(options?.length && { title: options[0].value }) }
}
