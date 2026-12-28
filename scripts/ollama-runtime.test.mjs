import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ollamaSettings, buildOllamaConfig, run, testTimeoutSeconds } from './ollama-runtime.mjs';

test('remote Basic auth stays out of generated provider configuration', () => {
  const settings = ollamaSettings({ OLLAMA_BASE_URL: 'https://example.test/v1/', OLLAMA_AUTH_USER: 'user', OLLAMA_AUTH_PASS: 'secret' });
  assert.equal(settings.base, 'https://example.test');
  assert.equal(settings.authorization, 'Basic ' + Buffer.from('user:secret').toString('base64'));
  const config = buildOllamaConfig(settings, 'gpt-oss:20b');
  assert.match(config, /wire_api = "responses"/);
  assert.match(config, /OLLAMA_AUTHORIZATION/);
  assert.ok(!config.includes('secret'));
  assert.ok(!config.includes(settings.authorization));
  assert.throws(() => ollamaSettings({ OLLAMA_BASE_URL: 'http://remote.test' }));
  assert.throws(() => ollamaSettings({ OLLAMA_BASE_URL: 'https://example.test', OLLAMA_AUTH_USER: 'user' }));
  assert.throws(() => ollamaSettings({ OLLAMA_BASE_URL: 'https://example.test', OLLAMA_AUTH_USER: 'a:b', OLLAMA_AUTH_PASS: 'secret' }));
  assert.throws(() => ollamaSettings({ OLLAMA_BASE_URL: 'https://example.test', OLLAMA_CODEX_HOME: path.join(os.homedir(), '.codex') }));
  assert.throws(() => ollamaSettings({ OLLAMA_BASE_URL: 'https://user:secret@example.test' }), error => !error.message.includes('secret'));
  assert.doesNotMatch(buildOllamaConfig(ollamaSettings({ OLLAMA_BASE_URL: 'http://127.0.0.1:11434' }), 'some:3b'), /env_http_headers/);
});

test('timeout uses the configured integer within a bounded range', () => {
  assert.equal(testTimeoutSeconds({}), 300);
  assert.equal(testTimeoutSeconds({ OLLAMA_TEST_TIMEOUT_SECONDS: '180' }), 180);
  assert.equal(testTimeoutSeconds({ OLLAMA_TEST_TIMEOUT_SECONDS: '900' }), 900);
  for (const timeout of ['9', '901', '0', '-1', '1e2', '120.5', '???']) {
    assert.throws(() => testTimeoutSeconds({ OLLAMA_TEST_TIMEOUT_SECONDS: timeout }), /OLLAMA_TEST_TIMEOUT_SECONDS/);
  }
});

test('catalog, text and synthetic tool probes, and isolated setup preserve MCP', async () => {
  const originalFetch = globalThis.fetch;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'az-ollama-'));
  const env = { OLLAMA_BASE_URL: 'https://example.test', OLLAMA_CODEX_HOME: home, FRAPPE_BENCH_PATH: path.join(home, 'nonexistent') };
  let tools = true;
  let text = 'OK';
  let toolCall = true;
  let status = 'completed';
  let badCatalog = false;
  globalThis.fetch = async (url, options) => {
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    if (url.endsWith('/api/tags')) return Response.json(badCatalog ? {} : { models: [{ name: 'gpt-oss:20b' }, { name: 'gpt-oss:20b' }, null] });
    if (url.endsWith('/api/show')) return Response.json({ capabilities: tools ? ['tools'] : [] });
    assert.ok(url.endsWith('/v1/responses'));
    const body = JSON.parse(options.body);
    assert.equal(body.store, false);
    assert.equal(body.stream, false);
    if (body.tools) {
      assert.equal(body.tools[0].name, 'az_ollama_connection_check');
      return Response.json({ status, output: toolCall ? [{ type: 'function_call', name: body.tools[0].name, call_id: 'mock-call', arguments: '{"marker":"OK"}' }] : [] });
    }
    return Response.json({ status, output: [{ content: [{ type: 'output_text', text }] }] });
  };
  try {
    assert.equal((await run('catalog', '', env)).models.length, 1);
    badCatalog = true;
    await assert.rejects(run('catalog', '', env), /قائمة نماذج/);
    badCatalog = false;
    const probed = await run('probe', 'gpt-oss:20b', env);
    assert.equal(probed.agentReady, true);
    assert.equal(probed.timeoutSeconds, 300);
    assert.ok(probed.elapsedMs >= probed.textElapsedMs);
    text = 'not OK';
    await assert.rejects(run('probe', 'gpt-oss:20b', env), /لم يصل نص/);
    text = 'OK';
    status = 'incomplete';
    await assert.rejects(run('probe', 'gpt-oss:20b', env), /لم يكتمل/);
    status = 'completed';
    await assert.rejects(run('setup', 'missing', env), /غير موجود/);
    const filename = path.join(home, 'config.toml');
    toolCall = false;
    assert.equal((await run('probe', 'gpt-oss:20b', env)).agentReady, false);
    await assert.rejects(run('setup', 'gpt-oss:20b', env), /استدعاء الأداة/);
    await assert.rejects(fs.stat(filename), { code: 'ENOENT' });
    toolCall = true;
    await run('setup', 'gpt-oss:20b', env);
    const extra = '\n# preserve this comment\n[mcp_servers.frappe]\ncommand = "node"\n';
    await fs.appendFile(filename, extra);
    const previous = await fs.readFile(filename, 'utf8');
    await run('setup', 'gpt-oss:20b', env);
    assert.equal(await fs.readFile(filename, 'utf8'), previous);
    tools = false;
    assert.equal((await run('probe', 'gpt-oss:20b', env)).agentReady, false);
    await assert.rejects(run('setup', 'gpt-oss:20b', env), /دعم الأدوات/);
    tools = true;
    await fs.writeFile(filename, previous.replace('name = "Ollama"', 'name = "Custom"'));
    const edited = await fs.readFile(filename, 'utf8');
    await assert.rejects(run('setup', 'gpt-oss:20b', env), /معدل يدويًا/);
    assert.equal(await fs.readFile(filename, 'utf8'), edited);
  } finally { globalThis.fetch = originalFetch; await fs.rm(home, { recursive: true, force: true }); }
});

test('real HTTP loopback confirms Basic auth, refuses redirects, and reports safe gateway errors', async () => {
  let mode = 'ok';
  let requestCount = 0;
  const auth = 'Basic ' + Buffer.from('codex:fake-test-pass').toString('base64');
  const server = http.createServer((req, res) => {
    requestCount++;
    assert.equal(req.headers.authorization, auth);
    if (mode === 'unauthorized') { res.writeHead(401); return res.end('ignored fake-test-pass'); }
    if (mode === 'redirect') { res.writeHead(302, { Location: '/other' }); return res.end(); }
    if (mode === 'malformed') { res.writeHead(200); return res.end('<html>bad gateway</html>'); }
    assert.equal(req.url, '/api/tags');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ models: [{ name: 'granite4:micro', size: 2100000000 }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const env = { OLLAMA_BASE_URL: 'http://127.0.0.1:' + server.address().port, OLLAMA_AUTH_USER: 'codex', OLLAMA_AUTH_PASS: 'fake-test-pass' };
  try {
    const result = await run('catalog', '', env);
    assert.equal(result.models[0].name, 'granite4:micro');
    assert.ok(!JSON.stringify(result).includes('fake-test-pass'));
    mode = 'unauthorized';
    await assert.rejects(run('catalog', '', env), e => /HTTP 401/.test(e.message) && !e.message.includes('fake-test-pass'));
    mode = 'redirect';
    await assert.rejects(run('catalog', '', env), /تعذر الوصول/);
    assert.equal(requestCount, 3);
    mode = 'malformed';
    await assert.rejects(run('catalog', '', env), /JSON/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
