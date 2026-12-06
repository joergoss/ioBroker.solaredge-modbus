![Logo](admin/solaredge-modbus.png)
# ioBroker.solaredge-modbus

[![NPM version](https://img.shields.io/npm/v/iobroker.solaredge-modbus.svg)](https://www.npmjs.com/package/iobroker.solaredge-modbus)
[![Downloads](https://img.shields.io/npm/dm/iobroker.solaredge-modbus.svg)](https://www.npmjs.com/package/iobroker.solaredge-modbus)
![Number of Installations](https://iobroker.live/badges/solaredge-modbus-installed.svg)
![Current version in stable repository](https://iobroker.live/badges/solaredge-modbus-stable.svg)
[![Dependency Status](https://img.shields.io/david/joergoss/iobroker.solaredge-modbus.svg)](https://david-dm.org/joergoss/iobroker.solaredge-modbus)

[![NPM](https://nodei.co/npm/iobroker.solaredge-modbus.png?downloads=true)](https://nodei.co/npm/iobroker.solaredge-modbus/)

**Tests:** ![Test and Release](https://github.com/joergoss/ioBroker.solaredge-modbus/workflows/Test%20and%20Release/badge.svg)

## solaredge-modbus adapter for ioBroker

Reads a SolarEdge inverter directly via **local SunSpec Modbus TCP** - no SolarEdge cloud account and no internet connection required. Provides inverter, meter and battery values as ioBroker states and supports the SolarEdge storage control registers for writing.

Device documentation: [SolarEdge SunSpec implementation technical note](https://knowledge-center.solaredge.com/sites/kc/files/sunspec-implementation-technical-note.pdf) and [SolarEdge Power Control Open Protocol](https://community.symcon.de/uploads/short-url/aoAU2uHIM0j31NazUuXbUHxi9tE.pdf) (manufacturer documents, mirrored).

### Requirements

- Modbus TCP enabled on the inverter (SolarEdge SetApp: *Site Communication → Modbus TCP*, default port **1502**).
- The inverter accepts **only one Modbus TCP client at a time**. Stop other Modbus clients (another ioBroker modbus instance, Home Assistant, evcc, …) before enabling this adapter, otherwise you will see connection errors.

### Installation

The adapter is being prepared for publication on npm. Until then, download a packaged release from the [GitHub releases page](https://github.com/joergoss/ioBroker.solaredge-modbus/releases) and install it through the ioBroker admin's adapter management. Once it is available on npm, installation works directly from the ioBroker adapter list.

### Configuration

| Setting | Default | Meaning |
|---|---|---|
| `hostname` | – | IP address or hostname of the inverter (required) |
| `port` | 1502 | Modbus TCP port |
| `unitId` | 1 | Modbus unit id of the inverter |
| `meter_count` | 1 | Number of connected SolarEdge meters (1–3) |
| `battery_count` | 1 | Number of batteries (0–2). Set **0** if no battery is installed - the battery blocks are then not polled at all |
| `com_wait_pause` | 200 | Pause in ms between two Modbus requests |
| `main_loop_pause` | 1000 | Pause in ms between two poll cycles |
| `connection_timeout` | 5000 | Connection/socket timeout in ms |
| `max_register_block_size` | 0 | 0 = default requests. Set e.g. 40 to split long reads into smaller chunks. **Caution:** at least one tested firmware stops answering when the battery block is split - use only together with `log_raw_registers` for diagnosis |
| `read_power_control` | off | Additionally reads the power control block 0xF000 (`rrcr_state`, `active_power_limit`, `cosphi`). Leave off if your firmware does not implement it |
| `read_export_control` | off | Additionally reads the export control block 0xF700 (`mode`, `limit_mode`, `site_limit`) for feed-in limitations |
| `auto_detect_devices` | on for new instances | Detects which meters and batteries really exist from their identification blocks. Off = use `meter_count`/`battery_count`. **Note:** the js-controller merges new native defaults into existing instances on adapter updates, so updating enables this unless you switch it off |
| `redetect_interval_minutes` | 15 | Re-runs auto detection periodically to pick up wiring changes. 0 disables; only used when `auto_detect_devices` is on |
| `log_raw_registers` | off | Log every polled block as raw hex values - only for collecting bug report data |

### Provided states

- `common.*` - SunSpec identification (manufacturer, model, serial number, firmware)
- `ac.*`, `dc.*`, `state.*` - inverter measurements, temperature and status
- `meter.1.*` … `meter.3.*` - per meter currents, voltages, power and energy counters
- `battery.*` - battery 1 (historical, unnumbered ids), `battery.2.*` - battery 2
- `control.*` - SolarEdge storage control, writable states are applied on the next poll cycle
- `powercontrol.*` - optional power control block (RRCR state, active power limit, cos phi), enable with `read_power_control`
- `exportcontrol.*` - optional export/feed-in limitation block, enable with `read_export_control`
- `info.connection` - true while the inverter answers

**Discharge limit state names:** `control.remote_control_discharge_limit` is the correctly spelled state. The historical `control.remote_control_dicharge_limit` remains available as a deprecated read/write alias for compatibility with existing scripts, visualisations and history configurations. Both states use the same register (0xE010) and always receive the same polled value; the misspelled state will only be removed in a future major release.

**State quality:** Objects and history configurations are preserved even when values are unavailable. Auto-detected absent meter/battery slots and known legacy ids are set to `null` with quality `0x41` (`general_device_problem`). After three consecutive failures of a poll block, its states are set to `null` with quality `0x42` (`device_not_connected`). Successful reads restore the current value with quality `0x00` (`good`).

### Troubleshooting

**Frequent errors at night or when the inverter changes state:** the inverter simply stops answering Modbus requests while it sleeps. The adapter retries with an increasing delay (up to 60 s) and only logs the first failure plus every 30th one, instead of flooding the log.

**Battery energy counters on BYD and LG batteries:** the decoding is correct, but SolarEdge does not provide reliable lifetime counters for these batteries (documented behaviour, see issue #10). The values may be small, reset unexpectedly or be absent. For energy accounting, prefer integrating `battery.instantaneous_power` yourself or use the meter energy counters instead.

**Battery status values:** `battery.status` is numeric and comes with a text mapping (0 Off, 1 Standby, 2 Initializing, 3 Charge, 4 Discharge, 5 Fault, 6 Preserve Charge, 7 Idle, 10 Power Saving). Scripts can keep comparing numbers.

**To report a decoding problem:** enable `log_raw_registers` for a short time and attach the log lines (`raw registers …`) to your GitHub issue. They contain the exact bytes received, which makes a register-by-register comparison possible without access to your inverter.

## Developer manual
This section is intended for the developer. It can be deleted later

### Getting started

You are almost done, only a few steps left:
1. Create a new repository on GitHub with the name `ioBroker.solaredge-modbus`
1. Initialize the current folder as a new git repository:  
	```bash
	git init -b main
	git add .
	git commit -m "Initial commit"
	```
1. Link your local repository with the one on GitHub:  
	```bash
	git remote add origin https://github.com/joergoss/ioBroker.solaredge-modbus
	```

1. Push all files to the GitHub repo:  
	```bash
	git push origin main
	```

1. Head over to [src/main.ts](src/main.ts) and start programming!

### Best Practices
We've collected some [best practices](https://github.com/ioBroker/ioBroker.repositories#development-and-coding-best-practices) regarding ioBroker development and coding in general. If you're new to ioBroker or Node.js, you should
check them out. If you're already experienced, you should also take a look at them - you might learn something new :)

### Scripts in `package.json`
Several npm scripts are predefined for your convenience. You can run them using `npm run <scriptname>`
| Script name | Description |
|-------------|-------------|
| `build:ts` | Compile the TypeScript sources. |
| `watch:ts` | Compile the TypeScript sources and watch for changes. |
| `watch` | Shortcut for `npm run watch:ts` |
| `test:ts` | Executes the tests you defined in `*.test.ts` files. |
| `test:package` | Ensures your `package.json` and `io-package.json` are valid. |
| `test:unit` | Tests the adapter startup with unit tests (fast, but might require module mocks to work). |
| `test:integration` | Tests the adapter startup with an actual instance of ioBroker. |
| `test` | Performs a minimal test run on package files and your tests. |
| `check` | Performs a type-check on your code (without compiling anything). |
| `lint` | Runs `ESLint` to check your code for formatting errors and potential bugs. |
| `release` | Creates a new release, see [`@alcalzone/release-script`](https://github.com/AlCalzone/release-script#usage) for more details. |

### Writing tests
When done right, testing code is invaluable, because it gives you the 
confidence to change your code while knowing exactly if and when 
something breaks. A good read on the topic of test-driven development 
is https://hackernoon.com/introduction-to-test-driven-development-tdd-61a13bc92d92. 
Although writing tests before the code might seem strange at first, but it has very 
clear upsides.

The template provides you with basic tests for the adapter startup and package files.
It is recommended that you add your own tests into the mix.

### Publishing the adapter
Using GitHub Actions, you can enable automatic releases on npm whenever you push a new git tag that matches the form 
`v<major>.<minor>.<patch>`. We **strongly recommend** that you do. The necessary steps are described in `.github/workflows/test-and-release.yml`.

Since you installed the release script, you can create a new
release simply by calling:
```bash
npm run release
```
Additional command line options for the release script are explained in the
[release-script documentation](https://github.com/AlCalzone/release-script#command-line).

To get your adapter released in ioBroker, please refer to the documentation 
of [ioBroker.repositories](https://github.com/ioBroker/ioBroker.repositories#requirements-for-adapter-to-get-added-to-the-latest-repository).

### Test the adapter manually with dev-server
Since you set up `dev-server`, you can use it to run, test and debug your adapter.

You may start `dev-server` by calling from your dev directory:
```bash
dev-server watch
```

The ioBroker.admin interface will then be available at http://localhost:9981/

Please refer to the [`dev-server` documentation](https://github.com/ioBroker/dev-server#command-line) for more details.

## Changelog
### **WORK IN PROGRESS**
* (joergoss) mark states of absent devices and repeatedly failed blocks unavailable with meaningful quality, restore good quality on successful reads, preserve objects/history (#34)

### 0.6.3 (2026-12-06)
* (joergoss) treat OutOfSync as a protocol-fatal error: abort the cycle, discard the partial buffer and reconnect instead of skipping every remaining block and publishing mixed data (#33)

### 0.6.2 (2026-12-06)
* (joergoss) fix shutdown during in-flight Modbus I/O: close cancels pending connects/requests and inter-request pauses immediately, preserves jsmodbus close cleanup, no new unload timer, no post-shutdown backoff or state writes (#31)

### 0.6.1 (2026-12-05)
* (joergoss) add correctly spelled `control.remote_control_discharge_limit`; keep `control.remote_control_dicharge_limit` as a deprecated read/write alias (#27)

### 0.6.0 (2026-11-22)
* (joergoss) onUnload waits for an in-flight poll cycle before closing (the remaining source of "DB closed" errors in #2)
* (joergoss) removed unused Victron-specific helpers from solaredgeUtil

### 0.5.0 (2026-11-21)
* (joergoss) meet the ioBroker repository requirements, verified with the official @iobroker/repochecker: current js-controller and admin dependencies, deprecated fields removed, framework timers, compact-mode safe tools, node 26 in CI, trusted publishing for npm, release tooling, complete i18n files, dependabot hardening

For older entries see [CHANGELOG_OLD.md](CHANGELOG_OLD.md).

## License
MIT License

Copyright (c) 2022-2026 joergoss <joerg.oss@gmx.de>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.