import { expect } from "chai";
import { createRequire } from "node:module";

// adapter-core locates a real js-controller at import time. These tests execute
// real adapter methods with controlled collaborators, not a controller process,
// so only that external boundary is replaced during module loading.
const nodeRequire = createRequire(__filename);
const moduleLoader = nodeRequire("node:module") as any;
const originalLoad = moduleLoader._load;
let SolaredgeModbus: { prototype: object };
try {
	moduleLoader._load = function(this: unknown, request: string, ...args: any[]) {
		if (request === "@iobroker/adapter-core") {
			return { Adapter: class {} };
		}
		return originalLoad.call(this, request, ...args);
	};
	({ SolaredgeModbus } = nodeRequire("../main"));
} finally {
	moduleLoader._load = originalLoad;
}

/**
 * Creates the adapter prototype without starting a real ioBroker process.
 * Only the collaborators used by a lifecycle test are supplied per test.
 */
function bareAdapter(): any {
	const adapter = Object.create(SolaredgeModbus.prototype) as any;
	adapter.mainLoopRunning = true;
	adapter.consecutiveErrors = 0;
	adapter.configProblem = null;
	adapter.statesInitialized = false;
	adapter.config = {
		hostname: "127.0.0.1",
		port: 1502,
		unitId: 1,
		com_wait_pause: 0,
		main_loop_pause: 0,
		connection_timeout: 400,
		log_raw_registers: false,
		meter_count: 1,
		battery_count: 1,
		max_register_block_size: 0,
	};
	adapter.logMessages = { debug: [], info: [], warn: [], error: [] } as Record<string, string[]>;
	adapter.log = {
		debug: (message: string) => adapter.logMessages.debug.push(message),
		info: (message: string) => adapter.logMessages.info.push(message),
		warn: (message: string) => adapter.logMessages.warn.push(message),
		error: (message: string) => adapter.logMessages.error.push(message),
	};
	return adapter;
}

function qualityAdapter(): any {
	const adapter = bareAdapter();
	adapter.failedBlockCycles = new Map();
	adapter.staleStateIds = new Set();
	adapter.detectedDevices = { meters: [1], batteries: [1] };
	adapter.stateWrites = [];
	adapter.getObjectAsync = async (key: string) => ({ _id: key });
	adapter.setStateAsync = async (key: string, state: unknown) => {
		adapter.stateWrites.push({ key, ...(state as object) });
	};
	adapter.solaredge = {
		SolaredgeData: {
			"battery.SOE": { value: 10, valueOld: 10, unit: "%", type: "number", descr: "Battery SOE" },
			"battery.2.SOE": { value: 50, valueOld: 50, unit: "%", type: "number", descr: "Battery 2 SOE" },
			"meter.1.M_AC_Power": { value: -50, valueOld: -50, unit: "W", type: "number", descr: "Meter 1 power" },
			"meter.2.M_AC_Power": { value: -1, valueOld: -1, unit: "W", type: "number", descr: "Meter 2 power" },
		},
		lastPollFailedBlocks: new Set(),
		readAndWrite: async () => undefined,
	};
	return adapter;
}

describe("adapter lifecycle during shutdown (issue #31)", () => {
	it("closes the session before waiting and never registers a new framework timer", async () => {
		const adapter = bareAdapter();
		const events: string[] = [];
		let finishMainLoop: () => void = () => undefined;
		adapter.mainLoopSleepTimeout = {};
		adapter.mainLoopSleepResolve = () => events.push("sleep-resumed");
		adapter.clearTimeout = () => events.push("timeout-cleared");
		adapter.mainLoopFinished = new Promise<void>(resolve => { finishMainLoop = resolve; });
		adapter.solaredge = {
			close: () => {
				events.push("socket-close");
				finishMainLoop();
			},
		};
		adapter.setTimeout = () => {
			throw new Error("onUnload must not register another timer");
		};

		await adapter.onUnload(() => events.push("callback"));

		expect(adapter.mainLoopRunning).to.be.false;
		expect(events).to.deep.equal([
			"timeout-cleared",
			"sleep-resumed",
			"socket-close",
			"socket-close",
			"callback",
		]);
	});

	it("does not enter error backoff or sleep after an in-flight poll is aborted", async () => {
		const adapter = bareAdapter();
		adapter.updateStates = async () => {
			adapter.mainLoopRunning = false;
			throw new Error("modbus connection closed");
		};
		adapter.sleep = async () => {
			throw new Error("no post-shutdown backoff sleep allowed");
		};

		await adapter.mainLoop();

		expect(adapter.consecutiveErrors).to.equal(0);
		expect(adapter.logMessages.error).to.be.empty;
		expect(adapter.logMessages.debug).to.include("mainloop: end");
	});

	it("does not write states after shutdown begins during a poll", async () => {
		const adapter = bareAdapter();
		let writes = 0;
		adapter.solaredge = {
			readAndWrite: async () => { adapter.mainLoopRunning = false; },
			SolaredgeData: {
				"ac.I_AC_Power": { value: 123, valueOld: 0, unit: "W" },
			},
		};
		adapter.setStateAsync = async () => { writes++; };

		await adapter.updateStates();

		expect(writes).to.equal(0);
	});

	it("sleep returns immediately without a timer once shutdown has begun", async () => {
		const adapter = bareAdapter();
		adapter.mainLoopRunning = false;
		let timerCalls = 0;
		adapter.setTimeout = () => { timerCalls++; };

		await adapter.sleep(60_000);

		expect(timerCalls).to.equal(0);
	});
});

describe("state validity and recovery (issue #34)", () => {
	it("marks a failed block only after three cycles and restores good quality on success", async () => {
		const adapter = qualityAdapter();
		adapter.solaredge.lastPollFailedBlocks = new Set(["battery1.block1"]);

		await adapter.updateStates();
		await adapter.updateStates();
		expect(adapter.stateWrites.some((write: any) => write.q === 66)).to.be.false;

		await adapter.updateStates();
		const stale = adapter.stateWrites.find((write: any) => write.key === "battery.SOE" && write.q === 66);
		expect(stale).to.exist;
		expect(stale.val).to.be.null;
		expect(adapter.stateWrites.some((write: any) => write.key === "battery.2.SOE")).to.be.false;

		adapter.solaredge.lastPollFailedBlocks = new Set();
		await adapter.updateStates();
		const recovered = adapter.stateWrites.at(-1);
		expect(recovered.key).to.equal("battery.SOE");
		expect(recovered.val).to.equal(10);
		expect(recovered.q).to.equal(0);
		expect(adapter.staleStateIds.has("battery.SOE")).to.be.false;
	});

	it("marks absent slots without deleting objects and restores them on re-detection", async () => {
		const adapter = qualityAdapter();
		await adapter.markMissingDevicesUnavailable();
		await adapter.markMissingDevicesUnavailable();

		const unavailable = adapter.stateWrites.filter((write: any) => write.q === 65);
		expect(unavailable).to.have.length(2);
		expect(unavailable.map((write: any) => write.key).sort()).to.deep.equal(["battery.2.SOE", "meter.2.M_AC_Power"]);
		expect(unavailable.every((write: any) => write.val === null)).to.be.true;
		expect(adapter.stateWrites.filter((write: any) => write.q === 65)).to.have.length(2, "no repeated writes on every detection");

		adapter.detectedDevices = { meters: [1, 2], batteries: [1, 2] };
		await adapter.updateStates();
		const restored = adapter.stateWrites.filter((write: any) => write.q === 0 && ["battery.2.SOE", "meter.2.M_AC_Power"].includes(write.key));
		expect(restored).to.have.length(2);
	});

	it("marks all configured states after the third full poll failure", async () => {
		const adapter = qualityAdapter();
		adapter.updateStates = async () => { throw new Error("offline"); };
		adapter.sleep = async () => {
			if (adapter.consecutiveErrors >= 3) {
				adapter.mainLoopRunning = false;
			}
		};

		await adapter.mainLoop();

		const stale = adapter.stateWrites.filter((write: any) => write.q === 66);
		expect(stale.map((write: any) => write.key).sort()).to.deep.equal(["battery.SOE", "meter.1.M_AC_Power"]);
		expect(stale.every((write: any) => write.val === null)).to.be.true;
	});

	it("recreates model metadata when an old state has no object before marking it unavailable", async () => {
		const adapter = qualityAdapter();
		adapter.getObjectAsync = async () => undefined;
		adapter.createdObjects = [];
		adapter.setObjectNotExistsAsync = async (key: string, object: unknown) => {
			adapter.createdObjects.push({ key, ...(object as object) });
		};

		await adapter.markStateUnavailable("meter.2.M_AC_Power");

		expect(adapter.createdObjects).to.have.length(1);
		expect(adapter.createdObjects[0].common.type).to.equal("number");
		expect(adapter.createdObjects[0].common.role).to.equal("value.power");
		expect(adapter.createdObjects[0].common.write).to.be.false;
		expect(adapter.stateWrites[0].q).to.equal(66);
		expect(adapter.stateWrites[0].val).to.be.null;
	});

	it("marks known legacy ids as unavailable without deleting their objects", async () => {
		const adapter = qualityAdapter();
		await adapter.markLegacyStatesUnavailable();

		expect(adapter.stateWrites.map((write: any) => write.key).sort()).to.deep.equal(["dc.I_DC_Power_sf", "dc.I_DC_Power_value"]);
		expect(adapter.stateWrites.every((write: any) => write.q === 65 && write.val === null)).to.be.true;
	});
});
