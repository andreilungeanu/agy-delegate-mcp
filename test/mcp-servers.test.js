import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { AcpClient } from "../src/acp-client.js";
import { runDelegate } from "./fixtures/delegate-helpers.js";
import { mkdtemp } from "./fixtures/temp-dir.mjs";

// The stand-in writes its log under the home folder, where the plugin reads it.
const home = await mkdtemp(join(tmpdir(), "agy-mcp-"));
process.env.HOME = home;
process.env.USERPROFILE = home;

const stub = fileURLToPath(new URL("./fixtures/slow-mcp-stub.js", import.meta.url));
async function delegate(state, readyMs, opts = {}, maxReplies = Infinity) {
  const progress = [];
  const startedAt = Date.now();
  const out = await runDelegate({
    spec: "Hi.", workspace: process.cwd(), onProgress: (message) => progress.push(message),
    clientFactory: (o) => new AcpClient({ ...o, spawnSpec: { command: process.execPath, args: [stub, state, String(readyMs), String(maxReplies)], options: { shell: false } } }),
    ...opts,
  });
  return { ...out, progress, ms: Date.now() - startedAt };
}

test("the prompt waits for an MCP server that is still starting", async () => {
  const out = await delegate("PENDING", 1500);
  assert.equal(out.result, "MCP_SERVER_STATUS_READY");
  assert.ok(out.progress.includes("waiting for MCP servers: zoo"), out.progress.join("\n"));
  assert.equal(out.protocolWarnings, undefined);
});

test("an MCP server still starting when the wait ends is named in a warning", async () => {
  const warning = ["MCP servers still starting when last checked, so agy may have run without their tools: zoo"];
  // One that answers every check, and one that stops after the first.
  for (const maxReplies of [Infinity, 1]) {
    const out = await delegate("PENDING", 60000, { mcpWaitMs: 600 }, maxReplies);
    assert.equal(out.result, "MCP_SERVER_STATUS_PENDING");
    assert.deepEqual(out.protocolWarnings, warning);
  }
});

test("the prompt does not wait for an MCP server that failed", async () => {
  const out = await delegate("ERROR", 60000);
  assert.equal(out.result, "MCP_SERVER_STATUS_ERROR");
  assert.ok(out.ms < 8000, `${out.ms} ms`);
  assert.equal(out.protocolWarnings, undefined);
});
