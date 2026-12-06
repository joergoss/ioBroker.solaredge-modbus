/** Number of consecutive failed poll cycles before a block is marked stale. */
export const STALE_BLOCK_THRESHOLD = 3;

/** ioBroker quality values used here (enum exists only at type level). */
export const STATE_QUALITY = {
	good: 0x00,
	generalDeviceProblem: 0x41,
	deviceNotConnected: 0x42,
} as const;

/** Maps a poll block label to the state ids fed by that block. */
export function blockAffectsState(label: string, stateId: string): boolean {
	const base = label.split("#", 1)[0];
	if (base === "inverter") {
		return /^(common|ac|dc|state)\./.test(stateId);
	}
	if (base === "control") {
		return stateId.startsWith("control.");
	}
	if (base === "powercontrol") {
		return stateId.startsWith("powercontrol.");
	}
	if (base === "exportcontrol") {
		return stateId.startsWith("exportcontrol.");
	}
	const battery = /^battery(\d+)\.block[12]$/.exec(base);
	if (battery) {
		return battery[1] === "1" ? stateId.startsWith("battery.") && !stateId.startsWith("battery.2.") : stateId.startsWith(`battery.${battery[1]}.`);
	}
	const meter = /^meter(\d+)\.block[12]$/.exec(base);
	if (meter) {
		return stateId.startsWith(`meter.${meter[1]}.`);
	}
	return false;
}

/** True when at least one label reached the stale threshold for this state. */
export function stateIsStale(stateId: string, failedCycles: ReadonlyMap<string, number>): boolean {
	for (const [label, cycles] of failedCycles) {
		if (cycles >= STALE_BLOCK_THRESHOLD && blockAffectsState(label, stateId)) {
			return true;
		}
	}
	return false;
}
