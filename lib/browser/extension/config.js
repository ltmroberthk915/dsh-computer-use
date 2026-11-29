// lib/browser/extension/config.js — defaults for a freshly loaded extension.
//
// The pairing token is NEVER stored here: pairing writes it into
// chrome.storage.local, and this file stays a template so the folder in the
// plugin package can be loaded as-is.
export const config = { port: 43188, token: '' }
