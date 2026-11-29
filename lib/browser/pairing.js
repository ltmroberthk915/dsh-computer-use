// lib/browser/pairing.js — extension identity and one-time pairing.
//
// 1. WHO MAY CONNECT AT ALL: a browser WebSocket always carries an `Origin` and
//    a page cannot forge it, so `chrome-extension://<id>` is a real discriminator
//    and an http(s) origin is refused outright. It is not trust on its own — a
//    local process can write any header — which is why the token exists.
// 2. WHICH EXTENSION IS THE USER'S: the folder this package ships pins a public
//    `key`, so its id is fixed for every install path on Chrome and Edge and the
//    bridge knows the one origin it will trust before anyone connects. A folder
//    without a key has no identity to trust and is refused at startup, rather
//    than learning an identity from whoever asks first.
// 3. WHICH REQUEST THE HUMAN MEANT: a 6-digit code unique among pending requests
//    is shown in the popup and listed on the setup page; the human approves the
//    row that matches. The code is not a secret — identifying EXACTLY ONE request
//    is what makes the comparison meaningful, since an impostor cannot display
//    the genuine extension's code.

import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'

/** Chrome extension ids: the first 16 bytes of SHA-256(key), hex folded to a-p. */
export function extensionId (key) {
  return createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex')
    .slice(0, 32).replace(/[0-9a-f]/g, c => String.fromCharCode(97 + parseInt(c, 16)))
}

/** The id a manifest pins, or `undefined` when it pins none. */
export function pinnedExtensionId (manifest) {
  return typeof manifest?.key === 'string' && manifest.key.length > 0 ? extensionId(manifest.key) : undefined
}

/** An Origin a browser can produce for an extension id. */
export function isExtensionOrigin (origin) {
  return typeof origin === 'string' && /^chrome-extension:\/\/[a-p]{32}$/.test(origin)
}

export function newBridgeToken () {
  return randomBytes(32).toString('hex')
}

export function validBridgeToken (value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

/**
 * Pending pairing requests. Every method is synchronous on purpose: the bridge
 * handles upgrades where an `await` would let a second request race the caps.
 */
export class Pairings {
  constructor ({
    ttlMs = 120_000,
    maxPending = 4,
    maxRequestsPerWindow = 30,
    now = () => Date.now(),
    uuid = () => randomUUID(),
    code = () => String(randomInt(0, 1_000_000)).padStart(6, '0'),
  } = {}) {
    this.ttlMs = ttlMs
    this.maxPending = maxPending
    this.maxRequestsPerWindow = maxRequestsPerWindow
    this.now = now
    this.uuid = uuid
    this.code = code
    this.pending = new Map()
    this.issued = []
  }

  /** A code no other pending request shows, so a match identifies one row. */
  uniqueCode () {
    const shown = new Set([...this.pending.values()].map(entry => entry.code))
    for (let attempt = 0; attempt < 100; attempt++) {
      const candidate = this.code()
      if (!shown.has(candidate)) return candidate
    }
    return undefined
  }

  request (socket, origin) {
    this.prune()
    if (this.pending.size >= this.maxPending) return undefined
    const cutoff = this.now() - this.ttlMs
    while (this.issued.length && this.issued[0] <= cutoff) this.issued.shift()
    if (this.issued.length >= this.maxRequestsPerWindow) return undefined
    const code = this.uniqueCode()
    if (code === undefined) return undefined
    this.issued.push(this.now())
    const created = this.now()
    const entry = { id: this.uuid().slice(0, 8), code, socket, origin, created, expires: created + this.ttlMs }
    this.pending.set(entry.id, entry)
    return entry
  }

  /** Live requests for the setup page. The origin is never exposed to the page. */
  list () {
    this.prune()
    return [...this.pending.values()].map(({ id, code, created, expires }) => ({ id, code, created, expires }))
  }

  take (id) {
    this.prune()
    const entry = this.pending.get(id)
    if (entry === undefined) return undefined
    this.pending.delete(id)
    return entry
  }

  drop (socket) {
    for (const [id, entry] of this.pending) if (entry.socket === socket) this.pending.delete(id)
  }

  prune () {
    const now = this.now()
    for (const [id, entry] of this.pending) {
      if (entry.expires > now) continue
      this.pending.delete(id)
      try { entry.socket.close(1000, 'Pairing expired') } catch { /* already gone */ }
    }
  }

  clear () {
    for (const entry of this.pending.values()) {
      try { entry.socket.close(1000, 'Bridge stopped') } catch { /* already closed */ }
    }
    this.pending.clear()
    this.issued.length = 0
  }
}
