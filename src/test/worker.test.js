// @vitest-environment node
/* global Request, Response */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index.js';

const BOARD_URL = 'https://nerad.kryhut.dev/api/departureboards?ids%5B%5D=U2823Z301&limit=5';

function upstreamOk(body = '{"departures":[]}') {
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
}

// Map-backed stand-in for caches.default (undefined under vitest node).
function fakeEdgeCache() {
  const store = new Map();
  return {
    store,
    match: vi.fn(async (req) => store.get(req.url)?.clone()),
    put: vi.fn(async (req, res) => { store.set(req.url, res); }),
  };
}

describe('cloudflare worker adapter', () => {
  const upstreamFetch = vi.fn();
  let env;
  let ctx;

  beforeEach(() => {
    upstreamFetch.mockReset();
    vi.stubGlobal('fetch', upstreamFetch);
    env = {
      PID_API_KEY: 'test-key',
      ASSETS: { fetch: vi.fn(async () => new Response('asset', { status: 200, headers: { 'content-type': 'text/javascript' } })) },
    };
    ctx = { waitUntil: vi.fn((promise) => promise) };
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('serves non-api paths from static assets', async () => {
    const res = await worker.fetch(new Request('https://nerad.kryhut.dev/'), env, ctx);
    expect(await res.text()).toBe('asset');
    expect(env.ASSETS.fetch).toHaveBeenCalledOnce();
  });

  it('returns 404 instead of the SPA shell for missing hashed assets', async () => {
    env.ASSETS.fetch.mockResolvedValue(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    const res = await worker.fetch(new Request('https://nerad.kryhut.dev/assets/index-old.js'), env, ctx);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).not.toContain('text/html');
  });

  it('keeps the SPA fallback for navigations outside /assets', async () => {
    env.ASSETS.fetch.mockResolvedValue(new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    const res = await worker.fetch(new Request('https://nerad.kryhut.dev/some/route'), env, ctx);
    expect(res.status).toBe(200);
  });

  it('returns 404 json for unknown api paths', async () => {
    const res = await worker.fetch(new Request('https://nerad.kryhut.dev/api/nope'), env, ctx);
    expect(res.status).toBe(404);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });

  it('proxies departureboards with the secret and maps ids[] query', async () => {
    upstreamFetch.mockResolvedValue(upstreamOk());
    const res = await worker.fetch(new Request(BOARD_URL), env, ctx);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"departures":[]}');
    expect(res.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    const [url, init] = upstreamFetch.mock.calls[0];
    expect(String(url)).toContain('ids%5B%5D=U2823Z301');
    expect(init.headers['X-Access-Token']).toBe('test-key');
  });

  it('passes handler validation errors through', async () => {
    const res = await worker.fetch(new Request('https://nerad.kryhut.dev/api/departureboards?ids%5B%5D=BAD'), env, ctx);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid query parameters.' });
    expect(upstreamFetch).not.toHaveBeenCalled();
  });

  it('rejects non-GET methods', async () => {
    const res = await worker.fetch(
      new Request('https://nerad.kryhut.dev/api/vehicleposition?tripId=1_2', { method: 'POST' }),
      env,
      ctx,
    );
    expect(res.status).toBe(405);
  });

  describe('edge cache', () => {
    let cache;

    beforeEach(() => {
      cache = fakeEdgeCache();
      vi.stubGlobal('caches', { default: cache });
    });

    it('stores a 200 and serves the HIT without a browser max-age', async () => {
      upstreamFetch.mockResolvedValue(upstreamOk());
      const miss = await worker.fetch(new Request(BOARD_URL), env, ctx);
      expect(cache.put).toHaveBeenCalledOnce();
      expect(miss.headers.get('cache-control')).not.toMatch(/s-maxage|stale-while-revalidate/);

      // Simulate the zone Browser Cache TTL rewriting the stored header.
      const [key] = [...cache.store.keys()];
      const stored = cache.store.get(key);
      const rewritten = new Response(stored.body, stored);
      rewritten.headers.set('cache-control', 'public, max-age=14400');
      cache.store.set(key, rewritten);

      const hit = await worker.fetch(new Request(BOARD_URL), env, ctx);
      expect(upstreamFetch).toHaveBeenCalledOnce();
      expect(await hit.text()).toBe('{"departures":[]}');
      const cacheControl = hit.headers.get('cache-control');
      expect(cacheControl).not.toMatch(/(^|[ ,])max-age=[1-9]/);
      expect(cacheControl).not.toMatch(/s-maxage|stale-while-revalidate/);
      expect(cacheControl).toBe('public, max-age=0, must-revalidate');
      expect(hit.headers.get('x-origin-cache-control')).toBeNull();
    });

    it('does not store error responses', async () => {
      upstreamFetch.mockResolvedValue(new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } }));
      const res = await worker.fetch(new Request(BOARD_URL), env, ctx);
      expect(res.status).toBe(503);
      expect(cache.put).not.toHaveBeenCalled();
    });

    it('ignores unknown query params in the cache key', async () => {
      upstreamFetch.mockResolvedValue(upstreamOk());
      await worker.fetch(new Request(BOARD_URL), env, ctx);
      await worker.fetch(new Request(`${BOARD_URL}&bust=123`), env, ctx);
      expect(upstreamFetch).toHaveBeenCalledOnce();
    });
  });
});
