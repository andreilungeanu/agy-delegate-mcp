import process from "node:process";
import { fileURLToPath } from "node:url";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { AcpClient } from "../../src/acp-client.js";
import { buildServer } from "../../src/server.js";

// Every tool returns its payload as one compact JSON text block and no structuredContent, so
// every assertion on their fields goes through here.
export const payload = (res) => JSON.parse(res.content[0].text);

// Real AcpClient over a stub subprocess, so force-kill exercises the actual treeKill path.
export function stubClientFactory(stubFile, registry) {
  return ({ ask, approvals, onAnswer } = {}) => new AcpClient({
    ask, approvals, onAnswer,
    spawnSpec: {
      command: process.execPath,
      args: [fileURLToPath(new URL(`./${stubFile}`, import.meta.url))],
      options: { shell: false },
    },
    registry,
  });
}

// Through serveStdio, the production entry, in each MCP era it serves: a 2025-era host opens with
// initialize; a 2026-07-28 one sends its identity and capabilities with every request.
export const ERAS = [["2025", undefined], ["2026-07-28", { mode: { pin: "2026-07-28" } }]];
export async function connectEra(versionNegotiation, serverOpts) {
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const served = serveStdio(({ era }) => buildServer({ ...serverOpts, era }), { transport: serverTransport });
  const client = new Client(
    { name: "era-host", version: "3" },
    { capabilities: { elicitation: { form: {} } }, ...(versionNegotiation ? { versionNegotiation } : {}) }
  );
  await client.connect(clientTransport);
  return { client, close: async () => { await client.close(); await served.close(); } };
}
