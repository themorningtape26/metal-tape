import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
const source = await readFile(new URL('../worker.js', import.meta.url), 'utf8');
const { default: worker } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
const timeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = () => timeout(30);
const rss = '<rss><channel><item><title>ARCHSPIRE announces new album</title><link>https://example.com/story</link><pubDate>Mon, 07 Dec 2026 00:00:00 GMT</pubDate><description>New metal album</description></item></channel></rss>';
let cached;
globalThis.caches = { default: { match: async () => cached?.clone(), put: async (_, value) => { cached = value; } } };
let requests = 0;
globalThis.fetch = async (url, options) => {
  requests++;
  if (url.includes('blabbermouth')) return new Response(rss);
  return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
};
const keepAlive = setInterval(() => {}, 1000);
try {
  const result = await worker.fetch(new Request('https://example.com/api/feed'), {});
  const data = await result.json();
  assert.equal(result.status, 200);
  assert.equal(requests, 17);
  assert.equal(data.stories.length, 1);
  assert.equal(data.stories[0].source, 'BLABBERMOUTH');
  const second = await worker.fetch(new Request('https://example.com/api/feed'), {});
  assert.deepEqual(await second.json(), data);
  assert.equal(requests, 17);
  assert.equal(second.headers.get('Access-Control-Allow-Origin'), '*');
  console.log('PASS: 16 stalled sources time out; healthy story returns; cache avoids refetch and preserves CORS.');
} finally { clearInterval(keepAlive); }
