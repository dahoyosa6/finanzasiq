// =============================================================================
// dev-config.example.js — PLANTILLA para desarrollo local.
// =============================================================================
// Copia este archivo a `dev-config.js` (que está en .gitignore y NUNCA se sube)
// y rellena los valores con TU propia instancia. NO pongas secretos aquí.
//
// `app.js` detecta `window.__DEV_CONFIG__`: si existe, pega directo al Apps
// Script Web App (modo dev local, rápido). Si no existe (producción en
// Cloudflare Pages), usa el proxy `/api/*` con la cookie de Cloudflare Access,
// y el secret vive solo del lado del servidor en las Pages Functions.
//
// En producción este archivo NO existe → window.__DEV_CONFIG__ queda undefined.
// =============================================================================

window.__DEV_CONFIG__ = {
  // URL del CSV publicado de la pestaña Movimientos (Archivo → Compartir →
  // Publicar en la web → CSV). Solo lectura.
  CSV_URL: 'https://docs.google.com/spreadsheets/d/e/<TU_ID_PUBLICADO>/pub?gid=<GID>&single=true&output=csv',

  // URL del Apps Script Web App desplegado (.../exec).
  WEB_APP_URL: 'https://script.google.com/macros/s/<TU_DEPLOYMENT_ID>/exec',

  // Secreto compartido con el Web App (Script Properties → WEB_APP_SECRET).
  // Genera uno con: openssl rand -base64 48
  WEB_APP_SECRET: '<TU_SECRET_LOCAL>',
};
