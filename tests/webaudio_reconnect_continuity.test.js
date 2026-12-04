const test = require("node:test");
const assert = require("node:assert/strict");
const { WebAudioConnection, decodeWebAudioOpusFrame, WEB_AUDIO_OPUS_FRAME_DURATION_MS } = require("../ziplayer/dist");
const { VoiceConnectionStatus } = require("@discordjs/voice");

function createFakeSocket(initialReadyState = 1) {
	const listeners = new Map();
	return {
		readyState: initialReadyState,
		bufferedAmount: 0,
		sent: [],
		open() {
			this.readyState = 1;
			for (const listener of listeners.get("open") ?? []) listener({});
		},
		close(code = 1000, reason = "") {
			this.readyState = 3;
			this.closed = true;
			for (const listener of listeners.get("close") ?? []) listener({ code, reason });
		},
		addEventListener(type, listener) {
			const entries = listeners.get(type) ?? new Set();
			entries.add(listener);
			listeners.set(type, entries);
		},
		removeEventListener(type, listener) {
			listeners.get(type)?.delete(listener);
		},
		send(data) {
			this.sent.push({ data, at: Date.now() });
		},
	};
}

// 20ms fullband stereo Opus packet (TOC 0xf8 = Config 31), last byte marks the frame index.
const opusPacket = (marker) => Buffer.from([0xf8, 0xff, 0xfe, marker & 0xff]);
const binaryFrames = (socket) => socket.sent.filter((message) => typeof message.data !== "string").map((m) => m.data);
const configMessages = (socket) =>
	socket.sent
		.filter((message) => typeof message.data === "string")
		.map((message) => JSON.parse(message.data))
		.filter((message) => message.type === "audio:config");
const flushMessages = (socket) =>
	socket.sent
		.filter((message) => typeof message.data === "string")
		.map((message) => JSON.parse(message.data))
		.filter((message) => message.type === "playback:flush");

const dispatch = (connection, count, startMarker = 0) => {
	for (let i = 0; i < count; i++) {
		connection.prepareAudioPacket(opusPacket(startMarker + i));
		connection.dispatchAudio();
	}
};

test("new socket receives an audio:config anchor and a strictly monotonic frame stream", () => {
	const connection = new WebAudioConnection({ sessionId: "anchor-session" });
	const socket = createFakeSocket();
	connection.attachSocket(socket);
	assert.equal(connection.state.status, VoiceConnectionStatus.Ready);

	const [config] = configMessages(socket);
	assert.equal(config.type, "audio:config");
	assert.equal(config.sessionId, "anchor-session");
	assert.equal(config.frameDurationMs, WEB_AUDIO_OPUS_FRAME_DURATION_MS);
	assert.equal(config.streamStartSequence, 0);
	assert.equal(config.streamStartTimestampUs, 0);
	assert.equal(config.streamStartTimestampMs, 0);

	dispatch(connection, 5);

	const frames = binaryFrames(socket).map((data) => decodeWebAudioOpusFrame(data));
	assert.equal(frames.length, 5);
	for (let i = 0; i < frames.length; i++) {
		assert.equal(frames[i].sequence, i, "sequence must increase by 1 per frame");
		assert.equal(frames[i].timestampUs, BigInt(i * 20_000), "timestamp must accumulate by the 20ms frame duration");
	}
	const anchor = connection.getSocketStreamState(socket);
	assert.equal(anchor.nextSequence, 5);
	assert.equal(anchor.nextTimestampUs, 100_000n);
	assert.equal(anchor.lastSequence, 4);
	assert.equal(anchor.lastTimestampUs, 80_000n);

	connection.destroy();
});

test("reconnecting socket is told the exact sequence/timestamp to resume from and the stream stays continuous", () => {
	const connection = new WebAudioConnection({ sessionId: "reconnect-session" });
	// A second listener keeps the connection Ready and the global stream advancing while the
	// reconnecting socket is detached (the Discord side shares the same AudioPlayer, so pacing
	// continues as long as any sink is attached).
	const keepAliveSocket = createFakeSocket();
	const oldSocket = createFakeSocket();
	connection.attachSocket(keepAliveSocket);
	connection.attachSocket(oldSocket);
	dispatch(connection, 10);
	assert.equal(binaryFrames(oldSocket).length, 10);
	const oldSentCount = oldSocket.sent.length;

	// Browser disconnects: its socket is detached while global counters keep advancing.
	connection.detachSocket(oldSocket);
	assert.equal(connection.state.status, VoiceConnectionStatus.Ready, "the remaining listener keeps the stream alive");
	dispatch(connection, 7); // frames 10..16 are produced while this listener is disconnected
	assert.equal(oldSocket.sent.length, oldSentCount, "detached socket must not receive frames produced after detach");

	// Browser reconnects with a brand new socket.
	const newSocket = createFakeSocket();
	connection.attachSocket(newSocket);
	assert.equal(connection.state.status, VoiceConnectionStatus.Ready);
	const [config] = configMessages(newSocket);
	assert.equal(config.streamStartSequence, 17, "anchor must point at the next global sequence, not restart at 0");
	assert.equal(config.streamStartTimestampUs, 17 * 20_000, "anchor timestamp must point at the next global media time");

	dispatch(connection, 5); // frames 17..21
	const frames = binaryFrames(newSocket).map((data) => decodeWebAudioOpusFrame(data));
	assert.equal(frames.length, 5);
	for (let i = 0; i < frames.length; i++) {
		assert.equal(frames[i].sequence, 17 + i, "frames for the new socket must continue the global sequence");
		assert.equal(frames[i].timestampUs, BigInt((17 + i) * 20_000), "timestamps must continue accumulating by frame duration");
	}
	// The first frame must match the audio:config anchor exactly.
	assert.equal(frames[0].sequence, config.streamStartSequence);
	assert.equal(Number(frames[0].timestampUs), config.streamStartTimestampUs);
	assert.equal(oldSocket.sent.length, oldSentCount, "the replaced socket never receives another message");

	connection.destroy();
});

test("a socket that missed frames while disconnected exposes the gap through the protocol anchor", () => {
	const connection = new WebAudioConnection({ sessionId: "gap-session" });
	const keepAliveSocket = createFakeSocket();
	const firstSocket = createFakeSocket();
	connection.attachSocket(keepAliveSocket);
	connection.attachSocket(firstSocket);
	dispatch(connection, 4); // sequences 0..3 delivered
	const lastReceived = decodeWebAudioOpusFrame(binaryFrames(firstSocket).at(-1));
	assert.equal(lastReceived.sequence, 3);
	connection.detachSocket(firstSocket);

	dispatch(connection, 6); // sequences 4..9 lost to this listener, stream continues for the other sink

	const reconnectedSocket = createFakeSocket();
	connection.attachSocket(reconnectedSocket);
	const [config] = configMessages(reconnectedSocket);
	// The receiver expected sequence 4 after its last frame 3; the anchor says 10, so the missing
	// range 4..9 is identifiable purely from protocol data.
	const expectedAfterLast = (lastReceived.sequence + 1) >>> 0;
	assert.equal(expectedAfterLast, 4);
	assert.equal(config.streamStartSequence, 10);
	assert.ok(config.streamStartSequence > expectedAfterLast, "anchor ahead of the receiver's next expectation signals a gap");
	assert.equal(config.streamStartSequence - expectedAfterLast, 6, "the gap size equals the frames produced while disconnected");

	dispatch(connection, 1);
	const [firstFrame] = binaryFrames(reconnectedSocket).map((data) => decodeWebAudioOpusFrame(data));
	assert.equal(firstFrame.sequence, 10);
	assert.equal(firstFrame.timestampUs, 200_000n);

	connection.destroy();
});

test("detaching a socket discards its queued backlog and the socket never emits again", () => {
	const connection = new WebAudioConnection({
		sessionId: "queue-clear-session",
		maxBufferedBytes: 10,
		maxQueuedPackets: 50,
	});
	const socket = createFakeSocket();
	connection.attachSocket(socket);
	socket.bufferedAmount = 10_000_000; // congested: every frame is parked in the per-socket queue
	dispatch(connection, 8);

	const internalQueue = connection["socketQueues"].get(socket);
	assert.ok(internalQueue, "queue map entry exists while attached");
	assert.equal(internalQueue.length, 8, "frames pile up behind the saturated socket");
	assert.equal(binaryFrames(socket).length, 0);

	const queuedFramesBeforeDetach = internalQueue.map((entry) => entry.frame);
	connection.detachSocket(socket);

	assert.equal(connection["socketQueues"].has(socket), false, "detach removes the queue entry entirely");
	assert.equal(connection["socketStreamStates"].has(socket), false, "detach removes the continuity state");
	assert.equal(connection.sockets.has(socket), false);

	// More frames produced after detach must never reach the old socket, even if its buffer drains.
	socket.bufferedAmount = 0;
	dispatch(connection, 5);
	assert.equal(socket.sent.length, 1, "only the original audio:config was ever sent to the removed socket");
	for (const frame of queuedFramesBeforeDetach) {
		assert.ok(!socket.sent.some((message) => message.data === frame), "queued frames must never be flushed to a removed socket");
	}

	connection.destroy();
});

test("flush empties queued frames for every attached socket and sends playback:flush to OPEN ones", () => {
	const connection = new WebAudioConnection({
		sessionId: "flush-session",
		maxBufferedBytes: 10,
		maxQueuedPackets: 50,
	});
	const openSocket = createFakeSocket(1);
	const secondOpenSocket = createFakeSocket(1);
	const connectingSocket = createFakeSocket(0); // CONNECTING: dispatch skips it, but it stays registered
	connection.attachSocket(openSocket);
	connection.attachSocket(secondOpenSocket);
	connection.attachSocket(connectingSocket);

	openSocket.bufferedAmount = 10_000_000;
	secondOpenSocket.bufferedAmount = 10_000_000;
	dispatch(connection, 6);
	assert.equal(connection["socketQueues"].get(openSocket).length, 6);
	assert.equal(connection["socketQueues"].get(secondOpenSocket).length, 6);
	assert.equal(connection["socketQueues"].get(connectingSocket).length, 0, "non-OPEN sockets are not dispatched yet");

	connection.flush("resource-changed");

	assert.equal(connection["socketQueues"].get(openSocket).length, 0, "open socket backlog is discarded");
	assert.equal(connection["socketQueues"].get(secondOpenSocket).length, 0, "every attached socket backlog is discarded");
	assert.equal(connection["socketQueues"].get(connectingSocket).length, 0);
	assert.equal(flushMessages(openSocket).length, 1);
	assert.equal(flushMessages(secondOpenSocket).length, 1);
	assert.equal(flushMessages(openSocket)[0].reason, "resource-changed");
	assert.equal(flushMessages(connectingSocket).length, 0, "CONNECTING sockets cannot be sent control messages yet");

	// After the flush, surviving frames start from the next global sequence with no stale backlog.
	const sequenceAtFlush = connection.getStats().sequence;
	dispatch(connection, 3); // socket stays congested: fresh frames are queued, none are stale backlog
	const queuedAfterFlush = connection["socketQueues"].get(openSocket);
	assert.equal(queuedAfterFlush.length, 3);
	assert.deepEqual(
		queuedAfterFlush.map((entry) => entry.sequence),
		[sequenceAtFlush, sequenceAtFlush + 1, sequenceAtFlush + 2],
	);
	assert.ok(queuedAfterFlush.every((entry) => entry.sequence >= sequenceAtFlush));
	assert.ok(queuedAfterFlush.every((entry) => entry.timestampUs === BigInt(entry.sequence * 20_000)));

	// The late socket registered while CONNECTING and could not receive frames during the handshake:
	// when it opens, its anchor is refreshed to the current global position and audio:config is sent.
	connectingSocket.open();
	const lateConfigs = configMessages(connectingSocket);
	assert.equal(lateConfigs.length, 1, "audio:config is sent when the CONNECTING socket opens");
	assert.equal(lateConfigs[0].streamStartSequence, connection.getStats().sequence);
	assert.equal(lateConfigs[0].streamStartTimestampUs, connection.getStats().sequence * 20_000);

	connection.destroy();
});

test("flush cannot deliver stale frames to a socket removed during a congested dispatch", () => {
	const connection = new WebAudioConnection({
		sessionId: "flush-removed-session",
		maxBufferedBytes: 10,
		maxQueuedPackets: 50,
	});
	const socket = createFakeSocket();
	connection.attachSocket(socket);
	socket.bufferedAmount = 10_000_000;
	dispatch(connection, 4);
	assert.equal(connection["socketQueues"].get(socket).length, 4);

	// Replace the listener while its backlog is still pending, then flush (as a source change would).
	connection.detachSocket(socket);
	connection.flush("resource-changed");
	assert.equal(socket.sent.length, 1, "removed socket received only its audio:config, never queued frames or a late flush");

	const replacement = createFakeSocket();
	connection.attachSocket(replacement);
	connection.flush("resource-changed");
	assert.equal(flushMessages(replacement).length, 1, "the flush reaches the replacement socket instead");

	connection.destroy();
});

test("frames delivered to two concurrent sockets are independently anchored and both monotonic", () => {
	const connection = new WebAudioConnection({ sessionId: "multi-socket-session" });
	const socketA = createFakeSocket();
	connection.attachSocket(socketA);
	dispatch(connection, 3);

	const socketB = createFakeSocket();
	connection.attachSocket(socketB); // joins mid-stream: anchor at sequence 3
	const [configB] = configMessages(socketB);
	assert.equal(configB.streamStartSequence, 3);
	assert.equal(configB.streamStartTimestampUs, 60_000);

	dispatch(connection, 4);

	const framesA = binaryFrames(socketA).map((data) => decodeWebAudioOpusFrame(data));
	const framesB = binaryFrames(socketB).map((data) => decodeWebAudioOpusFrame(data));
	assert.deepEqual(
		framesA.map((frame) => frame.sequence),
		[0, 1, 2, 3, 4, 5, 6],
	);
	assert.deepEqual(
		framesB.map((frame) => frame.sequence),
		[3, 4, 5, 6],
	);
	for (const frames of [framesA, framesB]) {
		for (let i = 1; i < frames.length; i++) {
			assert.equal(frames[i].sequence, frames[i - 1].sequence + 1);
			assert.equal(frames[i].timestampUs - frames[i - 1].timestampUs, 20_000n);
		}
	}

	connection.destroy();
});

test("drop-newest backpressure advances the socket anchor so the hole stays detectable", () => {
	const connection = new WebAudioConnection({
		sessionId: "drop-newest-session",
		maxBufferedBytes: 10,
		maxQueuedPackets: 2,
		dropPolicy: "drop-newest",
	});
	const socket = createFakeSocket();
	connection.attachSocket(socket);
	socket.bufferedAmount = 10_000_000;
	dispatch(connection, 6); // 2 queued, 4 dropped

	assert.ok(connection.getStats().droppedPackets >= 4);
	const anchor = connection.getSocketStreamState(socket);
	// Even though frames were withheld, the anchor tracks the global stream: the next frame this
	// socket accepts must be sequence 6, making the missing sequences observable on the receiver.
	assert.equal(anchor.nextSequence, 6);
	assert.equal(anchor.nextTimestampUs, 120_000n);

	connection.destroy();
});
