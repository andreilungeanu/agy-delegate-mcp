import process from "node:process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { statSync, realpathSync } from "node:fs";
// Async: a sync read on the server's one thread stalls every other delegation.
import { readFile } from "node:fs/promises";

const IMAGE_NAME = /\.(?:png|jpe?g|gif|webp)$/i;
// Base64 inflates by a third and every byte lands in the prompt, unlike a link.
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
// agy refuses the whole prompt over more image data than this, over an image with none, and over one whose
// bytes are not of the type it is sent as (measured, agy 1.6.7).
const MAX_IMAGES_BYTES = 30 * 1024 * 1024;

/** @param {Buffer} bytes */
function imageType(bytes) {
  const head = bytes.toString("latin1", 0, 12);
  if (head.startsWith("\x89PNG")) return "image/png";
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (head.startsWith("GIF8")) return "image/gif";
  return /^RIFF.{4}WEBP$/s.test(head) ? "image/webp" : undefined;
}

// A resource_link passes a path, so the agent spends prompt space only on what it opens; images
// have no link form and go inline (both measured on agy 1.5.13, links outside the workspace too).
// Images are gated on the advertised capability, since an agent may drop an unsupported block
// silently, and every skip is reported.
export async function buildContextBlocks(contextFiles, workspace, client, warnings) {
  const blocks = [];
  let imageBytes = 0;
  // A glob plus an explicit path can resolve to one file; sending it twice wastes prompt space.
  const seen = new Set();
  // Grouped: a wrong workspace misses every attachment at once. Other skips are reported per entry.
  const notFound = [];
  const root = path.resolve(workspace || process.cwd());
  const identKey = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  for (const entry of contextFiles || []) {
    if (typeof entry !== "string" || !entry.trim()) continue;
    // Git Bash writes C:/x as /c/x, which Windows takes for a folder c on the workspace's drive.
    const named = process.platform === "win32" ? entry.replace(/^\/([a-z])(?=\/)/i, "$1:") : entry;
    const abs = path.resolve(workspace || process.cwd(), named);
    let canonical;
    try {
      canonical = realpathSync(abs);
    } catch {
      const missKey = identKey(abs);
      if (seen.has(missKey)) continue;
      seen.add(missKey);
      notFound.push(entry);
      continue;
    }
    const key = identKey(canonical);
    if (seen.has(key)) continue;
    seen.add(key);
    let stat;
    try {
      stat = statSync(canonical);
    } catch {
      notFound.push(entry);
      continue;
    }
    if (!stat.isFile()) {
      warnings.push(`contextFile ${entry} skipped: not a file`);
      continue;
    }
    if (IMAGE_NAME.test(canonical)) {
      if (!client?.agentCapabilities?.promptCapabilities?.image) {
        warnings.push(`contextFile ${entry} skipped: this agent does not accept image prompts`);
        continue;
      }
      if (stat.size > MAX_IMAGE_BYTES) {
        warnings.push(`contextFile ${entry} skipped: ${Math.round(stat.size / 1024)}KB exceeds the ${MAX_IMAGE_BYTES / 1024 / 1024}MB image limit`);
        continue;
      }
      let bytes;
      try {
        bytes = await readFile(canonical);
      } catch (err) {
        warnings.push(`contextFile ${entry} skipped: could not read image (${err?.code || "read failed"})`);
        continue;
      }
      const mimeType = imageType(bytes);
      if (!mimeType) {
        warnings.push(`contextFile ${entry} skipped: it holds no PNG, JPEG, GIF or WebP image`);
      } else if (imageBytes + bytes.length > MAX_IMAGES_BYTES) {
        warnings.push(`contextFile ${entry} skipped: agy takes ${MAX_IMAGES_BYTES / 1024 / 1024}MB of images in one prompt`);
      } else {
        imageBytes += bytes.length;
        blocks.push({ type: "image", mimeType, data: bytes.toString("base64") });
      }
      continue;
    }
    blocks.push({ type: "resource_link", uri: pathToFileURL(canonical).href, name: path.basename(canonical) });
  }
  if (notFound.length) {
    warnings.push(
      `contextFile${notFound.length > 1 ? "s" : ""} skipped: ${notFound.length} not found under ${root}`
      + ` — ${notFound.join(", ")}`
    );
  }
  return blocks;
}
