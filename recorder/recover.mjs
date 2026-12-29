import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { root, validateSpeakers } from './config.mjs'
import { LIMIT_MS, openSession } from './session.mjs'
import { CHUNK_MS, RATE } from './timeline.mjs'

// Journals consist of a 16-byte LE header followed by exactly one Opus frame.
// After a crash the last write can be partial. Keep all prior complete frames.
async function* packets(file) {
  let pending = Buffer.alloc(0)
  let last = 0
  for await (const block of createReadStream(file)) {
    pending = Buffer.concat([pending, block])
    while (pending.length >= 16) {
      const size = pending.readUInt16LE(14)
      if (pending.length < size + 16) break
      const arrival = pending.readUInt32LE(0)
      if (!size || arrival < last || arrival > LIMIT_MS * RATE) throw new Error('Invalid journal')
      yield {
        arrival,
        timestamp: pending.readUInt32LE(4),
        ssrc: pending.readUInt32LE(8),
        sequence: pending.readUInt16LE(12),
        opus: pending.subarray(16, 16 + size),
      }
      last = arrival
      pending = pending.subarray(16 + size)
    }
  }
}

export async function recover(dir, output) {
  const raw = join(dir, 'raw')
  const { title, recordedAt, speakers: saved } = JSON.parse(await readFile(join(raw, 'capture.json'), 'utf8'))
  const speakers = validateSpeakers(saved).map((speaker, i) => {
    const firstChunk = saved[i].firstChunk ?? 0 // older journals start every track at zero
    if (!Number.isInteger(firstChunk) || firstChunk < 0 || firstChunk * CHUNK_MS >= LIMIT_MS)
      throw new Error('Invalid journal offset')
    return { ...speaker, firstChunk }
  })
  const streams = speakers.map((_, i) => packets(join(raw, i + '.opuslog')))
  const next = await Promise.all(streams.map((s) => s.next()))
  if (next.every((entry) => entry.done)) throw new Error('Empty journals')
  let ms = 0
  const session = await openSession({
    root: output,
    title,
    speakers,
    replayAt: new Date(recordedAt).toISOString(),
    clock: () => ms,
    onFailure: () => {},
  })
  let tick = 0
  async function advance(target) {
    while (tick + 250 <= target) {
      ms = tick += 250
      await session.tick()
    }
    ms = target
  }
  while (next.some((entry) => !entry.done)) {
    const i = next.reduce(
      (first, entry, j) =>
        (entry.value?.arrival ?? Infinity) < (next[first].value?.arrival ?? Infinity) ? j : first,
      0,
    )
    const packet = next[i].value
    await advance(packet.arrival / RATE)
    session.packet(i, packet.opus, packet)
    next[i] = await streams[i].next()
  }
  // The last arrival may be a silent listener after the final packet. Give
  // every track a positive final chunk and allow the longest legal Opus frame.
  await advance(Math.max(ms, ...speakers.map((s) => s.firstChunk * CHUNK_MS)) + 120)
  return session.stop()
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const result = await recover(resolve(process.argv[2]), root)
    console.log('Recovered locally as ' + result.manifest.id + '. Review before publishing.')
  } catch {
    console.error('Recovery failed. Check the session directory, all speaker journals, disk space and FFmpeg.')
    process.exitCode = 1
  }
}
