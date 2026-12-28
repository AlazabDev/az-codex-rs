import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

export const DEFAULT_TEST_TIMEOUT_SECONDS = 300;
const METADATA_TIMEOUT_MS = 15000;
const MAX_TEST_TIMEOUT_SECONDS = 900;
const MARKER = 'OK';
const PROBE_TOOL = 'az_ollama_connection_check';

export function testTimeoutSeconds(env = process.env) {
  const raw = String(env.OLLAMA_TEST_TIMEOUT_SECONDS ?? '').trim();
  if (!raw) return DEFAULT_TEST_TIMEOUT_SECONDS;
  if (!/^\d+$/.test(raw) || Number(raw) < 10 || Number(raw) > MAX_TEST_TIMEOUT_SECONDS) {
    throw new Error('OLLAMA_TEST_TIMEOUT_SECONDS يجب أن يكون عددًا صحيحًا بين 10 و900 ثانية.');
  }
  return Number(raw);
}

export function ollamaSettings(env = process.env) {
  if (!env.OLLAMA_BASE_URL) throw new Error('لم يُضبط OLLAMA_BASE_URL على خادم التطبيق.');
  let url;
  try { url = new URL(env.OLLAMA_BASE_URL); } catch { throw new Error('عنوان Ollama غير صالح.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('عنوان Ollama غير صالح.');
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('استخدم HTTPS لخادم Ollama البعيد.');
  url.pathname = url.pathname.replace(/\/v1\/?$/, '').replace(/\/$/, '');
  if (Boolean(env.OLLAMA_AUTH_USER) !== Boolean(env.OLLAMA_AUTH_PASS)) throw new Error('اسم المستخدم وكلمة المرور مطلوبان معًا.');
  if (env.OLLAMA_AUTH_USER && /[:\r\n\x00]/.test(env.OLLAMA_AUTH_USER)) throw new Error('اسم مستخدم Ollama غير صالح.');
  if (env.OLLAMA_AUTH_PASS && /[\r\n\x00]/.test(env.OLLAMA_AUTH_PASS)) throw new Error('كلمة مرور Ollama غير صالحة.');
  const authorization = env.OLLAMA_AUTHORIZATION || (env.OLLAMA_AUTH_USER
    ? `Basic ${Buffer.from(`${env.OLLAMA_AUTH_USER}:${env.OLLAMA_AUTH_PASS}`).toString('base64')}`
    : env.OLLAMA_API_KEY ? `Bearer ${env.OLLAMA_API_KEY}` : '');
  if (/[\r\n\x00]/.test(authorization)) throw new Error('ترويسة مصادقة Ollama غير صالحة.');
  const home = path.resolve(env.OLLAMA_CODEX_HOME || path.join(os.homedir(), '.codex-ollama'));
  for (const other of [env.CODEX_HOME, env.AZCODEX_HOME, path.join(os.homedir(), '.codex'), path.join(os.homedir(), '.azcodex')].filter(Boolean)) {
    if (path.resolve(other) === home) throw new Error('يجب تخصيص مجلد مستقل لـOllama للحفاظ على ملفات OpenAI وFoundry.');
  }
  return { base: url.toString().replace(/\/$/, ''), authorization, home, testTimeoutSeconds: testTimeoutSeconds(env) };
}

async function api(settings, endpoint, body, timeout = METADATA_TIMEOUT_MS) {
  const signal = AbortSignal.timeout(Math.max(1, timeout));
  let response;
  try {
    response = await fetch(`${settings.base}${endpoint}`, {
      method: body ? 'POST' : 'GET', redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(settings.authorization ? { Authorization: settings.authorization } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal
    });
  } catch {
    throw new Error(signal.aborted ? 'انتهت مهلة اتصال Ollama.' : 'تعذر الوصول إلى Ollama عبر الشبكة أو TLS.');
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error(`رفضت بوابة Ollama المصادقة (HTTP ${response.status}). تحقق من بيانات الخدمة.`);
    throw new Error(`فشل اتصال Ollama (HTTP ${response.status}).`);
  }
  try { return await response.json(); }
  catch { throw new Error(signal.aborted ? 'انتهت مهلة قراءة رد Ollama.' : 'رد Ollama ليس JSON صالحًا.'); }
}

export async function catalog(settings) {
  const started = performance.now();
  const payload = await api(settings, '/api/tags');
  if (!Array.isArray(payload?.models)) throw new Error('قائمة نماذج Ollama غير صالحة.');
  const models = [...new Map(payload.models.filter(model => typeof model?.name === 'string' && model.name.trim() && model.name.length <= 200 && !/[\r\n\x00]/.test(model.name))
    .map(model => [model.name, {name: model.name, size: Number.isFinite(model.size) && model.size >= 0 ? model.size : 0}])).values()];
  return { configured: true, endpoint: settings.base, models, home: settings.home, elapsedMs: Math.round(performance.now() - started), timeoutSeconds: settings.testTimeoutSeconds };
}

function responseItems(result) {
  if (result?.error || (result?.status && result.status !== 'completed') || !Array.isArray(result?.output)) {
    throw new Error('لم يكتمل رد Responses API.');
  }
  return result.output;
}

// A synthetic tool only tests the response protocol; it is never executed.
async function probeModel(settings, model, capabilities) {
  const started = performance.now();
  const remaining = () => {
    const ms = Math.floor(settings.testTimeoutSeconds * 1000 - (performance.now() - started));
    if (ms <= 0) throw new Error('انتهت مهلة اختبار Ollama.');
    return ms;
  };
  const common = { model, stream: false, store: false, max_output_tokens: 1024,
    ...(model.startsWith('gpt-oss') ? { reasoning: { effort: 'low' } } : {}) };
  const result = await api(settings, '/v1/responses', { ...common, input: 'Reply with exactly OK and nothing else.' }, remaining());
  const output = responseItems(result).flatMap(item => Array.isArray(item?.content) ? item.content : [])
    .filter(item => item?.type === 'output_text').map(item => typeof item.text === 'string' ? item.text : '').join('').trim();
  if (output !== MARKER) throw new Error('لم يصل نص OK المطابق من Responses API؛ لم يُثبت نجاح النموذج.');
  const textElapsedMs = Math.round(performance.now() - started);
  const supportsTools = Array.isArray(capabilities) && capabilities.includes('tools');
  let toolCallPassed = false;
  let toolError = supportsTools ? '' : 'النموذج لا يعلن دعم الأدوات اللازمة لوكيل Codex.';
  if (supportsTools) {
    try {
      const response = await api(settings, '/v1/responses', {
        ...common,
        input: `Call the function ${PROBE_TOOL} exactly once with marker OK. Do not answer with text.`,
        tools: [{ type: 'function', name: PROBE_TOOL, description: 'Synthetic connection test; no external operation.',
          parameters: { type: 'object', properties: { marker: { type: 'string', enum: [MARKER] } }, required: ['marker'], additionalProperties: false } }]
      }, remaining());
      const call = responseItems(response).find(item => item?.type === 'function_call' && item.name === PROBE_TOOL && typeof item.call_id === 'string' && item.call_id);
      const args = typeof call?.arguments === 'string' ? JSON.parse(call.arguments) : null;
      toolCallPassed = args?.marker === MARKER && Object.keys(args).length === 1;
      if (!toolCallPassed) toolError = 'لم يُرجع النموذج استدعاء الأداة التجريبية المطابق.';
    } catch { toolError = 'تعذر اختبار استدعاء الأداة عبر Responses API أو انتهت مهلته.'; }
  }
  return { ok: true, model, supportsTools, toolCallPassed, agentReady: toolCallPassed, textElapsedMs, elapsedMs: Math.round(performance.now() - started),
    timeoutSeconds: settings.testTimeoutSeconds, message: toolCallPassed ? 'نجح اختبار النص واستدعاء أداة تجريبية عبر Responses API.' : `نجح اختبار النص فقط؛ ${toolError}` };
}

export function buildOllamaConfig(settings, model) {
  if (!model || model.length > 200 || /[\r\n\x00]/.test(model)) throw new Error('اختر اسم نموذج صالحًا.');
  return `# managed-by: az-codex-ollama\nmodel = ${JSON.stringify(model)}\nmodel_provider = "alazab_ollama"\nmodel_reasoning_effort = "low"\n\n[model_providers.alazab_ollama]\nname = "Ollama"\nbase_url = ${JSON.stringify(settings.base + '/v1')}\nwire_api = "responses"\nrequires_openai_auth = false\n${settings.authorization ? 'env_http_headers = { Authorization = "OLLAMA_AUTHORIZATION" }\n' : ''}stream_idle_timeout_ms = 900000\n`;
}

export async function run(action, model, env = process.env) {
  if (!['catalog', 'probe', 'setup'].includes(action)) throw new Error('عملية غير معروفة.');
  const settings = ollamaSettings(env);
  const list = await catalog(settings);
  if (action === 'catalog') return list;
  if (!list.models.some(item => item.name === model)) throw new Error('النموذج غير موجود في قائمة Ollama الحالية.');
  const info = await api(settings, '/api/show', { model });
  const capabilities = Array.isArray(info?.capabilities) ? info.capabilities : [];
  if (action === 'setup' && !capabilities.includes('tools')) throw new Error('النموذج لا يعلن دعم الأدوات اللازمة لوكيل Codex.');
  if (action === 'probe') return probeModel(settings, model, capabilities);

  // Fail closed: never change the runtime configuration based solely on a UI button.
  const probe = await probeModel(settings, model, capabilities);
  if (!probe.agentReady) throw new Error(probe.message);
  const content = buildOllamaConfig(settings, model);
  await fs.mkdir(settings.home, { recursive: true, mode: 0o700 });
  const filename = path.join(settings.home, 'config.toml');
  const old = await fs.readFile(filename, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
  if (old && !old.startsWith('# managed-by: az-codex-ollama\n')) throw new Error('ملف Ollama معدل يدويًا؛ لن يتم استبداله.');
  // Replace only the known generated prefix. Refuse a hand-edited managed prefix;
  // keep all following comments and settings byte-for-byte.
  const managedPrefix = /^# managed-by: az-codex-ollama\nmodel = [^\n]*\nmodel_provider = "alazab_ollama"\nmodel_reasoning_effort = "low"\n\n\[model_providers\.alazab_ollama\]\nname = "Ollama"\nbase_url = [^\n]*\nwire_api = "responses"\nrequires_openai_auth = false\n(?:env_http_headers = \{ Authorization = "OLLAMA_AUTHORIZATION" \}\n)?stream_idle_timeout_ms = 900000\n/;
  const prefix = old.match(managedPrefix)?.[0];
  if (old && !prefix) throw new Error('ملف Ollama معدل يدويًا داخل القسم المُدار؛ لن يتم استبداله.');
  let extra = prefix ? old.slice(prefix.length) : '';
  const benchPath = path.resolve(env.FRAPPE_BENCH_PATH || '/home/frappe/frappe-bench');
  if (!extra.includes('[mcp_servers.frappe-bench]') && await fs.stat(path.join(benchPath, 'sites')).then(info => info.isDirectory()).catch(() => false)) {
    const { frappeMcpBlock } = await import('./azcodex-lib.mjs');
    extra += '\n' + frappeMcpBlock({ benchPath, readonly: env.FRAPPE_BENCH_READONLY === '1' });
  }
  const temp = filename + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temp, content + extra, { mode: 0o600, flag: 'wx' });
    await fs.rename(temp, filename);
  } finally { await fs.rm(temp, { force: true }); }
  return { ...probe, home: settings.home, message: 'تم حفظ ملف Ollama. اختر حساب Ollama وافتح محادثة جديدة؛ العمليات المفتوحة تستخدم إعداداتها السابقة.' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const input = process.argv[3] ?? '';
    process.stdout.write(JSON.stringify(await run(process.argv[2] || 'catalog', input)));
  } catch (error) { process.stdout.write(JSON.stringify({ error: error.message })); process.exitCode = 1; }
}
