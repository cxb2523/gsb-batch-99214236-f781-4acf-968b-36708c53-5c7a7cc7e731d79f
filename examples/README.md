# r-audio examples

The files in this directory constitute a demo web app where you can test the examples and experiment. To launch the demo app, run `npm run dev`.

Every example has notes/explanations embedded as HTML along the `r-audio` components.

## source-lifecycle

`source-lifecycle.js` (select **source-lifecycle** in the example picker, or open `/#source-lifecycle`)
demonstrates the scheduled-source rebuild lifecycle: an `ROscillator` and an `RBufferSource` are
branches of one `RSplit` feeding a single shared `RGain`. After each `onEnded`, r-audio rebuilds the
underlying node, updates the `context.nodes` registry entry before reconnecting, and the example
triggers another playback. The page runs registry/connectivity assertions after every end cycle and
prints PASS/FAIL lines (also exposed as `window.__sourceLifecycleResult`).

A framework-free Node assertion script covers the same invariants (A1–A6: ended rebuild + registry,
stop/end replay, buffer swap rebuild, unmount cleanup, rapid-start de-duplication and the
two-sources-to-one-`RGain` scenario) with an in-memory Web Audio mock:

```bash
npm install
npm run test:lifecycle   # or: node examples/source-lifecycle.test.js
```

Note: on Node 17+ the webpack 4 toolchain needs the OpenSSL legacy provider, e.g.
`NODE_OPTIONS=--openssl-legacy-provider npm run dev`.
