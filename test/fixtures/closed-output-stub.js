// Opens a session, then closes its stdout halfway through the turn and stays running.
import { closeSync } from "node:fs";
import readline from "node:readline";

const out = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (m.method === "session/new") return out({ id: m.id, result: { sessionId: "sess-closed", configOptions: [] } });
  if (m.method !== "session/prompt") return m.id !== undefined && out({ id: m.id, result: {} });
  process.stderr.write("writer-crashed\n");
  out({ method: "session/update", params: { sessionId: "sess-closed", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "half" } } } });
  closeSync(1);
});
setInterval(() => {}, 1000);
