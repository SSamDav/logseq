import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * One-time upload slots for asset bytes that are too large to travel through
 * the MCP caller's context (e.g. an 8-minute podcast MP3 or a scanned PDF).
 *
 * Flow: `begin_asset_upload` creates a slot and returns an unguessable URL; the
 * caller PUTs the raw bytes to `PUT /asset-upload/<token>` (a plain curl from
 * the machine that holds the file); then `upload_asset` with `upload_token`
 * hands the stored file to `logseq upsert asset --path` and deletes it.
 */
export class UploadStore {
  constructor({ dir, ttlMs = 15 * 60 * 1000, maxBytes = 256 * 1024 * 1024 } = {}) {
    this.dir = dir ?? path.join(os.tmpdir(), "logseq-asset-uploads");
    this.ttlMs = ttlMs;
    this.maxBytes = maxBytes;
    this.slots = new Map();
    this.timer = setInterval(() => this.sweep(), 60_000);
    this.timer.unref?.();
  }

  create(filename) {
    const token = crypto.randomBytes(24).toString("hex");
    const slotDir = path.join(this.dir, token);
    fs.mkdirSync(slotDir, { recursive: true });
    const slot = {
      token,
      filename,
      slotDir,
      filePath: path.join(slotDir, filename),
      expiresAt: Date.now() + this.ttlMs,
      state: "pending",
    };
    this.slots.set(token, slot);
    return { token, expiresAt: slot.expiresAt, expiresInSeconds: Math.round(this.ttlMs / 1000) };
  }

  require(token) {
    const slot = this.slots.get(token);
    if (!slot) throw Object.assign(new Error("unknown upload token"), { status: 404 });
    if (Date.now() > slot.expiresAt) {
      this.discard(token);
      throw Object.assign(new Error("upload slot expired"), { status: 410 });
    }
    return slot;
  }

  /** Stream the request body into the slot's file. Returns size and sha256. */
  async receive(token, body) {
    const slot = this.require(token);
    if (slot.state !== "pending") {
      throw Object.assign(new Error("upload slot already used"), { status: 409 });
    }
    const hash = crypto.createHash("sha256");
    const out = fs.createWriteStream(slot.filePath);
    let size = 0;
    try {
      for await (const chunk of body) {
        size += chunk.length;
        if (size > this.maxBytes) {
          throw Object.assign(new Error(`upload larger than ${this.maxBytes} bytes`), { status: 413 });
        }
        hash.update(chunk);
        if (!out.write(chunk)) await new Promise((resolve) => out.once("drain", resolve));
      }
      await new Promise((resolve, reject) => out.end((error) => (error ? reject(error) : resolve())));
    } catch (error) {
      out.destroy();
      fs.rmSync(slot.filePath, { force: true });
      throw error;
    }
    if (size === 0) {
      fs.rmSync(slot.filePath, { force: true });
      throw Object.assign(new Error("upload body is empty"), { status: 400 });
    }
    slot.bytes = size;
    slot.sha256 = hash.digest("hex");
    slot.state = "uploaded";
    return { bytes: slot.bytes, sha256: slot.sha256 };
  }

  /** Claim an uploaded slot for the upsert. The file stays until discard(). */
  take(token) {
    const slot = this.require(token);
    if (slot.state !== "uploaded") {
      throw Object.assign(new Error("upload token has no bytes yet"), { status: 409 });
    }
    slot.state = "claimed";
    slot.claimedAt = Date.now();
    return { filePath: slot.filePath, slotDir: slot.slotDir, filename: slot.filename, bytes: slot.bytes };
  }

  discard(token) {
    const slot = this.slots.get(token);
    if (!slot) return;
    fs.rmSync(slot.slotDir, { recursive: true, force: true });
    this.slots.delete(token);
  }

  sweep() {
    const now = Date.now();
    for (const [token, slot] of this.slots) {
      if (now > slot.expiresAt || (slot.state === "claimed" && now > slot.claimedAt + this.ttlMs)) {
        this.discard(token);
      }
    }
  }

  close() {
    clearInterval(this.timer);
  }
}
