import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SessionFiles } from './design-sessions.ts'
import { identify, manifestSchema } from './session-core.ts'
import { sessionRows } from './session-search.ts'

const manifest = identify(
  manifestSchema.parse({
    version: 1,
    id: 'review-trial',
    title: 'Editor usability',
    recordedAt: '2026-12-16T08:00:00+08:00',
    durationMs: 10000,
    speakers: ['sample-editor', 'visitor'].map((name, i) => ({
      name,
      discordId: '123456789' + i,
      source: 'source/' + i + '.flac',
      chunks: [{ key: 'chunks/' + i + '/0.flac', startMs: 0, durationMs: 10000 }],
    })),
  }),
  { '1234567890': { name: 'Ari', login: 'editor-one', id: '987654321' } },
)
const cues = [
  { id: 's0p0c0', speaker: 'Ari', startMs: 0, endMs: 2000, text: 'The screen is empty.' },
  { id: 's1p0c0', speaker: 'visitor', startMs: 5500, endMs: 7800, text: 'Display a sample page.' },
]
const summary = {
  origin: 'generated',
  overview: 'A blank page needs a hint.',
  sections: [{ title: 'Templates', body: 'Offer an example.\n\nTrack the cost.', cueIds: ['s1p0c0', 's0p0c0'] }],
}
const item = {
  id: 'item-3',
  title: 'Add a template',
  detail: 'Compare writing times.',
  kind: 'Action',
  area: 'Editor',
  cueIds: ['s0p0c0'],
}

function fixture() {
  const data = new Map<string, string>([['transcript.json', JSON.stringify(cues)]])
  const reads: string[] = []
  const files: SessionFiles = {
    async head() {
      assert.fail('The caller has already selected the phase and approval marker.')
    },
    async get(key) {
      assert.ok(key.startsWith('design-sessions/review-trial/'))
      const name = key.slice('design-sessions/review-trial/'.length)
      reads.push(name)
      const text = data.get(name)
      return text === undefined ? null : { body: new Response(text).body!, text: async () => text }
    },
  }
  return { files, data, reads }
}

test('metadata is searchable before transcription and each cue carries its own speaker aliases', async () => {
  const { files, reads } = fixture()
  const [session] = await sessionRows(files, manifest, 'audio')
  assert.deepEqual(reads, [])
  assert.equal(session.kind, 'session')
  assert.match(session.body, /December 16, 2026.*Ari, visitor/)
  assert.match(session.keywords!, /review-trial 2026-12-16 Ari sample-editor editor-one visitor/)
  const rows = await sessionRows(files, manifest, 'transcript')
  assert.deepEqual(reads, ['transcript.json'])
  assert.deepEqual(rows[0], session)
  assert.doesNotMatch(JSON.stringify(rows), /123456789|987654321|\.flac/)
  for (const [i, cue] of cues.entries()) {
    const row = rows[i + 1]
    assert.equal(row.kind, 'transcript')
    assert.equal(row.id, manifest.id)
    assert.equal(row.title, manifest.title)
    assert.equal(row.body, cue.text)
    assert.deepEqual(row.meta, {
      recordedAt: '2026-12-16T00:00:00.000Z',
      speaker: cue.speaker,
      aliases: i === 0 ? ['Ari', 'sample-editor', 'editor-one'] : ['visitor'],
      cueId: cue.id,
      startMs: cue.startMs,
    })
  }
  assert.doesNotMatch(JSON.stringify(rows[2]), /Ari|sample-editor|editor-one/)
})

test('only the selected narrative and recommendations are indexed with their original playback citations', async () => {
  const { files, data, reads } = fixture()
  data.set('summary.json', JSON.stringify([{ ...item, title: 'Old item' }]))
  data.set('narrative.json', JSON.stringify({ ...summary, origin: 'manual', overview: 'Original overview' }))
  data.set('generated.json', JSON.stringify({ summary, items: [{ ...item, id: 'generated-1', note: 'private' }] }))
  const original = await sessionRows(files, manifest, 'summary')
  assert.deepEqual(reads, ['transcript.json', 'summary.json', 'narrative.json'])
  assert.equal(original[3].body, 'Original overview')
  assert.equal(original.at(-1)?.meta?.itemId, 'item-3')
  reads.length = 0
  const approved = await sessionRows(files, manifest, 'summary', 'generated.json')
  assert.deepEqual(reads, ['transcript.json', 'generated.json'])
  assert.doesNotMatch(JSON.stringify(approved), /Old item|Original overview|item-3|private/)
  const [overview, chapter, recommendation] = approved.slice(3)
  assert.equal(overview.kind, 'summary')
  assert.equal(overview.body, summary.overview)
  assert.equal(overview.meta?.cueId, undefined)
  assert.equal(chapter.heading, summary.sections[0].title)
  assert.equal(chapter.body, summary.sections[0].body)
  assert.equal(chapter.meta?.cueId, 's1p0c0')
  assert.equal(chapter.meta?.startMs, 5500)
  assert.equal(chapter.meta?.speaker, undefined)
  assert.equal(recommendation.kind, 'review')
  assert.equal(recommendation.heading, item.title)
  assert.equal(recommendation.body, item.detail)
  assert.equal(recommendation.keywords, 'Editor Action')
  assert.equal(recommendation.meta?.itemId, 'generated-1')
  assert.equal(recommendation.meta?.startMs, 0)
  assert.equal(recommendation.meta?.cueId, 's0p0c0')
})

test('incomplete legacy narratives leave the transcript and original recommendations available', async () => {
  const { files, data } = fixture()
  data.set('summary.json', JSON.stringify([item]))
  for (const text of [
    '{',
    JSON.stringify({ ...summary, sections: [{ ...summary.sections[0], cueIds: ['lost'] }] }),
  ]) {
    data.set('narrative.json', text)
    const rows = await sessionRows(files, manifest, 'summary')
    assert.deepEqual(
      rows.map((r) => r.kind),
      ['session', 'transcript', 'transcript', 'review'],
    )
  }
})

test('missing required files are retryable and an approved summary never falls back to an old version', async () => {
  const { files, data } = fixture()
  await assert.rejects(sessionRows(files, manifest, 'summary'))
  data.set('summary.json', JSON.stringify({ summary, items: [] }))
  assert.equal((await sessionRows(files, manifest, 'summary')).at(-1)?.heading, 'Templates')
  await assert.rejects(sessionRows(files, manifest, 'summary', 'generated.json'))
  data.delete('transcript.json')
  await assert.rejects(sessionRows(files, manifest, 'transcript'))
})
