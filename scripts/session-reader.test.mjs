import test from 'node:test'
import assert from 'node:assert/strict'
import {
  excerpt,
  fullText,
  groupSessions,
  readerView,
  sessionStates,
  sources,
  sourcePreview,
  time,
  topicGroups,
} from '../ui/session-reader.ts'

test('search groups ranked hits per session, keeps older matches and includes local speaker or date matches', () => {
  const recent = { id: 'recent' }
  const matches = { id: 'matched' }
  const hidden = { id: 'deleting', deleting: true }
  const cue = { id: 'matched', kind: 'transcript' }
  const summary = { id: 'matched', kind: 'summary' }
  const older = { id: 'older', kind: 'session' }
  const hits = [cue, older, { id: 'matched', kind: 'session' }, { ...hidden, kind: 'note' }, summary]
  assert.deepEqual(
    groupSessions([recent, hidden, matches], hits, (s) => s === recent),
    [
      { id: 'matched', session: matches, entries: [cue, summary] },
      { id: 'older', session: undefined, entries: [older] },
      { id: 'recent', session: recent, entries: [] },
    ],
  )
  assert.deepEqual(
    groupSessions([hidden], hits.slice(3, 4), () => true),
    [{ id: 'deleting', session: hidden, entries: [] }],
  )
})

test('result timestamps match transcript playback for short and multi-hour recordings', () => {
  assert.equal(time(0), '00:00')
  assert.equal(time(61_999), '01:01')
  assert.equal(time(7_201_000), '2:00:01')
})

test('the transcript can be downloaded during summarization and after a summary failure', () => {
  const states = Object.keys(sessionStates)
  assert.deepEqual(
    states.filter((key) => sessionStates[key].pending),
    ['processing', 'summarizing'],
  )
  assert.deepEqual(
    states.filter((key) => sessionStates[key].label === 'Ready'),
    ['ready'],
  )
  for (const key of ['summarizing', 'transcribed', 'summary_failed', 'no_speech', 'ready']) {
    assert.equal(sessionStates[key].transcript, true)
  }
  for (const key of ['processing', 'prepared', 'failed']) assert.equal(sessionStates[key].transcript, false)
  assert.equal(new Set(states.map((key) => sessionStates[key].label)).size, states.length)
})

test('summary completion upgrades an idle view and preserves a chosen transcript or review', () => {
  const pending = { items: [] }
  const done = { summary: { overview: 'Ready' }, items: [{ id: 'one' }] }
  assert.equal(readerView(pending), 'Transcript')
  assert.equal(readerView(done), 'Summary')
  assert.equal(readerView(done, 'Transcript'), 'Transcript')
  assert.equal(readerView(done, 'For review'), 'For review')
  assert.equal(readerView({ summary: done.summary, items: [] }, 'For review'), 'For review')
  assert.equal(readerView(pending, 'For review'), 'Transcript')
  assert.equal(readerView({ items: done.items }), 'For review')
  assert.equal(readerView(pending, 'Summary'), 'Transcript')
})

const cues = [0, 1000, 21000, 22000, 22000, 23000, 24000, 25000, 47000].map((startMs, i) => ({
  startMs,
  endMs: startMs + 900,
  id: 'cue-' + i,
  speaker: i % 2 ? 'B' : 'A',
  text: 'Line ' + i,
}))

test('chapter and item links preserve overlapping speakers and remove repeats', () => {
  const index = new Map(cues.map((cue) => [cue.id, cue]))
  assert.deepEqual(sources(['cue-5', 'cue-3', 'missing', 'cue-4', 'cue-3'], index), cues.slice(3, 6))
})
test('long timestamp lists retain separate discussions and the currently selected cue', () => {
  const short = cues.slice(1, 6)
  assert.deepEqual(sourcePreview(short), short)
  assert.deepEqual(sourcePreview(cues, cues[4]), [cues[0], cues[2], cues[4], cues[8]])
  assert.equal(cues.length, 9)
})

test('excerpt centers the chosen speaker with at most two adjacent cues on either side', () => {
  assert.deepEqual(excerpt(cues, cues[4]), cues.slice(2, 7))
  assert.deepEqual(excerpt(cues, cues[2]), cues.slice(2, 5))
  assert.deepEqual(excerpt(cues, cues[8]), [cues[8]])
  assert.deepEqual(excerpt(cues, cues[0]), cues.slice(0, 2))
})
test('full text includes every section verbatim with no reviewer annotations or markup', () => {
  const summary = {
    origin: 'generated',
    overview: 'Hello',
    sections: [
      { title: 'One', body: 'First.\n\nSecond.', cueIds: ['cue-4'] },
      { title: 'Two', body: 'Last.', cueIds: ['cue-5'] },
    ],
  }
  assert.equal(fullText(summary), 'Hello\n\nOne\n\nFirst.\n\nSecond.\n\nTwo\n\nLast.')
  assert.deepEqual(topicGroups(summary), [{ category: '', topics: [0, 1] }])
})

test('topic drilldown reunites recurring categories and preserves all takeaways and detailed passages', () => {
  const summary = {
    overview: 'Event planning',
    sections: [
      {
        category: 'Schedule',
        title: 'Guests',
        takeaway: 'Invite guests.',
        body: 'Full story.',
        cueIds: ['cue-8'],
      },
      {
        category: 'Budget',
        title: 'Printing',
        takeaway: 'Choose thicker paper.',
        body: 'A useful distinction.',
        cueIds: ['cue-3'],
      },
      {
        category: 'Schedule',
        title: 'Speakers',
        takeaway: 'Keep both speakers.',
        body: 'Compare both.',
        cueIds: ['cue-0'],
      },
    ],
  }
  assert.deepEqual(topicGroups(summary), [
    { category: 'Schedule', topics: [0, 2] },
    { category: 'Budget', topics: [1] },
  ])
  assert.equal(
    fullText(summary),
    'Event planning\n\nSchedule\n\nGuests\n\nInvite guests.\n\nFull story.\n\nSpeakers\n\nKeep both speakers.\n\nCompare both.\n\nBudget\n\nPrinting\n\nChoose thicker paper.\n\nA useful distinction.',
  )
})
