# Browser connection (`lib/browser`)

A localhost bridge plus a companion browser extension. DSH lists the tabs the
user has open and drives **only the tab the user referenced with `@`**. The
user's cookies, logins and profile stay in the browser; nothing is exported.

This is the transport + pairing + per-tab relay layer. The browser *tool surface*
and the read/write engine are separate partitions and build on this API.

## What the user does

1. Open the browser connection settings and click **connect a browser**. That
   opens `http://127.0.0.1:<port>/setup` in DSH's own UI (a host-issued,
   single-use link — a web page cannot open it for itself).
2. In the browser: extensions page → developer mode → **load unpacked** → pick
   the folder the setup page prints (`lib/browser/extension`).
3. Open the extension popup, read the 6-digit code, and approve the matching row
   on the setup page. Each code belongs to exactly one pending request.

After that the browser reconnects on its own, including across restarts.

## Host API

```js
import { BrowserBridge } from './lib/browser/bridge.js'

const bridge = new BrowserBridge({
  home,            // state dir; pairing.json (token) lives here
  port: 43188,     // 0 asks the OS for a free port; the real port is on bridge.port
  allowFile: true, // list local .html pages (opt-in; see the URL policy)
  protectedPorts: [webServer.port], // host UI ports that are never browser targets
  idleTimeoutMs: 120_000, // how long a released tab stays attached
  version: pkg.version,   // optional: reported by dsh.pong for the compatibility hint (defaults to this package's version)
})
await bridge.start()
bridge.on('inventoryChanged', profileId => { /* refresh the @ candidates */ })
```

### What a host calls

| Call | Returns / does |
| --- | --- |
| `bridge.list(query?)` | `Tab[]` best match first, max 50. Each has `ref`, `id`, `title`, `url`, `windowId`, `active`, `lastAccessed`, `browser`, `favicon?`. |
| `bridge.accessWindows()` | `{ profile, windowId, browser, profileLabel, activeTitle, tabCount }[]` — the windows a host may offer for "open a new tab here". |
| `bridge.profiles` | `Map<profileId, profile>`; `size > 0` means a browser is connected. |
| `bridge.setup()` | `{ url, extensionPath, port }` — everything the "connect a browser" card needs. |
| `bridge.approvalUrl('setup')` | A fresh one-time link (60 s). Each open needs a new one. |
| `bridge.request(profile, method, params)` | Raw extension command (`dsh.focus`, `dsh.openTab`, `chrome.debugger.*`). |
| `bridge.openTab(profile, windowId, url)` | Opens, waits for commit, returns the new `Tab`. |
| `bridge.resolve(ref)` | `{ profile, tab, tabId }` or throws with the reason. |
| `bridge.canResolve(ref)` | `true`/`false` — the @ candidate filter. |
| `bridge.focus(ref)` | Activates the tab and raises its window. |
| `await bridge.page(ref)` | A real Playwright `Page` for that one tab. |
| `bridge.release(ref)` | Detaches the debugger after `idleTimeoutMs`. The tab stays open. |
| `bridge.close()` | Stops the server and detaches every relay. |
| `bridge.on/off(...)` | `inventoryChanged`, `debuggerEvent`, `commandSent`, `release`, `diagnostic`. |

References are `dsh-browser://<profile>/<tabId>` — the same scheme as upstream
DoYourWeb 0.2.6, so hosts written against it keep working.

## The URL policy is the authorization

`lib/browser/protocol.js` is the single place that decides which pages may be
listed, resolved, opened or relayed:

* **Allowed** — ordinary `http(s)` pages without credentials; a local
  `.html`/`.htm`/`.xhtml` document on this machine, only when `allowFile` is on
  *and* the user granted "Allow access to file URLs" in the browser.
* **Refused** — every non-web scheme (`chrome://`, `edge://`, `devtools://`,
  extension pages, `about:`, `data:`, `javascript:`), URLs carrying credentials,
  the browser's web stores, the password-vault front door, **any loopback page on
  a protected port** (`protectedPorts`, plus the bridge's own), and **every local
  file that is not an HTML document** — directories, executables, scripts,
  arbitrary documents, bare drive roots and UNC shares (`file://server/…`).

`protectedPorts` exists so the harness's own HTTP origin is never a target: a
model that could drive DSH's UI could approve its own approvals. Only the listed
ports are guarded, so an unrelated `localhost:3000` dev server stays usable
ordinary work. The check runs at inventory, at `resolve()` and at `openTab()`,
so a page that becomes protected while open stops resolving immediately.

The extension restates these rules inline (it cannot import from outside its own
folder); `build/test-browser-bridge.mjs` drives **both copies** over the same
table, so they cannot drift apart without a failing test.

## Security properties

* Nothing crossing from a web page: the extension socket requires a
  `chrome-extension://` Origin (a page cannot forge it); the CDP relay requires
  the bearer token **and** no `Origin` at all.
* Pairing needs a human: a single-use invitation minted by the host, exchanged
  for a session key by a same-origin, `application/json` POST.
* Only the referenced tab: `page(ref)` relays one tab, and the vendored
  `BrowserModel` refuses `Target.createTarget`/`Target.closeTarget`, so
  Playwright cannot open, close or follow a popup.
* No free CDP/JS surface for the model, no persistent debugger port, no arbitrary
  page injection, no cookie reads. The extension's `chrome.debugger` session is
  attached only while a tab is being used, and detached on release.
* The setup page runs under `default-src 'none'` with a per-response nonce.

## Tests

```bash
npm install
npm run test:browser-bridge     # no browser needed
```

The isolated suite covers pairing (including that a web origin can never reach
the socket and that only the pinned extension may connect), the URL policy driven
through **both** the host and the extension implementations, inventory filtering,
protected host ports, request/response correlation and fault containment, idle
release, and the setup routes — including DNS-rebinding host headers, verified
over a raw TCP handshake because `fetch` silently rewrites `Host`. It also pins
the host/extension version sync: the bridge reports this package's version unless
a caller passes one, and the bundled `manifest.json` carries the same version, so
a fresh install does not warn about itself while a genuine mismatch still does.

The real-browser path (a real unpacked extension, a real Chromium, a real
`Playwright` `Page` over the relayed CDP socket) is covered by the integration
verification run outside this package.

## Extension identity

The packaged extension folder pins a public `key`, so its id — and therefore the
one origin this bridge trusts — is fixed for every install path on Chrome and
Edge. There is no trust-on-first-use: a folder without a key is a packaging
error and the bridge refuses to start rather than learning an identity from
whoever connects first. `build/README.md` explains how to regenerate the
identity deliberately.

## Not in this partition

No element annotation/selection toolbar, no network capture or diagnostics
feed, no WebMCP, no MCP/CLI installation management, and no second desktop
action surface. Those were separate upstream features.

See `NOTICE.md` for third-party attribution: the MIT text for the upstream
derivation (`MIT-dsh-doyourweb.txt`) and Apache-2.0 for the vendored
`BrowserModel` (`APACHE-2.0.txt`).
