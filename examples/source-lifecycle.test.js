/* eslint-disable no-console */
/**
 * source-lifecycle.test.js
 *
 * Runnable, dependency-light verification for the scheduled-source lifecycle
 * fix in r-audio. It drives the REAL library classes
 * (ROscillator / RBufferSource / RGain and the shared node registry) through
 * their React lifecycle methods with a small in-memory Web Audio mock, and
 * reproduces the required topology:
 *
 *   ROscillator ─┐
 *                ├─► RGain ─► AudioContext.destination
 *   RBufferSource┘
 *
 * i.e. two sources feed the SAME RGain, exactly like
 * <RPipeline><RSplit><ROscillator/><RBufferSource/></RSplit><RGain/></RPipeline>.
 *
 * Run from the repository root after `npm install`:
 *
 *   node examples/source-lifecycle.test.js
 *
 * The script exits non-zero if any assertion fails. It has no test-framework
 * or browser dependency; babel-register (shipped via babel-cli in
 * devDependencies) transpiles the ES-module/JSX sources on the fly.
 */

'use strict';

/* ------------------------------------------------------------------ */
/* Minimal Web Audio mock: tracks listeners, connections and scheduling */
/* ------------------------------------------------------------------ */

class MockAudioParam {
  constructor(value) {
    this.value = value;
    this.events = [];
  }
  setValueAtTime(value, time) { this.events.push(['setValueAtTime', value, time]); this.value = value; }
  linearRampToValueAtTime(value, time) { this.events.push(['linearRampToValueAtTime', value, time]); }
  exponentialRampToValueAtTime(value, time) { this.events.push(['exponentialRampToValueAtTime', value, time]); }
  cancelScheduledValues(time) { this.events.push(['cancelScheduledValues', time]); }
}

class MockAudioNode {
  constructor(context, kind) {
    this.context = context;
    this.kind = kind;
    this.nodeType = kind === 'gain' ? 1 : 0;
    this.listeners = { ended: [] };
    this.outgoing = []; // { target, args }
    this.startCalls = [];
    this.stopCalls = [];
    this.disconnectCalls = 0;
  }

  addEventListener(type, listener) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(listener);
  }

  removeEventListener(type, listener) {
    const list = this.listeners[type] || [];
    const i = list.indexOf(listener);
    if (i !== -1) list.splice(i, 1);
  }

  /** Simulate the browser dispatching an event (e.g. `ended`). */
  emit(type, event) {
    const list = (this.listeners[type] || []).slice();
    list.forEach(fn => fn(event || { type }));
  }

  hasListener(type, fn) {
    return (this.listeners[type] || []).indexOf(fn) !== -1;
  }

  connect(target, ...args) {
    this.outgoing.push({ target, args });
    return target;
  }

  disconnect(target) {
    this.disconnectCalls += 1;
    if (arguments.length === 0 || target === undefined) {
      this.outgoing = [];
    } else {
      this.outgoing = this.outgoing.filter(edge => edge.target !== target);
    }
  }

  start(when, offset, duration) {
    this.startCalls.push({ when, offset, duration });
  }

  stop(when) {
    this.stopCalls.push({ when });
  }

  connectionsTo(target) {
    return this.outgoing.filter(edge => edge.target === target);
  }
}

class MockOscillatorNode extends MockAudioNode {
  constructor(context) {
    super(context, 'oscillator');
    this.frequency = new MockAudioParam(440);
    this.detune = new MockAudioParam(0);
    this.type = 'sine';
    this.periodicWave = null;
    this.setPeriodicWaveCalls = [];
  }
  setPeriodicWave(wave) {
    this.periodicWave = wave;
    this.setPeriodicWaveCalls.push(wave);
  }
}

class MockBufferSourceNode extends MockAudioNode {
  constructor(context) {
    super(context, 'buffer-source');
    this.buffer = null;
    this.playbackRate = new MockAudioParam(1);
    this.detune = new MockAudioParam(0);
    this.loop = false;
    this.loopStart = 0;
    this.loopEnd = 0;
  }
}

class MockConstantSourceNode extends MockAudioNode {
  constructor(context) {
    super(context, 'constant-source');
    this.offset = new MockAudioParam(0);
  }
}

class MockGainNode extends MockAudioNode {
  constructor(context) {
    super(context, 'gain');
    this.gain = new MockAudioParam(1);
  }
}

class MockAudioBuffer {
  constructor(numberOfChannels, length, sampleRate) {
    this.numberOfChannels = numberOfChannels;
    this.length = length;
    this.duration = length / sampleRate;
    this.sampleRate = sampleRate;
    this._data = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  getChannelData(channel) { return this._data[channel]; }
}

class MockAudioContext {
  constructor() {
    this.currentTime = 0;
    this.sampleRate = 44100;
    this.destination = new MockAudioNode(this, 'destination');
    this.destination.gain = new MockAudioParam(1);
    this.created = { oscillator: [], bufferSource: [], gain: [], constantSource: [] };
  }
  resume() { return Promise.resolve(); }
  suspend() { return Promise.resolve(); }
  createOscillator() {
    const node = new MockOscillatorNode(this);
    this.created.oscillator.push(node);
    return node;
  }
  createBufferSource() {
    const node = new MockBufferSourceNode(this);
    this.created.bufferSource.push(node);
    return node;
  }
  createConstantSource() {
    const node = new MockConstantSourceNode(this);
    this.created.constantSource.push(node);
    return node;
  }
  createGain() {
    const node = new MockGainNode(this);
    this.created.gain.push(node);
    return node;
  }
  createBuffer(channels, length, sampleRate) {
    return new MockAudioBuffer(channels, length, sampleRate);
  }
  decodeAudioData(arrayBuffer) {
    return Promise.resolve(this.createBuffer(1, Math.floor(this.sampleRate * 0.5), this.sampleRate));
  }
}

/* ----------------------- Load the library sources ----------------------- */

// The library reads `window.AudioContext` at module-evaluation time and
// uses the `AudioParam` global in RAudioNode.updateParams.
global.window = global;
global.window.AudioContext = MockAudioContext;
global.AudioContext = MockAudioContext;
global.AudioParam = MockAudioParam;
global.window.AudioParam = MockAudioParam;

// Transpile the ES-module + JSX sources with the project's own Babel 6 setup.
require('babel-register')({
  presets: [
    require.resolve('babel-preset-react'),
    require.resolve('babel-preset-env')
  ],
  ignore: /node_modules/
});

const assert = require('assert');
const {
  ROscillator,
  RBufferSource,
  RGain
} = require('../index.js');

/* ------------------------------- Test kit ------------------------------- */

const results = [];

let nextSymbol = 0;
const makeIdentifier = label => Symbol(`${label}-${nextSymbol++}`);

/**
 * Builds a mock React context value identical in shape to what
 * RAudioContext.getChildContext() provides.
 */
function makeContext(audio) {
  return { audio, nodes: new Map(), debug: false };
}

/**
 * Mirrors RPipeline.resolvePointer + the RSplit destination wiring:
 * a source branch resolves the shared RGain identifier through the registry.
 */
const destinationToGain = (nodes, gainIdentifier) => () => nodes.get(gainIdentifier);

/** Total `start()` calls across every node generation of one source. */
function totalStarts(audio, kind) {
  return audio.created[kind].reduce((sum, node) => sum + node.startCalls.length, 0);
}

/** Drives a class component through the same lifecycle order React uses. */
function mountComponent(Component, props, context) {
  const instance = new Component(props);
  instance.context = context;
  instance.componentWillMount();
  instance.componentDidMount();
  return instance;
}

function rerender(instance, nextProps) {
  const prevProps = instance.props;
  instance.componentWillReceiveProps(nextProps);
  instance.componentWillUpdate(nextProps, {});
  instance.props = nextProps;
  instance.componentDidUpdate(prevProps, {});
  return instance;
}

function unmount(instance) {
  instance.componentWillUnmount();
}

const edgeTo = (node, target) => node && node.connectionsTo(target).length > 0;

/* --------------------------------- A1 ----------------------------------- */
/* Buffer source ends naturally -> fresh node, registry + link updated        */

function runA1() {
  console.log('\nA1: RBufferSource rebuilds after `ended` and refreshes registry/link');
  const audio = new MockAudioContext();
  const context = makeContext(audio);
  const gainId = makeIdentifier('shared-gain');
  const bufferId = makeIdentifier('buffer-source');
  const bufferA = audio.createBuffer(1, 4410, 44100);

  const gain = mountComponent(RGain, {
    identifier: gainId,
    gain: 0.35,
    destination: () => audio.destination
  }, context);
  const gainNode = gain.node;
  assert.strictEqual(context.nodes.get(gainId), gainNode, 'RGain registered under its identifier');
  assert(edgeTo(gainNode, audio.destination), 'RGain connected to context destination');

  let endedCallbacks = 0;
  const bufferSource = mountComponent(RBufferSource, {
    identifier: bufferId,
    buffer: bufferA,
    start: 0,
    duration: 0.2,
    destination: destinationToGain(context.nodes, gainId),
    onEnded: () => { endedCallbacks += 1; }
  }, context);

  const firstNode = bufferSource.node;
  assert.strictEqual(context.nodes.get(bufferId), firstNode, 'initial buffer node registered');
  assert.strictEqual(audio.created.bufferSource.length, 1);
  assert(edgeTo(firstNode, gainNode), 'initial buffer source connected to shared RGain');
  assert.strictEqual(firstNode.startCalls.length, 1, 'buffer source scheduled once on mount');

  // Simulate natural end of the first node.
  firstNode.emit('ended', { type: 'ended' });

  const secondNode = bufferSource.node;
  assert.notStrictEqual(secondNode, firstNode, 'a brand new node was created after ended');
  assert.strictEqual(audio.created.bufferSource.length, 2, 'one additional BufferSourceNode created');
  assert.strictEqual(context.nodes.get(bufferId), secondNode,
    'registry identifier now points at the rebuilt node');
  assert.strictEqual(bufferSource.props.identifier, bufferId);
  assert(edgeTo(secondNode, gainNode), 'rebuilt buffer node reconnected to the same RGain');
  assert.strictEqual(edgeTo(firstNode, gainNode), false, 'old node no longer connected to RGain');
  assert.strictEqual(firstNode.listeners.ended.length, 0, 'ended listener removed from old node');
  assert.strictEqual(endedCallbacks, 1, 'consumer onEnded prop invoked once');

  // A second `ended` dispatch on the spent old node must be a no-op: its
  // listener was removed during rebuild.
  firstNode.emit('ended', { type: 'ended' });
  assert.strictEqual(bufferSource.node, secondNode, 'old node event cannot trigger another rebuild');
  assert.strictEqual(audio.created.bufferSource.length, 2);

  return { audio, context, gain, gainNode, bufferSource, bufferId };
}

/* --------------------------------- A2 ----------------------------------- */
/* Oscillator: stop/end then a new `start` replays on a fresh connected node */

function runA2() {
  console.log('\nA2: ROscillator replays after stop/end with a new start time');
  const audio = new MockAudioContext();
  const context = makeContext(audio);
  const gainId = makeIdentifier('shared-gain-osc');
  const oscId = makeIdentifier('oscillator');

  const gain = mountComponent(RGain, {
    identifier: gainId,
    gain: 0.5,
    destination: () => audio.destination
  }, context);
  const gainNode = gain.node;

  const osc = mountComponent(ROscillator, {
    identifier: oscId,
    frequency: 440,
    type: 'triangle',
    start: 0,
    stop: 0.1,
    destination: destinationToGain(context.nodes, gainId)
  }, context);

  const nodeV1 = osc.node;
  assert.strictEqual(context.nodes.get(oscId), nodeV1);
  assert.strictEqual(nodeV1.startCalls.length, 1, 'oscillator started on mount');
  assert.strictEqual(nodeV1.stopCalls.length, 1, 'oscillator stop scheduled');
  assert(edgeTo(nodeV1, gainNode), 'oscillator connected to shared RGain');

  // The scheduled stop completes -> browser fires `ended`.
  nodeV1.emit('ended', { type: 'ended' });
  const nodeV2 = osc.node;
  assert.notStrictEqual(nodeV2, nodeV1, 'oscillator rebuilt after ended');
  assert.strictEqual(context.nodes.get(oscId), nodeV2, 'registry points at rebuilt oscillator');
  assert(edgeTo(nodeV2, gainNode), 'rebuilt oscillator connected to RGain');

  // Parent gives a later `start` (and a later `stop`) after the end callback.
  rerender(osc, {
    identifier: oscId,
    frequency: 440,
    type: 'triangle',
    start: 1.5,
    stop: 2.0,
    destination: destinationToGain(context.nodes, gainId)
  });

  assert.strictEqual(osc.node, nodeV2, 'replay reuses the rebuilt node until it ends again');
  assert.strictEqual(nodeV2.startCalls.length, 1, 'rebuilt node started exactly once for the new start');
  assert.deepStrictEqual(nodeV2.startCalls[0].when, 1.5, 'new start time forwarded to node.start');
  assert.strictEqual(nodeV2.stopCalls.length, 1, 'new stop scheduled on the rebuilt node');
  assert(edgeTo(nodeV2, gainNode), 'output chain still connected after replay');
  assert.strictEqual(context.nodes.get(oscId), nodeV2, 'registry still consistent after replay');

  // End the second playback and replay once more to prove the loop repeats.
  nodeV2.emit('ended', { type: 'ended' });
  const nodeV3 = osc.node;
  assert.notStrictEqual(nodeV3, nodeV2);
  assert.strictEqual(context.nodes.get(oscId), nodeV3);
  assert(edgeTo(nodeV3, gainNode));
  rerender(osc, {
    identifier: oscId,
    frequency: 440,
    type: 'triangle',
    start: 3,
    destination: destinationToGain(context.nodes, gainId)
  });
  assert.strictEqual(nodeV3.startCalls.length, 1, 'second replay started once');
  assert.deepStrictEqual(nodeV3.startCalls[0].when, 3);

  return { audio, context, gainNode, osc, oscId };
}

/* --------------------------------- A3 ----------------------------------- */
/* Changing the buffer prop rebuilds + reschedules, no old-node residue     */

function runA3() {
  console.log('\nA3: RBufferSource rebuilds and reschedules when `buffer` changes');
  const audio = new MockAudioContext();
  const context = makeContext(audio);
  const gainId = makeIdentifier('gain-a3');
  const bufId = makeIdentifier('buffer-a3');
  const bufferA = audio.createBuffer(1, 1024, 44100);
  const bufferB = audio.createBuffer(2, 2048, 44100);

  const gain = mountComponent(RGain, {
    identifier: gainId, gain: 0.4, destination: () => audio.destination
  }, context);
  const gainNode = gain.node;

  const src = mountComponent(RBufferSource, {
    identifier: bufId,
    buffer: bufferA,
    start: 0,
    destination: destinationToGain(context.nodes, gainId)
  }, context);

  const nodeA = src.node;
  assert.strictEqual(nodeA.buffer, bufferA, 'initial buffer assigned');
  assert.strictEqual(nodeA.startCalls.length, 1);

  // Replace the buffer while playback is (scheduled to be) running.
  rerender(src, {
    identifier: bufId,
    buffer: bufferB,
    start: 0,
    destination: destinationToGain(context.nodes, gainId)
  });

  const nodeB = src.node;
  assert.notStrictEqual(nodeB, nodeA, 'buffer swap created a new source node');
  assert.strictEqual(audio.created.bufferSource.length, 2);
  assert.strictEqual(nodeB.buffer, bufferB, 'new node carries the new buffer');
  assert.strictEqual(context.nodes.get(bufId), nodeB, 'registry points at the new node');
  assert(edgeTo(nodeB, gainNode), 'new node connected to RGain');
  assert.strictEqual(edgeTo(nodeA, gainNode), false, 'old node disconnected from RGain');
  assert.strictEqual(nodeA.listeners.ended.length, 0, 'old node ended listener removed');
  assert.strictEqual(nodeB.startCalls.length, 1, 'new node scheduled once with the new buffer');

  // The old node ending later must not clobber the new node/registry.
  nodeA.emit('ended', { type: 'ended' });
  assert.strictEqual(src.node, nodeB, 'stale old-node ended event ignored');
  assert.strictEqual(context.nodes.get(bufId), nodeB);

  // Rapid A -> B -> C switches in one synchronous burst: each switch tears
  // down its predecessor; only the final node remains registered/connected
  // and it gets exactly one start.
  const bufferC = audio.createBuffer(1, 512, 22050);
  rerender(src, { identifier: bufId, buffer: bufferC, start: 0, destination: destinationToGain(context.nodes, gainId) });
  const nodeC = src.node;
  assert.notStrictEqual(nodeC, nodeB);
  rerender(src, { identifier: bufId, buffer: bufferA, start: 0, destination: destinationToGain(context.nodes, gainId) });
  const nodeD = src.node;
  assert.notStrictEqual(nodeD, nodeC);
  assert.strictEqual(context.nodes.get(bufId), nodeD, 'registry ends on the last rebuilt node');
  assert(edgeTo(nodeD, gainNode), 'final node connected to RGain');
  assert.strictEqual(edgeTo(nodeC, gainNode), false, 'intermediate node disconnected');
  assert.strictEqual(nodeD.startCalls.length, 1, 'final node started exactly once');

  return { audio, context, gainNode, src, bufId };
}

/* --------------------------------- A4 ----------------------------------- */
/* Unmount removes listeners and registry entry; late ended is harmless      */

function runA4() {
  console.log('\nA4: unmount cleans listeners and the registry entry');
  const audio = new MockAudioContext();
  const context = makeContext(audio);
  const gainId = makeIdentifier('gain-a4');
  const oscId = makeIdentifier('osc-a4');
  const bufId = makeIdentifier('buf-a4');
  const buffer = audio.createBuffer(1, 1024, 44100);

  const gain = mountComponent(RGain, {
    identifier: gainId, gain: 0.5, destination: () => audio.destination
  }, context);

  const osc = mountComponent(ROscillator, {
    identifier: oscId, start: 0, frequency: 330,
    destination: destinationToGain(context.nodes, gainId)
  }, context);
  const buf = mountComponent(RBufferSource, {
    identifier: bufId, buffer, start: 0,
    destination: destinationToGain(context.nodes, gainId)
  }, context);

  const oscNode = osc.node;
  const bufNode = buf.node;
  assert(context.nodes.has(oscId) && context.nodes.has(bufId));

  unmount(osc);
  unmount(buf);

  assert.strictEqual(context.nodes.has(oscId), false, 'oscillator identifier removed from registry');
  assert.strictEqual(context.nodes.has(bufId), false, 'buffer identifier removed from registry');
  assert.strictEqual(oscNode.listeners.ended.length, 0, 'oscillator ended listener removed');
  assert.strictEqual(bufNode.listeners.ended.length, 0, 'buffer ended listener removed');
  assert.strictEqual(edgeTo(oscNode, gain.node), false, 'oscillator disconnected on unmount');
  assert.strictEqual(edgeTo(bufNode, gain.node), false, 'buffer disconnected on unmount');

  // Late ended events on the detached nodes must not rebuild/re-register.
  oscNode.emit('ended', { type: 'ended' });
  bufNode.emit('ended', { type: 'ended' });
  assert.strictEqual(osc.node, oscNode, 'unmounted oscillator did not rebuild');
  assert.strictEqual(buf.node, bufNode, 'unmounted buffer did not rebuild');
  assert.strictEqual(context.nodes.has(oscId), false, 'registry stays clean after late event');
  assert.strictEqual(context.nodes.has(bufId), false, 'registry stays clean after late event');

  // The surviving shared RGain is still registered and connected.
  assert.strictEqual(context.nodes.get(gainId), gain.node);
  assert(edgeTo(gain.node, audio.destination));
}

/* --------------------------------- A5 ----------------------------------- */
/* Rapid start updates before the scheduled cycle ends -> single start call  */

function runA5() {
  console.log('\nA5: rapid consecutive `start` updates do not double-schedule');
  const audio = new MockAudioContext();
  const context = makeContext(audio);
  const gainId = makeIdentifier('gain-a5');
  const oscId = makeIdentifier('osc-a5');
  mountComponent(RGain, {
    identifier: gainId, gain: 0.5, destination: () => audio.destination
  }, context);

  const osc = mountComponent(ROscillator, {
    identifier: oscId, start: 0, frequency: 440,
    destination: destinationToGain(context.nodes, gainId)
  }, context);
  const node = osc.node;

  // Several prop updates in the same commit burst while playback scheduled.
  rerender(osc, { identifier: oscId, start: 1, frequency: 440, destination: destinationToGain(context.nodes, gainId) });
  rerender(osc, { identifier: oscId, start: 2, frequency: 440, destination: destinationToGain(context.nodes, gainId) });
  rerender(osc, { identifier: oscId, start: 3, frequency: 440, destination: destinationToGain(context.nodes, gainId) });

  assert.strictEqual(node.startCalls.length, 1, 'same node started only once despite rapid start changes');
  assert.strictEqual(osc.playbackScheduled, true, 'playbackScheduled stays consistent');
  assert.strictEqual(context.nodes.get(oscId), node, 'registry unchanged and consistent');

  // After the cycle ends and a rebuild happens, a burst of new start values
  // must still produce exactly one start on the fresh node.
  node.emit('ended', { type: 'ended' });
  const fresh = osc.node;
  assert.notStrictEqual(fresh, node);
  rerender(osc, { identifier: oscId, start: 10, frequency: 440, destination: destinationToGain(context.nodes, gainId) });
  rerender(osc, { identifier: oscId, start: 11, frequency: 440, destination: destinationToGain(context.nodes, gainId) });
  assert.strictEqual(fresh.startCalls.length, 1, 'fresh node started once across the burst');
  assert.deepStrictEqual(fresh.startCalls[0].when, 10, 'first new start value wins (guard semantics)');
  assert.strictEqual(context.nodes.get(oscId), fresh);
}

/* ------------------------- A6: combined scenario ------------------------- */
/* Two sources -> one RGain; end callbacks trigger replay; full invariant    */

function runA6() {
  console.log('\nA6: end-callback replay for two sources sharing one RGain');
  const audio = new MockAudioContext();
  const context = makeContext(audio);
  const gainId = makeIdentifier('shared-rgain');
  const oscId = makeIdentifier('demo-osc');
  const bufId = makeIdentifier('demo-buf');
  const buffer = audio.createBuffer(1, 8820, 44100);

  const gain = mountComponent(RGain, {
    identifier: gainId, gain: 0.3, destination: () => audio.destination
  }, context);
  const gainNode = gain.node;

  // Stable end handlers (the same function reference is kept across rerenders,
  // as a React class-method bound in the constructor would be). Each end
  // callback triggers another playback by supplying a fresh `start` value,
  // exactly like examples/source-lifecycle.js does in the browser.
  const tokens = { osc: 0, buf: 0 };
  const oscDestination = destinationToGain(context.nodes, gainId);
  const bufDestination = destinationToGain(context.nodes, gainId);

  const handleOscEnded = () => {
    tokens.osc += 1;
    rerender(osc, {
      identifier: oscId, frequency: 523.25, type: 'sine',
      start: 0.5 + tokens.osc * 0.5, duration: 0.2,
      destination: oscDestination, onEnded: handleOscEnded
    });
  };
  const handleBufEnded = () => {
    tokens.buf += 1;
    rerender(buf, {
      identifier: bufId, buffer,
      start: 0.5 + tokens.buf * 0.5, duration: 0.2,
      destination: bufDestination, onEnded: handleBufEnded
    });
  };

  const osc = mountComponent(ROscillator, {
    identifier: oscId, frequency: 523.25, type: 'sine', start: 0, duration: 0.2,
    destination: oscDestination, onEnded: handleOscEnded
  }, context);

  const buf = mountComponent(RBufferSource, {
    identifier: bufId, buffer, start: 0, duration: 0.2,
    destination: bufDestination, onEnded: handleBufEnded
  }, context);

  const assertGraphConsistent = (label, source, id) => {
    assert.strictEqual(context.nodes.get(id), source.node,
      `${label}: registry entry === current node`);
    assert(edgeTo(source.node, gainNode), `${label}: current node connected to shared RGain`);
  };

  assertGraphConsistent('osc initial', osc, oscId);
  assertGraphConsistent('buffer initial', buf, bufId);
  assert(edgeTo(gainNode, audio.destination), 'RGain connected to destination');
  assert.strictEqual(totalStarts(audio, 'oscillator'), 1);
  assert.strictEqual(totalStarts(audio, 'bufferSource'), 1);

  // Fire the end events; the consumer callbacks synchronously trigger replay.
  osc.node.emit('ended', { type: 'ended' });
  buf.node.emit('ended', { type: 'ended' });

  assert.strictEqual(tokens.osc, 1);
  assert.strictEqual(tokens.buf, 1);
  assertGraphConsistent('osc after first end+replay', osc, oscId);
  assertGraphConsistent('buffer after first end+replay', buf, bufId);
  // Each generation starts exactly once: initial node + rebuilt replay node.
  assert.strictEqual(totalStarts(audio, 'oscillator'), 2, 'osc played initial + replay');
  assert.strictEqual(totalStarts(audio, 'bufferSource'), 2, 'buffer played initial + replay');
  assert.strictEqual(osc.node.startCalls.length, 1, 'current osc generation started once');
  assert.strictEqual(buf.node.startCalls.length, 1, 'current buffer generation started once');

  // One more end/replay round through the persisted handlers.
  osc.node.emit('ended', { type: 'ended' });
  buf.node.emit('ended', { type: 'ended' });
  assert.strictEqual(tokens.osc, 2);
  assert.strictEqual(tokens.buf, 2);
  assertGraphConsistent('osc after second end+replay', osc, oscId);
  assertGraphConsistent('buffer after second end+replay', buf, bufId);
  assert.strictEqual(totalStarts(audio, 'oscillator'), 3);
  assert.strictEqual(totalStarts(audio, 'bufferSource'), 3);
  assert(edgeTo(gainNode, audio.destination), 'shared RGain output chain intact');

  console.log(`\n  Graph nodes registered: ${context.nodes.size} (RGain + 2 sources)`);
  console.log(`  Oscillator generations created: ${audio.created.oscillator.length}`);
  console.log(`  BufferSource generations created: ${audio.created.bufferSource.length}`);
}

/* --------------------------------- Run ----------------------------------- */

const suites = [
  ['A1 buffer ended -> registry + link rebuild', runA1],
  ['A2 oscillator stop/end -> new start replays', runA2],
  ['A3 buffer prop change -> rebuild + reschedule', runA3],
  ['A4 unmount -> listeners removed + registry cleaned', runA4],
  ['A5 rapid start updates -> single scheduling', runA5],
  ['A6 two sources -> one RGain, end-callback replay', runA6]
];

let failedCount = 0;
for (const [name, run] of suites) {
  try {
    run();
    results.push({ name, ok: true });
  } catch (err) {
    failedCount += 1;
    results.push({ name, ok: false, error: err });
    console.log(`\n  ✗ SUITE FAILED: ${name}`);
    console.log(`    ${err && err.stack ? err.stack.split('\n').slice(0, 6).join('\n    ') : err}`);
  }
}

const passed = results.filter(r => r.ok).length;
console.log(`\n${'='.repeat(64)}`);
console.log(`source-lifecycle suites: ${passed} passed, ${failedCount} failed`);
if (failedCount) {
  console.log('FAILED SUITES:');
  results.filter(r => !r.ok).forEach(f => console.log(`  - ${f.name}: ${f.error && f.error.message}`));
  process.exit(1);
}
console.log('All source-lifecycle registry/connectivity checks passed.');
console.log('The browser counterpart is examples/source-lifecycle.js (npm run dev -> #source-lifecycle).');
