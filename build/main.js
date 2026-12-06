"use strict";
/*
 * Created with @iobroker/create-adapter v2.0.2
 */
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.SolaredgeModbus = void 0;
// The adapter-core module gives you access to the core ioBroker functions
// you need to create an adapter
const utils = __importStar(require("@iobroker/adapter-core"));
const solaredgeTCPModbus_1 = require("./solaredge/solaredgeTCPModbus");
const solaredgeUtil_1 = require("./solaredge/solaredgeUtil");
const stateValidity_1 = require("./solaredge/stateValidity");
const connectionPolicy_1 = require("./solaredge/connectionPolicy");
/** Orphaned ids from the pre-refactor model; objects/history are preserved. */
const LEGACY_UNAVAILABLE_STATE_IDS = ["dc.I_DC_Power_value", "dc.I_DC_Power_sf"];
class SolaredgeModbus extends utils.Adapter {
    constructor(options = {}) {
        super({
            ...options,
            name: "solaredge-modbus",
        });
        this.mainLoopRunning = true;
        this.consecutiveErrors = 0;
        this.configProblem = null;
        /** First successful poll writes every state once, including zero values. */
        this.statesInitialized = false;
        /** Consecutive failures per poll block, reset after each successful read. */
        this.failedBlockCycles = new Map();
        /** States already marked unavailable, used to restore quality on success. */
        this.staleStateIds = new Set();
        this.on("ready", this.onReady.bind(this));
        this.on("stateChange", this.onStateChange.bind(this));
        this.on("unload", this.onUnload.bind(this));
    }
    /**
     * Is called when databases are connected and adapter received configuration.
     */
    async onReady() {
        // Initialize your adapter here
        this.solaredge = new solaredgeTCPModbus_1.SolaredgeTCPModbus(this.log, {
            setTimeout: (fn, ms) => this.setTimeout(fn, ms),
            clearTimeout: (handle) => this.clearTimeout(handle),
        });
        // Auto detection is deliberately opt-in for existing instances: the
        // setting did not exist before, so an absent value keeps the previous
        // behaviour (meter_count / battery_count). New instances get it enabled
        // through the native defaults.
        if (this.config.auto_detect_devices === true && !(0, connectionPolicy_1.validateConnectionConfig)(this.config)) {
            try {
                await this.runAutoDetection();
                if (this.mainLoopRunning) {
                    this.startRedetection();
                }
            }
            catch (e) {
                this.log.warn(`auto detection failed, falling back to configured meter_count/battery_count: ${(0, connectionPolicy_1.formatError)(e)}`);
            }
        }
        if (!this.mainLoopRunning) {
            return;
        }
        await this.initObjects();
        if (!this.mainLoopRunning) {
            return;
        }
        this.subscribeStates("control.*");
        this.startWatchDog();
        this.mainLoop();
    }
    /**
     * Is called when adapter shuts down - callback has to be called under any circumstances!
     */
    async onUnload(callback) {
        var _a, _b;
        try {
            this.mainLoopRunning = false;
            if (this.watchDogInterval) {
                this.clearInterval(this.watchDogInterval);
                this.watchDogInterval = undefined;
            }
            if (this.redetectInterval) {
                this.clearInterval(this.redetectInterval);
                this.redetectInterval = undefined;
            }
            // Wake the main loop up instead of letting it sleep into the next
            // adapter incarnation - that caused "DB closed" errors after restarts.
            if (this.mainLoopSleepTimeout) {
                this.clearTimeout(this.mainLoopSleepTimeout);
                this.mainLoopSleepTimeout = undefined;
            }
            if (this.mainLoopSleepResolve) {
                this.mainLoopSleepResolve();
                this.mainLoopSleepResolve = undefined;
            }
            // Close first so an in-flight connect/request is rejected immediately.
            // Starting another framework timer here produced shutdown warnings and
            // the old 2 s race could exceed the host's stop timeout (#31).
            (_a = this.solaredge) === null || _a === void 0 ? void 0 : _a.close();
            // Still wait for the loop itself to finish before the databases close.
            // This preserves the "no state writes after unload" guarantee (#2).
            if (this.mainLoopFinished) {
                await this.mainLoopFinished;
            }
        }
        finally {
            (_b = this.solaredge) === null || _b === void 0 ? void 0 : _b.close();
            callback();
        }
    }
    async initObjects() {
        if (!this.mainLoopRunning) {
            return;
        }
        await this.initConnectionInfoObject();
        if (this.solaredge) {
            for (const [key, value] of Object.entries(this.solaredge.SolaredgeData)) {
                if (!this.mainLoopRunning) {
                    return;
                }
                if (!this.isDeviceConfigured(key)) {
                    continue;
                }
                const v = value;
                const common = {
                    name: v.descr,
                    type: v.type,
                    // meaningful roles (value.power, value.energy, ...) instead of
                    // the generic "state" for every single data point
                    role: (0, solaredgeUtil_1.roleForUnit)(v.unit),
                    read: true,
                    write: v.writeRegister ? true : false,
                    unit: v.unit,
                    states: v.states
                };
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
        await this.markLegacyStatesUnavailable();
        await this.markMissingDevicesUnavailable();
    }
    /**
     * Only create objects for devices that are actually configured. Nothing is
     * ever deleted, so reducing a count later leaves existing objects in place.
     * Battery 1 uses the historical unnumbered "battery.*" ids.
     */
    isDeviceConfigured(key) {
        var _a, _b, _c;
        const meter = /^meter\.(\d+)\./.exec(key);
        if (meter) {
            const slot = Number(meter[1]);
            return this.detectedDevices ? this.detectedDevices.meters.includes(slot) : slot <= ((_a = this.config.meter_count) !== null && _a !== void 0 ? _a : 1);
        }
        if (key.startsWith("battery.2.")) {
            return this.detectedDevices ? this.detectedDevices.batteries.includes(2) : ((_b = this.config.battery_count) !== null && _b !== void 0 ? _b : 1) >= 2;
        }
        if (key.startsWith("battery.")) {
            return this.detectedDevices ? this.detectedDevices.batteries.includes(1) : ((_c = this.config.battery_count) !== null && _c !== void 0 ? _c : 1) >= 1;
        }
        return true;
    }
    async mainLoop() {
        var _a;
        this.log.debug("mainloop: start");
        this.mainLoopFinished = new Promise(resolve => { this.mainLoopFinishedResolve = resolve; });
        try {
            while (this.mainLoopRunning) {
                const configProblem = (0, connectionPolicy_1.validateConnectionConfig)(this.config);
                if (configProblem) {
                    this.reportConfigProblem(configProblem);
                    if (!this.mainLoopRunning)
                        break;
                    await this.sleep(connectionPolicy_1.INVALID_CONFIG_RETRY_MS);
                    continue;
                }
                if (this.configProblem) {
                    this.log.info("configuration is valid now, starting to poll the inverter");
                    this.configProblem = null;
                }
                let delay = (0, connectionPolicy_1.withConnectionDefaults)(this.config).main_loop_pause;
                try {
                    await this.updateStates();
                    if (!this.mainLoopRunning)
                        break;
                    if (this.consecutiveErrors > 0) {
                        this.log.info(`connection to ${this.config.hostname} restored after ${this.consecutiveErrors} failed poll cycle(s)`);
                    }
                    this.consecutiveErrors = 0;
                }
                catch (e) {
                    // onUnload deliberately rejects an in-flight operation. Do not
                    // turn that into an error/backoff cycle with another timer (#31).
                    if (!this.mainLoopRunning)
                        break;
                    this.consecutiveErrors++;
                    if (this.solaredge) {
                        this.solaredge.lastConnectedTimestamp = 0;
                    }
                    if (this.consecutiveErrors >= stateValidity_1.STALE_BLOCK_THRESHOLD) {
                        await this.markAllStatesUnavailable();
                    }
                    const reason = (0, connectionPolicy_1.formatError)(e);
                    if ((0, connectionPolicy_1.shouldLogConnectionError)(this.consecutiveErrors)) {
                        this.log.error(`poll cycle failed (${this.consecutiveErrors} in a row): ${reason}`);
                    }
                    else {
                        this.log.debug(`poll cycle failed (${this.consecutiveErrors} in a row): ${reason}`);
                    }
                    delay = (0, connectionPolicy_1.backoffDelayMs)(delay, this.consecutiveErrors);
                }
                if (!this.mainLoopRunning)
                    break;
                this.log.debug("sleep: " + delay);
                await this.sleep(delay);
            }
        }
        finally {
            // resolve even when the loop exits through an error
            (_a = this.mainLoopFinishedResolve) === null || _a === void 0 ? void 0 : _a.call(this);
            this.log.debug("mainloop: end");
        }
    }
    /** Reports a broken configuration once per change instead of once per second. */
    reportConfigProblem(problem) {
        if (this.configProblem === problem) {
            return;
        }
        this.configProblem = problem;
        this.log.error(`invalid adapter configuration: ${problem}. Please check the instance settings - no connection attempt is made.`);
        void this.setInfoConnectionState(false);
    }
    /** Runs auto detection and creates objects for newly appeared devices. */
    async runAutoDetection() {
        if (!this.solaredge || !this.mainLoopRunning) {
            return;
        }
        const detected = await this.solaredge.detectDevices(this.config);
        if (!this.mainLoopRunning) {
            return;
        }
        this.solaredge.detectedDevices = detected;
        const changed = JSON.stringify(detected) !== JSON.stringify(this.detectedDevices);
        this.detectedDevices = detected;
        this.log.info(`auto detection: meters [${detected.meters.join(",")}], batteries [${detected.batteries.join(",")}]`);
        if (changed) {
            // initObjects only adds/extends, never deletes - a device that was
            // unplugged keeps its old states instead of losing its history
            await this.initObjects();
        }
        await this.markMissingDevicesUnavailable();
    }
    /** Updates consecutive block failures using the last completed poll attempt. */
    updateFailedBlockCycles() {
        var _a;
        if (!this.solaredge) {
            return;
        }
        const failed = this.solaredge.lastPollFailedBlocks;
        for (const label of new Set([...this.failedBlockCycles.keys(), ...failed])) {
            this.failedBlockCycles.set(label, failed.has(label) ? ((_a = this.failedBlockCycles.get(label)) !== null && _a !== void 0 ? _a : 0) + 1 : 0);
        }
    }
    /** Marks every currently configured state after repeated full poll failures. */
    async markAllStatesUnavailable() {
        if (!this.solaredge) {
            return;
        }
        for (const key of Object.keys(this.solaredge.SolaredgeData)) {
            if (this.isDeviceConfigured(key)) {
                await this.markStateUnavailable(key);
            }
        }
    }
    /** Marks slots that auto detection proved absent without deleting objects. */
    async markMissingDevicesUnavailable() {
        if (!this.solaredge || !this.mainLoopRunning) {
            return;
        }
        for (const key of Object.keys(this.solaredge.SolaredgeData)) {
            if (!this.isDeviceConfigured(key)) {
                await this.markStateUnavailable(key, stateValidity_1.STATE_QUALITY.generalDeviceProblem);
            }
        }
    }
    /** Marks known orphaned ids once, preserving their objects and history. */
    async markLegacyStatesUnavailable() {
        for (const key of LEGACY_UNAVAILABLE_STATE_IDS) {
            await this.markStateUnavailable(key, stateValidity_1.STATE_QUALITY.generalDeviceProblem);
        }
    }
    /** Writes an unavailable value once; a successful later poll restores q=0. */
    async markStateUnavailable(key, quality = stateValidity_1.STATE_QUALITY.deviceNotConnected) {
        var _a;
        if (!this.mainLoopRunning || this.staleStateIds.has(key)) {
            return;
        }
        const existingObject = await this.getObjectAsync(key);
        if (!existingObject) {
            // Older versions could leave states without objects. Recreate only the
            // metadata from the known model so the quality can be represented too.
            const entry = (_a = this.solaredge) === null || _a === void 0 ? void 0 : _a.SolaredgeData[key];
            await this.setObjectNotExistsAsync(key, {
                type: "state",
                common: entry ? {
                    name: entry.descr,
                    type: entry.type,
                    role: (0, solaredgeUtil_1.roleForUnit)(entry.unit),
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
            });
        }
        await this.setStateAsync(key, { val: null, ack: true, q: quality });
        this.staleStateIds.add(key);
    }
    /**
     * Re-detects wiring changes periodically, like other SolarEdge integrations
     * do. Only active when auto detection is enabled; 0 disables the timer.
     */
    startRedetection() {
        var _a;
        const minutes = (_a = this.config.redetect_interval_minutes) !== null && _a !== void 0 ? _a : 15;
        if (minutes <= 0) {
            return;
        }
        this.redetectInterval = this.setInterval(async () => {
            if (!this.mainLoopRunning) {
                return;
            }
            try {
                await this.runAutoDetection();
            }
            catch (e) {
                this.log.warn(`periodic re-detection failed: ${(0, connectionPolicy_1.formatError)(e)}`);
            }
        }, minutes * 60000);
    }
    async startWatchDog() {
        this.watchDogInterval = this.setInterval(async () => {
            if (!this.mainLoopRunning) {
                return;
            }
            if (this.solaredge) {
                const timeDiff = (Date.now() - this.solaredge.lastConnectedTimestamp);
                if (this.solaredge.lastConnectedTimestamp == 0 || timeDiff > 10000) {
                    this.solaredge.connectionErrorCounter++;
                    if ((0, connectionPolicy_1.shouldLogConnectionError)(this.solaredge.connectionErrorCounter)) {
                        this.log.warn("connection lost ! connectionErrorCounter:" + this.solaredge.connectionErrorCounter);
                    }
                    await this.setInfoConnectionState(false);
                    if (this.solaredge.connectionErrorCounter > 10) {
                        this.restart();
                    }
                }
                else {
                    this.solaredge.connectionErrorCounter = 0;
                    await this.setInfoConnectionState(true);
                }
            }
            else {
                this.log.warn("connection lost ! - this.solaredge == null");
                await this.setInfoConnectionState(false);
                this.restart();
            }
        }, 5000);
    }
    async sleep(ms) {
        if (!this.mainLoopRunning) {
            return;
        }
        return new Promise(resolve => {
            this.mainLoopSleepResolve = resolve;
            this.mainLoopSleepTimeout = this.setTimeout(() => {
                this.mainLoopSleepTimeout = undefined;
                this.mainLoopSleepResolve = undefined;
                resolve();
            }, ms);
        });
    }
    async updateStates() {
        if (!this.solaredge) {
            return;
        }
        // Errors are handled (and throttled) by mainLoop, so they carry a real
        // message instead of "ERROR - {}".
        await this.solaredge.readAndWrite(this.config);
        if (!this.mainLoopRunning) {
            return;
        }
        this.updateFailedBlockCycles();
        for (const [key, value] of Object.entries(this.solaredge.SolaredgeData)) {
            if (!this.mainLoopRunning) {
                return;
            }
            // Same filter as initObjects: never write states for devices that are
            // not configured/detected. Otherwise ioBroker warns about states with
            // no existing object for every unpopulated meter/battery slot.
            if (!this.isDeviceConfigured(key)) {
                continue;
            }
            if ((0, stateValidity_1.stateIsStale)(key, this.failedBlockCycles)) {
                await this.markStateUnavailable(key);
                continue;
            }
            const wasStale = this.staleStateIds.has(key);
            const v = value;
            // The value/valueOld comparison alone never wrote a state whose value
            // is 0 from the start (0 === 0), so such states stayed empty forever.
            // A stale state is also written after recovery to restore good quality.
            if (!this.statesInitialized || v.value !== v.valueOld || wasStale) {
                this.log.debug("setState: " + key + " : " + v.value);
                await this.setStateAsync(key, {
                    val: v.value,
                    ack: true,
                    q: 0,
                });
                this.staleStateIds.delete(key);
            }
        }
        this.statesInitialized = true;
    }
    /**
     * Is called if a subscribed state changes
     */
    onStateChange(id, state) {
        var _a, _b;
        if (!this.mainLoopRunning) {
            return;
        }
        try {
            if (state) {
                // The state was changed
                this.log.debug(`state ${id} changed: ${state.val} (ack = ${state.ack})`);
                const v = (_a = this.solaredge) === null || _a === void 0 ? void 0 : _a.SolaredgeData[(0, solaredgeUtil_1.splitIdFromAdapter)(id)];
                this.log.debug("onStateChange" + JSON.stringify(v));
                if (v && v.writeRegister && state.ack == false) {
                    const queueEntry = v.writeRegister({
                        value: state.val,
                    });
                    (_b = this.solaredge) === null || _b === void 0 ? void 0 : _b.sendHoldingRegisterQueue.push(queueEntry);
                }
            }
            else {
                // The state was deleted
                this.log.debug(`state ${id} deleted`);
            }
        }
        catch (e) {
            this.log.error("onStateChange: " + (0, connectionPolicy_1.formatError)(e));
        }
    }
    async initConnectionInfoObject() {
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
    async setInfoConnectionState(state) {
        if (this.infoConnectionState === state) {
            return;
        }
        this.infoConnectionState = state;
        await this.setStateAsync("info.connection", state, true);
    }
}
exports.SolaredgeModbus = SolaredgeModbus;
if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options) => new SolaredgeModbus(options);
    // Named export for isolated lifecycle tests; the compact-mode factory stays unchanged.
    module.exports.SolaredgeModbus = SolaredgeModbus;
}
else {
    // otherwise start the instance directly
    (() => new SolaredgeModbus())();
}
//# sourceMappingURL=main.js.map