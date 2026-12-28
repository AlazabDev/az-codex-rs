import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AUTH_ENV,
  MANAGED_MARKER,
  authHeader,
  buildConfigToml,
  ensureOllamaHome,
  normalizeBaseUrl,
  ollamaSettings,
  registerProfileInEnvFile,
  registerProfileInYaml,
  runDoctor
} from "./ollama-remote-lib.mjs";

const USER = ["test", "user"].join("-");
// Built at runtime so secret scanners do not mistake the fixture for a real credential.
const PASS = ["fake", "pw/with+chars="].join("-");
const BASIC = `Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`;

async function mockOllama(opts = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      if (opts.redirect) {
        res.writeHead(302, { location: "https://evil.example/" });
        return res.end();
      }
      if (req.headers.authorization !== BASIC) {
        res.writeHead(401, { "www-authenticate": 'Basic realm="ollama"' });
        return res.end("secret upstream body");
      }
      const json = (obj) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (req.url === "/api/version") return json({ version: opts.version ?? "0.13.5" });
      if (req.url === "/api/tags") return json({ models: [{ name: "gpt-oss:20b" }, { name: "llama3.2:1b" }] });
      if (req.url === "/api/show") return json(opts.capabilities === undefined ? { capabilities: ["completion", "tools"] } : { capabilities: opts.capabilities });
      if (req.url === "/api/ps") return json({ models: [{ name: "gpt-oss:20b", ...(opts.context === null ? {} : { context_length: opts.context ?? 32768 }) }] });
      if (req.url === "/v1/responses") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        if (opts.reasoningOnly) {
          ev("response.reasoning_text.delta", { delta: "thinking..." });
          ev("response.completed", { response: { status: "completed" } });
        } else {
          ev("response.output_text.delta", { delta: "O" });
          ev("response.output_text.delta", { delta: "K" });
          ev("response.completed", { response: { status: "completed" } });
        }
        return res.end();
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, calls, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

const settingsFor = (url, extra = {}) => ollamaSettings({ OLLAMA_BASE_URL: url, OLLAMA_AUTH_USER: USER, OLLAMA_AUTH_PASS: PASS, OLLAMA_TEST_TIMEOUT_SECONDS: "15", ...extra });
const level = (report, name) => report.checks.find((c) => c.name === name)?.level;

test("normalizeBaseUrl accepts the server root and rejects unsafe forms", () => {
  assert.equal(normalizeBaseUrl("https://ollama.alazab.com"), "https://ollama.alazab.com");
  assert.equal(normalizeBaseUrl("https://ollama.alazab.com/"), "https://ollama.alazab.com");
  assert.equal(normalizeBaseUrl("https://ollama.alazab.com/v1"), "https://ollama.alazab.com");
  assert.equal(normalizeBaseUrl("http://127.0.0.1:11434"), "http://127.0.0.1:11434");
  for (const bad of ["", "not a url", "http://ollama.alazab.com", "https://u:p@ollama.alazab.com", "https://ollama.alazab.com/api/chat", "https://ollama.alazab.com/?x=1"]) {
    assert.throws(() => normalizeBaseUrl(bad), bad);
  }
});

test("authHeader: basic wins, partial pair is an error, bearer is validated", () => {
  assert.equal(authHeader({ user: USER, pass: PASS, apiKey: "k" }).value, BASIC);
  assert.equal(authHeader({ user: "", pass: "", apiKey: "abc123" }).value, "Bearer abc123");
  assert.equal(authHeader({ user: "", pass: "", apiKey: "" }).mode, "none");
  assert.throws(() => authHeader({ user: USER, pass: "", apiKey: "" }));
  assert.throws(() => authHeader({ user: "a:b", pass: "x", apiKey: "" }));
  assert.throws(() => authHeader({ user: "a", pass: "x\ny", apiKey: "" }));
  assert.throws(() => authHeader({ user: "", pass: "", apiKey: 'a"b' }));
  assert.throws(() => authHeader({ user: "", pass: "", apiKey: "a$b" }));
});

test("config.toml references the env var and never embeds credentials", () => {
  const s = settingsFor("https://ollama.alazab.com");
  const toml = buildConfigToml(s, authHeader(s));
  assert.match(toml, /model_provider = "ollama-remote"/u);
  assert.match(toml, /base_url = "https:\/\/ollama\.alazab\.com\/v1"/u);
  assert.match(toml, /wire_api = "responses"/u);
  assert.match(toml, new RegExp(`env_http_headers = \\{ "Authorization" = "${AUTH_ENV}" \\}`, "u"));
  assert.ok(!toml.includes(PASS) && !toml.includes(BASIC) && !toml.includes(Buffer.from(`${USER}:${PASS}`).toString("base64")));
  assert.match(toml, /model_context_window = 32768/u);
  assert.match(toml, /model_auto_compact_token_limit = 26214/u);
  const none = buildConfigToml({ ...s, user: "", pass: "" }, { mode: "none", value: "" });
  assert.ok(!none.includes("env_http_headers"));
});

test("ensureOllamaHome writes private files and keeps hand-edited configs", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oh-"));
  const env = { OLLAMA_CODEX_HOME: dir };
  const s = settingsFor("https://ollama.alazab.com");
  assert.equal((await ensureOllamaHome(s, env)).reason, "created");
  assert.equal((await ensureOllamaHome(s, env)).reason, "unchanged");
  assert.equal((await fs.stat(path.join(dir, "config.toml"))).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.join(dir, "ollama.env"))).mode & 0o777, 0o600);
  assert.equal(await fs.readFile(path.join(dir, "ollama.env"), "utf8"), `${AUTH_ENV}="${BASIC}"\n`);
  await fs.writeFile(path.join(dir, "config.toml"), 'model = "mine"\n');
  assert.equal((await ensureOllamaHome(s, env)).reason, "manual-config");
  assert.equal(await fs.readFile(path.join(dir, "config.toml"), "utf8"), 'model = "mine"\n');
  await ensureOllamaHome({ ...s, user: "", pass: "" }, env);
  await assert.rejects(fs.readFile(path.join(dir, "ollama.env"), "utf8"));
  assert.ok(MANAGED_MARKER.length > 0);
});

const SERVER_LINE = `CODEX_WEBUI_PROFILES_JSON='[{"id":"azcodex","label":"Az Codex (Foundry)","codexHome":"/home/frappe/.azcodex","dataDir":"/home/frappe/.codex/codex-webui/profiles/azcodex"},{"id":"codex","label":"Codex (OpenAI)","codexHome":"/home/frappe/.codex","dataDir":"/home/frappe/.codex/codex-webui/profiles/codex"}]'`;

test("registerProfileInEnvFile edits the real-world .env line safely and idempotently", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oe-"));
  const file = path.join(dir, ".env");
  await fs.writeFile(file, `NODE_ENV=production\n${SERVER_LINE}\nOTHER=1\n`, { mode: 0o600 });
  const args = { home: "/home/frappe/.ollama-codex", label: "Ollama", authValue: BASIC };
  const first = await registerProfileInEnvFile(file, args);
  assert.deepEqual(first.profiles.map((p) => p.id), ["azcodex", "codex", "ollama"]);
  const added = first.profiles.find((p) => p.id === "ollama");
  assert.equal(added.dataDir, "/home/frappe/.codex/codex-webui/profiles/ollama");
  await registerProfileInEnvFile(file, args);
  const text = await fs.readFile(file, "utf8");
  assert.equal(text.split("CODEX_WEBUI_PROFILES_JSON=").length - 1, 1);
  assert.equal(text.split(`${AUTH_ENV}=`).length - 1, 1);
  assert.ok(text.startsWith("NODE_ENV=production\n") && text.endsWith("OTHER=1\n"));
  const line = text.split("\n").find((l) => l.startsWith("CODEX_WEBUI_PROFILES_JSON="));
  assert.equal(JSON.parse(line.slice("CODEX_WEBUI_PROFILES_JSON='".length, -1)).length, 3);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const backups = (await fs.readdir(dir)).filter((n) => n.startsWith(".env.bak-"));
  assert.ok(backups.length >= 1);
  assert.equal((await fs.stat(path.join(dir, backups[0]))).mode & 0o777, 0o600);
  // no auth -> variable removed
  await registerProfileInEnvFile(file, { ...args, authValue: "" });
  assert.ok(!(await fs.readFile(file, "utf8")).includes(`${AUTH_ENV}=`));
  // malformed inputs are refused without touching the file
  await fs.writeFile(file, "X=1\n");
  await assert.rejects(registerProfileInEnvFile(file, args), /no CODEX_WEBUI_PROFILES_JSON/u);
  await fs.writeFile(file, 'CODEX_WEBUI_PROFILES_JSON=[{"id":"a"}]\n');
  await assert.rejects(registerProfileInEnvFile(file, args), /single quotes/u);
  await fs.writeFile(file, "CODEX_WEBUI_PROFILES_JSON='[oops]'\n");
  await assert.rejects(registerProfileInEnvFile(file, args), /valid JSON/u);
});

test("registerProfileInYaml preserves profiles and refuses an empty profile list", async (t) => {
  let YAML;
  try {
    ({ default: YAML } = await import("yaml"));
  } catch {
    return t.skip("yaml package not installed");
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "oy-"));
  const file = path.join(dir, "w.yml");
  await fs.writeFile(file, YAML.stringify({ port: 4173, defaultProfileId: "codex", profiles: [{ id: "codex", codexHome: "/c", dataDir: "/d/codex" }] }));
  const doc = await registerProfileInYaml(file, { home: "/h", label: "Ollama" });
  assert.deepEqual(doc.profiles.map((p) => p.id), ["codex", "ollama"]);
  assert.equal(doc.defaultProfileId, "codex");
  assert.equal(doc.port, 4173);
  await fs.writeFile(file, YAML.stringify({ port: 1 }));
  await assert.rejects(registerProfileInYaml(file, { home: "/h" }), /no profiles/u);
});

test("doctor passes against a healthy gateway and sends credentials only as the Authorization header", async () => {
  const m = await mockOllama();
  try {
    const report = await runDoctor(settingsFor(m.url));
    assert.equal(report.ok, true, JSON.stringify(report));
    for (const name of ["version", "catalog", "model", "capabilities", "generation", "context"]) assert.equal(level(report, name), "ok", name);
    assert.ok(m.calls.every((c) => c.auth === BASIC));
    assert.ok(m.calls.some((c) => c.url === "/v1/responses" && JSON.parse(c.body).stream === true));
    assert.ok(!JSON.stringify(report).includes(PASS));
  } finally {
    await m.close();
  }
});

test("doctor reports wrong credentials without leaking upstream bodies", async () => {
  const m = await mockOllama();
  try {
    const report = await runDoctor(settingsFor(m.url, { OLLAMA_AUTH_PASS: "wrong" }));
    assert.equal(report.ok, false);
    assert.match(report.checks.at(-1).detail, /401/u);
    assert.ok(!JSON.stringify(report).includes("secret upstream body"));
  } finally {
    await m.close();
  }
});

test("doctor flags old versions, missing tools capability, low context and reasoning-only output", async () => {
  let m = await mockOllama({ version: "0.12.0" });
  try {
    assert.equal(level(await runDoctor(settingsFor(m.url)), "version"), "warn");
  } finally {
    await m.close();
  }
  m = await mockOllama({ capabilities: ["completion"] });
  try {
    assert.equal(level(await runDoctor(settingsFor(m.url)), "capabilities"), "warn");
  } finally {
    await m.close();
  }
  m = await mockOllama({ context: 4096 });
  try {
    const r = await runDoctor(settingsFor(m.url));
    assert.equal(level(r, "context"), "warn");
    assert.match(r.checks.find((c) => c.name === "context").detail, /OLLAMA_CONTEXT_LENGTH=32768/u);
    assert.equal(r.ok, true);
  } finally {
    await m.close();
  }
  m = await mockOllama({ reasoningOnly: true });
  try {
    const r = await runDoctor(settingsFor(m.url));
    assert.equal(r.ok, false);
    assert.match(r.checks.find((c) => c.name === "generation").detail, /reasoning only/u);
  } finally {
    await m.close();
  }
});

test("doctor does not follow redirects, rejects unknown models and bad config", async () => {
  let m = await mockOllama({ redirect: true });
  try {
    const r = await runDoctor(settingsFor(m.url));
    assert.equal(r.ok, false);
    assert.match(r.checks.at(-1).detail, /redirect/u);
    assert.equal(m.calls.length, 1);
  } finally {
    await m.close();
  }
  m = await mockOllama();
  try {
    const r = await runDoctor(settingsFor(m.url), { model: "nope:1b" });
    assert.equal(r.ok, false);
    assert.equal(level(r, "model"), "fail");
    assert.equal(level(await runDoctor(settingsFor(m.url), { catalogOnly: true }), "catalog"), "ok");
  } finally {
    await m.close();
  }
  const bad = await runDoctor(settingsFor("http://ollama.alazab.com"));
  assert.equal(bad.ok, false);
  assert.equal(level(bad, "configuration"), "fail");
});

test("CLI: setup + doctor + webui work end to end against the mock gateway", async () => {
  const m = await mockOllama();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cli-"));
  const envFile = path.join(dir, ".env");
  await fs.writeFile(envFile, `${SERVER_LINE}\n`, { mode: 0o600 });
  const env = { PATH: process.env.PATH, OLLAMA_BASE_URL: m.url, OLLAMA_AUTH_USER: USER, OLLAMA_AUTH_PASS: PASS, OLLAMA_CODEX_HOME: path.join(dir, "home"), OLLAMA_TEST_TIMEOUT_SECONDS: "15" };
  const run = (...args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [path.resolve("scripts/ollama-remote.mjs"), ...args], { env, cwd: dir });
      let out = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (out += c));
      child.on("close", (code) => resolve({ code, out }));
    });
  try {
    const setup = await run("setup");
    assert.equal(setup.code, 0, setup.out);
    const doctor = await run("doctor");
    assert.equal(doctor.code, 0, doctor.out);
    assert.match(doctor.out, /OK\s+generation/u);
    const webui = await run("webui", "--env-file", envFile);
    assert.equal(webui.code, 0, webui.out);
    assert.ok(!webui.out.includes(PASS) && !webui.out.includes(BASIC));
    assert.match(await fs.readFile(envFile, "utf8"), /"id":"ollama"/u);
    assert.equal((await run("doctor", "--model", "nope:1b")).code, 1);
  } finally {
    await m.close();
  }
});
