// @vitest-environment node
/* global Request, Response */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../../worker/index.js';

const env = {
  PID_API_KEY: 'test-key',
  ASSETS: { fetch: vi.fn(async () => new Response('asset', { status: 200 })) },
};
const ctx = { waitUntil: vi.fn() };

describe('cloudflare worker adapter', () => {
  const upstreamFetch = vi.fn();

  beforeEach(() => {
    upstreamFetch.mockReset();
    env.ASSETS.fetch.mockClear();
    vi.stubGlobal('fetch', upstreamFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('serves non-api paths from static assets', async () => {
    const res = await worker.fetch(new Request('https://nerad.kryhut.dev/'), env, ctx);
    expect(await res.text()).toBe('asset');
    expect(env.ASSETS.fetch).toHaveBeenCalledOnce();
  });

  it('returns 404 json for unknown api paths', async () => {
    const res = await worker.fetch(new Request('https://nerad.kryhut.dev/api/nope'), env, ctx);
    expect(res.status).toBe(404);
    expect(env.ASSETS.fetch).not.toHaveBeenCalled();
  });

  it('proxies departureboards with the secret and maps ids[] query', async () => {
    upstreamFetch.mockResolvedValue(new Response('{"departures":[]}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const res = await worker.fetch(
      new Request('https://nerad.kryhut.dev/api/departureboards?ids%5B%5D=U2823Z301&limit=5'),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"departures":[]}');
    expect(res.headers.get('cache-control')).toContain('s-maxage=15');
    const [url, init] = upstreamFetch.mock.calls[0];
    expect(String(url)).toContain('ids%5B%5D=U2823Z301');
    expect(init.headers['X-Access-Token']).toBe('test-key');
  });

  it('passes handler validation errors through', async () => {
    const res = await worker.fetch(
      new Request('https://nerad.kryhut.dev/api/departureboards?ids%5B%5D=BAD'),
      env,
      ctx,
    );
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
});
