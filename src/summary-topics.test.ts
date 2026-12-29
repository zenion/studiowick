import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkedNarrative, parseSummary, summarize, type SummaryResponse } from './session-core.ts'

const cues = [
  { id: 's0p0c0', speaker: 'Ari', text: 'Let guests read the draft.', startMs: 0, endMs: 1000 },
  { id: 's1p1c0', speaker: 'Jo', text: 'I agree, guests can read it.', startMs: 120000, endMs: 122000 },
]
const cueIds = cues.map((cue) => cue.id)
const topic = {
  category: 'Access and roles',
  title: 'Guest access',
  takeaway: 'Guests can read drafts.',
  body: 'Ari suggests opening drafts to guests.\n\nJo agrees.',
  cueIds,
}
const summary = { overview: 'Guests can read drafts.', sections: [topic] }
const decision = {
  kind: 'Session decision',
  title: 'Allow guest access',
  detail: 'Show drafts to invited readers.',
  area: topic.category,
  cueIds,
}
function response(draft: unknown): SummaryResponse {
  return { model: 'simulation', status: 'completed', text: JSON.stringify(draft), usage: null }
}

test('new summary requests require grouped takeaways, rich detail and a selective review schema', async (t) => {
  const mic = { ...cues[0], text: 'Check, one two.' }
  const check = {
    overview: 'Microphone check.',
    sections: [
      {
        category: 'Recording',
        title: 'Mic check',
        takeaway: 'The microphone works.',
        body: 'Ari counted to two.',
        cueIds: [mic.id],
      },
    ],
  }
  const mock = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({
      status: 'completed',
      output: [{ content: [{ type: 'output_text', text: JSON.stringify({ summary: check, items: [] }) }] }],
    }),
  )
  assert.equal(await summarize([], 'test'), undefined)
  assert.equal(mock.mock.callCount(), 0)
  assert.deepEqual(await summarize([mic], 'test'), { summary: { ...check, origin: 'generated' }, items: [] })
  const request = JSON.parse(String(mock.mock.calls[0].arguments[1]?.body))
  const fields = request.text.format.schema.properties
  assert.equal(request.store, false)
  assert.equal(request.text.format.strict, true)
  assert.deepEqual(fields.summary.properties.sections.items.required.sort(), [
    'body',
    'category',
    'cueIds',
    'takeaway',
    'title',
  ])
  assert.deepEqual(fields.items.items.properties.kind.enum, ['Session decision', 'Action', 'Open question'])
  assert.match(request.instructions, /never chronologically/)
  assert.match(request.instructions, /at most 5 items across the session/)
  assert.match(request.instructions, /mic check.*empty items array/)
})

test('topic replay keeps detailed paragraphs and canonicalizes category labels without changing old item IDs', () => {
  const second = {
    ...topic,
    category: ' access  and Roles ',
    title: 'Group size',
    takeaway: ' Team\nsize is open. ',
  }
  const draft = {
    summary: { ...summary, sections: [topic, second] },
    items: [{ ...decision, area: ' ACCESS AND ROLES ' }],
  }
  for (const prefix of ['topic', 'item', 'generated'] as const) {
    const parsed = parseSummary(cues, response(draft), prefix)
    assert.deepEqual(parsed.summary.sections[0], topic)
    assert.equal(parsed.summary.sections[1].takeaway, 'Team size is open.')
    assert.equal(parsed.summary.sections[1].category, topic.category)
    assert.deepEqual(parsed.items, [{ ...decision, id: prefix + '-1' }])
    assert.deepEqual(checkedNarrative(parsed.summary, new Set(cueIds)), parsed.summary)
  }
})

test('weak, duplicate and unsupported recommendations stay out of the shortlist even for oversized responses', () => {
  const items = [
    ...['Context', 'Proposal', 'Rejected'].map((kind) => ({ ...decision, kind })),
    { ...decision, area: 'Absent' },
    { ...decision, cueIds: [cues[0].id, cues[0].id] },
    { ...decision, detail: ' ' },
    { ...decision, title: 'x'.repeat(101) },
    { ...decision, detail: 'x'.repeat(301) },
    decision,
    { ...decision, title: 'Allow GUEST access!' },
    ...Array.from({ length: 63 }, (_, i) => ({ ...decision, kind: 'Action', title: 'Test ' + i })),
  ]
  const result = parseSummary(cues, response({ summary, items }), 'topic')
  assert.deepEqual(result.summary.sections, [topic])
  assert.deepEqual(result.items[0], { ...decision, id: 'topic-1' })
  assert.deepEqual(
    result.items.map((item) => item.title),
    ['Allow guest access', 'Test 0', 'Test 1', 'Test 2', 'Test 3'],
  )
  const solo = { ...summary, sections: [{ ...topic, cueIds: [cues[0].id] }] }
  const oneSpeaker = parseSummary(
    [cues[0]],
    response({ summary: solo, items: [{ ...decision, cueIds: [cues[0].id] }] }),
    'topic',
  )
  assert.deepEqual(oneSpeaker.items, [])
})

test('every generated summary must include topic categories and takeaways', () => {
  const chapter = { title: topic.title, body: topic.body, cueIds }
  const legacy = response({
    summary: { overview: summary.overview, sections: [chapter] },
    items: Array(63).fill({ ...decision, kind: 'Context' }),
  })
  for (const prefix of ['topic', 'generated', 'item'] as const)
    assert.throws(() => parseSummary(cues, legacy, prefix))
  for (const sections of [[chapter, topic], [{ ...topic, category: ' ' }], [{ ...topic, takeaway: '' }]]) {
    assert.throws(() => parseSummary(cues, response({ summary: { ...summary, sections }, items: [] }), 'topic'))
  }
})

test('invalid citations fail closed even on a review item that would otherwise be dropped', () => {
  const broken = { ...topic, cueIds: ['missing'] }
  const weak = { ...decision, kind: 'Context', cueIds: ['missing'] }
  for (const draft of [
    { summary, items: [weak] },
    { summary: { ...summary, sections: [broken] }, items: [] },
  ]) {
    assert.throws(() => parseSummary(cues, response(draft), 'topic'), /unknown cue/)
  }
})
