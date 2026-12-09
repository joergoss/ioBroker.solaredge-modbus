# Older changelog entries

### 0.0.25 (2022-09-13)
fix I_AC_Energy_WH scaling factor
add connection_timout parameter

### 0.0.24 (2022-06-03)
debug code removed

### 0.0.23 (2022-06-03)
debug code removed

### 0.0.22 (2022-05-31)
fix dc.I_DC_Power unit -> int build

### 0.0.21 (2022-05-31)
fix dc.I_DC_Power unit -> int

### 0.0.20 (2022-05-19)
using adapterConfig for com_wait_pause

### 0.0.19 (2022-05-17)
add com_wait_pause config
add main_loop_pause config

### 0.0.18 (2022-05-17)
com_wait_pause = 100 // ms

### 0.0.17 (2022-05-17)
com_wait_pause = 50 // ms

### 0.0.16 (2022-05-02)
edit connection error handling
add timout
reactivate restart after 10 watchdog cycles

### 0.0.15 (2022-04-25)
add connection fail counter
restart adapter

### 0.0.14 (2022-03-29)
add debug log messages and connection lost warning

### 0.0.13 (2022-03-29)
add connection watchdog

### 0.0.12 (2022-03-28)
modbus timing

### 0.0.11 (2022-03-28)
modbus timing

### 0.0.10 (2022-03-21)
fix connection status

### 0.0.9 (2022-03-21)
connection status

### 0.0.8 (2022-03-21)
clean code
update only changed values

### 0.0.7 (2022-03-08)
add first meter model
readHoldingRegisterBlock lenght +1 -> letztes Byte fehlte

### 0.0.6 (2022-02-22)
	change modbus read write logic

### 0.0.5 (2022-02-21)
fix build files

### 0.0.4 (2022-02-21)
fix initObjects

### 0.0.3 (2022-02-21)
extend data model with states

### 0.0.2 (2022-02-17)
* (joergoss) initial release
## 0.6.1 (2026-12-05)
* (joergoss) add correctly spelled `control.remote_control_discharge_limit`; keep `control.remote_control_dicharge_limit` as a deprecated read/write alias (#27)

## 0.6.0 (2026-11-22)
* (joergoss) onUnload waits for an in-flight poll cycle before closing (the remaining source of "DB closed" errors in #2)
* (joergoss) removed unused Victron-specific helpers from solaredgeUtil

## 0.5.0 (2026-11-21)
* (joergoss) meet the ioBroker repository requirements, verified with the official @iobroker/repochecker: current js-controller and admin dependencies, deprecated fields removed, framework timers, compact-mode safe tools, node 26 in CI, trusted publishing for npm, release tooling, complete i18n files, dependabot hardening

## 0.4.2 (2026-11-21)
* (joergoss) fix remote_control_command_timeout word order (uint32sw) for read and write - a 3600 s timeout was shown as 235929600 (found via the official Power Control Open Protocol document)
* (joergoss) full audit against official SolarEdge documents: all 41 inverter registers match technical note 3.3, meter map without type deviations

## 0.4.1 (2026-11-21)
* (joergoss) fix: write every state once after the first poll, including values that are 0 from the start - such states stayed empty before (found on the live system)

## 0.4.0 (2026-11-21)
* (joergoss) deep audit: every meter and battery register cross checked address by address against an independent implementation
* (joergoss) new states: full meter identification (option, version, serial number, address, SunSpec DID and block length), battery SunSpec DID and event logs - all within blocks that are polled anyway
* (joergoss) fix 64 bit writes (JavaScript shift was a no-op); the write path is now covered by a modbus test server including FIFO ordering and exact bytes

## 0.3.0 (2026-11-21)
* (joergoss) admin UI migrated to JSON config: grouped sections, min/max validation, help texts, German/English translations, conditional visibility
* (joergoss) toolchain modernised: typescript 5.9, eslint 9 flat config, @typescript-eslint 8, adapter-core 3.4.3, jsmodbus 5, @types/node 22, @types/iobroker 4
* (joergoss) removed unused generator code and dependencies (tools.ts/axios, gulp, proxyquire)
* (joergoss) CI actions updated (testing-action-check v2)

## 0.2.0 (2026-11-21)
* (joergoss) battery status text mapping including 10 = Power Saving; 6/7 corrected to Preserve Charge/Idle (#11)
* (joergoss) optional export control block 0xF700 (mode, limit_mode, site_limit) (#12)
* (joergoss) periodic re-detection of meters and batteries via redetect_interval_minutes (default 15)
* (joergoss) document that BYD/LG lifetime counters are unreliable at the source, in the data point descriptions too (#10)

## 0.1.1 (2026-11-21)
* (joergoss) fix: do not write states for meters/batteries that are not configured or detected - found on the live system, which logged "no existing object" warnings for every empty slot

## 0.1.0 (2026-11-21)
* (joergoss) fix battery 64 bit lifetime counters and battery status: reversed word order, verified against a real SE10K + BYD capture (#4)
* (joergoss) support meter 1-3 and battery 1-2 from table driven register definitions; battery 1 keeps its historical state ids
* (joergoss) optional power control block 0xF000 (rrcr_state, active_power_limit, cosphi)
* (joergoss) optional automatic detection of meters and batteries from their identification blocks (opt-in for existing instances)
* (joergoss) persistent modbus session instead of reconnecting every second, per-request timeouts, block level fault tolerance (#13)
* (joergoss) control commands are written FIFO; invalid values (Infinity/NaN/not implemented) become null; meaningful ioBroker roles per unit; metadata of existing objects is refreshed
* (joergoss) diagnostics: raw register logging, offline capture decoding, live check tool; dependabot enabled

## 0.0.26 (2026-11-20)
* (joergoss) fix ac.I_AC_Energy_WH: read the scale factor as signed int16 (#1)
* (joergoss) fix adapter lifecycle: clear watchdog and main loop on unload, close sockets on errors and timeouts (#2)
* (joergoss) calm connection logging: real error messages instead of "{}", throttled repeats and exponential backoff while the inverter sleeps at night (#2)
* (joergoss) validate hostname/port/unitId before connecting instead of failing with ERR_MISSING_ARGS every second
* (joergoss) new defaults for fresh instances: port 1502, unitId 1, connection_timeout 5000 ms
* (joergoss) maintenance: CI repaired and running on node 22/24, mocha 11, @iobroker/testing 6, io-package schema (tier, licenseInformation), register level unit tests, repository moved to github.com/joergoss
