import { bindings, defineConfig, triggers } from 'cf/config'
import { resolve } from 'node:path'
import { hostingSettings, localSettings, readSettings } from './scripts/config.ts'

const env = process.env
const saved = readSettings(resolve('.local/hosting.json'))
const configured =
  Object.keys(saved).length || env.STUDIO_REPO || env.STUDIO_D1_ID || env.STUDIO_KV_ID || env.STUDIO_DOMAIN
// An empty configuration is for offline builds. The deploy script requires all settings.
const host = configured || env.STUDIO_DEPLOY === '1' ? hostingSettings(saved, env) : undefined
const workspace = localSettings(readSettings(resolve('.local/settings.json')), { STUDIO_NAME: env.STUDIO_NAME })
const bucket = env.STUDIO_SESSION_BUCKET
const queue = env.STUDIO_SESSION_QUEUE
const recorder = env.STUDIO_RECORDER_SERVICE
if (!!bucket !== !!queue) throw new Error('Set STUDIO_SESSION_BUCKET and STUDIO_SESSION_QUEUE together.')
if (recorder && !bucket) throw new Error('Configure recording storage before connecting the recorder service.')

export default defineConfig({
  worker: {
    name: host?.worker ?? 'studiowick-preview',
    entrypoint: './src/oauth.ts',
    compatibilityDate: '2026-12-07',
    compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
    domains: host ? [host.domain] : [],
    workersDev: false,
    previewUrls: false,
    assets: { runWorkerFirst: true },
    triggers: queue
      ? [
          triggers.queue({
            name: queue,
            maxBatchSize: 1,
            maxBatchTimeout: 1,
            maxConcurrency: 4,
            maxRetries: 3,
            deadLetterQueue: queue + '-failed',
          }),
        ]
      : undefined,
    env: {
      RECORDER: recorder ? bindings.worker({ worker: recorder }) : undefined,
      SESSION_BUCKET: bucket ? bindings.r2({ name: bucket }) : undefined,
      SESSION_IDENTITIES: bucket ? bindings.secret() : undefined,
      SESSION_QUEUE: queue ? bindings.queue({ name: queue }) : undefined,
      SESSION_REVIEWERS: bucket ? bindings.text(process.env.STUDIO_SESSION_REVIEWERS || '') : undefined,
      AI: bucket ? bindings.ai() : undefined,
      SESSION_SUMMARIES: bucket ? bindings.text(env.STUDIO_SESSION_SUMMARIES === '1' ? '1' : '0') : undefined,
      OPENAI_API_KEY: bucket && process.env.STUDIO_SESSION_SUMMARIES === '1' ? bindings.secret() : undefined,
      ASSETS: bindings.assets(),
      DB: bindings.d1(host ? { id: host.db } : { name: 'studiowick-preview' }),
      OAUTH_KV: bindings.kv(host ? { id: host.grants } : {}),
      STUDIO_NAME: bindings.text(workspace.name),
      REPO: bindings.text(host?.repo ?? ''),
      BRANCH: bindings.text(host?.branch ?? 'main'),
      ORIGIN: bindings.secret(),
      APP_ID: bindings.secret(),
      INSTALLATION_ID: bindings.secret(),
      PRIVATE_KEY: bindings.secret(),
      CLIENT_ID: bindings.secret(),
      CLIENT_SECRET: bindings.secret(),
      OWNER_ID: bindings.secret(),
      DOCS_WEBHOOK_SECRET: env.STUDIO_WEBHOOK === '1' ? bindings.secret() : undefined,
      CHATGPT_REDIRECT_URI: process.env.STUDIO_CHATGPT_REDIRECT_URI
        ? bindings.text(process.env.STUDIO_CHATGPT_REDIRECT_URI)
        : undefined,
    },
    // OAuth redirects carry short-lived codes. Keep request URLs and headers
    // out of invocation logs. The app logs only sanitized error categories.
    observability: {
      enabled: true,
      logs: { enabled: true, invocationLogs: false },
      traces: { enabled: false },
    },
  },
})
