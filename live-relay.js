// The live view's Host half: relay the Python server's live socket to the Web GUI.
//
// The server streams a DSH session's current tab and takes the user's input over a Unix socket (see
// src/browse_anything/live.py). Browsers cannot reach that socket, so these routes carry it over DSH's own `/api`
// channel, which applies DSH's Host/Origin checks and browser authentication and admits only the owner: nobody who
// can merely reach the GUI's port can watch or drive the browser. Only Node built-ins are imported, so the relay can
// be tested on its own.

import { createConnection } from 'node:net'

export const LIVE_PATH = '/api/browse-anything/live'
export const INPUT_PATH = '/api/browse-anything/input'
export const ACTIVITY_PATH = '/api/browse-anything/activity'

const HEARTBEAT_MS = 15_000 // Keeps proxies between the browser and DSH from closing an idle stream.
const RETRY_MS = 2_000 // How soon EventSource reconnects after a stream ends, e.g. while the server restarts.
const INPUT_TIMEOUT_MS = 30_000

const SSE_HEADERS = {
  'content-type': 'text/event-stream; charset=utf-8',
  // no-transform keeps DSH's gzip (and proxies) from buffering the stream.
  'cache-control': 'no-store, no-transform',
  'x-accel-buffering': 'no',
}

/**
 * A Server-Sent Events response whose body `start` feeds.
 * @param signal - the request's signal; the stream ends when the browser goes away.
 * @param start - `(send, close) => cleanup`: `send(data, event?)` writes one event, `close()` ends the stream.
 */
function eventStream(signal, start) {
  const encoder = new TextEncoder()
  let cleanup = () => {}
  let heartbeat
  let closed = false
  const stream = new ReadableStream({
    start(controller) {
      const write = text => {
        if (!closed) controller.enqueue(encoder.encode(text))
      }
      const close = () => {
        if (closed) return
        closed = true
        clearInterval(heartbeat)
        cleanup()
        try {
          controller.close()
        } catch {}
      }
      write(`retry: ${RETRY_MS}\n\n`)
      heartbeat = setInterval(() => write(': ping\n\n'), HEARTBEAT_MS)
      signal?.addEventListener('abort', close, { once: true })
      cleanup = start((data, event) => write(`${event ? `event: ${event}\n` : ''}data: ${data}\n\n`), close, controller) ?? (() => {})
      if (signal?.aborted) close()
    },
    cancel() {
      closed = true
      clearInterval(heartbeat)
      cleanup()
    },
  })
  return new Response(stream, { headers: SSE_HEADERS })
}

/**
 * Stream what the server shows of one session (`state` and `frame` messages) as Server-Sent Events.
 * @param socketPath - the server's live socket.
 * @param request - `GET LIVE_PATH?session=<id>`.
 */
export function liveResponse(socketPath, request) {
  const session = new URL(request.url).searchParams.get('session') ?? ''
  return eventStream(request.signal, (send, close, controller) => {
    const socket = createConnection(socketPath)
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(`${JSON.stringify({ op: 'watch', session })}\n`))
    socket.on('data', chunk => {
      buffer += chunk
      let end
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        if (line) send(line)
      }
      // Backpressure: frames wait in the socket (where the server keeps only the latest) rather than here.
      if (controller.desiredSize !== null && controller.desiredSize <= 0) {
        socket.pause()
        const resume = setInterval(() => {
          if (controller.desiredSize === null || controller.desiredSize > 0 || socket.destroyed) {
            clearInterval(resume)
            socket.resume()
          }
        }, 50)
      }
    })
    socket.on('error', () => send(JSON.stringify({ type: 'unavailable' })))
    socket.on('close', close)
    return () => socket.destroy()
  })
}

/**
 * Send one request line to the server and read its one-line JSON answer.
 * @param socketPath - the server's live socket.
 * @param message - the request.
 * @param timeoutMs - how long to wait for the answer.
 */
export function roundTrip(socketPath, message, timeoutMs = INPUT_TIMEOUT_MS) {
  return new Promise(resolve => {
    const socket = createConnection(socketPath)
    let buffer = ''
    const finish = reply => {
      clearTimeout(timer)
      socket.destroy()
      resolve(reply)
    }
    const timer = setTimeout(() => finish({ ok: false, error: 'The browser did not answer in time' }), timeoutMs)
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(`${JSON.stringify(message)}\n`))
    socket.on('data', chunk => {
      buffer += chunk
      const end = buffer.indexOf('\n')
      if (end < 0) return
      try {
        finish(JSON.parse(buffer.slice(0, end)))
      } catch {
        finish({ ok: false, error: 'Malformed answer from the browser' })
      }
    })
    socket.on('error', error => finish({ ok: false, error: `The browser is not running (${error.code ?? error.message})` }))
    socket.on('close', () => finish({ ok: false, error: 'The browser closed the connection' }))
  })
}

/**
 * Apply a batch of the user's input events to one session's current tab.
 * @param socketPath - the server's live socket.
 * @param request - `POST INPUT_PATH` with `{ session, events }`.
 */
export async function inputResponse(socketPath, request) {
  let body
  try {
    body = await request.json()
  } catch {
    return Response.json({ ok: false, error: 'Expected a JSON body' }, { status: 400 })
  }
  const events = Array.isArray(body?.events) ? body.events : []
  const reply = await roundTrip(socketPath, { op: 'input', session: String(body?.session ?? ''), events })
  return Response.json(reply, { headers: { 'cache-control': 'no-store' } })
}

/** Which sessions just used the browser, for the Web GUI to open the panel when browsing starts. */
export class ActivityFeed {
  constructor(settings) {
    this.settings = settings
    this.listeners = new Set()
  }

  /** Tell every open feed that `session` called the browser tool `tool`. */
  publish(session, tool) {
    const data = JSON.stringify({ type: 'activity', session, tool })
    for (const listener of this.listeners) listener(data)
  }

  /** `GET ACTIVITY_PATH`: a `hello` with the plugin's view settings, then `activity` events. */
  response(request) {
    return eventStream(request.signal, send => {
      send(JSON.stringify({ type: 'hello', ...this.settings }))
      this.listeners.add(send)
      return () => this.listeners.delete(send)
    })
  }

  close() {
    this.listeners.clear()
  }
}

/** Whether a public tool name (`mcp__<server>__<tool>`) is one of the page-driving `browser_*` tools. */
export function isBrowserTool(name) {
  // Only the tool's own name counts: the server name before it may itself be `browser`.
  return /^browser_[a-z_]+$/.test(String(name ?? '').split('__').pop())
}
