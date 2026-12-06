/*
 * Created with @iobroker/create-adapter v2.0.2
 */

// The adapter-core module gives you access to the core ioBroker functions
// you need to create an adapter
import * as utils from "@iobroker/adapter-core";
import { SolaredgeDataEntry } from "./solaredge/solaredgeModel";
import { SolaredgeTCPModbus, DetectedDevices } from "./solaredge/solaredgeTCPModbus";
import { splitIdFromAdapter, roleForUnit } from "./solaredge/solaredgeUtil";
import { stateIsStale, STALE_BLOCK_THRESHOLD, STATE_QUALITY } from "./solaredge/stateValidity";
import {
	INVALID_CONFIG_RETRY_MS,
	backoffDelayMs,
	formatError,
	shouldLogConnectionError,
	validateConnectionConfig,
	withConnectionDefaults,
} from "./solaredge/connectionPolicy";

/** Orphaned ids from the pre-refactor model; objects/history are preserved. */
const LEGACY_UNAVAILABLE_STATE_IDS = ["dc.I_DC_Power_value", "dc.I_DC_Power_sf"];

export class SolaredgeModbus extends utils.Adapter {

	solaredge : SolaredgeTCPModbus | undefined
	mainLoopRunning = true

	/** Handles kept so onUnload can really stop the adapter (issue #2). */
	private watchDogInterval?: ioBroker.Interval
	private mainLoopSleepTimeout?: ioBroker.Timeout
	private mainLoopSleepResolve?: () => void

	private consecutiveErrors = 0
	private configProblem: string | null = null
	private infoConnectionState: boolean | undefined
	/** First successful poll writes every state once, including zero values. */
	private statesInitialized = false
	/** Consecutive failures per poll block, reset after each successful read. */
	private failedBlockCycles = new Map<string, number>()
	/** States already marked unavailable, used to restore quality on success. */
	private staleStateIds = new Set<string>()
	/** Resolves when the main loop has really ended (used by onUnload). */
	private mainLoopFinished?: Promise<void>
	private mainLoopFinishedResolve?: () => void
	/** Result of the optional startup auto detection (issue: device detection). */
	private detectedDevices?: DetectedDevices
	private redetectInterval?: ioBroker.Interval

	public constructor(options: Partial<utils.AdapterOptions> = {}) {
		super({
			...options,
			name: "solaredge-modbus",
		});
		this.on("ready", this.onReady.bind(this));
		this.on("stateChange", this.onStateChange.bind(this));
		this.on("unload", this.onUnload.bind(this));
	}

	/**
	 * Is called when databases are connected and adapter received configuration.
	 */
	private async onReady(): Promise<void> {
		// Initialize your adapter here

		this.solaredge = new SolaredgeTCPModbus(this.log, {
			setTimeout: (fn, ms) => this.setTimeout(fn, ms) as unknown as NodeJS.Timeout,
			clearTimeout: (handle) => this.clearTimeout(handle as unknown as ioBroker.Timeout),
		})

		// Auto detection is deliberately opt-in for existing instances: the
		// setting did not exist before, so an absent value keeps the previous
		// behaviour (meter_count / battery_count). New instances get it enabled
		// through the native defaults.
		if (this.config.auto_detect_devices === true && !validateConnectionConfig(this.config)) {
			try {
				await this.runAutoDetection()
				if (this.mainLoopRunning) {
					this.startRedetection()
				}
			} catch (e) {
				this.log.warn(`auto detection failed, falling back to configured meter_count/battery_count: ${formatError(e)}`)
			}
		}

		if (!this.mainLoopRunning) {
			return
		}
		await this.initObjects();
		if (!this.mainLoopRunning) {
			return
		}

		this.subscribeStates("control.*");

		this.startWatchDog();
		this.mainLoop();

	}

	/**
	 * Is called when adapter shuts down - callback has to be called under any circumstances!
	 */
	private async onUnload(callback: () => void): Promise<void> {
		try {
			this.mainLoopRunning = false

			if (this.watchDogInterval) {
				this.clearInterval(this.watchDogInterval)
				this.watchDogInterval = undefined
			}
			if (this.redetectInterval) {
				this.clearInterval(this.redetectInterval)
				this.redetectInterval = undefined
			}
			// Wake the main loop up instead of letting it sleep into the next
			// adapter incarnation - that caused "DB closed" errors after restarts.
			if (this.mainLoopSleepTimeout) {
				this.clearTimeout(this.mainLoopSleepTimeout)
				this.mainLoopSleepTimeout = undefined
			}
			if (this.mainLoopSleepResolve) {
				this.mainLoopSleepResolve()
				this.mainLoopSleepResolve = undefined
			}

			// Close first so an in-flight connect/request is rejected immediately.
			// Starting another framework timer here produced shutdown warnings and
			// the old 2 s race could exceed the host's stop timeout (#31).
			this.solaredge?.close()

			// Still wait for the loop itself to finish before the databases close.
			// This preserves the "no state writes after unload" guarantee (#2).
			if (this.mainLoopFinished) {
				await this.mainLoopFinished
			}
		} finally {
			this.solaredge?.close()
			callback();
		}
	}


	private async initObjects(): Promise<void> {
		if (!this.mainLoopRunning) {
			return
		}
		await this.initConnectionInfoObject();

		if (this.solaredge) {
			for (const [key, value] of Object.entries(this.solaredge.SolaredgeData)) {
				if (!this.mainLoopRunning) {
					return
				}
				if (!this.isDeviceConfigured(key)) {
					continue
				}
				const v = value as SolaredgeDataEntry
				const common = {
					name: v.descr,
					type: v.type,
					// meaningful roles (value.power, value.energy, ...) instead of
					// the generic "state" for every single data point
					role: roleForUnit(v.unit),
					read: true,
					write: v.writeRegister ? true : false,
					unit: v.unit,
					states: v.states
				}
				await this.setObjectNotExistsAsync(key, {
					type: "state",
					common,
					native: {},
				});
				// setObjectNotExists alone never updates existing objects, so
				// improved units/roles/descriptions would never reach users who
				// already run the adapter. Values are untouched by extendObject.
				await this.extendObjectAsync(key, { common });
			}
		}
		await this.markLegacyStatesUnavailable()
		await this.markMissingDevicesUnavailable()
	}

	/**
	 * Only create objects for devices that are actually configured. Nothing is
	 * ever deleted, so reducing a count later leaves existing objects in place.
	 * Battery 1 uses the historical unnumbered "battery.*" ids.
	 */
	private isDeviceConfigured(key: string): boolean {
		const meter = /^meter\.(\d+)\./.exec(key)
		if (meter) {
			const slot = Number(meter[1])
			return this.detectedDevices ? this.detectedDevices.meters.includes(slot) : slot <= (this.config.meter_count ?? 1)
		}
		if (key.startsWith("battery.2.")) {
			return this.detectedDevices ? this.detectedDevices.batteries.includes(2) : (this.config.battery_count ?? 1) >= 2
		}
		if (key.startsWith("battery.")) {
			return this.detectedDevices ? this.detectedDevices.batteries.includes(1) : (this.config.battery_count ?? 1) >= 1
		}
		return true
	}

	private async mainLoop(): Promise<void> {
		this.log.debug("mainloop: start")
		this.mainLoopFinished = new Promise<void>(resolve => { this.mainLoopFinishedResolve = resolve })
		try {
			while (this.mainLoopRunning) {
				const configProblem = validateConnectionConfig(this.config)
				if (configProblem) {
					this.reportConfigProblem(configProblem)
					if (!this.mainLoopRunning) break
					await this.sleep(INVALID_CONFIG_RETRY_MS)
					continue
				}
				if (this.configProblem) {
					this.log.info("configuration is valid now, starting to poll the inverter")
					this.configProblem = null
				}

				let delay = withConnectionDefaults(this.config).main_loop_pause
				try {
					await this.updateStates();
					if (!this.mainLoopRunning) break
					if (this.consecutiveErrors > 0) {
						this.log.info(`connection to ${this.config.hostname} restored after ${this.consecutiveErrors} failed poll cycle(s)`)
					}
					this.consecutiveErrors = 0
				} catch (e) {
					// onUnload deliberately rejects an in-flight operation. Do not
					// turn that into an error/backoff cycle with another timer (#31).
					if (!this.mainLoopRunning) break
					this.consecutiveErrors++
					if (this.solaredge) {
						this.solaredge.lastConnectedTimestamp = 0
					}
					if (this.consecutiveErrors >= STALE_BLOCK_THRESHOLD) {
						await this.markAllStatesUnavailable()
					}
					const reason = formatError(e)
					if (shouldLogConnectionError(this.consecutiveErrors)) {
						this.log.error(`poll cycle failed (${this.consecutiveErrors} in a row): ${reason}`)
					} else {
						this.log.debug(`poll cycle failed (${this.consecutiveErrors} in a row): ${reason}`)
					}
					delay = backoffDelayMs(delay, this.consecutiveErrors)
				}

				if (!this.mainLoopRunning) break
				this.log.debug("sleep: " + delay)
				await this.sleep(delay)
			}
		} finally {
			// resolve even when the loop exits through an error
			this.mainLoopFinishedResolve?.()
			this.log.debug("mainloop: end")
		}
	}

	/** Reports a broken configuration once per change instead of once per second. */
	private reportConfigProblem(problem: string): void {
		if (this.configProblem === problem) {
			return
		}
		this.configProblem = problem
		this.log.error(`invalid adapter configuration: ${problem}. Please check the instance settings - no connection attempt is made.`)
		void this.setInfoConnectionState(false)
	}

	/** Runs auto detection and creates objects for newly appeared devices. */
	private async runAutoDetection(): Promise<void> {
		if (!this.solaredge || !this.mainLoopRunning) {
			return
		}
		const detected = await this.solaredge.detectDevices(this.config)
		if (!this.mainLoopRunning) {
			return
		}
		this.solaredge.detectedDevices = detected
		const changed = JSON.stringify(detected) !== JSON.stringify(this.detectedDevices)
		this.detectedDevices = detected
		this.log.info(`auto detection: meters [${detected.meters.join(",")}], batteries [${detected.batteries.join(",")}]`)
		if (changed) {
			// initObjects only adds/extends, never deletes - a device that was
			// unplugged keeps its old states instead of losing its history
			await this.initObjects()
		}
		await this.markMissingDevicesUnavailable()
	}

	/** Updates consecutive block failures using the last completed poll attempt. */
	private updateFailedBlockCycles(): void {
		if (!this.solaredge) {
			return
		}
		const failed = this.solaredge.lastPollFailedBlocks
		for (const label of new Set([...this.failedBlockCycles.keys(), ...failed])) {
			this.failedBlockCycles.set(label, failed.has(label) ? (this.failedBlockCycles.get(label) ?? 0) + 1 : 0)
		}
	}

	/** Marks every currently configured state after repeated full poll failures. */
	private async markAllStatesUnavailable(): Promise<void> {
		if (!this.solaredge) {
			return
		}
		for (const key of Object.keys(this.solaredge.SolaredgeData)) {
			if (this.isDeviceConfigured(key)) {
				await this.markStateUnavailable(key)
			}
		}
	}

	/** Marks slots that auto detection proved absent without deleting objects. */
	private async markMissingDevicesUnavailable(): Promise<void> {
		if (!this.solaredge || !this.mainLoopRunning) {
			return
		}
		for (const key of Object.keys(this.solaredge.SolaredgeData)) {
			if (!this.isDeviceConfigured(key)) {
				await this.markStateUnavailable(key, STATE_QUALITY.generalDeviceProblem)
			}
		}
	}

	/** Marks known orphaned ids once, preserving their objects and history. */
	private async markLegacyStatesUnavailable(): Promise<void> {
		for (const key of LEGACY_UNAVAILABLE_STATE_IDS) {
			await this.markStateUnavailable(key, STATE_QUALITY.generalDeviceProblem)
		}
	}

	/** Writes an unavailable value once; a successful later poll restores q=0. */
	private async markStateUnavailable(key: string, quality: ioBroker.StateQuality = STATE_QUALITY.deviceNotConnected): Promise<void> {
		if (!this.mainLoopRunning || this.staleStateIds.has(key)) {
			return
		}
		const existingObject = await this.getObjectAsync(key)
		if (!existingObject) {
			// Older versions could leave states without objects. Recreate only the
			// metadata from the known model so the quality can be represented too.
			const entry = this.solaredge?.SolaredgeData[key]
			await this.setObjectNotExistsAsync(key, {
				type: "state",
				common: entry ? {
					name: entry.descr,
					type: entry.type,
					role: roleForUnit(entry.unit),
					read: true,
					write: !!entry.writeRegister,
					unit: entry.unit,
					states: entry.states,
				} : {
					name: "Unavailable",
					type: "number",
					role: "value",
					read: true,
					write: false,
				},
				native: {},
			})
		}
		await this.setStateAsync(key, { val: null, ack: true, q: quality })
		this.staleStateIds.add(key)
	}

	/**
	 * Re-detects wiring changes periodically, like other SolarEdge integrations
	 * do. Only active when auto detection is enabled; 0 disables the timer.
	 */
	private startRedetection(): void {
		const minutes = this.config.redetect_interval_minutes ?? 15
		if (minutes <= 0) {
			return
		}
		this.redetectInterval = this.setInterval(async () => {
			if (!this.mainLoopRunning) {
				return
			}
			try {
				await this.runAutoDetection()
			} catch (e) {
				this.log.warn(`periodic re-detection failed: ${formatError(e)}`)
			}
		}, minutes * 60000)
	}

	private async startWatchDog(): Promise<void> {
		this.watchDogInterval = this.setInterval( async ()=> {
			if (!this.mainLoopRunning) {
				return
			}
			if (this.solaredge) {
				const timeDiff = (Date.now() - this.solaredge.lastConnectedTimestamp)
				if (this.solaredge.lastConnectedTimestamp == 0 || timeDiff > 10000 ) {
					this.solaredge.connectionErrorCounter++
					if (shouldLogConnectionError(this.solaredge.connectionErrorCounter)) {
						this.log.warn("connection lost ! connectionErrorCounter:" + this.solaredge.connectionErrorCounter)
					}
					await this.setInfoConnectionState(false)
					if (this.solaredge.connectionErrorCounter > 10) {
						this.restart()
					}
				} else {
					this.solaredge.connectionErrorCounter = 0
					await this.setInfoConnectionState(true)
				}
			} else {
				this.log.warn("connection lost ! - this.solaredge == null")
				await this.setInfoConnectionState(false)
				this.restart()
			}
		}, 5000)
	}


	private async sleep(ms:number): Promise<void> {
		if (!this.mainLoopRunning) {
			return
		}
		return new Promise(resolve => {
			this.mainLoopSleepResolve = resolve
			this.mainLoopSleepTimeout = this.setTimeout(() => {
				this.mainLoopSleepTimeout = undefined
				this.mainLoopSleepResolve = undefined
				resolve()
			}, ms)
		})
	}

	private async updateStates(): Promise<void> {
		if (!this.solaredge) {
			return
		}

		// Errors are handled (and throttled) by mainLoop, so they carry a real
		// message instead of "ERROR - {}".
		await this.solaredge.readAndWrite(this.config)
		if (!this.mainLoopRunning) {
			return
		}
		this.updateFailedBlockCycles()

		for (const [key, value] of Object.entries(this.solaredge.SolaredgeData)) {
			if (!this.mainLoopRunning) {
				return
			}
			// Same filter as initObjects: never write states for devices that are
			// not configured/detected. Otherwise ioBroker warns about states with
			// no existing object for every unpopulated meter/battery slot.
			if (!this.isDeviceConfigured(key)) {
				continue
			}
			if (stateIsStale(key, this.failedBlockCycles)) {
				await this.markStateUnavailable(key)
				continue
			}
			const wasStale = this.staleStateIds.has(key)
			const v = value as SolaredgeDataEntry;
			// The value/valueOld comparison alone never wrote a state whose value
			// is 0 from the start (0 === 0), so such states stayed empty forever.
			// A stale state is also written after recovery to restore good quality.
			if (!this.statesInitialized || v.value !== v.valueOld || wasStale) {
				this.log.debug("setState: " + key +" : " + v.value)

				await this.setStateAsync(key, {
					val: v.value,
					ack: true,
					q: 0,
				});
				this.staleStateIds.delete(key)
			}
		}
		this.statesInitialized = true
	}



	/**
	 * Is called if a subscribed state changes
	 */
	private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
		if (!this.mainLoopRunning) {
			return
		}
		try {
			if (state) {
				// The state was changed
				this.log.debug(`state ${id} changed: ${state.val} (ack = ${state.ack})`);


				const v = this.solaredge?.SolaredgeData[splitIdFromAdapter(id)];
				this.log.debug("onStateChange" + JSON.stringify(v))
				if (v && v.writeRegister && state.ack == false) {
					const queueEntry = v.writeRegister({
						value: state.val,
					});
					this.solaredge?.sendHoldingRegisterQueue.push(queueEntry);
				}

			} else {
				// The state was deleted
				this.log.debug(`state ${id} deleted`);
			}
		} catch (e) {
			this.log.error("onStateChange: " + formatError(e))
		}
	}

	private async initConnectionInfoObject(): Promise<void> {
		await this.setObjectNotExistsAsync("info.connection", {
			_id: "info.connection",
			type: "state",
			common: {
				role: "indicator.connected",
				name: "If communication with circuit works",
				type: "boolean",
				read: true,
				write: false,
				def: false,
			},
			native: {},
		});
	}

	/** Writes info.connection only on changes, not on every watchdog tick. */
	private async setInfoConnectionState(state: boolean): Promise<void> {
		if (this.infoConnectionState === state) {
			return
		}
		this.infoConnectionState = state
		await this.setStateAsync("info.connection", state, true);
	}

}

if (require.main !== module) {
	// Export the constructor in compact mode
	module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new SolaredgeModbus(options);
	// Named export for isolated lifecycle tests; the compact-mode factory stays unchanged.
	module.exports.SolaredgeModbus = SolaredgeModbus;
} else {
	// otherwise start the instance directly
	(() => new SolaredgeModbus())();
}
