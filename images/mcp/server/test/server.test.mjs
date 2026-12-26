import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeBin = path.join(here, "fake-logseq.mjs");
const port = 18000 + Math.floor(Math.random() * 1000);
const baseUrl = `http://127.0.0.1:${port}`;
let home;
let child;
let stdout = "";

function readState() {
  return JSON.parse(fs.readFileSync(path.join(home, "fake", "state.json"), "utf8"));
}

async function waitForServer() {
  for (let i = 0; i < 100; i += 1) {
    try {
      await fetch(`${baseUrl}/health`);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error("server did not start");
}

async function withClient(fn, headers = {}) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: Object.keys(headers).length ? { headers } : undefined,
    }),
  );
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  return { isError: Boolean(result.isError), data: JSON.parse(result.content[0].text) };
}

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "logseq-mcp-test-"));
  fs.mkdirSync(path.join(home, "fake"));
  fs.chmodSync(fakeBin, 0o755);
  child = spawn(process.execPath, [path.join(here, "..", "src", "main.mjs")], {
    env: {
      ...process.env,
      HOME: home,
      LOGSEQ_BIN: fakeBin,
      FAKE_LOGSEQ_STATE: path.join(home, "fake"),
      MCP_PORT: String(port),
      LOGSEQ_SYNC_URL: "http://logseq-sync:8787/",
      LOGSEQ_USERNAME: "me@example.com",
      LOGSEQ_PASSWORD: "-starts-with-dash",
      LOGSEQ_E2EE_PASSWORD: "secret",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  await waitForServer();
});

after(() => {
  child.kill("SIGKILL");
  fs.rmSync(home, { recursive: true, force: true });
});

test("logs in on startup with password flags that start with a dash", () => {
  const login = readState().calls.find((args) => args[0] === "login");
  assert.deepEqual(login, [
    "login",
    "--username=me@example.com",
    "--password=-starts-with-dash",
    "--output",
    "json",
  ]);
});

test("lists the expected tools", async () => {
  await withClient(async (client) => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    for (const name of ["list_remote_graphs", "open_graph", "show", "insert_blocks", "logseq_cli"]) {
      assert.ok(names.includes(name), `missing tool ${name}`);
    }
  });
});

test("list_remote_graphs works before any graph is downloaded", async () => {
  await withClient(async (client) => {
    const result = await call(client, "list_remote_graphs");
    assert.equal(result.isError, false);
    assert.equal(result.data.graphs[0]["graph-name"], "notes");
    const local = await call(client, "list_local_graphs");
    assert.deepEqual(local.data, []);
  });
});

test("graph tools require open_graph first", async () => {
  await withClient(async (client) => {
    const result = await call(client, "show", { graph: "notes", page: "Home" });
    assert.equal(result.isError, true);
    assert.equal(result.data.error.code, "graph-not-open");
  });
});

test("open_graph downloads, starts sync with the e2ee password and persists state", async () => {
  await withClient(async (client) => {
    const result = await call(client, "open_graph", { graph: "notes" });
    assert.deepEqual(result.data, { graph: "notes", state: "ready" });

    const calls = readState().calls.map((args) => args.slice(0, 2).join(" "));
    assert.ok(calls.includes("sync download"));
    const start = readState().calls.find((args) => args[0] === "sync" && args[1] === "start");
    assert.ok(start.includes("--e2ee-password=secret"));

    const saved = JSON.parse(fs.readFileSync(path.join(home, "logseq-mcp", "state.json"), "utf8"));
    assert.deepEqual(saved.graphs, ["notes"]);

    const graphs = await call(client, "list_local_graphs");
    assert.equal(graphs.data[0].wsState, "open");
  });
});

test("insert_blocks passes markdown starting with a dash as a single option", async () => {
  await withClient(async (client) => {
    const result = await call(client, "insert_blocks", {
      graph: "notes",
      markdown: "- Parent\n  - Child",
      target_page: "Home",
      update_tags: ["AI", "Note \"quoted\""],
    });
    assert.equal(result.isError, false);
    assert.deepEqual(result.data.argv, [
      "upsert",
      "block",
      "--blocks=- Parent\n  - Child",
      "--target-page=Home",
      '--update-tags=["AI" "Note \\"quoted\\""]',
      "--graph=notes",
      "--output",
      "json",
    ]);
  });
});

test("insert_blocks rejects unknown parameters instead of writing to the journal", async () => {
  await withClient(async (client) => {
    const callsBefore = readState().calls.length;
    const result = await client.callTool({
      name: "insert_blocks",
      arguments: { graph: "notes", markdown: "- x", page: "Deep Equilibrium Models" },
    });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /page/);
    assert.equal(readState().calls.length, callsBefore);
  });
});

test("open_graph reports CLI errors", async () => {
  await withClient(async (client) => {
    const result = await call(client, "open_graph", { graph: "missing" });
    assert.equal(result.isError, true);
    assert.equal(result.data.error.code, "remote-graph-not-found");
  });
});

test("upload_asset decodes base64 into a temp file, hands it to upsert asset and cleans up", async () => {
  await withClient(async (client) => {
    const fileBytes = Buffer.from("%PDF-1.4 fake pdf bytes");
    const result = await call(client, "upload_asset", {
      graph: "notes",
      filename: "paper.pdf",
      content_base64: `data:application/pdf;base64,${fileBytes.toString("base64")}`,
      target_page: "Home",
      title: "The paper",
    });
    assert.equal(result.isError, false);
    const argv = result.data.argv;
    assert.equal(argv[0], "upsert");
    assert.equal(argv[1], "asset");
    const pathArg = argv.find((a) => a.startsWith("--path=")).slice("--path=".length);
    assert.match(pathArg, /paper\.pdf$/);
    assert.ok(argv.includes("--content=The paper"));
    assert.ok(argv.includes("--target-page=Home"));
    const sent = readState().assets.at(-1);
    assert.equal(sent.bytes, fileBytes.length);
    assert.equal(sent.content, "The paper");
    assert.equal(fs.existsSync(pathArg), false, "temp file should be removed after the CLI call");
  });
});

test("upload_asset reads source_path and rejects a missing file", async () => {
  const source = path.join(home, "podcast.mp3");
  fs.writeFileSync(source, Buffer.alloc(1024, 7));
  await withClient(async (client) => {
    const result = await call(client, "upload_asset", {
      graph: "notes",
      filename: "podcast.mp3",
      source_path: source,
      target_id: 42,
    });
    assert.equal(result.isError, false);
    const argv = result.data.argv;
    assert.ok(argv.includes(`--path=${source}`));
    assert.ok(argv.includes("--content=podcast.mp3"));
    assert.ok(argv.includes("--target-id=42"));
    assert.equal(readState().assets.at(-1).bytes, 1024);

    const missing = await call(client, "upload_asset", {
      graph: "notes",
      filename: "podcast.mp3",
      source_path: path.join(home, "nope.mp3"),
    });
    assert.equal(missing.isError, true);
    assert.equal(missing.data.error.code, "invalid-arguments");

    const noBytes = await call(client, "upload_asset", { graph: "notes", filename: "x.mp3" });
    assert.equal(noBytes.isError, true);
  });
});

test("upload_url mirrors the address the MCP call came in on (proxy headers win over MCP_PUBLIC_URL)", async () => {
  await withClient(
    async (client) => {
      const begin = await call(client, "begin_asset_upload", { filename: "episode.mp3" });
      assert.equal(
        begin.data.upload_url,
        `https://logseq.example.org/asset-upload/${begin.data.upload_token}`,
      );
      assert.match(begin.data.curl, /'https:\/\/logseq\.example\.org\/asset-upload\//);
    },
    { "x-forwarded-proto": "https", "x-forwarded-host": "logseq.example.org" },
  );
});

test("begin_asset_upload + curl PUT + upload_asset(upload_token) moves large bytes without base64", async () => {
  await withClient(async (client) => {
    const begin = await call(client, "begin_asset_upload", { filename: "episode.mp3" });
    assert.equal(begin.isError, false);
    assert.match(begin.data.upload_token, /^[a-f0-9]{48}$/);
    assert.equal(begin.data.upload_url, `${baseUrl}/asset-upload/${begin.data.upload_token}`);
    assert.match(begin.data.curl, /curl -sS -X PUT --data-binary @episode\.mp3/);

    const bytes = Buffer.alloc(300_000, 9);
    const put = await fetch(`${baseUrl}/asset-upload/${begin.data.upload_token}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body: bytes,
    });
    assert.equal(put.status, 200);
    const putBody = await put.json();
    assert.equal(putBody.bytes, bytes.length);
    assert.equal(putBody.sha256, createHash("sha256").update(bytes).digest("hex"));

    const result = await call(client, "upload_asset", {
      graph: "notes",
      filename: "episode.mp3",
      upload_token: begin.data.upload_token,
      target_page: "Podcasts",
    });
    assert.equal(result.isError, false);
    const argv = result.data.argv;
    const pathArg = argv.find((a) => a.startsWith("--path=")).slice("--path=".length);
    assert.match(pathArg, /episode\.mp3$/);
    assert.ok(argv.includes("--content=episode.mp3"));
    assert.ok(argv.includes("--target-page=Podcasts"));
    const sent = readState().assets.at(-1);
    assert.equal(sent.bytes, bytes.length);
    assert.equal(fs.existsSync(pathArg), false, "uploaded temp file should be removed after the CLI call");

    // single use: the slot is gone after upload_asset consumed it
    const reuse = await fetch(`${baseUrl}/asset-upload/${begin.data.upload_token}`, { method: "PUT", body: bytes });
    assert.equal(reuse.status, 404);
    const again = await call(client, "upload_asset", {
      graph: "notes",
      filename: "episode.mp3",
      upload_token: begin.data.upload_token,
    });
    assert.equal(again.isError, true);
    assert.equal(again.data.error.code, "invalid-arguments");

    // unknown token on the endpoint
    const unknown = await fetch(`${baseUrl}/asset-upload/${"0".repeat(48)}`, { method: "PUT", body: bytes });
    assert.equal(unknown.status, 404);
    // wrong method
    const wrongMethod = await fetch(`${baseUrl}/asset-upload/${"0".repeat(48)}`, { method: "GET" });
    assert.equal(wrongMethod.status, 405);
  });
});

test("upload_asset downloads a url and rejects a failing one", async () => {
  const payload = Buffer.from("fake audio bytes from a url");
  const source = createServer((req, res) => {
    if (req.url !== "/episode.mp3") {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "audio/mpeg" });
    res.end(payload);
  });
  await new Promise((resolve) => source.listen(0, "127.0.0.1", resolve));
  const { port: sourcePort } = source.address();
  try {
    await withClient(async (client) => {
      const result = await call(client, "upload_asset", {
        graph: "notes",
        filename: "from-url.mp3",
        url: `http://127.0.0.1:${sourcePort}/episode.mp3`,
        target_page: "Podcasts",
      });
      assert.equal(result.isError, false);
      const pathArg = result.data.argv.find((a) => a.startsWith("--path=")).slice("--path=".length);
      assert.match(pathArg, /from-url\.mp3$/);
      assert.equal(readState().assets.at(-1).bytes, payload.length);
      assert.equal(fs.existsSync(pathArg), false);

      const bad = await call(client, "upload_asset", {
        graph: "notes",
        filename: "x.mp3",
        url: `http://127.0.0.1:${sourcePort}/missing`,
      });
      assert.equal(bad.isError, true);
      assert.equal(bad.data.error.code, "invalid-arguments");
    });
  } finally {
    await new Promise((resolve) => source.close(resolve));
  }
});

test("logseq_cli blocks server-managed commands", async () => {
  await withClient(async (client) => {
    const result = await call(client, "logseq_cli", { args: ["logout"] });
    assert.equal(result.isError, true);
    assert.equal(result.data.error.code, "invalid-arguments");
  });
});

test("health reports open graphs", async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, graphs: [{ graph: "notes", state: "open" }] });
});

test("logs tool errors without arguments", async () => {
  await withClient(async (client) => {
    await call(client, "search", { graph: "other", text: "private note" });
  });
  const line = stdout.split("\n").find((l) => l.includes('"tool-error"') && l.includes('"other"'));
  assert.ok(line, "tool-error not logged");
  const entry = JSON.parse(line);
  assert.equal(entry.tool, "search");
  assert.equal(entry.code, "graph-not-open");
  assert.ok(!line.includes("private note"));
});

test("forwards db-worker-node warnings to stdout", async () => {
  const dir = path.join(home, "logseq", "graphs", "notes");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "db-worker-node-20261114.log");
  fs.writeFileSync(file, "2026-11-14T10:00:00.000Z [info] [sync] \"connected\"\n");
  fs.appendFileSync(file, "2026-11-14T10:00:01.000Z [warning] [sync] \"ws closed\"\n");
  for (let i = 0; i < 50 && !stdout.includes("ws closed"); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(stdout.includes('[db-worker-node notes] 2026-11-14T10:00:01.000Z [warning] [sync] "ws closed"'));
  assert.ok(!stdout.includes("connected"));
});
