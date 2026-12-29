import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers'
import { progress } from './progress.ts'
import { verifyInteraction, type VerifiedInteraction } from './verify.ts'
import { claim, defaults, Interactions } from './interactions.ts'
import {
  action,
  checkInterval,
  command,
  hardLimit,
  idleGrace,
  ingest,
  ingestHost,
  renew,
  reply,
  type Settings,
} from './control.ts'

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: typeof import('./worker.ts')
      durableNamespaces: 'Recorder'
    }
  }
}

export class Ingest extends WorkerEntrypoint<Settings, { id: string }> {
  fetch(request: Request) {
    return ingest(request, this.env.SESSION_BUCKET, this.ctx.props.id)
  }
}

export class Recorder extends DurableObject<Settings> {
  private launching?: Promise<void>
  private readonly interactions: Interactions

  constructor(ctx: DurableObjectState, env: Settings) {
    super(ctx, env)
    if (ctx.container?.running) {
      void ctx.blockConcurrencyWhile(() => ctx.container!.setInactivityTimeout(idleGrace))
    }
    const container = ctx.container!
    this.interactions = new Interactions({
      ...defaults,
      running: () => container.running,
      wake: () => this.wake(),
      background: (task) => ctx.waitUntil(task),
      status: async () => {
        const res = await command(new Request('https://recorder/status'), container, () => this.wake())
        return (await res.json<{ state: string }>()).state
      },
      attendance: async () => {
        const res = await container.getTcpPort(8080).fetch('http://recorder/attendance', {
          redirect: 'manual',
          signal: AbortSignal.timeout(3000),
        })
        if (!res.ok) throw Error()
        const { ids } = await res.json<{ ids: string[] | null }>()
        return Array.isArray(ids) &&
          ids.length <= 12 &&
          ids.every((id) => typeof id === 'string' && /^\d{17,20}$/.test(id))
          ? ids
          : null
      },
      dispatch: async (event) => {
        const res = await container.getTcpPort(8080).fetch('http://recorder/interaction', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(event),
          redirect: 'manual',
          signal: AbortSignal.timeout(4000),
        })
        await res.body?.cancel()
        return res.status === 202
      },
    })
  }

  // Both owner prewarming and Discord share a single in-flight boot. Status
  // polls must never block an incoming Discord acknowledgement.
  private async wake() {
    if (this.launching) return this.launching
    if (this.ctx.container!.running) return
    this.launching = this.start().finally(() => {
      this.launching = undefined
    })
    return this.launching
  }

  interaction(event: VerifiedInteraction) {
    if (!claim(this.ctx.storage.sql, event.id, Date.now()))
      return { type: 4, data: { flags: 64, content: 'This interaction has already been handled.' } }
    return this.interactions.receive(event)
  }

  private async start() {
    const container = this.ctx.container!
    const { DISCORD_BOT_TOKEN, DISCORD_GUILD_ID, DISCORD_VOICE_CHANNEL_ID, RECORDER_SPEAKERS } = this.env
    if (
      !DISCORD_BOT_TOKEN ||
      !DISCORD_GUILD_ID ||
      !DISCORD_VOICE_CHANNEL_ID ||
      !RECORDER_SPEAKERS ||
      !this.env.SESSION_BUCKET
    ) {
      throw Error('Missing recorder configuration')
    }
    const id = 'discord-' + crypto.randomUUID()
    const transfer = this.ctx.exports.Ingest({ props: { id } })
    await container.interceptOutboundHttp(ingestHost, transfer)
    await this.ctx.storage.put('until', Date.now() + hardLimit)
    await this.ctx.storage.setAlarm(Date.now() + checkInterval)
    container.start({
      image: container.images.bot,
      instance: { vcpu: 1, memoryMib: 1024, diskMb: 12000 },
      enableInternet: true,
      env: {
        DISCORD_BOT_TOKEN,
        DISCORD_GUILD_ID,
        DISCORD_VOICE_CHANNEL_ID,
        RECORDER_SPEAKERS,
        STUDIO_ORIGIN: this.env.STUDIO_ORIGIN,
        DISCORD_APPLICATION_ID: this.env.DISCORD_APPLICATION_ID,
        RECORDER_CLOUD_ID: id,
        RECORDER_UPLOAD: '1',
      },
    })
    await container.setInactivityTimeout(idleGrace)
  }

  async fetch(req: Request) {
    try {
      if (action(req) === 'sleep' && (this.interactions.busy || this.launching)) return reply('starting', 409)
      if (action(req) === 'status' && this.launching) return reply('starting')
      return await command(req, this.ctx.container!, () => this.wake())
    } catch {
      return reply('failed', 503)
    }
  }

  async alarm() {
    // Discord traffic bypasses the Durable Object. Renew the platform's
    // inactivity timeout while the bot is alive, even after Studiowick closes.
    const next = await renew(this.ctx.container!, await this.ctx.storage.get<number>('until'))
    if (next) await this.ctx.storage.setAlarm(next)
  }
}

export default {
  async fetch(req, env, ctx) {
    if (req.url === 'https://recorder/interactions') {
      const event = await verifyInteraction(req, env)
      if (event instanceof Response) return event
      try {
        const result = await ctx.exports.Recorder.getByName('studio').interaction(event)
        return Response.json(result, { headers: { 'cache-control': 'no-store' } })
      } catch {
        return new Response(null, { status: 503 })
      }
    }
    // Queue updates must keep working after the recording container sleeps.
    if (!action(req)) return progress(req, env)
    try {
      // Exactly one named object owns the bot. No user-controlled instance names.
      return await ctx.exports.Recorder.getByName('studio').fetch(req)
    } catch {
      return reply('failed', 503)
    }
  },
} satisfies ExportedHandler<Settings>
