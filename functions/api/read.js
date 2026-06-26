// =============================================================================
// /api/read — GET proxy al Apps Script Web App.
// =============================================================================
// 1. Valida JWT de CF Access (defense-in-depth, CF Access ya validó en edge).
// 2. Valida Origin contra ALLOWED_ORIGIN.
// 3. Whitelist de `action` y de query params.
// 4. Rate-limit por IP (vía Cloudflare Rate Limit Binding, si está configurada).
// 5. Forward sin cache a Apps Script. Pass-through del body.
// =============================================================================

import { validateAccessJWT, originAllowed, jsonError } from '../_utils/jwt.js';

const READ_ACTIONS = new Set([
  'config', 'all', 'categorias', 'list_obligaciones', 'list_compras',
  'list_amortizaciones_pendientes', 'list_recurrentes', 'list_fondos',
  'list_metas', 'list_prestamos_pendientes', 'list_deudas_pendientes',
  'list_cuentas', 'list_movimientos',
]);

const ALLOWED_PARAMS = {
  list_prestamos_pendientes: ['deudor', 'desdeYMD'],
  list_deudas_pendientes:    ['acreedor', 'desdeYMD'],
  list_amortizaciones_pendientes: ['tc_id'],
};

function corsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Cf-Access-Jwt-Assertion',
    'Vary': 'Origin',
  };
}

export async function onRequestOptions(context) {
  return new Response(null, { status: 204, headers: corsHeaders(context.env) });
}

export async function onRequestGet(context) {
  const { request, env } = context;

  if (!originAllowed(request, env)) return jsonError(403, 'forbidden_origin');

  try {
    await validateAccessJWT(request, env);
  } catch (err) {
    return jsonError(401, 'unauthorized');
  }

  if (env.RATE_LIMITER && typeof env.RATE_LIMITER.limit === 'function') {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const { success } = await env.RATE_LIMITER.limit({ key: ip });
    if (!success) return jsonError(429, 'rate_limit_exceeded');
  }

  const url = new URL(request.url);
  const action = url.searchParams.get('action');
  if (!action || !READ_ACTIONS.has(action)) {
    return jsonError(400, 'invalid_action');
  }

  const fwd = new URLSearchParams({ action });
  const allowed = ALLOWED_PARAMS[action] || [];
  for (const p of allowed) {
    const v = url.searchParams.get(p);
    if (v) fwd.set(p, v);
  }

  const upstream = `${env.WEB_APP_URL_INTERNAL}?${fwd}`;
  let res;
  try {
    res = await fetch(upstream, {
      method: 'GET',
      cf: { cacheTtl: 0, cacheEverything: false },
    });
  } catch (err) {
    return jsonError(502, 'upstream_unreachable');
  }

  const body = await res.text();
  return new Response(body, {
    status: res.status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      ...corsHeaders(env),
    },
  });
}
