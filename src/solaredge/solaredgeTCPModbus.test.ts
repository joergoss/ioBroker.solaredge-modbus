/**
 * Tests for the persistent modbus connection (issue #13) against a minimal
 * in-process modbus TCP server. No inverter and no ioBroker needed.
 */

import { expect } from "chai";
import * as net from "net";
import { SolaredgeTCPModbus, RequestTimeoutError, ConnectionClosedError, OutOfSyncError } from "./solaredgeTCPModbus";
import identificationCapture from "./realDeviceIdentification.json";

type ServerMode = "normal" | "silent" | "exception" | "outofsync";

/** Minimal modbus TCP responder for read holding registers (function 0x03). */
class TestModbusServer {
	server: net.Server;
	connections = 0;
	requests: Array<{ start: number; length: number }> = [];
	/** shared arrival order of reads and writes */
	operations: string[] = [];
	/** recorded write multiple registers (0x10) calls, in arrival order */
	writes: Array<{ start: number; count: number; hex: string }> = [];
	/** behaviour per start address, everything else answers normally */
	behaviour = new Map<number, ServerMode>();
	/** optional real captured payload per start address (identification blocks) */
	capture = new Map<number, Buffer>();
	/** optional response delays to expose concurrent operations */
	delayByStart = new Map<number, number>();
	requestsInFlight = 0;
	maxRequestsInFlight = 0;
	port = 0;

	constructor() {
		this.server = net.createServer((socket) => {
			this.connections++;
			let rx = Buffer.alloc(0);
			socket.on("data", (chunk) => {
				rx = Buffer.concat([rx, chunk]);
				while (rx.length >= 12) {
					const length = rx.readUInt16BE(4);
					const total = 6 + length;
					if (rx.length < total) return;
					const frame = rx.subarray(0, total);
					rx = rx.subarray(total);
					const tid = frame.readUInt16BE(0);
					const unit = frame.readUInt8(6);
					const fn = frame.readUInt8(7);
					const start = frame.readUInt16BE(8);
					const count = frame.readUInt16BE(10);
					if (fn === 0x10) {
						// write multiple registers: record and acknowledge
						this.operations.push(`write:0x${start.toString(16)}`);
						const byteCount = frame.readUInt8(12);
						const data = frame.subarray(13, 13 + byteCount);
						this.writes.push({ start, count, hex: data.toString("hex") });
						this.requestsInFlight++;
						this.maxRequestsInFlight = Math.max(this.maxRequestsInFlight, this.requestsInFlight);
						const respond = () => {
							this.requestsInFlight--;
							const pdu = Buffer.alloc(5);
							pdu.writeUInt8(0x10, 0);
							pdu.writeUInt16BE(start, 1);
							pdu.writeUInt16BE(count, 3);
							const responseTid = (this.behaviour.get(start) ?? "normal") === "outofsync" ? (tid + 1) & 0xFFFF : tid;
							socket.write(this.frame(responseTid, unit, pdu));
						};
						const delay = this.delayByStart.get(start) ?? 0;
						if (delay > 0) {
							setTimeout(respond, delay);
						} else {
							respond();
						}
						continue;
					}
					this.requests.push({ start, length: count });
					this.operations.push(`read:0x${start.toString(16)}`);
					this.requestsInFlight++;
					this.maxRequestsInFlight = Math.max(this.maxRequestsInFlight, this.requestsInFlight);
					const mode = this.behaviour.get(start) ?? "normal";
					if (mode === "silent") {
						continue; // never answer -> client must time out
					}
					const respond = () => {
						this.requestsInFlight--;
						if (mode === "outofsync") {
							// Valid frame, but the transaction id belongs to a different
							// request. jsmodbus rejects this as OutOfSync.
							const data = Buffer.alloc(count * 2);
							socket.write(this.frame((tid + 1) & 0xFFFF, unit, Buffer.concat([Buffer.from([0x03, count * 2]), data])));
						} else if (mode === "exception") {
							const pdu = Buffer.from([0x83, 0x02]); // illegal data address
							socket.write(this.frame(tid, unit, pdu));
						} else {
							// always answer with the requested number of registers; captured
							// identification data is padded with zeros for longer blocks
							const data = Buffer.alloc(count * 2);
							const captured = this.capture.get(start);
							if (captured) {
								captured.copy(data, 0, 0, Math.min(captured.length, data.length));
							} else {
								for (let i = 0; i < count; i++) {
									data.writeUInt16BE((start + i) & 0xFFFF, i * 2);
								}
							}
							socket.write(this.frame(tid, unit, Buffer.concat([Buffer.from([0x03, count * 2]), data])));
						}
					};
					const delay = this.delayByStart.get(start) ?? 0;
					if (delay > 0) {
						setTimeout(respond, delay);
					} else {
						respond();
					}
				}
			});
		});
	}

	private frame(tid: number, unit: number, pdu: Buffer): Buffer {
		const mbap = Buffer.alloc(7);
		mbap.writeUInt16BE(tid, 0);
		mbap.writeUInt16BE(0, 2);
		mbap.writeUInt16BE(pdu.length + 1, 4);
		mbap.writeUInt8(unit, 6);
		return Buffer.concat([mbap, pdu]);
	}

	async listen(): Promise<void> {
		await new Promise<void>(resolve => this.server.listen(0, "127.0.0.1", resolve));
		this.port = (this.server.address() as net.AddressInfo).port;
	}

	async close(): Promise<void> {
		await new Promise<void>(resolve => this.server.close(() => resolve()));
	}
}

function logger(): ioBroker.Logger {
	return { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined, silly: () => undefined } as unknown as ioBroker.Logger;
}

function config(port: number): ioBroker.AdapterConfig {
	return {
		hostname: "127.0.0.1",
		port,
		unitId: 1,
		com_wait_pause: 0,
		main_loop_pause: 0,
		connection_timeout: 400,
		log_raw_registers: false,
		meter_count: 1,
		battery_count: 1,
		max_register_block_size: 0,
	} as ioBroker.AdapterConfig;
}

async function waitFor(predicate: () => boolean, description: string, timeoutMs = 1000): Promise<void> {
	const started = Date.now();
	while (!predicate()) {
		if (Date.now() - started > timeoutMs) {
			throw new Error(`timeout waiting for ${description}`);
		}
		await new Promise(resolve => setTimeout(resolve, 5));
	}
}

describe("SolaredgeTCPModbus persistent connection (issue #13)", () => {
	let server: TestModbusServer;
	let adapter: SolaredgeTCPModbus;

	beforeEach(async () => {
		server = new TestModbusServer();
		await server.listen();
		adapter = new SolaredgeTCPModbus(logger());
	});

	afterEach(async () => {
		adapter.close();
		await server.close();
	});

	it("reuses one tcp session across several poll cycles", async () => {
		await adapter.readAndWrite(config(server.port));
		await adapter.readAndWrite(config(server.port));
		await adapter.readAndWrite(config(server.port));

		expect(server.connections, "a new session per cycle was the old behaviour").to.equal(1);
		expect(adapter.isConnected()).to.be.true;
		expect(adapter.lastConnectedTimestamp).to.be.greaterThan(0);
		// six default blocks per cycle
		expect(server.requests).to.have.length(18);
	});

	it("decodes values from the reused connection", async () => {
		await adapter.readAndWrite(config(server.port));
		// the test server returns register number as value, so I_AC_Power (83) = 83
		// and its scale factor (84) = 84 is huge; just check the model was filled
		expect(adapter.SolaredgeData["common.C_DeviceAddress"].value).to.equal(68);
	});

	it("skips a block that answers with a modbus exception and keeps the session", async () => {
		server.behaviour.set(0xE100, "exception"); // battery 1 block 1
		await adapter.readAndWrite(config(server.port));

		expect(adapter.isConnected(), "a block level exception must not kill the session").to.be.true;
		expect(server.connections).to.equal(1);
		// all other blocks were still read
		expect(server.requests.some(r => r.start === 0)).to.be.true;
		expect(server.requests.some(r => r.start === 40123)).to.be.true;
	});

	it("discards an out-of-sync session without decoding a partial buffer (issue #33)", async () => {
		server.behaviour.set(0, "outofsync");
		let decodeCalls = 0;
		const originalUpdate = adapter.updateSolaredgeData.bind(adapter);
		adapter.updateSolaredgeData = async hr => {
			decodeCalls++;
			return originalUpdate(hr);
		};
		const warnings: string[] = [];
		adapter.log.warn = (message: string) => { warnings.push(message); };

		let thrown: unknown;
		try {
			await adapter.readAndWrite(config(server.port));
		} catch (e) {
			thrown = e;
		}

		expect(thrown, "a response with the wrong transaction id is connection-fatal").to.be.instanceOf(OutOfSyncError);
		expect(adapter.isConnected()).to.be.false;
		expect(server.requests, "no further block may start after OutOfSync").to.have.length(1);
		expect(decodeCalls, "the partial buffer must not be decoded").to.equal(0);
		expect(warnings, "one fatal error instead of a warning per remaining block").to.be.empty;

		server.behaviour.set(0, "normal");
		await adapter.readAndWrite(config(server.port));
		expect(server.connections, "the next cycle uses a fresh session").to.equal(2);
		expect(decodeCalls, "a valid cycle is decoded again").to.equal(1);
		expect(adapter.SolaredgeData["common.C_DeviceAddress"].value).to.equal(68);
	});

	it("times out an unanswered request, drops the session and reconnects", async () => {
		server.behaviour.set(0, "silent"); // inverter block never answers

		let thrown: unknown;
		try {
			await adapter.readAndWrite(config(server.port));
		} catch (e) {
			thrown = e;
		}
		expect(thrown, "an unanswered request must not hang forever").to.be.instanceOf(RequestTimeoutError);
		expect(adapter.isConnected()).to.be.false;

		// device recovers: the next cycle must work on a fresh connection
		server.behaviour.set(0, "normal");
		await adapter.readAndWrite(config(server.port));
		expect(adapter.isConnected()).to.be.true;
		expect(server.connections).to.equal(2);
	});

	it("aborts an unanswered request immediately on close and can reconnect (issue #31)", async () => {
		server.behaviour.set(0, "silent");
		const slowConfig = config(server.port);
		slowConfig.connection_timeout = 5000;
		let thrown: unknown;
		const polling = adapter.readAndWrite(slowConfig).catch(e => { thrown = e; });
		await waitFor(() => server.requests.some(r => r.start === 0), "the silent request");

		const closedAt = Date.now();
		adapter.close();
		await polling;

		expect(thrown, "close must settle the pending read, not wait for its 5 s timeout").to.be.instanceOf(ConnectionClosedError);
		expect(Date.now() - closedAt).to.be.lessThan(1000);
		expect(adapter.isConnected()).to.be.false;

		// close() is a cancellation boundary, not a permanent disabled state.
		server.behaviour.set(0, "normal");
		await adapter.readAndWrite(config(server.port));
		expect(adapter.isConnected()).to.be.true;
		expect(server.connections).to.equal(2);
	});

	it("aborts a pending TCP connect on close (issue #31)", async () => {
		const originalConnect = net.Socket.prototype.connect;
		let thrown: unknown;
		try {
			// A real Socket with a connect() that never emits "connect" gives us
			// the missing handshake without depending on external network timing.
			net.Socket.prototype.connect = function(this: net.Socket) { return this; };
			const slowConfig = config(server.port);
			slowConfig.connection_timeout = 5000;
			const connecting = adapter.readAndWrite(slowConfig).catch(e => { thrown = e; });

			const closedAt = Date.now();
			adapter.close();
			await connecting;

			expect(thrown, "close must reject the pending openConnection promise").to.be.instanceOf(ConnectionClosedError);
			expect(Date.now() - closedAt).to.be.lessThan(1000);
			expect(adapter.isConnected()).to.be.false;
		} finally {
			net.Socket.prototype.connect = originalConnect;
		}
	});

	it("aborts a long inter-request pause on close (issue #31)", async () => {
		adapter.close();
		let pauseScheduled = false;
		adapter = new SolaredgeTCPModbus(logger(), {
			setTimeout: (fn, ms) => {
				if (ms === 5000) pauseScheduled = true;
				return globalThis.setTimeout(fn, ms);
			},
			clearTimeout: handle => globalThis.clearTimeout(handle),
		});
		const slowConfig = config(server.port);
		slowConfig.com_wait_pause = 5000;
		let thrown: unknown;
		const polling = adapter.readAndWrite(slowConfig).catch(e => { thrown = e; });
		await waitFor(() => pauseScheduled, "the 5 s inter-request pause");

		const closedAt = Date.now();
		adapter.close();
		await polling;

		expect(thrown, "close must cancel com_wait_pause as well as socket I/O").to.be.instanceOf(ConnectionClosedError);
		expect(Date.now() - closedAt).to.be.lessThan(1000);
		expect(server.requests, "no further block may start after the cancelled pause").to.have.length(1);
	});

	it("reconnects when the peer closes the session between cycles", async () => {
		await adapter.readAndWrite(config(server.port));
		expect(server.connections).to.equal(1);

		adapter.close(); // simulates a dropped session
		expect(adapter.isConnected()).to.be.false;

		await adapter.readAndWrite(config(server.port));
		expect(server.connections).to.equal(2);
		expect(adapter.isConnected()).to.be.true;
	});

	it("writes queued control commands in FIFO order with the right bytes", async () => {
		// the queue used pop() (LIFO) before, which reordered control commands
		adapter.sendHoldingRegisterQueue.push({ register: 0xE004, value: Buffer.from([0x00, 0x01]) });
		adapter.sendHoldingRegisterQueue.push({ register: 0xE005, value: Buffer.from([0x00, 0x02]) });
		adapter.sendHoldingRegisterQueue.push({ register: 0xE006, value: Buffer.from([0x00, 0x03]) });

		await adapter.readAndWrite(config(server.port));

		expect(server.writes.map(w => w.start)).to.deep.equal([0xE004, 0xE005, 0xE006]);
		expect(server.writes.map(w => w.hex)).to.deep.equal(["0001", "0002", "0003"]);
		expect(adapter.sendHoldingRegisterQueue).to.have.length(0);
		// the read cycle still happened afterwards on the same session
		expect(server.connections).to.equal(1);
		expect(server.requests.some(r => r.start === 0)).to.be.true;
	});

	it("closes the session after an out-of-sync control write (issue #33)", async () => {
		server.behaviour.set(0xE004, "outofsync");
		adapter.sendHoldingRegisterQueue.push({ register: 0xE004, value: Buffer.from([0x00, 0x01]) });
		let thrown: unknown;
		try {
			await adapter.readAndWrite(config(server.port));
		} catch (e) {
			thrown = e;
		}
		expect(thrown).to.be.instanceOf(OutOfSyncError);
		expect(adapter.isConnected()).to.be.false;
		expect(server.requests, "no register read may start after the failed write").to.be.empty;

		server.behaviour.set(0xE004, "normal");
		await adapter.readAndWrite(config(server.port));
		expect(server.connections).to.equal(2);
	});

	it("serializes detection, polling and control writes on the shared session (issue #35)", async () => {
		for (const block of Object.values(identificationCapture.blocks)) {
			server.capture.set(block.start, Buffer.from(block.hex, "hex"));
		}
		server.delayByStart.set(0xE100, 50);
		server.delayByStart.set(0xE004, 50);
		server.delayByStart.set(0, 50);
		adapter.sendHoldingRegisterQueue.push({ register: 0xE004, value: Buffer.from([0x00, 0x01]) });
		adapter.sendHoldingRegisterQueue.push({ register: 0xE005, value: Buffer.from([0x00, 0x02]) });

		const [detected] = await Promise.all([
			adapter.detectDevices(config(server.port)),
			adapter.readAndWrite(config(server.port)),
		]);

		expect(server.maxRequestsInFlight, "no read or write may overlap another operation").to.equal(1);
		expect(server.operations.slice(0, 8), "detection, writes and polling remain atomic and ordered").to.deep.equal([
			"read:0xe100", "read:0xe200", "read:0x9cbb", "read:0x9d69", "read:0x9e17",
			"write:0xe004", "write:0xe005", "read:0x0",
		]);
		expect(server.writes.map(write => write.start), "control writes retain FIFO order").to.deep.equal([0xE004, 0xE005]);
		expect(detected.batteries, "poll data must not corrupt detection via the shared buffer").to.deep.equal([1]);
		expect(detected.meters).to.deep.equal([1]);
	});

	it("rejects operations queued before close and allows a fresh reconnect (issue #35)", async () => {
		server.behaviour.set(0, "silent");
		const slowConfig = config(server.port);
		slowConfig.connection_timeout = 5000;
		let pollError: unknown;
		let detectionError: unknown;
		const polling = adapter.readAndWrite(slowConfig).catch(e => { pollError = e; });
		await waitFor(() => server.requests.some(request => request.start === 0), "the silent poll");
		const detecting = adapter.detectDevices(config(server.port)).catch(e => { detectionError = e; });

		adapter.close();
		await Promise.all([polling, detecting]);

		expect(pollError).to.be.instanceOf(ConnectionClosedError);
		expect(detectionError).to.be.instanceOf(ConnectionClosedError);
		expect(server.requests.some(request => request.start === 0xE100), "a queued detection must not start after close").to.be.false;

		server.behaviour.set(0, "normal");
		await adapter.readAndWrite(config(server.port));
		expect(adapter.isConnected()).to.be.true;
		expect(server.connections).to.equal(2);
	});

	it("aborts auto detection on OutOfSync instead of treating every slot as absent (issue #33)", async () => {
		server.behaviour.set(0xE100, "outofsync");
		let thrown: unknown;
		try {
			await adapter.detectDevices(config(server.port));
		} catch (e) {
			thrown = e;
		}
		expect(thrown).to.be.instanceOf(OutOfSyncError);
		expect(adapter.isConnected()).to.be.false;

		for (const block of Object.values(identificationCapture.blocks)) {
			server.capture.set(block.start, Buffer.from(block.hex, "hex"));
		}
		server.behaviour.set(0xE100, "normal");
		const detected = await adapter.detectDevices(config(server.port));
		expect(detected.batteries).to.deep.equal([1]);
		expect(detected.meters).to.deep.equal([1]);
		expect(server.connections).to.equal(2);
	});

	it("auto detection finds only populated slots and polls just those", async () => {
		// the server answers with the real identification blocks captured from a
		// system that has exactly one battery and one meter
		for (const block of Object.values(identificationCapture.blocks)) {
			server.capture.set(block.start, Buffer.from(block.hex, "hex"));
		}

		const detected = await adapter.detectDevices(config(server.port));
		expect(detected.batteries, "battery 2 has not-implemented rated energy").to.deep.equal([1]);
		expect(detected.meters, "meters 2/3 contain garbage").to.deep.equal([1]);

		// the detected slots must drive the poll plan of the following cycles
		adapter.detectedDevices = detected;
		server.requests = [];
		await adapter.readAndWrite(config(server.port));
		const starts = server.requests.map(r => r.start);
		expect(starts).to.include(0xE100);
		expect(starts).to.include(40123);
		expect(starts).to.not.include(0xE200);
		expect(starts).to.not.include(40297);
		expect(starts).to.not.include(40471);
	});
});
