/**
 * Parse `host`, `user@host`, `host:port`, `user@host:port`, or `[ipv6]:port` safely.
 * Prevents double-user bugs like `root@user@host`.
 */
export function parseVpsEndpoint(rawHost, fallbackUser = 'root', fallbackPort = 22) {
  let s = String(rawHost || '').trim()
  if (!s) return { host: null, user: fallbackUser || null, port: Number(fallbackPort) || 22 }
  // Strip ssh:// scheme if provided
  s = s.replace(/^ssh:\/\//i, '')
  let user = null
  const at = s.lastIndexOf('@')
  if (at > 0) {
    user = s.slice(0, at).trim() || null
    s = s.slice(at + 1).trim()
  }
  let host = s
  let port = Number(fallbackPort) || 22
  if (s.startsWith('[')) {
    const close = s.indexOf(']')
    if (close > 1) {
      host = s.slice(1, close)
      const rest = s.slice(close + 1)
      if (/^:\d+$/.test(rest)) port = Number(rest.slice(1))
    }
  } else {
    const colon = s.lastIndexOf(':')
    if (colon > 0 && s.indexOf(':') === colon && /^\d+$/.test(s.slice(colon + 1))) {
      host = s.slice(0, colon)
      port = Number(s.slice(colon + 1))
    }
  }
  return {
    host: host || null,
    user: user || fallbackUser || null,
    port: Number.isFinite(port) && port > 0 ? port : 22,
  }
}
