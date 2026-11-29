# Third-party notice — browser partition

The browser read/write surface in `lib/browser/` is adapted from **dsh-doyourweb 0.2.6**, MIT
licensed:

- Upstream: https://github.com/SheepofSheep/dsh-doyourweb
- Copyright (c) 2026 dsh-doyourweb contributors
- Licence text: reproduced below (MIT).

## What was taken, and from where

| This partition | Upstream source | What changed |
|---|---|---|
| `host-protocol.js`, `access.js` | `src/protocol.js`, `src/grants.js`, `src/session-browser-access.js` | The `@`-citation grant store and per-session window access are kept; the URL admission gate is layered on the transport's `sessionWebUrl` and additionally refuses harness/plugin loopback ports and multi-slash UNC `file:` paths. |
| `engine.js` | `src/engine.js` | Snapshot/paging, the bounded step batch, extraction and capture are kept. Removed: WebMCP, network capture, annotations, the standalone upload tool. Added: a mandatory `pageAccess` guard on every path and an origin-pinned grant. |
| `host.js` | `src/host.js` | The tool/route shape and the approval-mode mapping are kept. Removed: applications/MCP/CLI, WebMCP, annotation and network tools. The surface is five tools; exposure is per-Agent and on demand. |
| `protocol.js`, `bridge.js`, `model.js`, `pairing.js`, `approval.js`, `setup-page.js`, `extension/` | same files upstream | Belong to the transport partition of this plugin; see its own notice. |

## Not included on purpose

Annotation/selection UI, network capture and diagnostics, WebMCP, MCP/CLI application management,
and any second desktop/pointer action surface. They remain available only in upstream
dsh-doyourweb, under its own licence.

## MIT licence (upstream)

```
MIT License

Copyright (c) 2026 dsh-doyourweb contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The CDP tab model used by the transport (`lib/browser/model.js`) is adapted from Microsoft
Playwright's `browserModel.ts` and is Apache-2.0; its notice lives with that file
(`lib/browser/APACHE-2.0.txt`) and is not modified here.
