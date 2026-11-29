// lib/browser/approval.js — the local approval surface for pairing.
//
// A web page must never be able to mint or embed a credential, so the page that
// approves a pairing is one the HOST opened: `approvalUrl('setup')` mints a
// single-use invitation (60 s) carried in the URL fragment, which is not sent in
// Referer headers and is stripped from history on arrival. The page trades it
// for a short-lived session key at POST /auth/session, which requires same-origin
// + JSON content type, and approving a pairing needs that key. Browser headers
// alone grant nothing: looking same-origin is not authority.

import { randomBytes } from 'node:crypto'

const INVITE_TTL_MS = 60_000
const SESSION_TTL_MS = 30 * 60_000

export class LocalApproval {
  constructor ({ now = () => Date.now(), bytes = (size) => randomBytes(size) } = {}) {
    this.now = now
    this.bytes = bytes
    this.invitations = new Map()
    this.sessions = new Map()
  }

  prune () {
    for (const entries of [this.invitations, this.sessions]) {
      for (const [key, entry] of entries) if (entry.expires <= this.now()) entries.delete(key)
    }
  }

  invite (scope) {
    this.prune()
    const secret = this.bytes(32).toString('hex')
    this.invitations.set(secret, { scope, expires: this.now() + INVITE_TTL_MS })
    while (this.invitations.size > 32) this.invitations.delete(this.invitations.keys().next().value)
    return secret
  }

  exchange (secret, scope) {
    this.prune()
    const invitation = this.invitations.get(secret)
    if (!invitation || invitation.scope !== scope) return undefined
    this.invitations.delete(secret)
    const key = this.bytes(32).toString('hex')
    this.sessions.set(key, { scope, expires: this.now() + SESSION_TTL_MS })
    while (this.sessions.size > 128) this.sessions.delete(this.sessions.keys().next().value)
    return key
  }

  /** Live session key for `scope`? Refreshes its LRU position on use. */
  permits (key, scope) {
    this.prune()
    if (typeof key !== 'string') return false
    const session = this.sessions.get(key)
    if (!session || session.scope !== scope) return false
    this.sessions.delete(key)
    this.sessions.set(key, session)
    return true
  }

  close () {
    this.invitations.clear()
    this.sessions.clear()
  }
}

/**
 * The browser half of the exchange, as one self-contained script for the setup
 * page's single nonce-bound inline `<script>`.
 */
export function approvalScript (scope, hint) {
  return `const approvalReady=(async()=>{` +
    `const store=${JSON.stringify(`dsh-browser-approval-${scope}`)};` +
    `const secret=new URLSearchParams(location.hash.slice(1)).get('approve');` +
    `if(secret){history.replaceState(null,'',location.pathname);` +
    `const response=await fetch('/auth/session',{method:'POST',headers:{'Content-Type':'application/json'},` +
    `body:JSON.stringify({secret,scope:${JSON.stringify(scope)}})});` +
    `if(!response.ok)throw Error('This setup link has expired; open it again from the DSH browser settings.');` +
    `const value=await response.json();sessionStorage.setItem(store,value.key)}` +
    `const key=sessionStorage.getItem(store);` +
    `if(!key)throw Error(${JSON.stringify(hint)});` +
    `return key})();`
}
