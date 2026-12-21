import { selectRoutes } from './router.js';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

function isTimeout(error) {
  return (
    error.name === 'TimeoutError' ||
    [408, 504].includes(error.status) ||
    [
      'ETIMEDOUT',
      'UND_ERR_CONNECT_TIMEOUT',
      'UND_ERR_HEADERS_TIMEOUT',
      'UND_ERR_BODY_TIMEOUT',
    ].includes(error.cause?.code ?? error.code)
  );
}

// Compare the same number of tokens. The two models may generate different answers.
function compareRates(from, to) {
  const dollars = (n) => '$' + (n / 1000).toFixed(2);
  const change = (kind) => {
    const oldRate = from.rates[kind],
      newRate = to.rates[kind];
    if (newRate === oldRate) return 'same';
    const percent = Math.abs(((newRate - oldRate) / oldRate) * 100).toFixed(1);
    return percent + '% ' + (newRate < oldRate ? 'less' : 'more');
  };
  const describe = (kind) =>
    dollars(from.rates[kind]) + ' → ' + dollars(to.rates[kind]) + ' (' + change(kind) + ')';
  const models = from.model + ' → ' + to.model;
  return {
    rate_comparison: models + ' · USD per million tokens\nInput ' + describe('input') +
      ' · Output ' + describe('output') + '\nActual token counts and total cost may differ.',
    price_change: models + '\nInput price: ' + change('input') + ' · Output price: ' + change('output'),
  };
}

async function timeoutResponse(
  store,
  id,
  requestId,
  route,
  alternative,
  prompt,
  limit,
) {
  const message = route.model + ' timed out. No answer was received.';
  const info = {
    error: 'provider_timeout',
    request_id: requestId,
    model: route.model,
    message,
  };
  if (!alternative) return [504, info];

  // Count only. The caller decides whether to pay for another generation.
  let count;
  try {
    count = await alternative.count(prompt);
  } catch {
    return [504, info];
  }
  if (!Number.isSafeInteger(count) || count < 0) return [504, info];
  const { remaining } = await store.usage(id);
  const required = count + limit;
  if (remaining < required) {
    return [
      504,
      {
        ...info,
        remaining_tokens: remaining,
        message:
          message +
          ' You have ' +
          remaining +
          ' tokens available. Switching to ' +
          alternative.model +
          ' would require ' +
          required +
          '.',
      },
    ];
  }
  return [
    504,
    {
      ...info,
      remaining_tokens: remaining,
      suggested_model: alternative.model,
      ...compareRates(route, alternative),
      message:
        message +
        ' Would you like to switch to ' +
        alternative.model +
        '? This needs a reservation of ' +
        required +
        ' tokens (' +
        count +
        ' input + up to ' +
        limit +
        ' output).',
    },
  ];
}

async function complete(store, routes, id, prompt, limit, model) {
  const requestId = randomUUID();
  const exhausted = [429, { error: 'token_budget_exceeded' }];
  if ((await store.usage(id)).remaining < limit) return exhausted;

  const { selected, reason } = selectRoutes(routes, prompt, limit, model);
  if (!selected.length) return [400, { error: 'unsupported_model' }];
  const alternative = routes.find((r) => r !== selected[0]);
  for (const route of selected) {
    const onTimeout = () =>
      timeoutResponse(
        store,
        id,
        requestId,
        route,
        route === selected[0] ? alternative : undefined,
        prompt,
        limit,
      );
    let count;
    try {
      count = await route.count(prompt);
    } catch (error) {
      if (isTimeout(error)) return onTimeout();
      continue;
    }
    if (!Number.isSafeInteger(count) || count < 0) continue;
    const attempt = await store.reserve(
      id,
      requestId,
      route.model,
      count + limit,
    );
    if (!attempt) return exhausted;

    let result;
    try {
      result = await route.generate(prompt, limit);
    } catch (error) {
      // A timeout or server error can hide a billed generation. Keep its hold.
      const rejected = [400, 401, 403, 404, 422, 429].includes(error.status);
      await store.finish(attempt, rejected ? 'rejected' : 'unknown');
      if (isTimeout(error)) return onTimeout();
      continue;
    }
    const { usage, text, blocked, truncated } = result;
    await store.finish(
      attempt,
      !usage ? 'unknown' : blocked ? 'blocked' : text ? 'ok' : 'empty',
      usage,
    );
    if (blocked) return [422, { error: 'content_blocked' }];
    if (!usage || !text) continue;
    return [
      200,
      {
        request_id: requestId,
        model: route.model,
        routing_reason: route === selected[0] ? reason : 'Auto · Provider fallback',
        ...(route !== selected[0] && compareRates(selected[0], route)),
        text,
        truncated,
        input_tokens: usage.input,
        output_tokens: usage.output,
        estimated_usd: usage.cost / 1e9,
      },
    ];
  }
  return [502, { error: 'providers_unavailable' }];
}

async function handle(req, store, source) {
  const path = req.method + ' ' + req.url;
  if (path === 'GET /health') return [200, { ok: true }];
  if (path === 'GET /models') {
    const routes = typeof source === 'function' ? source() : source;
    return [200, { models: routes.map((route) => route.model) }];
  }
  const chatView = path === 'POST /chat?view=chat';
  if (!chatView && !['GET /usage', 'GET /account', 'POST /chat'].includes(path))
    return [404, { error: 'not_found' }];
  const key = /^Bearer (rk_[a-f0-9]{64})$/i.exec(
    req.headers.authorization ?? '',
  )?.[1];
  const id = key && (await store.authenticate(key));
  if (!id) return [401, { error: 'invalid_key' }];
  if (path === 'GET /usage') return [200, await store.usage(id)];
  if (path === 'GET /account') return [200, { user: (await store.usage(id)).user }];

  let body = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 32768) return [413, { error: 'payload_too_large' }];
  }
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    return [400, { error: 'invalid_json' }];
  }
  const { prompt, model, max_output_tokens: limit = 256 } = data ?? {};
  if (
    typeof prompt !== 'string' ||
    !prompt.trim() ||
    !Number.isInteger(limit) ||
    limit < 16 ||
    limit > 4096
  ) {
    return [
      400,
      {
        error: chatView ? 'invalid_prompt' :
          'Provide a nonempty prompt and max_output_tokens between 16 and 4096',
      },
    ];
  }
  const routes = typeof source === 'function' ? source() : source;
  if (!routes.length) return [503, { error: 'provider_not_configured' }];
  const result = await complete(store, routes, id, prompt, limit, model);
  if (!chatView) return result;
  const [status, reply] = result;
  return [status, {
    text: reply.text,
    model: reply.model,
    routing_reason: reply.routing_reason,
    truncated: reply.truncated,
    error: reply.error,
    suggested_model: reply.suggested_model,
    price_change: reply.price_change,
  }];
}

const page = readFileSync(new URL('./chat.html', import.meta.url));
const scripts = new Map([
  [
    '/markdown.js',
    readFileSync(new URL(import.meta.resolve('markdown-it/browser'))),
  ],
  ['/format.js', readFileSync(new URL('./format.js', import.meta.url))],
]);
export function gateway(store, routes) {
  return createServer(async (req, res) => {
    if (req.method === 'GET' && scripts.has(req.url)) {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      return res.end(scripts.get(req.url));
    }
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      return res.end(page);
    }
    let response;
    try {
      response = await handle(req, store, routes);
    } catch {
      response = [500, { error: 'internal_error' }];
    }
    res.writeHead(response[0], {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(response[1]));
  });
}
