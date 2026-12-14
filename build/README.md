# build

Test entry point for the browser bridge (see `lib/browser/README.md`):

```bash
npm install
npm run test:browser-bridge
```

No browser is required: `test-browser-bridge.mjs` drives the bridge over real
sockets and covers the URL policy (through both the host and the extension
implementation), pairing, inventory, protected ports, command correlation, relay
authorisation and teardown, and the setup routes.
