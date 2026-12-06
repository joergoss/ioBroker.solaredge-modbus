import { expect } from "chai";
import { blockAffectsState, stateIsStale, STALE_BLOCK_THRESHOLD } from "./stateValidity";

describe("state validity block mapping (issue #34)", () => {
	it("maps inverter, control and optional blocks to their state namespaces", () => {
		expect(blockAffectsState("inverter", "ac.I_AC_Power")).to.be.true;
		expect(blockAffectsState("inverter", "common.C_Model")).to.be.true;
		expect(blockAffectsState("inverter", "meter.1.M_AC_Power")).to.be.false;
		expect(blockAffectsState("control", "control.remote_control_discharge_limit")).to.be.true;
		expect(blockAffectsState("powercontrol", "powercontrol.cosphi")).to.be.true;
		expect(blockAffectsState("exportcontrol", "exportcontrol.site_limit")).to.be.true;
	});

	it("maps both battery blocks per slot without confusing battery 1 and 2", () => {
		expect(blockAffectsState("battery1.block1", "battery.SOE")).to.be.true;
		expect(blockAffectsState("battery1.block2", "battery.status")).to.be.true;
		expect(blockAffectsState("battery1.block1", "battery.2.SOE")).to.be.false;
		expect(blockAffectsState("battery2.block1", "battery.2.SOE")).to.be.true;
		expect(blockAffectsState("battery2.block1", "battery.SOE")).to.be.false;
	});

	it("maps meter slots and split request labels", () => {
		expect(blockAffectsState("meter1.block1#2", "meter.1.M_AC_Power")).to.be.true;
		expect(blockAffectsState("meter1.block1#2", "meter.2.M_AC_Power")).to.be.false;
		expect(blockAffectsState("meter3.block2", "meter.3.M_Imported")).to.be.true;
		expect(blockAffectsState("meter2.block1", "battery.SOE")).to.be.false;
	});

	it("marks only states whose block reached three consecutive failures", () => {
		const failures = new Map([["battery1.block1", STALE_BLOCK_THRESHOLD - 1]]);
		expect(stateIsStale("battery.SOE", failures)).to.be.false;
		failures.set("battery1.block1", STALE_BLOCK_THRESHOLD);
		expect(stateIsStale("battery.SOE", failures)).to.be.true;
		expect(stateIsStale("meter.1.M_AC_Power", failures)).to.be.false;
	});
});
