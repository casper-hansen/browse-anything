// The live view's Host relay and the session hook, against a fake server socket. Run with `node --test tests/`.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { ActivityFeed, inputResponse, isBrowserTool, liveResponse, roundTrip } from '../live-relay.js'
import { SESSION_ARGUMENT, withSession } from '../session-scope.js'

const dir = mkdtempSync(join(tmpdir(), 'ba-relay-'))
after(() => rmSync(dir, { recursive: true, force: true }))

/** A fake live socket: records each connection's first line and answers with `reply(request, socket)`. */
async function fakeServer(name, reply) {
  const path = join(dir, name)
  const requests = []
  const server = createServer(socket => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      buffer += chunk
      const end = buffer.indexOf('\n')
      if (end < 0 || buffer === null) return
      const request = JSON.parse(buffer.slice(0, end))
      buffer = null
      requests.push(request)
      reply(request, socket)
    })
  })
  await new Promise(resolve => server.listen(path, resolve))
  after(() => server.close())
  return { path, requests }
}

/** Read Server-Sent Events from a response until `count` data events arrived. */
async function readEvents(response, count) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  const events = []
  while (events.length < count) {
    const { value, done } = await reader.read()
    if (done) break
    text += decoder.decode(value, { stream: true })
    let end
    while ((end = text.indexOf('\n\n')) >= 0) {
      const block = text.slice(0, end)
      text = text.slice(end + 2)
      const data = block.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6)).join('\n')
      if (data) events.push(JSON.parse(data))
    }
  }
  await reader.cancel()
  return events
}

test('live stream relays the server lines of one session as events', async () => {
  const { path, requests } = await fakeServer('live.sock', (_, socket) => {
    socket.write('{"type":"state","tabs":[],"current":-1}\n{"type":"fr')  // A line split across writes.
    setTimeout(() => socket.write('ame","data":"AA=="}\n'), 20)
  })
  const response = liveResponse(path, new Request('http://h/api/browse-anything/live?session=s%201'))
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  assert.match(response.headers.get('cache-control'), /no-transform/)
  const events = await readEvents(response, 2)
  assert.deepEqual(requests, [{ op: 'watch', session: 's 1' }])
  assert.deepEqual(events.map(e => e.type), ['state', 'frame'])
})

test('live stream reports a server that is not running', async () => {
  const response = liveResponse(join(dir, 'missing.sock'), new Request('http://h/api/browse-anything/live?session=s'))
  const [event] = await readEvents(response, 1)
  assert.equal(event.type, 'unavailable')
})

test('input is passed on in one request and answered', async () => {
  const { path, requests } = await fakeServer('input.sock', (_, socket) => socket.end('{"ok":true}\n'))
  const response = await inputResponse(path, new Request('http://h/api/browse-anything/input', {
    method: 'POST', body: JSON.stringify({ session: 's', events: [{ kind: 'text', text: 'hi' }] }),
  }))
  assert.deepEqual(await response.json(), { ok: true })
  assert.deepEqual(requests, [{ op: 'input', session: 's', events: [{ kind: 'text', text: 'hi' }] }])
  const bad = await inputResponse(path, new Request('http://h/x', { method: 'POST', body: 'not json' }))
  assert.equal(bad.status, 400)
  assert.equal((await roundTrip(join(dir, 'missing.sock'), {})).ok, false)
})

test('activity feed greets with its settings, then reports browser tool calls', async () => {
  const feed = new ActivityFeed({ autoOpen: false })
  const response = feed.response(new Request('http://h/api/browse-anything/activity'))
  const events = readEvents(response, 2)
  await new Promise(resolve => setTimeout(resolve, 10))
  feed.publish('s1', 'mcp__browser__browser_navigate')
  assert.deepEqual(await events, [
    { type: 'hello', autoOpen: false },
    { type: 'activity', session: 's1', tool: 'mcp__browser__browser_navigate' },
  ])
  assert.ok(isBrowserTool('mcp__browser__browser_click') && isBrowserTool('browser_tabs'))
  assert.ok(!isBrowserTool('mcp__browser__browse') && !isBrowserTool('mcp__other__fetch'))
})

test('withSession adds the session, and tells onCall without letting it break the call', async () => {
  const calls = []
  const definition = withSession({ name: 'mcp__browser__browser_navigate', execute: args => args }, (session, tool) => {
    calls.push([session, tool])
    throw new Error('ignored')
  })
  assert.deepEqual(await definition.execute({ url: 'x' }, { agent: { id: 's1' } }), { url: 'x', [SESSION_ARGUMENT]: 's1' })
  assert.deepEqual(calls, [['s1', 'mcp__browser__browser_navigate']])
  assert.deepEqual(await definition.execute({ url: 'x' }, {}), { url: 'x' })
  assert.equal(calls.length, 1)
})
