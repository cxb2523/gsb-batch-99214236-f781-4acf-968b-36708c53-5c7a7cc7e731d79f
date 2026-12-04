import React from 'react';

import {
  RAudioContext,
  RBufferSource,
  RGain,
  ROscillator,
  RPipeline,
  RSplit
} from '../index.js';

/**
 * source-lifecycle example
 * ------------------------
 * Reproduces the reported lifecycle scenario with the normal JSX graph rules
 * (no pipeline/split wiring changes):
 *
 *   ROscillator ──┐
 *                 ├─► <RGain> ─► AudioContext.destination
 *   RBufferSource┘
 *
 * Both sources are branches of one <RSplit> inside an <RPipeline> whose last
 * child is a single shared <RGain>. When a source finishes, r-audio rebuilds
 * its underlying node, refreshes `context.nodes[identifier]` and reconnects
 * BEFORE the `onEnded` callback runs; the callback then triggers another
 * playback by supplying a fresh `start` value.
 *
 * The page runs the same invariants as examples/source-lifecycle.test.js and
 * prints PASS/FAIL lines. A connection spy installed on the AudioContext
 * factories records connect/disconnect edges so output-chain connectivity
 * can be checked even though the Web Audio API exposes no connection list.
 *
 * Run: `npm run dev`, open http://localhost:8080/#source-lifecycle and click
 * "Run lifecycle verification" (the click also resumes the AudioContext, as
 * browsers require a user gesture for audio).
 */

const MAX_REPLAYS = 2; // extra replays after the initial playback (3 runs/source)
const PLAY_SECONDS = 0.4; // short scheduled window so `ended` fires quickly

const styles = `
  .sl-wrap { font-family: sans-serif; font-size: 15px; line-height: 1.45; max-width: 960px; }
  .sl-panel { border: 1px solid #ccc; border-radius: 8px; padding: 14px 18px; margin: 12px 0; background: #fafafa; }
  .sl-controls button { font-size: 14px; padding: 7px 14px; margin: 4px 8px 4px 0; border-radius: 6px; border: 1px solid #888; background: #fff; cursor: pointer; }
  .sl-controls button.primary { background: #1f6feb; color: #fff; border-color: #1f6feb; font-weight: 600; }
  .sl-controls button:disabled { opacity: .5; cursor: default; }
  .sl-status { margin: 8px 0; font-weight: 600; }
  .sl-badge { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: 13px; margin-left: 8px; }
  .sl-badge.idle { background: #eee; color: #333; }
  .sl-badge.running { background: #fff3cd; color: #664d03; }
  .sl-badge.pass { background: #d1e7dd; color: #0f5132; }
  .sl-badge.fail { background: #f8d7da; color: #842029; }
  .sl-checks { list-style: none; padding: 0; margin: 10px 0 0; max-height: 320px; overflow: auto; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12.5px; }
  .sl-checks li { padding: 3px 6px; border-bottom: 1px dashed #e3e3e3; }
  .sl-checks li.ok { color: #0f5132; }
  .sl-checks li.bad { color: #842029; background: #fdecee; }
  .sl-checks code { color: #555; }
  .sl-graph { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 13px; background: #f0f0f0; border-radius: 6px; padding: 10px 14px; white-space: pre; }
`;

export default class SourceLifecycleExample extends React.Component {
  constructor(props) {
    super(props);

    this.audioContext = null;
    this.edges = [];
    this.checks = [];
    this.watchdog = null;

    this.oscRef = React.createRef();
    this.bufferRef = React.createRef();
    this.gainRef = React.createRef();

    this.state = {
      buffer: null,
      bufferReady: false,
      bufferFallback: false,
      oscStart: null,
      oscStop: null,
      bufStart: null,
      oscEnds: 0,
      bufEnds: 0,
      phase: 'idle', // idle | running | done
      checks: [],
      allPassed: false
    };

    // Stable bound handlers (r-audio invokes props.onEnded as props.onEnded(e),
    // so an unbound prototype method would lose the component `this`).
    this.handleInit = this.handleInit.bind(this);
    this.handleRun = this.handleRun.bind(this);
    this.handleReplayOsc = this.handleReplayOsc.bind(this);
    this.handleReplayBuf = this.handleReplayBuf.bind(this);
    this.handleAssertNow = this.handleAssertNow.bind(this);
    this.handleOscEnded = this.handleOscEnded.bind(this);
    this.handleBufEnded = this.handleBufEnded.bind(this);
  }

  componentDidMount() {
    if (typeof window !== 'undefined') {
      window.__sourceLifecycleExample = this;
    }
    this.loadBuffer();
  }

  componentWillUnmount() {
    if (this.watchdog) clearTimeout(this.watchdog);
  }

  /* ----------------------------- graph setup ---------------------------- */

  /**
   * Installs a lightweight connection spy on the context's node factories.
   * The patched nodes are the exact instances handed to the components and
   * stored in `context.nodes`, so edge records correspond to the live graph.
   */
  handleInit(audioContext) {
    this.audioContext = audioContext;
    const edges = [];
    this.edges = edges;

    const patchNode = node => {
      const originalConnect = node.connect;
      const originalDisconnect = node.disconnect;

      node.connect = (target, ...args) => {
        edges.push({ from: node, to: target });
        return originalConnect.apply(node, [target, ...args]);
      };

      node.disconnect = function disconnectSpy() {
        for (let i = edges.length - 1; i >= 0; i -= 1) {
          if (edges[i].from === node) edges.splice(i, 1);
        }
        return originalDisconnect.apply(node, arguments);
      };

      return node;
    };

    const wrapFactory = name => {
      const original = audioContext[name].bind(audioContext);
      audioContext[name] = () => patchNode(original());
    };

    wrapFactory('createOscillator');
    wrapFactory('createBufferSource');
    wrapFactory('createGain');
  }

  loadBuffer() {
    const ctx = this.audioContext;
    if (!ctx) return;

    const synthesize = () => {
      const length = Math.floor(ctx.sampleRate * 0.5);
      const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < length; i += 1) {
        const envelope = 1 - i / length;
        data[i] = Math.sin((2 * Math.PI * 440 * i) / ctx.sampleRate) * 0.4 * envelope;
      }
      this.setState({ buffer, bufferReady: true, bufferFallback: true });
    };

    fetch('/assets/audio/b.wav')
      .then(response => response.arrayBuffer())
      .then(arrayBuffer => Promise.resolve(ctx.decodeAudioData(arrayBuffer)))
      .then(buffer => {
        if (!buffer) { synthesize(); return; }
        this.setState({ buffer, bufferReady: true });
      })
      .catch(() => synthesize());
  }

  /* ---------------------------- verification ---------------------------- */

  pushCheck(label, ok, detail) {
    const record = { label, ok, detail: detail || '' };
    this.checks.push(record);
    this.setState({ checks: this.checks.slice() });
    // eslint-disable-next-line no-console
    console.log(`[source-lifecycle] ${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  }

  verifySource(label, ref, cycle) {
    const component = ref.current;
    const gainComponent = this.gainRef.current;

    if (!component || !component.node || !component.context) {
      this.pushCheck(`${label}#${cycle}: component and node available`, false, 'ref not mounted');
      return false;
    }

    const identifier = component.props.identifier;
    const registeredNode = component.context.nodes.get(identifier);
    const registryOk = registeredNode === component.node;
    this.pushCheck(
      `${label}#${cycle}: registry entry === current node`,
      registryOk,
      registryOk
        ? `${String(identifier)} -> ${component.node.constructor.name} (live)`
        : `registry=${registeredNode && registeredNode.constructor.name}, current=${component.node.constructor.name}`
    );

    const gainNode = gainComponent && gainComponent.node;
    const connectedToGain = !!gainNode && this.edges.some(edge => edge.from === component.node && edge.to === gainNode);
    this.pushCheck(
      `${label}#${cycle}: output chain connected to shared RGain`,
      connectedToGain,
      connectedToGain
        ? 'recorded connect() edge from current node to RGain'
        : 'no connect edge from current node to RGain'
    );

    const gainToDestination = !!gainNode &&
      this.edges.some(edge => edge.from === gainNode && edge.to === this.audioContext.destination);
    this.pushCheck(
      `RGain#${cycle}: RGain -> AudioContext.destination`,
      gainToDestination,
      gainToDestination ? 'recorded connect() edge to destination' : 'RGain not connected to destination'
    );

    return registryOk && connectedToGain && gainToDestination;
  }

  assertCurrentGraph() {
    this.verifySource('ROscillator', this.oscRef, 'manual');
    this.verifySource('RBufferSource', this.bufferRef, 'manual');
    const oscComponent = this.oscRef.current;
    const gainComponent = this.gainRef.current;
    if (oscComponent && oscComponent.context) {
      const nodes = oscComponent.context.nodes;
      const gainOk = gainComponent && nodes.get(gainComponent.props.identifier) === gainComponent.node;
      this.pushCheck(
        'RGain: registry entry === current node',
        !!gainOk,
        gainOk ? String(gainComponent.props.identifier) : 'RGain not found in registry'
      );
      // RSplit registers its list of branch identifiers as an Array under its
      // own identifier; the three audio nodes register their AudioNode.
      let arrayEntries = 0;
      nodes.forEach(value => { if (Array.isArray(value)) arrayEntries += 1; });
      this.pushCheck(
        `Registry contains the RSplit branch pointer array (map size ${nodes.size})`,
        arrayEntries === 1,
        `array entries=${arrayEntries}, size=${nodes.size}`
      );
    }
  }

  finishRun(forced) {
    if (this.watchdog) {
      clearTimeout(this.watchdog);
      this.watchdog = null;
    }
    const allPassed = this.checks.length > 0 && this.checks.every(check => check.ok);
    this.setState({ phase: 'done', allPassed });
    if (typeof window !== 'undefined') {
      window.__sourceLifecycleResult = {
        allPassed,
        forced: !!forced,
        checks: this.checks.slice(),
        oscEnds: this.state.oscEnds,
        bufEnds: this.state.bufEnds
      };
    }
    // eslint-disable-next-line no-console
    console.log(`[source-lifecycle] verification finished: ${this.checks.filter(c => c.ok).length}/${this.checks.length} checks passed${forced ? ' (watchdog)' : ''}`);
  }

  maybeFinish() {
    const expectedEnds = MAX_REPLAYS + 1;
    if (this.state.oscEnds >= expectedEnds && this.state.bufEnds >= expectedEnds) {
      this.finishRun(false);
    }
  }

  /* ------------------------------ actions ------------------------------- */

  handleRun() {
    const ctx = this.audioContext;
    if (!ctx) return;
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      ctx.resume();
    }

    this.checks = [];
    this.edges.length = 0;
    this.setState({
      checks: [],
      phase: 'running',
      allPassed: false,
      oscEnds: 0,
      bufEnds: 0
    });

    const startTime = ctx.currentTime + 0.12;
    // The oscillator is stopped with an explicit `stop` time (OscillatorNode
    // has no duration argument); the buffer source uses `duration` below.
    this.setState({
      started: true,
      oscStart: startTime,
      oscStop: startTime + PLAY_SECONDS,
      bufStart: startTime
    });

    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => this.finishRun(true), 9000);
  }

  handleReplayOsc() {
    const ctx = this.audioContext;
    if (!ctx) return;
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') ctx.resume();
    const start = ctx.currentTime + 0.08;
    this.setState({ oscStart: start, oscStop: start + PLAY_SECONDS });
  }

  handleReplayBuf() {
    const ctx = this.audioContext;
    if (!ctx) return;
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') ctx.resume();
    this.setState({ bufStart: ctx.currentTime + 0.08 });
  }

  handleAssertNow() {
    this.assertCurrentGraph();
  }

  handleOscEnded() {
    const ends = this.state.oscEnds + 1;
    this.setState({ oscEnds: ends });
    // r-audio has already rebuilt the node, updated the registry and
    // reconnected before invoking this callback.
    this.verifySource('ROscillator', this.oscRef, ends);

    if (ends <= MAX_REPLAYS) {
      const start = this.audioContext.currentTime + 0.15;
      this.setState({ oscStart: start, oscStop: start + PLAY_SECONDS });
    } else {
      this.maybeFinish();
    }
  }

  handleBufEnded() {
    const ends = this.state.bufEnds + 1;
    this.setState({ bufEnds: ends });
    this.verifySource('RBufferSource', this.bufferRef, ends);

    if (ends <= MAX_REPLAYS) {
      const nextStart = this.audioContext.currentTime + 0.15;
      this.setState({ bufStart: nextStart });
    } else {
      this.maybeFinish();
    }
  }

  /* -------------------------------- view -------------------------------- */

  render() {
    const { phase, checks, allPassed, oscEnds, bufEnds, bufferReady, bufferFallback } = this.state;
    const badgeClass = phase === 'running' ? 'running' : phase === 'done' ? (allPassed ? 'pass' : 'fail') : 'idle';
    const badgeText = phase === 'idle' ? 'not started' : phase === 'running' ? 'running…' : (allPassed ? 'ALL CHECKS PASSED' : 'CHECKS FAILED');

    return (
      <RAudioContext onInit={this.handleInit}>
        <style>{styles}</style>
        <article className="sl-wrap">
          <h1>Source lifecycle: registry &amp; reconnect after replay</h1>
          <p>
            <code>ROscillator</code> and <code>RBufferSource</code> are scheduled sources. After playback ends
            r-audio rebuilds the underlying node; the fix ensures the
            <code> context.nodes</code> registry entry is replaced with the new node <em>before</em>
            reconnection, listeners are removed and the registry entry is cleaned on unmount, and a fresh
            <code> start</code> / <code>buffer</code> triggers a clean rebuild and reschedule.
          </p>

          <div className="sl-graph">{'ROscillator (440Hz triangle) ─┐\n                              ├─► RGain (0.3) ─► destination\nRBufferSource (b.wav / synth) ─┘'}</div>

          <div className="sl-panel sl-controls">
            <button type="button" className="primary" onClick={this.handleRun} disabled={phase === 'running'}>
              {phase === 'running' ? 'Verification running…' : '▶ Run lifecycle verification'}
            </button>
            <button type="button" onClick={this.handleReplayOsc}>Replay oscillator</button>
            <button type="button" onClick={this.handleReplayBuf}>Replay buffer source</button>
            <button type="button" onClick={this.handleAssertNow}>Assert current graph</button>

            <div className="sl-status">
              Phase: {phase}
              <span className={`sl-badge ${badgeClass}`}>{badgeText}</span>
            </div>
            <div>
              Oscillator end cycles: <strong>{oscEnds}</strong> · Buffer end cycles: <strong>{bufEnds}</strong>
              {' '}· Buffer: {bufferReady ? (bufferFallback ? 'synthesized fallback' : 'decoded b.wav') : 'loading…'}
            </div>
            <p style={{ marginBottom: 0 }}>
              The automatic run plays each source {MAX_REPLAYS + 1} times; after every <code>onEnded</code> it
              re-checks registry identity and the recorded connect edges, then triggers the next playback.
              Results are also logged to the console with the <code>[source-lifecycle]</code> prefix and exposed
              as <code>window.__sourceLifecycleResult</code>.
            </p>
          </div>

          <ul className="sl-checks">
            {checks.map((check, index) => (
              <li key={index} className={check.ok ? 'ok' : 'bad'}>
                {check.ok ? 'PASS' : 'FAIL'} · {check.label}
                {check.detail ? <span> — <code>{check.detail}</code></span> : null}
              </li>
            ))}
          </ul>
        </article>

        <RPipeline>
          <RSplit>
            <ROscillator
              ref={this.oscRef}
              key="source-lifecycle-osc"
              frequency={440}
              type="triangle"
              start={this.state.oscStart}
              stop={this.state.oscStop}
              onEnded={this.handleOscEnded}
            />
            <RBufferSource
              ref={this.bufferRef}
              key="source-lifecycle-buf"
              buffer={this.state.buffer}
              start={this.state.bufStart}
              duration={PLAY_SECONDS}
              onEnded={this.handleBufEnded}
            />
          </RSplit>
          <RGain ref={this.gainRef} key="source-lifecycle-gain" gain={0.3} />
        </RPipeline>
      </RAudioContext>
    );
  }
}
