/**
 * NAICEWS Data API — Cloudflare Worker
 *
 * Serves airshed_data.json and drift_summary.json from Workers KV
 * with correct CORS headers so the Pages frontend can fetch them.
 *
 * Routes:
 *   GET /airshed_data.json   — main intelligence payload
 *   GET /drift_summary.json  — model health & drift metrics
 *   GET /health              — liveness probe (returns last write timestamps)
 */

const isAllowedOrigin = (origin) => {
  if (!origin) return false;
  // Allow all Cloudflare Pages preview + production deployments and local dev
  if (origin.endsWith('.pages.dev')) return true;
  if (origin === 'http://localhost:5173') return true;
  if (origin === 'http://localhost:4173') return true;
  return false;
};

const CORS_HEADERS = (origin) => ({
  'Access-Control-Allow-Origin': isAllowedOrigin(origin) ? origin : 'null',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  'Vary': 'Origin',
});

// Key names stored in the KV namespace
const KV_KEYS = {
  '/airshed_data.json': 'airshed_data',
  '/drift_summary.json': 'drift_summary',
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') ?? '';
    const cors = CORS_HEADERS(origin);

    // ── Preflight ────────────────────────────────────────────────────────────
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (request.method !== 'GET') {
      return new Response('Method Not Allowed', { status: 405, headers: cors });
    }

    // ── Health probe ─────────────────────────────────────────────────────────
    if (url.pathname === '/health') {
      const airshedMeta = await env.NAICEWS_DATA.getWithMetadata('airshed_data');
      const driftMeta   = await env.NAICEWS_DATA.getWithMetadata('drift_summary');
      const body = JSON.stringify({
        status: 'ok',
        airshed_data:   { stored: airshedMeta.value !== null, metadata: airshedMeta.metadata },
        drift_summary:  { stored: driftMeta.value  !== null, metadata: driftMeta.metadata  },
      });
      return new Response(body, {
        status: 200,
        headers: { ...cors, 'Content-Type': 'application/json' },
      });
    }

    // ── Data routes ──────────────────────────────────────────────────────────
    const kvKey = KV_KEYS[url.pathname];
    if (!kvKey) {
      return new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
        headers: { ...cors, 'Content-Type': 'application/json' },
      });
    }

    const { value, metadata } = await env.NAICEWS_DATA.getWithMetadata(kvKey);

    if (value === null) {
      return new Response(
        JSON.stringify({ error: 'Data not yet available — pipeline has not run yet.' }),
        { status: 503, headers: { ...cors, 'Content-Type': 'application/json' } },
      );
    }

    const lastModified = metadata?.updated_at
      ? new Date(metadata.updated_at).toUTCString()
      : new Date().toUTCString();

    return new Response(value, {
      status: 200,
      headers: {
        ...cors,
        'Content-Type': 'application/json',
        'Cache-Control': 'public, max-age=3600, stale-while-revalidate=300',
        'Last-Modified': lastModified,
      },
    });
  },
};
