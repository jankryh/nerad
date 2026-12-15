/* global Request, Response, Headers */
// Cloudflare Worker entry: serves /api/* through the existing Vercel-style handlers,
// everything else falls through to static assets (SPA fallback is configured in wrangler.jsonc).
import departureboards from '../api/departureboards.js';
import vehicleposition from '../api/vehicleposition.js';

const ROUTES = {
  '/api/departureboards': departureboards,
  '/api/vehicleposition': vehicleposition,
};

// Only params the handlers read, so extra params cannot bust the edge cache.
const CACHE_KEY_PARAMS = ['ids[]', 'minutesBefore', 'limit', 'minutesAfter', 'mode', 'order', 'tripId'];
const ORIGIN_CACHE_CONTROL = 'x-origin-cache-control';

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
  const headers = new Headers({ 'x-content-type-options': 'nosniff' });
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
// stale-while-revalidate is not supported by the Cache API and is effectively dropped.
function edgeTtl(response) {
  const match = /s-maxage=(\d+)/.exec(response.headers.get('cache-control') ?? '');
  return response.status === 200 && match ? Number(match[1]) : 0;
}

function cacheKeyFor(url) {
  const key = new URL(url.origin + url.pathname);
  for (const name of CACHE_KEY_PARAMS) {
    for (const value of url.searchParams.getAll(name)) key.searchParams.append(name, value);
  }
  return new Request(key.toString(), { method: 'GET' });
}

// Edge directives (s-maxage, stale-while-revalidate, stale-if-error) are for the CDN only, like on Vercel:
// browsers honour stale-while-revalidate too, which would answer polls from the HTTP cache with old data.
const CLIENT_CACHE_CONTROL = 'public, max-age=0, must-revalidate';

function toClient(response) {
  const cacheControl = response.headers.get('cache-control') ?? '';
  if (/s-maxage|stale-while-revalidate|stale-if-error/.test(cacheControl)) {
    response.headers.set('cache-control', CLIENT_CACHE_CONTROL);
  }
  return response;
}

// The edge copy carries a max-age for the Cache API (and the zone's Browser Cache TTL rewrites it);
// browsers must never see it, otherwise polling is answered from the HTTP cache with frozen data.
function fromEdgeCache(cached) {
  const response = new Response(cached.body, cached);
  response.headers.set('cache-control', cached.headers.get(ORIGIN_CACHE_CONTROL) ?? 'no-cache');
  response.headers.delete(ORIGIN_CACHE_CONTROL);
  return toClient(response);
}

// Missing hashed assets must 404, not fall back to the SPA shell (the SW would cache HTML as JS).
async function serveAsset(request, url, env) {
  const response = await env.ASSETS.fetch(request);
  if (url.pathname.startsWith('/assets/') && response.headers.get('content-type')?.includes('text/html')) {
    return new Response('Not found', {
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }
  return response;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const handler = ROUTES[url.pathname];
    if (!handler) {
      if (url.pathname.startsWith('/api/')) {
        return Response.json({ error: 'Not found' }, {
          status: 404,
          headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
        });
      }
      return serveAsset(request, url, env);
    }

    const cache = globalThis.caches?.default;
    const cacheKey = cacheKeyFor(url);
    if (request.method === 'GET' && cache) {
      const cached = await cache.match(cacheKey);
      if (cached) return fromEdgeCache(cached);
    }

    // Handlers read process.env (Vercel); bridge the Worker secret.
    globalThis.process ??= { env: {} };
    globalThis.process.env ??= {};
    globalThis.process.env.PID_API_KEY = env.PID_API_KEY;

    const { res, toResponse } = createResponse();
    await handler({ method: request.method, query: toQuery(url.searchParams) }, res);
    const response = toResponse();

    const ttl = edgeTtl(response);
    if (request.method === 'GET' && ttl && cache) {
      const stored = new Response(response.clone().body, response);
      stored.headers.set(ORIGIN_CACHE_CONTROL, response.headers.get('cache-control'));
      stored.headers.set('cache-control', `public, max-age=${ttl}`);
      ctx.waitUntil(cache.put(cacheKey, stored));
    }
    return toClient(response);
  },
};
