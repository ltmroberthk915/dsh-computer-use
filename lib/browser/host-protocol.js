// lib/browser/host-protocol.js — the host-side admission gate and output helpers.
//
// `lib/browser/protocol.js` (transport partition) owns the URL contract: `sessionWebUrl` already
// refuses every non-web scheme, credentials, the browser stores, the loopback ports it is given,
// and any `file:` page that is not a local `.html`/`.htm` document (`file://server/share` is a UNC
// path and `isLocalHtml` says no). This module does NOT re-implement those rules — it CALLS them
// with the real option-object signature and adds only what the host layer knows:
//
//   * which local ports serve DSH/plugin surfaces in THIS process (`guardedPorts`), i.e. the
//     harness web UI and the bridge's own pairing page;
//   * the per-tab/per-conversation `allowFile` opt-in, which is an AUTHORIZATION decision made here
//     (human setting × the human's own @ citation), not a URL-syntax question;
//   * the bounded-output helpers (`clip`/`serialize`/`jsonValue`) and origin readers the read/write
//     engine needs.
//
// Keeping one implementation of the URL rule is the point: a drift between "may this tab be
// listed" and "may this tab be driven" is exactly how a forbidden page becomes reachable.

import { effectivePort, isLoopbackHost, sessionWebUrl, urlRefusal as protocolRefusal } from './protocol.js'

export { isLoopbackHost, effectivePort }

/**
 * A `file:` URL whose PATH is a network share.
 *
 * `file://server/share/x.html` is the obvious UNC spelling and transport's `isLocalHtml` already
 * refuses it (non-empty hostname). The one that slips through is the MULTI-slash form:
 * `file:////server/share/x.html` parses with an EMPTY hostname and a pathname of
 * `//server/share/x.html` — the same network share, spelled as a path. Every slash above three
 * collapses into the pathname (`file://///server/…` ⇒ `////server/…`), so the test is "the decoded
 * path starts with TWO OR MORE separators", not "exactly two". A genuine local page
 * (`file:///C:/x.html`) has exactly one leading slash and never matches.
 *
 * Decoding happens FIRST: a Windows path with spaces or non-ASCII arrives percent-encoded, and a
 * share can be smuggled as `%5C%5Cserver` or `%2F%2Fserver`. An undecodable path is refused.
 */
export function isNetworkSharePath (url) {
  if (String(url?.protocol) !== 'file:') return false
  let pathname = String(url?.pathname ?? '')
  try { pathname = decodeURIComponent(pathname) } catch { return true }   // undecodable: refuse
  if (pathname.includes('\0')) return true
  const slashed = pathname.replace(/\\/g, '/')
  // Two or more leading separators is a UNC prefix in every spelling Windows accepts.
  return /^\/{2,}/.test(slashed)
}

/**
 * May this page be READ or DRIVEN in this conversation?
 *
 * @param {string} value absolute URL
 * @param {{bridgePort?: number, allowFile?: boolean, guardedPorts?: Iterable<number>}} options
 *   `bridgePort` — the bridge's own port (its setup/pairing page is never a target);
 *   `allowFile`  — the human has enabled local HTML AND the human cited this very tab with @;
 *   `guardedPorts` — local ports serving DSH or plugin surfaces (the harness UI, the settings route).
 * @returns {URL|null} the normalised URL, or null when the page is never a target
 */
export function admitUrl (value, { bridgePort, allowFile = false, guardedPorts = [] } = {}) {
  const ports = [...guardedPorts].map(Number).filter(port => Number.isSafeInteger(port) && port > 0)
  const url = sessionWebUrl(value, {
    ports: Number.isSafeInteger(Number(bridgePort)) ? [...ports, Number(bridgePort)] : ports,
    // Transport's `file` is the per-URL opt-in and already implies "an .html/.htm document on this
    // machine"; UNC shares, directories, executables and scripts are refused there.
    file: allowFile === true,
    allowFile: allowFile === true,
  })
  if (!url) return null
  // The four-slash share spelling survives `isLocalHtml` (its hostname is empty), so the host layer
  // refuses it explicitly: a network share is not a local page the human opened.
  if (url.protocol === 'file:' && isNetworkSharePath(url)) return null
  return url
}

/** Is this a local HTML document on THIS machine? (not a share, not a script, not a directory) */
export function isLocalHtmlPath (value) {
  const url = value instanceof URL ? value : (() => { try { return new URL(String(value ?? '')) } catch { return null } })()
  if (!url || url.protocol !== 'file:') return false
  if (isNetworkSharePath(url)) return false
  return sessionWebUrl(url.href, { file: true, allowFile: true }) !== null
}

/** Why a page was refused, in words a model can act on rather than a bare "denied". */
export function urlRefusal (value, { allowFile = false, bridgePort, guardedPorts = [] } = {}) {
  const ports = [...guardedPorts].map(Number).filter(Number.isSafeInteger)
  if (Number.isSafeInteger(Number(bridgePort))) ports.push(Number(bridgePort))
  // A four-slash UNC path would otherwise be told "enable local HTML", which it never can be.
  let url = null
  try { url = new URL(String(value ?? '')) } catch { /* protocolRefusal explains it */ }
  if (url && url.protocol === 'file:' && isNetworkSharePath(url)) {
    return 'A network share (\\\\server\\share or file:////server/share) is never a browser target; only a local .html/.htm page on this machine can be used'
  }
  return protocolRefusal(value, { ports, file: allowFile === true, allowFile: allowFile === true })
}

/** Origin, or '' for a URL that has none (`file:` pages are origin-opaque). */
export function originOf (value) {
  try {
    const url = new URL(String(value))
    return url.origin === 'null' ? '' : url.origin
  } catch { return '' }
}

export function hostOf (value) {
  try { return new URL(String(value)).hostname } catch { return '' }
}

export function serialize (value) {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

/** DSH accepts JSON values, not objects containing undefined, BigInt or cycles. */
export function jsonValue (value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') return value.toString()
  if (typeof value !== 'object') return null
  if (ancestors.has(value)) return null
  ancestors.add(value)
  const result = Array.isArray(value)
    ? value.map(item => jsonValue(item, ancestors))
    : Object.fromEntries(Object.entries(value)
      .filter(([, item]) => item !== undefined && typeof item !== 'function' && typeof item !== 'symbol')
      .map(([key, item]) => [key, jsonValue(item, ancestors)]))
  ancestors.delete(value)
  return result
}

export function clip (value, limit) {
  const text = String(value ?? '')
  if (text.length <= limit) return text
  if (limit < 3) return '.'.repeat(Math.max(0, limit))
  return `${text.slice(0, limit - 3)}...`
}
