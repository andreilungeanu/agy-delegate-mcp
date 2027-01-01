import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import path from "node:path";
import { tmpdir } from "node:os";
import { AcpClient } from "../src/acp-client.js";
import {
  runDelegate, stubClient, fakeFactory, tappedFactory, startupRaceFactory, rpcError, AGY_LEVELS,
  modelOptionsFactory,
} from "./fixtures/delegate-helpers.js";

test("a session/new agy fails at startup is sent once more, and the delegation runs", async () => {
  const sent = [];
  const out = await runDelegate({ spec: "do the thing", workspace: process.cwd(), sessionRetryMs: 10, clientFactory: () => startupRaceFactory(sent, "1") });
  assert.equal(sent.filter((m) => m === "session/new").length, 2, sent.join());
  assert.equal(sent.filter((m) => m === "session/prompt").length, 1, sent.join());
  assert.match(out.sessionId, /^sess-/);
});

test("a second startup failure ends the delegation, naming the method and JSON-RPC code", async () => {
  const sent = [];
  await assert.rejects(
    runDelegate({ spec: "do the thing", workspace: process.cwd(), sessionRetryMs: 10, clientFactory: () => startupRaceFactory(sent, "2") }),
    (err) => {
      assert.equal(err.reason, "agent-error");
      assert.match(err.message, /^Failed to start Antigravity conversation \(session\/new JSON-RPC -32603\)/);
      return true;
    },
  );
  assert.equal(sent.filter((m) => m === "session/new").length, 2, sent.join());
});

test("a session/new failing with another -32603 is not sent again", async () => {
  const sent = [];
  await assert.rejects(runDelegate({ spec: "do the thing", workspace: process.cwd(), sessionRetryMs: 10, clientFactory: () => startupRaceFactory(sent, "1|database is locked") }));
  assert.equal(sent.filter((m) => m === "session/new").length, 1, sent.join());
});

test("a cancel during the session/new retry wait ends the delegation without sending it", async () => {
  const sent = [];
  const ac = new AbortController();
  const started = Date.now();
  await assert.rejects(runDelegate({
    spec: "do the thing", workspace: process.cwd(), sessionRetryMs: 3000, signal: ac.signal,
    clientFactory: () => {
      const client = startupRaceFactory(sent, "1");
      const newSession = client.newSession.bind(client);
      client.newSession = (...args) => newSession(...args).catch((err) => { setTimeout(() => ac.abort(), 500); throw err; });
      return client;
    },
  }));
  assert.ok(Date.now() - started < 2500, `settled ${Date.now() - started} ms in, after the retry wait`);
  await new Promise((resolve) => setTimeout(resolve, 3200));
  assert.equal(sent.filter((m) => m === "session/new").length, 1, sent.join());
});

// The cancel goes out while the model request is on the wire, and its reply reaches setup only
// once the delegation has returned. Setup went on from that reply and recorded the cancelled
// delegation's model, so the next resume ran on it.
test("a setup reply that lands after a cancel leaves the session's remembered settings alone", async () => {
  const run = (args) => runDelegate({ spec: "do the thing", workspace: process.cwd(), resumeSessionId: "known-late", clientFactory: fakeFactory, ...args });
  await run({ model: "gemini-3.8-flash" });
  let returned;
  const done = new Promise((r) => { returned = r; });
  const cancelled = await run({
    model: "claude-sonnet-5-5",
    clientFactory: () => {
      const client = tappedFactory((method, params, send) => {
        if (method !== "session/set_config_option") return send();
        const reply = send();
        client.cancel(params.sessionId);
        return reply.then(async (r) => { await done; return r; });
      });
      return client;
    },
  });
  assert.equal(cancelled.stopReason, "cancelled");
  returned();
  await new Promise((r) => setTimeout(r, 50));
  const bare = await run({});
  assert.equal(bare.effectiveModel, "gemini-3.8-flash");
});

// The model asked for is agy's current one, so no request is in flight for the cancel to fail.
test("a resume cancelled while its record is read leaves the record alone", async () => {
  const run = (args) => runDelegate({ spec: "do the thing", workspace: process.cwd(), resumeSessionId: "known-other", clientFactory: fakeFactory, ...args });
  await run({ model: "gemini-3.8-flash" });
  const cancelled = await run({
    model: "gemini-4-neon",
    onSessionReady: (sessionId, client) => client.cancel(sessionId),
  });
  assert.equal(cancelled.stopReason, "cancelled");
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await run({})).effectiveModel, "gemini-3.8-flash");
});

test("runDelegate rejects an unknown model before prompting and names agy's base ids", async () => {
  const calls = [];
  await assert.rejects(
    runDelegate({ spec: "task", model: "gemini-4-neon-high", workspace: process.cwd(), clientFactory: modelOptionsFactory(undefined, { calls }) }),
    (err) => {
      assert.equal(err.reason, "unknown-model");
      assert.match(err.message, /agy offers: gemini-4-neon, gemini-3\.8-flash, claude-sonnet-5-5, gemini-helium/);
      assert.match(err.message, /thinking level with effort/);
      // The id is assigned at session/new, before the config calls that raise this.
      assert.match(err.message, /Resume with resumeSessionId sess-models/);
      return true;
    }
  );
  assert.deepEqual(calls, []);
});

test("runDelegate skips the model round-trip when the session already runs that model", async () => {
  const calls = [];
  const out = await runDelegate({ spec: "task", model: "gemini-4-neon", workspace: process.cwd(), clientFactory: modelOptionsFactory(undefined, { calls }) });
  assert.deepEqual(calls.filter((c) => c[0] === "config"), []);
  assert.equal(out.effectiveModel, undefined);
  assert.deepEqual(out.effectiveEffort, { thought_level: "high" });
});

test("runDelegate switches model through the model config option", async () => {
  const calls = [];
  const out = await runDelegate({ spec: "task", model: "gemini-3.8-flash", workspace: process.cwd(), clientFactory: modelOptionsFactory(undefined, { calls }) });
  assert.deepEqual(calls.filter((c) => c[0] === "config"), [["config", "model", "gemini-3.8-flash"]]);
  assert.equal(out.effectiveModel, undefined, "silence means the request was honored");
});

test("runDelegate runs the default model when model is omitted, and names it as effectiveModel", async () => {
  const calls = [];
  const out = await runDelegate({ spec: "task", workspace: process.cwd(), clientFactory: modelOptionsFactory(undefined, { calls }) });
  assert.deepEqual(calls.filter((c) => c[0] === "config"), [["config", "model", "gemini-helium"]]);
  assert.equal(out.effectiveModel, "gemini-helium");
  assert.equal(out.protocolWarnings, undefined);
});

test("runDelegate runs agy's default model, with a warning, when the account does not offer the default", async () => {
  const calls = [];
  const models = Object.keys(AGY_LEVELS).filter((m) => m !== "gemini-helium");
  const out = await runDelegate({ spec: "task", workspace: process.cwd(), clientFactory: modelOptionsFactory(models, { calls }) });
  assert.deepEqual(calls.filter((c) => c[0] === "config"), []);
  assert.equal(out.effectiveModel, "gemini-4-neon");
  assert.ok(out.protocolWarnings?.some((w) => /gemini-helium, the default model, is not offered on this account, so agy's default \(gemini-4-neon\) ran/.test(w)), JSON.stringify(out.protocolWarnings));
});

test("runDelegate sends effort as thought_level and reports what agy echoes", async () => {
  const calls = [];
  const out = await runDelegate({ spec: "task", model: "gemini-3.8-flash", effort: "low", workspace: process.cwd(), clientFactory: modelOptionsFactory(undefined, { calls }) });
  assert.deepEqual(calls.filter((c) => c[0] === "config"), [["config", "model", "gemini-3.8-flash"], ["config", "thought_level", "low"]]);
  assert.deepEqual(out.effectiveEffort, { thought_level: "low" });
});

// Sonnet 5.5 on agy 1.5.13 offers no xhigh. The level is checked against the list the model
// switch echoed, so the refusal comes from the bridge before agy or a prompt is involved.
test("runDelegate rejects an effort the selected model does not offer, before prompting", async () => {
  const calls = [];
  await assert.rejects(
    runDelegate({ spec: "task", model: "claude-sonnet-5-5", effort: "xhigh", workspace: process.cwd(), clientFactory: modelOptionsFactory(undefined, { calls }) }),
    (err) => {
      assert.equal(err.reason, "invalid-effort");
      assert.match(err.message, /Accepted: \["low","medium","high"\]/);
      return true;
    }
  );
  assert.ok(!calls.some((c) => c[0] === "prompt"));
  assert.ok(!calls.some((c) => c[1] === "thought_level"));
});

for (const [label, configOptions, reason, message] of [
  ["reports no options", undefined, "effort-options-unavailable", /did not report a usable effort option list/],
  ["reports none that reads as effort", [{ id: "tone", options: [{ value: "dry" }] }], "invalid-effort", /no option the bridge recognizes as effort\. Advertised: \[\{"id":"tone","values":\["dry"\]\}\]/],
]) {
  test(`runDelegate rejects an effort when the model ${label}`, async () => {
    await assert.rejects(
      runDelegate({
        spec: "task", effort: "low", workspace: process.cwd(),
        clientFactory: () => Object.assign(stubClient(), { setConfigOption: async () => ({ configOptions }) }),
      }),
      (err) => { assert.equal(err.reason, reason); assert.match(err.message, message); return true; },
    );
  });
}

test("runDelegate sends no thinking level when effort is omitted", async () => {
  const calls = [];
  await runDelegate({ spec: "task", model: "gemini-3.8-flash", workspace: process.cwd(), clientFactory: modelOptionsFactory(undefined, { calls }) });
  assert.ok(!calls.some((c) => c[1] === "thought_level"));
});

test("runDelegate skips model validation when the session reports no model option", async () => {
  const out = await runDelegate({ spec: "task", model: "anything", workspace: process.cwd(), clientFactory: () => stubClient("sess-bare") });
  assert.equal(out.sessionId, "sess-bare");
});

const offering = (...modes) => ({ sessionModes: { availableModes: modes.map((id) => ({ id })) } });

for (const [mode, agyMode] of [["agent", "auto"], ["plan", "plan"], ["ask", "auto"]]) {
  test(`mode ${mode} sets agy mode ${agyMode}`, async () => {
    const calls = [];
    const make = modelOptionsFactory(undefined, { calls });
    await runDelegate({ spec: "the task", mode, workspace: process.cwd(), clientFactory: () => Object.assign(make(), offering("default", "accept-edits", "auto", "plan")) });
    assert.deepEqual(calls.find((c) => c[0] === "mode"), ["mode", agyMode]);
    const prompt = calls.find((c) => c[0] === "prompt")[1];
    if (mode === "ask") {
      assert.match(prompt, /^Answer the question below\. Do not edit files/);
      assert.ok(prompt.endsWith("\n\nthe task"));
    } else {
      assert.equal(prompt, "the task");
    }
  });
}

// The modes agy 1.6.7 lists for a session on an API key.
test("where agy offers no auto mode, agent and ask run in default, and plan in plan", async () => {
  const modeSent = async (mode) => {
    const calls = [];
    const make = modelOptionsFactory(undefined, { calls });
    await runDelegate({ spec: "the task", mode, workspace: process.cwd(), clientFactory: () => Object.assign(make(), offering("default", "accept-edits", "plan")) });
    return calls.find((c) => c[0] === "mode")[1];
  };
  assert.deepEqual([await modeSent("agent"), await modeSent("ask"), await modeSent("plan")], ["default", "default", "plan"]);
});

// Resume against the fake agy: a known id reopens at agy's defaults (issue #1460), so the bridge
// has to send the requested model, effort and mode again.
test("runDelegate resumes a known session and re-applies model, effort and mode", async () => {
  const sent = [];
  const factory = () => {
    const client = fakeFactory();
    for (const name of ["setConfigOption", "setMode"]) {
      const orig = client[name].bind(client);
      client[name] = async (...args) => { sent.push([name, ...args.slice(1)]); return orig(...args); };
    }
    return client;
  };
  const out = await runDelegate({
    spec: "continue", mode: "plan", resumeSessionId: "known-old", model: "gemini-3.8-flash", effort: "low",
    workspace: process.cwd(), clientFactory: factory,
  });
  assert.equal(out.sessionId, "known-old");
  assert.equal(out.resumed, true);
  assert.deepEqual(sent, [
    ["setConfigOption", "model", "gemini-3.8-flash"],
    ["setConfigOption", "thought_level", "low"],
    ["setMode", "plan"],
  ]);
  assert.deepEqual(out.effectiveEffort, { thought_level: "low" });
});

test("runDelegate starts fresh, with a warning, when agy has no such session", async () => {
  const out = await runDelegate({ spec: "task", resumeSessionId: "gone", workspace: process.cwd(), clientFactory: fakeFactory });
  assert.equal(out.sessionId, "sess-1");
  assert.equal(out.resumed, undefined);
  assert.ok(out.protocolWarnings.some((w) => w === "resuming gone failed, started a fresh session: agy has no session gone"));
});

// agy answers a missing id and a failed read with the same -32603, so the bridge checks the list:
// a session agy still has is never silently replaced by a fresh one.
for (const [label, listSessions] of [
  ["agy still lists the session", async () => ({ sessions: [{ sessionId: "old-id" }] })],
  ["the session list cannot be read", async () => { throw rpcError(-32603, "list failed"); }],
]) {
  test(`runDelegate fails rather than starting fresh when ${label}`, async () => {
    let newSessions = 0;
    const factory = () => {
      const client = stubClient("sess-fresh");
      client.newSession = async () => { newSessions++; return { sessionId: "sess-fresh" }; };
      client.resumeSession = async () => { throw Object.assign(rpcError(-32603, "Failed to read session old-id; retry, or load it with session/load"), { method: "session/resume" }); };
      client.listSessions = listSessions;
      return client;
    };
    await assert.rejects(
      () => runDelegate({ spec: "task", resumeSessionId: "old-id", workspace: process.cwd(), clientFactory: factory }),
      (err) => {
        assert.equal(err.reason, "resume-failed");
        assert.ok(err.message.includes("Failed to read session old-id; retry, or load it with session/load (session/resume JSON-RPC -32603)."), err.message);
        return true;
      }
    );
    assert.equal(newSessions, 0, "a failed resume must not silently spend a fresh session");
  });
}

test("a resume while agy is signed out fails as not-signed-in, not as a broken session", async () => {
  const clientFactory = () => {
    const client = stubClient();
    client.resumeSession = client.listSessions = async () => { throw rpcError(-32000, "Authentication required"); };
    return client;
  };
  await assert.rejects(runDelegate({ spec: "task", resumeSessionId: "old-id", workspace: process.cwd(), clientFactory }), (err) => {
    assert.equal(err.reason, "not-signed-in");
    assert.match(err.message, /run agy once in a terminal and sign in, then retry/);
    assert.doesNotMatch(err.message, /omit resumeSessionId/);
    return true;
  });
});

test("additional directories reach agy as absolute paths on a new session and a resume, and must exist", async () => {
  const sent = [];
  const clientFactory = (opts) => {
    const client = new AcpClient({ ...opts, spawnSpec: fakeFactory().spawnSpec });
    const start = client.start.bind(client);
    client.start = async () => {
      await start();
      const request = client.peer.request.bind(client.peer);
      client.peer.request = (method, params) => { if (/^session\/(new|resume)$/.test(method)) sent.push([method, params.additionalDirectories]); return request(method, params); };
    };
    return client;
  };
  const run = (extra) => runDelegate({ spec: "task", workspace: process.cwd(), clientFactory, ...extra });
  const { sessionId } = await run({ additionalDirectories: ["test", ""] });
  await run({ additionalDirectories: [tmpdir()], resumeSessionId: sessionId });
  await run({ additionalDirectories: [] });
  // The fake agent knows no earlier session, so the resume falls back to a new one.
  const other = [path.resolve(tmpdir())];
  assert.deepEqual(sent, [["session/new", [path.resolve("test")]], ["session/resume", other], ["session/new", other], ["session/new", undefined]]);
  await assert.rejects(run({ additionalDirectories: ["no-such-dir"] }), (err) => err.reason === "invalid-workspace" && /no-such-dir does not exist/.test(err.message));
  assert.equal(sent.length, 4);
});
