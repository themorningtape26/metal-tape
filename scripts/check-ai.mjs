import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const root = new URL('../', import.meta.url);
const source = await readFile(new URL('worker.js', root), 'utf8');
const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
let calls = 0;
let mode = 'ok';
globalThis.fetch = async (url, opts) => {
  if (!url.includes('anthropic')) return new Response('', { status: 404 });
  calls++;
  const payload = JSON.parse(opts.body);
  assert.equal(payload.model, 'claude-haiku-5-5');
  assert.equal(payload.output_config.effort, 'low');
  assert.ok(opts.signal);
  if (mode === 'timeout') throw new DOMException('timeout', 'TimeoutError');
  if (mode === '401') return Response.json({ error: { message: 'should not leak upstream details' } }, { status: 401 });
  if (mode === 'empty') return Response.json({ content: [{ type: 'thinking', thinking: '' }], stop_reason: 'max_tokens' });
  return Response.json({ content: [{ type: 'text', text: 'A summary.' }], stop_reason: 'end_turn' });
};
for (const route of ['brief', 'summarize']) {
  const request = () => new Request('https://example.com/api/' + route, { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: 'Test' }], articleUrl: 'https://example.com/story' }) });
  const before = calls;
  assert.equal((await worker.fetch(request(), {})).status, 503);
  assert.equal(calls, before);
  for (const [scenario, status] of [['ok',200],['401',401],['timeout',504],['empty',502]]) {
    mode = scenario;
    const response = await worker.fetch(request(), { ANTHROPIC_API_KEY: 'test-key' });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    const data = await response.json();
    if (status !== 200) assert.ok(data.error.message);
  }
}
let clientSource = await readFile(new URL('app.js', root), 'utf8');
clientSource = clientSource.replace('window.MetalTape = MetalTape;', 'window.MetalTape = MetalTape; window.testState = state;');
const context = vm.createContext({ window: { MT: { WORKER: 'https://example.com' } }, document: { readyState: 'loading', addEventListener() {}, getElementById() { return null; } }, localStorage: { getItem() { return null; } }, console: { error() {} }, AbortSignal, DOMException, TypeError, SyntaxError, setTimeout, clearTimeout, URL, fetch: async () => Response.json({ error: { message: 'AI authentication failed.' } }, { status: 401 }) });
vm.runInContext(clientSource, context);
const state = context.window.testState;
state.news = [{ id: 1, url: 'https://example.com/story', band: 'Test' }];
await context.window.MetalTape.runSummarize(1);
assert.equal(state.summaryLoading, false);
assert.match(state.summaryText, /authentication failed/);
state.searchQuery = 'Test';
await context.window.MetalTape.runAiSearch();
assert.equal(state.aiLoading, false);
assert.match(state.aiError, /authentication failed/);
context.fetch = async () => { throw new DOMException('timeout','TimeoutError'); };
state.summaryFor = null;
await context.window.MetalTape.runSummarize(1);
assert.equal(state.summaryLoading, false);
assert.match(state.summaryText, /timed out/);
console.log('PASS: both AI routes handle success, missing secret, authentication errors, timeouts and truncated output; UI stops loading and shows authentication/timeout messages.');
