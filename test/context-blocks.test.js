import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chmodSync, mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { runDelegate, fakeFactory, promptTextFactory } from "./fixtures/delegate-helpers.js";

test("runDelegate sends only a text block when no contextFiles are given", async () => {
  const track = {};
  await runDelegate({ spec: "do it", mode: "agent", workspace: process.cwd(), clientFactory: promptTextFactory(track) });
  assert.deepEqual(track.blocks, [{ type: "text", text: "do it" }]);
});

test("a contextFile named as Git Bash writes it is found", { skip: process.platform !== "win32" && "Windows drives" }, async () => {
  const track = {};
  const file = path.resolve("package.json");
  const out = await runDelegate({ spec: "x", workspace: process.cwd(), contextFiles: [`/${file[0].toLowerCase()}${file.slice(2).replaceAll("\\", "/")}`], clientFactory: promptTextFactory(track) });
  assert.equal(track.blocks[1]?.name, "package.json");
  assert.equal(out.protocolWarnings, undefined);
});

test("runDelegate attaches contextFiles as resource_link blocks", async () => {
  const track = {};
  const out = await runDelegate({
    spec: "review these",
    mode: "agent",
    workspace: process.cwd(),
    contextFiles: ["package.json", path.join(process.cwd(), "src", "delegate.js")],
    clientFactory: promptTextFactory(track),
  });
  assert.equal(track.blocks[0].type, "text");
  const links = track.blocks.slice(1);
  assert.equal(links.length, 2);
  assert.deepEqual(links.map((l) => l.type), ["resource_link", "resource_link"]);
  assert.deepEqual(links.map((l) => l.name), ["package.json", "delegate.js"]);
  // Relative entries resolve against workspace, and both arrive as absolute file:// URIs.
  assert.ok(links.every((l) => l.uri.startsWith("file:///")), JSON.stringify(links));
  assert.match(links[0].uri, /\/package\.json$/);
  assert.equal(out.protocolWarnings, undefined);
});

test("runDelegate deduplicates contextFiles that resolve to the same path", async () => {
  const track = {};
  const abs = path.join(process.cwd(), "package.json");
  const out = await runDelegate({
    spec: "review these",
    mode: "agent",
    workspace: process.cwd(),
    contextFiles: ["package.json", "package.json", "./package.json", abs],
    clientFactory: promptTextFactory(track),
  });
  const links = track.blocks.slice(1);
  assert.equal(links.length, 1, "equivalent entries collapse to one link");
  assert.match(links[0].uri, /\/package\.json$/);
  assert.equal(out.protocolWarnings, undefined);
});

test("runDelegate deduplicates contextFiles that differ only by case", {
  skip: process.platform === "win32" ? false : "case-insensitive fs",
}, async () => {
  const track = {};
  const out = await runDelegate({
    spec: "review these",
    mode: "agent",
    workspace: process.cwd(),
    contextFiles: ["package.json", "PACKAGE.JSON"],
    clientFactory: promptTextFactory(track),
  });
  const links = track.blocks.slice(1);
  assert.equal(links.length, 1, "Win32 case variants must collapse to one link");
  assert.match(links[0].uri, /package\.json$/i);
  assert.equal(out.protocolWarnings, undefined);
});

test("runDelegate reports a missing contextFile instead of linking or failing", async () => {
  const track = {};
  const out = await runDelegate({
    spec: "review these",
    mode: "agent",
    workspace: process.cwd(),
    contextFiles: ["package.json", "no-such-file-here.txt"],
    clientFactory: promptTextFactory(track),
  });
  assert.equal(out.stopReason, undefined);
  assert.equal(track.blocks.length, 2, "the missing file must not be linked");
  assert.ok(out.protocolWarnings.some((w) => /contextFile skipped: 1 not found under .* — no-such-file-here\.txt/.test(w)));
});

// One warning for the whole batch, not one each: a wrong workspace misses every attachment at
// once, and a line apiece would repeat the same root for a single root cause.
test("runDelegate groups every missing contextFile into one warning", async () => {
  const track = {};
  const missing = Array.from({ length: 20 }, (_, i) => `missing-${String(i + 1).padStart(2, "0")}.js`);
  const out = await runDelegate({
    spec: "review these",
    mode: "agent",
    workspace: process.cwd(),
    contextFiles: ["package.json", ...missing],
    clientFactory: promptTextFactory(track),
  });
  assert.equal(track.blocks.length, 2, "only the real file is linked");
  assert.equal(out.protocolWarnings.length, 1, "20 missing files produce one warning, not 20");
  const [warning] = out.protocolWarnings;
  assert.match(warning, /^contextFiles skipped: 20 not found under /);
  for (const name of missing) assert.ok(warning.includes(name), `${name} is named`);
  // The workspace root is the diagnostic — stated once, not once per file.
  assert.equal(warning.split(process.cwd()).length - 1, 1, "the root appears exactly once");
});

test("runDelegate skips a contextFile that is a directory", async () => {
  const track = {};
  const out = await runDelegate({
    spec: "review these",
    mode: "agent",
    workspace: process.cwd(),
    contextFiles: ["src"],
    clientFactory: promptTextFactory(track),
  });
  assert.equal(track.blocks.length, 1);
  assert.ok(out.protocolWarnings.some((w) => /contextFile src skipped: not a file/.test(w)));
});

// Smallest valid PNG bytes; only the extension and the capability gate are under test.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function imageCapableFactory(track, { image = true } = {}) {
  return () => {
    const client = fakeFactory();
    const origInit = client.initialize.bind(client);
    client.initialize = async () => {
      const res = await origInit();
      client.agentCapabilities = { promptCapabilities: { image } };
      return res;
    };
    const origPrompt = client.prompt.bind(client);
    client.prompt = async (sessionId, blocks) => {
      track.blocks = blocks;
      return origPrompt(sessionId, blocks);
    };
    return client;
  };
}

test("runDelegate sends an image contextFile inline when the agent accepts images", async () => {
  const imgPath = path.join(tmpdir(), `delegate-img-${process.pid}.png`);
  writeFileSync(imgPath, TINY_PNG);
  const track = {};
  try {
    const out = await runDelegate({
      spec: "look at this", mode: "agent", workspace: process.cwd(),
      contextFiles: [imgPath], clientFactory: imageCapableFactory(track),
    });
    assert.equal(track.blocks.length, 2);
    assert.equal(track.blocks[1].type, "image");
    assert.equal(track.blocks[1].mimeType, "image/png");
    assert.equal(track.blocks[1].data, TINY_PNG.toString("base64"));
    assert.equal(out.protocolWarnings, undefined);
  } finally {
    try { unlinkSync(imgPath); } catch {}
  }
});

test("runDelegate skips an image over 5 MB and says so", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-image-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const image = path.join(dir, "big.png");
  writeFileSync(image, Buffer.alloc(5 * 1024 * 1024 + 1));
  const track = {};
  const out = await runDelegate({ spec: "look", workspace: process.cwd(), contextFiles: [image], clientFactory: imageCapableFactory(track) });
  assert.equal(track.blocks.length, 1);
  assert.match(out.protocolWarnings.join(" "), /big\.png skipped: 5120KB exceeds the 5MB image limit/);
});

test("an image agy would refuse the prompt over is sent as the type it is, or skipped with a warning", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-image-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const large = Buffer.concat([TINY_PNG, Buffer.alloc(4.5 * 1024 * 1024)]);
  const files = { "photo.png": Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]), "empty.png": Buffer.alloc(0), "page.png": "<html></html>" };
  for (let n = 1; n <= 7; n++) files[`large${n}.png`] = large;
  for (const [name, bytes] of Object.entries(files)) writeFileSync(path.join(dir, name), bytes);
  const track = {};
  const out = await runDelegate({ spec: "look", workspace: dir, contextFiles: Object.keys(files), clientFactory: imageCapableFactory(track) });
  assert.deepEqual(track.blocks.slice(1).map(({ mimeType }) => mimeType), ["image/jpeg", ...Array(6).fill("image/png")]);
  assert.deepEqual(out.protocolWarnings, [
    "contextFile empty.png skipped: it holds no PNG, JPEG, GIF or WebP image",
    "contextFile page.png skipped: it holds no PNG, JPEG, GIF or WebP image",
    "contextFile large7.png skipped: agy takes 30MB of images in one prompt",
  ]);
});

test("runDelegate skips an unreadable image and continues with the remaining attachments", {
  skip: process.platform !== "win32" && process.getuid?.() === 0 ? "root bypasses file permissions" : false,
}, async () => {
  const imgPath = path.join(tmpdir(), `delegate-img-unreadable-${process.pid}.png`);
  writeFileSync(imgPath, TINY_PNG);
  let locker;
  let closed;
  const track = {};
  try {
    if (process.platform === "win32") {
      const script = fileURLToPath(new URL("./fixtures/lock-file.ps1", import.meta.url));
      // -File obeys the execution policy, and a default Windows client policy (Restricted) blocks
      // every script.
      locker = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, imgPath], {
        stdio: ["pipe", "pipe", "pipe"], windowsHide: true, timeout: 10000,
      });
      closed = new Promise((resolve) => locker.once("close", resolve));
      await new Promise((resolve, reject) => {
        let stdout = "", stderr = "";
        locker.stdout.on("data", (chunk) => {
          stdout += chunk;
          if (stdout.includes("locked")) resolve();
        });
        locker.stderr.on("data", (chunk) => { stderr += chunk; });
        locker.once("error", reject);
        locker.once("exit", (code) => reject(new Error(`file locker exited ${code}: ${stderr}`)));
      });
    } else {
      chmodSync(imgPath, 0);
    }
    const out = await runDelegate({
      spec: "look at this", workspace: process.cwd(), contextFiles: [imgPath, "package.json"],
      clientFactory: imageCapableFactory(track), hardCapMs: 5000,
    });
    assert.equal(out.result, "done");
    assert.deepEqual(track.blocks.map((block) => block.type), ["text", "resource_link"]);
    assert.equal(track.blocks[1].name, "package.json");
    assert.equal(out.protocolWarnings.length, 1);
    assert.match(out.protocolWarnings[0], /contextFile .* skipped: could not read image/);
  } finally {
    if (locker) {
      locker.stdin.end("\n");
      await closed;
    } else {
      chmodSync(imgPath, 0o600);
    }
    unlinkSync(imgPath);
  }
});

test("runDelegate skips an image when the agent does not advertise image prompts", async () => {
  const imgPath = path.join(tmpdir(), `delegate-img-nocap-${process.pid}.png`);
  writeFileSync(imgPath, TINY_PNG);
  const track = {};
  try {
    const out = await runDelegate({
      spec: "look at this", mode: "agent", workspace: process.cwd(),
      contextFiles: [imgPath], clientFactory: imageCapableFactory(track, { image: false }),
    });
    // Silently sending it would vanish without error, so it must be dropped and reported.
    assert.equal(track.blocks.length, 1);
    assert.ok(out.protocolWarnings.some((w) => /does not accept image prompts/.test(w)));
  } finally {
    try { unlinkSync(imgPath); } catch {}
  }
});
