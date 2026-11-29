// lib/browser/protocol.js — tab references and the URL contract.
//
// `dsh-browser://<profile>/<tabId>` is upstream DoYourWeb 0.2.6's reference
// scheme; hosts written against it keep working unchanged.
//
// THE URL POLICY IS THE AUTHORIZATION, not a cosmetic filter: a tab is an
// authenticated session to something, so `sessionWebUrl` is the ONE place that
// decides which pages this plugin may ever read or drive.
//
// Two classes of page are refused beyond the obvious ones:
//   * THE HARNESS ITSELF. DSH serves its own UI over HTTP, and the bridge serves
//     the pairing page. A tab on any of those origins is the control surface: a
//     model that could drive it could approve its own approvals. `ports`
//     therefore carries every protected host port, and any loopback page on one
//     of them is refused — while an unrelated localhost dev server on another
//     port stays usable, because that is ordinary web work.
//   * LOCAL FILES THAT ARE NOT PAGES. `file:` is opt-in, and even then only an
//     .html/.htm document ON THIS MACHINE qualifies: a UNC share
//     (`file://server/share`), a directory, an executable, a script or a
//     credential file is not a web page and must never become a browser target.
//     A file page additionally requires the user's own browser grant ("Allow
//     access to file URLs"), which the extension checks and reports.

import { timingSafeEqual } from 'node:crypto'

export const SCHEME = 'dsh-browser://'

/** Default bridge port. 43188 never collides with upstream's 43187. */
export const DEFAULT_PORT = 43188

/** Subprotocol name the extension offers. Distinct from upstream's on purpose. */
export const PROTOCOL_NAME = 'dsh-browser-cu'

/** Compatibility revision; a mismatch is a hint on the profile, never a refusal. */
export const bridgeProtocolRevision = 1

/** A local document that is actually a page. */
const LOCAL_DOCUMENT = /\.(?:html?|xhtml)$/i

export function validProfileId (value) {
  return typeof value === 'string' && /^[a-z0-9-]{1,80}$/i.test(value)
}

export function tabRef (profile, tabId) {
  if (!validProfileId(profile) || !Number.isSafeInteger(tabId) || tabId < 0) {
    throw new Error('Invalid browser tab identity')
  }
  return `${SCHEME}${profile}/${tabId}`
}

export function parseRef (value) {
  const match = typeof value === 'string' ? /^dsh-browser:\/\/([a-z0-9-]{1,80})\/(\d+)$/i.exec(value) : null
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error('Invalid browser tab reference')
  return { profile: match[1], tabId: Number(match[2]) }
}

/** Every distinct `dsh-browser://` reference in a message. */
export function mentions (text) {
  return [...new Set(String(text ?? '').match(/dsh-browser:\/\/[a-z0-9-]{1,80}\/\d+/gi) ?? [])]
}

/** Constant-time secret comparison that never throws on a non-string. */
export function sameSecret (actual, expected) {
  const a = Buffer.from(String(actual ?? ''), 'utf8')
  const b = Buffer.from(String(expected ?? ''), 'utf8')
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b)
}

export const normalizeBrowser = value => value === 'Edge' ? 'Edge' : 'Chrome'

/** Loopback spellings a browser reports, bracketed or bare. */
export function isLoopbackHost (host) {
  const name = String(host ?? '').replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  return name === 'localhost' || name.endsWith('.localhost') || /^127\.\d+\.\d+\.\d+$/.test(name) ||
    name === '0.0.0.0' || name === '::1' || name === '::'
}

function isWebStore (url) {
  const host = url.hostname.replace(/\.$/, '').toLowerCase()
  if (host === 'chromewebstore.google.com') return true
  if (host === 'chrome.google.com' && /^\/webstore(?:\/|$)/i.test(url.pathname)) return true
  if (host === 'microsoftedge.microsoft.com' && /^\/addons(?:\/|$)/i.test(url.pathname)) return true
  return false
}

/** The port a URL addresses, defaulting by scheme. */
export function effectivePort (url) {
  return Number(url.port || (url.protocol === 'https:' ? 443 : 80))
}

/**
 * Is this a local HTML document, and nothing else?
 *
 * `file:///C:/x.html` yes. `file://server/share/x.html` (UNC) no — a network
 * share is not a local page. `file:///C:/x.exe`, `file:///C:/dir/` and
 * `file:///C:/` no — those are files and directories, not documents.
 */
export function isLocalHtml (url) {
  if (url.protocol !== 'file:') return false
  // A non-empty host is a UNC path (file://server/share/manifest.json).
  if (url.hostname !== '') return false
  let pathname
  try { pathname = decodeURIComponent(url.pathname) } catch { return false }
  if (!pathname || pathname.endsWith('/') || pathname.endsWith('\\')) return false
  if (pathname.includes('\0')) return false
  // A bare drive root (`file:///D:`) is a directory, not a document.
  if (/^\/?[a-z]:$/i.test(pathname)) return false
  return LOCAL_DOCUMENT.test(pathname)
}

/**
 * Normalise the second argument, which accepts either a single bridge port (the
 * common call) or the full option object.
 *
 * @param {number|{port?: number, ports?: Iterable<number>, file?: boolean, allowFile?: boolean}} options
 */
function urlOptions (options) {
  if (typeof options === 'number') return { ports: [options], file: false }
  const { port, ports, file, allowFile } = options ?? {}
  const list = [...(ports ?? []), ...(port === undefined ? [] : [port])]
    .map(Number).filter(value => Number.isSafeInteger(value) && value > 0)
  return {
    ports: [...new Set(list)],
    // `allowFile` is the tab-listing setting; `file` is the per-URL opt-in. A page
    // is a local document only when BOTH are true.
    file: file === true && allowFile !== false,
  }
}

/**
 * The URL this plugin may open, list or control — or `null`.
 *
 * @param {string} value absolute URL
 * @param {number|object} [options] a bridge port, or `{ports, file, allowFile}`
 */
export function sessionWebUrl (value, options = {}) {
  const { ports, file } = urlOptions(options)
  let url
  try { url = new URL(String(value ?? '')) } catch { return null }
  // Credentials never travel through a browser reference.
  if (url.username || url.password) return null
  if (url.protocol === 'file:') return file && isLocalHtml(url) ? url : null
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (isWebStore(url)) return null
  if (url.hostname.replace(/\.$/, '').toLowerCase() === 'passwords.google.com') return null
  // The harness's own origin (and the bridge's pairing page) is the control
  // surface and is never a browser target. Only the listed ports are guarded, so
  // an unrelated localhost dev server stays usable.
  if (isLoopbackHost(url.hostname) && ports.includes(effectivePort(url))) return null
  return url
}

/** May this tab be listed / resolved, given the bridge's settings? */
export function allowedTabUrl (value, { port, ports = [], allowFile = true } = {}) {
  return sessionWebUrl(value, { ports, port, file: allowFile }) !== null
}

/** Why a page was refused, in words a model can act on. */
export function urlRefusal (value, options = {}) {
  let url
  try { url = new URL(String(value ?? '')) } catch { return 'Not a valid absolute URL' }
  if (url.protocol === 'file:') {
    return isLocalHtml(url)
      ? 'Local file pages are disabled in this plugin; enable "allow local HTML" or use an HTTP(S) page'
      : 'Only a local .html/.htm document on this machine can be used — not a directory, executable, script or network share'
  }
  if (isLoopbackHost(url.hostname) && urlOptions(options).ports.includes(effectivePort(url))) {
    return 'That page is the DSH control surface (or the browser pairing page) and is never a browser target'
  }
  return 'Only regular HTTP/HTTPS pages without credentials, or an .html page the user opened locally, can be used'
}
