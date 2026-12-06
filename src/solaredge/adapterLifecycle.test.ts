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
