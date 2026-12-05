const path = require("path");
const { tests } = require("@iobroker/testing");

// Run integration tests - See https://github.com/ioBroker/testing for a detailed explanation and further options
// Use released controllers instead of the moving "dev" tag. The current 8.x
// development package no longer creates iobroker-data/iobroker.json during
// installation, so the harness fails before the adapter is even started.
tests.integration(path.join(__dirname, ".."), {
	controllerVersion: "latest",
});
