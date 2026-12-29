import type { VerifiedInteraction } from './verify.ts'

// The Durable Object retains only short-lived replay IDs in SQLite. A restart
// invalidates outstanding buttons rather than resuming capture from storage.
export function claim(sql: SqlStorage, id: string, now: number) {
  sql.exec('CREATE TABLE IF NOT EXISTS interactions (id TEXT PRIMARY KEY, seen INTEGER NOT NULL)')
  sql.exec('DELETE FROM interactions WHERE seen < ?', now - 300_000)
  // A primary-key index may count as an additional write in Workers SQLite.
  return sql.exec('INSERT OR IGNORE INTO interactions VALUES (?, ?) RETURNING id', id, now).toArray().length === 1
}

type Card = ReturnType<typeof card>
type Pending = {
  event: VerifiedInteraction
  nonce: string
  abort: AbortController
  cold: boolean
  ready?: { ids: string[]; messageId: string; until: number }
}

function card(content: string, nonce?: string, startLabel?: string) {
  const buttons = []
  if (nonce) {
    if (startLabel) buttons.push({ type: 2, style: 3, label: startLabel, custom_id: 'studio:confirm:' + nonce })
    buttons.push({ type: 2, style: 2, label: 'Cancel', custom_id: 'studio:cancel:' + nonce })
  }
  return {
    content,
    allowed_mentions: { parse: [] },
    components: buttons.length ? [{ type: 1, components: buttons }] : [],
  }
}

function respond(content: string, nonce?: string) {
  return { type: 4, data: { ...card(content, nonce), flags: 64 } }
}

// Keep interaction tokens in memory. No redirects or logging of webhook URLs.
export async function edit(event: VerifiedInteraction, data: Card, send = fetch): Promise<string | undefined> {
  const followUp = event.kind === 'button'
  const url = 'https://discord.com/api/v10/webhooks/' + event.applicationId + '/' + encodeURIComponent(event.token)
  try {
    const result = await send(url + (followUp ? '' : '/messages/@original'), {
      method: followUp ? 'POST' : 'PATCH',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'DiscordBot (https://github.com/zenion/studiowick, 1.0)',
      },
      body: JSON.stringify(followUp ? { ...data, flags: 64 } : data),
      signal: AbortSignal.timeout(4000),
    })
    if (result.ok) {
      const message = await result.json<{ id?: string }>()
      if (typeof message.id === 'string' && /^\d{17,20}$/.test(message.id)) return message.id
    } else await result.body?.cancel()
  } catch {
    /* Losing the card must never start a recording. */
  }
}

function delay(ms: number, signal?: AbortSignal) {
  return new Promise<void>((done) => {
    if (signal?.aborted) return done()
    const timer = setTimeout(finish, ms)
    function finish() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      done()
    }
    signal?.addEventListener('abort', finish, { once: true })
  })
}

export type Relay = Omit<VerifiedInteraction, 'kind'> & {
  kind: 'start' | 'stop' | 'button'
  expectedIds?: string[]
}
type Host = {
  wake: () => Promise<void>
  running: () => boolean
  status: () => Promise<string>
  attendance: () => Promise<string[] | null>
  dispatch: (input: Relay) => Promise<boolean>
  background: (task: Promise<void>) => void
  edit: (event: VerifiedInteraction, data: Card) => Promise<string | undefined>
  now: () => number
  delay: typeof delay
}
export const defaults = { delay, now: () => Date.now(), edit }

const cancelled = 'Recording request cancelled.'
const unavailable = 'The recorder did not become ready. Nothing was recorded. Try /start again.'
export class Interactions {
  private host: Host
  private pending?: Pending
  private sending?: Promise<boolean>
  constructor(host: Host) {
    this.host = host
  }

  get busy() {
    return !!(this.pending || this.sending)
  }

  receive(event: VerifiedInteraction) {
    const host = this.host
    const current = this.pending
    if (event.kind === 'start') {
      if (this.busy) return respond('A start is already pending. Check the original card or use /stop.')
      const pending: Pending = {
        event,
        nonce: crypto.randomUUID(),
        abort: new AbortController(),
        cold: !host.running(),
      }
      this.pending = pending
      host.background(this.prepare(pending))
      return respond(
        '**Waking the recorder…**\nCheck the participant list before requesting consent.',
        pending.nonce,
      )
    }
    if (event.kind === 'cancel' || event.kind === 'confirm') {
      if (
        !current ||
        current.event.userId !== event.userId ||
        event.channelId !== current.event.channelId ||
        event.guildId !== current.event.guildId ||
        event.customId !== 'studio:' + event.kind + ':' + current.nonce ||
        (current.ready && current.ready.messageId !== event.messageId)
      )
        return respond('This recording control is inactive.')
      if (event.kind === 'cancel') {
        this.clear(current)
        return { type: 7, data: card(cancelled) }
      }
      const ready = current.ready
      if (!ready || host.now() >= ready.until)
        return respond('This confirmation is unavailable. Check the card or use /start again.')
      // Consume before yielding, even if Discord delivers simultaneous clicks.
      this.clear(current)
      const { customId, messageId, ...click } = event
      const start: Relay = { ...click, kind: 'start', expectedIds: ready.ids }
      if (current.event.title) start.title = current.event.title
      this.sending = this.send(start)
      host.background(
        this.sending.then(() => {
          this.sending = undefined
        }),
      )
      return { type: 7, data: card('**Requesting consent**\nUse the buttons in voice chat to agree or decline.') }
    }
    if (event.kind === 'stop' && current) {
      this.clear(current)
      host.background(host.edit(current.event, card(cancelled)).then(() => {}))
      // A second /start could arrive during an existing recording. A slash
      // stop must still reach the live bot in that case.
      if (current.cold || !host.running() || current.ready) return respond(cancelled)
    }
    if (!host.running() || (event.kind === 'guestStop' && (current?.cold || current?.ready)))
      return respond('No active recording.')
    const afterStart = this.sending ?? Promise.resolve()
    // The bot checks actual participation, including guests who joined
    // after confirmation. Guest stops never cancel a pending request.
    const kind = event.kind === 'guestStop' ? 'stop' : event.kind
    host.background(
      afterStart.then(async () => {
        await this.send({ ...event, kind })
      }),
    )
    return kind === 'button' ? { type: 6 } : { type: 5, data: { flags: 64 } }
  }

  private clear(pending: Pending) {
    if (this.pending === pending) this.pending = undefined
    pending.abort.abort()
  }

  private async send(input: Relay) {
    try {
      if (this.host.running() && (await this.host.dispatch(input))) return true
    } catch {
      /* Never replay a possibly delivered voice command. */
    }
    await this.host.delay(350)
    await this.host.edit(
      input,
      card('Could not verify the recording status. Check the voice channel and use /stop if needed.'),
    )
    return false
  }

  private async prepare(pending: Pending) {
    const host = this.host
    const { event, nonce, abort } = pending
    const signal = abort.signal
    const deadline = host.now() + 85_000
    let failure = unavailable
    try {
      // Allow Discord to create the private original before editing it.
      await host.delay(450, signal)
      if (signal.aborted) return
      await host.wake()
      while (!signal.aborted && host.now() < deadline) {
        const state = await host.status()
        if (signal.aborted) return
        if (state === 'starting') {
          await host.delay(1500, signal)
          continue
        }
        if (state !== 'ready') {
          if (state === 'recording' || state === 'saving')
            failure = 'The recorder is already recording or saving a session.'
          if (state === 'blocked') failure = 'The bot needs View Channel, Connect and Send Messages permissions.'
          return
        }
        const ids = await host.attendance()
        if (signal.aborted) return
        if (!ids) {
          failure =
            'Could not verify who is in voice. Check that there are at most 12 people and try /start again.'
          return
        }
        if (!ids.includes(event.userId)) {
          failure = 'Join the private voice channel, then use /start again.'
          return
        }
        const until = host.now() + 120_000
        const people = ids.map((id) => '<@' + id + '>').join(', ')
        const description =
          ids.length === 1
            ? '**Ready to record**\nYou are alone in voice. The shared session archive stores your audio and transcript.'
            : '**Ready to record · ' +
              ids.length +
              ' participants**\n' +
              people +
              '\nAsk everyone to agree to recording, cloud storage and AI transcription.'
        const data = card(
          description + '\nA new arrival stops the recording. Expires <t:' + Math.floor(until / 1000) + ':R>.',
          nonce,
          'Request consent',
        )
        const messageId = await host.edit(event, data)
        if (signal.aborted) {
          // Cancellation wins even if Discord finished an earlier edit late.
          await host.edit(event, card(cancelled))
          return
        }
        if (!messageId) return
        pending.ready = { ids, messageId, until }
        await host.delay(Math.max(0, until - host.now()), signal)
        failure = 'Confirmation expired. Nothing was recorded. Use /start to try again.'
        return
      }
    } catch {
      /* Boot and transport errors are reported privately. */
    } finally {
      if (!signal.aborted) {
        this.clear(pending)
        await host.edit(event, card(failure))
      }
    }
  }
}
