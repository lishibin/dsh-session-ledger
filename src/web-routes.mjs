import { readFile } from 'node:fs/promises'
import { LedgerError } from './errors.mjs'
import { createWebService } from './web-service.mjs'
import { createWebSession } from './web-session.mjs'

const prefix = '/dsh-session-ledger'
const assets = new Map([
  [prefix + '/', ['index.html', 'text/html']],
  [prefix + '/ui.css', ['ui.css', 'text/css']],
  [prefix + '/ui.js', ['ui.js', 'text/javascript']],
  [prefix + '/search-response.js', ['search-response.js', 'text/javascript']],
  [prefix + '/strings.js', ['strings.js', 'text/javascript']],
])
const errors = new Map([
  ['unauthorized', 403],
  ['invalid_input', 400], ['workspace_missing', 404], ['not_found', 404],
  ['expired_reference', 410], ['candidate_expired', 410], ['invalid_confirmation', 409],
  ['invalid_state', 409], ['workspace_forbidden', 403], ['evidence_changed', 409],
  ['source_unavailable', 409], ['stale_search', 409],
  ['source_forgotten', 410], ['forget_changed', 409],
])
const maxBytes = 16 * 1024

const streamType = 'application/x-ndjson'

async function readCommand(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBytes) {
      req.resume()
      throw new LedgerError('invalid_input', 'Request too large')
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new LedgerError('invalid_input', 'Malformed JSON')
  }
}

export function createWebHandler(connection, dispatch, webSession = () => undefined) {
  return async function handle(req, res, peer) {
    let streaming = false
    function reply(status, value) {
      // Once the first line is visible the HTTP status is fixed. The second
      // line is always the authoritative page or a sanitized error.
      if (streaming) return res.end(JSON.stringify(value) + '\n')
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(value))
    }
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    try {
      const routed = arguments.length >= 3
      let session
      if (routed) {
        // Newer WebServer routes receive the Peer already admitted for this request.
        // A missing or expired Peer must never fall back to a second authentication.
        session = webSession(peer, req)
        if (!session) return reply(403, { error: 'unauthorized' })
      } else {
        // DSH 0.2.2 calls handlers with only the request and response.
        const admission = connection.admit(req)
        if ('rejection' in admission || !admission.peer || admission.peer !== connection.browserPeer || admission.peer.signal?.aborted) {
          return reply(admission.rejection ?? 403, { error: 'unauthorized' })
        }
        peer = admission.peer
        session = 'legacy'
      }
      const { pathname } = new URL(req.url, 'http://localhost')
      if (pathname === prefix + '/api') {
        if (req.method !== 'POST') return reply(405, { error: 'method_not_allowed' })
        if (req.headers['x-session-ledger'] !== '1' || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
          return reply(415, { error: 'invalid_input' })
        }
        const owner = peer.signal
        const authorized = () => !owner?.aborted && (routed
          ? webSession(peer, req) === session : connection.browserPeer === peer)
        const command = await readCommand(req)
        // Admission can end while a request body is still arriving.
        if (!authorized()) return reply(403, { error: 'unauthorized' })
        // A browser can abandon a search during a long index update. Only
        // cancel reads. A disconnected owner may have confirmed a write.
        if (command?.action !== 'search' && command?.action !== 'more') {
          return reply(200, await dispatch(command, session))
        }
        if (res.destroyed) return
        const controller = new AbortController()
        const abort = () => controller.abort()
        res.once('close', abort)
        owner?.addEventListener('abort', abort, { once: true })
        const progressive = command.action === 'search'
          && req.headers.accept?.split(',').some(type => type.trim() === streamType)
        const first = item => {
          if (streaming || res.destroyed) return
          if (!authorized()) throw new LedgerError('unauthorized', 'Browser session ended')
          const line = JSON.stringify({ first: item }) + '\n'
          res.writeHead(200, { 'Content-Type': streamType + '; charset=utf-8' })
          streaming = true
          res.write(line)
        }
        try {
          const result = await dispatch(command, session, controller.signal, progressive ? first : undefined)
          if (res.destroyed) return
          if (!authorized()) return reply(403, { error: 'unauthorized' })
          return reply(200, result)
        } finally {
          res.off('close', abort)
          owner?.removeEventListener('abort', abort)
        }
      }
      const asset = assets.get(pathname)
      if (!asset) return reply(404, { error: 'not_found' })
      if (!['GET', 'HEAD'].includes(req.method)) return reply(405, { error: 'method_not_allowed' })
      const [file, type] = asset
      const body = await readFile(new URL('./web/' + file, import.meta.url))
      res.setHeader('Content-Security-Policy', [
        "default-src 'none'", "script-src 'self'", "style-src 'self'", "connect-src 'self'",
        "frame-ancestors 'self'", "base-uri 'none'", "form-action 'none'",
      ].join('; '))
      res.setHeader('X-Frame-Options', 'SAMEORIGIN')
      res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Content-Length': body.length })
      res.end(req.method === 'HEAD' ? undefined : body)
    } catch (error) {
      if (res.destroyed || res.writableEnded || (res.headersSent && !streaming)) return
      if (peer?.signal?.aborted) return reply(403, { error: 'unauthorized' })
      // No raw exception strings, filesystem paths, search terms or confirmation details.
      if (error instanceof LedgerError && errors.has(error.code)) {
        return reply(errors.get(error.code), { error: error.code })
      }
      if (['SESSION_QUERY_INVALID_CURSOR', 'SESSION_QUERY_STALE_CURSOR'].includes(error?.code)) {
        return reply(409, { error: 'stale_search' })
      }
      if (['SESSION_QUERY_EVENT_NOT_FOUND', 'SESSION_QUERY_SESSION_NOT_FOUND'].includes(error?.code)) {
        return reply(409, { error: 'source_unavailable' })
      }
      if (error?.code === 'SESSION_QUERY_INVALID_QUERY') return reply(400, { error: 'invalid_input' })
      reply(500, { error: 'unavailable' })
    }
  }
}

export function registerWeb(ctx, ledger) {
  const dispatch = createWebService({ ledger, workspaceRegistry: ctx.workspaceRegistry, sessionQuery: ctx.sessionQuery })
  const handler = createWebHandler(ctx.connection, dispatch, createWebSession(ctx))
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: prefix, auth: 'required', handler }), 'Session Ledger Web')
}
