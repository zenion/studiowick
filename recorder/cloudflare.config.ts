import { bindings, defineConfig, defineContainer, exports as workerExports } from 'cf/config'

const service = process.env.STUDIO_RECORDER_SERVICE || 'studiowick-recorder'
if (!/^[a-z][a-z0-9-]{0,62}$/.test(service)) throw Error('Check STUDIO_RECORDER_SERVICE.')
const origin = process.env.STUDIO_ORIGIN
if (!origin || !origin.startsWith('https://') || !URL.canParse(origin) || new URL(origin).origin !== origin)
  throw Error('Set STUDIO_ORIGIN to the HTTPS workspace origin, without a trailing slash.')
const bucket = process.env.STUDIO_SESSION_BUCKET
if (!bucket || !/^[a-z0-9-]{3,63}$/.test(bucket))
  throw Error('Set STUDIO_SESSION_BUCKET to the private Studiowick sessions bucket.')
// Public verification material from the same Discord application as the bot.
const appId = process.env.DISCORD_APPLICATION_ID
const publicKey = process.env.DISCORD_PUBLIC_KEY
if (!appId || !/^\d{17,20}$/.test(appId) || !publicKey || !/^[a-fA-F0-9]{64}$/.test(publicKey))
  throw Error('Set DISCORD_APPLICATION_ID and DISCORD_PUBLIC_KEY for the recorder app.')

const recorder = defineContainer({
  name: service,
  schedulingPolicy: 'durable-object',
  images: { bot: { dockerfile: './Dockerfile', buildContext: '..' } },
  ssh: { enabled: false },
})

export default defineConfig({
  worker: {
    name: service,
    entrypoint: './host/worker.ts',
    compatibilityDate: '2026-12-07',
    compatibilityFlags: ['enable_ctx_exports'],
    workersDev: false,
    previewUrls: false,
    exports: {
      Recorder: workerExports.durableObject({ storage: 'sqlite', container: recorder }),
      Ingest: workerExports.worker(),
    },
    env: {
      STUDIO_ORIGIN: bindings.text(origin),
      SESSION_BUCKET: bindings.r2({ name: bucket }),
      DISCORD_APPLICATION_ID: bindings.text(appId),
      DISCORD_PUBLIC_KEY: bindings.text(publicKey),
      DISCORD_BOT_TOKEN: bindings.secret(),
      DISCORD_GUILD_ID: bindings.secret(),
      DISCORD_VOICE_CHANNEL_ID: bindings.secret(),
      RECORDER_SPEAKERS: bindings.secret(),
    },
    observability: { enabled: false },
  },
  containers: [recorder],
})
