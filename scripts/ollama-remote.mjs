#!/usr/bin/env node
// ollama-remote — run the Codex agent on models served by a remote Ollama (ollama.alazab.com).
//   setup    write ~/.ollama-codex/config.toml (+ ollama.env with the Authorization value)
//   doctor   check version, catalog, tools capability, a real /v1/responses generation, context window
//   webui    register the `ollama` profile in codex-webui (env file or yml)
//   run      start `codex` against the remote Ollama (CODEX_HOME=~/.ollama-codex)
// Plain `codex` and `azcodex` are untouched.
import { spawn } from "node:child_process";
import path from "node:path";
import process from "node:process";

import {
  AUTH_ENV,
  authHeader,
  ensureOllamaHome,
  normalizeBaseUrl,
  ollamaHome,
  ollamaSettings,
  registerProfileInEnvFile,
  registerProfileInYaml,
  runDoctor
} from "./ollama-remote-lib.mjs";

function usage() {
  console.log(`ollama-remote — Codex on a remote Ollama

Usage:
  ollama-remote setup
  ollama-remote doctor [--model NAME] [--catalog-only]
  ollama-remote webui [--env-file PATH | --yaml PATH] [--label TEXT] [--data-dir PATH]
  ollama-remote run [codex args...]

Environment:
  OLLAMA_BASE_URL            default https://ollama.alazab.com
  OLLAMA_AUTH_USER / OLLAMA_AUTH_PASS   Basic auth of the Nginx gateway
  OLLAMA_API_KEY             Bearer alternative (ignored when a Basic pair is set)
  OLLAMA_MODEL               default gpt-oss:20b
  OLLAMA_CONTEXT_WINDOW      default 32768 (what Codex assumes; the Ollama host must really use it)
  OLLAMA_TEST_TIMEOUT_SECONDS  15-900, default 300
  OLLAMA_CODEX_HOME          default ~/.ollama-codex`);
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

const ICON = { ok: "OK  ", warn: "WARN", fail: "FAIL" };

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || ["help", "--help", "-h"].includes(command)) return usage();
  const settings = ollamaSettings();

  if (command === "setup") {
    const result = await ensureOllamaHome(settings);
    console.log(`${result.configPath}: ${result.reason}`);
    if (result.authMode !== "none") console.log(`${result.envPath}: written (mode 600, auth: ${result.authMode})`);
    console.log(`server: ${normalizeBaseUrl(settings.baseUrl)}  model: ${settings.model}  context: ${settings.contextWindow}`);
    console.log("Next: ollama-remote doctor");
    return;
  }

  if (command === "doctor") {
    const report = await runDoctor(settings, { model: option(rest, "--model"), catalogOnly: rest.includes("--catalog-only") });
    for (const check of report.checks) console.log(`${ICON[check.level]} ${check.name}: ${check.detail}`);
    process.exit(report.ok ? 0 : 1);
  }

  if (command === "webui") {
    const result = await ensureOllamaHome(settings);
    const label = option(rest, "--label") || `Ollama (${new URL(normalizeBaseUrl(settings.baseUrl)).host})`;
    const dataDir = option(rest, "--data-dir");
    const yamlPath = option(rest, "--yaml");
    if (yamlPath) {
      await registerProfileInYaml(path.resolve(yamlPath), { home: result.home, label, dataDir });
      console.log(`Profile 'ollama' saved to ${yamlPath}.`);
      if (result.authMode !== "none") console.log(`Add this line from ${result.envPath} to the gateway's environment: ${AUTH_ENV}=...`);
    } else {
      const envFile = path.resolve(option(rest, "--env-file") || ".env");
      const { backup, profiles } = await registerProfileInEnvFile(envFile, { home: result.home, label, dataDir, authValue: result.auth.value });
      console.log(`Profile 'ollama' saved to ${envFile} (${profiles.length} profiles); backup: ${backup}`);
      if (result.authMode !== "none") console.log(`${AUTH_ENV} was set in the same file (value not shown).`);
    }
    console.log("Restart the gateway so it reloads the profiles (for production: sudo systemctl restart az-codex).");
    return;
  }

  if (command === "run") {
    const result = await ensureOllamaHome(settings);
    const bin = process.env.OLLAMA_CODEX_BIN || process.env.CODEX_WEBUI_CODEX_BIN || "codex";
    const env = { ...process.env, CODEX_HOME: ollamaHome() };
    if (result.auth.value) env[AUTH_ENV] = result.auth.value;
    const child = spawn(bin, rest, { stdio: "inherit", env });
    child.on("error", (error) => {
      console.error(`failed to start ${bin}: ${error.message}`);
      process.exit(127);
    });
    child.on("exit", (code, signal) => process.exit(signal ? 128 : (code ?? 0)));
    return;
  }

  usage();
  process.exit(2);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

