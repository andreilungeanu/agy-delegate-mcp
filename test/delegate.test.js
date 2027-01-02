import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import path from "node:path";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { AcpClient, stampSettlement } from "../src/acp-client.js";
import { isChildAlive } from "../src/proc.js";
import { makeTurnState } from "../src/turn-state.js";
import {
  strictOutput, runDelegate, stubClient, thinkingFactory, fakeFactory, tappedFactory, startupRaceFactory,
  rpcError, replayFactory, msgChunk, toolCall, toolUpdate, replayResult, runCommand, promptTextFactory,
  modelOptionsFactory, startDaemon, steeredStub,
} from "./fixtures/delegate-helpers.js";

const require = createRequire(import.meta.url);

// A real spawn, not a stub emit: the crash this covers depends on where the frame is handled.
// A stub calling client.emit() from inside prompt() has its throw caught by the prompt promise
// and only fails that delegation. Off the wire the same throw runs in the stdout handler,
// where nothing is awaiting it — an uncaught exception that takes the MCP server down.
function malformedContentFactory() {
  return new AcpClient({
    spawnSpec: {
      command: process.execPath,
      args: [fileURLToPath(new URL("./fixtures/malformed-content-acp.js", import.meta.url))],
      options: { shell: false },
    },
  });
}

for (const scenario of ["non-object", "blocks"]) {
  test(`malformed ACP ${scenario} cannot terminate the bridge process`, () => {
    const runner = fileURLToPath(new URL("./fixtures/malformed-frame-runner.js", import.meta.url));
    const child = spawnSync(process.execPath, [runner, scenario], { encoding: "utf8", timeout: 10000 });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    const out = strictOutput.parse(JSON.parse(child.stdout));
    assert.equal(out.result, "done");
    if (scenario === "blocks") {
      assert.deepEqual(out.filesReportedByEditTools, ["valid.txt"]);
      assert.equal(out.protocolWarnings.length, 1, "malformed blocks share one diagnostic");
      assert.match(out.protocolWarnings[0], /tool content.*dropped/);
    }
  });
}

// hardCapMs keeps the failure fast. Without the guard this test does not fail, it hangs: the
// throw escapes the stdout handler, so the end_turn reply on the next line is never read and
// the turn runs to the cap — an hour on the default.
test("a tool_call_update whose content is an object is ignored, not fatal", async () => {
  const out = await runDelegate({ workspace: process.cwd(),
    spec: "task",
    clientFactory: malformedContentFactory,
    hardCapMs: 8000,
  });
  assert.equal(out.result, "done");
  // The frame named a path, but it arrived in a shape ACP does not define. Nothing is reported
  // rather than reaching into it, and the turn still completes.
  assert.equal(out.filesReportedByEditTools, undefined);
});

test("runDelegate returns assembled result for a fresh session", async () => {
  const out = await runDelegate({ spec: "do the thing", mode: "agent", workspace: process.cwd(), clientFactory: fakeFactory });
  assert.equal(out.stopReason, undefined);
  assert.equal(out.sessionId, "sess-1");
  assert.equal(out.result, "done");
  assert.equal(out.resultSource, undefined);
  assert.equal(out.resumed, undefined);
  assert.equal(out.plan, undefined);
  assert.deepEqual(out.filesReportedByEditTools, ["hello.txt"]);
});

test("an error agy answers with names the request and its JSON-RPC code", async () => {
  await assert.rejects(
    runDelegate({ spec: "do the thing", workspace: process.cwd(), clientFactory: () => startupRaceFactory([], "1|database is locked") }),
    (err) => {
      assert.equal(err.reason, "agent-error");
      assert.match(err.message, /^database is locked \(session\/new JSON-RPC -32603\)/);
      return true;
    },
  );
});

// A cancel with no call in flight for it to reject: the wire's own refusal is all that keeps the
// task prompt off it.
test("a cancel landing after setup's last reply sends no task prompt", async () => {
  const sent = [];
  let sessionId;
  let promptSent = false;
  const out = await runDelegate({
    spec: "do the thing", workspace: process.cwd(),
    onSessionReady: (id) => { sessionId = id; },
    onPromptSent: () => { promptSent = true; },
    clientFactory: () => {
      const client = tappedFactory((method, _params, send) => { sent.push(method); return send(); });
      const setMode = client.setMode.bind(client);
      client.setMode = async (...args) => {
        const res = await setMode(...args);
        client.cancel(sessionId);
        return res;
      };
      return client;
    },
  });
  assert.ok(sent.includes("session/set_mode"), sent.join());
  assert.ok(!sent.includes("session/prompt"), "the task prompt went out after the cancel");
  assert.equal(promptSent, false);
  assert.equal(out.stopReason, "cancelled");
  assert.equal(out.result, "");
  assert.equal(out.resultSource, "none");
});

test("a resume cancelled before its prompt says whether the resume took", async () => {
  const cancelled = (resumeSessionId, listed) => runDelegate({
    spec: "go on", resumeSessionId, workspace: process.cwd(),
    onSessionReady: (id, client) => { client.emit("cancelled-in-setup"); },
    clientFactory: () => Object.assign(stubClient("sess-new"), listed ? {} : { resumeSession: async () => { throw rpcError(-32603, "no such session"); } }),
  });
  assert.deepEqual(await cancelled("sess-old", true), { result: "", sessionId: "sess-old", resultSource: "none", stopReason: "cancelled", resumed: true });
  const fresh = await cancelled("gone", false);
  assert.equal(fresh.resumed, undefined);
  assert.deepEqual(fresh.protocolWarnings, ["resuming gone failed, started a fresh session: agy has no session gone"]);
});

// The held read stands in for a slow disk, with no request in flight on the wire.
test("a cancel while an attachment is read decides the delegation at once", async () => {
  const fsp = require("node:fs/promises");
  const readFile = fsp.readFile;
  let reading;
  const held = new Promise((resolve) => { reading = resolve; });
  let release;
  let released;
  fsp.readFile = (...args) => { reading(); return new Promise((r) => { release = () => { released = readFile(...args); r(released); }; }); };
  syncBuiltinESMExports();
  const dir = mkdtempSync(path.join(tmpdir(), "agy-held-read-"));
  writeFileSync(path.join(dir, "shot.png"), Buffer.alloc(16));
  let client;
  let sessionId;
  try {
    const run = runDelegate({
      spec: "do the thing", workspace: dir, contextFiles: ["shot.png"],
      onSessionReady: (id) => { sessionId = id; },
      clientFactory: () => (client = fakeFactory()),
    });
    await held;
    client.cancel(sessionId);
    const out = await Promise.race([run, new Promise((r) => setTimeout(() => r("still reading"), 3000))]);
    assert.notEqual(out, "still reading", "the delegation waited for the attachment read after the cancel");
    assert.equal(out.stopReason, "cancelled");
    assert.equal(out.result, "");
  } finally {
    fsp.readFile = readFile;
    syncBuiltinESMExports();
    release?.();
    // Windows does not delete a file the released read still holds open.
    await released?.catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a cancel before the first setup call keeps every setup call off the wire", async () => {
  const sent = [];
  // Neither is agy's default, so each would take a set_config_option.
  const out = await runDelegate({
    spec: "do the thing", workspace: process.cwd(), model: "gemini-3.8-flash", effort: "low",
    onSessionReady: (id, client) => { client.cancel(id); },
    clientFactory: () => tappedFactory((method, _params, send) => { sent.push(method); return send(); }),
  });
  assert.equal(out.stopReason, "cancelled");
  assert.deepEqual(sent.filter((m) => /^session\/(set_config_option|set_mode|prompt)$/.test(m)), []);
});

// The handshake timeout ends the delegation while initialize is on the wire, and its reply reaches
// setup only after that. Setup went on from it: it asked agy for a session that nothing would close
// and announced it after the call had failed.
test("a handshake reply that lands after the delegation failed opens no session", async () => {
  const sent = [];
  const ready = [];
  let failed;
  const done = new Promise((r) => { failed = r; });
  await assert.rejects(
    runDelegate({
      spec: "do the thing", workspace: process.cwd(), handshakeMs: 100,
      onSessionReady: (id) => { ready.push(id); },
      clientFactory: () => tappedFactory((method, _params, send) => {
        sent.push(method);
        const reply = send();
        return method === "initialize" ? reply.then(async (r) => { await done; return r; }) : reply;
      }),
    }),
    (err) => err.reason === "handshake-timeout",
  );
  failed();
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(sent, ["initialize"]);
  assert.deepEqual(ready, []);
});

// Returned while agy was still closing, a delegation left a process holding the workspace as its
// cwd: deleting the workspace right after failed with EBUSY on Windows (the live e2e suite).
test("a finished delegation returns only after the agent has closed its session and exited by itself", async () => {
  let client;
  const out = await runDelegate({
    spec: "do the thing", workspace: process.cwd(),
    clientFactory: () => (client = fakeFactory()),
  });
  assert.equal(out.result, "done");
  assert.ok(!isChildAlive(client.child), "the agent must be gone when the result arrives");
  assert.deepEqual({ code: client.child.exitCode, signal: client.child.signalCode }, { code: 0, signal: null },
    "the agent must exit on its own, not be killed");
});

test("a stalled delegation kills the agent without waiting out a grace", async () => {
  let client;
  const started = Date.now();
  await assert.rejects(
    runDelegate({
      spec: "task", workspace: process.cwd(), handshakeMs: 300,
      clientFactory: () => (client = new AcpClient({
        spawnSpec: { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/handshake-hang-stub.js", import.meta.url))], options: { shell: false } },
      })),
    }),
    (err) => err.reason === "handshake-timeout",
  );
  assert.ok(!isChildAlive(client.child), "the agent must be gone when the failure arrives");
  assert.ok(Date.now() - started < 1800, `the failure took ${Date.now() - started} ms`);
});

test("runDelegate leaves an existing reason alone and tags nothing without an rpc code", async () => {
  const factory = () => {
    const client = stubClient();
    client.start = async () => { throw new Error("spawn failed"); };
    return client;
  };
  await assert.rejects(
    runDelegate({ spec: "task", workspace: process.cwd(), clientFactory: factory }),
    (err) => {
      assert.equal(err.reason, undefined);
      return true;
    }
  );
  await assert.rejects(
    runDelegate({
      spec: "task", model: "no-such-model", workspace: process.cwd(),
      clientFactory: modelOptionsFactory(["gemini-4-neon"]),
    }),
    (err) => {
      assert.equal(err.reason, "unknown-model");
      return true;
    }
  );
});

test("runDelegate surfaces the agent-assigned title as progress, not in the result", async () => {
  const progress = [];
  const factory = () => {
    const client = stubClient("sess-titled");
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "session_info_update", title: "File Creator" } });
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } });
      return { stopReason: "end_turn" };
    };
    return client;
  };
  const out = await runDelegate({ spec: "task", workspace: process.cwd(), clientFactory: factory, onProgress: (m) => progress.push(m) });
  // The title is a live label (and timeout forensics); in the result it arrives too late to
  // help and has been measured contradicting the answer.
  assert.equal(out.sessionTitle, undefined);
  assert.ok(progress.includes("turn titled: File Creator"), `expected title progress line, got ${JSON.stringify(progress)}`);
  assert.equal(out.result, "done");
});

test("runDelegate calls onProgress on agent message chunks and tool-call updates", async () => {
  const progress = [];
  const out = await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: fakeFactory,
    onProgress: (msg) => progress.push(msg),
  });
  assert.equal(out.result, "done");
  assert.ok(progress.some((m) => m.includes("done")), "expected message-chunk progress");
  assert.ok(progress.some((m) => m.includes("editing hello.txt")), "expected tool-call progress");
});

const thoughtChunk = (text) => ({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });

async function collectProgress(updates, opts = {}) {
  const progress = [];
  await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: replayFactory(updates),
    onProgress: (m) => progress.push(m),
    ...opts,
  });
  return progress;
}

test("runDelegate joins streamed fragments into complete-sentence progress", async () => {
  const progress = await collectProgress([
    thoughtChunk("checking the call si"),
    thoughtChunk("tes in src/api. Then the tests"),
    msgChunk("Convert"),
    msgChunk("ing getUser to asy"),
    msgChunk("nc now. Updating expo"),
    msgChunk("rts next"),
  ]);
  assert.ok(progress.includes("thinking: checking the call sites in src/api."), "thought fragments joined at sentence boundary");
  assert.ok(progress.includes("agy: Converting getUser to async now."), "message fragments joined at sentence boundary");
  assert.ok(progress.includes("agy: Updating exports next"), "trailing buffer flushed at end of turn");
  assert.ok(!progress.some((m) => m.includes("asy") && !m.includes("async")), "no mid-word fragments emitted");
});

test("runDelegate splits thought summaries that arrive with no separator", async () => {
  const progress = await collectProgress([
    thoughtChunk("This mismatch prevents the utility from receiving its expected input."),
    thoughtChunk("A concrete bug was identified in write-settings-conf."),
    thoughtChunk("The script only reads from standard input."),
  ]);
  assert.ok(progress.includes("thinking: This mismatch prevents the utility from receiving its expected input."), "first summary emits as its own line");
  assert.ok(!progress.some((m) => m.includes("input.A")), "no jammed sentence boundaries");
});

test("runDelegate throttles progress: newest sentence wins, middle ones drop", async () => {
  const progress = await collectProgress(
    [msgChunk("First point. Second point. Third point. ")],
    { progressThrottleMs: 60000 },
  );
  assert.ok(progress.includes("agy: First point."), "first sentence emits immediately");
  assert.ok(!progress.includes("agy: Second point."), "throttled middle sentence is dropped");
  assert.ok(progress.includes("agy: Third point."), "latest pending sentence flushes at end of turn");
});

test("runDelegate skips markdown structure in progress (tables, headings, fences, bullets)", async () => {
  const progress = await collectProgress([
    msgChunk("| Privileged ops | 23 bash sbin scripts |\n"),
    msgChunk("## Assessment\n"),
    msgChunk("```\ncode line\n```\n"),
    msgChunk("- bullet item\n"),
    msgChunk("The build script downloads binaries without checksums.\n"),
  ]);
  assert.ok(!progress.some((m) => m.includes("Privileged ops")), "table rows are not progress");
  assert.ok(!progress.some((m) => m.includes("Assessment")), "headings are not progress");
  assert.ok(!progress.some((m) => m.includes("bullet item")), "bullets are not progress");
  assert.ok(progress.includes("agy: The build script downloads binaries without checksums."), "prose still flows through");
});

test("runDelegate includes the tool location in running: progress when present", async () => {
  const progress = await collectProgress([
    { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read File", kind: "read", status: "pending", locations: [{ path: "src/api/user.js" }] },
    { sessionUpdate: "tool_call", toolCallId: "t2", title: "grep", kind: "search", status: "pending", rawInput: {} },
  ]);
  assert.ok(progress.includes("running: Read File — src/api/user.js"), "location path shown");
  assert.ok(progress.includes("running: grep"), "bare label when the agent sends no location");
});

// agy 1.5.14's edit_file tool_call, as a live stdio run reported it: the title names the file with
// forward slashes, the location with backslashes. The path is shown once.
test("a title that already names the location is not followed by it again", async () => {
  const progress = await collectProgress([
    { sessionUpdate: "tool_call", toolCallId: "t1", name: "edit_file", title: "File C:/ws/notes.txt", kind: "edit", status: "in_progress",
      locations: [{ path: "C:\\ws\\notes.txt" }] },
  ]);
  assert.ok(progress.includes("running: File C:/ws/notes.txt"), JSON.stringify(progress));
});

test("a multi-line tool title is reported as one line", async () => {
  // A terminal tool's title is the command the agent sent, and it sends a multi-line script
  // verbatim. Both readers of this take one line: the progress notification, and the "last tool
  // call" line a stall error carries.
  const title = ["npm run build", "  --workspace=api", "", "  --silent"].join("\n");
  const progress = await collectProgress([
    { sessionUpdate: "tool_call", toolCallId: "t1", title, kind: "execute", status: "pending" },
  ]);
  const line = progress.find((m) => m.startsWith("running: "));
  assert.ok(line, "the tool call must be reported");
  assert.ok(!/[\r\n]/.test(line), `the reported command must be one line, got ${JSON.stringify(line)}`);
  assert.equal(line, "running: npm run build --workspace=api --silent");
});

test("runDelegate survives a throwing onProgress callback", async () => {
  const out = await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: fakeFactory,
    onProgress: () => { throw new Error("progress boom"); },
  });
  assert.equal(out.result, "done");
});

test("runDelegate rejects a workspace that does not exist", async () => {
  const track = {};
  await assert.rejects(
    runDelegate({
      spec: "do it",
      mode: "agent",
      workspace: path.join(process.cwd(), "no_such_dir_12345"),
      clientFactory: promptTextFactory(track),
    }),
    (err) => err.reason === "invalid-workspace" && /does not exist/.test(err.message),
  );
  assert.equal(track.promptText, undefined, "rejected before the agent was spawned");
});

test("runDelegate rejects a workspace that is a file", async () => {
  await assert.rejects(
    runDelegate({
      spec: "do it",
      mode: "agent",
      workspace: fileURLToPath(import.meta.url),
      clientFactory: promptTextFactory({}),
    }),
    (err) => err.reason === "invalid-workspace" && /is not a directory/.test(err.message),
  );
});

test("runDelegate rejects a blank spec before spending a session", async () => {
  const track = {};
  await assert.rejects(
    runDelegate({
      spec: "   \n\t ",
      mode: "agent",
      workspace: process.cwd(),
      clientFactory: promptTextFactory(track),
    }),
    (err) => err.reason === "invalid-spec" && /empty/.test(err.message),
  );
  assert.equal(track.promptText, undefined, "rejected before the agent was spawned");
});

test("runDelegate sends a brief that names a path as written", async () => {
  const track = {};
  await runDelegate({
    spec: "fix the bug in missing/brief.md",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: promptTextFactory(track),
  });
  assert.equal(track.promptText, "fix the bug in missing/brief.md");
});

test("runDelegate sends a spec literally even when a file of that name exists", async () => {
  const inlineSpec = "brief.md";
  const specPath = path.join(process.cwd(), inlineSpec);
  writeFileSync(specPath, "file contents must not be used\n");
  const track = {};
  try {
    await runDelegate({
      spec: inlineSpec,
      mode: "agent",
      workspace: process.cwd(),
      clientFactory: promptTextFactory(track),
    });
    assert.equal(track.promptText, inlineSpec);
  } finally {
    try { unlinkSync(specPath); } catch {}
  }
});

function exitDuringPromptFactory() {
  return () => {
    const client = fakeFactory();
    client.prompt = () => new Promise(() => {
      client.emit("exit", { code: 1, signal: null, stderr: "boom-trace" });
    });
    return client;
  };
}

test("runDelegate rejects promptly when agent exits during prompt", async () => {
  const start = Date.now();
  await assert.rejects(
    () => runDelegate({
      spec: "do the thing",
      mode: "agent",
      workspace: process.cwd(),
      clientFactory: exitDuringPromptFactory(),
    }),
    (err) => {
      assert.equal(err.reason, "agent-exit");
      assert.match(err.message, /agent exited \(code=1\)/);
      assert.match(err.message, /boom-trace/);
      return true;
    }
  );
  assert.ok(Date.now() - start < 2000, "expected fail-fast rejection, not full timeout");
});

function failingPromptFactory() {
  return () => {
    const client = fakeFactory();
    client.prompt = async () => { throw new Error("prompt failed"); };
    return client;
  };
}

test("runDelegate leaves the ACP transcript out of the error by default", async () => {
  delete process.env.AGY_DELEGATE_TRANSCRIPT;
  await assert.rejects(
    () => runDelegate({
      spec: "do the thing",
      mode: "agent",
      workspace: process.cwd(),
      clientFactory: failingPromptFactory(),
    }),
    (err) => {
      assert.match(err.message, /prompt failed/);
      assert.doesNotMatch(err.message, /recent ACP transcript/);
      return true;
    }
  );
});

test("runDelegate appends the transcript when AGY_DELEGATE_TRANSCRIPT is set", async () => {
  process.env.AGY_DELEGATE_TRANSCRIPT = "12";
  try {
    await assert.rejects(
      () => runDelegate({
        spec: "do the thing",
        mode: "agent",
        workspace: process.cwd(),
        clientFactory: failingPromptFactory(),
      }),
      (err) => {
        assert.match(err.message, /prompt failed/);
        assert.match(err.message, /--- recent ACP transcript \(last 12 frames\) ---/);
        assert.match(err.message, / out /);
        assert.match(err.message, / in /);
        return true;
      }
    );
  } finally {
    delete process.env.AGY_DELEGATE_TRANSCRIPT;
  }
});

// The same variable is read twice — recording in jsonrpc.js, attachment here. A non-numeric
// value must read as on at the default depth in both places, not on in one and off in the other.
test("runDelegate appends the transcript when AGY_DELEGATE_TRANSCRIPT is a non-numeric string", async () => {
  process.env.AGY_DELEGATE_TRANSCRIPT = "true";
  try {
    await assert.rejects(
      () => runDelegate({
        spec: "do the thing",
        mode: "agent",
        workspace: process.cwd(),
        clientFactory: failingPromptFactory(),
      }),
      (err) => {
        assert.match(err.message, /--- recent ACP transcript \(last 50 frames\) ---/);
        return true;
      }
    );
  } finally {
    delete process.env.AGY_DELEGATE_TRANSCRIPT;
  }
});

test("runDelegate rejects immediately when signal is already aborted", async () => {
  const ac = new AbortController();
  ac.abort();
  let factoryCalls = 0;
  await assert.rejects(
    () => runDelegate({
      spec: "task",
      mode: "agent",
      workspace: process.cwd(),
      signal: ac.signal,
      clientFactory: () => { factoryCalls++; return new EventEmitter(); },
    }),
    (err) => {
      assert.equal(err.reason, "aborted");
      return true;
    }
  );
  assert.equal(factoryCalls, 0);
});

function hangingFactory({ emit, title, resumeFails, onHang } = {}) {
  return () => {
    const client = stubClient("sess-forensics");
    client.resumeSession = async () => {
      if (resumeFails) throw rpcError(-32603, "Failed to read session stale-id; retry, or load it with session/load");
    };
    client.cancel = async () => {};
    client.prompt = () => {
      if (title) client.emit("update", { update: { sessionUpdate: "session_info_update", title } });
      emit?.(client);
      onHang?.();
      return new Promise(() => {});
    };
    return client;
  };
}

// The hard cap on a mocked clock, reached as the agent hangs: a real 300 ms one can run out while a slow
// disk is still writing the session record.
const HANG_CAP_MS = 300;
function capAtHang(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return () => t.mock.timers.tick(HANG_CAP_MS);
}

test("timeout error names the turn and a resume that had already failed", async (t) => {
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      resumeSessionId: "stale-id",
      workspace: process.cwd(),
      clientFactory: hangingFactory({ title: "Auth Refactor", resumeFails: true, onHang: capAtHang(t) }),
      handshakeMs: 10000,
      hardCapMs: HANG_CAP_MS,
      heartbeatMs: 0,
    }),
    (err) => {
      assert.match(err.message, /titled this turn "Auth Refactor"/);
      assert.match(err.message, /resuming stale-id had already failed \(agy has no session stale-id\)/);
      assert.match(err.message, /none of that earlier work was in context/);
      assert.match(err.message, /Resume with resumeSessionId sess-forensics/);
      return true;
    }
  );
});

test("timeout error stays quiet about resume and title when neither applies", async (t) => {
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: hangingFactory({ onHang: capAtHang(t) }),
      handshakeMs: 10000,
      hardCapMs: HANG_CAP_MS,
      heartbeatMs: 0,
    }),
    (err) => {
      assert.doesNotMatch(err.message, /titled this turn/);
      assert.doesNotMatch(err.message, /had already failed/);
      return true;
    }
  );
});

test("an aborted error names its resume id without the stall forensics", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 150);
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: hangingFactory({ title: "Auth Refactor" }),
      handshakeMs: 10000,
      hardCapMs: 10000,
      heartbeatMs: 0,
      signal: controller.signal,
    }),
    (err) => {
      assert.equal(err.reason, "aborted");
      assert.equal(err.message, "delegation aborted by MCP host. Resume with resumeSessionId sess-forensics.");
      return true;
    }
  );
});

test("a hard cap that is not positive, or is longer than a timer holds, does not fire at once", async () => {
  // Number("") is 0, so a blank env var would arm a zero-length deadline that fails every call.
  const prev = process.env.AGY_DELEGATE_HARD_CAP_MS;
  const clientFactory = () => {
    const client = thinkingFactory()();
    const { prompt } = client;
    client.prompt = async () => { await new Promise((resolve) => setTimeout(resolve, 50)); return prompt(); };
    return client;
  };
  try {
    for (const value of ["0", "3000000000"]) {
      process.env.AGY_DELEGATE_HARD_CAP_MS = value;
      const out = await runDelegate({ workspace: process.cwd(), spec: "hi", clientFactory, heartbeatMs: 0 });
      assert.equal(out.result, "done", value);
    }
  } finally {
    if (prev === undefined) delete process.env.AGY_DELEGATE_HARD_CAP_MS;
    else process.env.AGY_DELEGATE_HARD_CAP_MS = prev;
  }
});

test("frames arriving after the prompt settles do not mutate the finished turn", async () => {
  // The result is assembled across awaits, so a late diff can land in the middle of it.
  let emitLate;
  const clientFactory = () => {
    const client = stubClient("sess-late");
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "answer" } } });
      emitLate = () => client.emit("update", {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "late",
          status: "completed",
          content: [{ type: "diff", path: "ghost.js" }],
        },
      });
      return { stopReason: "end_turn" };
    };
    return client;
  };
  const out = await runDelegate({
    spec: "task",
    workspace: process.cwd(),
    clientFactory,
    heartbeatMs: 0,
    onProgress: () => emitLate?.(),
  });
  assert.equal(out.result, "answer");
  assert.equal(out.filesReportedByEditTools, undefined, "a frame after the turn belongs to no turn");
});

test("a delegation without a workspace is refused before anything is spawned", async () => {
  let spawned = false;
  const clientFactory = () => { spawned = true; return {}; };
  for (const workspace of [undefined, "", "   "]) {
    await assert.rejects(
      () => runDelegate({ spec: "task", workspace, clientFactory }),
      (err) => err.reason === "invalid-workspace" && /workspace is required/.test(err.message)
    );
  }
  assert.equal(spawned, false, "the workspace check must run before the agent is spawned");
});

test("onPromptSent fires once with the session id, after the session opens and before the turn ends", async () => {
  const events = [];
  await runDelegate({
    spec: "do the thing",
    workspace: process.cwd(),
    clientFactory: fakeFactory,
    onSessionReady: (id) => events.push(`session ${id}`),
    onPromptSent: (id) => events.push(`prompt ${id}`),
    onTurnEnd: () => events.push("turn end"),
  });
  events.push("settled");
  assert.deepEqual(events, ["session sess-1", "prompt sess-1", "turn end", "settled"]);
});

test("onPromptSent carries why a resumed id ran as a fresh session, and nothing for one that did not", async () => {
  const notes = [];
  const run = (resumeSessionId) => runDelegate({
    spec: "do the thing", workspace: process.cwd(), resumeSessionId, clientFactory: fakeFactory,
    onPromptSent: (_id, note) => notes.push(note),
  });
  await run("never-seen");
  await run(undefined);
  assert.match(notes[0], /^resuming never-seen had already failed \(.+\), so this ran as a fresh session and none of that earlier work was in context\.$/);
  assert.equal(notes[1], undefined);
});

test("a stop that could not confirm the agent exited is a protocol warning on the result", async () => {
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: () => { const client = stubClient("sess-x"); client.stop = async () => false; return client; },
  });
  assert.ok(out.protocolWarnings.some((w) => /could not confirm that agy and its processes exited/.test(w)), String(out.protocolWarnings));
});

test("onPromptSent does not fire for a delegation whose model is rejected", async () => {
  let sent = 0;
  await assert.rejects(runDelegate({
    spec: "task", model: "gemini-4-neon-high", workspace: process.cwd(),
    clientFactory: modelOptionsFactory(undefined, { calls: [] }),
    onPromptSent: () => { sent++; },
  }), (err) => err.reason === "unknown-model");
  assert.equal(sent, 0);
});

test("an unknown mode is refused before anything is spawned", async () => {
  let made = 0;
  await assert.rejects(
    runDelegate({ spec: "task", mode: "review", workspace: process.cwd(), clientFactory: () => { made++; return stubClient(); } }),
    (err) => { assert.equal(err.reason, "invalid-mode"); return true; }
  );
  assert.equal(made, 0);
});

// Anything the session sends while it opens belongs to an earlier turn or to setup. Only frames
// inside the prompt feed the result and the reported files.
test("frames sent while the session opens stay out of the result and reported files", async () => {
  const client = stubClient("known");
  client.resumeSession = async () => {
    client.emit("update", { update: { sessionUpdate: "user_message_chunk", content: { text: "earlier request" } } });
    client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "old", title: "Edit", kind: "edit", status: "completed",
      content: [{ type: "diff", path: "from-a-previous-turn.txt" }] } });
    client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "stale result text" } } });
    return {};
  };
  client.prompt = async () => {
    client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "fresh answer" } } });
    return { stopReason: "end_turn" };
  };
  const out = await runDelegate({ spec: "task", resumeSessionId: "known", workspace: process.cwd(), clientFactory: () => client });
  assert.equal(out.result, "fresh answer");
  assert.equal(out.filesReportedByEditTools, undefined);
});

test("runDelegate starts the agent in the workspace, not the server's directory", async (t) => {
  const seen = [];
  const workspace = mkdtempSync(path.join(tmpdir(), "delegate-cwd-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  await runDelegate({
    spec: "do the thing", mode: "agent", workspace,
    clientFactory: (opts) => { seen.push(opts); return replayFactory([msgChunk("ok")])(); },
  });
  assert.equal(seen[0]?.cwd, workspace);
});

test("the heartbeat names the newest tool call still running, and none once all have ended", async () => {
  const doing = async (updates) => {
    let noteBeat;
    const beat = new Promise((resolve) => { noteBeat = resolve; });
    await runDelegate({
      spec: "do the thing", workspace: process.cwd(), heartbeatMs: 20,
      onProgress: (m) => { if (m.startsWith("still working")) noteBeat(m); },
      clientFactory: () => {
        const client = stubClient();
        client.prompt = async () => {
          for (const update of updates) client.emit("update", { update });
          await beat;
          return { stopReason: "end_turn" };
        };
        return client;
      },
    });
    return /running: (.*)/.exec(await beat)?.[1];
  };
  const oneLeft = [runCommand("t1", "npm test"), runCommand("t2", "npm run lint"), toolUpdate("t2", "completed")];
  assert.equal(await doing(oneLeft), "npm test");
  assert.equal(await doing([...oneLeft, toolUpdate("t1", "completed")]), undefined);
});

// A signed-out agy answers session/new with ACP's auth error, captured live on a fresh WSL install:
// {"code":-32000,"message":"Authentication required"}. It read as a generic agent-error with no
// way forward.
test("a signed-out agy fails as not-signed-in with the sign-in step", async () => {
  await assert.rejects(
    () => runDelegate({
      spec: "say hi", mode: "agent", workspace: process.cwd(),
      clientFactory: () => {
        const client = stubClient();
        client.newSession = async () => {
          throw Object.assign(new Error("Authentication required"), { code: -32000 });
        };
        return client;
      },
    }),
    (err) => {
      assert.equal(err.reason, "not-signed-in");
      assert.match(err.message, /Authentication required/);
      assert.match(err.message, /run agy once in a terminal and sign in/);
      return true;
    },
  );
});

// The continuation agy runs by itself once a backgrounded command finishes, as measured live
// (agy 1.5.14, probe A): end_turn with the run_command unfinished, then tool_call_update completed,
// the closing message and a usage_update — all after the prompt has already returned.
const LAUNCHED = "The command has been launched and is running. I am waiting for it to finish.";
function backgroundFactory({ completeAfterMs, continuation = ["Minimum = 0ms, Maximum = 0ms, Average = 0ms"], contextAfter }) {
  return () => {
    const client = stubClient("sess-bg");
    const emit = (update) => client.emit("update", { update });
    client.prompt = async () => {
      emit({ sessionUpdate: "tool_call", toolCallId: "c1", name: "run_command", title: "ping -n 25 127.0.0.1", kind: "execute", status: "in_progress" });
      emit(msgChunk(LAUNCHED));
      emit({ sessionUpdate: "usage_update" });
      if (completeAfterMs !== undefined) {
        setTimeout(() => {
          emit({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" });
          for (const text of continuation) emit(msgChunk(text));
          emit({ sessionUpdate: "usage_update", ...contextAfter });
        }, completeAfterMs);
      }
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

test("a backgrounded command is waited for, and agy's continuation follows what it said before", async () => {
  const out = await runDelegate({
    spec: "run it", mode: "agent", workspace: process.cwd(),
    clientFactory: backgroundFactory({ completeAfterMs: 150 }),
    backgroundWaitMs: 5000, backgroundSettleMs: 50, backgroundContinueMs: 2000,
  });
  assert.equal(out.result, `${LAUNCHED}\n\nMinimum = 0ms, Maximum = 0ms, Average = 0ms`);
  assert.equal(out.resultSource, undefined);
  assert.equal(out.protocolWarnings, undefined);
});

// The prompt reply's usage is settled before the continuation runs, so only context sees it.
test("context reflects agy's continuation after a backgrounded command", async () => {
  const out = await runDelegate({
    spec: "run it", mode: "agent", workspace: process.cwd(),
    clientFactory: backgroundFactory({ completeAfterMs: 100, contextAfter: { used: 900, size: 1000 } }),
    backgroundWaitMs: 5000, backgroundSettleMs: 50, backgroundContinueMs: 2000,
  });
  assert.deepEqual(out.context, { used: 900, size: 1000 });
});

test("a backgrounded command that outlasts the wait comes back as unfinished-tool, naming the wait", async () => {
  const started = Date.now();
  const out = await runDelegate({
    spec: "start the dev server", mode: "agent", workspace: process.cwd(),
    clientFactory: backgroundFactory({}),
    backgroundWaitMs: 600, backgroundSettleMs: 20, backgroundContinueMs: 5000,
  });
  assert.ok(Date.now() - started < 2400);
  assert.equal(out.resultSource, "unfinished-tool");
  assert.match(out.result, /launched and is running/);
  assert.ok(out.protocolWarnings.some((w) => /still running after the bridge waited [1-9]\d*s /.test(w) && /AGY_DELEGATE_BACKGROUND_WAIT_MS/.test(w)), JSON.stringify(out.protocolWarnings));
});

// agy 1.6.7 answers the prompt only once its background work has ended, or at a cancel.
function heldPromptFactory(updates, { answersCancel = true } = {}) {
  return () => {
    const client = stubClient("sess-held");
    const emit = (update) => client.emit("update", { update });
    client.prompt = () => new Promise((resolve) => {
      client.cancel = () => {
        if (!answersCancel) return;
        emit(runCommand("c1", "npm init", "failed"));
        resolve({ stopReason: "cancelled", usage: { totalTokens: 7 } });
      };
      for (const [ms, update] of updates) setTimeout(emit, ms, update);
    });
    return client;
  };
}
const stepEnds = { sessionUpdate: "usage_update", used: 12, size: 1000 };
const neverEnds = [[0, stepEnds], [0, runCommand("c1", "npm init")], [0, msgChunk("It waits for input.", "step-3")], [0, stepEnds]];

test("a background command that never ends is cancelled after the wait, and agy's message comes back", async () => {
  const out = await runDelegate({ spec: "set it up", workspace: process.cwd(), hardCapMs: 5000, clientFactory: heldPromptFactory(neverEnds) });
  assert.equal(out.result, "It waits for input.");
  assert.equal(out.resultSource, "unfinished-tool");
  assert.equal(out.stopReason, undefined);
  assert.deepEqual(out.usage, { scope: "turn", totalTokens: 7 });
  assert.deepEqual(out.execution.commands, [{ command: "npm init", status: "in_progress" }]);
  assert.match(out.protocolWarnings.join(" "), /still running \(npm init\)\..*AGY_DELEGATE_BACKGROUND_WAIT_MS/);
});

test("an agy that does not answer the cancel either is not waited for", async () => {
  const out = await runDelegate({ spec: "set it up", workspace: process.cwd(), hardCapMs: 8000, clientFactory: heldPromptFactory(neverEnds, { answersCancel: false }) });
  assert.equal(out.result, "It waits for input.");
});

test("a subagent's command that never ends is cancelled after the wait too", async () => {
  const id = "70415d0d-2cdf-4b6c-b454-3b45d75c086c:f2a1";
  const out = await runDelegate({
    spec: "set it up", workspace: process.cwd(), hardCapMs: 5000,
    clientFactory: heldPromptFactory([[0, { ...toolCall("s1", "in_progress"), name: "invoke_subagent" }], [0, toolUpdate("s1", "completed")], [0, runCommand(id, "npm init")], [0, msgChunk("Waiting.", "step-3")], [0, stepEnds]]),
  });
  assert.equal(out.result, "Waiting.");
  assert.equal(out.resultSource, "unfinished-tool");
  assert.match(out.protocolWarnings.join(" "), /still running \(npm init\)/);
});

test("a subagent's command that ended is not waited for when an update for it comes late", async () => {
  const id = "70415d0d-2cdf-4b6c-b454-3b45d75c086c:f2a1";
  let finish;
  const out = await runDelegate({
    spec: "build it", workspace: process.cwd(), hardCapMs: 5000, backgroundWaitMs: 100,
    clientFactory: () => {
      const client = heldPromptFactory([[0, runCommand(id, "npm run build")], [0, runCommand(id, "npm run build", "completed", 0)], [0, toolUpdate(id, "in_progress")], [0, stepEnds], [300, msgChunk("Built.", "step-3")], [300, stepEnds]])();
      const prompt = client.prompt;
      client.prompt = () => Promise.race([prompt(), new Promise((resolve) => { finish = setTimeout(resolve, 320, { stopReason: "end_turn" }); })]);
      return client;
    },
  });
  clearTimeout(finish);
  assert.equal(out.result, "Built.");
  assert.equal(out.protocolWarnings, undefined);
});

test("the wait's limit does not count while a subagent's command waits for permission", async () => {
  const id = "70415d0d-2cdf-4b6c-b454-3b45d75c086c:f2a1";
  let finish;
  const out = await runDelegate({
    spec: "push it", workspace: process.cwd(), hardCapMs: 5000, backgroundWaitMs: 200,
    ask: () => new Promise((resolve) => setTimeout(resolve, 500, [{ id: "a1", allow: true }])),
    clientFactory: ({ ask }) => {
      const client = heldPromptFactory([[0, runCommand(id, "git push")], [0, msgChunk("Waiting.", "step-3")], [0, stepEnds],
        [520, runCommand(id, "git push", "completed", 0)], [530, msgChunk("Pushed.", "step-5")], [530, stepEnds]])();
      const prompt = client.prompt;
      client.prompt = () => {
        setTimeout(() => ask([{ action: "git push" }], { turnOver: new AbortController().signal }), 20);
        return Promise.race([prompt(), new Promise((resolve) => { finish = setTimeout(resolve, 560, { stopReason: "end_turn" }); })]);
      };
      return client;
    },
  });
  clearTimeout(finish);
  assert.match(out.result, /Pushed\.$/);
  assert.equal(out.protocolWarnings, undefined);
});

test("the time a command waits for permission does not make it a background one", async () => {
  const state = makeTurnState();
  const rawInput = { CommandLine: "git push", WaitMsBeforeAsync: 50 };
  state.recordToolCall({ sessionUpdate: "tool_call", toolCallId: "c1", kind: "execute", status: "pending", rawInput });
  await new Promise((resolve) => setTimeout(resolve, 80));
  state.recordAnswer({ action: "git push" }, "allow", "c1");
  state.recordToolCall({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", rawInput });
  assert.equal(state.severalMessages, false);
});

test("the wait's limit does not count while agy works, and starts again with each frame", async () => {
  let finish;
  const out = await runDelegate({
    spec: "build it", workspace: process.cwd(), hardCapMs: 5000, backgroundWaitMs: 300,
    clientFactory: () => {
      const client = heldPromptFactory([
        // A command agy itself waits for, longer than the limit.
        [0, stepEnds], [0, runCommand("c1", "npm run build")], [500, runCommand("c1", "npm run build", "completed", 0)],
        // Then one in the background, which agy comments on halfway.
        [520, stepEnds], [520, runCommand("c2", "npm test")], [530, msgChunk("Tests started.", "step-5")], [530, stepEnds],
        [730, msgChunk("\n\nStill running.", "step-7")], [730, stepEnds],
        [930, runCommand("c2", "npm test", "completed", 0)], [940, msgChunk("\n\nAll pass.", "step-9")], [940, stepEnds],
      ])();
      const prompt = client.prompt;
      client.prompt = () => Promise.race([prompt(), new Promise((resolve) => { finish = setTimeout(resolve, 960, { stopReason: "end_turn" }); })]);
      return client;
    },
  });
  clearTimeout(finish);
  assert.equal(out.result, "Tests started.\n\nStill running.\n\nAll pass.");
  assert.equal(out.resultSource, undefined);
  assert.equal(out.protocolWarnings, undefined);
});

test("a daemon is not waited for: agy's last message is the result, and a warning names the daemon", async () => {
  let prompted;
  const out = await runDelegate({
    spec: "start the dev server", workspace: process.cwd(), onPromptSent: () => { prompted = Date.now(); },
    clientFactory: replayFactory([
      startDaemon("d1", "npm run dev"),
      toolUpdate("d1", "pending"), toolUpdate("d1", "in_progress"),
      runCommand("c1", "node --version"), runCommand("c1", "node --version", "completed", 0),
      msgChunk("v24.22.0"),
    ]),
    backgroundWaitMs: 5000, backgroundSettleMs: 20, backgroundContinueMs: 5000,
  });
  assert.ok(Date.now() - prompted < 2000, "a daemon must not hold the delegation");
  assert.equal(out.result, "v24.22.0");
  assert.equal(out.resultSource, undefined);
  assert.deepEqual(out.execution.commands[0], { command: "npm run dev", status: "in_progress" });
  assert.match(out.protocolWarnings.join(" "), /left a daemon running \(npm run dev\)/);
});

test("a daemon named only by a later frame is not waited for either, and keeps the text sent before it", async () => {
  const out = await runDelegate({
    spec: "start the dev server", workspace: process.cwd(),
    clientFactory: replayFactory([
      { ...toolCall("d1"), kind: "execute" }, msgChunk("Starting. "),
      { ...startDaemon("d1", "npm run dev"), sessionUpdate: "tool_call_update" }, msgChunk("Ready."),
    ]),
  });
  assert.equal(out.result, "Starting. Ready.");
  assert.equal(out.resultSource, undefined);
});

test("a command agy moves to the background is still waited for beside a daemon", async () => {
  const background = backgroundFactory({ completeAfterMs: 100 });
  const out = await runDelegate({
    spec: "start the dev server and ping", workspace: process.cwd(),
    clientFactory: () => {
      const client = background();
      const prompt = client.prompt;
      client.prompt = async () => { client.emit("update", { update: startDaemon("d1", "npm run dev") }); return prompt(); };
      return client;
    },
    backgroundWaitMs: 5000, backgroundSettleMs: 50, backgroundContinueMs: 2000,
  });
  assert.equal(out.result, `${LAUNCHED}\n\nMinimum = 0ms, Maximum = 0ms, Average = 0ms`);
});

test("a daemon that ends within the turn leaves agy's message whole and warns of nothing", async () => {
  const out = await runDelegate({
    spec: "try the dev server", workspace: process.cwd(),
    clientFactory: replayFactory([startDaemon("d1", "npm run dev"), msgChunk("It "), runCommand("d1", "npm run dev", "failed"), msgChunk("exits at once.")]),
  });
  assert.equal(out.result, "It exits at once.");
  assert.equal(out.protocolWarnings, undefined);
});

test("an open ask_question is returned at once, not waited for", async () => {
  const started = Date.now();
  const out = await runDelegate({
    spec: "rename it", mode: "agent", workspace: process.cwd(),
    clientFactory: replayFactory([
      { sessionUpdate: "tool_call", toolCallId: "q1", name: "ask_question", title: "Run ask_question", status: "in_progress" },
      msgChunk("Which variable?"),
    ]),
    backgroundWaitMs: 5000, backgroundSettleMs: 20, backgroundContinueMs: 5000,
  });
  assert.ok(Date.now() - started < 1000, "an ask_question must not hold the delegation");
  assert.equal(out.result, "Which variable?");
  assert.equal(out.resultSource, "unfinished-tool");
});

// agy 1.6.7's last message when Google answers 429, 400 or the like, sent as one chunk ahead of end_turn.
const modelError = (text) => msgChunk(`\n⚠ agent executor error: generating and executing: ${text}\n`);
const QUOTA_429 = "Error 429, Message: You exceeded your current quota, please check your plan and billing details., Status: RESOURCE_EXHAUSTED, Details: []";

test("a turn agy ends on an exhausted quota fails as quota-exceeded, with what it had done in details", async () => {
  const run = runDelegate({
    spec: "fix it", workspace: process.cwd(),
    clientFactory: replayFactory([
      msgChunk("Checking. "),
      { ...toolCall("e1"), kind: "edit" }, { ...toolUpdate("e1", "completed"), content: [{ type: "diff", path: path.join(process.cwd(), "a.js"), newText: "x" }] },
      runCommand("c1", "npm test"), runCommand("c1", "npm test", "completed", 1),
      { sessionUpdate: "usage_update", used: 15, size: 1000 },
      modelError(QUOTA_429),
    ]),
  });
  await assert.rejects(run, (err) => {
    assert.equal(err.reason, "quota-exceeded");
    assert.match(err.message, /You exceeded your current quota/);
    assert.match(err.message, /Resume with resumeSessionId sess-replay/);
    assert.deepEqual(err.details, {
      sessionId: "sess-replay",
      filesReportedByEditTools: ["a.js"],
      execution: { toolCalls: { edit: 1, execute: 1 }, commands: [{ command: "npm test", exitCode: 1 }] },
      context: { used: 15, size: 1000 },
    });
    return true;
  });
});

test("a session holding an image Google refuses is not offered for a resume", async () => {
  const refused = "Error 400, Message: Unable to process input: the file or media data is empty, corrupted, or malformed., Status: INVALID_ARGUMENT, Details: [map[reason:INVALID_MEDIA]]";
  await assert.rejects(replayResult([modelError(refused)]), (err) => {
    assert.equal(err.reason, "agent-error");
    assert.match(err.message, /INVALID_MEDIA.*Start a new session without that file: sess-replay/);
    assert.doesNotMatch(err.message, /Resume with/);
    return true;
  });
});

test("a session holding a thinking block the API refuses is not offered for a resume", async () => {
  const refused = "generating and executing: Error 400, Message: messages.1.content.0: Invalid `signature` in `thinking` block, Status: INVALID_ARGUMENT, Details: []";
  await assert.rejects(replayResult([modelError(refused)]), (err) => {
    assert.equal(err.reason, "agent-error");
    assert.match(err.message, /thinking.*Start a new session: sess-replay/);
    assert.doesNotMatch(err.message, /Resume with|that file/);
    return true;
  });
});

test("an account Google wants verified is told where to do it", async () => {
  await assert.rejects(replayResult([{ ...modelError("x"), content: { type: "text", text: "\n⚠ Verification Required\n" } }]), (err) => {
    assert.equal(err.reason, "agent-error");
    assert.match(err.message, /Verification Required\. Google wants the account verified: run agy once in a terminal, open the link it shows, then retry\. Resume with/);
    return true;
  });
});

test("a turn that fails after agy's report carries the report in details", async () => {
  await assert.rejects(replayResult([
    stepEnds, runCommand("c1", "npm run build"), msgChunk("Fixed calc.js.", "step-3"), stepEnds,
    runCommand("c1", "npm run build", "completed", 0), modelError(QUOTA_429),
  ]), (err) => { assert.equal(err.reason, "quota-exceeded"); assert.equal(err.details.result, "Fixed calc.js."); return true; });
});

test("a turn that fails after a refusal, where agy offers no auto mode, says both in details", async () => {
  await assert.rejects(runDelegate({
    spec: "push it", workspace: process.cwd(),
    clientFactory: ({ onAnswer }) => Object.assign(stubClient(), {
      approvals: "auto", sessionModes: { availableModes: [{ id: "default" }] },
      prompt: async () => { onAnswer({ action: "git push" }, "refused"); throw rpcError(-32603, "boom"); },
    }),
  }), (err) => {
    assert.match(err.details.protocolWarnings.join("\n"), /^Not approved: git push, because it was refused\..*\nagy offers no auto mode here/);
    return true;
  });
});

test("a turn agy ends on any other model error fails as agent-error, without waiting for an open command", async () => {
  let prompted;
  await assert.rejects(
    runDelegate({
      spec: "say hi", workspace: process.cwd(), backgroundWaitMs: 5000, onPromptSent: () => { prompted = Date.now(); },
      clientFactory: replayFactory([runCommand("c1", "npm run build"), modelError("Error 400, Message: API key not valid., Status: INVALID_ARGUMENT, Details: []")]),
    }),
    (err) => { assert.equal(err.reason, "agent-error"); assert.match(err.message, /API key not valid/); return true; },
  );
  assert.ok(Date.now() - prompted < 2000);
});

test("a model error stands through a blank chunk and a finished call sent again", async () => {
  const again = { ...runCommand("c1", "npm test", "completed", 0), sessionUpdate: "tool_call" };
  for (const trailing of [msgChunk(""), again]) {
    await assert.rejects(replayResult([runCommand("c1", "npm test"), runCommand("c1", "npm test", "completed", 0), modelError(QUOTA_429), trailing]), { reason: "quota-exceeded" });
  }
});

test("a model error during the background wait ends it, with another command still open", async () => {
  let prompted;
  await assert.rejects(
    runDelegate({
      spec: "run both", workspace: process.cwd(), backgroundWaitMs: 5000, onPromptSent: () => { prompted = Date.now(); },
      clientFactory: () => {
        const client = replayFactory([runCommand("c1", "npm test"), runCommand("c2", "npm run build")])();
        setTimeout(() => { for (const update of [runCommand("c1", "npm test", "completed", 0), modelError(QUOTA_429)]) client.emit("update", { update }); }, 100);
        return client;
      },
    }),
    { reason: "quota-exceeded" },
  );
  assert.ok(Date.now() - prompted < 2000);
});

// agy's wordings: the first from an ACP issue report, the next three measured on 1.6.7.
for (const [text, reason] of [
  ["RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 1h1m35s.", "quota-exceeded"],
  ["You have exhausted your quota on this model.", "quota-exceeded"],
  ["Your AI credits balance is too low to continue.", "quota-exceeded"],
  ["Our servers are experiencing high traffic right now, please try again in a minute. (agent executor error: generating and executing: Error 429, Message: No capacity available for model gemini-4-neon on the server, Status: RESOURCE_EXHAUSTED, Details: [map[reason:MODEL_CAPACITY_EXHAUSTED]])", "rate-limited"],
  ["Error 403, Message: Permission denied on quota project, Status: PERMISSION_DENIED", "agent-error"],
]) {
  test(`a model error reading "${text.slice(0, 50)}…" fails as ${reason}`, async () => {
    await assert.rejects(replayResult([modelError(text)]), { reason });
  });
}

// agy 1.6.7's message on a Google sign-in, verbatim.
test("a used-up quota on a Google sign-in fails as quota-exceeded, with agy's message and reset time", async () => {
  const text = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 57m1s.";
  await assert.rejects(replayResult([msgChunk(`\n⚠ ${text}\n`)]), (err) => {
    assert.equal(err.reason, "quota-exceeded");
    assert.ok(err.message.includes(text), err.message);
    return true;
  });
  const quoted = await replayResult([msgChunk(`agy prints:\n⚠ ${text}\n`)]);
  assert.match(quoted.result, /^agy prints:/);
});

// agy 1.6.7's last messages after nine dropped connections and five blocked replies, verbatim.
for (const text of [
  "There was a network issue connecting to the server, please try again.",
  "The response was blocked by content safety filters.",
]) {
  test(`a turn agy gives up on with "${text}" fails as agent-error`, async () => {
    await assert.rejects(
      replayResult([msgChunk("Partial. ", "step-17"), { sessionUpdate: "usage_update", used: 12, size: 1000 }, msgChunk(`\n⚠ ${text}\n`, "step-18")]),
      (err) => { assert.equal(err.reason, "agent-error"); assert.ok(err.message.includes(text), err.message); return true; },
    );
  });
}

test("an answer whose own last line is a warning is a result", async () => {
  const out = await replayResult([msgChunk("Fixed the port.", "step-1"), msgChunk("\n⚠ Restart the server.\n", "step-1")]);
  assert.equal(out.result, "Fixed the port.\n⚠ Restart the server.\n");
});

test("a model error agy recovers from, or only quotes, does not fail the turn", async () => {
  const recovered = await replayResult([modelError(QUOTA_429), msgChunk("Done.")]);
  assert.match(recovered.result, /Done\.$/);
  await replayResult([modelError(QUOTA_429), runCommand("c1", "npm test"), runCommand("c1", "npm test", "completed", 0)]);
  const quoted = await replayResult([msgChunk("The log says: "), msgChunk("\n⚠ agent executor error: quota exceeded. Wait an hour.")]);
  assert.match(quoted.result, /^The log says/);
});

test("a quota refusal agy answers a request with fails as quota-exceeded too", async () => {
  await assert.rejects(
    runDelegate({
      spec: "say hi", workspace: process.cwd(),
      clientFactory: () => Object.assign(stubClient(), { newSession: async () => { throw Object.assign(new Error("RESOURCE_EXHAUSTED (code 429)"), { code: -32603 }); } }),
    }),
    (err) => { assert.equal(err.reason, "quota-exceeded"); assert.equal(err.details, undefined, "no session opened, so nothing to report"); return true; },
  );
});

test("a failed resume names the session it resumed in details", async () => {
  await assert.rejects(
    runDelegate({
      spec: "go on", resumeSessionId: "sess-old", model: "gemini-helium", workspace: process.cwd(),
      clientFactory: () => Object.assign(stubClient(), { prompt: async () => { throw rpcError(-32603, "boom"); } }),
    }),
    (err) => { assert.deepEqual(err.details, { sessionId: "sess-old", resumed: true }); return true; },
  );
});

// Steering, as agy 1.5.14 did it: a second session/prompt settles the first at once with end_turn,
// and the redirected turn ends with the second prompt's reply.
async function steerWhenOpen(getClient, sessionId, text) {
  for (let i = 0; i < 200; i++) {
    const client = getClient();
    if (client?.steer(sessionId, text) === "steered") return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("the delegation never accepted a steer");
}

test("a steered delegation returns the redirected turn, not the end_turn the steer forced", async () => {
  let client;
  let steered;
  const out = await runDelegate({
    spec: "STEERABLE task", workspace: process.cwd(),
    clientFactory: () => (client = fakeFactory()),
    onSessionReady: (sid) => { steered = steerWhenOpen(() => client, sid, "go left"); },
  });
  await steered;
  assert.equal(out.result, "STEERED: go left");
  assert.equal(out.resultSource, undefined);
  assert.deepEqual(out.usage, { scope: "turn", inputTokens: 12, totalTokens: 12 }, "both replies' usage is summed");
  assert.deepEqual(out.context, { used: 40, size: 1048576 });
});

test("a steer agy rejects leaves the turn's own result, with the rejection in protocolWarnings", async () => {
  let client;
  let steered;
  const out = await runDelegate({
    spec: "STEERABLE task", workspace: process.cwd(),
    clientFactory: () => (client = fakeFactory()),
    onSessionReady: (sid) => { steered = steerWhenOpen(() => client, sid, "REJECT this"); },
  });
  await steered;
  assert.equal(out.result, "held finished");
  assert.deepEqual(out.usage, { scope: "turn", inputTokens: 5, totalTokens: 5 });
  assert.ok(out.protocolWarnings?.some((w) => /steer was rejected/.test(w) && /steer rejected/.test(w)), JSON.stringify(out.protocolWarnings));
});

// The steer's reply arrives after the turn settled, as when agy finishes while the steer is on its way.
const lateSteerFactory = (code) => () => {
  const client = steeredStub("sess-late");
  client.prompt = async () => {
    client.failSteer(code, 30);
    client.emit("update", { update: msgChunk("All done.") });
    return { stopReason: "end_turn", usage: { totalTokens: 5 } };
  };
  return client;
};

test("a steer agy refuses after the turn finished leaves the finished turn's result", async () => {
  const out = await runDelegate({ spec: "do it", workspace: process.cwd(), clientFactory: lateSteerFactory(-32602) });
  assert.equal(out.result, "All done.");
  assert.deepEqual(out.usage, { scope: "turn", totalTokens: 5 });
  assert.match(out.protocolWarnings.join(" "), /a steer was rejected by agy .*steer failed/);
});

test("a refused steer does not end the wait for agy's continuation", async () => {
  const out = await runDelegate({
    spec: "build it", workspace: process.cwd(), backgroundWaitMs: 5000, backgroundSettleMs: 50, backgroundContinueMs: 2000,
    clientFactory: () => {
      const client = steeredStub("sess-cut");
      const emit = (update) => client.emit("update", { update });
      client.prompt = async () => {
        emit(runCommand("c1", "npm run build"));
        // The command finishes while the refusal is on its way, and agy reports on it after.
        setTimeout(() => { client.failSteer(-32602, 60); emit(runCommand("c1", "npm run build", "completed", 0)); }, 40);
        setTimeout(() => { emit(msgChunk("Built.")); emit({ sessionUpdate: "usage_update" }); }, 250);
        return { stopReason: "end_turn" };
      };
      return client;
    },
  });
  assert.equal(out.result, "Built.");
});

test("a steer agy took and then failed fails the delegation", async () => {
  await assert.rejects(
    runDelegate({ spec: "do it", workspace: process.cwd(), clientFactory: lateSteerFactory(-32603) }),
    (err) => {
      assert.equal(err.reason, "agent-error");
      assert.match(err.message, /steer failed/);
      assert.deepEqual(err.details.usage, { scope: "turn", totalTokens: 5 });
      return true;
    },
  );
});

// The text of each prompt on the wire, for a turn steered once.
async function promptsOnTheWire(spec, steer, mode) {
  let client;
  let steered;
  const prev = process.env.AGY_DELEGATE_TRANSCRIPT;
  process.env.AGY_DELEGATE_TRANSCRIPT = "50";
  try {
    await runDelegate({
      spec, mode, workspace: process.cwd(),
      clientFactory: () => (client = fakeFactory()),
      onSessionReady: (sid) => { steered = steerWhenOpen(() => client, sid, steer); },
    });
    await steered;
  } finally {
    if (prev === undefined) delete process.env.AGY_DELEGATE_TRANSCRIPT;
    else process.env.AGY_DELEGATE_TRANSCRIPT = prev;
  }
  return client.peer.getLog().filter((e) => e.dir === "out").map((e) => JSON.parse(e.line))
    .filter((f) => f.method === "session/prompt").map((f) => f.params.prompt[0].text);
}

test("agy's commands reach it in backticks, in a spec and in a steer, and other text as written", async () => {
  const [prompt, steer] = await promptsOnTheWire(
    "/goal STEERABLE\n- add a /plan\troute, /usage\n\n/api/goal, `/goal`, \"/plan\", /goals, GET /goal/:id and /users stay",
    "then /browser",
  );
  assert.equal(prompt, "`/goal` STEERABLE\n- add a `/plan`\troute, `/usage`\n\n/api/goal, `/goal`, \"/plan\", /goals, GET /goal/:id and /users stay");
  assert.equal(steer, "then `/browser`");
});

test("in ask mode a steer carries the same read-only instruction as the prompt", async () => {
  const texts = await promptsOnTheWire("STEERABLE question", "look at b.js instead", "ask");
  assert.equal(texts.length, 2);
  const preamble = texts[0].split("\n\n")[0];
  assert.match(preamble, /Do not edit files/);
  assert.equal(texts[1], `${preamble}\n\nlook at b.js instead`);
});

// agy moves a command to the background with end_turn (measured). A refusal or an output cap
// that leaves a tool open is no such case, and waited up to AGY_DELEGATE_BACKGROUND_WAIT_MS.
test("only an end_turn with a tool still running waits for a background command", async () => {
  const started = Date.now();
  const out = await runDelegate({
    spec: "run it", workspace: process.cwd(),
    clientFactory: () => {
      const client = stubClient("sess-refusal");
      client.prompt = async () => {
        client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "c1", name: "run_command", title: "npm test", status: "in_progress" } });
        return { stopReason: "refusal" };
      };
      return client;
    },
    backgroundWaitMs: 5000, backgroundSettleMs: 20, backgroundContinueMs: 5000,
  });
  assert.ok(Date.now() - started < 1000, `a refusal waited ${Date.now() - started} ms`);
  assert.equal(out.stopReason, "refusal");
  // A command left open is not a question: the warning must not send the caller to answer one.
  const warning = (out.protocolWarnings ?? []).find((w) => /tool call still running/.test(w)) ?? "";
  assert.doesNotMatch(warning, /ask_question/);
  assert.match(warning, /npm test/);
});

// One bound for the delegation: a steered turn that leaves the command running resumed the wait
// with a fresh clock.
test("the background wait keeps one clock across a steered turn", async () => {
  const started = Date.now();
  let clientRef;
  await runDelegate({
    spec: "run it", mode: "agent", workspace: process.cwd(),
    clientFactory: () => {
      const client = backgroundFactory({})();
      let open = false;
      const steers = [];
      const send = client.sendTaskPrompt;
      client.sendTaskPrompt = (...args) => { open = true; return send(...args); };
      client.endTurn = () => { open = false; };
      client.hasSteer = () => steers.length > 0;
      client.takeSteer = () => steers.shift();
      client.steer = () => {
        if (!open) return "not-ready";
        // Accepted, and the command keeps running: agy ends the redirected turn with it open.
        steers.push(stampSettlement(Promise.resolve({ stopReason: "end_turn" })));
        return "steered";
      };
      clientRef = client;
      return client;
    },
    onSessionReady: () => { setTimeout(() => clientRef.steer("sess-bg", "keep going"), 400); },
    backgroundWaitMs: 700, backgroundSettleMs: 20, backgroundContinueMs: 10000,
  });
  const took = Date.now() - started;
  assert.ok(took < 1000, `the wait ran ${took} ms against a 700 ms bound`);
});

test("context ignores a usage_update addressed to another session", async () => {
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: () => {
      const client = stubClient("sess-own");
      client.prompt = async () => {
        client.emit("update", { sessionId: "sess-own", update: { sessionUpdate: "usage_update", used: 10, size: 100 } });
        client.emit("update", { sessionId: "sess-other", update: { sessionUpdate: "usage_update", used: 99, size: 100 } });
        client.emit("update", { sessionId: "sess-own", update: msgChunk("ok") });
        return { stopReason: "end_turn" };
      };
      return client;
    },
  });
  assert.deepEqual(out.context, { used: 10, size: 100 });
});

test("an agent the stop could not confirm exited is reported", async () => {
  let stops = 0;
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: () => {
      const client = stubClient("sess-stuck");
      client.prompt = async () => {
        client.emit("update", { update: msgChunk("ok") });
        return { stopReason: "end_turn" };
      };
      client.stop = async () => { stops++; return false; };
      return client;
    },
  });
  assert.equal(stops, 1, "the agent is stopped once");
  assert.ok(out.protocolWarnings?.some((w) => /could not confirm that agy and its processes exited/.test(w)), JSON.stringify(out.protocolWarnings));
});

// One case per note: the exit note (thrown before the session, stop sees no exit), the resume hint
// (thrown once the session is open), and the reason and sign-in note (a JSON-RPC -32000).
test("every note the bridge adds reaches the caller, whatever agy's side threw", async () => {
  const cases = [
    { at: "start", thrown: Object.freeze(new Error("boom")), exited: false, notes: ["boom", "could not confirm that agy and its processes exited"] },
    { at: "prompt", thrown: Object.freeze(new Error("boom")), notes: ["boom", "Resume with resumeSessionId sess-frozen"] },
    { at: "prompt", thrown: "a bare string", notes: ["a bare string", "Resume with resumeSessionId sess-frozen"] },
    { at: "newSession", thrown: Object.freeze(Object.assign(new Error("auth required"), { code: -32000 })), reason: "not-signed-in", code: -32000, notes: ["auth required", "agy is not signed in"] },
    { at: "newSession", thrown: Object.assign(new Error("auth required"), { code: -32000, reason: "" }), reason: "not-signed-in", code: -32000, notes: ["agy is not signed in"] },
  ];
  for (const { at, thrown, exited = true, reason, code, notes } of cases) {
    await assert.rejects(
      () => runDelegate({
        spec: "task", workspace: process.cwd(),
        clientFactory: () => {
          const client = stubClient("sess-frozen");
          client[at] = async () => { throw thrown; };
          client.stop = async () => exited;
          return client;
        },
      }),
      (err) => {
        assert.equal(err.reason, reason, `${at}: ${err?.message}`);
        assert.equal(err.code, code);
        for (const note of notes) assert.ok(err.message.includes(note), `${at}: "${note}" missing from: ${err.message}`);
        return true;
      }
    );
  }
});

// The cause said the wait had run out whenever any wait had started, so a cancel during the wait
// blamed AGY_DELEGATE_BACKGROUND_WAIT_MS.
test("a cancel during the background wait does not blame the wait's limit", async () => {
  let client;
  const out = await runDelegate({
    spec: "run it", workspace: process.cwd(),
    clientFactory: () => {
      client = stubClient("sess-bgc");
      client.prompt = async () => {
        client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "c1", name: "run_command", title: "npm test", status: "in_progress" } });
        return { stopReason: "end_turn" };
      };
      return client;
    },
    onSessionReady: () => { setTimeout(() => { client.phase = "cancelled"; }, 400); },
    backgroundWaitMs: 5000, backgroundSettleMs: 20, backgroundContinueMs: 5000,
  });
  assert.equal(out.stopReason, "cancelled");
  const warning = (out.protocolWarnings ?? []).find((w) => /tool call still running/.test(w)) ?? "";
  assert.doesNotMatch(warning, /AGY_DELEGATE_BACKGROUND_WAIT_MS/);
});

// agy's run_command title is the whole command line, here a 6 KB heredoc.
test("a long command is cut to 200 characters in the stall error and the unfinished-tool warning", async (t) => {
  const script = "python - <<'EOF'\n" + "print('x' * 80)\n".repeat(400) + "print('tail-marker')\nEOF";
  const openCommand = (client) => client.emit("update", {
    update: { sessionUpdate: "tool_call", toolCallId: "c1", name: "run_command", kind: "execute", title: script, status: "in_progress" },
  });
  await assert.rejects(
    () => runDelegate({
      spec: "hang", workspace: process.cwd(), handshakeMs: 10000, hardCapMs: HANG_CAP_MS, heartbeatMs: 0,
      clientFactory: hangingFactory({ emit: openCommand, onHang: capAtHang(t) }),
    }),
    (err) => {
      const label = /last tool call: (.*?)\. Resume with/s.exec(err.message)?.[1];
      assert.ok(label?.startsWith("python - <<'EOF' print("), err.message.slice(0, 300));
      assert.ok(label.length <= 200, `label is ${label.length} chars`);
      return true;
    }
  );
  const out = await runDelegate({
    spec: "run it", workspace: process.cwd(),
    clientFactory: () => {
      const client = stubClient("sess-long");
      client.prompt = async () => { openCommand(client); return { stopReason: "refusal" }; };
      return client;
    },
  });
  const warning = (out.protocolWarnings ?? []).find((w) => /tool call still running/.test(w)) ?? "";
  assert.match(warning, /python - <<'EOF' print\(/);
  assert.doesNotMatch(warning, /tail-marker/);
});

// The deadline was checked before the cancel, so a cancel that landed in the wait's last tick was
// dropped: the delegation reported end_turn and blamed AGY_DELEGATE_BACKGROUND_WAIT_MS.
test("a cancel that lands as the background wait runs out still cancels", async () => {
  let client;
  const out = await runDelegate({
    spec: "run it", workspace: process.cwd(),
    clientFactory: () => {
      client = stubClient("sess-bglast");
      client.prompt = async () => {
        client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "c1", name: "run_command", title: "npm test", status: "in_progress" } });
        client.phase = "cancelled";
        return { stopReason: "end_turn" };
      };
      return client;
    },
    backgroundWaitMs: 1, backgroundSettleMs: 20, backgroundContinueMs: 5000,
  });
  assert.equal(out.stopReason, "cancelled");
  const warning = (out.protocolWarnings ?? []).find((w) => /tool call still running/.test(w)) ?? "";
  assert.doesNotMatch(warning, /AGY_DELEGATE_BACKGROUND_WAIT_MS/);
});

// The progress line named the newest tool, not the command the wait is for.
test("the background wait's progress line names the backgrounded command", async () => {
  const notes = [];
  await runDelegate({
    spec: "run it", workspace: process.cwd(),
    onProgress: (m) => notes.push(m),
    clientFactory: () => {
      const client = stubClient("sess-bglabel");
      client.prompt = async () => {
        client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "c1", name: "run_command", title: "npm test", status: "in_progress" } });
        client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "c2", name: "view_file", title: "README.md", status: "in_progress" } });
        client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "c2", status: "completed" } });
        return { stopReason: "end_turn" };
      };
      return client;
    },
    backgroundWaitMs: 50, backgroundSettleMs: 20, backgroundContinueMs: 5000,
  });
  const line = notes.find((m) => /waiting for agy's background command/.test(m)) ?? "";
  assert.match(line, /npm test/);
});
