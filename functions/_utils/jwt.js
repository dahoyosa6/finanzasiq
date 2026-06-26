// =============================================================================
// CF Access JWT validation — Web Crypto API nativa, sin dependencias externas.
// =============================================================================
// Cloudflare Access firma cada request autenticada con un JWT RS256 que viaja
// en el header `Cf-Access-Jwt-Assertion`. Validar la firma + claims previene
// que un atacante que conoce la URL del Worker hit-ee al proxy directamente
// salteándose CF Access (defense in depth: CF Access ya valida en el edge,
// pero el Worker corrobora antes de inyectar el secret de Apps Script).
//
// Doc: https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/

const JWKS_CACHE = { keys: null, fetchedAt: 0, ttl: 60 * 60 * 1000 };  // 1h TTL

function b64urlDecode(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}

function decodePayload(token) {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('jwt: malformed (expected 3 parts)');
  const headerBytes = b64urlDecode(parts[0]);
  const payloadBytes = b64urlDecode(parts[1]);
  const header = JSON.parse(new TextDecoder().decode(headerBytes));
  const payload = JSON.parse(new TextDecoder().decode(payloadBytes));
  return { header, payload, parts };
}

async function loadJWKS(teamDomain) {
  const now = Date.now();
  if (JWKS_CACHE.keys && (now - JWKS_CACHE.fetchedAt) < JWKS_CACHE.ttl) {
    return JWKS_CACHE.keys;
  }
  const url = `https://${teamDomain}/cdn-cgi/access/certs`;
  const res = await fetch(url, { cf: { cacheTtl: 3600, cacheEverything: true } });
  if (!res.ok) throw new Error(`jwt: JWKS fetch failed ${res.status}`);
  const json = await res.json();
  JWKS_CACHE.keys = json.keys || [];
  JWKS_CACHE.fetchedAt = now;
  return JWKS_CACHE.keys;
}

async function importJWK(jwk) {
  return crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
}

// Valida el JWT presente en el header Cf-Access-Jwt-Assertion (o en la cookie
// CF_Authorization como fallback). Retorna el payload si pasa todas las
// validaciones, lanza error si falla cualquiera.
export async function validateAccessJWT(request, env) {
  let token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) {
    const cookie = request.headers.get('Cookie') || '';
    const m = cookie.match(/(?:^|;\s*)CF_Authorization=([^;]+)/);
    if (m) token = m[1];
  }
  if (!token) throw new Error('jwt: missing');

  const { header, payload, parts } = decodePayload(token);
  if (header.alg !== 'RS256') throw new Error('jwt: unsupported alg ' + header.alg);
  if (!header.kid) throw new Error('jwt: missing kid');

  const teamDomain = env.CF_ACCESS_TEAM_DOMAIN;
  const expectedAud = env.CF_ACCESS_AUD;
  const expectedEmail = env.ALLOWED_EMAIL;
  if (!teamDomain || !expectedAud || !expectedEmail) {
    throw new Error('jwt: server misconfigured (env vars missing)');
  }

  const keys = await loadJWKS(teamDomain);
  const jwk = keys.find(k => k.kid === header.kid);
  if (!jwk) throw new Error('jwt: kid not found in JWKS');

  const key = await importJWK(jwk);
  const signedData = new TextEncoder().encode(parts[0] + '.' + parts[1]);
  const signature = b64urlDecode(parts[2]);
  const valid = await crypto.subtle.verify(
    { name: 'RSASSA-PKCS1-v1_5' },
    key,
    signature,
    signedData
  );
  if (!valid) throw new Error('jwt: invalid signature');

  const now = Math.floor(Date.now() / 1000);
  if (payload.exp && payload.exp < now) throw new Error('jwt: expired');
  if (payload.nbf && payload.nbf > now + 5) throw new Error('jwt: not yet valid');

  const expectedIss = `https://${teamDomain}`;
  if (payload.iss !== expectedIss) throw new Error('jwt: invalid issuer');

  const audList = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!audList.includes(expectedAud)) throw new Error('jwt: invalid aud');

  if (payload.email !== expectedEmail) throw new Error('jwt: email not allowlisted');

  return payload;
}

export function jsonError(status, message) {
  return new Response(
    JSON.stringify({ ok: false, error: message }),
    { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } }
  );
}

// Origin check (defense in depth contra CSRF). En GETs es opcional porque CF
// Access cookie es SameSite=Lax; en POSTs es estricto.
export function originAllowed(request, env) {
  const origin = request.headers.get('Origin');
  // Same-origin requests pueden no traer Origin (algunas GETs). Si no hay,
  // chequear Referer como fallback.
  if (!origin) {
    const ref = request.headers.get('Referer') || '';
    return ref.startsWith(env.ALLOWED_ORIGIN);
  }
  return origin === env.ALLOWED_ORIGIN;
}
