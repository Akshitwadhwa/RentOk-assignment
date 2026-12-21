import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { openStore } from '../src/store.js';
import { gateway } from '../src/gateway.js';
import { providers } from '../src/providers.js';

import { before, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';

// Private socket only. Never use the application's database for tests.
const dir = mkdtempSync('/tmp/rentok-test-');
const testUrl =
  'postgresql://' +
  encodeURIComponent(userInfo().username) +
  '@localhost/postgres?host=' +
  encodeURIComponent(dir);
before(() => {
  execFileSync('initdb', [
    '-D',
    dir,
    '-A',
    'trust',
    '--no-sync',
    '--locale=C',
    '-E',
    'UTF8',
  ]);
  execFileSync('pg_ctl', [
    '-D',
    dir,
    '-l',
    dir + '/server.log',
    '-o',
    `-k ${dir} -h ''`,
    'start',
  ]);
});
after(() => {
  execFileSync('pg_ctl', ['-D', dir, '-m', 'fast', 'stop']);
  rmSync(dir, { recursive: true });
});

async function setup(t, cap, primary, secondary) {
  const db = await openStore(testUrl);
  const key = await db.issue(t.name, cap);
  const calls = [];
  const routes = providers(
    { OPENAI_API_KEY: 'primary', GEMINI_API_KEY: 'secondary' },
    async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      if (url.endsWith('/input_tokens'))
        return Response.json({ input_tokens: 4 });
      if (url.endsWith('/responses')) return primary();
      if (url.endsWith(':countTokens'))
        return Response.json({ totalTokens: 5 });
      if (secondary && url.endsWith(':generateContent')) return secondary();
      if (url.endsWith(':generateContent'))
        return Response.json({
          candidates: [{ content: { parts: [{ text: 'hello' }] } }],
          usageMetadata: { promptTokenCount: 5, totalTokenCount: 9 },
        });
      throw Error('Unexpected request');
    },
  );
  const server = gateway(db, routes).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    return db.close();
  });
  async function request(path = '/chat', token = key, limit = 16, model, prompt = 'Debug this query') {
    const response = await fetch(
      'http://127.0.0.1:' + server.address().port + path,
      {
        headers: { Authorization: 'Bearer ' + token },
        ...((path === '/chat' || path === '/chat?view=chat') && {
          method: 'POST',
          body: JSON.stringify({
            prompt,
            max_output_tokens: limit,
            model,
          }),
        }),
      },
    );
    return { status: response.status, data: await response.json() };
  }
  return { db, calls, request, key };
}
const success = () =>
  Response.json({
    output: [{ content: [{ type: 'output_text', text: 'hi' }] }],
    usage: { input_tokens: 4, output_tokens: 3 },
  });

test('invalid keys and invalid token limits never reach a provider', async (t) => {
  const { request, calls } = await setup(t, 100, success);
  assert.equal((await request('/chat', 'bad')).status, 401);
  assert.equal((await request('/chat', undefined, -1)).status, 400);
  assert.equal(calls.length, 0);
});

test('one remaining reservation cannot be spent twice, actual usage replaces hold', async (t) => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const { request, db, calls } = await setup(t, 20, async () => {
    started.resolve();
    await gate.promise;
    return success();
  });
  const first = request();
  await started.promise;
  const second = await request();
  gate.resolve();
  assert.equal(second.status, 429);
  assert.equal((await first).status, 200);
  assert.equal(calls[1].body.max_output_tokens, 16);
  assert.equal(calls[1].headers.Authorization, 'Bearer primary');
  const usage = (await request('/usage')).data;
  assert.equal(usage.used, 7);
  assert.equal(usage.estimated_usd, 0.0000165);
  assert.equal(usage.remaining, 13);
  assert.equal((await request()).status, 429);
  assert.equal(
    (await request('/usage', await db.issue('bob', 100))).data.used,
    0,
  );
  await db.setCap(t.name, 27);
  assert.equal((await request()).status, 200);
});

test('OpenAI rejection releases hold, Gemini counts independently', async (t) => {
  const { request, calls } = await setup(
    t,
    21,
    () => new Response('secret', { status: 429 }),
  );
  const result = await request();
  assert.equal(result.data.text, 'hello');
  assert.equal(result.data.estimated_usd, 0.00000725);
  assert.ok(
    result.data.rate_comparison.includes('Input $0.75 → $0.25 (66.7% less)'),
  );
  assert.ok(
    result.data.rate_comparison.includes('Output $4.50 → $1.50 (66.7% less)'),
  );
  assert.equal(calls[3].headers['x-goog-api-key'], 'secondary');
  assert.equal(calls[3].body.generationConfig.maxOutputTokens, 16);
  assert.equal((await request('/usage')).data.remaining, 12);
});

test('fallback cannot bypass cap', async (t) => {
  const { request, calls } = await setup(
    t,
    20,
    () => new Response(null, { status: 429 }),
  );
  assert.equal((await request()).status, 429);
  assert.equal(calls.length, 3);
});

test('timeout offers an affordable switch and waits for caller confirmation', async (t) => {
  const { request, calls, key } = await setup(t, 41, () => {
    throw new DOMException('deadline', 'TimeoutError');
  });
  const { status, data } = await request();
  assert.equal(status, 504);
  assert.equal(data.suggested_model, 'gemini-3.1-flash-lite');
  assert.equal(data.remaining_tokens, 21);
  assert.ok(data.message.includes('21 tokens (5 input + up to 16 output)'));
  assert.ok(data.rate_comparison.includes('66.7% less'));
  assert.equal(calls.length, 3);
  assert.ok(calls[2].url.endsWith(':countTokens'));
  assert.equal(
    (await request('/chat', key, 16, data.suggested_model)).data.text,
    'hello',
  );
  const usage = (await request('/usage')).data;
  assert.equal(usage.held, 20);
  assert.equal(usage.used, 9);
});

test('switching from Gemini to GPT discloses the higher rates before generation', async (t) => {
  const { request, key, calls } = await setup(
    t,
    41,
    success,
    () => new Response(null, { status: 504 }),
  );
  const { status, data } = await request(
    '/chat',
    key,
    16,
    'gemini-3.1-flash-lite',
  );
  assert.equal(status, 504);
  assert.equal(data.suggested_model, 'gpt-5.4-mini');
  assert.ok(data.rate_comparison.includes('Input $0.25 → $0.75 (200.0% more)'));
  assert.ok(
    data.rate_comparison.includes('Output $1.50 → $4.50 (200.0% more)'),
  );
  assert.equal(calls.length, 3);
});

test('insufficient fallback balance preserves timeout and never suggests a switch', async (t) => {
  const { request, calls } = await setup(
    t,
    40,
    () => new Response(null, { status: 504 }),
  );
  const { status, data } = await request();
  assert.equal(status, 504);
  assert.equal(data.error, 'provider_timeout');
  assert.equal(data.suggested_model, undefined);
  assert.equal(data.rate_comparison, undefined);
  assert.equal(data.remaining_tokens, 20);
  assert.equal(calls.length, 3);
});

test('a switch checks the budget again and rejects unknown models', async (t) => {
  const { request, key, db, calls } = await setup(
    t,
    41,
    () => new Response(null, { status: 408 }),
  );
  assert.equal((await request('/chat', key, 16, 'other')).status, 400);
  assert.equal(calls.length, 0);
  const { data } = await request();
  await db.setCap(t.name, 40);
  assert.equal(
    (await request('/chat', key, 16, data.suggested_model)).status,
    429,
  );
  assert.ok(calls.every((call) => !call.url.endsWith(':generateContent')));
});

test('refusal does not trigger another model', async (t) => {
  const { request, calls } = await setup(t, 100, () =>
    Response.json({
      output: [{ content: [{ type: 'refusal' }] }],
      usage: { input_tokens: 4, output_tokens: 1 },
    }),
  );
  assert.equal((await request()).status, 422);
  assert.equal(calls.length, 2);
});

test('both providers unavailable returns sanitized error', async (t) => {
  const db = await openStore(testUrl);
  const key = await db.issue(t.name, 100);
  const routes = providers({}, async () => {
    throw Error('private details');
  });
  const server = gateway(db, routes).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    return db.close();
  });
  const response = await fetch(
    'http://127.0.0.1:' + server.address().port + '/chat',
    {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key },
      body: JSON.stringify({ prompt: 'hi', max_output_tokens: 16 }),
    },
  );
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'providers_unavailable' });
});

test('concurrent connections compete for one PostgreSQL reservation', async (t) => {
  const first = await openStore(testUrl);
  const second = await openStore(testUrl);
  t.after(() => Promise.all([first.close(), second.close()]));
  const key = await first.issue(t.name, 100);
  const id = await second.authenticate(key);
  const results = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      (i % 2 ? first : second).reserve(id, String(i), 'test', 100),
    ),
  );
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal((await second.usage(id)).held, 100);
});

test('chat page serves only the UI and checks configured providers per request', async (t) => {
  const db = await openStore(testUrl);
  const key = await db.issue(t.name, 100);
  let active = [];
  const server = gateway(db, () => active).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    return db.close();
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const page = await (await fetch(base)).text();
  assert.match(page, /Enter your key/);
  assert.match(page, /select id="model"/);
  const models = async () => (await fetch(base + '/models')).json();
  assert.deepEqual(await models(), { models: [] });
  assert.match(page, /Enter the personal key your administrator gave you/);
  assert.doesNotMatch(page, /virtual key/i);
  assert.match(page, /fetch\('\/account'/);
  assert.match(page, /fetch\('\/chat\?view=chat'/);
  assert.doesNotMatch(page, /tokens left|input_tokens|output_tokens|data\.remaining|data\.message|fetch\('\/usage'/i);
  assert.equal((await fetch(base + '/.env')).status, 404);
  const chat = () =>
    fetch(base + '/chat', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key },
      body: JSON.stringify({ prompt: 'hi', max_output_tokens: 16 }),
    });
  assert.equal((await chat()).status, 503);
  active = providers({ OPENAI_API_KEY: 'test' }, async (url) =>
    url.endsWith('/input_tokens')
      ? Response.json({ input_tokens: 4 })
      : success(),
  ).slice(0, 1);
  assert.deepEqual(await models(), { models: ['gpt-5.4-mini'] });
  assert.equal((await (await chat()).json()).text, 'hi');
});

test('user spending includes idle keys and totals metered attempts independently of holds', async (t) => {
  const { Client } = await import('pg');
  const db = await openStore(testUrl);
  const client = new Client({ connectionString: testUrl });
  await client.connect();
  t.after(() => Promise.all([client.end(), db.close()]));
  const id = await db.authenticate(await db.issue('spending-test', 100));
  const idle = await db.authenticate(await db.issue('idle-test', 100));
  for (const cost of [90000, 12345]) {
    const attempt = await db.reserve(id, String(cost), 'test', 36);
    await db.finish(attempt, 'ok', { input: 12, output: 18, cost });
  }
  await db.reserve(id, 'pending', 'test', 25);
  const { rows } = await client.query(
    'SELECT * FROM user_spending WHERE key_id IN ($1,$2) ORDER BY key_id',
    [id, idle],
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    username: 'spending-test',
    key_id: id,
    total_spent_usd: '0.000102345',
    tokens_used: '60',
    tokens_remaining: '15',
    tokens_on_hold: '25',
    token_budget: '100',
  });
  assert.equal(rows[1].total_spent_usd, '0.000000000');
  assert.equal(rows[1].tokens_remaining, '100');
});

test('Auto routes each prompt independently and manual selection wins', async (t) => {
  const { request, calls, key } = await setup(t, 5000, success);
  const ask = async (prompt, limit = 16, model) =>
    (await request('/chat', key, limit, model, prompt)).data;
  const cheap = 'gemini-3.1-flash-lite';
  const capable = 'gpt-5.4-mini';
  const routine = 'Translate hello to French';
  const first = await ask(routine);
  assert.equal(first.model, cheap);
  assert.equal(first.estimated_usd, 0.00000725);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.endsWith(':countTokens'));
  assert.equal((await ask('What is wrong with this SQL?')).model, capable);
  assert.equal((await ask('Unclear task')).model, capable);
  assert.equal((await ask(routine, 513)).model, capable);
  assert.equal((await ask('Summarize ' + 'x'.repeat(1200))).model, capable);
  assert.equal((await ask('Hi')).model, cheap);
  assert.equal((await ask(routine, 16, capable)).model, capable);
  assert.equal((await ask('Debug this', 16, cheap)).model, cheap);
});

test('Auto retries a rejected economy request on the capable provider', async (t) => {
  const { request, calls } = await setup(t, 21, success,
    () => new Response('', { status: 429 }));
  const { data } = await request('/chat', undefined, 16, undefined, 'Hello');
  assert.equal(data.model, 'gpt-5.4-mini');
  assert.match(data.routing_reason, /fallback/);
  assert.match(data.rate_comparison, /200.0% more/);
  assert.equal(calls.length, 4);
  assert.equal((await request('/usage')).data.remaining, 14);
});

test('chat sign-in, replies and limit errors keep usage in the metered API', async (t) => {
  const { request } = await setup(t, 20, success);
  assert.deepEqual((await request('/account')).data, { user: t.name });
  assert.equal((await request('/account', 'bad')).status, 401);
  const view = '/chat?view=chat';
  const reply = await request(view);
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.data, {
    text: 'hi', model: 'gpt-5.4-mini', truncated: false,
    routing_reason: 'Auto · Complex or unclear task',
  });
  assert.deepEqual(await request(view), {
    status: 429, data: { error: 'token_budget_exceeded' },
  });
  assert.equal((await request('/usage')).data.used, 7);
});

test('chat timeouts offer a switch without exposing reservations or balances', async (t) => {
  const { request, db } = await setup(t, 41, () => new Response(null, { status: 504 }));
  const view = '/chat?view=chat';
  const first = await request(view);
  assert.equal(first.status, 504);
  assert.equal(first.data.suggested_model, 'gemini-3.1-flash-lite');
  assert.match(first.data.price_change, /66.7% less/);
  assert.doesNotMatch(JSON.stringify(first.data), /tokens|reservation|remaining|balance/i);
  await db.setCap(t.name, 40);
  const next = await request(view);
  assert.deepEqual(next, {
    status: 504, data: { error: 'provider_timeout', model: 'gpt-5.4-mini' },
  });
});
