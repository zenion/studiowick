// Discord uses independent 48 kHz RTP clocks. Anchor each one to the same
// monotonic session clock. Don't concatenate talk spurts or count packets.
export const RATE = 48
export const CHUNK_MS = 120_000
export const JITTER_MS = 500

export class Timeline {
  pending = []
  base = 0
  previousStart = -1
  cursor = 0
  dropped = 0
  buffers = new Map()

  constructor(decoder, chunkMs = CHUNK_MS) {
    this.decoder = decoder
    this.size = chunkMs * RATE
  }

  push({ arrival, timestamp, ssrc, opus }) {
    const previous = this.last
    const delta = previous ? (timestamp - previous.timestamp) | 0 : 0 // includes uint32 wrap
    let start = arrival
    if (previous && previous.ssrc === ssrc) {
      const projected = previous.start + delta
      // A late packet from the same stream must not restart a talk spurt.
      // Only advance the clock anchor on newer media.
      if (delta <= 0 && delta >= -5000 * RATE) {
        if (projected < arrival - JITTER_MS * RATE) {
          this.dropped++
          return
        }
        start = projected
      } else if (Math.abs(projected - arrival) <= 200 * RATE) start = projected
    }
    if (!previous || start > previous.start) this.last = { start, ssrc, timestamp }
    this.pending.push({ start, opus })
  }

  resetClock() {
    this.last = undefined
  }

  // Decode in RTP order after the reorder window. Buffer only the unsealed
  // PCM blocks. Untouched ranges (DTX, packet loss, outages) remain zero.
  drain(until) {
    this.pending.sort((a, b) => a.start - b.start)
    let consumed = 0
    for (const { start, opus } of this.pending) {
      if (start >= until) break
      consumed++
      if (start < this.base || start <= this.previousStart) {
        this.dropped++
        continue
      }
      this.previousStart = start
      const frame = this.decoder.decodeFrame(opus)
      if (frame.errors.length || !frame.samplesDecoded) {
        this.dropped++
        continue
      }
      const channel = frame.channelData[0]
      for (let i = Math.max(0, this.cursor - start); i < channel.length;) {
        const position = start + i
        const index = Math.floor(position / this.size)
        const offset = position % this.size
        if (!this.buffers.has(index)) this.buffers.set(index, Buffer.alloc(this.size * 2))
        const buffer = this.buffers.get(index)
        const end = Math.min(channel.length, i + this.size - offset)
        for (let j = offset; i < end; i++, j++) {
          const sample = Math.round(channel[i] * 32768)
          buffer.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), j * 2)
        }
      }
      this.cursor = Math.max(this.cursor, start + channel.length)
    }
    this.pending.splice(0, consumed)
  }

  take(samples = this.size) {
    const index = Math.floor(this.base / this.size)
    const buffer = this.buffers.get(index) ?? Buffer.alloc(samples * 2)
    this.buffers.delete(index)
    this.base += samples
    return buffer.subarray(0, samples * 2)
  }
}
