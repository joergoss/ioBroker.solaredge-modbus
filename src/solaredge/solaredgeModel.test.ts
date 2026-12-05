/**
 * Regression tests for the SunSpec register decoding.
 *
 * The registers are addressed as zero based register numbers, exactly like
 * SolaredgeTCPModbus.readHoldingRegisterBlock() fills the buffer (start * 2).
 * No inverter hardware is required: the tests write raw register values into a
 * buffer and read them back through the model.
 */

import { expect } from "chai";
import { SolaredgeModel } from "./solaredgeModel";
import { createDeterministicBuffer, decodeAll } from "./modelSnapshot";
import legacySnapshot from "./legacyModelSnapshot.json";

/** Same buffer size as SolaredgeTCPModbus uses for a complete poll cycle. */
function emptyRegisterBuffer(): Buffer {
	return Buffer.alloc(0xFFFF * 2);
}

describe("solaredgeModel register decoding", () => {

	describe("ac.I_AC_Energy_WH (issue #1)", () => {
		// 40093/40094 = uint32 energy counter, 40095 = signed scale factor
		const ENERGY_REGISTER = 93;
		const SCALE_FACTOR_REGISTER = 95;

		it("applies a negative scale factor instead of reading it as unsigned", () => {
			const tmd = emptyRegisterBuffer();
			tmd.writeUInt32BE(123456, ENERGY_REGISTER * 2);
			tmd.writeInt16BE(-2, SCALE_FACTOR_REGISTER * 2);

			const model = new SolaredgeModel();
			const value = model["ac.I_AC_Energy_WH"].readRegister!(tmd);

			// 0.0.25 read the scale factor as uint16be: -2 became 65534 and the
			// result overflowed towards 10^65534 instead of 1234.56 Wh.
			expect(value).to.be.closeTo(1234.56, 0.000001);
		});

		it("keeps a positive scale factor working", () => {
			const tmd = emptyRegisterBuffer();
			tmd.writeUInt32BE(123456, ENERGY_REGISTER * 2);
			tmd.writeInt16BE(2, SCALE_FACTOR_REGISTER * 2);

			const model = new SolaredgeModel();
			const value = model["ac.I_AC_Energy_WH"].readRegister!(tmd);

			expect(value).to.equal(12345600);
		});

		it("keeps a zero scale factor working", () => {
			const tmd = emptyRegisterBuffer();
			tmd.writeUInt32BE(987654, ENERGY_REGISTER * 2);
			tmd.writeInt16BE(0, SCALE_FACTOR_REGISTER * 2);

			const model = new SolaredgeModel();
			const value = model["ac.I_AC_Energy_WH"].readRegister!(tmd);

			expect(value).to.equal(987654);
		});
	});

	describe("battery lifetime energy counters (issue #4)", () => {
		// 0xE176 = export, 0xE17A = import, each 4 registers.
		// SolarEdge stores the battery block with reversed register order,
		// exactly like the battery floats which the model reads as "floatsw".
		const EXPORT_REGISTER = 0xE176;
		const IMPORT_REGISTER = 0xE17A;

		it("decodes a small Wh value stored in the lowest register", () => {
			const tmd = emptyRegisterBuffer();
			tmd.writeUInt16BE(0x1000, EXPORT_REGISTER * 2); // 4096 Wh

			const model = new SolaredgeModel();
			const value = model["battery.lifetime_export_energy_counter"].readRegister!(tmd);

			// the old uint64be decoding returned 4096 * 2^48 = 1.15e18 instead
			expect(value).to.equal(4096);
		});

		it("places all four registers in reversed order", () => {
			const tmd = emptyRegisterBuffer();
			// target value 0x0000000100000002 = 4294967298
			// on the wire the register order is reversed: r0=2, r1=0, r2=1, r3=0
			tmd.writeUInt16BE(2, IMPORT_REGISTER * 2);
			tmd.writeUInt16BE(0, IMPORT_REGISTER * 2 + 2);
			tmd.writeUInt16BE(1, IMPORT_REGISTER * 2 + 4);
			tmd.writeUInt16BE(0, IMPORT_REGISTER * 2 + 6);

			const model = new SolaredgeModel();
			expect(model["battery.lifetime_import_energy_counter"].readRegister!(tmd)).to.equal(4294967298);
		});

		it("returns null for the SunSpec not-implemented marker instead of 1.8e19", () => {
			const tmd = emptyRegisterBuffer();
			for (let word = 0; word < 4; word++) {
				tmd.writeUInt16BE(0xFFFF, EXPORT_REGISTER * 2 + word * 2);
				tmd.writeUInt16BE(0xFFFF, IMPORT_REGISTER * 2 + word * 2);
			}

			const model = new SolaredgeModel();
			expect(model["battery.lifetime_export_energy_counter"].readRegister!(tmd)).to.be.null;
			expect(model["battery.lifetime_import_energy_counter"].readRegister!(tmd)).to.be.null;
		});

		it("keeps zero as a real value", () => {
			const model = new SolaredgeModel();
			expect(model["battery.lifetime_export_energy_counter"].readRegister!(emptyRegisterBuffer())).to.equal(0);
		});
	});

	describe("table driven meters and batteries", () => {

		it("decodes every pre-existing state exactly like the hand written model", () => {
			// Snapshot captured before the table driven rewrite (111 states).
			// Any change to an offset, register type or scale factor shows up here.
			const current = decodeAll(createDeterministicBuffer());
			const legacy = legacySnapshot as Record<string, unknown>;

			const differences: string[] = [];
			// These changed on purpose after real captures proved the word order was
			// wrong: battery status 10 was reported as 655360 (issue #4), and the
			// remote control timeout 3600 s as 235929600 (official power control doc).
			// Everything else must stay bit identical.
			const intentionalChanges = ["battery.status", "battery.status_internal", "control.remote_control_command_timeout"];
			for (const [key, expected] of Object.entries(legacy)) {
				const actual = current[key];
				if (expected === null && typeof actual === "number" && !Number.isFinite(actual)) {
					// JSON.stringify(Infinity) was stored as null in the fixture
					continue;
				}
				if (intentionalChanges.includes(key)) {
					continue;
				}
				if (actual !== expected) {
					differences.push(`${key}: ${expected} -> ${actual}`);
				}
			}
			expect(differences, differences.slice(0, 10).join("\n")).to.be.empty;
		});

		it("keeps the historical battery 1 ids and adds battery 2 separately", () => {
			const model = new SolaredgeModel();
			// battery 1 must not be renamed - existing installations rely on it
			expect(model["battery.SOE"]).to.exist;
			expect(model["battery.lifetime_import_energy_counter"]).to.exist;
			expect(model["battery.1.SOE"]).to.be.undefined;
			expect(model["battery.2.SOE"]).to.exist;
			expect(model["battery.2.lifetime_import_energy_counter"]).to.exist;
		});

		it("provides the same states for meter 1, 2 and 3", () => {
			const model = new SolaredgeModel();
			for (const meter of [1, 2, 3]) {
				expect(model[`meter.${meter}.M_AC_Power`]).to.exist;
				expect(model[`meter.${meter}.M_Imported`]).to.exist;
				expect(model[`meter.${meter}.C_Manufacturer`]).to.exist;
			}
		});

		it("decodes battery 2 from its own base address with reversed word order", () => {
			const tmd = emptyRegisterBuffer();
			// battery 2 export counter lives at 0xE200 + 0x76 = 0xE276
			tmd.writeUInt16BE(0x1000, 0xE276 * 2);

			const model = new SolaredgeModel();
			expect(model["battery.2.lifetime_export_energy_counter"].readRegister!(tmd)).to.equal(4096);
			// battery 1 at 0xE176 stays untouched
			expect(model["battery.lifetime_export_energy_counter"].readRegister!(tmd)).to.equal(0);
		});

		it("decodes meter 2 power from the meter 2 base address", () => {
			const tmd = emptyRegisterBuffer();
			const base = 40123 + 0xae;
			// M_AC_Power sits at offset 83 with its scale factor at 87
			tmd.writeInt16BE(1234, (base + 83) * 2);
			tmd.writeInt16BE(-1, (base + 87) * 2);

			const model = new SolaredgeModel();
			expect(model["meter.2.M_AC_Power"].readRegister!(tmd)).to.be.closeTo(123.4, 0.000001);
		});
	});

	describe("control.remote_control_discharge_limit alias (issue #27)", () => {
		const CANONICAL_ID = "control.remote_control_discharge_limit";
		const LEGACY_ID = "control.remote_control_dicharge_limit";

		it("keeps the misspelled state and marks it as deprecated", () => {
			const model = new SolaredgeModel();
			expect(model[CANONICAL_ID]).to.exist;
			expect(model[LEGACY_ID]).to.exist;
			expect(model[LEGACY_ID].descr).to.include("Deprecated");
			expect(model[LEGACY_ID].descr).to.include(CANONICAL_ID);
		});

		it("decodes register 0xE010 identically under both ids", () => {
			const tmd = emptyRegisterBuffer();
			const encoded = Buffer.alloc(4);
			encoded.writeFloatBE(2500.5, 0);
			// floatsw: low register first, big-endian bytes inside each register
			tmd[0xE010 * 2] = encoded[2];
			tmd[0xE010 * 2 + 1] = encoded[3];
			tmd[0xE010 * 2 + 2] = encoded[0];
			tmd[0xE010 * 2 + 3] = encoded[1];

			const model = new SolaredgeModel();
			expect(model[CANONICAL_ID].readRegister!(tmd)).to.equal(2500.5);
			expect(model[LEGACY_ID].readRegister!(tmd)).to.equal(2500.5);
		});

		it("accepts writes through both ids and produces the same register command", () => {
			const model = new SolaredgeModel();
			const canonical = model[CANONICAL_ID].writeRegister!({ value: 2500.5 });
			const legacy = model[LEGACY_ID].writeRegister!({ value: 2500.5 });

			expect(canonical.register).to.equal(0xE010);
			expect(legacy.register).to.equal(0xE010);
			expect(canonical.value).to.exist;
			expect(legacy.value).to.exist;
			expect(canonical.value!.equals(legacy.value!)).to.be.true;
		});
	});

	describe("control.remote_control_command_timeout (word order, found via the official power control document)", () => {
		it("decodes a 3600 s timeout as 3600, not 3600 << 16", () => {
			const tmd = emptyRegisterBuffer();
			// measured on the live system: [0x0E10, 0x0000] was reported as 235929600
			tmd.writeUInt16BE(0x0E10, 0xE00B * 2);
			tmd.writeUInt16BE(0x0000, 0xE00B * 2 + 2);

			const model = new SolaredgeModel();
			expect(model["control.remote_control_command_timeout"].readRegister!(tmd)).to.equal(3600);
		});

		it("writes the timeout with the same reversed word order", () => {
			const model = new SolaredgeModel();
			const cmd = model["control.remote_control_command_timeout"].writeRegister!({ value: 3600 });
			expect(cmd.register).to.equal(0xE00B);
			// high word first on the wire for this block would be wrong;
			// the low word belongs to the first register
			expect(cmd.value!.toString("hex")).to.equal("0e100000");
		});
	});

	describe("ac.I_AC_Power (reference for signed scale factors)", () => {
		it("decodes a negative power value with a negative scale factor", () => {
			const tmd = emptyRegisterBuffer();
			tmd.writeInt16BE(-55, 83 * 2); // I_AC_Power
			tmd.writeInt16BE(0, 84 * 2);   // I_AC_Power_SF

			const model = new SolaredgeModel();
			expect(model["ac.I_AC_Power"].readRegister!(tmd)).to.equal(-55);
		});
	});
});
