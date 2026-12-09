// Solaredge MODBUS

import * as net from "node:net";
import { SolaredgeHoldingRegister, SolaredgeDataEntry, SolaredgeModel, SolaredgeWriteSingleCoil, SolaredgeWriteMultipleHoldingRegister } from "./solaredgeModel";
import { ConnectionSettings, withConnectionDefaults } from "./connectionPolicy";
import { buildPollPlan, PollBlock, PollPlanOptions } from "./pollPlan";
import { isUnavailableNumber } from "./common";
import {
	IDENTIFICATION_BLOCK_LENGTH,
	evaluateBattery,
	evaluateMeter,
	readBatteryIdentity,
	readMeterIdentity,
} from "./deviceDetection";
import { BATTERY_BASE_ADDRESSES, METER_BASE_ADDRESSES } from "./deviceSpecs";

/** Slots detected as actually populated, 1 based. */
export interface DetectedDevices {
	meters: number[];
	batteries: number[];
}

/* eslint-disable @typescript-eslint/no-require-imports */
// create a tcp modbus client (jsmodbus ships no type definitions)
const modbus = require("jsmodbus");

/**
 * Timer functions are injected: the adapter passes its own setTimeout/clearTimeout
 * (cleared automatically on unload), while standalone tools and tests use the
 * system timers. Plain global setTimeout in adapter code is discouraged.
 */
export interface TimerApi {
	setTimeout: (fn: () => void, ms: number) => NodeJS.Timeout;
	clearTimeout: (handle: NodeJS.Timeout) => void;
}

const systemTimers: TimerApi = {
	setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
	clearTimeout: (handle) => globalThis.clearTimeout(handle),
};

/** A single modbus request did not answer within the configured timeout. */
export class RequestTimeoutError extends Error {
	constructor(block: string, timeoutMs: number) {
		super(`modbus request timeout after ${timeoutMs} ms in block ${block}`);
		this.name = "RequestTimeoutError";
	}
}

/** The adapter or peer deliberately closed the session during an operation. */
export class ConnectionClosedError extends Error {
	constructor() {
		super("modbus connection closed");
		this.name = "ConnectionClosedError";
	}
}

/** A response cannot be assigned to the request that produced it. */
export class OutOfSyncError extends Error {
	constructor() {
		super("modbus response out of sync");
		this.name = "OutOfSyncError";
	}
}

/** jsmodbus reports this as a plain object, not necessarily as an Error instance. */
function isOutOfSyncError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) {
		return false
	}
	const candidate = error as { err?: unknown, message?: unknown }
	return candidate.err === "OutOfSync" ||
		(typeof candidate.message === "string" && candidate.message.includes("OutOfSync"))
}

export class SolaredgeTCPModbus {
	log: ioBroker.Logger
	bufferSize = 0xFFFF
	buf: Buffer = Buffer.alloc(this.bufferSize * 2)

	/**
	 * One persistent connection, kept across poll cycles (issue #13).
	 * Previously every cycle opened and closed a new tcp session, which is
	 * both slower and prone to ECONNRESET on the inverter side.
	 */
	private socket: net.Socket | undefined
	private client: any

	/** Set by close() so no further blocks start after a shutdown/connection loss. */
	private closeRequested = false
	/** Rejecters let close() settle operations whose socket never answers. */
	private pendingConnectionReject?: (reason: ConnectionClosedError) => void
	private pendingRequestRejects = new Set<(reason: ConnectionClosedError) => void>()
	private pendingSleepRejects = new Map<(reason: ConnectionClosedError) => void, NodeJS.Timeout>()
	private operationChain: Promise<void> = Promise.resolve()
	private closeGeneration = 0

	/** When enabled, every polled block is logged as raw hex for bug reports. */
	private logRawRegisters = false

	/** Set by main after a successful auto detection; overrides the counts. */
	detectedDevices: DetectedDevices | undefined

	/** Blocks that failed in the current/most recent poll cycle. */
	lastPollFailedBlocks = new Set<string>()

	SolaredgeData = new SolaredgeModel();
	sendHoldingRegisterQueue: Array<SolaredgeWriteMultipleHoldingRegister> = []
	sendCoilQueue: Array<SolaredgeWriteSingleCoil> = []

	lastConnectedTimestamp = 0
	connectionErrorCounter = 0

	constructor(log: ioBroker.Logger, private timers: TimerApi = systemTimers) {
		this.log = log
		this.log.debug("solaredgeTCPModbus constructor")

	}

	private async sleep(ms:number): Promise<void> {
		if (this.closeRequested) {
			throw new ConnectionClosedError()
		}
		let rejectPending: ((reason: ConnectionClosedError) => void) | undefined
		try {
			await new Promise<void>((resolve, reject) => {
				rejectPending = reject
				const timer = this.timers.setTimeout(() => {
					if (rejectPending) {
						this.pendingSleepRejects.delete(rejectPending)
					}
					resolve()
				}, ms)
				this.pendingSleepRejects.set(reject, timer)
			})
		} finally {
			if (rejectPending) {
				const timer = this.pendingSleepRejects.get(rejectPending)
				this.pendingSleepRejects.delete(rejectPending)
				if (timer !== undefined) {
					this.timers.clearTimeout(timer)
				}
			}
		}
	}

	private throwIfCloseRequested(): void {
		if (this.closeRequested) {
			throw new ConnectionClosedError();
		}
	}

	/** Serializes poll cycles, detection and all writes sharing socket and buffer. */
	private async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
		const previous = this.operationChain
		let release!: () => void
		this.operationChain = new Promise<void>(resolve => { release = resolve })
		const generationAtStart = this.closeGeneration
		try {
			await previous
			if (generationAtStart !== this.closeGeneration) {
				throw new ConnectionClosedError()
			}
			return await operation()
		} finally {
			release()
		}
	}

	async updateSolaredgeData(hr: SolaredgeHoldingRegister): Promise<void> {
		const tmd = hr as Buffer;

		for (const [name, value] of Object.entries(this.SolaredgeData)) {
			const v = value as SolaredgeDataEntry;

			if (typeof v.readRegister === "function") {
				v.valueOld = v.value;
				try {
					v.value = v.readRegister(tmd)
					// Never push Infinity/NaN or the SunSpec "not implemented" marker
					// into ioBroker as if it were a measurement. Null also avoids the
					// NaN !== NaN rewrite on every single cycle.
					if (typeof v.value === "number" && isUnavailableNumber(v.value)) {
						v.value = null
					}
				} catch (Exception) {
					this.log.error("updateSolaredgeData ERROR '" + name + "'" + JSON.stringify(v) +  " Exception: " +JSON.stringify(Exception))
				}
			}
		}
	}

	async readAndWrite(adapterConfig: ioBroker.AdapterConfig): Promise<void> {
		return this.runExclusive(() => this.readAndWriteExclusive(adapterConfig))
	}

	private async readAndWriteExclusive(adapterConfig: ioBroker.AdapterConfig): Promise<void> {
		const config = withConnectionDefaults(adapterConfig)
		this.logRawRegisters = adapterConfig.log_raw_registers === true
		this.lastPollFailedBlocks.clear()

		const client = await this.ensureConnected(config)
		this.throwIfCloseRequested()

		while (this.sendHoldingRegisterQueue.length > 0) {
			this.throwIfCloseRequested()
			// FIFO, not pop(): queued control commands must keep their order,
			// otherwise e.g. a later limit is applied before an earlier mode.
			const item = this.sendHoldingRegisterQueue.shift()
			this.log.debug("request writeMultipleRegisters " + JSON.stringify(item))
			const response = await this.withTimeout(client.writeMultipleRegisters(item?.register, item?.value), "write", config.connection_timeout)
			this.log.debug("response writeMultipleRegisters " + JSON.stringify(response))
			await this.sleep(config.com_wait_pause)
			this.throwIfCloseRequested()
		}

		const planOptions: PollPlanOptions = { ...adapterConfig }
		const detected = this.detectedDevices
		if (detected) {
			planOptions.meter_slots = detected.meters
			planOptions.battery_slots = detected.batteries
		}

		for (const block of buildPollPlan(planOptions)) {
			this.throwIfCloseRequested()
			try {
				await this.readHoldingRegisterBlock(client, block, config.connection_timeout)
			} catch (e) {
				this.lastPollFailedBlocks.add(block.label)
				// A timeout or deliberate close invalidates the whole operation.
				// In particular, onUnload must not continue through the remaining
				// blocks and eventually write states with a closing database (#31).
				if (isOutOfSyncError(e)) {
					this.close()
					throw new OutOfSyncError()
				}
				if (e instanceof OutOfSyncError || e instanceof RequestTimeoutError || e instanceof ConnectionClosedError) {
					this.close()
					throw e
				}
				// jsmodbus failures for a single block (e.g. a modbus exception
				// for an area this firmware does not implement) must not abort
				// the remaining blocks of the cycle.
				this.log.warn(`skipping block ${block.label}: ${e instanceof Error ? e.message : JSON.stringify(e)}`)
				continue
			}
			await this.sleep(config.com_wait_pause)
			this.throwIfCloseRequested()
		}

		this.throwIfCloseRequested()
		await this.updateSolaredgeData(this.buf)
	}

	/**
	 * Reads the identification block of every possible slot and decides which
	 * devices really exist. Only reads; never writes. Periodic detection is
	 * serialized with polling and control writes on the shared session.
	 */
	async detectDevices(adapterConfig: ioBroker.AdapterConfig): Promise<DetectedDevices> {
		return this.runExclusive(() => this.detectDevicesExclusive(adapterConfig))
	}

	private async detectDevicesExclusive(adapterConfig: ioBroker.AdapterConfig): Promise<DetectedDevices> {
		const config = withConnectionDefaults(adapterConfig)
		const client = await this.ensureConnected(config)
		this.throwIfCloseRequested()
		const detected: DetectedDevices = { meters: [], batteries: [] }
		const batterySerials = new Set<string>()

		for (let slot = 1; slot <= BATTERY_BASE_ADDRESSES.length; slot++) {
			this.throwIfCloseRequested()
			const base = BATTERY_BASE_ADDRESSES[slot - 1]
			try {
				await this.readHoldingRegisterBlock(client, { start: base, length: IDENTIFICATION_BLOCK_LENGTH, label: `detect-battery${slot}` }, config.connection_timeout)
				const identity = readBatteryIdentity(this.buf, slot)
				const result = evaluateBattery(identity, batterySerials)
				if (result.present) {
					detected.batteries.push(slot)
					batterySerials.add(identity.serialNumber.trim())
					this.log.info(`battery ${slot} detected: ${result.reason}`)
				} else {
					this.log.info(`no battery at slot ${slot}: ${result.reason}`)
				}
			} catch (e) {
				if (isOutOfSyncError(e)) {
					this.close()
					throw new OutOfSyncError()
				}
				if (e instanceof OutOfSyncError || e instanceof RequestTimeoutError || e instanceof ConnectionClosedError) {
					this.close()
					throw e
				}
				this.log.info(`battery slot ${slot} not readable, treating as absent: ${e instanceof Error ? e.message : JSON.stringify(e)}`)
			}
			await this.sleep(config.com_wait_pause)
			this.throwIfCloseRequested()
		}

		for (let slot = 1; slot <= METER_BASE_ADDRESSES.length; slot++) {
			this.throwIfCloseRequested()
			const base = METER_BASE_ADDRESSES[slot - 1]
			try {
				await this.readHoldingRegisterBlock(client, { start: base, length: IDENTIFICATION_BLOCK_LENGTH, label: `detect-meter${slot}` }, config.connection_timeout)
				const identity = readMeterIdentity(this.buf, slot)
				const result = evaluateMeter(identity)
				if (result.present) {
					detected.meters.push(slot)
					this.log.info(`meter ${slot} detected: ${result.reason}`)
				} else {
					this.log.info(`no meter at slot ${slot}: ${result.reason}`)
				}
			} catch (e) {
				if (isOutOfSyncError(e)) {
					this.close()
					throw new OutOfSyncError()
				}
				if (e instanceof OutOfSyncError || e instanceof RequestTimeoutError || e instanceof ConnectionClosedError) {
					this.close()
					throw e
				}
				this.log.info(`meter slot ${slot} not readable, treating as absent: ${e instanceof Error ? e.message : JSON.stringify(e)}`)
			}
			await this.sleep(config.com_wait_pause)
			this.throwIfCloseRequested()
		}

		return detected
	}

	debugBuffer(): void {
		this.log.debug("SolaredgeHoldingRegister debugBuffer " + JSON.stringify(this.buf))
	}

	/**
	 * Returns the existing client or opens a new connection. The socket is
	 * reused until it breaks or the adapter shuts down.
	 */
	private async ensureConnected(config: ConnectionSettings): Promise<any> {
		if (this.client && this.socket && !this.socket.destroyed) {
			return this.client
		}
		await this.openConnection(config)
		return this.client
	}

	private openConnection(config: ConnectionSettings): Promise<void> {
		this.closeRequested = false
		return new Promise<void>((resolve, reject) => {
			const netSocket = new net.Socket()
			this.socket = netSocket
			this.client = new modbus.client.TCP(netSocket, config.unitId)

			let settled = false
			let timeoutRef: NodeJS.Timeout | undefined = undefined

			const clearConnectionTimeout = (): void => {
				const timer = timeoutRef
				if (timer !== undefined) {
					this.timers.clearTimeout(timer)
					timeoutRef = undefined
				}
			}

			const fail = (reason: unknown): void => {
				if (settled) return
				settled = true
				clearConnectionTimeout()
				if (this.pendingConnectionReject === fail) {
					this.pendingConnectionReject = undefined
				}
				this.close()
				reject(reason)
			}
			this.pendingConnectionReject = fail

			timeoutRef = this.timers.setTimeout(() => {
				fail(new Error(`Connection timeout after ${config.connection_timeout} ms (${config.hostname}:${config.port})`))
			}, config.connection_timeout)

			// If the peer drops the session later on, abort outstanding work and
			// forget the client. The next poll cycle will reconnect cleanly.
			netSocket.on("error", (err: Error) => {
				this.log.debug(`socket error: ${err.message}`)
				if (!settled) {
					fail(err)
				} else {
					this.close()
				}
			})
			netSocket.on("close", () => {
				if (this.socket === netSocket) {
					this.close()
				}
			})
			netSocket.on("timeout", () => {
				this.log.debug("socket idle timeout, closing connection")
				this.close()
			})

			netSocket.on("connect", () => {
				if (settled) return
				settled = true
				clearConnectionTimeout()
				if (this.pendingConnectionReject === fail) {
					this.pendingConnectionReject = undefined
				}
				this.lastConnectedTimestamp = Date.now()
				this.log.debug(`connected to ${config.hostname}:${config.port} (unit ${config.unitId})`)
				resolve()
			})

			// No socket idle timeout here on purpose: it would close the
			// persistent session between two poll cycles. The connect timer and
			// the per-request timeout in withTimeout() cover both hang cases.
			netSocket.connect({
				"host": config.hostname,
				"port": config.port,
			})
		})
	}

	/** Bounds a single modbus request and makes it cancellable by close(). */
	private async withTimeout<T>(request: Promise<T>, label: string, timeoutMs: number): Promise<T> {
		let timer: NodeJS.Timeout | undefined = undefined
		let rejectPending: ((reason: ConnectionClosedError) => void) | undefined
		try {
			return await Promise.race([
				request,
				new Promise<never>((_resolve, reject) => {
					rejectPending = reject
					this.pendingRequestRejects.add(reject)
					timer = this.timers.setTimeout(() => reject(new RequestTimeoutError(label, timeoutMs)), timeoutMs)
				}),
			])
		} catch (e) {
			if (isOutOfSyncError(e)) {
				this.close()
				throw new OutOfSyncError()
			}
			throw e
		} finally {
			if (timer !== undefined) this.timers.clearTimeout(timer)
			if (rejectPending) {
				this.pendingRequestRejects.delete(rejectPending)
			}
		}
	}

	async readHoldingRegisterBlock(client: any, block: PollBlock, timeoutMs: number): Promise<void> {
		const response = await this.withTimeout<any>(client.readHoldingRegisters(block.start, block.length), block.label, timeoutMs)
		const b: Buffer = Buffer.from(response.response._body._valuesAsBuffer)
		b.copy(this.buf, block.start * 2)
		// proof of life for the watchdog, on every successful block
		this.lastConnectedTimestamp = Date.now()

		if (this.logRawRegisters) {
			// One copyable line per block: register range plus the exact bytes as
			// they arrived. Users can paste this into a bug report (issues #4/#5).
			this.log.info(`raw registers ${block.label} 0x${block.start.toString(16)}..0x${(block.start + block.length - 1).toString(16)} (${block.length} registers): ${b.toString("hex")}`)
		}
	}

	/**
	 * Closes the connection and aborts pending work. Safe to call repeatedly.
	 * The next poll cycle transparently opens a fresh connection.
	 */
	close(): void {
		this.closeGeneration++
		this.closeRequested = true
		const socket = this.socket
		this.socket = undefined
		this.client = undefined
		this.lastConnectedTimestamp = 0

		const rejectConnection = this.pendingConnectionReject
		this.pendingConnectionReject = undefined
		const requestRejects = [...this.pendingRequestRejects]
		this.pendingRequestRejects.clear()
		const sleepRejects = [...this.pendingSleepRejects]
		this.pendingSleepRejects.clear()

		if (socket) {
			// Keep jsmodbus's own listeners until "close" is emitted. Removing them
			// here leaves its internal request timer alive for several seconds (#31).
			socket.destroy()
		}
		rejectConnection?.(new ConnectionClosedError())
		for (const reject of requestRejects) {
			reject(new ConnectionClosedError())
		}
		for (const [reject, timer] of sleepRejects) {
			this.timers.clearTimeout(timer)
			reject(new ConnectionClosedError())
		}
	}

	/** Test/inspection helper: whether a persistent session is currently held. */
	isConnected(): boolean {
		return !!(this.socket && !this.socket.destroyed && this.client)
	}

}
