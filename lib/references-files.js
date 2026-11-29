// references-files.js — keep FILES visible in the native @ list.
//
// THE PROBLEM (the same one upstream DoYourWeb src/file-references.js documents): the local
// file-reference provider ranks directories first and caps the whole result at
// `fileReferences.config.maxResults`. A workspace with more directories than that cap therefore
// answers a BARE `@` with nothing but folders — the user cannot reach a file at all without
// typing a name they already know. The cap is host-side budget, so the fix belongs host-side:
// wrap `ctx.fileReferences.list` and, only in the case where the cap has excluded every file,
// replace the tail of the list with a bounded file share (half the budget), read from the
// session's working directory through `ctx.workingDirectory.ensure()`.
//
// The wrapper is deliberately narrow, so it can never change an ordinary answer:
//   * only when the query is empty (a typed query is a targeted search, not a browse);
//   * only when the raw list is FULL (the cap was reached) and every entry is a directory;
//   * only for a provider whose `list` is a plain own/Prototype function;
//   * and it always returns at most `maxResults` entries.
// Unload restores the original property descriptor, so a plugin unload — or a second copy of this
// plugin — cannot leave the host provider decorated.
import { readdir } from 'node:fs/promises'

const FILE_SHARE = 2

const isDirectory = item => !!item && (item.kind === 'directory' || item.kind === 'folder')

/**
 * Does this answer show the starvation the backfill exists for?
 * @param {readonly object[]} items provider answer
 * @param {number} limit the provider's configured result cap
 */
export function filesExcludedByCap (items, limit) {
  return Array.isArray(items) && Number.isSafeInteger(limit) && limit > 0 &&
    items.length >= limit && items.length > 0 && items.every(isDirectory)
}

/**
 * Decorate the host file-reference provider so a folder-flooded bare @ still lists files.
 * @param {object} service host `ctx.fileReferences`
 * @param {object} workingDirectory host `ctx.workingDirectory`
 * @param {{readdir?: typeof readdir}} [options] injection point for tests
 * @returns {() => void} restore (idempotent, keeps a newer decoration intact)
 */
export function balanceFileReferences (service, workingDirectory, options = {}) {
  const limit = service?.config?.maxResults
  const read = typeof options.readdir === 'function' ? options.readdir : readdir
  if (typeof service?.list !== 'function' || typeof workingDirectory?.ensure !== 'function') return () => {}
  if (!Number.isSafeInteger(limit) || limit < FILE_SHARE) return () => {}
  const descriptor = Object.getOwnPropertyDescriptor(service, 'list')
  const original = service.list
  const wrapped = async function (agent, query, signal) {
    const items = await original.call(this, agent, query, signal)
    if (query !== '' || !filesExcludedByCap(items, limit)) return items
    signal?.throwIfAborted?.()
    try {
      const root = await workingDirectory.ensure(agent, signal)
      if (!root) return items
      const entries = await read(root, { withFileTypes: true })
      signal?.throwIfAborted?.()
      const files = (entries || [])
        .filter(entry => entry && typeof entry.isFile === 'function' && entry.isFile() && !String(entry.name).startsWith('.'))
        .map(entry => String(entry.name))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, Math.floor(limit / FILE_SHARE))
        .map(name => ({ path: name, kind: 'file' }))
      if (!files.length) return items
      return [...items.slice(0, Math.max(0, limit - files.length)), ...files]
    } catch (error) {
      if (signal?.aborted) throw error
      return items
    }
  }
  Object.defineProperty(service, 'list', { configurable: true, writable: true, value: wrapped })
  return () => {
    if (Object.getOwnPropertyDescriptor(service, 'list')?.value !== wrapped) return
    if (descriptor) Object.defineProperty(service, 'list', descriptor)
    else delete service.list
  }
}
