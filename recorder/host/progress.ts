import { z } from 'zod'
import type { Settings } from './control.ts'

const progressEvent = z.strictObject({
  id: z.string().regex(/^discord-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/),
  phase: z.enum([
    'processing',
    'transcribed',
    'ready',
    'failed',
    'summary_failed',
    'no_speech',
    'transcript_only',
  ]),
})
const metadataLimit = 1024
const snowflake = z
  .string()
  .regex(/^[1-9]\d{16,19}$/)
  .refine((id) => id.length < 20 || id <= '18446744073709551615')
const notification = z.strictObject({ userId: snowflake, channelId: snowflake, messageId: snowflake })
const speakers = z.record(snowflake, z.string().trim().min(1).max(64))
const directMessage = z.object({
  id: snowflake,
  type: z.literal(1),
  guild_id: z.never().optional(),
  recipients: z.tuple([z.object({ id: snowflake })]),
})
const cards = {
  processing: { title: 'Processing in Studiowick', color: 0xe7a34b },
  transcribed: { title: 'Preparing summary · Transcript available', color: 0xe7a34b },
  ready: { title: 'Session ready in Studiowick', color: 0x3eb489 },
  failed: { title: 'Session processing failed', color: 0xd84949 },
  summary_failed: { title: 'Summary failed · Transcript available', color: 0xd84949 },
  no_speech: { title: 'No speech detected · Audio available', color: 0x95a5a6 },
  transcript_only: { title: 'Transcription complete · Summaries off', color: 0x95a5a6 },
}
const empty = (status = 204) => new Response(null, { status, headers: { 'cache-control': 'no-store' } })

// The service call need not carry Content-Length. Limit bytes actually received.
async function smallJson(input: Request | Response, limit = metadataLimit) {
  const reader = input.body?.getReader()
  if (!reader) throw Error()
  const bytes = new Uint8Array(limit)
  let size = 0
  while (true) {
    const chunk = await reader.read()
    if (chunk.done) break
    if (size + chunk.value.length > limit) {
      await reader.cancel()
      throw Error()
    }
    bytes.set(chunk.value, size)
    size += chunk.value.length
  }
  const raw = bytes.subarray(0, size)
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(raw))
  return { raw, value }
}

export async function notificationUpload(req: Request, size: number) {
  if (size > metadataLimit) return
  const data = await smallJson(req).catch(() => null)
  if (data && data.raw.length === size && notification.safeParse(data.value).success) return data.raw
}

// The queue calls this over the private service binding. No bot startup, new
// messages, channel selection or arbitrary text is available to the caller.
export async function progress(req: Request, env: Settings, send = fetch) {
  if (req.method !== 'POST' || req.url !== 'https://recorder/progress') return empty(404)
  if (req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return empty(400)
  const input = await smallJson(req).catch(() => null)
  const event = progressEvent.safeParse(input?.value)
  if (!event.success) return empty(400)
  const { id, phase } = event.data
  if (!env.SESSION_BUCKET || !env.DISCORD_BOT_TOKEN || !env.RECORDER_SPEAKERS) return empty()

  try {
    const file = await env.SESSION_BUCKET.get('design-sessions/' + id + '/notification.json')
    if (!file) return empty()
    if (file.size > metadataLimit) {
      await file.body.cancel()
      return empty()
    }
    const target = notification.safeParse(await file.json().catch(() => null))
    const roster = speakers.safeParse(JSON.parse(env.RECORDER_SPEAKERS))
    if (!target.success || !roster.success || !Object.hasOwn(roster.data, target.data.userId)) return empty()
    const { channelId, userId, messageId } = target.data
    const url = 'https://discord.com/api/v10/channels/' + channelId
    const headers = {
      authorization: 'Bot ' + env.DISCORD_BOT_TOKEN,
      'user-agent': 'DiscordBot (https://github.com/zenion/studiowick, 1.0)',
    }
    const check = await send(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(3000) })
    if (!check.ok) {
      await check.body?.cancel()
      return empty(502)
    }
    const dm = directMessage.safeParse((await smallJson(check, 64 * 1024)).value)
    if (!dm.success || dm.data.id !== channelId || dm.data.recipients[0].id !== userId) return empty()

    // Preserve the title and duration. Replace a stale Stop button if the
    // recorder's final edit failed before it handed off to the queue.
    const link = env.STUDIO_ORIGIN + '/#/sessions/' + id
    const edit = await send(url + '/messages/' + messageId, {
      method: 'PATCH',
      headers: { ...headers, 'content-type': 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(3000),
      body: JSON.stringify({
        embeds: [{ ...cards[phase], url: link }],
        components: [{ type: 1, components: [{ type: 2, style: 5, label: 'Open in Studiowick', url: link }] }],
        allowed_mentions: { parse: [] },
      }),
    })
    await edit.body?.cancel()
    return empty(edit.ok ? 204 : 502)
  } catch {
    // Network errors and Discord response bodies can include private DM data.
    return empty(502)
  }
}
