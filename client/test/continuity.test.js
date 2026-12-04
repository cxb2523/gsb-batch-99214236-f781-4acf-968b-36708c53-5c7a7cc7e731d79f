import assert from "node:assert/strict";
import test from "node:test";
import { decodeOpusFrame, parseAudioConfig, WEB_AUDIO_FRAME_DURATION_MS, WebAudioClient } from "../browser/index.js";

const baseConfig = {
	v: 1,
	type: "audio:config",
	sessionId: "continuity-player",
	protocolVersion: 1,
	codec: "opus",
	sampleRateHz: 48_000,
	channels: 2,
};

function makeFrame(sequence, timestampUs, payload = [0xf8, 0xff, 0xfe, sequence & 0xff]) {
	const buf = Buffer.alloc(16 + payload.length);
	buf[0] = 0x5a; // 'Z'
	buf[1] = 0x49; // 'I'
	buf[2] = 0x01;
	buf[3] = 0x01;
	buf.writeUInt32BE(sequence >>> 0, 4);
	buf.writeBigUInt64BE(BigInt(timestampUs), 8);
	buf.set(payload, 16);
	return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function createClient() {
	const posted = [];
	class FakeAudioWorkletNode {
		port = {
			postMessage(message) {
				posted.push(message);
			},
		};
		connect() {}
		disconnect() {}
	}
	const originalAudioWorkletNode = globalThis.AudioWorkletNode;
	globalThis.AudioWorkletNode = FakeAudioWorkletNode;
	const client = new WebAudioClient({
		audioContextFactory: () => ({
			sampleRate: 48_000,
			state: "running",
			destination: {},
			audioWorklet: { async addModule() {} },
			async resume() {},
			async close() {
				this.state = "closed";
			},
		}),
		opusDecoderFactory: () => ({
			async initialize() {},
			decode() {
				return { samples: new Float32Array(960 * 2), samplesDecoded: 960, peak: 0.5 };
			},
			reset() {},
			free() {},
		}),
	});
	const restore = () => {
		if (originalAudioWorkletNode === undefined) delete globalThis.AudioWorkletNode;
		else globalThis.AudioWorkletNode = originalAudioWorkletNode;
	};
	return { client, posted, restore };
}

test("parseAudioConfig exposes the reconnect continuity anchor and rejects malformed anchor fields", () => {
	const anchored = parseAudioConfig({
		...baseConfig,
		frameDurationMs: 20,
		streamStartSequence: 1234,
		streamStartTimestampUs: 24_680_000,
	});
	assert.equal(anchored.streamStartSequence, 1234);
	assert.equal(anchored.streamStartTimestampUs, 24_680_000n);
	assert.equal(anchored.frameDurationMs, WEB_AUDIO_FRAME_DURATION_MS);

	// Millisecond-only anchor is converted to microseconds.
	const msAnchored = parseAudioConfig({ ...baseConfig, streamStartSequence: 7, streamStartTimestampMs: 140 });
	assert.equal(msAnchored.streamStartTimestampUs, 140_000n);
	assert.equal(msAnchored.streamStartSequence, 7);

	// Older publishers omit the anchor: the client falls back to a 0/0 origin without failing.
	const legacy = parseAudioConfig(baseConfig);
	assert.equal(legacy.streamStartSequence, 0);
	assert.equal(legacy.streamStartTimestampUs, 0n);

	assert.throws(() => parseAudioConfig({ ...baseConfig, streamStartSequence: -1 }), /invalid stream start sequence/i);
	assert.throws(() => parseAudioConfig({ ...baseConfig, streamStartSequence: 0x100000000 }), /invalid stream start sequence/i);
	assert.throws(() => parseAudioConfig({ ...baseConfig, streamStartTimestampUs: -5 }), /invalid stream start timestamp/i);
	assert.throws(() => parseAudioConfig({ ...baseConfig, frameDurationMs: 0 }), /invalid frame duration/i);
});

test("WebAudioClient adopts the audio:config anchor and accepts a continuous resumed stream", async () => {
	const { client, restore } = createClient();
	try {
		await client.createAudioOutput();
		client.receiveControlMessage(
			JSON.stringify({
				...baseConfig,
				streamStartSequence: 17,
				streamStartTimestampUs: 340_000,
			}),
		);
		await new Promise((resolve) => setTimeout(resolve, 10));

		let gapEvents = 0;
		client.addEventListener("sequencegap", () => gapEvents++);
		let timestampGapEvents = 0;
		client.addEventListener("timestampgap", () => timestampGapEvents++);

		// Frames resume exactly at the advertised anchor and advance by one 20ms frame each time.
		client.receiveOpusFrame(makeFrame(17, 340_000));
		client.receiveOpusFrame(makeFrame(18, 360_000));
		client.receiveOpusFrame(makeFrame(19, 380_000));

		assert.equal(gapEvents, 0, "continuous frames relative to the anchor must not raise sequence gaps");
		assert.equal(timestampGapEvents, 0, "continuous timestamps must not raise timestamp gaps");
		assert.equal(client.expectedSequence, 20);
		assert.equal(client.expectedTimestampUs, 400_000n);
	} finally {
		await client.disconnect();
		restore();
	}
});

test("WebAudioClient reports frames missed during a disconnect as a sequence gap instead of splicing", async () => {
	const { client, restore } = createClient();
	try {
		await client.createAudioOutput();
		client.receiveControlMessage(JSON.stringify({ ...baseConfig, streamStartSequence: 0, streamStartTimestampUs: 0 }));
		await new Promise((resolve) => setTimeout(resolve, 10));
		client.receiveOpusFrame(makeFrame(0, 0));
		client.receiveOpusFrame(makeFrame(1, 20_000));
		client.receiveOpusFrame(makeFrame(2, 40_000));

		// Reconnect: the publisher's anchor already points past the frames produced while disconnected.
		client.receiveControlMessage(JSON.stringify({ ...baseConfig, streamStartSequence: 10, streamStartTimestampUs: 200_000 }));
		const sequenceGaps = [];
		client.addEventListener("sequencegap", (event) => sequenceGaps.push(event.detail));

		// First frame matches the new anchor: no false alarm.
		client.receiveOpusFrame(makeFrame(10, 200_000));
		assert.equal(sequenceGaps.length, 0);

		// A hole inside the resumed stream is still detected.
		client.receiveOpusFrame(makeFrame(13, 260_000));
		assert.equal(sequenceGaps.length, 1);
		assert.deepEqual(sequenceGaps[0], { expectedSequence: 11, receivedSequence: 13 });
	} finally {
		await client.disconnect();
		restore();
	}
});

test("WebAudioClient detects timestamp discontinuities independently of sequence gaps", async () => {
	const { client, restore } = createClient();
	try {
		await client.createAudioOutput();
		client.receiveControlMessage(JSON.stringify({ ...baseConfig, streamStartSequence: 0, streamStartTimestampUs: 0 }));
		await new Promise((resolve) => setTimeout(resolve, 10));

		const timestampGaps = [];
		client.addEventListener("timestampgap", (event) => timestampGaps.push(event.detail));

		client.receiveOpusFrame(makeFrame(0, 0));
		// Same sequence lineage, but the timestamp jumps: the protocol exposes the drift.
		client.receiveOpusFrame(makeFrame(1, 80_000));
		assert.equal(timestampGaps.length, 1);
		assert.equal(timestampGaps[0].expectedTimestampUs, 20_000n);
		assert.equal(timestampGaps[0].receivedTimestampUs, 80_000n);

		// Expectations re-anchor on the received frame, so the next regular frame is clean.
		client.receiveOpusFrame(makeFrame(2, 100_000));
		assert.equal(timestampGaps.length, 1);
	} finally {
		await client.disconnect();
		restore();
	}
});

test("decodeOpusFrame still reports sequence gaps from the anchor-derived expectation", () => {
	const config = parseAudioConfig({ ...baseConfig, streamStartSequence: 5, streamStartTimestampUs: 100_000 });
	const clean = decodeOpusFrame(makeFrame(5, 100_000), config, 5);
	assert.equal(clean.sequenceGap, false);
	assert.equal(clean.timestampUs, 100_000n);

	const gap = decodeOpusFrame(makeFrame(9, 180_000), config, 6);
	assert.equal(gap.sequenceGap, true);
	assert.equal(gap.sequence, 9);
});
