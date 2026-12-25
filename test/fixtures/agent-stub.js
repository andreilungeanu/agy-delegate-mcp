#!/usr/bin/env node
// Minimal stub for doctor agent.version probes: `stub --version` prints a version string.
if (process.argv.includes("--version")) {
  console.log("fake-agent 2.0.0");
  process.exit(0);
}
// `stub usage --json` prints what the test put in STUB_USAGE; without it, the stub is an agy with no such command.
if (process.argv.slice(2).join(" ") === "usage --json" && process.env.STUB_USAGE) {
  console.log(process.env.STUB_USAGE);
  process.exit(Number(process.env.STUB_USAGE_EXIT ?? 0));
}
process.exit(1);
