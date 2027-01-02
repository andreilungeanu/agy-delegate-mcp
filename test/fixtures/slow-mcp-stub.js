// A fake agy with one MCP server, in the state argv[2] until argv[3] ms have passed, then ready. Asked for it
// more than argv[4] times, it stops replying. It answers with the state the prompt found. Log lines, route and replies as agy 1.6.7 has them.
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";

const [first, readyMs, maxReplies = "Infinity"] = process.argv.slice(2);
let asked = 0;
const startedAt = Date.now();
const state = () => `MCP_SERVER_STATUS_${Date.now() - startedAt < Number(readyMs) ? first : "READY"}`;

const server = http.createServer((req, res) => {
  if (++asked > Number(maxReplies)) return;
  const allowed = req.headers["x-antigravity-csrf-token"] === process.env.ANTIGRAVITY_SERVER_CSRF_TOKEN;
  const known = req.url === "/exa.language_server_pb.LanguageServerService/GetMcpServerStates";
  res.writeHead(!known ? 404 : allowed ? 200 : 401, { "content-type": "application/json" });
  res.end(JSON.stringify(known && allowed ? { states: [{ spec: { serverName: "zoo" }, status: state() }] } : { code: "unauthenticated" }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
const dir = path.join(homedir(), ".gemini", "antigravity-cli", "log");
mkdirSync(dir, { recursive: true });
const log = (date, p) => writeFileSync(path.join(dir, `acp-server-${date}-${process.pid}.log`),
  `I0102 01:54:17.289908      43 server.go:1902] Language server listening on random port at ${p} for HTTP\n`);
log("20270102_015417", port);
log("20261121_205010", 9);

const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
const input = readline.createInterface({ input: process.stdin });
input.on("close", () => process.exit(0));
input.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "session/prompt") {
    out({ method: "session/update", params: { sessionId: "sess-mcp", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: state() } } } });
  }
  const results = { initialize: { protocolVersion: 1, agentCapabilities: {} }, "session/new": { sessionId: "sess-mcp" }, "session/prompt": { stopReason: "end_turn" } };
  out({ id: m.id, result: results[m.method] ?? {} });
});
