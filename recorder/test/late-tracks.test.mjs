import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { recover } from '../recover.mjs'
import { openSession } from '../session.mjs'
import { CHUNK_MS, JITTER_MS, RATE } from '../timeline.mjs'

const member = { discordId: '111111111111111111', name: 'member' }
const guest = { discordId: '222222222222222222', name: 'visitor' }
const listener = { discordId: '333333333333333333', name: 'listener' }
// Same 20 ms Opus test tone as the fixed-roster capture tests.
const tone = Buffer.from(
  'eIJaUoGLz7yH5gJdGSPU3TKBHDtxxxVaWw8ea3tY+lwiuG5I1B4vuhZOav8m/Neh9q+XGTtOU8mQAiPV+1rVKvg353hx70zYpB8tICAtsFQ=',
  'base64',
)
const meta = { sequence: 1, ssrc: 12, timestamp: 240 }

function pcm(dir, key) {
  return execFileSync(
    process.env.FFMPEG || 'ffmpeg',
    ['-v', 'error', '-i', join(dir, key), '-f', 's16le', 'pipe:1'],
    { maxBuffer: 16 * 1024 * 1024, windowsHide: true },
  )
}

async function setup(t, speakers = [member]) {
  const root = await mkdtemp(join(tmpdir(), 'studiowick-late-tracks-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 2 }))
  const uploads = []
  let ms = 0
  const session = await openSession({
    root,
    title: 'Drop in',
    speakers,
    onFailure: assert.fail,
    clock: () => ms,
    upload: async (key) => uploads.push(key.slice(key.indexOf(session.id) + session.id.length + 1)),
  })
  return {
    session,
    root,
    dir: join(root, session.id),
    uploads,
    time: (value) => {
      ms = value
    },
  }
}

test('a late speaker has one track and a shared clock for mix, transcript, uploads and recovery', async (t) => {
  const { session, root, dir, uploads, time } = await setup(t)
  time(100)
  session.packet(0, tone, meta)
  const joined = CHUNK_MS + JITTER_MS
  time(joined)
  await session.tick()
  assert.deepEqual(uploads, ['chunks/0/0.flac'])
  const i = session.addSpeaker(guest)
  assert.equal(i, 1)
  // Arrival, first packet, another join, rejoin and Stop all race decoder startup.
  session.packet(i, tone, meta)
  assert.equal(session.addSpeaker(listener), 2)
  assert.equal(session.addSpeaker({ ...guest, name: 'changed' }), i)
  assert.equal(session.tracks.length, 3)
  time(joined + 120)
  const { manifest, missing, silent, dropped } = await session.stop()
  assert.equal(missing || dropped, false)
  assert.equal(silent, 1)
  assert.equal(manifest.speakers[1].name, guest.name)
  assert.deepEqual(manifest.speakers[1].chunks, [
    { key: 'chunks/1/0.flac', startMs: CHUNK_MS, durationMs: JITTER_MS + 120 },
  ])
  assert.equal(uploads.at(-1), 'manifest.json')
  assert.deepEqual(
    uploads.filter((key) => key.startsWith('chunks/1/')),
    ['chunks/1/0.flac'],
  )
  const source = pcm(dir, 'source/1.flac')
  assert.equal(source.length, (joined + 120) * RATE * 2)
  assert.ok(!source.subarray(0, joined * RATE * 2).some(Boolean))
  assert.ok(source.subarray(joined * RATE * 2, (joined + 20) * RATE * 2).some(Boolean))
  assert.ok(
    pcm(dir, 'audio.m4a')
      .subarray(joined * RATE * 2, (joined + 20) * RATE * 2)
      .some(Boolean),
  )
  assert.ok(
    pcm(dir, 'chunks/1/0.flac')
      .subarray(JITTER_MS * 32, (JITTER_MS + 20) * 32)
      .some(Boolean),
  )
  const recovered = await recover(dir, root)
  assert.deepEqual({ ...recovered.manifest, id: session.id }, manifest)
  assert.ok(source.equals(pcm(join(root, recovered.manifest.id), 'source/1.flac')))
})

test('a silent arrival after the last packet preserves the upload and a recoverable positive final chunk', async (t) => {
  const { session, root, dir, uploads, time } = await setup(t)
  session.packet(0, tone, meta)
  time(CHUNK_MS + JITTER_MS)
  await session.tick()
  session.addSpeaker(listener)
  const result = await session.stop()
  assert.equal(result.missing, false)
  assert.equal(result.silent, 1)
  assert.equal(uploads.at(-1), 'manifest.json')
  const { manifest } = await recover(dir, root)
  const [chunk] = manifest.speakers[1].chunks
  assert.equal(chunk.startMs, CHUNK_MS)
  assert.ok(chunk.durationMs > 0)
  assert.equal(chunk.startMs + chunk.durationMs, manifest.durationMs)
})

test('a guest can be the first and only speaker after the host has been silent for several chunks', async (t) => {
  const { session, uploads, time } = await setup(t)
  for (const n of [1, 2]) {
    time(n * CHUNK_MS + JITTER_MS)
    await session.tick()
    assert.deepEqual(uploads, [])
  }
  const i = session.addSpeaker(guest)
  session.packet(i, tone, meta)
  time(3 * CHUNK_MS + JITTER_MS)
  await session.tick()
  time(3 * CHUNK_MS + 600)
  const result = await session.stop()
  assert.equal(result.missing, false)
  assert.equal(result.silent, 1)
  assert.deepEqual(result.manifest.speakers[i].chunks, [
    { key: 'chunks/1/0.flac', startMs: 2 * CHUNK_MS, durationMs: CHUNK_MS },
    { key: 'chunks/1/1.flac', startMs: 3 * CHUNK_MS, durationMs: 600 },
  ])
  assert.deepEqual(uploads.slice(0, 4), [
    'chunks/0/0.flac',
    'chunks/0/1.flac',
    'chunks/0/2.flac',
    'chunks/1/0.flac',
  ])
  assert.equal(uploads.at(-1), 'manifest.json')
})

test('no voice packets from anyone leaves no cloud data, even with multiple arrivals', async (t) => {
  const { session, uploads, time } = await setup(t, [member, guest])
  session.addSpeaker(listener)
  time(400)
  const result = await session.stop(() => uploads.push('notice'))
  assert.equal(result.missing, true)
  assert.equal(result.silent, 3)
  assert.deepEqual(uploads, [])
})
