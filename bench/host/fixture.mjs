import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

export const terms = ['deployment', 'rollback', 'context', 'migration', 'memory',
  'database', 'timeout', 'ticket', 'release', 'authentication']
export const sessionId = n => 'session-' + String(n).padStart(5, '0')
export const workspaceTitle = n => 'workspace-0' + n % 10
const textBlock = text => [{ type: 'text', text }]
const user = (id, text) => ({ id, role: 'user', content: textBlock(text), source: { kind: 'user' } })

// M4's flat tool rows cannot be replayed as a Harness log. Eight two-step
// turns (11 events each) and two single-step turns (6 each) give 100 events.
export function history(n) {
  const events = []
  function add(type, data, surface = false) {
    const seq = events.length
    const time = Date.UTC(2026, 0, 1) + (seq * 1000 + n) * 1000
    events.push({ type, data, time, seq, ...(surface ? { surfaceOp: 'append' } : {}) })
  }
  for (let turn = 1; turn <= 10; turn++) {
    const id = sessionId(n) + '-' + turn
    const term = terms[turn - 1]
    const source = { kind: 'model', provider: 'fixture', model: 'fixture' }
    const assistant = (step, content) => add('assistant/message', {
      turn, step, stream: [], message: { id: id + '-reply-' + step, role: 'assistant', content, source },
    }, true)
    add('turn/start', { turn })
    add('user/message', user(id, 'Review the ' + term + ' policy for ' + id + '.'), true)
    let step = 1
    add('step/start', { turn, step })
    if (turn <= 8) {
      const call = { name: 'lookup', arguments: JSON.stringify({ id }) }
      const callId = 'call-' + id
      assistant(step, [{ type: 'tool-call', id: callId, ...call }])
      add('tool/call', { turn, step, callId, ...call })
      add('tool/result', { turn, step, message: {
        id: id + '-result', role: 'tool', toolCallId: callId, source: { kind: 'tool', callId },
        content: textBlock('toolonly ' + id),
      } }, true)
      add('step/end', { turn, step })
      step++
      add('step/start', { turn, step })
    }
    assistant(step, textBlock('Decision receipt' + n + 'x' + turn + ' for ' + id + '.'))
    add('step/end', { turn, step })
    add('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return events
}

export function addition(n) {
  const id = sessionId(n) + '-append'
  return { type: 'user/message', seq: 100, time: Date.UTC(2026, 1, 1) + n * 1000,
    surfaceOp: 'append', data: user(id, 'Reconcile the deployment for ' + id + '.') }
}

// The wide append changes every session. Follow it with the same volume
// concentrated in only ten sessions so untouched histories are observable.
export function localized(n, offset) {
  const id = sessionId(n) + '-local-' + offset
  return { type: 'user/message', seq: 101 + offset, time: Date.UTC(2026, 2, 1) + offset * 1000 + n,
    surfaceOp: 'append', data: user(id, 'Localized change for ' + id + '.') }
}

export function fixtureHash(sessions) {
  const hash = createHash('sha256')
  for (let n = 0; n < sessions; n++) hash.update(JSON.stringify(history(n)) + '\n')
  return hash.digest('hex')
}

export function restartQuery(i) {
  return { workspace: i % 10, kind: 'frequent', query: terms[Math.floor(i / 2) % terms.length] }
}

export function warmQueries() {
  const queries = []
  for (let i = 0; i < 20; i++) {
    const frequent = restartQuery(i)
    const { workspace } = frequent
    queries.push(
      frequent,
      { workspace, kind: 'rare', query: 'receipt' + workspace + 'x' + (Math.floor(i / 2) + 1) },
      // Negative controls include text in the wrong workspace and tool-only text.
      { workspace, kind: 'miss', query: i === 1 ? 'toolonly' : i < 10
        ? 'receipt' + ((workspace + 1) % 10) + 'x' + (i + 1) : 'missing-term-' + i },
    )
  }
  return queries
}

// Compare the ordered, visible fields across independent profiles. References
// are per Web session and cannot be reused or compared after restart.
function cardDigest(rows) {
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex')
}

export function verifyCards(cards, sessions, { workspace, query }) {
  const turn = terms.indexOf(query) + 1
  assert.ok(turn > 0)
  assert.equal(cards.length, Math.min(12, sessions / 10))
  assert.equal(new Set(cards.map(card => card.id)).size, cards.length)
  for (const { id, text } of cards) {
    assert.match(id, /^session-\d{5}$/)
    const n = Number(id.slice(8))
    assert.ok(n < sessions)
    assert.equal(n % 10, workspace)
    assert.equal(text, 'Review the ' + query + ' policy for ' + id + '-' + turn + '.')
  }
  return cardDigest(cards.map(({ id, text }) => [id, text]))
}

export function verifyPage(page, sessions, { workspace, kind, query }) {
  assert.equal(page.coverage, undefined, 'Full-text search must not silently fall back to scanning')
  const count = kind === 'miss' ? 0 : ['rare', 'localized'].includes(kind) ? 1 : Math.min(12, sessions / 10)
  assert.equal(page.items.length, count, 'Unexpected ' + kind + ' page size')
  assert.equal(new Set(page.items.map(item => item.sessionId)).size, count)
  for (const item of page.items) {
    const n = Number(item.sessionId.slice(8))
    assert.ok(n >= 0 && n < sessions && item.sessionId === sessionId(n))
    assert.equal(n % 10, workspace)
    let row
    if (kind === 'localized') {
      assert.ok(n < 10 && item.eventSeq >= 101 && item.eventSeq < 101 + sessions / 10)
      row = localized(n, item.eventSeq - 101)
    } else {
      row = kind === 'append' ? addition(n) : history(n)[item.eventSeq]
    }
    assert.ok(row && row.seq === item.eventSeq, 'No matching source sequence')
    assert.ok(['user/message', 'assistant/message'].includes(row.type))
    assert.equal(item.eventTime, new Date(row.time).toISOString())
    assert.equal(item.snippet, (row.data.message ?? row.data).content[0].text)
    assert.ok(item.source)
    assert.ok(item.snippet.toLowerCase().includes(query))
  }
  return cardDigest(page.items.map(({ sessionId, snippet }) => [sessionId, snippet]))
}
