import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { finished } from 'node:stream/promises'
import { OpusDecoder } from 'opus-decoder'
import { MAX_SPEAKERS } from './config.mjs'
import { CHUNK_MS, JITTER_MS, RATE, Timeline } from './timeline.mjs'

export const LIMIT_MS = 6 * 60 * 60 * 1000

function ffmpeg(cwd, args, pcm) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.FFMPEG || 'ffmpeg', ['-nostdin', '-v', 'error', '-xerror', ...args], {
      cwd,
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    })
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error('Audio encoding failed'))))
    child.stdin.on('error', reject)
    child.stdin.end(pcm)
  })
}

export async function openSession({
  root,
  title,
  speakers,
  upload,
  onFailure,
  onUploadFailure,
  replayAt,
  cloudId,
  clock = () => performance.now(),
}) {
  const id = cloudId || 'discord-' + randomUUID()
  if (!/^discord-[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid recording ID')
  const dir = join(root, id)
  await mkdir(root, { recursive: true, mode: 0o700 })
  await mkdir(dir, { mode: 0o700 })
  await ffmpeg(dir, ['-version'])
  const tracks = []
  let failed = false
  function fail() {
    if (failed) return
    failed = true
    onFailure()
  }
  for (const name of ['source', 'chunks']) await mkdir(join(dir, name))
  const raw = join(dir, 'raw')
  if (!replayAt) await mkdir(raw)
  const manifest = {
    version: 1,
    id,
    title,
    recordedAt: replayAt ?? new Date().toISOString(),
    durationMs: 0,
    speakers: [],
  }
  let stopped = false
  let next = 0
  let preparing = Promise.resolve()

  // Reserve a stable index immediately. The timeline and journal can queue the
  // first packets while the decoder starts, even if Stop arrives in the same turn.
  function addSpeaker(speaker) {
    if (stopped || failed) throw new Error('Session closed')
    const { name, discordId } = speaker
    const existing = tracks.findIndex((t) => t.speaker.discordId === discordId)
    if (existing !== -1) return existing
    const i = tracks.length
    if (i >= MAX_SPEAKERS) throw new Error('Too many speakers')
    const firstChunk = replayAt ? (speaker.firstChunk ?? 0) : next
    const decoder = new OpusDecoder({ channels: 1, sampleRate: 48_000 })
    const timeline = new Timeline(decoder)
    timeline.base = firstChunk * timeline.size
    const track = { speaker: { name, discordId }, timeline, firstChunk, count: 0 }
    tracks.push(track)
    manifest.speakers.push({ name, discordId, source: 'source/' + i + '.flac', chunks: [] })
    const resources = [preparing, decoder.ready, mkdir(join(dir, 'chunks', String(i)))]
    if (!replayAt) {
      track.journal = createWriteStream(join(raw, i + '.opuslog'), { flags: 'wx', mode: 0o600 })
      track.journal.on('error', fail)
      resources.push(once(track.journal, 'open'))
    }
    preparing = Promise.all(resources)
      .then(async () => {
        // Replace the roster only once all listed journals exist. Serialize
        // updates so concurrent arrivals cannot restore an older snapshot.
        if (!failed && !replayAt && tracks.length === i + 1) {
          const saved = tracks.map((t) => ({ ...t.speaker, firstChunk: t.firstChunk }))
          await writeFile(
            join(raw, 'capture.tmp'),
            JSON.stringify({ id, title, recordedAt: manifest.recordedAt, speakers: saved }),
          )
          await rename(join(raw, 'capture.tmp'), join(raw, 'capture.json'))
        }
        track.ready = true
      })
      .catch(fail)
    return i
  }
  async function releaseTracks() {
    for (const { journal, timeline } of tracks) {
      journal?.destroy()
      await timeline.decoder.ready.then(
        () => timeline.decoder.free(),
        () => {},
      )
    }
  }
  speakers.forEach(addSpeaker)
  await preparing
  if (failed) {
    await releaseTracks()
    throw new Error('Could not prepare recording')
  }
  const epoch = clock()

  let encoding = Promise.resolve()
  let uploads = Promise.resolve()
  let uploadFailed = false
  // A silent call has no publishable manifest. Hold the initial
  // silence locally until voice arrives so it leaves no unreachable R2 files.
  const pendingSilence = []
  const elapsed = () => Math.max(0, Math.min(LIMIT_MS, clock() - epoch))
  function enqueue(key) {
    if (!upload || (uploadFailed && !cloudId)) return
    if (!tracks.some((t) => t.count)) {
      pendingSilence.push(key)
      return
    }
    for (const early of pendingSilence.splice(0)) enqueue(early)
    uploads = uploads
      .then(async () => {
        if (uploadFailed && !cloudId) return
        await upload('design-sessions/' + id + '/' + key, join(dir, key))
      })
      .catch(() => {
        if (uploadFailed) return
        uploadFailed = true
        console.warn(
          cloudId ? 'Cloud recording transfer incomplete.' : 'Upload failed. Retaining local session for retry.',
        )
        onUploadFailure?.()
      })
  }

  function seal(ms) {
    const window = next++
    for (const [i, track] of tracks.entries()) {
      if (window < track.firstChunk) continue
      const chunks = manifest.speakers[i].chunks
      const n = chunks.length
      const data = track.timeline.take(ms * RATE)
      const key = 'chunks/' + i + '/' + n + '.flac'
      const part = 'source/' + i + '-' + n + '.flac'
      chunks.push({ key, startMs: window * CHUNK_MS, durationMs: ms })
      encoding = encoding
        .then(async () => {
          await ffmpeg(
            dir,
            [
              '-f',
              's16le',
              '-ar',
              '48000',
              '-ac',
              '1',
              '-i',
              'pipe:0',
              '-c:a',
              'flac',
              '-compression_level',
              '1',
              '-frame_size',
              '4096',
              part,
              '-ar',
              '16000',
              '-c:a',
              'flac',
              key,
            ],
            data,
          )
          enqueue(key)
        })
        .catch(fail)
    }
  }

  function drain(ms) {
    for (const track of tracks) track.timeline.drain(ms * RATE)
    while (ms >= (next + 1) * CHUNK_MS) seal(CHUNK_MS)
  }

  function tick() {
    if (!stopped && !failed) {
      if (tracks.some((t) => !t.ready)) return preparing.then(tick).catch(fail)
      drain(Math.floor(elapsed()) - JITTER_MS)
    }
    return encoding
  }

  return {
    id,
    tracks,
    elapsed,
    addSpeaker,
    tick,
    packet(index, opus, { timestamp, ssrc, sequence }) {
      if (stopped || failed) return
      const arrival = Math.round(elapsed() * RATE)
      const track = tracks[index]
      if (track.journal) {
        const row = Buffer.allocUnsafe(16 + opus.length)
        row.writeUInt32LE(arrival, 0)
        row.writeUInt32LE(timestamp, 4)
        row.writeUInt32LE(ssrc, 8)
        row.writeUInt16LE(sequence, 12)
        row.writeUInt16LE(opus.length, 14)
        opus.copy(row, 16)
        track.journal.write(row)
        if (track.journal.writableLength > 4 * 1024 * 1024) return fail()
      }
      track.timeline.push({ arrival, timestamp, ssrc, opus })
      track.count++
    },
    async stop(beforeManifest) {
      if (stopped) throw new Error('Session already closed')
      stopped = true
      const durationMs = (manifest.durationMs = Math.max(1, Math.ceil(elapsed())))
      await preparing
      const journals = tracks.filter((t) => t.journal).map(({ journal }) => finished(journal.end()).catch(fail))
      try {
        if (!failed) {
          drain(durationMs)
          if (durationMs > next * CHUNK_MS) seal(durationMs - next * CHUNK_MS)
        }
        await Promise.all([...journals, encoding])
      } finally {
        await releaseTracks()
      }
      if (failed) throw new Error('Capture incomplete')
      // Keep source files and the mix on the session clock. Reuse one encoded
      // silent block for the prefix instead of buffering hours of PCM per guest.
      // FFmpeg's concat demuxer reads the first FLAC header for all parts.
      // Match audio block sizes to prevent dropped frames after the silence.
      const pad = tracks.some((t) => t.firstChunk)
      if (pad)
        await ffmpeg(dir, [
          '-f',
          'lavfi',
          '-i',
          'anullsrc=r=48000:cl=mono',
          '-t',
          String(CHUNK_MS / 1000),
          '-sample_fmt',
          's16',
          '-c:a',
          'flac',
          '-frame_size',
          '4096',
          'source/silence.flac',
        ])
      for (const [i, speaker] of manifest.speakers.entries()) {
        const parts = speaker.chunks.map((_, n) => i + '-' + n + '.flac')
        const list = 'source/' + i + '.txt'
        const prefix = 'file silence.flac\n'.repeat(tracks[i].firstChunk)
        await writeFile(join(dir, list), prefix + parts.map((part) => 'file ' + part + '\n').join(''))
        await ffmpeg(dir, ['-f', 'concat', '-safe', '1', '-i', list, '-c:a', 'flac', speaker.source])
        enqueue(speaker.source)
        await unlink(join(dir, list))
        for (const part of parts) await unlink(join(dir, 'source', part))
      }
      if (pad) await unlink(join(dir, 'source/silence.flac'))
      // A listener who never sends a packet should neither lower the volume
      // of the mix nor prevent the other speakers from being transcribed.
      const audible = manifest.speakers.filter((_, i) => tracks[i].count)
      const silent = tracks.length - audible.length
      const missing = !audible.length
      const mix = missing ? [manifest.speakers[0]] : audible
      const inputs = mix.flatMap((s) => ['-i', s.source])
      await ffmpeg(dir, [
        ...inputs,
        '-filter_complex',
        'amix=inputs=' + mix.length + ':duration=longest',
        '-ac',
        '1',
        '-c:a',
        'aac',
        '-b:a',
        '96k',
        '-movflags',
        '+faststart',
        'audio.m4a',
      ])
      await writeFile(join(dir, 'manifest.tmp'), JSON.stringify(manifest, null, 2))
      await rename(join(dir, 'manifest.tmp'), join(dir, 'manifest.json'))
      enqueue('audio.m4a')
      await uploads
      if (upload && !uploadFailed && !missing) {
        // Commit last. Downstream progress edits can begin as soon as the
        // manifest exists, and should never race a recording-side edit.
        try {
          await beforeManifest?.(durationMs)
        } catch {
          console.warn('Private progress updates unavailable. Continuing Studiowick import.')
        }
        enqueue('manifest.json')
      }
      await uploads
      return { manifest, uploadFailed, missing, silent, dropped: tracks.some((t) => t.timeline.dropped > 0) }
    },
  }
}
