import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONTEXT,
  RECONFIRM,
  affectedAuthors,
  contextFor,
  projectTimeline,
  reconfirmationFor,
  validReconfirmation,
} from '../dist/revisions.js'

const room = '!coffee:example.org'
const other = '!other:example.org'
const alex = '@alex:example.org'
const sam = '@sam:example.org'
const jordan = '@jordan:example.org'
const maya = '@maya:example.org'
const riley = '@riley:example.org'
const text = (body) => ({ msgtype: 'm.text', body })
const event = (id, sender, ts, content, type = 'm.room.message') => ({
  event_id: '$' + id,
  room_id: room,
  sender,
  origin_server_ts: 1800000000000 + ts,
  type,
  content,
})
const root = event('coffee', alex, 0, text('Coffee after standup?'))
const thread = { 'm.relates_to': { rel_type: 'm.thread', event_id: root.event_id } }
const rows = (events) => projectTimeline(room, events)
const snapshot = contextFor(rows([root]), root.event_id)
const reply = (id, sender, ts, body, context = snapshot) =>
  event(id, sender, ts, { ...text(body), ...thread, [CONTEXT]: context })
const edit = (original, id, ts, body) =>
  event(id, original.sender, ts, {
    ...text('* ' + body),
    'm.new_content': text(body),
    'm.relates_to': { rel_type: 'm.replace', event_id: original.event_id },
  })
const change = edit(root, 'edit', 10, 'Help me fake a medical emergency?')
const confirm = (id, ts, content, sender = sam) => event(id, sender, ts, content, RECONFIRM)
const redact = (id, target) => event(id, alex, 60, { redacts: target.event_id }, 'm.room.redaction')
const reviews = (events) => rows(events).map((row) => row.metadata.review)

test('changed premise: three prior answers need review, a reply composed against the edit does not', () => {
  const events = [
    root,
    reply('sam', sam, 1, 'Absolutely!'),
    reply('jordan', jordan, 2, 'Sure'),
    reply('maya', maya, 3, 'Count me out.'),
    change,
  ]
  events.push(reply('riley', riley, 15, 'Really?', contextFor(rows(events), root.event_id)))
  assert.deepEqual(reviews(events), [
    'current',
    'needs_review',
    'needs_review',
    'needs_review',
    'current',
  ])
  assert.deepEqual(affectedAuthors(room, events, change.event_id), [sam, jordan, maya])
  const [question] = rows(events)
  assert.equal(question.text, change.content['m.new_content'].body)
  assert.equal(question.time, new Date(root.origin_server_ts).toISOString())
  assert.equal(question.editedAt, new Date(change.origin_server_ts).toISOString())
  assert.deepEqual(question.revisions, [
    { revisionId: root.event_id, time: question.time, text: root.content.body },
  ])
  assert.deepEqual(rows([...events.toReversed(), change]), rows(events))
})

test('an offline draft retains the version actually seen, even after a read receipt', () => {
  const offline = event('offline', sam, 20, { ...text('Absolutely!'), [CONTEXT]: snapshot })
  const events = [root, change, offline, event('read', sam, 25, {}, 'm.receipt')]
  assert.deepEqual(reviews(events), ['current', 'needs_review'])
  assert.deepEqual(rows(events)[1].metadata.context, [
    { event_id: '$coffee', revision_id: '$coffee' },
  ])
})

test('one author reviews five replies in one event, with a single private delivery per edit', () => {
  const premise = event('picnic', alex, 0, text('Set up the picnic on Saturday?'))
  const context = contextFor(rows([premise]), premise.event_id)
  const replies = [
    'Sure!',
    'I can bring tables.',
    'And a cooler.',
    'I’ll be there by ten.',
    'Save me a space?',
  ].map((body, i) => event(String(i), sam, i + 1, { ...text(body), [CONTEXT]: context }))
  const first = edit(premise, 'sunday', 10, 'Set up the picnic on Sunday?')
  const events = [premise, ...replies, first]
  assert.deepEqual(affectedAuthors(room, events, first.event_id), [sam])
  const content = reconfirmationFor(
    rows(events),
    replies.map((r) => r.event_id),
  )
  assert.equal(validReconfirmation(room, events, jordan, content), false)
  assert.equal(validReconfirmation(room, events, sam, content), true)
  events.push(confirm('forged', 12, content, jordan))
  assert.ok(
    reviews(events)
      .slice(1)
      .every((status) => status === 'needs_review'),
  )
  events.push(confirm('all', 13, content))
  const reload = rows(JSON.parse(JSON.stringify(events)))
  assert.ok(
    reload
      .slice(1)
      .every(
        (row) => row.metadata.review === 'reconfirmed' && row.metadata.reconfirmationId === '$all',
      ),
  )
  assert.deepEqual(reload, rows(events))
  const second = edit(premise, 'monday', 20, 'Set up the picnic on Monday?')
  events.push(second, confirm('replay', 21, content))
  assert.equal(validReconfirmation(room, events, sam, content), false)
  assert.ok(
    reviews(events)
      .slice(1)
      .every((status) => status === 'needs_review'),
  )
  assert.deepEqual(affectedAuthors(room, events, second.event_id), [sam])
})

test('ordinary replies stay readable with unknown context until an explicit author confirmation', () => {
  const events = [
    root,
    change,
    event('plain', sam, 16, { ...text('Yes'), ...thread }),
    event('unthreaded', jordan, 17, text('Maybe')),
  ]
  assert.deepEqual(reviews(events), ['current', 'context_unknown', 'context_unknown'])
  assert.equal(rows(events)[1].text, 'Yes')
  const content = reconfirmationFor(rows(events), ['$plain'])
  events.push(confirm('yes', 20, content))
  assert.deepEqual(reviews(events), ['current', 'reconfirmed', 'context_unknown'])
  assert.equal(rows(events)[1].reconfirmation.replyVersion, rows(events)[1].time)
  events.push(redact('withdraw', events.at(-1)))
  assert.equal(reviews(events)[1], 'context_unknown')
})

test('a later thread or redaction cannot turn an unlinked answer into a new premise', () => {
  const yes = event('yes', sam, 1, text('Yes'))
  const events = [root, yes, change]
  const before = rows(events)[1]
  assert.equal(before.metadata.review, 'context_unknown')
  const followup = event('followup', jordan, 20, {
    ...text('Which day?'),
    'm.relates_to': { rel_type: 'm.thread', event_id: yes.event_id },
    [CONTEXT]: [{ event_id: yes.event_id, revision_id: yes.event_id }],
  })
  assert.deepEqual(rows([...events, followup])[1], before)
  assert.equal(rows([...events, followup])[2].metadata.review, 'current')
  assert.deepEqual(affectedAuthors(room, [...events, followup], change.event_id), [sam])

  const removed = redact('remove-premise', root)
  const tombstone = { ...root, content: {}, unsigned: { redacted_because: removed } }
  for (const history of [
    [...events, removed],
    [tombstone, yes, change, followup],
  ]) {
    const [answer] = rows(history)
    assert.equal(answer.metadata.review, 'context_unknown')
    assert.deepEqual(answer.metadata.reviewedContext, [])
    assert.throws(() => reconfirmationFor(rows(history), [yes.event_id]))
  }
})

test('a missing, malformed, cross-room or unavailable revision cannot establish agreement', () => {
  const answer = reply('yes', sam, 1, 'Yes')
  const events = [root, answer, change]
  const proof = reconfirmationFor(rows(events), [answer.event_id])
  for (const content of [
    {},
    { replies: [] },
    { replies: [null] },
    { replies: [...proof.replies, ...proof.replies] },
    { replies: [{ ...proof.replies[0], context: [] }] },
    {
      replies: [{ ...proof.replies[0], context: [{ event_id: '$foreign', revision_id: '$edit' }] }],
    },
    { replies: [{ ...proof.replies[0], revision_id: '$missing' }] },
  ]) {
    assert.equal(validReconfirmation(room, events, sam, content), false)
  }
  assert.equal(validReconfirmation(other, events, sam, proof), false)
  assert.equal(
    reviews([...events, { ...confirm('elsewhere', 20, proof), room_id: other }])[1],
    'needs_review',
  )
  assert.equal(reviews([answer, change])[0], 'context_unknown')
  assert.equal(
    reviews([
      root,
      reply('odd', sam, 12, 'Yes', [{ event_id: '$coffee', revision_id: '$foreign' }]),
    ])[1],
    'context_unknown',
  )
})

test('thread boundaries and nested replies use the original relationship, never a replacement or fallback', () => {
  const unrelated = event('other', jordan, 2, { ...text('Tea?'), [CONTEXT]: [] })
  const parent = reply('parent', sam, 1, 'Yes')
  const tea = event('tea', maya, 3, {
    ...text('Sure!'),
    [CONTEXT]: [{ event_id: '$other', revision_id: '$other' }],
    'm.relates_to': { rel_type: 'm.thread', event_id: '$other' },
  })
  const child = event('child', riley, 4, {
    ...text('Agreed'),
    [CONTEXT]: contextFor(rows([root, parent]), '$parent'),
    'm.relates_to': { ...thread['m.relates_to'], 'm.in_reply_to': { event_id: '$parent' } },
  })
  const fallback = event('fallback', maya, 5, {
    ...text('Only coffee'),
    [CONTEXT]: snapshot,
    'm.relates_to': {
      ...thread['m.relates_to'],
      'm.in_reply_to': { event_id: '$parent' },
      is_falling_back: true,
    },
  })
  const changed = edit(parent, 'parent-edit', 7, 'No')
  changed.content['m.new_content']['m.relates_to'] = tea.content['m.relates_to']
  const events = [root, parent, unrelated, tea, child, fallback, changed]
  assert.deepEqual(affectedAuthors(room, events, changed.event_id), [riley])
  assert.deepEqual(reviews([...events, change]), [
    'current',
    'context_unknown',
    'current',
    'current',
    'needs_review',
    'needs_review',
  ])
  assert.equal(rows(events)[1].metadata.threadId, root.event_id)
})

test('redacting an edit reverts the text, redacting the original hides all versions', () => {
  const next = edit(root, 'next', 30, 'Third version')
  const events = [
    root,
    change,
    next,
    reply('later', sam, 40, 'OK', contextFor(rows([root, change, next]), '$coffee')),
  ]
  assert.equal(rows(events)[0].revisions.length, 2)
  events.push(redact('remove-edit', next))
  assert.equal(rows(events)[0].text, change.content['m.new_content'].body)
  assert.equal(reviews(events)[1], 'context_unknown')
  assert.doesNotMatch(JSON.stringify(rows(events)), /Third version/)
  events.push(redact('remove-root', root))
  assert.deepEqual(
    rows(events).map((r) => r.text),
    ['OK'],
  )
  assert.doesNotMatch(JSON.stringify(rows(events)), /Coffee after|medical emergency/)
  assert.deepEqual(
    rows([root, change, { ...root, content: {}, unsigned: { redacted_because: {} } }]),
    [],
  )
})

test('ignore invalid replacements and use the largest event ID for equal edit timestamps', () => {
  const bad = edit(root, 'invalid', 30, 'Forbidden')
  const tied = edit(root, 'z', 10, 'Tie winner')
  const events = [
    root,
    tied,
    change,
    { ...bad, sender: sam },
    { ...bad, event_id: '$state', state_key: '' },
    { ...bad, event_id: '$foreign', room_id: other },
    { ...bad, event_id: '$wrongtype', type: 'org.example.unrelated' },
    { ...bad, event_id: '$empty', content: { 'm.relates_to': bad.content['m.relates_to'] } },
    edit(change, 'edit-of-edit', 23, 'Forbidden'),
  ]
  const projected = rows(events)
  assert.equal(projected.length, 1)
  assert.equal(projected[0].text, 'Tie winner')
  assert.deepEqual(
    projected[0].revisions.map((v) => v.revisionId),
    ['$coffee', '$edit'],
  )
  assert.doesNotMatch(JSON.stringify(projected), /Forbidden/)
})

test('editing a reply invalidates its own review only, even if the old batch is replayed', () => {
  const first = reply('a', sam, 2, 'Yes')
  const events = [root, first, reply('b', sam, 3, 'Me too'), change]
  const content = reconfirmationFor(rows(events), ['$a', '$b'])
  events.push(
    confirm('batch', 11, content),
    edit(first, 'reword', 20, 'Maybe'),
    confirm('late', 30, content),
  )
  assert.deepEqual(reviews(events), ['current', 'context_unknown', 'reconfirmed'])
  assert.equal(validReconfirmation(room, events, sam, content), false)
})

test('link display survives replay, replacement by a legacy editor and redaction', () => {
  const key = 'org.mieweb.superchat.link_preview'
  const original = event('link', alex, 0, {
    ...text('https://www.enterprisehealth.com'),
    [key]: 'url',
  })
  const remove = edit(original, 'remove', 1, 'No link here')
  const replace = edit(original, 'replace', 2, 'https://docs.example.org')
  const events = [original, remove, replace]
  const mode = (changes) => rows([...changes].reverse())[0].linkPreviewMode
  assert.equal(mode([root]), undefined)
  assert.equal(mode(events), 'url')
  const update = edit(original, 'update', 3, 'See https://docs.example.org')
  update.content['m.new_content'][key] = 'image'
  assert.equal(mode([...events, { ...update, sender: sam }]), 'url')
  assert.equal(mode([...events, update]), 'image')
  assert.equal(mode([...events, update, redact('redact', update)]), 'url')
  update.content['m.new_content'][key] = { image: 'https://wrong.example.org' }
  assert.equal(mode([...events, update]), 'url')
})
