// =============================================================================
// /api/write — POST proxy al Apps Script Web App con secret server-side.
// =============================================================================
// 1. Valida JWT de CF Access.
// 2. Valida Origin contra ALLOWED_ORIGIN (CSRF protection).
// 3. Whitelist de `action`.
// 4. Rechaza si el cliente intentó mandar `secret` en el body (tampering).
// 5. Inyecta env.WEB_APP_SECRET server-side.
// 6. Rate-limit por IP.
// 7. Forward sin cache. Pass-through del status + body.
// =============================================================================

import { validateAccessJWT, originAllowed, jsonError } from '../_utils/jwt.js';

// Escrituras autenticadas. Derivado del dispatcher config_dashboard.gs:doPost
// + cuentas_crud.gs + pago_deuda.gs + reembolsos.gs.
const WRITE_ACTIONS = new Set([
  // config
  'update_config', 'bulk_config',
  // movimientos
  'update_movimiento', 'add_movimiento', 'delete_movimiento',
  // compras planeadas
  'add_compra', 'update_compra', 'delete_compra', 'execute_compra',
  'link_compra_to_movement', 'liquidate_amortizacion',
  // recurrentes
  'add_recurrente', 'update_recurrente', 'delete_recurrente',
  'link_mov_to_recurrente',
  // cuentas + TC
  'update_cuenta_tc', 'add_cuenta', 'update_cuenta', 'delete_cuenta',
  // fondos
  'add_fondo', 'update_fondo', 'delete_fondo', 'aporte_fondo', 'execute_fondo',
  // compras planeadas — abono incremental
  'aporte_compra',
  // metas
  'add_meta', 'update_meta', 'delete_meta',
  // obligaciones
  'mark_obligacion', 'delete_obligacion',
  // reembolso + pago_deuda (singular + multi)
  'mark_reembolso', 'mark_reembolso_multi',
  'asociar_pago_deuda', 'asociar_pago_deuda_multi',
  // reversa de pago_deuda (D2 §9 #8)
  'desasociar_pago_deuda',
]);

function corsHeaders(env) {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN,
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Cf-Access-Jwt-Assertion',
    'Vary': 'Origin',
  };
}

export async function onRequestOptions(context) {
  return new Response(null, { status: 204, headers: corsHeaders(context.env) });
}

export async function onRequestPost(context) {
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

  let body;
  try {
    body = await request.json();
  } catch (err) {
    return jsonError(400, 'invalid_json');
  }

  if (!body || typeof body !== 'object') return jsonError(400, 'invalid_body');

  const action = body.action;
  if (!action || !WRITE_ACTIONS.has(action)) {
    return jsonError(400, 'invalid_action');
  }

  // Anti-tampering: el cliente JAMÁS debe mandar `secret`. Si lo hace, es bug
  // o intento de inyección (queriendo pisar el secret de env).
  if ('secret' in body) {
    return jsonError(400, 'secret_must_not_be_provided_by_client');
  }

  // Tamaño máximo defensivo (Apps Script tope ~50MB; nosotros cortamos antes).
  const payload = JSON.stringify({ ...body, secret: env.WEB_APP_SECRET });
  if (payload.length > 1_000_000) return jsonError(413, 'payload_too_large');

  let res;
  try {
    res = await fetch(env.WEB_APP_URL_INTERNAL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: payload,
      cf: { cacheTtl: 0, cacheEverything: false },
    });
  } catch (err) {
    return jsonError(502, 'upstream_unreachable');
  }

  const upstreamBody = await res.text();
  return new Response(upstreamBody, {
    status: res.status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      ...corsHeaders(env),
    },
  });
}
