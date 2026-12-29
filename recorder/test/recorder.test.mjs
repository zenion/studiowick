import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createCipheriv, randomBytes } from 'node:crypto'
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setImmediate } from 'node:timers/promises'
import { DAVESession, VoiceReceiver } from '@discordjs/voice'
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { controls, roster, sessionTitle } from '../config.mjs'
import { listen } from '../receive.mjs'
import { recover } from '../recover.mjs'
import { openSession } from '../session.mjs'
import { Timeline, RATE } from '../timeline.mjs'

const guests = roster(
  '{"111111111111111111":"member1","222222222222222222":"member2","333333333333333333":"guest"}',
)
const speakers = guests.slice(0, 2)
// 20 ms of an 880 Hz synthetic sine, encoded with FFmpeg libopus at 24 kb/s.
const tone = Buffer.from(
  'eIJaUoGLz7yH5gJdGSPU3TKBHDtxxxVaWw8ea3tY+lwiuG5I1B4vuhZOav8m/Neh9q+XGTtOU8mQAiPV+1rVKvg353hx70zYpB8tICAtsFQ=',
  'base64',
)
const meta = { sequence: 1, ssrc: 12, timestamp: 240 }
const decoder = {
  decodeFrame: () => ({ channelData: [new Float32Array(960).fill(0.5)], errors: [], samplesDecoded: 960 }),
}
const at = (pcm, ms) => pcm.readInt16LE(ms * RATE * 2)

test('rejects invalid and ambiguous speaker labels', () => {
  assert.throws(() => roster('{"1":"First","2":"Second"}'))
  assert.throws(() => roster('{"111111111111111111":"First","222222222222222222":"first"}'))
  assert.throws(() => roster('{"111111111111111111":"a","222222222222222222":"b","333333333333333333":" B "}'))
  const configured = (count) =>
    JSON.stringify(
      Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i).padStart(18, '9'), 'handle' + i])),
    )
  assert.throws(() => roster(configured(0)))
  assert.equal(roster(configured(1)).length, 1)
  assert.equal(roster(configured(12)).length, 12)
  assert.throws(() => roster(configured(13)))
  assert.equal(sessionTitle('A\nB'), 'Studio session')
  assert.equal(sessionTitle('  Review '), 'Review')
})

test('only enrolled members can start a recording, but everyone in voice can be recorded', () => {
  const policy = controls('private', 'voice', guests)
  const visitor = '444444444444444444'
  const command = { guildId: 'private', channelId: 'voice', user: { id: speakers[0].discordId } }
  assert.ok(policy.allowed(command))
  assert.ok(!policy.allowed({ ...command, guildId: 'other' }))
  assert.ok(!policy.allowed({ ...command, channelId: 'other' }))
  assert.ok(!policy.allowed({ ...command, user: { id: visitor } }))
  const states = speakers.map((s) => ({ channelId: 'voice', id: s.discordId }))
  states.push(
    { channelId: 'voice', id: 'recorder' },
    { channelId: 'other', id: visitor },
    { channelId: 'voice', id: 'bot', member: { user: { bot: true } } },
  )
  const initial = policy.attendance(states, 'recorder')
  assert.deepEqual(initial, speakers)
  states.push({ channelId: 'voice', id: guests[2].discordId })
  assert.deepEqual(policy.attendance(states, 'recorder', initial), guests)
  states.push({ channelId: 'voice', id: visitor, member: { user: { username: 'visitor' } } })
  const all = [...guests, { discordId: visitor, name: 'visitor' }]
  assert.deepEqual(policy.attendance(states, 'recorder'), all)
  assert.deepEqual(policy.attendance(states, 'recorder', initial), all)
  assert.equal(policy.authorized(visitor), false)
})

test('guest names cannot take reserved labels and a rejoin keeps the original name', () => {
  const policy = controls('private', 'voice', speakers)
  const states = ['Member2', 'Member2', null, 'wrong\nlabel'].map((username, i) => ({
    channelId: 'voice',
    id: '44444444444444444' + i,
    member: username ? { user: { username } } : null,
  }))
  const people = policy.attendance(states, 'recorder')
  assert.deepEqual(
    people.map((s) => s.name),
    ['Member2 (guest 1)', 'Member2 (guest 2)', 'Guest 1', 'Guest 2'],
  )
  states[0].member.user.username = 'renamed'
  const returned = policy.attendance(
    [states[0], { channelId: 'voice', id: speakers[1].discordId }],
    'recorder',
    people,
  )
  assert.deepEqual(returned, [people[0], speakers[1]])
})

test('12 distinct tracks fit, including reconnects, and speaker 13 exceeds the session limit', () => {
  const policy = controls('private', 'voice', speakers)
  const states = Array.from({ length: 13 }, (_, i) => ({
    channelId: 'voice',
    id: String(100 + i).padEnd(18, '0'),
  }))
  const full = policy.attendance(states.slice(0, 12), 'recorder')
  assert.equal(full.length, 12)
  assert.deepEqual(policy.attendance([states[0]], 'recorder', full), [full[0]])
  assert.deepEqual(policy.attendance([], 'recorder', full), [])
  assert.equal(policy.attendance(states, 'recorder'), null)
  assert.equal(policy.attendance(states.slice(12), 'recorder', full), null)
})

test('RTP wrap, reordered packets, dropped packet, duplicate, overlap and chunk boundaries', () => {
  const a = new Timeline(decoder, 100)
  const b = new Timeline(decoder, 100)
  const push = (track, arrival, delta) =>
    track.push({
      arrival: arrival * RATE,
      timestamp: (0xfffffe00 + delta * RATE) >>> 0,
      ssrc: 77,
      opus: tone,
    })
  push(a, 10, 0)
  push(a, 60, 40)
  push(a, 63, 20)
  push(a, 64, 20)
  push(a, 95, 80)
  push(b, 38, 0)
  a.drain(100 * RATE)
  b.drain(100 * RATE)
  const first = a.take()
  const other = b.take()
  assert.equal(a.dropped, 1)
  for (const ms of [0, 9, 70, 89]) assert.equal(at(first, ms), 0)
  for (const ms of [10, 39, 51, 69, 90, 99]) assert.equal(at(first, ms), 16384)
  assert.equal(at(other, 37), 0)
  assert.equal(at(other, 39), 16384)
  const second = a.take()
  assert.equal(at(second, 9), 16384)
  assert.equal(at(second, 10), 0)
})

test('preserves lost time across silence, reconnect and SSRC reassignment', () => {
  const a = new Timeline(decoder, 2000)
  for (const [ms, ts, ssrc] of [
    [0, 0, 1],
    [1000, 20, 1],
    [1150, 40, 2],
    [1220, 60, 2],
  ]) {
    if (ms === 1220) a.resetClock()
    a.push({ arrival: ms * RATE, timestamp: ts * RATE, ssrc, opus: tone })
  }
  a.drain(2000 * RATE)
  const first = a.take()
  for (const ms of [22, 999, 1030, 1149, 1219]) assert.equal(at(first, ms), 0)
  for (const ms of [1, 1000, 1150, 1220]) assert.equal(at(first, ms), 16384)
})

test('the native DAVE dependency initializes without a Discord connection', () => {
  const session = new DAVESession(1, speakers[0].discordId, '444444444444444444', {})
  let initialized = false
  session.once('keyPackage', (data) => {
    initialized = data.length > 0
  })
  session.reinit()
  assert.ok(initialized)
})

async function checkVoicePacket(encryptionMode, nonceSize, encrypt) {
  const receiver = new VoiceReceiver({
    state: {
      status: 'ready',
      networking: {
        state: { code: 4, dave: { decrypt: (packet) => packet } },
      },
    },
  })
  const secretKey = randomBytes(32)
  receiver.connectionData = { encryptionMode, nonceBuffer: Buffer.alloc(nonceSize), secretKey }
  const observed = []
  const tracks = [{ speaker: speakers[0] }]
  let resets = 0
  const listener = listen(
    receiver,
    {
      tracks,
      addSpeaker: (speaker) =>
        tracks.push({
          speaker,
          timeline: {
            resetClock() {
              resets++
            },
          },
        }) - 1,
      packet: (...args) => observed.push(args),
    },
    assert.fail,
  )
  const header = Buffer.alloc(12)
  header[0] = 128
  header[1] = 120
  header.writeUInt16BE(meta.sequence, 2)
  header.writeUInt32BE(meta.timestamp, 4)
  header.writeUInt32BE(meta.ssrc, 8)
  const payload = encrypt(secretKey, Buffer.alloc(nonceSize), header)
  const packet = Buffer.concat([header, payload, Buffer.alloc(4)])
  receiver.ssrcMap.update({ audioSSRC: 12, userId: speakers[1].discordId })
  receiver.onUdpMessage(packet)
  listener.participants(speakers)
  listener.participants(speakers)
  receiver.onUdpMessage(packet)
  await setImmediate()
  assert.deepEqual(observed, [[1, tone, meta]])
  listener.participants(speakers.slice(0, 1))
  receiver.onUdpMessage(packet)
  await setImmediate()
  assert.equal(resets, 1)
  assert.equal(observed.length, 1)
  listener.participants(speakers)
  receiver.onUdpMessage(packet)
  await setImmediate()
  assert.equal(tracks.length, 2)
  assert.deepEqual(observed, [
    [1, tone, meta],
    [1, tone, meta],
  ])
  listener.close()
  await setImmediate()
  assert.equal(receiver.subscriptions.size, 0)
}

test('voice receiver picks up a late speaker and preserves AES-GCM RTP metadata across a rejoin', async () => {
  await checkVoicePacket('aead_aes256_gcm_rtpsize', 12, (key, nonce, header) => {
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    cipher.setAAD(header)
    return Buffer.concat([cipher.update(tone), cipher.final(), cipher.getAuthTag()])
  })
})

test('voice receiver loads its XChaCha20-Poly1305 provider and preserves RTP metadata', async () => {
  await checkVoicePacket('aead_xchacha20_poly1305_rtpsize', 24, (key, nonce, header) =>
    xchacha20poly1305(key, nonce, header).encrypt(tone),
  )
})

function pcm(path, max = 16 * 1024 * 1024) {
  return execFileSync(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-i', path, '-f', 's16le', 'pipe:1'], {
    maxBuffer: max,
    windowsHide: true,
  })
}

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'studiowick-recorder-test-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 2 }))
  return dir
}

test('one participant records a named FLAC and playable M4A, commits last and can recover the journal', async (t) => {
  const root = await sandbox(t)
  const solo = [speakers[1]]
  const order = []
  let ms = 0
  const session = await openSession({
    root,
    title: 'Solo check',
    speakers: solo,
    onFailure: assert.fail,
    clock: () => ms,
    upload: async (key) => order.push(key),
  })
  ms = 100
  session.packet(0, tone, meta)
  ms = 500
  const { manifest, missing, uploadFailed } = await session.stop((elapsed) => order.push(elapsed))
  assert.equal(missing || uploadFailed, false)
  const prefix = 'design-sessions/' + session.id + '/'
  assert.deepEqual(order, [
    prefix + 'chunks/0/0.flac',
    prefix + 'source/0.flac',
    prefix + 'audio.m4a',
    500,
    prefix + 'manifest.json',
  ])
  assert.deepEqual(manifest.speakers, [
    { ...solo[0], source: 'source/0.flac', chunks: [{ key: 'chunks/0/0.flac', startMs: 0, durationMs: 500 }] },
  ])
  const dir = join(root, session.id)
  for (const [key, samplesPerMs] of [
    ['source/0.flac', 48],
    ['chunks/0/0.flac', 16],
    ['audio.m4a', 48],
  ]) {
    const data = pcm(join(dir, key))
    if (key.endsWith('.flac')) assert.equal(data.length, ms * samplesPerMs * 2)
    assert.ok(data.subarray(100 * samplesPerMs * 2, 130 * samplesPerMs * 2).some(Boolean), key)
  }
  const recovered = await recover(dir, root)
  assert.equal(recovered.missing, false)
  assert.equal(recovered.manifest.recordedAt, manifest.recordedAt)
  assert.deepEqual(
    recovered.manifest.speakers.map(({ name, discordId }) => ({ name, discordId })),
    solo,
  )
  const restored = pcm(join(root, recovered.manifest.id, 'source/0.flac'))
  assert.ok(restored.equals(pcm(join(dir, 'source/0.flac')).subarray(0, restored.length)))
})

test('stopping a solo recording without a packet leaves no hidden cloud data or processing notice', async (t) => {
  const root = await sandbox(t)
  let ms = 0
  const uploads = []
  const session = await openSession({
    root,
    title: 'No voice',
    speakers: [speakers[0]],
    onFailure: assert.fail,
    clock: () => ms,
    upload: async (key) => uploads.push(key),
  })
  ms = 250
  const result = await session.stop(() => uploads.push('notice'))
  assert.equal(result.missing, true)
  assert.equal(result.uploadFailed, false)
  assert.deepEqual(uploads, [])
  await assert.rejects(recover(join(root, session.id), root), /Empty journals/)
})

test('initial silence is restored to the solo upload when the first voice packet arrives late', async (t) => {
  const root = await sandbox(t)
  let ms = 0
  const uploads = []
  const session = await openSession({
    root,
    title: 'Late voice',
    speakers: [speakers[0]],
    onFailure: assert.fail,
    clock: () => ms,
    upload: async (key) => uploads.push(key),
  })
  ms = 120510
  await session.tick()
  assert.deepEqual(uploads, [])
  session.packet(0, tone, meta)
  ms = 121000
  await session.stop()
  assert.deepEqual(
    uploads.map((k) => k.slice(k.indexOf(session.id) + session.id.length + 1)),
    ['chunks/0/0.flac', 'chunks/0/1.flac', 'source/0.flac', 'audio.m4a', 'manifest.json'],
  )
})

test('real Opus to FLAC and mixed AAC across 120 s with simultaneous tones and manifest committed last', async (t) => {
  const root = await sandbox(t)
  let ms = 0
  const uploads = []
  const session = await openSession({
    root,
    title: 'Synthetic',
    speakers,
    onFailure: assert.fail,
    clock: () => ms,
    upload: async (key) => {
      uploads.push(key)
    },
  })
  ms = 105
  session.packet(0, tone, meta)
  session.packet(1, tone, meta)
  ms = 119990
  session.packet(1, tone, { ...meta, timestamp: 50000 })
  ms = 120510
  await session.tick()
  assert.equal(uploads.length, 2)
  ms = 120840
  const { manifest, missing, uploadFailed } = await session.stop()
  assert.equal(missing || uploadFailed, false)
  const dir = join(root, session.id)
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')), manifest)
  assert.deepEqual(manifest.speakers[0].chunks, [
    { key: 'chunks/0/0.flac', startMs: 0, durationMs: 120000 },
    { key: 'chunks/0/1.flac', startMs: 120000, durationMs: 840 },
  ])
  assert.equal(uploads.length, 8)
  assert.equal(uploads.at(-1), 'design-sessions/' + session.id + '/manifest.json')
  assert.ok(uploads.every((k) => !k.includes('/raw/')))
  const a = pcm(join(dir, 'source/0.flac'))
  const b = pcm(join(dir, 'source/1.flac'))
  assert.equal(a.length, 120840 * 48 * 2)
  assert.equal(a.length, b.length)
  assert.ok(a.subarray(0, 105 * 96).every((x) => !x))
  assert.ok(a.subarray(105 * 96, 125 * 96).some(Boolean))
  assert.ok(b.subarray(120000 * 96, 120010 * 96).some(Boolean))
  assert.ok(a.subarray(0, 126 * 96).equals(b.subarray(0, 126 * 96)))
  assert.equal(pcm(join(dir, 'chunks/1/1.flac')).length, 840 * 16 * 2)
  assert.ok(
    pcm(join(dir, 'audio.m4a'))
      .subarray(105 * 96, 145 * 96)
      .some(Boolean),
  )
})

test('guest audio is present in the mix and all three journals recover in timestamp order', async (t) => {
  const root = await sandbox(t)
  let ms = 0
  const session = await openSession({
    root,
    title: 'Guest visit',
    speakers: guests,
    onFailure: assert.fail,
    clock: () => ms,
  })
  for (const [start, index] of [
    [100, 1],
    [100, 0],
    [400, 2],
    [800, 0],
    [800, 1],
    [800, 2],
  ]) {
    ms = start
    session.packet(index, tone, { sequence: start, ssrc: index + 1, timestamp: start * RATE })
  }
  ms = 920
  const { manifest, missing } = await session.stop()
  assert.ok(!missing)
  assert.deepEqual(
    manifest.speakers.map(({ discordId, name }) => ({ discordId, name })),
    guests,
  )
  const dir = join(root, session.id)
  const guestOnly = (pcmData) => pcmData.subarray(400 * 96, 430 * 96).some(Boolean)
  assert.equal(guestOnly(pcm(join(dir, 'source/0.flac'))), false)
  assert.equal(guestOnly(pcm(join(dir, 'source/1.flac'))), false)
  assert.ok(guestOnly(pcm(join(dir, 'source/2.flac'))))
  assert.ok(guestOnly(pcm(join(dir, 'audio.m4a'))))
  const recovered = await recover(dir, root)
  assert.deepEqual({ ...recovered.manifest, id: session.id }, manifest)
  for (const { source } of manifest.speakers) {
    assert.ok(pcm(join(dir, source)).equals(pcm(join(root, recovered.manifest.id, source))))
  }
})

test('a failed private status handoff cannot prevent or follow the manifest commit', async (t) => {
  const root = await sandbox(t)
  const order = []
  let ms = 0
  const session = await openSession({
    root,
    title: 'Private handoff',
    speakers,
    onFailure: assert.fail,
    clock: () => ms,
    upload: async (key) => order.push(key.split('/').at(-1)),
  })
  session.packet(0, tone, meta)
  session.packet(1, tone, meta)
  ms = 100
  const result = await session.stop(async (elapsed) => {
    order.push('notification ' + elapsed)
    throw Error('Status unavailable')
  })
  assert.deepEqual(order.slice(-3), ['audio.m4a', 'notification 100', 'manifest.json'])
  assert.equal(result.uploadFailed, false)
})

test('failed upload withholds manifest. Recovery keeps UTC and ignores incomplete tail in a new local session', async (t) => {
  const root = await sandbox(t)
  const uploads = []
  let ms = 0
  const session = await openSession({
    root,
    title: 'Offline',
    speakers,
    onFailure: assert.fail,
    clock: () => ms,
    upload: async (key) => {
      uploads.push(key)
      if (key.endsWith('chunks/0/0.flac')) throw new Error('Synthetic failure')
    },
  })
  ms = 200
  session.packet(0, tone, meta)
  ms = 240
  session.packet(1, tone, meta)
  ms = 360
  const original = await session.stop()
  assert.equal(original.uploadFailed, true)
  assert.equal(uploads.length, 1)
  assert.ok(!uploads.some((k) => k.endsWith('manifest.json')))
  const dir = join(root, session.id)
  await appendFile(join(dir, 'raw/0.opuslog'), Buffer.from([1, 2, 3]))
  const copy = await recover(dir, root)
  assert.notEqual(copy.manifest.id, session.id)
  assert.deepEqual({ ...copy.manifest, id: session.id }, original.manifest)
  for (const speaker of copy.manifest.speakers) {
    assert.ok(pcm(join(dir, speaker.source)).equals(pcm(join(root, copy.manifest.id, speaker.source))))
  }
})
