import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import path from "node:path";
import { listSessions } from "../src/list-sessions.js";
import { runDoctor } from "../src/doctor.js";
import { runDelegate, stubClient } from "./fixtures/delegate-helpers.js";

test("a workspace and additional directories named as Git Bash writes them are found", { skip: process.platform !== "win32" && "Windows drives" }, async () => {
  const gitBash = (dir) => `/${dir[0]}${dir.slice(2).replaceAll("\\", "/")}`;
  const cwd = process.cwd(), extra = path.resolve("test");
  let opened;
  const clientFactory = ({ additionalDirectories } = {}) => {
    const client = stubClient();
    client.newSession = async (dir) => { opened = [dir, ...additionalDirectories].map((d) => path.resolve(d)); return { sessionId: "sess" }; };
    return client;
  };
  await runDelegate({ spec: "task", workspace: gitBash(cwd), additionalDirectories: [gitBash(extra)], clientFactory });
  assert.deepEqual(opened, [cwd, extra]);
  assert.equal((await listSessions({ workspace: gitBash(cwd), clientFactory })).workspace, cwd);
  const spawnSpec = { command: process.execPath, args: [], options: {} };
  assert.equal((await runDoctor({ workspace: gitBash(cwd), spawnSpec, readLatest: async () => null })).workspace.exists, true);
});
