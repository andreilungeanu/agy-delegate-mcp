import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createServer } from "node:http";
import { readAgyUsage } from "../src/account.js";
import { runDoctor as rawRunDoctor, readLatestAgyVersion } from "../src/doctor.js";
import { AcpClient } from "../src/acp-client.js";
import { isChildAlive } from "../src/proc.js";
import { doctorOutputShape, doctorAgentShape, doctorSessionShape, doctorModelsShape } from "./output-shapes.js";
import { VERSION } from "../src/version.js";
import { DEFAULT_MODEL } from "../src/model-options.js";

// Every result this suite produces is parsed against a strict copy of doctorOutputShape, for
// the reason delegate-helpers.js does the same: the shape is not declared to hosts, so a field
// added to the result but forgotten there would drift undocumented and no test would fail.
// Each nested object is made strict too, because .strict() does not look inside one.
const strictOutput = z.object({
  ...doctorOutputShape,
  agent: z.object(doctorAgentShape).strict(),
  session: z.object(doctorSessionShape).strict().optional(),
  models: z.object(doctorModelsShape).strict().optional(),
}).strict();
// Offline unless a test names its own release manifest.
const runDoctor = async (opts) => {
  const out = await rawRunDoctor({ readLatest: async () => null, ...opts });
  strictOutput.parse(out);
  return out;
};

const stubPath = fileURLToPath(new URL("./fixtures/agent-stub.js", import.meta.url));

function stubSpawnSpec() {
  return {
    command: stubPath,
    args: ["acp"],
    options: { shell: false },
  };
}

test("runDoctor reports agent.found, command, and version for a present launcher", async () => {
  const out = await runDoctor({
    spawnSpec: stubSpawnSpec(),
    getClientInfo: () => ({ capabilities: {}, version: {} }),
  });
  assert.equal(out.agent.found, true);
  assert.match(out.agent.command, /agent-stub\.js/);
  assert.equal(out.agent.version, "fake-agent 2.0.0");
  assert.equal(out.session, undefined);
});

test("runDoctor reports agent.version null when the command fails", async () => {
  const out = await runDoctor({
    spawnSpec: { command: "nonexistent-agent-xyz-12345", args: ["acp"], options: {} },
    getClientInfo: () => ({ capabilities: {}, version: {} }),
  });
  assert.equal(out.agent.found, false);
  assert.equal(out.agent.version, null);
});

test("runDoctor says so when --version prints nothing", async () => {
  const command = fileURLToPath(new URL("./fixtures/version-silent.js", import.meta.url));
  const out = await runDoctor({ spawnSpec: { command, args: ["acp"], options: { shell: false } } });
  assert.deepEqual(out.warnings, ["agy did not answer --version: version probe printed nothing"]);
});

// Through a shell the probe's spawn succeeds even for a missing launcher, so found read true.
test("runDoctor reports found false for a missing launcher run through a shell", async () => {
  const out = await runDoctor({
    spawnSpec: { command: "nonexistent-agent-xyz-12345", args: ["acp"], options: { shell: true } },
    getClientInfo: () => ({ capabilities: {}, version: {} }),
  });
  assert.equal(out.agent.found, false);
  assert.equal(out.agent.version, null);
});

test("runDoctor times out a launcher that never answers --version", async () => {
  const hangPath = fileURLToPath(new URL("./fixtures/version-hang-stub.js", import.meta.url));
  const started = Date.now();
  const out = await runDoctor({
    spawnSpec: { command: hangPath, args: ["acp"], options: { shell: false } },
    versionTimeoutMs: 250,
    getClientInfo: () => ({ capabilities: {}, version: {} }),
  });
  assert.ok(Date.now() - started < 8000, "the probe must time out, not hang");
  // The launcher spawned, so it is found; it just never answered.
  assert.equal(out.agent.found, true);
  assert.equal(out.agent.version, null);
  assert.match(out.agent.error, /version probe timed out after 250ms/);
});

test("runDoctor reports what the launcher printed when --version exits non-zero", async () => {
  const failPath = fileURLToPath(new URL("./fixtures/version-exit-one.js", import.meta.url));
  const out = await runDoctor({
    spawnSpec: { command: failPath, args: ["acp"], options: { shell: false } },
    getClientInfo: () => ({ capabilities: {}, version: {} }),
  });
  assert.equal(out.agent.found, true);
  assert.equal(out.agent.version, null);
  assert.equal(out.agent.error, "version probe exited 1: Error: a part of the CLI is missing. Reinstall it.");
});

test("runDoctor probes a .mjs launcher with node", async () => {
  const mjsPath = fileURLToPath(new URL("./fixtures/agent-stub.mjs", import.meta.url));
  const out = await runDoctor({
    spawnSpec: { command: mjsPath, args: ["acp"], options: { shell: false } },
    getClientInfo: () => ({ capabilities: {}, version: {} }),
  });
  assert.equal(out.agent.found, true);
  assert.equal(out.agent.version, "fake-agent-mjs 2.0.0");
  assert.equal(out.agent.error, undefined);
});

// version-argv.mjs prints the arguments it received, as node <script> stands in for a wrapper.
test("runDoctor keeps the launcher prefix before acp when probing the version", async () => {
  const argvPath = fileURLToPath(new URL("./fixtures/version-argv.mjs", import.meta.url));
  const probe = async (command, args) => {
    const out = await runDoctor({ spawnSpec: { command, args, options: { shell: false } } });
    assert.equal(out.agent.error, undefined);
    return out.agent.version;
  };
  assert.equal(await probe(process.execPath, [argvPath, "acp"]), '["--version"]', "the script runs, not node --version");
  assert.equal(await probe(process.execPath, [argvPath, "acp", "--trailing"]), '["--version"]', "what follows acp is dropped");
  assert.equal(await probe(argvPath, ["--stdio"]), '["--version"]', "with no acp token, --version alone");
});

// The probe opens stderr as a pipe. With no reader on it the launcher cannot drain its own
// write buffer and never exits, so a merely noisy launcher gets diagnosed as one that spawned
// and never answered — the same output as a wedged agent, for a healthy one.
test("runDoctor reads the version of a launcher that floods stderr", async () => {
  const floodPath = fileURLToPath(new URL("./fixtures/version-stderr-flood.js", import.meta.url));
  const started = Date.now();
  const out = await runDoctor({
    spawnSpec: { command: floodPath, args: ["acp"], options: { shell: false } },
    versionTimeoutMs: 4000,
    getClientInfo: () => ({ capabilities: {}, version: {} }),
  });
  assert.ok(Date.now() - started < 4000, "the probe must not reach its timeout");
  assert.equal(out.agent.found, true);
  assert.equal(out.agent.version, "fake-agent 3.0.0");
  assert.equal(out.agent.error, undefined);
});

test("runDoctor reports the client's identity and protocol revision, not its capabilities", async () => {
  const withElicit = await runDoctor({
    spawnSpec: stubSpawnSpec(),
    getClientInfo: () => ({
      capabilities: { elicitation: {} },
      version: { name: "test-client", version: "1.0" },
      protocolVersion: "2026-07-28",
    }),
  });
  assert.deepEqual(withElicit.client, { name: "test-client", version: "1.0", protocolVersion: "2026-07-28" });

  const withoutElicit = await runDoctor({
    spawnSpec: stubSpawnSpec(),
    getClientInfo: () => ({ capabilities: {}, version: {} }),
  });
  assert.equal("protocolVersion" in withoutElicit.client, false, "absent, not null, when the host named none");
});

test("runDoctor deep:false does not run handshake", async () => {
  let handshakeCalls = 0;
  const clientFactory = () => {
    handshakeCalls++;
    return {
      start: async () => {},
      initialize: async () => {},
      newSession: async () => ({ sessionId: "s" }),
      stop: () => {},
    };
  };
  const out = await runDoctor({
    deep: false,
    spawnSpec: stubSpawnSpec(),
    clientFactory,
    getClientInfo: () => ({ capabilities: {}, version: {} }),
  });
  assert.equal(handshakeCalls, 0);
  assert.equal(out.session, undefined);
  assert.equal(out.models, undefined);
});

/** What agy 1.6.4 prints for `usage --json`, cut to the fields doctor reads. */
const agyUsage = (...buckets) => JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets }] } } });
const bucket = (window, remaining_fraction, reset_time) => ({ window, remaining_fraction, ...(reset_time ? { reset_time } : {}) });

async function doctorWithUsage(usage, opts = {}) {
  const session = () => ({ start: async () => {}, initialize: async () => {}, newSession: async () => ({ sessionId: "s" }), stop: () => {} });
  if (usage) process.env.STUB_USAGE = usage;
  try {
    return await runDoctor({ deep: true, spawnSpec: stubSpawnSpec(), clientFactory: session, workspace: process.cwd(), ...opts });
  } finally {
    delete process.env.STUB_USAGE;
  }
}

test("doctor deep reports each window agy usage prints, and warns from 80% used", async () => {
  const quiet = await doctorWithUsage(agyUsage(bucket("weekly", 0.9394, "2026-12-26T21:58:16Z"), bucket("5h", 1, "1970-01-01T00:00:00Z")));
  assert.deepEqual(quiet.usage, {
    groups: [{ name: "Gemini Models", windows: [{ window: "7d", usedPercent: 6, resetsAt: "2026-12-26T21:58:16Z" }, { window: "5h", usedPercent: 0 }] }],
  });
  assert.deepEqual(quiet.warnings, []);

  const low = await doctorWithUsage(agyUsage(bucket("weekly", 0.15), bucket("5h", 0, "2026-12-25T10:29:46Z")));
  assert.deepEqual(low.warnings, [
    "agy's 7d usage for Gemini Models is at 85%.",
    "agy's 5h limit for Gemini Models is used up; it resets at 2026-12-25T10:29:46Z.",
  ]);
});

test("doctor deep says usage is unreadable when agy has no usage command or prints something else", async () => {
  for (const printed of [undefined, "not json", JSON.stringify({ status: "SUCCESS" }), agyUsage()]) {
    const out = await doctorWithUsage(printed);
    assert.deepEqual(out.usage, { ran: false, reason: "unreadable" }, String(printed));
    assert.deepEqual(out.warnings, []);
  }
});

test("doctor deep warns from exactly 80% used, and says 100% only when nothing is left", async () => {
  const out = await doctorWithUsage(agyUsage(bucket("weekly", 0.204), bucket("5h", 0.004)));
  assert.deepEqual(out.usage.groups[0].windows.map((w) => w.usedPercent), [80, 99]);
  assert.deepEqual(out.warnings, ["agy's 5h usage for Gemini Models is at 99%."]);
  const at = await doctorWithUsage(agyUsage(bucket("weekly", 0.2)));
  assert.deepEqual(at.warnings, ["agy's 7d usage for Gemini Models is at 80%."]);
});

test("reading the usage does not set off agy's own update, whatever the environment says", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agy-usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const launcher = join(dir, "agy.cjs");
  writeFileSync(launcher, "console.log(JSON.stringify({ command: { data: { off: process.env.AGY_CLI_DISABLE_AUTO_UPDATE } } }))");
  const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "false" };
  assert.deepEqual(await readAgyUsage({ command: launcher, args: ["acp"], options: { env } }), { off: "true" });
});

test("a character agy's usage splits over two chunks stays whole", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agy-usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const launcher = join(dir, "agy.cjs");
  writeFileSync(launcher, `
    const text = Buffer.from('{"command":{"data":{"name":"démo"}}}'), cut = text.indexOf(0xc3) + 1;
    process.stdout.write(text.subarray(0, cut));
    setTimeout(() => process.stdout.write(text.subarray(cut)), 200);
  `);
  assert.deepEqual(await readAgyUsage({ command: launcher, args: ["acp"] }), { name: "démo" });
});

test("doctor deep does not trust quota from an agy usage that failed", async () => {
  process.env.STUB_USAGE_EXIT = "1";
  try {
    assert.deepEqual((await doctorWithUsage(agyUsage(bucket("5h", 0.5)))).usage, { ran: false, reason: "unreadable" });
  } finally {
    delete process.env.STUB_USAGE_EXIT;
  }
});

test("doctor deep reads no usage when the session did not open", async () => {
  const failing = () => ({ start: async () => { throw new Error("no"); }, stop: () => {} });
  const out = await doctorWithUsage(undefined, { clientFactory: failing, readUsage: async () => assert.fail("read") });
  assert.equal(out.usage, undefined);
});

test("runDoctor deep:true runs handshake via clientFactory", async () => {
  const calls = [];
  const clientFactory = ({ spawnSpec }) => {
    calls.push("factory");
    return {
      start: async () => { calls.push("start"); },
      initialize: async () => { calls.push("initialize"); },
      newSession: async (cwd) => { calls.push("newSession", cwd); return { sessionId: "s" }; },
      stop: () => { calls.push("stop"); },
    };
  };
  const out = await runDoctor({
    deep: true,
    spawnSpec: stubSpawnSpec(),
    clientFactory,
    workspace: process.cwd(),
    getClientInfo: () => ({ capabilities: {}, version: {} }),
  });
  assert.deepEqual(out.session, { ok: true, modes: [] });
  assert.deepEqual(out.models, {
    default: DEFAULT_MODEL,
    defaultAvailable: null,
    current: null,
    available: [],
    currentModelOptions: [],
  });
  assert.deepEqual(out.auth, { status: "ok" }, "a session that opened is signed in; no tier, no plan");
  assert.ok(calls.includes("start"));
  assert.ok(calls.includes("initialize"));
  assert.ok(calls.includes("newSession"));
  assert.ok(calls.includes("stop"));
});

// model and mode are reported as models.current and session.modes, so they are dropped here.
test("runDoctor deep:true reports currentModelOptions without the model and mode keys", async () => {
  const clientFactory = () => ({
    start: async () => {},
    initialize: async () => {},
    newSession: async () => ({ sessionId: "s" }),
    stop: () => {},
    configOptions: [
      { id: "model", options: [{ value: "gemini-4-neon-high" }] },
      { id: "mode", options: [{ value: "agent" }] },
      { id: "fast", options: [{ value: "false" }, { value: "true" }] },
      { id: "thinking", options: [{ value: "high" }, { value: 7 }] },
    ],
  });
  const out = await runDoctor({
    deep: true,
    spawnSpec: stubSpawnSpec(),
    clientFactory,
    workspace: process.cwd(),
    getClientInfo: () => ({ capabilities: {}, version: {} }),
  });
  assert.deepEqual(out.models.currentModelOptions, [
    { id: "fast", values: ["false", "true"] },
    // 7 is dropped: a non-string value is not something a caller can pass back.
    { id: "thinking", values: ["high"] },
  ]);
});

// An unfamiliar id is recognizable as effort only by its name and category, and currentValue is
// the level in force for the model. Each is kept only as a string.
test("runDoctor deep:true reports option name, category and current value when sent", async () => {
  const clientFactory = () => ({
    start: async () => {},
    initialize: async () => {},
    newSession: async () => ({ sessionId: "s" }),
    stop: () => {},
    configOptions: [
      {
        id: "reasoning_effort", name: "Effort", category: "thought_level", currentValue: "high",
        options: [{ value: "low" }, { value: "medium" }, { value: "high" }, { value: "xhigh" }],
      },
      { id: "fast", name: 7, category: null, currentValue: false, options: [{ value: "false" }, { value: "true" }] },
    ],
  });
  const out = await runDoctor({
    deep: true,
    spawnSpec: stubSpawnSpec(),
    clientFactory,
    workspace: process.cwd(),
    getClientInfo: () => ({ capabilities: {}, version: {} }),
  });
  assert.deepEqual(out.models.currentModelOptions, [
    {
      id: "reasoning_effort", name: "Effort", category: "thought_level",
      values: ["low", "medium", "high", "xhigh"], currentValue: "high",
    },
    { id: "fast", values: ["false", "true"] },
  ]);
});

test("runDoctor deep:true reports handshake error without throwing", async () => {
  const clientFactory = () => ({
    start: async () => { throw new Error("not logged in"); },
    initialize: async () => {},
    newSession: async () => ({}),
    stop: () => {},
  });
  const out = await runDoctor({
    deep: true,
    spawnSpec: stubSpawnSpec(),
    clientFactory,
    getClientInfo: () => ({ capabilities: {}, version: {} }),
  });
  assert.equal(out.session.ok, false);
  assert.match(out.session.error, /not logged in/);
  assert.ok(out.warnings.some((w) => /handshake failed: not logged in/.test(w)));
  assert.equal(out.models, undefined);
});

test("runDoctor deep:true waits for an agent that takes 25 s to start", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const clientFactory = () => ({
    start: async () => {},
    initialize: () => new Promise((resolve) => {
      setTimeout(resolve, 25_000);
      setImmediate(() => t.mock.timers.tick(25_000));
    }),
    newSession: async () => ({ sessionId: "s" }),
    stop: () => {},
  });
  const out = await runDoctor({ deep: true, spawnSpec: stubSpawnSpec(), clientFactory });
  assert.deepEqual(out.session, { ok: true, modes: [] });
});

test("runDoctor deep:true times out a hanging handshake and stops the client", async () => {
  let stopCalls = 0;
  const clientFactory = () => ({
    start: () => new Promise(() => {}), // hangs forever
    initialize: async () => {},
    newSession: async () => ({ sessionId: "s" }),
    stop: () => { stopCalls++; },
  });
  const out = await runDoctor({
    deep: true,
    spawnSpec: stubSpawnSpec(),
    clientFactory,
    handshakeTimeoutMs: 50,
    getClientInfo: () => ({ capabilities: {}, version: {} }),
  });
  assert.equal(out.session.ok, false);
  assert.match(out.session.error, /timed out after 50ms/);
  assert.ok(stopCalls >= 1, "expected the hanging client to be stopped");
});

test("runDoctor reports the plugin version, and the env knobs only when set", async () => {
  const out = await runDoctor({
    spawnSpec: stubSpawnSpec(),
    getClientInfo: () => ({ capabilities: {}, version: {} }),
    env: { AGY_DELEGATE_BACKGROUND_WAIT_MS: "5000", AGY_DELEGATE_ALWAYS_APPROVE: "1", UNRELATED: "1" },
  });
  assert.equal(out.plugin.version, VERSION);
  assert.deepEqual(out.env, { AGY_DELEGATE_BACKGROUND_WAIT_MS: "5000", AGY_DELEGATE_ALWAYS_APPROVE: "1" });

  const quiet = await runDoctor({ spawnSpec: stubSpawnSpec(), env: {} });
  assert.equal("env" in quiet, false);
});

test("runDoctor reads the plugin version fresh rather than from a load-time constant", async () => {
  // The MCP child is long-lived; a version frozen at process start goes stale after an
  // in-place upgrade. doctor must resolve it through the reader it is given, each call.
  const out = await runDoctor({
    spawnSpec: stubSpawnSpec(),
    getClientInfo: () => ({ capabilities: {}, version: {} }),
    readVersion: () => "9.9.9-fresh",
  });
  assert.equal(out.plugin.version, "9.9.9-fresh");
});

test("runDoctor flags a workspace that is not there", async () => {
  const out = await runDoctor({ spawnSpec: stubSpawnSpec(), workspace: join(tmpdir(), "no-such-workspace-xyz") });
  assert.equal(out.workspace.exists, false);
  assert.ok(out.warnings.some((w) => w.startsWith("workspace does not exist")));
});

test("runDoctor leaves login unknown without deep: agy has no status command", async () => {
  const out = await runDoctor({ spawnSpec: stubSpawnSpec() });
  assert.deepEqual(out.auth, { status: "unknown" });
  assert.deepEqual(out.warnings, []);
});

test("runDoctor deep:true reads agy's auth_required as signed out", async () => {
  const clientFactory = () => ({
    start: async () => {},
    initialize: async () => {},
    newSession: async () => { throw Object.assign(new Error("Authentication required"), { code: -32000 }); },
    stop: () => {},
  });
  const out = await runDoctor({ deep: true, spawnSpec: stubSpawnSpec(), clientFactory });
  assert.deepEqual(out.auth, { status: "logged-out" });
  assert.equal(out.session.ok, false);
  assert.deepEqual(out.warnings, ["agy is not signed in. Run `agy` once in a terminal and sign in."]);
});

test("runDoctor warns about a launcher it cannot find", async () => {
  const out = await runDoctor({ spawnSpec: { command: "nonexistent-agent-xyz-12345", args: ["acp"], options: {} } });
  assert.deepEqual(out.auth, { status: "unknown" });
  assert.ok(out.warnings.some((w) => /not found/.test(w)));
});

test("runDoctor deep:true reports the models and modes the session offers", async () => {
  const clientFactory = () => ({
    start: async () => {},
    initialize: async function () {
      this.agentCapabilities = { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { list: {} } };
    },
    newSession: async function () {
      this.sessionModels = { currentModelId: "gemini-4-neon-high", availableModels: [{ modelId: "gemini-4-neon-high" }, { modelId: "claude-opus-5-5-high" }] };
      this.sessionModes = { currentModeId: "default", availableModes: [{ id: "default" }, { id: "accept-edits" }, { id: "auto" }, { id: "plan" }] };
      return { sessionId: "s" };
    },
    stop: () => {},
  });
  const out = await runDoctor({
    deep: true,
    spawnSpec: stubSpawnSpec(),
    clientFactory,
    workspace: process.cwd(),
    getClientInfo: () => ({ capabilities: {}, version: {} }),
  });
  assert.deepEqual(out.session, { ok: true, modes: ["default", "accept-edits", "auto", "plan"] });
  assert.equal(out.models.current, "gemini-4-neon-high");
  assert.deepEqual(out.models.available, ["gemini-4-neon-high", "claude-opus-5-5-high"]);
  assert.equal(out.models.defaultAvailable, false);
});

test("runDoctor deep:true names the model agy falls back to when the account lacks the default", async () => {
  const clientFactory = () => ({
    start: async () => {},
    initialize: async () => {},
    newSession: async function () {
      this.configOptions = [{ id: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }] }];
      return { sessionId: "s" };
    },
    stop: () => {},
  });
  const out = await runDoctor({ deep: true, spawnSpec: stubSpawnSpec(), clientFactory });
  assert.equal(out.models.defaultAvailable, false);
  assert.deepEqual(out.warnings, [
    `The default model ${DEFAULT_MODEL} is not among the models this account offers; a delegation that names no model runs agy's default (gemini-4-neon).`,
  ]);
});

// agy 1.5.13's session/new: availableModels carries every model with a level suffix, while the
// model config option carries the base ids delegate's model takes.
test("runDoctor deep:true lists agy's base model ids and reports the account tier as the plan", async () => {
  const clientFactory = () => ({
    start: async () => {},
    initialize: async () => {},
    newSession: async function () {
      this.sessionModels = { currentModelId: "gemini-4-neon-high", availableModels: [{ modelId: "gemini-4-neon-high" }, { modelId: "gemini-4-neon-low" }] };
      this.configOptions = [
        { id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }, { value: "gemini-3.8-flash" }] },
        { id: "thought_level", name: "Thinking Level", category: "thought_level", currentValue: "high", options: [{ value: "low" }, { value: "high" }] },
        { id: "mode", category: "mode", currentValue: "default", options: [{ value: "default" }, { value: "plan" }] },
      ];
      this.sessionMeta = { antigravity: { tier: { name: "Google AI Pro", id: "g1-pro-tier" } } };
      return { sessionId: "s" };
    },
    stop: () => {},
  });
  const out = await runDoctor({ deep: true, spawnSpec: stubSpawnSpec(), clientFactory, workspace: process.cwd() });
  assert.deepEqual(out.models.available, ["gemini-4-neon", "gemini-3.8-flash"]);
  assert.equal(out.models.current, "gemini-4-neon");
  assert.deepEqual(out.models.currentModelOptions, [
    { id: "thought_level", name: "Thinking Level", category: "thought_level", values: ["low", "high"], currentValue: "high" },
  ]);
  assert.deepEqual(out.auth, { status: "ok", plan: "Google AI Pro" });
});

test("runDoctor deep stops the agent at once when the host aborts", async () => {
  const controller = new AbortController();
  let client;
  const started = Date.now();
  setTimeout(() => controller.abort(), 200);
  const out = await rawRunDoctor({
    readLatest: async () => null,
    deep: true, signal: controller.signal, handshakeTimeoutMs: 10000,
    spawnSpec: { command: process.execPath, args: ["--version"], options: { shell: false } },
    clientFactory: (opts) => (client = new AcpClient({
      ...opts,
      spawnSpec: { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/handshake-hang-stub.js", import.meta.url))], options: { shell: false } },
    })),
  });
  assert.ok(Date.now() - started < 3000, `doctor took ${Date.now() - started} ms after the abort`);
  assert.equal(out.session.ok, false);
  assert.match(out.session.error, /aborted/);
  assert.ok(!isChildAlive(client.child));
});

// The version probe ran without the signal: an abort during a hung --version waited out the probe's
// timeout and then started the deep handshake anyway.
test("runDoctor stops a hung version probe on abort and starts no handshake after it", async () => {
  const controller = new AbortController();
  let factoryCalls = 0;
  const started = Date.now();
  setTimeout(() => controller.abort(), 200);
  const out = await rawRunDoctor({
    readLatest: async () => null,
    deep: true, signal: controller.signal, versionTimeoutMs: 10000,
    spawnSpec: { command: fileURLToPath(new URL("./fixtures/version-hang-stub.js", import.meta.url)), args: [], options: { shell: false } },
    clientFactory: () => { factoryCalls++; throw new Error("no handshake expected"); },
  });
  assert.ok(Date.now() - started < 3000, `doctor took ${Date.now() - started} ms after the abort`);
  assert.equal(factoryCalls, 0, "no handshake may start after the abort");
  assert.match(out.session?.error ?? "", /aborted/);
});

// An abort that had already fired still spawned the probe, and the abort's result won the race
// with the spawn error: a missing launcher read as found.
test("an already-aborted doctor spawns no probe and does not report a missing launcher as found", async () => {
  const controller = new AbortController();
  controller.abort();
  const out = await rawRunDoctor({
    readLatest: async () => null,
    signal: controller.signal,
    spawnSpec: { command: join(tmpdir(), "no-such-dir-xyz", "agent-xyz"), args: [], options: { shell: false } },
  });
  assert.equal(out.agent.found, false);
  assert.match(out.agent.error ?? "", /aborted/);
});

test("runDoctor probes through cmd.exe with a launcher path and a prefix argument holding spaces", { skip: process.platform !== "win32" && "cmd.exe quoting" }, async () => {
  const argvPath = fileURLToPath(new URL("./fixtures/version-argv.mjs", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "doctor launcher "));
  try {
    const launcher = join(dir, "launch me.cmd");
    writeFileSync(launcher, `@echo off\r\n"${process.execPath}" "${argvPath}" %*\r\n`);
    const out = await rawRunDoctor({ readLatest: async () => null, spawnSpec: { command: launcher, args: ["two words", "acp"], options: { shell: true } } });
    assert.equal(out.agent.error, undefined);
    assert.equal(out.agent.version, '["two words","--version"]');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const VERSION_SAYS = fileURLToPath(new URL("./fixtures/version-says.mjs", import.meta.url));
const versionSpec = (version) => ({ command: process.execPath, args: [VERSION_SAYS, version, "acp"], options: { shell: false } });

/** A local release server answering `/manifests/linux_amd64.json` with `handler`, and 404 elsewhere; resolves to its manifests URL. */
async function releaseServer(t, handler) {
  const server = createServer((req, res) => {
    if (req.url === "/manifests/linux_amd64.json") return handler(req, res);
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}/manifests`;
}

function answer(status, body) {
  return (_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
  };
}

test("runDoctor names the newest agy release and warns only when it is newer than the installed one", async (t) => {
  const url = await releaseServer(t, answer(200, JSON.stringify({ version: "1.5.30", url: "https://example.invalid/cli.tar.gz" })));
  const readLatest = (opts) => readLatestAgyVersion({ ...opts, url, platform: "linux", arch: "x64" });

  const behind = await runDoctor({ spawnSpec: versionSpec("1.5.29"), readLatest });
  assert.equal(behind.agent.latestVersion, "1.5.30");
  assert.deepEqual(behind.warnings, ["agy 1.5.30 is available. Run `agy update`."]);
  for (const version of ["1.5.30", "1.6.0"]) {
    const out = await runDoctor({ spawnSpec: versionSpec(version), readLatest });
    assert.equal(out.agent.latestVersion, "1.5.30");
    assert.deepEqual(out.warnings, [], version);
  }
});

test("a release manifest that fails, stalls, names no version or has no build for the platform reads as unknown", async (t) => {
  const handlers = [
    answer(500, JSON.stringify({ version: "9.9.9" })),
    answer(200, "<html>"),
    answer(200, JSON.stringify({ version: "latest" })),
    // never answers
    () => {},
  ];
  for (const handler of handlers) {
    const url = await releaseServer(t, handler);
    assert.equal(await readLatestAgyVersion({ url, platform: "linux", arch: "x64", timeoutMs: 300 }), null);
  }
  const url = await releaseServer(t, answer(200, JSON.stringify({ version: "1.5.30" })));
  assert.equal(await readLatestAgyVersion({ url, platform: "aix", arch: "x64" }), null);
  assert.equal(await readLatestAgyVersion({ url, platform: "linux", arch: "ia32" }), null);

  const out = await runDoctor({ spawnSpec: versionSpec("1.5.29") });
  assert.equal("latestVersion" in out.agent, false);
  assert.deepEqual(out.warnings, []);
});

test("a host abort ends the release manifest read", async (t) => {
  const url = await releaseServer(t, () => {});
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const started = Date.now();
  assert.equal(await readLatestAgyVersion({ url, platform: "linux", arch: "x64", timeoutMs: 10_000, signal: controller.signal }), null);
  assert.ok(Date.now() - started < 3000, `read took ${Date.now() - started} ms after the abort`);
});
