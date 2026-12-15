/* global Request, Response, Headers */
// Cloudflare Worker entry: serves /api/* through the existing Vercel-style handlers,
// everything else falls through to static assets (SPA fallback is configured in wrangler.jsonc).
import departureboards from '../api/departureboards.js';
import vehicleposition from '../api/vehicleposition.js';

const ROUTES = {
  '/api/departureboards': departureboards,
  '/api/vehicleposition': vehicleposition,
};

// Vercel-style req.query: repeated keys become arrays.
function toQuery(searchParams) {
  const query = {};
  for (const [key, value] of searchParams) {
    if (key in query) {
      query[key] = [].concat(query[key], value);
    } else {
      query[key] = value;
    }
  }
  return query;
}

// Minimal Vercel res shim: status/setHeader/json/send, resolved into a Fetch Response.
function createResponse() {
  let status = 200;
  let body = null;
  const headers = new Headers();
  const res = {
    status(code) { status = code; return res; },
    setHeader(name, value) { headers.set(name, value); return res; },
    json(data) {
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
      body = JSON.stringify(data);
      return res;
    },
    send(data) { body = data; return res; },
  };
  return { res, toResponse: () => new Response(body, { status, headers }) };
}

// Vercel's edge honoured s-maxage; emulate it with the Workers Cache API (custom domain only).
function edgeTtl(response) {
  const match = /s-maxage=(\d+)/.exec(response.headers.get('cache-control') ?? '');
  return response.status === 200 && match ? Number(match[1]) : 0;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const handler = ROUTES[url.pathname];
    if (!handler) {
      if (url.pathname.startsWith('/api/')) {
        return Response.json({ error: 'Not found' }, { status: 404, headers: { 'cache-control': 'no-store' } });
      }
      return env.ASSETS.fetch(request);
    }

    const cache = globalThis.caches?.default;
    const cacheKey = new Request(url.toString(), { method: 'GET' });
    if (request.method === 'GET' && cache) {
      const cached = await cache.match(cacheKey);
      if (cached) return cached;
    }

    // Handlers read process.env (Vercel); bridge the Worker secret.
    globalThis.process ??= { env: {} };
    globalThis.process.env ??= {};
    globalThis.process.env.PID_API_KEY = env.PID_API_KEY;

    const { res, toResponse } = createResponse();
    await handler({ method: request.method, query: toQuery(url.searchParams) }, res);
    const response = toResponse();

    const ttl = edgeTtl(response);
    if (ttl && cache) {
      const stored = new Response(response.clone().body, response);
      stored.headers.set('cache-control', `public, max-age=${ttl}`);
      ctx.waitUntil(cache.put(cacheKey, stored));
    }
    return response;
  },
};
