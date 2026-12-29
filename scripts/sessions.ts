import { access, mkdir, readdir, readFile, writeFile, realpath, rename, rm } from 'node:fs/promises'
import { resolve, join, relative, isAbsolute, dirname } from 'node:path'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  checkedNarrative,
  identify,
  manifestSchema,
  mergeTranscript,
  model,
  options,
  parts,
  prefix,
  sessionId,
  summarize,
  timedSegments,
  webVtt,
  type Manifest,
  type Segments,
} from '../src/session-core.ts'
import type { Cue } from '../src/session-types.ts'
import { cfPublisher, putFile, type Upload } from './session-upload.ts'

const storage = resolve(import.meta.dirname, '../.local/design-sessions')
export const prepared = process.env.RECORDER_DIR ? resolve(process.env.RECORDER_DIR) : join(storage, 'prepared')
export async function localManifest(raw: unknown, identitiesFile = join(storage, 'speakers.json')) {
  const links = await readFile(identitiesFile, 'utf8').catch((e) => {
    if (e.code === 'ENOENT') return '{}'
    throw e
  })
  return identify(manifestSchema.parse(raw), JSON.parse(links))
}
export async function fileInside(root: string, key: string) {
  const path = await realpath(join(root, key))
  const sub = relative(await realpath(root), path)
  if (!sub || sub.startsWith('..') || isAbsolute(sub) || sub.includes(':'))
    throw Error('File outside session folder.')
  return path
}

export async function scanRecordings(root: string, identitiesFile?: string) {
  const finished: Manifest[] = []
  const entries = await readdir(root, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const entry of entries) {
    const id = entry.name
    if (!entry.isDirectory() || !sessionId.safeParse(id).success) continue
    try {
      const folder = await fileInside(root, id)
      const manifest = await fileInside(folder, 'manifest.json').catch((error) => {
        if (error.code === 'ENOENT') return null // Capture still in progress.
        throw error
      })
      if (!manifest) continue
      const m = await localManifest(JSON.parse(await readFile(manifest, 'utf8')), identitiesFile)
      if (m.id !== id) throw Error('Wrong session directory.')
      await fileInside(folder, 'audio.m4a')
      finished.push(m)
    } catch {
      // Parse errors can include private metadata. Keep unrelated sessions usable.
      console.warn(
        'Skipped a recording. Check its audio, manifest, ID and speaker mapping. See guides/recordings.md.',
      )
    }
  }
  return finished.sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt))
}

async function save(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true })
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}

// Pass audio through stdin instead of command-line arguments (private and
// often much larger than Windows' command line limit). Use cf's own login.
export async function invoke(audio: Buffer): Promise<unknown> {
  const source =
    "import {runMain} from 'cf'; import {readFileSync} from 'node:fs'; try{await runMain(['ai','run',process.argv[1],'--body',readFileSync(0,'utf8')])} catch {process.exitCode=1}"
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, model], {
    cwd: resolve(import.meta.dirname, '..'),
    windowsHide: true,
    timeout: 180_000,
  })
  let out = '',
    error = ''
  child.stdout.on('data', (c) => (out += c))
  child.stderr.on('data', (c) => (error += c))
  child.stdin.on('error', () => {})
  child.stdin.end(JSON.stringify({ ...options, audio: audio.toString('base64') }))
  const code = await new Promise((ok, bad) => {
    child.once('error', bad)
    child.once('close', ok)
  })
  if (code !== 0) {
    const status = error.match(/\b(?:4\d\d|5\d\d|[13]\d{3})\b/)?.[0] ?? ''
    throw Error('Workers AI inference failed. Check cf login, account, allowance and connectivity. ' + status)
  }
  try {
    const data = JSON.parse(out)
    return data.result ?? data
  } catch {
    throw Error('Expected JSON from cf ai run.')
  }
}

export function validatePublication(transcript: unknown, raw: unknown, sidecar?: unknown) {
  const cues = z.array(z.object({ id: z.string().min(1) })).parse(transcript)
  const ids = new Set(cues.map((c) => c.id))
  if (ids.size !== cues.length) throw Error('Duplicate transcript cue ID.')
  const saved = Array.isArray(raw)
    ? { items: raw, summary: sidecar }
    : z.object({ items: z.array(z.unknown()), summary: z.object({}).passthrough() }).parse(raw)
  if (saved.summary !== undefined && !checkedNarrative(saved.summary, ids))
    throw Error('Invalid session narrative or missing cue.')
  if (!Array.isArray(raw) && sidecar !== undefined) throw Error('Conflicting session narratives.')
  const items = z
    .array(z.object({ id: z.string().regex(/^item-\d+$/), cueIds: z.array(z.string()).min(1) }))
    .parse(saved.items)
  if (
    new Set(items.map((i) => i.id)).size !== items.length ||
    items.some((i) => i.cueIds.some((id) => !ids.has(id)))
  )
    throw Error('Invalid review links or duplicate item ID.')
}

// R2 may deliver the notification for a chunk before the manifest arrives.
// Finish its cached Whisper output first so even early deliveries never rebill it.
export async function publish(base: string, files: Upload[], put: typeof putFile) {
  async function group(batch: Upload[]) {
    let index = 0
    async function upload() {
      while (index < batch.length) {
        const { key, path } = batch[index++]
        await put(base + key, path)
      }
    }
    await Promise.all(Array.from({ length: 4 }, upload))
  }
  const manifest = files.find((f) => f.key === 'manifest.json')
  if (!manifest) throw Error('Missing manifest.')
  await group(files.filter((f) => f.key.startsWith('whisper/')))
  await group(files.filter((f) => !f.key.startsWith('whisper/') && f !== manifest))
  await put(base + manifest.key, manifest.path)
}

async function run() {
  const [command, id, ...args] = process.argv.slice(2)
  if (command === 'list' && id === undefined) {
    const sessions = await scanRecordings(prepared)
    for (const session of sessions)
      console.log(
        session.id,
        new Date(session.recordedAt).toISOString(),
        Math.round(session.durationMs / 1000) + 's',
      )
    if (!sessions.length) console.log('No finished recordings. See recorder/README.md to record a call.')
    return
  }
  if (!command || command === '--help') {
    console.log('Run node scripts/sessions.ts list to find recording IDs.')
    console.log('Use node scripts/sessions.ts check <id> to check a recording offline.')
    console.log('See guides/recordings.md before sending audio or transcripts to a provider.')
    return
  }
  if (
    !['transcribe', 'assemble', 'summarize', 'upload', 'archive', 'publish', 'check'].includes(command) ||
    !sessionId.safeParse(id).success ||
    (args.length &&
      !(
        command === 'publish' &&
        ((args[0] === '--cf-profile' && args.length === 2 && args[1]) ||
          (args[0] === '--dry-run' && args.length === 1))
      ))
  )
    throw Error(
      'Run node scripts/sessions.ts list or node scripts/sessions.ts check|transcribe|assemble|summarize|upload|archive|publish <session-id> [--cf-profile NAME | --dry-run]',
    )
  const folder = await fileInside(prepared, id)
  const file = (key: string) => fileInside(folder, key)
  const read = async (key: string) => JSON.parse(await readFile(await file(key), 'utf8'))
  const m = await localManifest(await read('manifest.json'))
  if (m.id !== id) throw Error('Manifest ID does not match folder.')
  const chunks = parts(m)
  const inputs = [...m.speakers.map((s) => s.source), 'audio.m4a', ...chunks.map((p) => p.key), 'manifest.json']
  for (const key of inputs) await file(key)
  const count = (n: number, label: string) => n + ' ' + label + (n === 1 ? '' : 's')
  console.log(
    id,
    count(m.speakers.length, 'speaker') +
      ', ' +
      count(chunks.length, 'clip') +
      ', ' +
      Math.round(m.durationMs / 1000) +
      's',
  )
  if (command === 'check') return
  if (command === 'archive' || command === 'publish') {
    const keys = [
      ...inputs.slice(0, -1),
      ...chunks.map((c) => 'whisper/' + c.key.slice(7, -5) + '.json'),
      'transcript.json',
      'transcript.vtt',
    ]
    if (command === 'publish' || (await exists('summary.json'))) keys.push('summary.json')
    if (await exists('narrative.json')) keys.push('narrative.json')
    keys.push('manifest.json')
    const uploads = await Promise.all(keys.map(async (key) => ({ key, path: await file(key) })))
    if (command === 'publish') {
      validatePublication(
        await read('transcript.json'),
        await read('summary.json'),
        keys.includes('narrative.json') ? await read('narrative.json') : undefined,
      )
      if (args[0] === '--dry-run') {
        console.log('Validated ' + uploads.length + ' files for publication. No uploads requested.')
        return
      }
      const base = prefix(id)
      const put = args[0] === '--cf-profile' ? await cfPublisher(base, uploads, args[1]) : putFile
      await publish(base, uploads, put)
      console.log(
        'Verified ' + uploads.length + ' files. The manifest notification indexes this review in Studiowick.',
      )
      return
    }
    // Archives stay outside the ingestion prefix.
    for (const { key, path } of uploads) await putFile('archive/' + prefix(id) + key, path)
    console.log('Archived ' + uploads.length + ' objects without triggering a hosted import.')
    return
  }
  async function exists(name: string) {
    try {
      await access(join(folder, name))
      return true
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw e
    }
  }
  if (command === 'upload') {
    // The manifest is the commit marker. Keep it last.
    for (const key of inputs) await putFile(prefix(id) + key, await file(key))
    console.log('Uploaded session.')
    return
  }
  if (command === 'summarize') {
    if (await exists('summary.json'))
      throw Error('This session already has a summary. Preserving its review links.')
    const cues = (await read('transcript.json')) as Cue[]
    const review = await summarize(cues, process.env.OPENAI_API_KEY ?? '')
    if (review) await writeFile(join(folder, 'summary.json'), JSON.stringify(review), { flag: 'wx', mode: 0o600 })
    else console.log('No transcript cues to summarize.')
    return
  }
  if ((await exists('summary.json')) || (await exists('narrative.json')))
    throw Error('This session has a linked summary. Keep the original cue IDs or import under a new session ID.')
  const result = new Map<string, Segments>()
  let next = 0
  async function transcribe() {
    while (next < chunks.length) {
      const { key, durationMs } = chunks[next++]
      const raw = 'whisper/' + key.slice(7, -5) + '.json'
      let segments
      try {
        segments = timedSegments(await read(raw), durationMs)
      } catch (err) {
        if (command === 'assemble' || (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        const flac = await readFile(await file(key))
        // FLAC STREAMINFO carries the MD5 of the decoded PCM. Only skip exact
        // digital silence in our 16 kHz mono 16-bit chunks, never quiet speech.
        const info = flac.readBigUInt64BE(18)
        const samples = Number(info & 0xfffffffffn)
        const silent =
          flac.toString('ascii', 0, 4) === 'fLaC' &&
          info >> 36n === BigInt((16000 << 8) + 15) &&
          samples > 0 &&
          samples <= 180 * 16000 &&
          createHash('md5')
            .update(Buffer.alloc(samples * 2))
            .digest()
            .equals(flac.subarray(26, 42))
        const response = silent ? { text: '', segments: [], skipped: 'Digital silence' } : await invoke(flac)
        segments = timedSegments(response, durationMs)
        await save(join(folder, raw), JSON.stringify(response))
      }
      result.set(key, segments)
      console.log(result.size + '/' + chunks.length + ' parts complete')
    }
  }
  await Promise.all(Array.from({ length: 7 }, transcribe))
  const cues = mergeTranscript(m, result)
  await save(join(folder, 'transcript.vtt'), webVtt(cues))
  await save(join(folder, 'transcript.json'), JSON.stringify(cues))
  console.log('Saved ' + count(cues.length, 'timed cue') + '.')
}
if (import.meta.main)
  run().catch((err) => {
    if (err instanceof SyntaxError || err instanceof z.ZodError)
      console.error(
        'Check the recording metadata, speaker mapping and saved response files. See guides/recordings.md.',
      )
    else if (err?.code === 'ENOENT')
      console.error('A recording file is missing. Check RECORDER_DIR and run node scripts/sessions.ts list.')
    else console.error(err instanceof Error ? err.message : 'Session processing failed.')
    process.exitCode = 1
  })
