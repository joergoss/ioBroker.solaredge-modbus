const path = require("path");
const net = require("node:net");
const { expect } = require("chai");
const { tests } = require("@iobroker/testing");

function wait(ms) {
	return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate, description, timeoutMs = 3000) {
	const started = Date.now();
	while (!(await predicate())) {
		if (Date.now() - started > timeoutMs) {
			throw new Error(`timeout waiting for ${description}`);
		}
		await wait(10);
	}
}

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
// Use released controllers instead of the moving "dev" tag. The current 8.x
// development package no longer creates iobroker-data/iobroker.json during
// installation, so the harness fails before the adapter is even started.
tests.integration(path.join(__dirname, ".."), {
	controllerVersion: "latest",
	defineAdditionalTests: ({ suite, it }) => {
		suite("Shutdown with an in-flight Modbus request (issue #31)", (getHarness) => {
			it("cancels the pending read without a shutdown timer or SIGKILL", async function () {
				this.timeout(15000);
				const harness = getHarness();
				const sockets = new Set();
				let requests = 0;
				// The server accepts the connection and request but deliberately
				// never responds. Only close() may unblock the adapter.
				const server = net.createServer(socket => {
					sockets.add(socket);
					socket.on("close", () => sockets.delete(socket));
					socket.on("data", () => { requests++; });
				});
				await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
				const port = server.address().port;

				try {
					await harness.changeAdapterConfig("solaredge-modbus", {
						native: {
							hostname: "127.0.0.1",
							port,
							unitId: 1,
							auto_detect_devices: false,
							connection_timeout: 5000,
							com_wait_pause: 0,
							main_loop_pause: 0,
							meter_count: 0,
							battery_count: 0,
						},
					});
					await harness.startAdapterAndWait();
					await waitFor(() => requests > 0, "the silent Modbus request");

					const stopStarted = Date.now();
					await harness.stopAdapter();
					expect(Date.now() - stopStarted, "stop must not wait for the 5 s request timeout").to.be.lessThan(3000);
					expect(harness.isAdapterRunning()).to.be.false;
					expect(harness.adapterExit).to.not.equal("SIGKILL");

					const messages = harness.getLogs().map(entry => entry.message);
					expect(messages.some(message => message.includes("setTimeout called, but adapter is shutting down"))).to.be.false;
					const mainLoopEnd = messages.findIndex(message => message.includes("mainloop: end"));
					const terminating = messages.findIndex(message => message.includes("terminating"));
					expect(mainLoopEnd, "main loop must finish").to.be.greaterThanOrEqual(0);
					expect(terminating, "adapter must terminate").to.be.greaterThan(mainLoopEnd);
				} finally {
					for (const socket of sockets) {
						socket.destroy();
					}
					await new Promise(resolve => server.close(resolve));
				}
			});
		});
		suite("State validity in ioBroker (issue #34)", (getHarness) => {
			it("marks a legacy state unavailable without deleting its object", async function () {
				this.timeout(10000);
				const harness = getHarness();
				const id = "solaredge-modbus.0.dc.I_DC_Power_value";
				await harness.dbConnection.setObject(id, {
					type: "state",
					common: { name: "legacy DC power", type: "number", role: "value.power", read: true, write: false },
					native: {},
				});
				await harness.dbConnection.setState(id, { val: -4720, ack: true, q: 0 });

				await harness.startAdapterAndWait();
				await waitFor(async () => {
					const state = await harness.dbConnection.getState(id);
					return state?.q === 0x41 && state.val === null;
				}, "legacy state to become unavailable");

				const object = await harness.dbConnection.getObject(id);
				expect(object).to.exist;
				expect(object.common.name).to.equal("legacy DC power");

				// These slots are not created as objects up front. initObjects must
				// recreate model metadata and mark their values unavailable even
				// without a previous object/state object in the database.
				for (const absentId of ["solaredge-modbus.0.meter.2.M_AC_Power", "solaredge-modbus.0.battery.2.SOE"]) {
					await waitFor(async () => {
						const state = await harness.dbConnection.getState(absentId);
						return state?.q === 0x41 && state.val === null;
					}, `${absentId} to become unavailable`);
					const absentObject = await harness.dbConnection.getObject(absentId);
					expect(absentObject).to.exist;
				}
			});
		});
	},
});
