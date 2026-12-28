// Helpers for running the Codex agent against a *remote* Ollama server
// (default: https://ollama.alazab.com behind an Nginx gateway with Basic Auth).
//
// Design rules
//  - The password/API key is never written into config.toml. Codex reads the
//    Authorization header from an environment variable (env_http_headers).
//  - Hand-edited config files are never overwritten (managed marker).
//  - Nothing here prints credentials or upstream response bodies.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_BASE_URL = "https://ollama.alazab.com";
export const DEFAULT_MODEL = "gpt-oss:20b";
export const DEFAULT_CONTEXT_WINDOW = 32768;
export const AUTH_ENV = "OLLAMA_AUTHORIZATION";
export const PROVIDER_ID = "ollama-remote";
export const PROFILE_ID = "ollama";
export const MANAGED_MARKER = "# managed-by: ollama-remote (delete this line to keep your manual edits)";
export const MIN_RESPONSES_VERSION = [0, 13, 3];
export const MIN_USEFUL_CONTEXT = 16384;

const clean = (value) => String(value ?? "").trim();

export function ollamaHome(env = process.env) {
  return path.resolve(clean(env.OLLAMA_CODEX_HOME) || path.join(os.homedir(), ".ollama-codex"));
}

function intInRange(value, fallback, min, max, label) {
  const text = clean(value);
  if (!text) return fallback;
  const n = Number(text);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`);
  }
  return n;
}

/** Read settings from the environment (same variable names as the AzCodex app: OLLAMA_*). */
export function ollamaSettings(env = process.env) {
  return {
    baseUrl: clean(env.OLLAMA_BASE_URL) || DEFAULT_BASE_URL,
    model: clean(env.OLLAMA_MODEL) || DEFAULT_MODEL,
    user: clean(env.OLLAMA_AUTH_USER),
    pass: String(env.OLLAMA_AUTH_PASS ?? ""),
    apiKey: clean(env.OLLAMA_API_KEY),
    contextWindow: intInRange(env.OLLAMA_CONTEXT_WINDOW, DEFAULT_CONTEXT_WINDOW, 8192, 1_048_576, "OLLAMA_CONTEXT_WINDOW"),
    timeoutSeconds: intInRange(env.OLLAMA_TEST_TIMEOUT_SECONDS, 300, 15, 900, "OLLAMA_TEST_TIMEOUT_SECONDS")
  };
}

/** Returns the server origin (no trailing slash, no /v1). */
export function normalizeBaseUrl(value) {
  const raw = clean(value);
  if (!raw) throw new Error("OLLAMA_BASE_URL is empty.");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("OLLAMA_BASE_URL is not a valid URL.");
  }
  if (url.username || url.password) {
    throw new Error("OLLAMA_BASE_URL must not contain credentials; use OLLAMA_AUTH_USER / OLLAMA_AUTH_PASS.");
  }
  if (url.search || url.hash) throw new Error("OLLAMA_BASE_URL must not contain a query string or fragment.");
  const loopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("OLLAMA_BASE_URL must use https (plain http is accepted only for localhost).");
  }
  let p = url.pathname.replace(/\/+$/u, "");
  if (p === "/v1") p = "";
  if (p) throw new Error("OLLAMA_BASE_URL must be the server root, optionally ending in /v1 (not /api/...).");
  return url.origin;
}

const TOKEN_SAFE = /^[\x21-\x7e]+$/u;

/** Basic pair wins over Bearer key; a partial pair is an error (never a silent fallback). */
export function authHeader(settings) {
  const { user, pass, apiKey } = settings;
  if (user || pass) {
    if (!user || !pass) throw new Error("OLLAMA_AUTH_USER and OLLAMA_AUTH_PASS must both be set.");
    if (user.includes(":")) throw new Error("OLLAMA_AUTH_USER must not contain ':'.");
    if (/[\r\n\0]/u.test(user) || /[\r\n\0]/u.test(pass)) throw new Error("Credentials must not contain control characters.");
    return { mode: "basic", value: `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}` };
  }
  if (apiKey) {
    if (!TOKEN_SAFE.test(apiKey) || /["\\$']/u.test(apiKey)) throw new Error("OLLAMA_API_KEY contains unsupported characters.");
    return { mode: "bearer", value: `Bearer ${apiKey}` };
  }
  return { mode: "none", value: "" };
}

const tomlString = (value) => JSON.stringify(String(value));

/** config.toml for a dedicated CODEX_HOME that talks to the remote Ollama. */
export function buildConfigToml(settings, auth) {
  const origin = normalizeBaseUrl(settings.baseUrl);
  const host = new URL(origin).host;
  const lines = [
    MANAGED_MARKER,
    `model = ${tomlString(settings.model)}`,
    `model_provider = ${tomlString(PROVIDER_ID)}`,
    `model_context_window = ${settings.contextWindow}`,
    `model_auto_compact_token_limit = ${Math.floor(settings.contextWindow * 0.8)}`,
    "",
    `[model_providers.${PROVIDER_ID}]`,
    `name = ${tomlString(`Ollama (${host})`)}`,
    `base_url = ${tomlString(`${origin}/v1`)}`,
    `wire_api = "responses"`,
    // CPU-only hosts can spend minutes on prompt evaluation before the first token.
    "stream_idle_timeout_ms = 900000",
    "request_max_retries = 2"
  ];
  if (auth.mode !== "none") {
    lines.push(`env_http_headers = { "Authorization" = ${tomlString(AUTH_ENV)} }`);
  }
  return `${lines.join("\n")}\n`;
}

async function readIfExists(file) {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function writePrivate(file, data) {
  await fs.writeFile(file, data, { mode: 0o600 });
  await fs.chmod(file, 0o600);
}

/**
 * Create/refresh <home>/config.toml and <home>/ollama.env (the Authorization header value).
 * A config.toml without the managed marker is treated as hand-edited and kept.
 */
export async function ensureOllamaHome(settings, env = process.env) {
  const auth = authHeader(settings);
  const home = ollamaHome(env);
  const configPath = path.join(home, "config.toml");
  const envPath = path.join(home, "ollama.env");
  const next = buildConfigToml(settings, auth);
  await fs.mkdir(home, { recursive: true, mode: 0o700 });

  const existing = await readIfExists(configPath);
  let reason;
  if (existing !== null && !existing.includes(MANAGED_MARKER)) reason = "manual-config";
  else if (existing === next) reason = "unchanged";
  else {
    await writePrivate(configPath, next);
    reason = existing === null ? "created" : "updated";
  }

  if (auth.mode === "none") await fs.rm(envPath, { force: true });
  else await writePrivate(envPath, `${AUTH_ENV}="${auth.value}"\n`);

  return { home, configPath, envPath, reason, authMode: auth.mode, auth };
}

// ---------------------------------------------------------------------------
// codex-webui profile registration
// ---------------------------------------------------------------------------
const PROFILES_KEY = "CODEX_WEBUI_PROFILES_JSON=";

function upsertProfile(profiles, entry) {
  const index = profiles.findIndex((p) => p?.id === entry.id);
  if (index >= 0) profiles[index] = { ...profiles[index], ...entry };
  else profiles.push(entry);
  return profiles;
}

function profileEntry(profiles, { home, label = "Ollama (remote)", dataDir }) {
  let dir = dataDir;
  if (!dir) {
    const sample = profiles.find((p) => typeof p?.dataDir === "string" && p.dataDir);
    dir = sample ? path.join(path.dirname(sample.dataDir), PROFILE_ID) : path.join(os.homedir(), ".codex", "codex-webui", "profiles", PROFILE_ID);
  }
  return { id: PROFILE_ID, label, codexHome: home, dataDir: dir };
}

/**
 * Add/refresh the `ollama` profile inside the `CODEX_WEBUI_PROFILES_JSON='[...]'` line of an
 * env file (the authoritative multi-profile description), plus the Authorization variable the
 * Codex child process needs. Keeps a 0600 backup copy first.
 */
export async function registerProfileInEnvFile(envFile, { home, label, dataDir, authValue }) {
  const text = await fs.readFile(envFile, "utf8");
  const lines = text.split("\n");
  const idx = lines.findIndex((l) => l.startsWith(PROFILES_KEY));
  if (idx < 0) throw new Error(`${envFile} has no CODEX_WEBUI_PROFILES_JSON line (use --yaml instead).`);
  const raw = lines[idx].slice(PROFILES_KEY.length).trim();
  if (raw.length < 2 || raw[0] !== "'" || raw[raw.length - 1] !== "'") {
    throw new Error("CODEX_WEBUI_PROFILES_JSON must be wrapped in single quotes ('[...]') to be edited automatically.");
  }
  let profiles;
  try {
    profiles = JSON.parse(raw.slice(1, -1));
  } catch {
    throw new Error("CODEX_WEBUI_PROFILES_JSON does not contain valid JSON; fix it first.");
  }
  if (!Array.isArray(profiles)) throw new Error("CODEX_WEBUI_PROFILES_JSON must be a JSON array.");
  upsertProfile(profiles, profileEntry(profiles, { home, label, dataDir }));
  const json = JSON.stringify(profiles);
  if (json.includes("'")) throw new Error("Profile values must not contain single quotes.");
  lines[idx] = `${PROFILES_KEY}'${json}'`;

  const authKey = `${AUTH_ENV}=`;
  const authIdx = lines.findIndex((l) => l.startsWith(authKey));
  if (authValue) {
    const line = `${authKey}"${authValue}"`;
    if (authIdx >= 0) lines[authIdx] = line;
    else lines.splice(idx + 1, 0, line);
  } else if (authIdx >= 0) {
    lines.splice(authIdx, 1);
  }

  const next = lines.join("\n");
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  const backup = `${envFile}.bak-${stamp}`;
  await writePrivate(backup, text);
  await writePrivate(envFile, next);
  return { profiles, backup };
}

/** Same, for codex-webui.yml. Refuses to create a profile list from nothing (it would drop the implicit default). */
export async function registerProfileInYaml(yamlPath, { home, label, dataDir }) {
  const { default: YAML } = await import("yaml");
  const text = await fs.readFile(yamlPath, "utf8");
  const doc = YAML.parse(text) ?? {};
  if (!Array.isArray(doc.profiles) || doc.profiles.length === 0) {
    throw new Error(`${yamlPath} defines no profiles; add your default profile first, or use --env-file.`);
  }
  upsertProfile(doc.profiles, profileEntry(doc.profiles, { home, label, dataDir }));
  await writePrivate(yamlPath, YAML.stringify(doc));
  return doc;
}

// ---------------------------------------------------------------------------
// doctor: real checks against the remote server
// ---------------------------------------------------------------------------
function classify(status) {
  if (status === 401) return "authentication failed (401): check OLLAMA_AUTH_USER / OLLAMA_AUTH_PASS (or OLLAMA_API_KEY)";
  if (status === 403) return "access denied (403): check the gateway allow-list and `proxy_set_header Host 127.0.0.1:11434;`";
  if (status === 404) return "not found (404): wrong path, or the model/endpoint does not exist on this server";
  if (status === 413 || status === 400) return `request rejected (${status})`;
  if (status >= 500) return `gateway or upstream error (${status}): Ollama may be down, loading a model, or the proxy timed out`;
  if (status >= 300 && status < 400) return `redirect (${status}) not followed, to avoid sending credentials to another host`;
  return `unexpected HTTP status ${status}`;
}

function networkError(error) {
  const name = error?.name;
  if (name === "TimeoutError" || name === "AbortError") return "timed out";
  const code = error?.cause?.code ?? error?.code;
  return code ? `network error (${code})` : "network error";
}

function versionAtLeast(text, min) {
  const match = /^(\d+)\.(\d+)\.(\d+)/u.exec(String(text ?? ""));
  if (!match) return null;
  const v = match.slice(1, 4).map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (v[i] !== min[i]) return v[i] > min[i];
  }
  return true;
}

function parseBlock(block) {
  let event = "";
  const data = [];
  for (const line of block.split(/\r?\n/u)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  const joined = data.join("\n");
  let json = null;
  try {
    json = joined ? JSON.parse(joined) : null;
  } catch {
    /* non-JSON data line such as [DONE] */
  }
  return { event: json?.type ?? event, data: json };
}

async function* sseEvents(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let match;
    while ((match = /\r?\n\r?\n/u.exec(buffer))) {
      yield parseBlock(buffer.slice(0, match.index));
      buffer = buffer.slice(match.index + match[0].length);
    }
  }
  if (buffer.trim()) yield parseBlock(buffer);
}

/**
 * Checks, in order: configuration, version (/api/version), catalog (/api/tags), model capabilities
 * (/api/show), a real streamed /v1/responses generation, and the effective context length (/api/ps).
 * `fetchImpl` is injectable for tests.
 */
export async function runDoctor(settings, { model, catalogOnly = false, fetchImpl = globalThis.fetch } = {}) {
  const checks = [];
  const add = (name, level, detail) => checks.push({ name, level, detail });
  const done = () => ({ ok: !checks.some((c) => c.level === "fail"), checks });
  const wanted = clean(model) || settings.model;

  let origin;
  let auth;
  try {
    origin = normalizeBaseUrl(settings.baseUrl);
    auth = authHeader(settings);
  } catch (error) {
    add("configuration", "fail", error.message);
    return done();
  }
  add("configuration", "ok", `${origin} (auth: ${auth.mode}, model: ${wanted})`);

  const headers = { accept: "application/json", ...(auth.value ? { authorization: auth.value } : {}) };
  const call = async (pathname, { method = "GET", body, timeoutMs = 15000, stream = false } = {}) => {
    const res = await fetchImpl(`${origin}${pathname}`, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: body ? { ...headers, "content-type": "application/json", ...(stream ? { accept: "text/event-stream" } : {}) } : headers,
      body: body ? JSON.stringify(body) : undefined
    });
    return res;
  };

  // version
  try {
    const res = await call("/api/version");
    if (!res.ok) {
      add("version", "fail", classify(res.status));
      return done();
    }
    const json = await res.json().catch(() => ({}));
    const ok = versionAtLeast(json?.version, MIN_RESPONSES_VERSION);
    if (ok === false) {
      add("version", "warn", `Ollama ${json.version} is older than 0.13.3, which added /v1/responses that Codex requires; upgrade Ollama`);
    } else {
      add("version", "ok", `Ollama ${json?.version ?? "(unknown)"}`);
    }
  } catch (error) {
    add("version", "fail", `cannot reach ${origin}: ${networkError(error)}`);
    return done();
  }

  // catalog
  let models = [];
  try {
    const res = await call("/api/tags");
    if (!res.ok) {
      add("catalog", "fail", classify(res.status));
      return done();
    }
    const json = await res.json().catch(() => ({}));
    models = (json?.models ?? []).map((m) => m?.name ?? m?.model).filter(Boolean);
    add("catalog", "ok", `${models.length} model(s): ${models.slice(0, 12).join(", ")}${models.length > 12 ? ", ..." : ""}`);
  } catch (error) {
    add("catalog", "fail", networkError(error));
    return done();
  }
  if (catalogOnly) return done();

  const present = models.includes(wanted) || models.includes(`${wanted}:latest`);
  if (!present) {
    add("model", "fail", `"${wanted}" is not installed on the server (run \`ollama pull ${wanted}\` on that host)`);
    return done();
  }
  add("model", "ok", `"${wanted}" is installed`);

  // capabilities
  try {
    const res = await call("/api/show", { method: "POST", body: { model: wanted } });
    if (res.ok) {
      const json = await res.json().catch(() => ({}));
      const caps = json?.capabilities;
      if (!Array.isArray(caps)) add("capabilities", "warn", "server did not report capabilities (older Ollama); tool calling is unverified");
      else if (!caps.includes("tools")) add("capabilities", "warn", `capabilities: ${caps.join(", ")}; no "tools", so Codex cannot run commands or edit files with this model`);
      else add("capabilities", "ok", caps.join(", "));
    } else {
      add("capabilities", "warn", classify(res.status));
    }
  } catch (error) {
    add("capabilities", "warn", networkError(error));
  }

  // generation through the same API Codex uses
  const started = performance.now();
  try {
    const res = await call("/v1/responses", {
      method: "POST",
      stream: true,
      timeoutMs: settings.timeoutSeconds * 1000,
      body: { model: wanted, input: "Reply with the single word: OK", stream: true, max_output_tokens: 1024 }
    });
    if (!res.ok || !res.body) {
      add("generation", "fail", classify(res.status));
      return done();
    }
    let text = "";
    let reasoning = 0;
    let finished = false;
    let failed = false;
    for await (const { event, data } of sseEvents(res.body)) {
      if (event === "response.output_text.delta" && typeof data?.delta === "string") text += data.delta;
      else if (/reasoning.*\.delta$/u.test(event) && typeof data?.delta === "string") reasoning += data.delta.length;
      else if (event === "response.completed" || event === "response.incomplete") finished = true;
      else if (event === "response.failed" || event === "error") failed = true;
    }
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    if (failed) add("generation", "fail", `the server reported a generation error after ${seconds}s`);
    else if (!text.trim()) add("generation", "fail", `no answer text after ${seconds}s${reasoning ? " (reasoning only: the model spent its token budget thinking)" : ""}`);
    else add("generation", finished ? "ok" : "warn", `answered in ${seconds}s (${text.trim().length} chars)${finished ? "" : "; stream ended without a completed event"}`);
  } catch (error) {
    add("generation", "fail", `${networkError(error)} after ${((performance.now() - started) / 1000).toFixed(1)}s; raise OLLAMA_TEST_TIMEOUT_SECONDS and the gateway proxy_read_timeout`);
    return done();
  }

  // effective context window
  try {
    const res = await call("/api/ps");
    if (res.ok) {
      const json = await res.json().catch(() => ({}));
      const entry = (json?.models ?? []).find((m) => m?.name === wanted || m?.model === wanted || m?.name === `${wanted}:latest`);
      const ctx = entry?.context_length;
      if (typeof ctx === "number") {
        if (ctx < MIN_USEFUL_CONTEXT) add("context", "warn", `the server runs ${wanted} with a ${ctx}-token context; Codex's prompt needs about 32768. Set OLLAMA_CONTEXT_LENGTH=32768 on the Ollama host and restart it`);
        else add("context", "ok", `${ctx} tokens`);
      } else {
        add("context", "warn", "the server did not report the loaded context length; check `ollama ps` and OLLAMA_CONTEXT_LENGTH on the host");
      }
    }
  } catch {
    /* informational only */
  }
  return done();
}
