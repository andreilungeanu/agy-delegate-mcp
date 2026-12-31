import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DEFAULT_MODEL } from "../src/model-options.js";

const FAKE_AGY = fileURLToPath(new URL("./fixtures/fake-acp.js", import.meta.url));
const DELEGATE = new URL("../src/delegate.js", import.meta.url).href;
const SETTINGS = new URL("../src/session-settings.js", import.meta.url).href;

/** One delegation on the fake agy's "known-old" session, in a server process of its own. */
async function serverProcess(home, args = {}) {
  const script = `
    const { runDelegate } = await import(${JSON.stringify(DELEGATE)});
    const out = await runDelegate({ spec: "x", workspace: process.cwd(), resumeSessionId: "known-old", ...JSON.parse(process.argv[1]) });
    console.log(JSON.stringify(out)); process.exit();`;
  const env = { ...process.env, HOME: home, USERPROFILE: home, ACP_AGENT_COMMAND: process.execPath, ACP_AGENT_ARGS: JSON.stringify(FAKE_AGY) };
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(args)], { env });
  return JSON.parse(stdout);
}

function tempHome(t) {
  const home = mkdtempSync(path.join(tmpdir(), "adm-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, records: path.join(home, ".agy-delegate-mcp", "sessions") };
}

test("a resume after a server restart keeps the session's model and effort", async (t) => {
  const { home } = tempHome(t);
  const first = await serverProcess(home, { model: "gemini-3.8-flash", effort: "low" });
  assert.equal(first.resumed, true);
  const second = await serverProcess(home);
  assert.equal(second.effectiveModel, "gemini-3.8-flash");
  assert.deepEqual(second.effectiveEffort, { thought_level: "low" });
  assert.equal(second.protocolWarnings, undefined);
});

test("a recorded model agy no longer offers gives way to the default, with a warning", async (t) => {
  const { home, records } = tempHome(t);
  mkdirSync(records, { recursive: true });
  writeFileSync(path.join(records, "known-old.json"), JSON.stringify({ model: "gemini-4-hydrogen", effort: "low" }));
  const out = await serverProcess(home);
  assert.equal(out.effectiveModel, DEFAULT_MODEL);
  assert.equal(out.protocolWarnings.length, 1);
  assert.match(out.protocolWarnings[0], /no longer offers gemini-4-hydrogen/);
});

test("an unreadable record counts as none, and one unused for 90 days is deleted", async (t) => {
  const { home, records } = tempHome(t);
  mkdirSync(records, { recursive: true });
  writeFileSync(path.join(records, "known-old.json"), "{");
  writeFileSync(path.join(records, "stale.json"), "{}");
  writeFileSync(path.join(records, "recent.json"), "{}");
  const old = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000);
  utimesSync(path.join(records, "stale.json"), old, old);
  const out = await serverProcess(home);
  assert.match(out.protocolWarnings.join(), /no record of the model/);
  assert.equal(existsSync(path.join(records, "stale.json")), false);
  assert.deepEqual(readdirSync(records).sort(), ["known-old.json", "recent.json"]);
});

test("a record past 90 days is not used, though nothing has deleted it yet", async (t) => {
  const { home, records } = tempHome(t);
  mkdirSync(records, { recursive: true });
  const file = path.join(records, "known-old.json");
  writeFileSync(file, JSON.stringify({ model: "gemini-3.8-flash" }));
  const old = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000);
  utimesSync(file, old, old);
  const out = await serverProcess(home);
  assert.equal(out.effectiveModel, DEFAULT_MODEL);
  assert.match(out.protocolWarnings.join(), /no record of the model/);
});

test("a recorded effort the model no longer offers is dropped, with a warning", async (t) => {
  const { home, records } = tempHome(t);
  mkdirSync(records, { recursive: true });
  writeFileSync(path.join(records, "known-old.json"), JSON.stringify({ model: "gemini-3.8-flash", effort: "xhigh" }));
  const out = await serverProcess(home);
  assert.equal(out.effectiveModel, "gemini-3.8-flash");
  assert.equal(out.protocolWarnings.length, 1);
  assert.match(out.protocolWarnings[0], /gemini-3\.8-flash no longer offers xhigh/);
});

/** Runs `body` in a process whose home is `home`, with the settings module in scope. */
async function settingsProcess(home, body) {
  const script = `import fs from "node:fs"; const { recallSettings, recordSettings } = await import(${JSON.stringify(SETTINGS)}); ${body}`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { env: { ...process.env, HOME: home, USERPROFILE: home } });
  return JSON.parse(stdout);
}

test("a record that could not be written still outranks the older one on disk", async (t) => {
  const { home, records } = tempHome(t);
  // A directory in the file's place takes no write; the older record goes back before the read.
  const out = await settingsProcess(home, `
    const file = ${JSON.stringify(path.join(records, "s1.json"))};
    fs.mkdirSync(file, { recursive: true }); fs.writeFileSync(file + "/x", "");
    await recordSettings("s1", { model: "new" });
    fs.rmSync(file, { recursive: true }); fs.writeFileSync(file, JSON.stringify({ model: "old" }));
    console.log(JSON.stringify(await recallSettings("s1")));`);
  assert.equal(out.model, "new");
  assert.deepEqual(readdirSync(records), ["s1.json"], "a failed write leaves no draft behind");
});

test("a reader never sees a half-written record while another server rewrites it", async (t) => {
  const { home } = tempHome(t);
  await settingsProcess(home, 'await recordSettings("s1", { model: "m" }); console.log(1);');
  const writer = settingsProcess(home, 'for (let i = 0; i < 1500; i++) await recordSettings("s1", { model: "m", effort: "x".repeat(i % 50) }); console.log(1);');
  const missed = await settingsProcess(home, 'let missed = 0; for (let i = 0; i < 3000; i++) if ((await recallSettings("s1"))?.model !== "m") missed++; console.log(missed);');
  await writer;
  assert.equal(missed, 0);
});

test("a home that cannot be written leaves the delegation standing", async (t) => {
  const { home } = tempHome(t);
  writeFileSync(path.join(home, ".agy-delegate-mcp"), "");
  const out = await serverProcess(home, { model: "gemini-4-neon" });
  assert.equal(out.resumed, true);
});
