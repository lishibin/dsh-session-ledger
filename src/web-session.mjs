import { createHash } from 'node:crypto'

function audienceId(audience) {
  return createHash('sha256').update(audience).digest('base64url')
}

// Token accepts API sessions even for page renders. After required WebServer
// admission, narrow access to known browser protocols for this listener.
// Inspect only version markers. Never decode, log or retain the credentials.
function browserProtocol({ host, cookie }, protocol, hasDeviceHub) {
  if (typeof host !== 'string' || !host || typeof cookie !== 'string') return false
  if (protocol !== 'http:' && protocol !== 'https:') return false
  let url
  try { url = new URL(protocol + '//' + host) } catch { return false }
  const token = 'dsh-auth-' + audienceId(protocol === 'https:' ? url.origin : url.host)
  const remote = 'dsh-remote-' + audienceId(url.origin)
  let browser = false
  for (const pair of cookie.split(';')) {
    const at = pair.indexOf('=')
    if (at < 0) continue
    const name = pair.slice(0, at).trim()
    if (name !== token && name !== remote) continue
    // Reject ambiguous mixtures even if another credential looks usable.
    const version = pair.slice(at + 1).trimStart().slice(0, 3)
    // Token v2 is for API callers. Remote is a separate browser-only issuer.
    const deviceLogin = name === remote && hasDeviceHub && (version === 'v2.' || version === 'v3.')
    if (version !== 'v1.' && !deviceLogin) return false
    browser = true
  }
  return browser
}

// Called only for WebServer routes with required authentication. The public
// Peer identifies an owner, but API clients can also be interactive owners.
export function createWebSession(ctx) {
  const pages = new WeakSet()
  let hadDeviceHub = Boolean(ctx.get('deviceHub'))
  ctx.on('webserver/index-inject', (_table, peer) => {
    if (peer?.principal?.kind === 'owner' && peer.signal?.aborted === false) pages.add(peer)
  })
  return (peer, req) => {
    if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted !== false || peer.interactions !== 'answer') return
    const hub = ctx.get('deviceHub')
    if (hub) hadDeviceHub = true
    if (!browserProtocol(req.headers, ctx.webServer.protocol, Boolean(hub))) return
    if (hub) {
      // A browser can get a new Peer on a subsequent request. Resolve its
      // current binding every time, including after logout or device removal.
      const device = hub.lookup?.(peer)
      if (typeof device?.id === 'string' && device.id) return 'device:' + device.id
      return
    }
    // 0.2.3 has no Hub and shares the page Peer across browser requests.
    if (!hadDeviceHub && pages.has(peer) && typeof peer.id === 'string' && peer.id) return 'page:' + peer.id
  }
}
