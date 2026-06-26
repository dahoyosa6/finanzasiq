/**
 * FinanzasIQ v4 — Dashboard adaptado al esquema v2
 * ----------------------------------------------------------------------------
 * Lee el CSV publicado de la pestaña Movimientos (esquema v2) + catálogo de
 * cuentas y categorías (embebidos abajo como constantes), + opcionalmente lee
 * config_dashboard del Sheet vía Apps Script Web App para presupuestos / meta /
 * ingreso fijo. Permite editar transacciones (modal → POST al Web App).
 *
 * Tipos de movimiento manejados:
 *   - gasto         → suma a "Total Gastos"
 *   - ingreso       → suma a "Total Ingresos"
 *   - transferencia → NO suma a gastos ni ingresos. Mueve saldo entre cuentas.
 *   - pago_tc       → NO suma a gastos ni ingresos. Reduce deuda de la TC.
 */

// =============================================================================
// CONFIG
// =============================================================================
// En PROD (Cloudflare Pages): API_BASE='/api' → Pages Functions inyectan el
// secret server-side. NUNCA tiene WEB_APP_URL/SECRET/CSV_URL hardcoded.
// En DEV (localhost): dev-config.js (git-ignored, cargado ANTES de app.js en
// index.html) define window.__DEV_CONFIG__ con WEB_APP_URL+SECRET+CSV_URL para
// pegar directo a Apps Script y mantener velocidad de iteración local.
const CONFIG = {
  API_BASE: '/api',
  ROWS_PER_PAGE: 25,
};
if (typeof window !== 'undefined' && window.__DEV_CONFIG__) {
  Object.assign(CONFIG, window.__DEV_CONFIG__);
}

// -----------------------------------------------------------------------------
// HTTP helpers — unifican llamadas al Web App (dev) o al proxy /api (prod).
// -----------------------------------------------------------------------------
// apiGet: lectura. En dev pega directo al Web App; en prod va al Pages Function
// `/api/read` que valida JWT de CF Access, hace whitelist de actions, y reenvía
// a Apps Script. NUNCA cachea (ni el browser ni el Worker).
async function apiGet(action, params = {}) {
  const qs = new URLSearchParams({ action, _t: String(Date.now()) });
  Object.entries(params).forEach(([k, v]) => {
    if (v != null && v !== '') qs.set(k, String(v));
  });
  if (CONFIG.WEB_APP_URL) {
    return fetch(`${CONFIG.WEB_APP_URL}?${qs}`, { cache: 'no-store' });
  }
  return fetch(`${CONFIG.API_BASE}/read?${qs}`, { credentials: 'include', cache: 'no-store' });
}

// apiPost: escritura. En dev inyecta WEB_APP_SECRET local; en prod va al Pages
// Function `/api/write` que valida JWT + inyecta el secret server-side (jamás
// se manda desde el cliente en prod).
async function apiPost(action, body = {}) {
  if (CONFIG.WEB_APP_URL && CONFIG.WEB_APP_SECRET) {
    return fetch(CONFIG.WEB_APP_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, secret: CONFIG.WEB_APP_SECRET, ...body }),
    });
  }
  return fetch(`${CONFIG.API_BASE}/write`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...body }),
  });
}

// =============================================================================
// CATÁLOGOS EMBEBIDOS (sincronizados con Cuentas.csv y Categorias.csv)
// =============================================================================
// Logos SVG inline por banco. Patrón badge cuadrado: fondo con color de marca +
// símbolo/monograma centrado. (Repo público: los slugs/monogramas son genéricos
// `banco_a/b/c`; en una instalación real cada slug mapea al banco del usuario.)
// Cuentas virtuales (efectivo, me_deben, yo_debo, compras_proyectadas) usan emoji.
// El helper `bancoLogoHTML(cuenta)` resuelve el slug y devuelve el span listo.
const BANCO_LOGOS = {
  banco_b: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path fill="currentColor" d="M7.2795 5.4336c-1.1815 0-2.1846.4628-2.9432 1.252h-.002c-.0541-.0022-.1074-.002-.162-.002-1.5436 0-2.9925.8835-3.699 2.2559-.3088.5996-.4234 1.2442-.459 1.9003-.0321.589 0 1.1863 0 1.7696v5.6523H3.184s.0022-2.784 0-5.1777c-.0014-1.6112-.0118-3.0471 0-3.3418.056-1.3937.4372-2.3053 1.1484-3.0508 2.3585.0018 3.8852 1.6091 3.9705 4.168.0196.5874.0254 3.7304.0254 3.7304v3.672h3.1678v-4.965c0-1.5007.0127-2.8006-.0918-3.6952-.292-2.5-1.821-4.168-4.1248-4.168zm8.3903.3008l-3.166.0039v4.9648c0 1.5009-.0127 2.8007.0919 3.6953.2921 2.5001 1.821 4.168 4.1248 4.168 1.1815 0 2.1846-.4628 2.9432-1.252.0003-.0003.0016.0004.002 0 .0542.0023.1093.002.164.002 1.5435 0 2.9905-.8835 3.6971-2.2558.3088-.5997.4233-1.2442.459-1.9004.032-.5889 0-1.1862 0-1.7695V5.7383H20.816s-.0022 2.784 0 5.1777c.0015 1.6113.0119 3.047 0 3.3418-.056 1.3935-.4372 2.3053-1.1483 3.0508-2.3586-.0018-3.8853-1.6091-3.9706-4.168-.0196-.5874-.0273-2.0437-.0273-3.7324Z"/></svg>',
  banco_a: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><text x="12" y="16.5" text-anchor="middle" font-family="-apple-system, Helvetica Neue, Arial, sans-serif" font-weight="900" font-size="11" fill="currentColor" letter-spacing="-0.5">A</text></svg>',
  banco_c: '<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><text x="12" y="17.5" text-anchor="middle" font-family="-apple-system, Helvetica Neue, Arial, sans-serif" font-weight="900" font-size="14" fill="currentColor">C</text></svg>',
};

// Resuelve el slug del banco para una cuenta. Las cajitas y CDT heredan el
// banco padre (banco_a/banco_b). Cuentas sin banco real reciben emoji.
function bancoLogoHTML(cuenta) {
  if (!cuenta) return '';
  const banco = (cuenta.banco || '').toLowerCase();
  if (banco === 'banco_a') return `<span class="account-bank-logo account-bank-logo--banco-a" aria-hidden="true">${BANCO_LOGOS.banco_a}</span>`;
  if (banco === 'banco_b') return `<span class="account-bank-logo account-bank-logo--banco-b" aria-hidden="true">${BANCO_LOGOS.banco_b}</span>`;
  if (banco === 'banco_c') return `<span class="account-bank-logo account-bank-logo--banco-c" aria-hidden="true">${BANCO_LOGOS.banco_c}</span>`;
  // Cuentas sin banco real (efectivo, virtuales): emoji por tipo/id.
  const id = cuenta.id || '';
  let emoji = '💼';
  if (id === 'efectivo') emoji = '💵';
  else if (id === 'compras_proyectadas') emoji = '🛒';
  else if (id === 'cuentas_por_cobrar') emoji = '🤝';
  else if (id === 'cuentas_por_pagar') emoji = '⚠️';
  return `<span class="account-bank-logo account-bank-logo--virtual" aria-hidden="true">${emoji}</span>`;
}

// =============================================================================
// Catálogo fallback embebido. La fuente de verdad es la pestaña `Cuentas` del
// Sheet: loadCuentas() reemplaza CUENTAS/CUENTAS_BY_ID en runtime con las cuentas
// vivas del usuario. Este literal sigue vivo como red de seguridad si el Web App
// no responde.
//
// NOTA (repo público): los datos de abajo son SINTÉTICOS / de demostración. No
// corresponden a ninguna cuenta real ni a ninguna persona. Solo ilustran la
// FORMA del modelo de datos (tipos de cuenta, naturaleza activo/pasivo, cajitas
// con interés, cuentas virtuales) sin exponer información financiera personal.
const CUENTAS_FALLBACK = [
  { id: 'banco_a_ahorros', banco: 'Banco A', tipo: 'cuenta_ahorros', naturaleza: 'activo', last_4: '0001', saldo_inicial: 0, fecha_corte: '2026-01-01', limite: 0, color: '#fbbf24', short: 'Banco A Ahorros' },
  { id: 'banco_b_ahorros', banco: 'Banco B', tipo: 'cuenta_ahorros', naturaleza: 'activo', last_4: '0002', saldo_inicial: 0, fecha_corte: '2026-01-01', limite: 0, color: '#8b5cf6', short: 'Banco B Ahorros' },
  { id: 'banco_b_tc', banco: 'Banco B', tipo: 'tarjeta_credito', naturaleza: 'pasivo', last_4: '0003', saldo_inicial: 0, fecha_corte: '2026-01-01', limite: 1000000, color: '#7c3aed', short: 'Banco B TC' },
  { id: 'banco_c_tc', banco: 'Banco C', tipo: 'tarjeta_credito', naturaleza: 'pasivo', last_4: '0004', saldo_inicial: 0, fecha_corte: '2026-01-01', limite: 3000000, color: '#f97316', short: 'Banco C TC' },
  { id: 'banco_b_cajita_salidas', banco: 'Banco B', tipo: 'cajita', naturaleza: 'activo', last_4: '', saldo_inicial: 0, fecha_corte: '2026-01-01', limite: 0, color: '#a78bfa', short: 'Cajita Salidas', tasa_anual: 0.0925, tipo_capitalizacion: 'diaria' },
  { id: 'banco_b_cajita_ahorro', banco: 'Banco B', tipo: 'cajita', naturaleza: 'activo', last_4: '', saldo_inicial: 0, fecha_corte: '2026-01-01', limite: 0, color: '#8b5cf6', short: 'Cajita Ahorro', tasa_anual: 0.0925, tipo_capitalizacion: 'diaria' },
  // Cajitas / bolsillos — sub-cuentas dentro de una cuenta de ahorros, sin tasa de interés.
  // Sirven como contenedores para acumular fondos con un propósito (impuestos, mantenimiento, etc.).
  // fecha_corte vacío (igual que efectivo / compras_proyectadas) porque empiezan en $0 sin historial.
  // Si se pone una fecha, balanceByCuenta solo acepta movimientos estrictamente posteriores (`t.fechaStr > fecha_corte`),
  // lo que ignoraría aportes del mismo día y descuadraría el patrimonio.
  { id: 'banco_a_cajita_1', banco: 'Banco A', tipo: 'cajita', naturaleza: 'activo', last_4: '', saldo_inicial: 0, fecha_corte: '', limite: 0, color: '#fcd34d', short: 'Cajita 1', tasa_anual: 0, tipo_capitalizacion: '' },
  { id: 'banco_a_cajita_2', banco: 'Banco A', tipo: 'cajita', naturaleza: 'activo', last_4: '', saldo_inicial: 0, fecha_corte: '', limite: 0, color: '#fb923c', short: 'Cajita 2', tasa_anual: 0, tipo_capitalizacion: '' },
  // CDT liquidado. Modelo limpio: saldo_inicial=0 + fecha_corte vacío. Los movs
  // históricos (apertura y liquidación) viven en el Sheet `Movimientos` pero NO
  // afectan saldos porque el guard `activo === false` en balanceByCuenta los
  // ignora. El saldo de la cajita destino ya incluye el principal+intereses del
  // CDT en su propio saldo_inicial (post-liquidación), así que no se descuadra.
  // Se mantiene en catálogo solo para historial / trazabilidad.
  { id: 'banco_b_cdt', banco: 'Banco B', tipo: 'cdt', naturaleza: 'activo', last_4: '', saldo_inicial: 0, fecha_corte: '', limite: 0, color: '#6d5cf7', short: 'CDT (liq.)', tasa_anual: 0, tipo_capitalizacion: '', activo: false },
  { id: 'efectivo', banco: '—', tipo: 'efectivo', naturaleza: 'activo', last_4: '', saldo_inicial: 0, fecha_corte: '', limite: 0, color: '#6b7280', short: 'Efectivo' },
  { id: 'compras_proyectadas', banco: '—', tipo: 'ahorro', naturaleza: 'activo', last_4: '', saldo_inicial: 0, fecha_corte: '', limite: 0, color: '#94a3b8', short: 'Compras proyectadas' },
  // Cuenta virtual "Me deben". Saldo = dinero que pagué por otros y aún no me han reembolsado.
  // Cada transferencia entrante representa un préstamo dado; cada saliente, un reembolso recibido.
  { id: 'cuentas_por_cobrar', banco: '—', tipo: 'cuenta_virtual', naturaleza: 'activo', last_4: '', saldo_inicial: 0, fecha_corte: '', limite: 0, color: '#ec4899', short: 'Me deben' },
  // Cuenta virtual "Yo debo" (pasiva, simétrica a cuentas_por_cobrar). Para deudas:
  // BancoA/BancoB/Efectivo → cuentas_por_pagar = saldo deuda. cuentas_por_pagar → BancoA/BancoB = nuevo préstamo recibido.
  { id: 'cuentas_por_pagar', banco: '—', tipo: 'cuenta_virtual', naturaleza: 'pasivo', last_4: '', saldo_inicial: 0, fecha_corte: '', limite: 0, color: '#dc2626', short: 'Yo debo' },
];
// `let` (no `const`): loadCuentas() reasigna ambos cuando llegan las cuentas
// vivas del Sheet. Todas las funciones referencian estas variables en runtime,
// así que ven el catálogo actualizado tras loadCuentas().
let CUENTAS = CUENTAS_FALLBACK.map(c => ({ ...c }));
let CUENTAS_BY_ID = Object.fromEntries(CUENTAS.map(c => [c.id, c]));

// 14 categorías top + 52 subcategorías. Tipo de aplicación: gasto | ingreso.
// Catálogo FALLBACK (red de seguridad). La fuente de verdad es la pestaña
// `Categorias` del Sheet, servida por `action=categorias` y cargada en runtime
// por loadCategorias() (§31). Si el Web App no responde, se usa este fallback →
// comportamiento IDÉNTICO al previo. Mantiene icon/color (presentación que el
// Sheet no lleva); también es la fuente de icon/color para categorías nuevas.
const CATEGORIAS_FALLBACK = {
  // Gastos
  'mercado': { tipo: 'gasto', icon: '🛒', color: '#10b981', subs: ['supermercado', 'tienda_barrio', 'mercado_online'] },
  'comida de ocio': { tipo: 'gasto', icon: '🍔', color: '#f59e0b', subs: ['restaurante', 'domicilio', 'cafe', 'bar', 'snack'] },
  'transporte': { tipo: 'gasto', icon: '🛵', color: '#3b82f6', subs: ['gasolina_moto', 'mantenimiento_moto', 'soat_impuestos_moto', 'parqueadero', 'app_movilidad', 'transporte_publico'] },
  'entretenimiento': { tipo: 'gasto', icon: '🎮', color: '#ec4899', subs: ['streaming', 'cine_eventos', 'videojuegos', 'salidas', 'viajes'] },
  'servicios': { tipo: 'gasto', icon: '💡', color: '#06b6d4', subs: ['internet_telefonia', 'servicios_publicos', 'arriendo_admin', 'suscripciones_software', 'comisiones_bancarias'] },
  'salud': { tipo: 'gasto', icon: '❤️', color: '#ef4444', subs: ['medicina', 'eps_seguro', 'farmacia', 'consulta'] },
  'educación': { tipo: 'gasto', icon: '📚', color: '#0ea5e9', subs: ['cursos_online', 'libros', 'matriculas'] },
  'gimnasio': { tipo: 'gasto', icon: '🏋️', color: '#14b8a6', subs: ['mensualidad_gym', 'suplementos', 'equipamiento'] },
  'caprichos': { tipo: 'gasto', icon: '✨', color: '#a78bfa', subs: ['ropa', 'accesorios', 'tecnologia', 'hogar', 'otros'] },
  'otros': { tipo: 'gasto', icon: '📦', color: '#94a3b8', subs: ['regalos', 'donaciones', 'imprevistos', 'compras_online', 'sin_clasificar'] },
  // Ingresos
  'nomina': { tipo: 'ingreso', icon: '💼', color: '#10b981', subs: ['salario', 'bono'] },
  'sostenimiento': { tipo: 'ingreso', icon: '👨‍👩‍👧', color: '#22c55e', subs: ['apoyo_familiar'] },
  'rendimientos': { tipo: 'ingreso', icon: '📈', color: '#0ea5e9', subs: ['intereses_cuenta', 'dividendos', 'inversiones'] },
  'otros_ingresos': { tipo: 'ingreso', icon: '🎁', color: '#84cc16', subs: ['reembolso', 'regalo_recibido', 'venta', 'freelance'] },
};

// CATEGORIAS efectivo: clon del fallback al cargar; loadCategorias() lo
// reconstruye desde el Sheet en runtime. `let` para permitir la reasignación
// (mismo patrón que CUENTAS/CUENTAS_FALLBACK). Misma forma {tipo,icon,color,subs}
// → los ~40 consumidores no cambian.
let CATEGORIAS = JSON.parse(JSON.stringify(CATEGORIAS_FALLBACK));

// Presupuestos por defecto (datos de demostración, no reales). Solo sirven como
// semilla de la UI hasta que el usuario define los suyos en la pestaña config.
const DEFAULT_BUDGETS = {
  'mercado': 500000, 'comida de ocio': 300000, 'transporte': 300000,
  'entretenimiento': 200000, 'servicios': 400000, 'salud': 100000,
  'educación': 100000, 'gimnasio': 100000, 'caprichos': 200000, 'otros': 100000,
};

// =============================================================================
// STATE
// =============================================================================
const STATE = {
  movimientos: [],
  filtered: [],
  config: {
    presupuestos: { ...DEFAULT_BUDGETS },
    meta: { nombre: '', monto: 0, fecha_limite: '' },
    ingreso_fijo_mensual: 3000000, // valor de ejemplo; en runtime lo sobrescribe config_dashboard
    tema_default: 'light',
  },
  filters: {
    month: 'current',
    dateStart: null, dateEnd: null,
    category: 'all', subcategory: 'all', account: 'all', type: 'all',
    search: '',
    // #47: 'all' | 'no_revisados' | 'revisados'. Default 'all' para no
    // sorprender al usuario; el filtro se activa explícito desde el panel.
    revisado: 'all',
  },
  charts: {},
  page: 1,
  sort: { key: 'fecha', dir: 'desc' },
  txEditing: null,
  txDeleting: null,       // id del mov en el modal de confirmación de borrado
  compras: [],            // wishlist de compras planeadas
  comprasFilters: {
    estado: 'activas',     // activas | todas | planeada | ahorrando | lista | ejecutada | cancelada
    prioridad: 'todas',
    sort: 'prioridad',     // prioridad | fecha_objetivo | progreso | monto_estimado | creado_en
  },
  compraEditing: null,    // id que se está editando en el modal

  // Plan financiero
  recurrentes: [],          // lista de eventos recurrentes
  cuentasMeta: {},          // { cuenta_id: { dia_corte, dia_pago } } cargado del Sheet
  planHorizonteDias: 60,    // configurable: 30 | 60 | 90
  recurrenteEditing: null,
  buffer_minimo_liquidez: 200000, // umbral para alertas (config)

  // Fondos (sinking funds)
  fondos: [],
  fondosFilters: { estado: 'activos', sort: 'fecha_uso' },
  fondoEditing: null,

  // Metas (multi-meta: ahorro/deuda/patrimonio)
  metas: [],
  metasFilters: { estado: 'activas', tipo: 'todos', sort: 'prioridad' },
  metaEditing: null,

  // Modal de detalle de categoría desde Presupuestos:
  // permite explorar transacciones de UNA categoría a través de todos los meses
  // con buscador y filtros. `cat` es la categoría activa; `range` es un preset
  // o 'custom' (en cuyo caso se usan from/to). Resetea page=1 cuando cambia
  // cualquier filtro para evitar quedar en una página vacía.
  budgetCatModal: {
    cat: null,
    range: 'month',
    from: '',
    to: '',
    subcat: '',
    cuenta: '',
    search: '',
    page: 1,
    pageSize: 25,
  },

  // Obligaciones de pago (estados modificados del Sheet)
  obligacionesModificadas: [],
  obligacionEditing: null,

  // Calendario de obligaciones (Plan financiero)
  calMesActual: null,       // Date apuntando al primer día del mes visible

  // Alertas descartadas por el usuario (P3 #10b — dismiss persistente).
  // Set de ids hash basados en (kind, title). Persistido en localStorage.
  // Si el contenido cambia significativamente, el id cambia y la alerta
  // vuelve a aparecer (ej. "85% cupo" → "92% cupo" = títulos distintos).
  dismissedAlerts: new Set(),

  // Modo privacy: cards con valores monetarios ocultos (sesión 2026-05-24 §22).
  // Set de ids estables (ej. 'kpi-ingresos', 'account-card:banco_a_ahorros').
  // Persistido en localStorage['finanzasiq.hiddenCards']. Cuando una card está
  // en este set, recibe la clase .card--hidden y CSS enmascara sus montos a
  // "$••••••". Los modales/drill-downs NO heredan el estado — siempre muestran
  // info completa.
  hiddenCards: new Set(),
};

// Exponer globales que consumen módulos vanilla externos (timeline-rio.js lee
// window.STATE.movimientos / window.balanceByCuenta / window.CUENTAS). Los
// `const`/`let`/`function` de nivel superior NO se adjuntan a `window` solos,
// así que sin esto el "Cauce del mes" siempre veía datos vacíos. STATE es un
// objeto estable (sus props mutan in-place) → basta exponerlo una vez.
// `balanceByCuenta` es function declaration (hoisted) → asignación segura aquí.
// `window.CUENTAS` se re-sincroniza dentro de loadCuentas (se reasigna ahí).
if (typeof window !== 'undefined') {
  window.STATE = STATE;
  window.balanceByCuenta = balanceByCuenta;
  window.CUENTAS = CUENTAS;
}

// =============================================================================
// Privacy mode (hide saldos per-card) — sesión 2026-05-24 §22
// =============================================================================
const HIDDEN_CARDS_KEY = 'finanzasiq.hiddenCards';

function loadHiddenCards() {
  try {
    const raw = localStorage.getItem(HIDDEN_CARDS_KEY);
    return raw ? new Set(JSON.parse(raw)) : new Set();
  } catch (e) { return new Set(); }
}
function saveHiddenCards() {
  try {
    localStorage.setItem(HIDDEN_CARDS_KEY, JSON.stringify([...STATE.hiddenCards]));
  } catch (e) {}
}
function isCardHidden(id) { return STATE.hiddenCards.has(id); }
function toggleCardHidden(id) {
  if (STATE.hiddenCards.has(id)) STATE.hiddenCards.delete(id);
  else STATE.hiddenCards.add(id);
  saveHiddenCards();
  syncHiddenCardsDOM(id);
}
function syncHiddenCardsDOM(specificId) {
  const sel = specificId
    ? `[data-hide-card-id="${specificId}"]`
    : '[data-hide-card-id]';
  document.querySelectorAll(sel).forEach(el => {
    const id = el.dataset.hideCardId;
    const hidden = STATE.hiddenCards.has(id);
    el.classList.toggle('card--hidden', hidden);
    el.querySelectorAll(`[data-hide-toggle="${id}"]`).forEach(btn => {
      btn.dataset.state = hidden ? 'closed' : 'open';
      btn.setAttribute('aria-label', hidden ? 'Mostrar saldo' : 'Ocultar saldo');
    });
  });
}
// Helper para charts: enmascara el valor del tooltip si la card padre del
// chart está oculta. Uso: tooltip.callbacks.label = (ctx) => maskIfHidden('patrimonio-composicion', fmtCOP(ctx.parsed))
function maskIfHidden(cardId, value) {
  return STATE.hiddenCards.has(cardId) ? '••••' : value;
}
// Renderiza el HTML del botón eye para insertar en cards JS-rendered. El
// `data-state` se sincroniza luego vía syncHiddenCardsDOM(); aquí solo
// emitimos 'open' como default — si el card está hidden, syncHiddenCardsDOM
// lo cambia a 'closed' al pintar.
function hideBtnHTML(cardId) {
  const state = STATE.hiddenCards.has(cardId) ? 'closed' : 'open';
  const aria = state === 'closed' ? 'Mostrar saldo' : 'Ocultar saldo';
  return `<button class="hide-btn hide-btn--corner" data-hide-toggle="${cardId}" data-state="${state}" type="button" aria-label="${aria}" title="Ocultar/mostrar saldo"><svg class="eye-open" width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12z" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="2"/></svg><svg class="eye-closed" width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M17.94 17.94A10.94 10.94 0 0112 20c-7 0-11-8-11-8a18.5 18.5 0 015.06-5.94M9.9 4.24A11 11 0 0112 4c7 0 11 8 11 8a18.5 18.5 0 01-3.17 4.19M1 1l22 22" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button>`;
}

// =============================================================================
// INIT
// =============================================================================
document.addEventListener('DOMContentLoaded', init);

async function init() {
  bindHandlers();
  loadDismissedAlerts();
  STATE.hiddenCards = loadHiddenCards();

  // Listener delegado para todos los botones de ojo de las cards sensibles.
  // CAPTURE PHASE (3er arg = true): el evento se intercepta ANTES de llegar al
  // target. Necesario porque .account-card y .tc-card tienen listeners propios
  // de click (openCuentaModal) — en bubble phase ya se habrían disparado antes
  // de que nosotros llamemos stopPropagation. En capture, stopPropagation
  // cancela el bubble back-up, así el handler de la card NO se ejecuta.
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-hide-toggle]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    toggleCardHidden(btn.dataset.hideToggle);
  }, true);

  // Seteo inicial: la sección visible es overview (active en HTML)
  document.body.dataset.section = 'overview';

  showLoading(true);
  // loadCuentas() + loadCategorias() ANTES de poblar selectores/filtros (y
  // loadCuentas antes de loadMovimientos: parseRow puede tocar CUENTAS_BY_ID).
  // Lecturas independientes → en paralelo. Ambas tienen fallback embebido, así
  // que si el Web App falla el dashboard sigue con los catálogos previos (§31).
  await Promise.all([loadCuentas(), loadCategorias()]);
  populateAccountFilters();
  populateCategoryFilters();
  populateModalSelectors();

  await Promise.all([loadMovimientos(), loadConfig(), loadCompras(), loadRecurrentesYCuentasMeta(), loadFondos(), loadObligaciones(), loadMetas()]);
  populateMonthSelector();
  applyFilters();
  showLoading(false);

  document.getElementById('app').style.opacity = '1';
  setLastUpdate();

  // Honrar un deep-link/bookmark (ej. abrir directo en tu-app.pages.dev#compras).
  // Si no hay hash, sectionFromHash() devuelve 'overview' → no-op visual.
  switchSection(sectionFromHash());
}

// Bug #34 del audit qa-tester 2026-05-23: helper para logs informativos opt-in.
// Antes había 13 `console.log` siempre activos que ensuciaban la consola del
// usuario. Ahora solo printean si `localStorage.finanzasiq_debug = '1'`.
// Los `console.warn` / `console.error` legítimos (fallos, retries) se mantienen.
function dlog(...args) {
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem('finanzasiq_debug') === '1') {
      console.log(...args);
    }
  } catch (_) { /* localStorage puede estar bloqueado en algunos contextos */ }
}

// =============================================================================
// LOAD DATA
// =============================================================================
async function loadMovimientos() {
  // Datos EN VIVO del Sheet vía Web App. El CSV publish (con cache de ~5 min)
  // fue removido como fallback durante el deploy público — el dashboard ahora
  // depende exclusivamente del Web App / proxy.
  try {
    const res = await apiGet('list_movimientos');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'list_movimientos devolvió ok:false');
    const raw = (json.data || []).map(normalizeMovRow);
    STATE.movimientos = raw.map(parseRow).filter(Boolean)
      .sort((a, b) => b.timestamp - a.timestamp);
    dlog(`✅ ${STATE.movimientos.length} movimientos cargados (Web App live)`);
  } catch (err) {
    console.error('Error cargando movimientos:', err);
    toast(`Error cargando movimientos: ${err.message}`, 'error');
    STATE.movimientos = [];
  }
}

// Normaliza una fila del endpoint `list_movimientos` al shape que espera
// `parseRow`. El endpoint devuelve objetos keyed por el header crudo del Sheet
// (puede traer BOM, mayúsculas, espacios) y con tipos nativos (Date ya viene
// formateado como string desde el .gs; `monto` puede ser Number). `parseCSV`
// históricamente entregaba keys en minúscula+trim y valores string. Esta capa
// replica ese contrato para que `parseRow` no necesite cambiar.
function normalizeMovRow(obj) {
  const o = {};
  Object.keys(obj || {}).forEach(k => {
    const key = String(k).trim().toLowerCase().replace(/^[​-‍﻿]/g, '');
    let v = obj[k];
    // parseRow espera strings (hace .replace, .toLowerCase, etc.). El endpoint
    // puede entregar Number en `monto` o flags — coercionar todo a string,
    // salvo null/undefined → ''.
    v = (v == null) ? '' : (typeof v === 'string' ? v.trim() : String(v));
    o[key] = v;
  });
  return o;
}

async function loadConfig() {
  try {
    const res = await apiGet('config');
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Error desconocido');

    const data = json.data || {};
    Object.entries(data).forEach(([k, v]) => {
      if (k.startsWith('presupuesto.')) {
        const cat = k.slice('presupuesto.'.length);
        STATE.config.presupuestos[cat] = Number(v) || 0;
      } else if (k === 'meta.nombre') STATE.config.meta.nombre = v;
      else if (k === 'meta.monto') STATE.config.meta.monto = Number(v) || 0;
      else if (k === 'meta.fecha_limite') STATE.config.meta.fecha_limite = v;
      else if (k === 'ingreso_fijo_mensual') STATE.config.ingreso_fijo_mensual = Number(v) || 0;
      else if (k === 'tema_default') STATE.config.tema_default = v;
    });
    dlog('✅ config_dashboard cargado');
  } catch (err) {
    console.warn('No se pudo cargar config_dashboard, usando defaults:', err);
  }
}

// Coacciona cualquier representación de fecha a 'YYYY-MM-DD' (o '' si vacía).
function cuentaFechaStr(v) {
  if (!v) return '';
  if (v instanceof Date) return dateToYMD(v);
  const s = String(v).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : s;
}

// Normaliza una fila de cuenta del Web App a la forma del catálogo en memoria.
// Tolera tanto el shape nuevo (readCuentas → `id`) como el viejo (readSheetAsObjects
// → `cuenta_id`), por si el Web App no se ha redeployado.
function normalizeCuentaRow(r) {
  const id = String(r.id || r.cuenta_id || '').trim();
  const diaInt = (v) => (v === '' || v == null ? '' : (parseInt(v, 10) || ''));
  return {
    id,
    banco: String(r.banco || ''),
    tipo: String(r.tipo || ''),
    naturaleza: String(r.naturaleza || 'activo') === 'pasivo' ? 'pasivo' : 'activo',
    last_4: String(r.last_4 || ''),
    saldo_inicial: Number(r.saldo_inicial) || 0,
    fecha_corte: cuentaFechaStr(r.fecha_corte || r.fecha_corte_saldo),
    dia_corte: diaInt(r.dia_corte),
    dia_pago: diaInt(r.dia_pago),
    tasa_anual: Number(r.tasa_anual) || 0,
    tipo_capitalizacion: String(r.tipo_capitalizacion || ''),
    limite: Number(r.limite) || 0,
    color: String(r.color || '#94a3b8'),
    short: String(r.short || id),
    asociada_a: String(r.asociada_a || ''),
    notas: String(r.notas || ''),
    activo: !(r.activo === false || String(r.activo).trim().toUpperCase() === 'FALSE'),
  };
}

// Carga el catálogo de cuentas vivo desde el Sheet (endpoint list_cuentas).
// Reemplaza CUENTAS/CUENTAS_BY_ID. Si el Web App falla, conserva el fallback.
// Debe correr ANTES de loadMovimientos (parseRow puede tocar CUENTAS_BY_ID) y
// antes de poblar selectores/filtros.
async function loadCuentas() {
  try {
    const res = await apiGet('list_cuentas');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (!json.ok || !Array.isArray(json.data) || !json.data.length) {
      throw new Error(json.error || 'list_cuentas devolvió vacío');
    }
    CUENTAS = json.data.map(normalizeCuentaRow).filter(c => c.id);
    CUENTAS_BY_ID = Object.fromEntries(CUENTAS.map(c => [c.id, c]));
    dlog(`✅ ${CUENTAS.length} cuentas cargadas (Web App live)`);
  } catch (err) {
    console.warn('loadCuentas falló, usando catálogo embebido:', err.message);
    CUENTAS = CUENTAS_FALLBACK.map(c => ({ ...c }));
    CUENTAS_BY_ID = Object.fromEntries(CUENTAS.map(c => [c.id, c]));
  }
  // CUENTAS es `let` reasignado arriba → re-sincronizar la referencia que leen
  // los módulos externos (timeline-rio.js#getLiquidoActual) tras cada carga.
  if (typeof window !== 'undefined') window.CUENTAS = CUENTAS;
}

// Carga el catálogo de categorías vivo desde el Sheet (endpoint `categorias`, §31).
// Reconstruye CATEGORIAS con la MISMA forma {tipo,icon,color,subs} que el fallback,
// tomando icon/color de CATEGORIAS_FALLBACK (presentación) o defaults para
// categorías nuevas, y las subcategorías del Sheet. Si el Web App falla, conserva
// CATEGORIAS_FALLBACK → comportamiento idéntico al previo. La reconciliación §31
// garantiza que el Sheet sea superconjunto del fallback → cero ítems desaparecen.
// Debe correr ANTES de poblar selectores/filtros de categoría.
async function loadCategorias() {
  try {
    const res = await apiGet('categorias');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (!json.ok || !json.listas) throw new Error(json.error || 'categorias devolvió vacío');

    const DEF_ICON = '📦', DEF_COLOR = '#94a3b8';
    const subsByCat = json.subcategorias || {};
    const nuevo = {};
    const armar = (cat, tipo) => {
      const meta = CATEGORIAS_FALLBACK[cat] || {};
      nuevo[cat] = {
        tipo,
        icon: meta.icon || DEF_ICON,
        color: meta.color || DEF_COLOR,
        subs: Array.isArray(subsByCat[cat]) ? subsByCat[cat].slice() : (meta.subs || []),
      };
    };
    (json.listas.gasto || []).forEach(c => armar(c, 'gasto'));
    (json.listas.ingreso || []).forEach(c => armar(c, 'ingreso'));

    if (Object.keys(nuevo).length === 0) throw new Error('catálogo vacío tras parsear');
    CATEGORIAS = nuevo;
    dlog(`✅ ${Object.keys(CATEGORIAS).length} categorías cargadas (Web App live)`);
  } catch (err) {
    console.warn('loadCategorias falló, usando catálogo embebido:', err.message);
    CATEGORIAS = JSON.parse(JSON.stringify(CATEGORIAS_FALLBACK));
  }
}

async function postConfig(action, body) {
  try {
    const res = await apiPost(action, body);
    const json = await res.json();
    return json;
  } catch (err) {
    console.error('postConfig error:', err);
    return { ok: false, error: err.message };
  }
}

// =============================================================================
// COMPRAS PLANEADAS — load + render + CRUD
// =============================================================================

async function loadCompras() {
  try {
    const res = await apiGet('list_compras');
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Error desconocido');
    STATE.compras = (json.data || []).map(c => ({
      ...c,
      monto_estimado: Number(c.monto_estimado) || 0,
      ahorrado: Number(c.ahorrado) || 0,
    }));
    dlog(`✅ ${STATE.compras.length} compras planeadas cargadas`);
  } catch (err) {
    console.warn('No se pudieron cargar compras planeadas:', err);
    STATE.compras = [];
  }
}

const COMPRAS_PRIORIDAD_RANK = { alta: 0, media: 1, baja: 2 };
const COMPRAS_ESTADO_BADGE = {
  planeada:           { label: 'PLANEADA',            color: '#94a3b8' },
  ahorrando:          { label: 'AHORRANDO',           color: '#3b82f6' },
  lista:              { label: 'LISTA',               color: '#10b981' },
  ejecutada:          { label: 'EJECUTADA',           color: '#6b7280' },
  cancelada:          { label: 'CANCELADA',           color: '#ef4444' },
  // Sesión 2026-05-26 §23
  ejecutada_externa:  { label: 'PAGADA POR FUERA',    color: '#8b5cf6' },
  amortizando:        { label: 'AMORTIZANDO',         color: '#f97316' },
  amortizada:         { label: 'AMORTIZADA',          color: '#6b7280' },
};
const COMPRAS_PRIORIDAD_BADGE = {
  alta:  { label: 'ALTA',  color: '#ef4444' },
  media: { label: 'MEDIA', color: '#f59e0b' },
  baja:  { label: 'BAJA',  color: '#10b981' },
};

function renderCompras() {
  const grid = document.getElementById('compras-grid');
  if (!grid) return;

  // Header de conciliación
  const balances = balanceByCuenta();
  const saldoCuenta = balances['compras_proyectadas'] || 0;
  // §23: terminales nuevos también excluidos del agregado de "ahorrado activo".
  const ESTADOS_TERMINALES = new Set(['ejecutada', 'ejecutada_externa', 'amortizada', 'cancelada']);
  const activas = STATE.compras.filter(c => !ESTADOS_TERMINALES.has(c.estado));
  const totalAhorrado = activas.reduce((s, c) => s + (c.ahorrado || 0), 0);
  const diff = saldoCuenta - totalAhorrado;

  document.getElementById('compras-saldo-cuenta').textContent = fmtCOP(saldoCuenta);
  document.getElementById('compras-saldo-wishlist').textContent = fmtCOP(totalAhorrado);
  document.getElementById('compras-wishlist-count').textContent = `${activas.length} ${activas.length === 1 ? 'item activo' : 'items activos'}`;
  const diffEl = document.getElementById('compras-diff-value');
  const diffHint = document.getElementById('compras-diff-hint');
  const diffBlock = document.getElementById('compras-diff-block');
  diffEl.textContent = (diff >= 0 ? '+' : '') + fmtCOP(diff);
  if (Math.abs(diff) < 1000) {
    diffHint.textContent = '✓ Conciliado';
    diffBlock.classList.remove('compras-diff--warn');
    diffBlock.classList.add('compras-diff--ok');
  } else if (diff > 0) {
    diffHint.textContent = `Hay ${fmtCOP(diff)} en la cuenta sin asignar a items`;
    diffBlock.classList.remove('compras-diff--ok');
    diffBlock.classList.add('compras-diff--warn');
  } else {
    diffHint.textContent = `Faltan ${fmtCOP(-diff)} para cubrir lo asignado a items`;
    diffBlock.classList.remove('compras-diff--ok');
    diffBlock.classList.add('compras-diff--warn');
  }

  // Botón "Asignar saldo libre": visible solo cuando hay saldo libre real (diff
  // por encima del umbral de conciliación, mismo 1000 que usa el hint) y existe
  // al menos una compra elegible con cupo (no terminal, no pagada-por-fuera, con
  // falta > 0). Asignar = subir `ahorrado` sin mover plata (ya está en CP).
  const btnAsignar = document.getElementById('btn-asignar-saldo');
  if (btnAsignar) {
    const elegibles = activas.filter(c =>
      String(c.modo || 'wishlist_pre') !== 'wishlist_externa' &&
      Math.max(0, (Number(c.monto_estimado) || 0) - (Number(c.ahorrado) || 0)) > 0
    );
    const puedeAsignar = diff >= 1000 && elegibles.length > 0;
    btnAsignar.hidden = !puedeAsignar;
    if (puedeAsignar) {
      const lbl = btnAsignar.querySelector('.btn-asignar-label');
      if (lbl) lbl.textContent = `Asignar saldo libre (${fmtCOP(diff)})`;
    }
  }

  // Filtros
  const f = STATE.comprasFilters;
  let list = STATE.compras.slice();
  if (f.estado === 'activas') {
    list = list.filter(c => !ESTADOS_TERMINALES.has(c.estado));
  } else if (f.estado !== 'todas') {
    list = list.filter(c => c.estado === f.estado);
  }
  if (f.prioridad !== 'todas') {
    list = list.filter(c => c.prioridad === f.prioridad);
  }

  // Sort
  if (f.sort === 'prioridad') {
    list.sort((a, b) => (COMPRAS_PRIORIDAD_RANK[a.prioridad] ?? 99) - (COMPRAS_PRIORIDAD_RANK[b.prioridad] ?? 99));
  } else if (f.sort === 'fecha_objetivo') {
    list.sort((a, b) => (a.fecha_objetivo || '9999').localeCompare(b.fecha_objetivo || '9999'));
  } else if (f.sort === 'progreso') {
    list.sort((a, b) => {
      const pa = a.monto_estimado > 0 ? (a.ahorrado / a.monto_estimado) : 0;
      const pb = b.monto_estimado > 0 ? (b.ahorrado / b.monto_estimado) : 0;
      return pb - pa;
    });
  } else if (f.sort === 'monto_estimado') {
    list.sort((a, b) => (b.monto_estimado || 0) - (a.monto_estimado || 0));
  } else if (f.sort === 'creado_en') {
    list.sort((a, b) => String(b.creado_en || '').localeCompare(String(a.creado_en || '')));
  }

  if (!list.length) {
    // Quick Win #3 — microcopy menos críptico cuando el filtro default
    // "activas" no devuelve nada (no es "esos filtros", es el filtro inicial).
    let mensajeVacio;
    if (f.estado === 'activas') {
      mensajeVacio = 'Sin compras activas. Cambia el filtro a "Todas" para ver el histórico o crea una nueva.';
    } else if (f.estado !== 'todas') {
      mensajeVacio = 'No hay compras con esos filtros. Prueba cambiando estado o prioridad.';
    } else {
      mensajeVacio = 'No hay compras planeadas todavía. Click en "Agregar compra" para empezar.';
    }
    grid.innerHTML = `<p class="compras-empty">${mensajeVacio}</p>`;
    return;
  }

  grid.innerHTML = list.map(compraCardHTML).join('');
  // Bind click en cada card
  grid.querySelectorAll('[data-compra-id]').forEach(el => {
    el.addEventListener('click', () => openCompraModal(el.dataset.compraId));
  });
}

function compraCardHTML(c) {
  const pct = c.monto_estimado > 0 ? Math.min(100, (c.ahorrado / c.monto_estimado) * 100) : 0;
  const faltante = Math.max(0, (c.monto_estimado || 0) - (c.ahorrado || 0));
  const estadoBadge = COMPRAS_ESTADO_BADGE[c.estado] || COMPRAS_ESTADO_BADGE.planeada;
  const prioBadge = COMPRAS_PRIORIDAD_BADGE[c.prioridad] || COMPRAS_PRIORIDAD_BADGE.media;
  const modo = String(c.modo || 'wishlist_pre');
  // Estados terminales (modo-aware §23).
  const isClosed = c.estado === 'ejecutada'
                || c.estado === 'ejecutada_externa'
                || c.estado === 'amortizada'
                || c.estado === 'cancelada';

  // Badge de modo (solo si NO es el modo default y agrega valor visual).
  let modoBadge = '';
  if (modo === 'wishlist_externa') {
    const cuentaRef = c.movimiento_id_ref ? (function () {
      const m = (STATE.movimientos || []).find(x => x.id === c.movimiento_id_ref);
      if (!m) return '';
      const cu = CUENTAS_BY_ID[m.cuenta_origen];
      return cu ? (cu.short || cu.id) : (m.cuenta_origen || '');
    })() : '';
    modoBadge = `<span class="compra-badge compra-badge--externa" title="Compra ya pagada por fuera del flujo">PAGADA${cuentaRef ? ' · ' + escHtml(cuentaRef).toUpperCase() : ''}</span>`;
  } else if (modo === 'amortizacion_tc') {
    const tcRef = c.cuenta_tc_destino ? (function () {
      const cu = CUENTAS_BY_ID[c.cuenta_tc_destino];
      return cu ? (cu.short || cu.id) : c.cuenta_tc_destino;
    })() : '';
    modoBadge = `<span class="compra-badge compra-badge--amortizando" title="Apartando dinero para pagar deuda TC">AMORTIZANDO${tcRef ? ' · ' + escHtml(tcRef).toUpperCase() : ''}</span>`;
  }

  // Análisis de viabilidad: si tiene fecha_objetivo, calcular cuánto/mes hace falta
  let viabilidad = '';
  if (c.fecha_objetivo && !isClosed && faltante > 0 && modo === 'wishlist_pre') {
    const obj = new Date(c.fecha_objetivo + 'T00:00:00');
    const hoy = new Date(); hoy.setHours(0,0,0,0);
    const dias = Math.ceil((obj - hoy) / (1000 * 60 * 60 * 24));
    if (dias > 0) {
      const meses = Math.max(1, Math.round(dias / 30));
      const porMes = Math.ceil(faltante / meses);
      viabilidad = `<div class="compra-viabilidad">Faltan ${dias} días → ahorra ${fmtCOPShort(porMes)}/mes</div>`;
    } else if (dias === 0) {
      viabilidad = `<div class="compra-viabilidad compra-viabilidad--alert">Hoy es la fecha objetivo</div>`;
    } else {
      viabilidad = `<div class="compra-viabilidad compra-viabilidad--alert">Vencido hace ${-dias} días</div>`;
    }
  }

  // Mensaje específico por modo terminal/activo.
  let modoInfo = '';
  if (modo === 'wishlist_externa' && c.movimiento_id_ref) {
    modoInfo = `<div class="compra-ejecutada-info">✓ Mov vinculado: <code>${escHtml(c.movimiento_id_ref.slice(0, 22))}…</code></div>`;
  } else if (modo === 'amortizacion_tc' && c.estado === 'amortizando' && faltante > 0) {
    modoInfo = `<div class="compra-viabilidad">El motor consume estos ${fmtCOPShort(c.ahorrado)} en el próximo <code>pago_tc</code> antes de tocar liquidez.</div>`;
  } else if (modo === 'amortizacion_tc' && c.estado === 'amortizada') {
    modoInfo = `<div class="compra-ejecutada-info">✓ Amortización liquidada</div>`;
  } else if (c.estado === 'ejecutada' && c.movimiento_id_ejecucion) {
    modoInfo = `<div class="compra-ejecutada-info">✓ Movimiento ${c.movimiento_id_ejecucion.slice(0, 18)}…</div>`;
  }

  return `
    <div class="compra-card compra-card--${modo} ${isClosed ? 'compra-card--closed' : ''}" data-compra-id="${c.id}">
      <div class="compra-card-header">
        <h4 class="compra-nombre">${escHtml(c.nombre)}</h4>
        <span class="compra-badge" style="background:${prioBadge.color}22;color:${prioBadge.color}">${prioBadge.label}</span>
      </div>
      <div class="compra-meta">
        <span class="compra-badge" style="background:${estadoBadge.color}22;color:${estadoBadge.color}">${estadoBadge.label}</span>
        ${modoBadge}
        ${c.fecha_objetivo ? `<span class="compra-meta-item">🗓 ${fmtFechaCorta(c.fecha_objetivo)}</span>` : ''}
        ${c.categoria_sugerida && modo === 'wishlist_pre' ? `<span class="compra-meta-item">${escHtml(c.categoria_sugerida)}${c.subcategoria_sugerida ? '/' + escHtml(c.subcategoria_sugerida) : ''}</span>` : ''}
      </div>
      <div class="compra-progress">
        <div class="compra-progress-bar"><div class="compra-progress-fill" style="width:${pct}%;background:${pct >= 100 ? '#10b981' : 'var(--brand-primary,#3b82f6)'}"></div></div>
        <div class="compra-progress-info">
          <strong>${fmtCOP(c.ahorrado)}</strong> / ${fmtCOP(c.monto_estimado)} <span class="compra-pct">(${pct.toFixed(0)}%)</span>
          ${faltante > 0 && !isClosed ? `<span class="compra-faltante">· faltan ${fmtCOP(faltante)}</span>` : ''}
        </div>
      </div>
      ${viabilidad}
      ${modoInfo}
      ${c.notas ? `<div class="compra-notas">${escHtml(c.notas)}</div>` : ''}
    </div>
  `;
}

function escHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function fmtFechaCorta(s) {
  if (!s) return '';
  const d = new Date(s + 'T00:00:00');
  if (isNaN(d)) return s;
  return d.toLocaleDateString('es-CO', { day: '2-digit', month: 'short', year: '2-digit' });
}

// =============================================================================
// COMPRA MODAL — abrir, llenar, guardar, eliminar
// =============================================================================

function openCompraModal(id) {
  const form = document.getElementById('compra-modal-form');
  const title = document.getElementById('compra-modal-title');
  const meta = document.getElementById('compra-modal-meta');
  const delBtn = document.getElementById('compra-modal-delete');
  const execBtn = document.getElementById('compra-modal-execute');
  const aporteBtn = document.getElementById('compra-modal-aportar');
  const status = document.getElementById('compra-modal-status');
  status.textContent = '';

  populateCompraCategoriaSelectors(form);

  if (id) {
    const c = STATE.compras.find(x => x.id === id);
    if (!c) { toast('Compra no encontrada', 'error'); return; }
    STATE.compraEditing = id;
    title.textContent = 'Editar compra planeada';
    meta.innerHTML = '';
    form.id.value = c.id;
    form.nombre.value = c.nombre || '';
    form.monto_estimado.value = c.monto_estimado || 0;
    form.prioridad.value = c.prioridad || 'media';
    form.fecha_objetivo.value = c.fecha_objetivo || '';
    form.estado.value = c.estado || 'planeada';
    form.ahorrado.value = c.ahorrado || 0;
    form.categoria_sugerida.value = c.categoria_sugerida || 'caprichos';
    fillCompraSubcatsFor(form, form.categoria_sugerida.value);
    form.subcategoria_sugerida.value = c.subcategoria_sugerida || '';
    form.notas.value = c.notas || '';
    delBtn.hidden = false;
    // §23: ejecutar solo aplica a wishlist_pre activas. Para wishlist_externa
    // y amortizacion_tc, el botón nunca aparece (esos flujos no crean gasto).
    // v3 defense: si estado es amortizando/ejecutada_externa, también ocultar
    // aunque modo venga vacío del Sheet (columna no migrada).
    const modoC = String(c.modo || 'wishlist_pre');
    const estadoIndicaModoNoPre = ['amortizando','amortizada','ejecutada_externa'].indexOf(c.estado) >= 0;
    execBtn.hidden = (
      modoC !== 'wishlist_pre' ||
      estadoIndicaModoNoPre ||
      c.estado === 'ejecutada' ||
      c.estado === 'cancelada'
    );
    // Abonar: mismas condiciones de visibilidad que ejecutar (solo wishlist_pre
    // no terminal). Permite registrar abonos incrementales hacia la compra.
    if (aporteBtn) aporteBtn.hidden = execBtn.hidden;
    // Si la compra está en estado terminal, hint visual en meta + bloquea edición de campos sensibles.
    const isTerminal = ['ejecutada','ejecutada_externa','amortizada','cancelada'].indexOf(c.estado) >= 0;
    [form.nombre, form.monto_estimado, form.fecha_objetivo, form.categoria_sugerida, form.subcategoria_sugerida].forEach(el => {
      if (el) el.readOnly = isTerminal;
    });
    // §23 v3: botón Liquidar visible cuando la compra está en estado
    // amortizando, INDEPENDIENTE del campo modo. Cubre casos donde modo no
    // se persistió por columnas faltantes en el Sheet (migración a medias).
    const puedeAmortizar = (modoC === 'amortizacion_tc' || c.estado === 'amortizando')
      && c.estado !== 'amortizada'
      && c.estado !== 'cancelada';
    if (puedeAmortizar) {
      meta.innerHTML += ' <button type="button" class="btn btn-success btn-sm" id="compra-modal-liquidar-amort" style="margin-top:8px">Liquidar amortización</button>';
    }
  } else {
    STATE.compraEditing = null;
    title.textContent = 'Nueva compra planeada';
    meta.innerHTML = '';
    form.reset();
    form.id.value = '';
    form.estado.value = 'planeada';
    form.prioridad.value = 'media';
    form.ahorrado.value = 0;
    form.categoria_sugerida.value = 'caprichos';
    fillCompraSubcatsFor(form, 'caprichos');
    delBtn.hidden = true;
    execBtn.hidden = true;
    if (aporteBtn) aporteBtn.hidden = true;
  }
  document.getElementById('compra-modal-backdrop').hidden = false;
}

function closeCompraModal() {
  document.getElementById('compra-modal-backdrop').hidden = true;
  STATE.compraEditing = null;
}

// =============================================================================
// ABONAR A COMPRA — abono incremental (sesión 2026-05-30). Crea una
// transferencia interna desde una cuenta real → compras_proyectadas y suma al
// campo `ahorrado` de la compra. Cierra el ciclo §27 (al ejecutar la compra,
// ese ahorro pre-apartado se libera vía la transferencia 'cpdevol:').
// =============================================================================
function openAporteCompraModal() {
  const id = STATE.compraEditing;
  const c = (STATE.compras || []).find(x => x.id === id);
  if (!c) return;
  const form = document.getElementById('aporte-compra-modal-form');
  if (!form) return;
  const meta = document.getElementById('aporte-compra-modal-meta');
  const status = document.getElementById('aporte-compra-modal-status');
  if (status) status.textContent = '';
  // Poblar el select de cuenta de origen (solo cuentas líquidas reales).
  const sel = form.cuenta_origen;
  sel.innerHTML = CUENTAS
    .filter(cc => CUENTAS_LIQUIDAS.includes(cc.id) && cc.activo !== false)
    .map(cc => `<option value="${cc.id}">${escHtml(cc.short || cc.nombre || cc.id)}</option>`)
    .join('');
  form.id.value = c.id;
  sel.value = 'banco_a_ahorros';
  const faltante = Math.max(0, (Number(c.monto_estimado) || 0) - (Number(c.ahorrado) || 0));
  form.monto.value = faltante > 0 ? faltante : '';
  form.fecha.value = dateToYMD(new Date());
  form.descripcion.value = `Abono: ${c.nombre}`;
  if (meta) {
    meta.innerHTML = `<strong>${escHtml(c.nombre)}</strong> · ahorrado ${fmtCOP(Number(c.ahorrado) || 0)} de ${fmtCOP(Number(c.monto_estimado) || 0)}<br><small>Se creará una transferencia desde la cuenta elegida → Compras proyectadas, y se sumará al ahorrado.</small>`;
  }
  document.getElementById('aporte-compra-modal-backdrop').hidden = false;
}

function closeAporteCompraModal() {
  document.getElementById('aporte-compra-modal-backdrop').hidden = true;
}

async function confirmAporteCompra(e) {
  e.preventDefault();
  const form = document.getElementById('aporte-compra-modal-form');
  const status = document.getElementById('aporte-compra-modal-status');
  const monto = Number(form.monto.value) || 0;
  const cuenta_origen = form.cuenta_origen.value;
  if (monto <= 0) { if (status) status.textContent = '⚠ Monto inválido'; return; }
  if (!cuenta_origen) { if (status) status.textContent = '⚠ Elegí una cuenta de origen'; return; }
  if (status) status.textContent = 'Procesando…';
  const opts = { monto, fecha: form.fecha.value, cuenta_origen, descripcion: form.descripcion.value.trim() };
  const result = await postConfig('aporte_compra', { id: form.id.value, opts });
  if (!result.ok) { if (status) status.textContent = '❌ ' + (result.error || 'Error'); return; }
  if (status) status.textContent = `✓ Abono registrado · ahorrado: ${fmtCOP(result.ahorrado || 0)}`;
  toast('Abono registrado');
  await Promise.all([loadMovimientos(), loadCompras()]);
  applyFilters();
  renderCompras();
  setTimeout(() => { closeAporteCompraModal(); closeCompraModal(); }, 800);
}

// ── Asignar saldo libre a compras planeadas ──────────────────────────────────
// El saldo libre = balance(compras_proyectadas) − Σ ahorrado de compras activas
// (la "Diferencia" del header). Repartirlo entre compras NO mueve plata: solo
// sube su `ahorrado` (la plata ya está apartada en CP) → la Diferencia baja a 0.
// Reusa el action `update_compra` (acepta `ahorrado`) → sin redeploy de backend.
let _asignarSaldoState = null;

function _comprasDisponibleLibre() {
  const balances = balanceByCuenta();
  const saldoCuenta = balances['compras_proyectadas'] || 0;
  const ESTADOS_TERMINALES = new Set(['ejecutada', 'ejecutada_externa', 'amortizada', 'cancelada']);
  const activas = (STATE.compras || []).filter(c => !ESTADOS_TERMINALES.has(c.estado));
  const totalAhorrado = activas.reduce((s, c) => s + (Number(c.ahorrado) || 0), 0);
  return { disponible: Math.max(0, saldoCuenta - totalAhorrado), activas };
}

function openAsignarSaldoModal() {
  const { disponible, activas } = _comprasDisponibleLibre();
  const elegibles = activas
    .filter(c => String(c.modo || 'wishlist_pre') !== 'wishlist_externa' &&
                 Math.max(0, (Number(c.monto_estimado) || 0) - (Number(c.ahorrado) || 0)) > 0)
    .sort((a, b) => (COMPRAS_PRIORIDAD_RANK[a.prioridad] ?? 99) - (COMPRAS_PRIORIDAD_RANK[b.prioridad] ?? 99));

  if (disponible < 1000 || !elegibles.length) {
    toast('No hay saldo libre para asignar o no hay compras con cupo.');
    return;
  }

  _asignarSaldoState = { disponible, asignaciones: {}, elegibles };

  const meta = document.getElementById('asignar-saldo-modal-meta');
  if (meta) meta.innerHTML = `Tienes <strong>${fmtCOP(disponible)}</strong> apartado sin asignar. Repártelo entre tus compras. <small>No mueve plata: solo asigna el saldo que ya está en la cuenta apartada.</small>`;

  const list = document.getElementById('asignar-saldo-list');
  if (list) list.innerHTML = elegibles.map(_asignarSaldoCardHTML).join('');

  const status = document.getElementById('asignar-saldo-modal-status');
  if (status) { status.textContent = ''; status.className = 'modal-status'; }

  _asignarSaldoWire();
  _asignarSaldoUpdateTotals();
  document.getElementById('asignar-saldo-modal-backdrop').hidden = false;
}

function closeAsignarSaldoModal() {
  const b = document.getElementById('asignar-saldo-modal-backdrop');
  if (b) b.hidden = true;
  _asignarSaldoState = null;
}

function _asignarSaldoCardHTML(c) {
  const ahorrado = Number(c.ahorrado) || 0;
  const monto = Number(c.monto_estimado) || 0;
  const falta = Math.max(0, monto - ahorrado);
  const prio = COMPRAS_PRIORIDAD_BADGE[c.prioridad] || COMPRAS_PRIORIDAD_BADGE.media;
  return `
    <div class="asignar-saldo-card" data-compra-id="${escHtml(c.id)}">
      <div class="asignar-saldo-card-head">
        <span class="asignar-saldo-card-title">${escHtml(c.nombre)}</span>
        <span class="compra-badge" style="background:${prio.color}22;color:${prio.color}">${prio.label}</span>
      </div>
      <div class="asignar-saldo-card-meta">${fmtCOP(ahorrado)} / ${fmtCOP(monto)} · faltan ${fmtCOP(falta)}</div>
      <div class="asignar-saldo-card-input-row">
        <span class="asignar-saldo-card-input-label">Asignar:</span>
        <input type="number" class="asignar-saldo-input" data-compra-id="${escHtml(c.id)}"
               inputmode="numeric" min="0" max="${falta}" step="1" value="" placeholder="0"
               aria-label="Monto a asignar a ${escHtml(c.nombre)}">
      </div>
    </div>`;
}

function _asignarSaldoWire() {
  document.querySelectorAll('.asignar-saldo-input').forEach(inp => {
    inp.addEventListener('input', () => {
      const id = inp.dataset.compraId;
      const max = Number(inp.max) || 0;
      let v = Math.floor(Number(inp.value) || 0);
      if (v < 0) { v = 0; inp.value = '0'; }
      if (v > max) { v = max; inp.value = String(max); }  // tope = lo que falta
      _asignarSaldoState.asignaciones[id] = v;
      const card = inp.closest('.asignar-saldo-card');
      if (card) card.classList.toggle('asignar-saldo-card--cierra', v > 0 && v === max);
      _asignarSaldoUpdateTotals();
    });
  });
}

function _asignarSaldoUpdateTotals() {
  const st = _asignarSaldoState;
  if (!st) return;
  const asignado = Object.values(st.asignaciones).reduce((s, v) => s + (Number(v) || 0), 0);
  const restante = st.disponible - asignado;
  const setTxt = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
  setTxt('asignar-saldo-disponible', fmtCOP(st.disponible));
  setTxt('asignar-saldo-asignado', fmtCOP(asignado));
  const restEl = document.getElementById('asignar-saldo-restante');
  if (restEl) {
    restEl.textContent = fmtCOP(restante);
    restEl.classList.toggle('asignar-saldo-neg', restante < 0);
  }
  const confirmBtn = document.getElementById('asignar-saldo-modal-confirm');
  if (confirmBtn) confirmBtn.disabled = asignado <= 0 || restante < 0;
}

async function confirmAsignarSaldo() {
  const st = _asignarSaldoState;
  if (!st) return;
  const status = document.getElementById('asignar-saldo-modal-status');
  const setErr = msg => { if (status) { status.textContent = msg; status.className = 'modal-status error'; } };

  const items = st.elegibles
    .map(c => ({ c, monto: Math.floor(Number(st.asignaciones[c.id]) || 0) }))
    .filter(x => x.monto > 0);
  if (!items.length) { setErr('⚠ Asigna al menos un monto.'); return; }

  // Tope por compra: nuevo ahorrado nunca supera el monto estimado.
  for (const x of items) {
    const monto = Number(x.c.monto_estimado) || 0;
    const ahorrado = Number(x.c.ahorrado) || 0;
    if (ahorrado + x.monto > monto + 0.01) {
      setErr(`⚠ "${x.c.nombre}": no puedes asignar más de lo que le falta.`);
      return;
    }
  }

  // Revalidar contra el disponible REAL (pudo cambiar desde que abrió el modal).
  const { disponible: disponibleReal } = _comprasDisponibleLibre();
  const total = items.reduce((s, x) => s + x.monto, 0);
  if (total > disponibleReal + 0.01) {
    st.disponible = disponibleReal;
    _asignarSaldoUpdateTotals();
    setErr(`⚠ El saldo libre cambió a ${fmtCOP(disponibleReal)}. Ajusta los montos.`);
    return;
  }

  if (status) { status.textContent = 'Asignando…'; status.className = 'modal-status'; }
  const confirmBtn = document.getElementById('asignar-saldo-modal-confirm');
  if (confirmBtn) confirmBtn.disabled = true;

  // Una llamada update_compra por compra (action existente; no mueve plata).
  // Enviamos el ahorrado ABSOLUTO nuevo. Si una falla, paramos y reportamos.
  let okCount = 0;
  for (const x of items) {
    const nuevoAhorrado = (Number(x.c.ahorrado) || 0) + x.monto;
    let r;
    try {
      r = await postConfig('update_compra', { id: x.c.id, fields: { ahorrado: nuevoAhorrado } });
    } catch (err) {
      r = { ok: false, error: String(err) };
    }
    if (!(r && r.ok)) {
      setErr(`❌ Error al asignar a "${x.c.nombre}": ${(r && r.error) || 'desconocido'}. ${okCount} compra(s) ya quedaron asignadas.`);
      await loadCompras(); applyFilters(); renderCompras();
      return;
    }
    const local = (STATE.compras || []).find(cc => cc.id === x.c.id);
    if (local) local.ahorrado = nuevoAhorrado;  // optimistic
    okCount++;
  }

  toast(`✓ Saldo asignado a ${okCount} compra${okCount > 1 ? 's' : ''}`);
  closeAsignarSaldoModal();
  applyFilters();
  renderCompras();
  // Refresco diferido contra el Sheet real.
  setTimeout(async () => {
    try { await loadCompras(); applyFilters(); renderCompras(); } catch (_) { /* silent */ }
  }, 4000);
}

function populateCompraCategoriaSelectors(form) {
  // Llena categoria_sugerida con todas las categorías de gasto + caprichos arriba
  const cats = Object.keys(CATEGORIAS).filter(k => CATEGORIAS[k].tipo === 'gasto');
  form.categoria_sugerida.innerHTML = cats.map(c => `<option value="${c}">${c}</option>`).join('');
  form.categoria_sugerida.onchange = () => fillCompraSubcatsFor(form, form.categoria_sugerida.value);
  fillCompraSubcatsFor(form, form.categoria_sugerida.value);
}

function fillCompraSubcatsFor(form, cat) {
  const subs = (CATEGORIAS[cat] && CATEGORIAS[cat].subs) || [];
  form.subcategoria_sugerida.innerHTML = subs.map(s => `<option value="${s}">${s}</option>`).join('');
}

async function saveCompraModal(e) {
  e.preventDefault();
  const form = document.getElementById('compra-modal-form');
  const status = document.getElementById('compra-modal-status');
  const compra = {
    nombre: form.nombre.value.trim(),
    monto_estimado: Number(form.monto_estimado.value) || 0,
    prioridad: form.prioridad.value,
    fecha_objetivo: form.fecha_objetivo.value,
    estado: form.estado.value,
    ahorrado: Number(form.ahorrado.value) || 0,
    categoria_sugerida: form.categoria_sugerida.value,
    subcategoria_sugerida: form.subcategoria_sugerida.value,
    notas: form.notas.value.trim(),
  };
  if (!compra.nombre || compra.monto_estimado <= 0) {
    status.textContent = '⚠ Nombre y monto estimado son obligatorios.';
    status.style.color = '#ef4444';
    return;
  }
  status.textContent = 'Guardando…';
  status.style.color = 'var(--text-secondary)';

  const id = form.id.value;
  let result;
  if (id) {
    result = await postConfig('update_compra', { id, fields: compra });
  } else {
    result = await postConfig('add_compra', { compra });
  }
  if (!result.ok) {
    status.textContent = '❌ Error: ' + (result.error || 'desconocido');
    status.style.color = '#ef4444';
    return;
  }
  status.textContent = '✓ Guardado';
  status.style.color = '#10b981';
  await loadCompras();
  renderCompras();
  setTimeout(closeCompraModal, 600);
}

async function deleteCompra() {
  const id = document.getElementById('compra-modal-form').id.value;
  if (!id) return;
  const c = STATE.compras.find(x => x.id === id);
  if (!c) return;
  if (!(await confirmModal({
    title: 'Eliminar compra',
    message: `¿Eliminar la compra "${c.nombre}"? Esta acción no se puede deshacer.\n\nNota: si ya hiciste transferencias para esta compra, esos movimientos NO se borran.`,
    confirmText: 'Eliminar',
    danger: true,
  }))) return;
  const status = document.getElementById('compra-modal-status');
  status.textContent = 'Eliminando…';
  const result = await postConfig('delete_compra', { id });
  if (!result.ok) {
    status.textContent = '❌ Error: ' + (result.error || 'desconocido');
    status.style.color = '#ef4444';
    return;
  }
  toast('Compra eliminada');
  await loadCompras();
  renderCompras();
  closeCompraModal();
}

// =============================================================================
// EXECUTE COMPRA — modal de confirmación + creación atómica de movimiento
// =============================================================================

function openExecuteModal() {
  const compraForm = document.getElementById('compra-modal-form');
  const id = compraForm.id.value;
  if (!id) return;
  const c = STATE.compras.find(x => x.id === id);
  if (!c) return;

  const form = document.getElementById('execute-modal-form');
  const meta = document.getElementById('execute-modal-meta');
  const status = document.getElementById('execute-modal-status');
  status.textContent = '';

  // Llenar selectors de categoría/subcategoría
  const cats = Object.keys(CATEGORIAS).filter(k => CATEGORIAS[k].tipo === 'gasto');
  form.categoria.innerHTML = cats.map(cc => `<option value="${cc}">${cc}</option>`).join('');
  form.categoria.onchange = () => {
    const subs = (CATEGORIAS[form.categoria.value] && CATEGORIAS[form.categoria.value].subs) || [];
    form.subcategoria.innerHTML = subs.map(s => `<option value="${s}">${s}</option>`).join('');
  };

  // Poblar el select de cuenta real de origen (solo cuentas líquidas reales).
  const cuentasReales = CUENTAS.filter(cc => CUENTAS_LIQUIDAS.includes(cc.id) && cc.activo !== false);
  form.cuenta_origen.innerHTML = cuentasReales
    .map(cc => `<option value="${cc.id}">${escHtml(cc.short || cc.nombre || cc.id)}</option>`)
    .join('');

  // Calcular ahorro disponible real: lo apartado en la compra, capado al saldo
  // real de compras_proyectadas (no podemos liberar más de lo que hay en CP).
  const cpBalance = (balanceByCuenta()['compras_proyectadas']) || 0;
  const earmark = Math.max(0, Math.min(Number(c.ahorrado) || 0, cpBalance));

  let splitMsg;
  if (earmark > 0) {
    splitMsg = `💰 Se usarán ${fmtCOP(earmark)} ya apartados en Compras proyectadas + el resto desde la cuenta elegida.`;
  } else {
    splitMsg = 'El gasto saldrá completo de la cuenta que elijas.';
  }
  meta.innerHTML = `<strong>${escHtml(c.nombre)}</strong> · ${fmtCOP(c.monto_estimado)} estimado · ahorrado ${fmtCOP(c.ahorrado)}<br><small>${splitMsg}</small>`;

  form.id.value = c.id;
  form.monto_real.value = c.monto_estimado || 0;
  form.descripcion.value = c.nombre;
  form.fecha.value = dateToYMD(new Date());
  form.cuenta_origen.value = 'banco_a_ahorros';
  form.categoria.value = c.categoria_sugerida || 'caprichos';
  const subs = (CATEGORIAS[form.categoria.value] && CATEGORIAS[form.categoria.value].subs) || [];
  form.subcategoria.innerHTML = subs.map(s => `<option value="${s}">${s}</option>`).join('');
  form.subcategoria.value = c.subcategoria_sugerida || subs[0] || '';

  document.getElementById('execute-modal-backdrop').hidden = false;
}

function closeExecuteModal() {
  document.getElementById('execute-modal-backdrop').hidden = true;
}

async function confirmExecuteCompra(e) {
  e.preventDefault();
  const form = document.getElementById('execute-modal-form');
  const status = document.getElementById('execute-modal-status');
  const id = form.id.value;
  if (!id) return;
  const cuentaOrigen = form.cuenta_origen.value;
  if (!cuentaOrigen) {
    status.textContent = '⚠ Elegí una cuenta de origen';
    status.style.color = '#ef4444';
    return;
  }
  const montoReal = Number(form.monto_real.value) || 0;
  // Recalcular el ahorro a liberar con el monto_real actual (el usuario pudo
  // haberlo cambiado): min(ahorrado de la compra, saldo real de CP, monto_real).
  const c = STATE.compras.find(x => x.id === id);
  const cpBalance = (balanceByCuenta()['compras_proyectadas']) || 0;
  const usarAhorrado = c
    ? Math.max(0, Math.min(Number(c.ahorrado) || 0, Math.max(0, cpBalance), montoReal))
    : 0;
  const opts = {
    monto_real: montoReal,
    cuenta_origen: cuentaOrigen,
    usar_ahorrado: usarAhorrado,
    descripcion: form.descripcion.value.trim(),
    fecha: form.fecha.value,
    categoria: form.categoria.value,
    subcategoria: form.subcategoria.value,
  };
  if (opts.monto_real <= 0) {
    status.textContent = '⚠ Monto inválido';
    status.style.color = '#ef4444';
    return;
  }
  status.textContent = 'Creando movimiento…';
  status.style.color = 'var(--text-secondary)';
  const result = await postConfig('execute_compra', { id, opts });
  if (!result.ok) {
    status.textContent = '❌ Error: ' + (result.error || 'desconocido');
    status.style.color = '#ef4444';
    return;
  }
  if (result.already_executed) {
    status.textContent = '⚠ Ya estaba ejecutada';
  } else {
    status.textContent = `✓ Movimiento creado: ${result.movimiento_id || ''}`;
  }
  status.style.color = '#10b981';
  toast('Compra ejecutada y movimiento creado');
  // Recargar todo: movimientos (para que aparezca el gasto) + compras (para que el estado cambie)
  await Promise.all([loadMovimientos(), loadCompras()]);
  applyFilters();
  setTimeout(() => { closeExecuteModal(); closeCompraModal(); }, 800);
}

// =============================================================================
// COMPRA DISAMBIGUATION + LINK + LIQUIDATE (sesión 2026-05-26 §23)
//
// Tres flujos UI nuevos que cierran el gap doble conteo + habilitan el Caso B:
//   - openCompraDisambigModal()       → step 0 cuando se crea una nueva compra
//   - openLinkCompraModal(mode)       → Caso A o Caso B
//   - openLiquidarAmortizacionModal() → cierra el ciclo Caso B
// =============================================================================

function openCompraDisambigModal() {
  document.getElementById('compra-disambig-modal-backdrop').hidden = false;
}
function closeCompraDisambigModal() {
  document.getElementById('compra-disambig-modal-backdrop').hidden = true;
}

function openLinkCompraModal(mode) {
  const backdrop = document.getElementById('link-compra-modal-backdrop');
  const form = document.getElementById('link-compra-modal-form');
  const title = document.getElementById('link-compra-modal-title');
  const meta = document.getElementById('link-compra-modal-meta');
  const amortExtra = document.getElementById('link-compra-amort-extra');
  const externaExtra = document.getElementById('link-compra-externa-extra');
  const status = document.getElementById('link-compra-modal-status');
  status.textContent = '';
  form.reset();
  form.mode.value = mode;
  form.mov_id.value = '';
  if (mode === 'wishlist_externa') {
    title.textContent = 'Vincular compra a gasto existente';
    meta.innerHTML = '<small>Selecciona el movimiento ya registrado que corresponde a esta compra. Se vinculará al wishlist y el motor dejará de proyectarla como evento futuro.</small>';
    amortExtra.hidden = true;
    externaExtra.hidden = false;
  } else if (mode === 'amortizacion_tc') {
    title.textContent = 'Amortizar compra TC';
    meta.innerHTML = '<small>Elegí la compra TC ya hecha. Vas a apartar dinero en <code>compras_proyectadas</code> para amortizarla. El motor consumirá ese ahorro durante el próximo <code>pago_tc</code> sin contarlo doble.</small>';
    amortExtra.hidden = false;
    externaExtra.hidden = true;
  }
  renderLinkCompraMovList(mode, '');
  backdrop.hidden = false;
}
function closeLinkCompraModal() {
  document.getElementById('link-compra-modal-backdrop').hidden = true;
}

function linkCompraCandidates(mode) {
  // Devuelve movs candidatos para vincular según modo.
  // Reglas:
  //   - tipo === 'gasto'
  //   - cuenta_origen tipo='tarjeta_credito' SOLO si mode === 'amortizacion_tc'
  //   - mov.notas NO contiene 'link_compra:' (idempotency / split 1-a-N v2)
  //   - mov.notas NO indica reembolso activo (parcial:|reembolso_pendiente)
  //   - mov.notas NO indica split-padre (split_pago_padre:|split_parent)
  //   - fecha dentro de los últimos 45d (amortizacion) o 30d (externa)
  const hoy = new Date(); hoy.setHours(0,0,0,0);
  const lookbackDays = mode === 'amortizacion_tc' ? 45 : 30;
  const minFecha = dateAdd(hoy, -lookbackDays);
  const minYMD = dateToYMD(minFecha);
  const movs = (STATE.movimientos || []).filter(m => {
    if (m.tipo !== 'gasto') return false;
    const ymd = m.fechaStr || (m.fecha instanceof Date ? dateToYMD(m.fecha) : '');
    if (ymd < minYMD) return false;
    const cuenta = CUENTAS_BY_ID[m.cuenta_origen];
    const esTC = cuenta && cuenta.tipo === 'tarjeta_credito';
    if (mode === 'amortizacion_tc' && !esTC) return false;
    const notas = String(m.notas || '');
    if (notas.indexOf('link_compra:') >= 0) return false;
    if (/(^|[,\s|])parcial:/i.test(notas)) return false;
    if (notas.indexOf('reembolso_pendiente') >= 0) return false;
    if (notas.indexOf('split_pago_padre:') >= 0) return false;
    if (notas.indexOf('split_parent') >= 0) return false;
    return true;
  });
  movs.sort((a, b) => (b.fechaStr || '').localeCompare(a.fechaStr || ''));
  return movs;
}

function renderLinkCompraMovList(mode, query) {
  const listEl = document.getElementById('link-compra-mov-list');
  const countEl = document.getElementById('link-compra-count');
  const movs = linkCompraCandidates(mode);
  const q = String(query || '').toLowerCase().trim();
  const filtered = q
    ? movs.filter(m =>
        (String(m.descripcion || '').toLowerCase().indexOf(q) >= 0) ||
        (String(m.merchant || '').toLowerCase().indexOf(q) >= 0) ||
        (String(m.cuenta_origen || '').toLowerCase().indexOf(q) >= 0)
      )
    : movs;
  // Contador del paso 2
  if (countEl) {
    const total = filtered.length;
    const totalAll = movs.length;
    if (!totalAll) countEl.textContent = '';
    else if (q && total !== totalAll) countEl.textContent = `${total} de ${totalAll}`;
    else countEl.textContent = `${total} ${total === 1 ? 'movimiento' : 'movimientos'}`;
  }
  if (!filtered.length) {
    listEl.innerHTML = `<p class="linkcompra-empty">${q ? 'Sin resultados para esa búsqueda.' : 'No hay movimientos candidatos. Verificá que el gasto exista en Transacciones y que no esté ya vinculado a otra compra.'}</p>`;
    return;
  }
  listEl.innerHTML = filtered.slice(0, 50).map(m => {
    const ymd = m.fechaStr || (m.fecha instanceof Date ? dateToYMD(m.fecha) : '');
    const cuenta = CUENTAS_BY_ID[m.cuenta_origen];
    const cuentaLabel = cuenta ? (cuenta.short || cuenta.id) : (m.cuenta_origen || '?');
    const cuentaCls = cuenta ? bankClass(cuenta.banco) : 'virtual';
    const desc = m.descripcion || m.merchant || '(sin descripción)';
    return `
      <label class="linkcompra-row">
        <input type="radio" name="link_mov_radio" value="${escHtml(m.id)}" data-monto="${m.monto}" class="linkcompra-row-radio">
        <span class="linkcompra-row-radio-visual" aria-hidden="true"></span>
        <span class="linkcompra-row-main">
          <span class="linkcompra-row-desc">${escHtml(desc)}</span>
          <span class="linkcompra-row-date">${fmtFechaCorta(ymd)}</span>
        </span>
        <span class="linkcompra-row-acc tx-pill tx-pill--${cuentaCls}">${escHtml(cuentaLabel)}</span>
        <span class="linkcompra-row-amount">${fmtCOP(m.monto)}</span>
      </label>
    `;
  }).join('');
  // Bind selección → llena hidden mov_id y monto_amortizar (si aplica)
  listEl.querySelectorAll('input[name="link_mov_radio"]').forEach(r => {
    r.addEventListener('change', () => {
      const form = document.getElementById('link-compra-modal-form');
      form.mov_id.value = r.value;
      const montoEl = form.querySelector('input[name="monto_amortizar"]');
      if (montoEl) montoEl.value = r.dataset.monto || '';
      // Highlight visual de la fila seleccionada
      listEl.querySelectorAll('.linkcompra-row').forEach(row => row.classList.remove('linkcompra-row--selected'));
      r.closest('.linkcompra-row')?.classList.add('linkcompra-row--selected');
    });
  });
}

async function submitLinkCompraModal(e) {
  e.preventDefault();
  const form = document.getElementById('link-compra-modal-form');
  const status = document.getElementById('link-compra-modal-status');
  const mode = form.mode.value;
  const movId = form.mov_id.value;
  const nombre = form.nombre.value.trim();
  if (!movId) { status.textContent = '⚠ Seleccioná un movimiento de la lista'; status.style.color = '#ef4444'; return; }
  if (!nombre) { status.textContent = '⚠ El nombre es obligatorio'; status.style.color = '#ef4444'; return; }
  const mov = (STATE.movimientos || []).find(m => m.id === movId);
  if (!mov) { status.textContent = '⚠ Movimiento no encontrado'; status.style.color = '#ef4444'; return; }
  let monto_estimado = mov.monto;
  if (mode === 'amortizacion_tc') {
    monto_estimado = Number(form.monto_amortizar.value) || mov.monto;
    if (monto_estimado <= 0 || monto_estimado > mov.monto) {
      status.textContent = '⚠ El monto a amortizar debe ser >0 y ≤ monto de la compra ($' + fmtCOP(mov.monto) + ')';
      status.style.color = '#ef4444';
      return;
    }
  }
  const compra = {
    nombre,
    monto_estimado,
    modo: mode,
    movimiento_id_ref: movId,
    prioridad: 'media',
    categoria_sugerida: 'caprichos',
    subcategoria_sugerida: 'otros',
  };
  if (mode === 'amortizacion_tc') {
    compra.cuenta_tc_destino = mov.cuenta_origen;
  } else if (mode === 'wishlist_externa') {
    const devEl = form.devolver_ahorrado_a;
    if (devEl && devEl.value) compra.devolver_ahorrado_a = devEl.value;
  }
  status.textContent = 'Vinculando…';
  status.style.color = 'var(--text-secondary)';
  const result = await postConfig('add_compra', { compra });
  if (!result.ok) {
    status.textContent = '❌ ' + (result.error || 'error desconocido');
    status.style.color = '#ef4444';
    return;
  }
  status.textContent = '✓ Vinculado';
  status.style.color = '#10b981';
  toast(mode === 'amortizacion_tc' ? 'Amortización creada' : 'Compra vinculada');
  await Promise.all([loadCompras(), loadMovimientos()]);
  applyFilters();
  setTimeout(closeLinkCompraModal, 700);
}

function openLiquidarAmortizacionModal(cpId) {
  const compra = (STATE.compras || []).find(c => c.id === cpId);
  if (!compra) { toast('Compra no encontrada', 'error'); return; }
  const form = document.getElementById('liquidar-amort-modal-form');
  const meta = document.getElementById('liquidar-amort-modal-meta');
  const status = document.getElementById('liquidar-amort-modal-status');
  status.textContent = '';
  form.reset();
  form.cp_id.value = cpId;
  // Default cuenta_destino: heurística inferirContrapartePagoTC.
  const cuentaDefault = compra.cuenta_tc_destino
    ? inferirContrapartePagoTC(compra.cuenta_tc_destino)
    : 'banco_a_ahorros';
  form.cuenta_destino.value = cuentaDefault;
  form.fecha.value = dateToYMD(new Date());
  const ahorrado = Number(compra.ahorrado) || 0;
  meta.innerHTML = `<strong>${escHtml(compra.nombre)}</strong><br><small>Apartado en compras_proyectadas: <strong>${fmtCOP(ahorrado)}</strong>. Se creará una transferencia <code>compras_proyectadas → cuenta_destino</code> por ese monto y la amortización quedará como <code>amortizada</code>.</small>`;
  document.getElementById('liquidar-amort-modal-backdrop').hidden = false;
}
function closeLiquidarAmortizacionModal() {
  document.getElementById('liquidar-amort-modal-backdrop').hidden = true;
}

async function submitLiquidarAmortizacionModal(e) {
  e.preventDefault();
  const form = document.getElementById('liquidar-amort-modal-form');
  const status = document.getElementById('liquidar-amort-modal-status');
  const cpId = form.cp_id.value;
  const opts = {
    cuenta_destino: form.cuenta_destino.value,
    fecha: form.fecha.value,
  };
  status.textContent = 'Liquidando…';
  status.style.color = 'var(--text-secondary)';
  const result = await postConfig('liquidate_amortizacion', { cp_id: cpId, opts });
  if (!result.ok) {
    status.textContent = '❌ ' + (result.error || 'error desconocido');
    status.style.color = '#ef4444';
    return;
  }
  status.textContent = '✓ Liquidada';
  status.style.color = '#10b981';
  toast('Amortización liquidada');
  await Promise.all([loadCompras(), loadMovimientos()]);
  applyFilters();
  setTimeout(closeLiquidarAmortizacionModal, 700);
}

// =============================================================================
// PLAN FINANCIERO — recurrentes + motor de proyección + plan de pago de TCs
// =============================================================================

// Cuentas consideradas "líquidas" para el plan financiero.
// Decisión 2026-05-10: incluir cajita_salidas (donde se aparta dinero para
// pagar TCs) pero NO cajita_ahorro (intocable) ni CDT (bloqueado) ni
// compras_proyectadas (earmarked por wishlist).
const CUENTAS_LIQUIDAS = ['banco_a_ahorros', 'banco_b_ahorros', 'efectivo', 'banco_b_cajita_salidas'];

// Preferencia de cuenta de pago por TC. El motor escoge la primera cuenta
// con saldo suficiente al día del pago. Si ninguna alcanza individualmente,
// usa la primera con el mayor saldo (y registra que faltó liquidez).
// Decisión 2026-05-10: David paga "desde donde haya plata", pero hay
// preferencias razonables: para banco_c se aparta dinero en cajita_salidas;
// para una TC, lo natural es pagar desde la cuenta de ahorros del mismo banco si alcanza.
const TC_PAGO_PREFERENCIA = {
  banco_c_tc:  ['banco_b_cajita_salidas', 'banco_b_ahorros', 'banco_a_ahorros', 'efectivo'],
  banco_b_tc: ['banco_b_ahorros', 'banco_a_ahorros', 'banco_b_cajita_salidas', 'efectivo'],
};
const TC_PAGO_PREFERENCIA_DEFAULT = ['banco_a_ahorros', 'banco_b_ahorros', 'banco_b_cajita_salidas', 'efectivo'];

// Estados "activos" de compras_planeadas que generan evento `compra_planeada`
// fantasma en el motor. Sesión 2026-05-26 §23 — antes el filtro era negativo
// (`!== 'ejecutada' && !== 'cancelada'`), pero al agregar estados nuevos
// (ejecutada_externa, amortizando, amortizada) ese filtro fallaba por
// omisión. El set positivo es robusto a estados futuros.
const ESTADOS_ACTIVOS_WISHLIST = new Set(['planeada', 'ahorrando', 'lista']);

async function loadRecurrentesYCuentasMeta() {
  try {
    const res = await apiGet('all');
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Error desconocido');
    const data = json.data || {};

    // Si data.recurrentes no viene (Web App viejo que no fue redeployado),
    // intentamos el endpoint específico como fallback.
    let recurrentesRaw = data.recurrentes;
    if (!Array.isArray(recurrentesRaw)) {
      try {
        const r2 = await apiGet('list_recurrentes');
        const j2 = await r2.json();
        if (j2.ok && Array.isArray(j2.data)) {
          recurrentesRaw = j2.data;
          dlog('ℹ Recurrentes cargados vía fallback list_recurrentes (el endpoint ?action=all no los devolvió — Web App probablemente desactualizado).');
        } else {
          recurrentesRaw = [];
          console.warn('⚠ El Web App no devuelve recurrentes ni en ?action=all ni en ?action=list_recurrentes. Verifica que esté desplegada la versión nueva.');
        }
      } catch (_) {
        recurrentesRaw = [];
      }
    }

    STATE.recurrentes = recurrentesRaw.map(r => ({
      ...r,
      monto: Number(r.monto) || 0,
      dia_mes: parseInt(r.dia_mes, 10) || 1,
      activo: r.activo === true || String(r.activo).toUpperCase() === 'TRUE',
      regla_dia: String(r.regla_dia || '').trim(),
      patron_match: String(r.patron_match || '').trim(),
    }));

    // Construir cuentasMeta (dia_corte/dia_pago) desde la pestaña Cuentas
    STATE.cuentasMeta = {};
    (data.cuentas || []).forEach(c => {
      const cuentaId = String(c.cuenta_id || '').trim();
      if (!cuentaId) return;
      const dc = parseInt(String(c.dia_corte || '').replace(/[^\d]/g, ''), 10);
      const dp = parseInt(String(c.dia_pago || '').replace(/[^\d]/g, ''), 10);
      if (dc >= 1 && dc <= 31) {
        STATE.cuentasMeta[cuentaId] = STATE.cuentasMeta[cuentaId] || {};
        STATE.cuentasMeta[cuentaId].dia_corte = dc;
      }
      if (dp >= 1 && dp <= 31) {
        STATE.cuentasMeta[cuentaId] = STATE.cuentasMeta[cuentaId] || {};
        STATE.cuentasMeta[cuentaId].dia_pago = dp;
      }
    });
    dlog(`✅ ${STATE.recurrentes.length} recurrentes + meta de ${Object.keys(STATE.cuentasMeta).length} cuentas cargadas`);
  } catch (err) {
    console.warn('No se pudieron cargar recurrentes/cuentasMeta:', err);
    STATE.recurrentes = [];
    STATE.cuentasMeta = {};
  }
}

// ----------------------------------------------------------------------------
// Helpers de fechas
// ----------------------------------------------------------------------------

function dateAdd(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

function dateToYMD(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function ymdToDate(s) {
  return new Date(s + 'T00:00:00');
}

function diaMesValido(year, month, dia) {
  // Trunca el día al último disponible si el mes no tiene ese día (ej. 31 en feb).
  const ultimoDia = new Date(year, month + 1, 0).getDate();
  return Math.min(dia, ultimoDia);
}

// Devuelve la próxima fecha (>= hoy) en que ocurre `dia_mes`.
function proximaFechaConDia(diaMes, fechaInicio) {
  const hoy = fechaInicio || new Date();
  const y = hoy.getFullYear(), m = hoy.getMonth(), d = hoy.getDate();
  const diaEnMesActual = diaMesValido(y, m, diaMes);
  if (diaEnMesActual >= d) {
    return new Date(y, m, diaEnMesActual);
  }
  const ny = m === 11 ? y + 1 : y;
  const nm = m === 11 ? 0 : m + 1;
  return new Date(ny, nm, diaMesValido(ny, nm, diaMes));
}

// ----------------------------------------------------------------------------
// Festivos colombianos + días hábiles
// ----------------------------------------------------------------------------
// Calcula la fecha de Pascua (Domingo de Resurrección) para un año dado
// usando el algoritmo Anónimo Gregoriano (Meeus/Jones/Butcher).
function calcularPascua(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const mo = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * mo + 114) / 31);
  const day = ((h + l - 7 * mo + 114) % 31) + 1;
  return new Date(year, month - 1, day);
}

// Traslada un festivo al lunes siguiente (Ley Emiliani Colombia).
// Si la fecha cae lunes, no se traslada. Si cae martes-domingo, se va al lunes siguiente.
function trasladarALunes(date) {
  const dow = date.getDay(); // 0=domingo..6=sábado
  if (dow === 1) return date;
  const offset = dow === 0 ? 1 : (8 - dow);  // domingo→+1, otros→días hasta próx. lunes
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset);
}

// Cache de festivos por año (cálculo no trivial, vale la pena memoizar).
const _festivosColombiaCache = {};

// Devuelve un Set de strings YYYY-MM-DD con todos los festivos colombianos del año.
function getFestivosColombia(year) {
  if (_festivosColombiaCache[year]) return _festivosColombiaCache[year];
  const set = new Set();
  const add = (d) => set.add(dateToYMD(d));

  // --- Fijos (no se trasladan) ---
  add(new Date(year, 0, 1));   // Año Nuevo
  add(new Date(year, 4, 1));   // Día del Trabajo
  add(new Date(year, 6, 20));  // Independencia
  add(new Date(year, 7, 7));   // Batalla de Boyacá
  add(new Date(year, 11, 8));  // Inmaculada Concepción
  add(new Date(year, 11, 25)); // Navidad

  // --- Movibles trasladados al lunes (Ley Emiliani) ---
  add(trasladarALunes(new Date(year, 0, 6)));   // Reyes Magos
  add(trasladarALunes(new Date(year, 2, 19)));  // San José
  add(trasladarALunes(new Date(year, 5, 29)));  // San Pedro y San Pablo
  add(trasladarALunes(new Date(year, 7, 15)));  // Asunción de la Virgen
  add(trasladarALunes(new Date(year, 9, 12)));  // Día de la Raza
  add(trasladarALunes(new Date(year, 10, 1)));  // Todos los Santos
  add(trasladarALunes(new Date(year, 10, 11))); // Independencia de Cartagena

  // --- Religiosos basados en Pascua ---
  const pascua = calcularPascua(year);
  const py = pascua.getFullYear(), pm = pascua.getMonth(), pd = pascua.getDate();
  add(new Date(py, pm, pd - 3));   // Jueves Santo (no trasladado)
  add(new Date(py, pm, pd - 2));   // Viernes Santo (no trasladado)
  // Ascensión (43 días después de Pascua), trasladada a lunes
  add(trasladarALunes(new Date(py, pm, pd + 43)));
  // Corpus Christi (64 días después), trasladado a lunes
  add(trasladarALunes(new Date(py, pm, pd + 64)));
  // Sagrado Corazón (71 días después), trasladado a lunes
  add(trasladarALunes(new Date(py, pm, pd + 71)));

  _festivosColombiaCache[year] = set;
  return set;
}

// True si la fecha es día hábil en Colombia (lunes-viernes, no festivo).
function esDiaHabil(date) {
  const dow = date.getDay();
  if (dow === 0 || dow === 6) return false; // sábado o domingo
  const festivos = getFestivosColombia(date.getFullYear());
  return !festivos.has(dateToYMD(date));
}

// Retrocede hasta el día hábil inmediatamente anterior (puede ser la misma fecha
// si ya es hábil). Útil para nóminas: "te pagan el día hábil anterior si la
// fecha base cae fin de semana o festivo".
function findPrevDiaHabil(date) {
  let d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  while (!esDiaHabil(d)) {
    d = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1);
  }
  return d;
}

// ----------------------------------------------------------------------------
// Cálculo de la fecha real de un recurrente según `regla_dia`.
// Si regla_dia es null/vacío → usa `dia_mes` directo (comportamiento original).
// Si regla_dia = 'dia_habil_anterior' → toma dia_mes y retrocede al día hábil
//   anterior si cae fin de semana o festivo.
// Si regla_dia = 'nomina_q2_habil' → ignora dia_mes y calcula según el mes:
//   - Febrero: día 27
//   - Mes 30 días: día 29
//   - Mes 31 días: día 30
//   Luego ajusta al día hábil anterior si cae fin de semana o festivo.
// ----------------------------------------------------------------------------
function calcularFechaRecurrente(rec, year, month) {
  const regla = (rec.regla_dia || '').trim();
  let baseDia;

  if (regla === 'nomina_q2_habil') {
    const ultimoDia = new Date(year, month + 1, 0).getDate();
    if (month === 1) baseDia = 27;                  // Febrero
    else if (ultimoDia === 30) baseDia = 29;        // Mes de 30 días
    else baseDia = 30;                              // Mes de 31 días (default)
  } else {
    // Para regla_dia vacío o 'dia_habil_anterior' parte del dia_mes configurado
    baseDia = diaMesValido(year, month, rec.dia_mes || 1);
  }

  let fecha = new Date(year, month, baseDia);

  if (regla === 'dia_habil_anterior' || regla === 'nomina_q2_habil') {
    fecha = findPrevDiaHabil(fecha);
  }

  return fecha;
}

// ----------------------------------------------------------------------------
// Buffer presupuestal: para cada mes calcula cuánto NO se ha gastado del
// presupuesto y NO está cubierto por recurrentes. Ese restante se proyecta
// como gasto esperado en el plan (refleja "voy a usar lo que mi presupuesto
// dice").
// ----------------------------------------------------------------------------

function calcularBufferPresupuestal(ymKeyArg, recurrentesEnMes) {
  const presupuestos = (STATE.config && STATE.config.presupuestos) || {};
  // Gasto real de ESE mes (mes ya pasado) o del mes en curso hasta hoy
  const gastosDelMes = STATE.movimientos.filter(m =>
    m.tipo === 'gasto' && ymKey(m.fecha) === ymKeyArg
  );

  let total = 0;
  const desglose = {};
  Object.entries(presupuestos).forEach(([cat, presupuesto]) => {
    const presup = Number(presupuesto) || 0;
    if (presup <= 0) return;
    const gastoReal = gastosDelMes
      .filter(m => m.categoria === cat)
      .reduce((s, m) => s + m.monto, 0);
    const recurrenteEnCat = (recurrentesEnMes || [])
      .filter(r => r.categoria === cat)
      .reduce((s, r) => s + r.monto, 0);
    const restante = Math.max(0, presup - gastoReal - recurrenteEnCat);
    if (restante > 0) {
      total += restante;
      desglose[cat] = restante;
    }
  });
  return { total, desglose };
}

// ----------------------------------------------------------------------------
// Motor: construir calendario de eventos esperados
// ----------------------------------------------------------------------------

// Devuelve true si para una fecha YMD ya existe un movimiento real registrado
// que "matchee" con el recurrente. Sirve para EVITAR doble conteo: si la
// nómina del día 14 ya entró al banco, NO debemos proyectarla otra vez.
//
// Match en 2 niveles (de más específico a más laxo):
//   1. PATRÓN explícito: si el recurrente tiene `patron_match`, basta con
//      que ese substring (case-insensitive) aparezca en merchant, descripcion
//      o notas del movimiento real (más fecha + tipo + cuenta).
//   2. CATEGORÍA: tipo + cuenta + categoría + subcategoría coinciden.
//
// El nivel 1 es el más confiable porque identifica por remitente real (ej.
// "nombre del empleador"), no por monto que puede variar.
//
// `windowDays` (default 0) amplía la búsqueda a un rango [fechaYMD-windowDays,
// fechaYMD+windowDays]. Útil para obligaciones atrasadas: si la fecha proyectada
// era el día 15 pero el pago real cayó el día 17, igual queremos detectarlo
// como aplicado. Solo se usa desde el lookback de obligaciones vencidas.
function recurrenteYaAplicado(rec, fechaYMD, windowDays = 0) {
  const movs = STATE.movimientos || [];
  // Vínculo manual (sesión 2026-05-28 §26 — feature 9): si el user vinculó
  // explícitamente esta ocurrencia con un mov real (ej. nómina anticipada
  // por el banco), la nota `link_recurrente:<rec.id>:<fechaYMD>` aparece en
  // alguno de los movs. Si está, lo respetamos sin importar fecha/tipo/cuenta.
  if (rec.id) {
    const tag = 'link_recurrente:' + String(rec.id) + ':' + String(fechaYMD);
    if (movs.some(m => String(m.notas || '').indexOf(tag) >= 0)) return true;
  }
  const base = ymdToDate(fechaYMD);
  const minYMD = dateToYMD(dateAdd(base, -windowDays));
  const maxYMD = dateToYMD(dateAdd(base, windowDays));
  const candidatos = movs.filter(m => {
    // m.fecha es Date object (parseRow lo convierte). Usamos m.fechaStr o
    // convertimos al vuelo para comparar contra fechaYMD (string YYYY-MM-DD).
    const ymdMov = m.fechaStr || (m.fecha instanceof Date ? dateToYMD(m.fecha) : String(m.fecha || ''));
    if (windowDays === 0) {
      if (ymdMov !== fechaYMD) return false;
    } else {
      if (ymdMov < minYMD || ymdMov > maxYMD) return false;
    }
    if (m.tipo !== rec.tipo) return false;
    const cuentaMov = rec.tipo === 'ingreso' ? m.cuenta_destino : m.cuenta_origen;
    return cuentaMov === rec.cuenta;
  });

  if (candidatos.length === 0) return false;

  // Nivel 1: match por patrón en remitente/descripción/notas
  const patron = (rec.patron_match || '').trim().toLowerCase();
  if (patron) {
    const hit = candidatos.some(m => {
      const haystack = [m.merchant, m.descripcion, m.notas]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return haystack.includes(patron);
    });
    if (hit) return true;
  }

  // Nivel 2: match por categoría + subcategoría (fallback si no hay patrón)
  return candidatos.some(m => {
    if (rec.categoria && m.categoria !== rec.categoria) return false;
    if (rec.subcategoria && m.subcategoria && m.subcategoria !== rec.subcategoria) return false;
    return true;
  });
}

// Ventana hacia atrás para detectar obligaciones vencidas no pagadas.
// Si la fecha proyectada cayó en [hoy - LOOKBACK_DAYS, hoy) y NO hay movimiento
// real que matchee y NO está marcada como pagada manualmente, se emite como
// evento atrasado. La urgencia 'atrasada' (días < 0) se computa después en
// urgenciaObligacion y se pinta rojo en el calendario.
const LOOKBACK_DAYS = 30;

// Helper: ¿la obligación derivada de este evento ya fue totalmente saldada
// manualmente (en `obligaciones_pagos` del Sheet)? Considera saldada si:
//   - estado === 'pagado' o 'cancelado'
//   - O monto_pagado >= monto_total (parcial que cubrió todo)
// Si está 'parcial' con faltante > 0, NO se considera saldada (sigue debiendo).
function obligacionYaSaldada(eventoOrId, montoTotal) {
  const id = typeof eventoOrId === 'string' ? eventoOrId : obligacionIdFor(eventoOrId);
  const mods = STATE.obligacionesModificadas || [];
  const m = mods.find(x => x.id === id);
  if (!m) return false;
  if (m.estado === 'pagado' || m.estado === 'cancelado') return true;
  const total = Number(montoTotal) || 0;
  if (total > 0 && (Number(m.monto_pagado) || 0) >= total) return true;
  return false;
}

// A3 del audit qa-tester #70: si la obligación está marcada como `parcial`
// con `monto_pagado > 0` (pero NO saldada totalmente), retorna ese monto_pagado.
// El evento se sigue emitiendo (porque queda faltante), pero los consumidores
// (simulateBalance, getEstadoQuincena, render) deben restar ese parcial del
// monto bruto. Antes el simulador aplicaba el evento completo aunque ya hubiese
// un mov real parcial — doble descuento del faltante. Helper centralizado para
// que cada call site simplemente set meta.montoPagado = obligacionMontoPagado(ev).
function obligacionMontoPagado(eventoOrId) {
  const id = typeof eventoOrId === 'string' ? eventoOrId : obligacionIdFor(eventoOrId);
  const mods = STATE.obligacionesModificadas || [];
  const m = mods.find(x => x.id === id);
  if (!m) return 0;
  // Solo relevante si NO está totalmente saldada (esos eventos ya fueron filtrados).
  if (m.estado === 'pagado' || m.estado === 'cancelado') return 0;
  return Math.max(0, Number(m.monto_pagado) || 0);
}

// Helper: ¿la fecha del evento cae antes del fecha_corte de la cuenta?
// Si sí, asumimos que `saldo_inicial` de esa cuenta ya refleja el movimiento
// (real o ausente) → no emitir como atrasada. Solo aplica para gastos a
// cuentas activas con fecha_corte configurada.
function fechaAntesDelCorte(cuentaId, fechaYMD) {
  if (!cuentaId) return false;
  const c = CUENTAS_BY_ID[cuentaId];
  if (!c) return false;
  if (!c.fecha_corte) return false;
  // <= fecha_corte: el saldo_inicial cubre hasta esa fecha (inclusive).
  return fechaYMD <= c.fecha_corte;
}

function buildEventCalendar(daysAhead = 60) {
  const eventos = [];
  const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
  const fin = dateAdd(hoy, daysAhead);
  // Inicio del rango incluyendo lookback hacia atrás (para detectar
  // obligaciones vencidas no pagadas que deben aparecer como atrasadas).
  const inicio = dateAdd(hoy, -LOOKBACK_DAYS);

  // 1. Recurrentes activos (gastos + ingresos) — replicados cada mes dentro del horizonte.
  //    Si el recurrente tiene `regla_dia` ('dia_habil_anterior' o 'nomina_q2_habil'),
  //    se aplica esa lógica para calcular la fecha real cada mes (ajuste por
  //    fines de semana y festivos colombianos).
  STATE.recurrentes.filter(r => r.activo).forEach(r => {
    // Iteramos mes a mes calculando la fecha con la regla aplicable. Empezamos
    // un mes antes del cursor (para cubrir el lookback) y avanzamos hasta superar
    // el horizonte. El lookback es 30 días, así que con 1 mes hacia atrás basta.
    let cursorY = inicio.getFullYear();
    let cursorM = inicio.getMonth();
    while (true) {
      let fecha = calcularFechaRecurrente(r, cursorY, cursorM);
      // Fuera del rango ampliado (más allá del lookback) → saltar.
      if (fecha < inicio) {
        cursorM++;
        if (cursorM > 11) { cursorM = 0; cursorY++; }
        continue;
      }
      if (fecha > fin) break;
      const fymd = dateToYMD(fecha);

      // Anti doble-conteo: si para esta fecha ya hay un movimiento real que
      // matchea con el recurrente (mismo tipo, cuenta, categoría), no
      // proyectamos el evento — el saldo del banco ya lo refleja.
      // Ventana de 7 días si la fecha está en el lookback (pagos reales pueden
      // caer en días cercanos pero no exactos).
      const esLookback = fecha < hoy;
      const windowDays = esLookback ? 7 : 0;
      if (recurrenteYaAplicado(r, fymd, windowDays)) {
        cursorM++;
        if (cursorM > 11) { cursorM = 0; cursorY++; }
        continue;
      }

      // Para eventos del lookback (atrasados), filtros adicionales:
      if (esLookback) {
        // Si la obligación fue marcada como pagada manualmente → no emitir.
        const fakeEv = { tipo: r.tipo === 'ingreso' ? 'ingreso_recurrente' : 'gasto_recurrente', source_id: r.id, fecha: fymd, monto: r.monto };
        if (obligacionYaSaldada(fakeEv, r.monto)) {
          cursorM++;
          if (cursorM > 11) { cursorM = 0; cursorY++; }
          continue;
        }
        // Si la fecha cae antes/igual al corte de la cuenta → saldo_inicial ya refleja.
        if (fechaAntesDelCorte(r.cuenta, fymd)) {
          cursorM++;
          if (cursorM > 11) { cursorM = 0; cursorY++; }
          continue;
        }
      }

      // A3 del audit qa-tester #70: si la obligación tiene un parcial previo
      // (estado='parcial' con monto_pagado > 0 pero < total), guardar el
      // monto_pagado en meta para que simulateBalance descuente solo el faltante.
      // Antes el simulador restaba ev.monto completo aunque ya hubiese un mov
      // real parcial aplicado al saldo → doble descuento.
      const _evRec = { tipo: r.tipo === 'ingreso' ? 'ingreso_recurrente' : 'gasto_recurrente', source_id: r.id, fecha: fymd, monto: r.monto };
      const _montoPagadoRec = obligacionMontoPagado(_evRec);
      eventos.push({
        fecha: fymd,
        timestamp: fecha.getTime(),
        tipo: r.tipo === 'ingreso' ? 'ingreso_recurrente' : 'gasto_recurrente',
        monto: r.monto,
        cuenta_origen: r.tipo === 'gasto' ? r.cuenta : null,
        cuenta_destino: r.tipo === 'ingreso' ? r.cuenta : null,
        descripcion: r.descripcion,
        categoria: r.categoria,
        subcategoria: r.subcategoria,
        source: 'recurrente',
        source_id: r.id,
        icono: r.tipo === 'ingreso' ? '💰' : '📌',
        meta: _montoPagadoRec > 0 ? { montoPagado: _montoPagadoRec } : {},
      });
      cursorM++;
      if (cursorM > 11) { cursorM = 0; cursorY++; }
    }
  });

  // 2. Pagos y cortes de TCs (dentro del horizonte + lookback de 30d)
  Object.entries(STATE.cuentasMeta).forEach(([cuentaId, meta]) => {
    const cuenta = CUENTAS_BY_ID[cuentaId];
    if (!cuenta || cuenta.naturaleza !== 'pasivo') return;
    if (!meta.dia_corte || !meta.dia_pago) return;

    // Empezamos a iterar desde el inicio del lookback (no desde hoy) para
    // detectar pagos vencidos no realizados. Tomamos la primera ocurrencia
    // de día_pago >= inicio.
    let pago;
    if (meta.dia_pago > meta.dia_corte) {
      pago = proximaFechaConDia(meta.dia_pago, inicio);
    } else {
      const proxCorte = proximaFechaConDia(meta.dia_corte, inicio);
      const pagoM = proxCorte.getMonth() === 11 ? 0 : proxCorte.getMonth() + 1;
      const pagoY = proxCorte.getMonth() === 11 ? proxCorte.getFullYear() + 1 : proxCorte.getFullYear();
      pago = new Date(pagoY, pagoM, diaMesValido(pagoY, pagoM, meta.dia_pago));
    }
    while (pago <= fin) {
      let corteY, corteM;
      if (meta.dia_pago > meta.dia_corte) {
        corteY = pago.getFullYear(); corteM = pago.getMonth();
      } else {
        corteY = pago.getMonth() === 0 ? pago.getFullYear() - 1 : pago.getFullYear();
        corteM = pago.getMonth() === 0 ? 11 : pago.getMonth() - 1;
      }
      const fechaCorte = new Date(corteY, corteM, diaMesValido(corteY, corteM, meta.dia_corte));
      // Evento de corte solo si futuro y dentro del horizonte (los cortes pasados
      // no son obligaciones — solo metadatos para resolver el monto del pago).
      if (fechaCorte >= hoy && fechaCorte <= fin) {
        eventos.push({
          fecha: dateToYMD(fechaCorte),
          timestamp: fechaCorte.getTime(),
          tipo: 'corte_tc',
          monto: 0,
          cuenta_origen: null,
          cuenta_destino: cuentaId,
          descripcion: `Corte ${cuenta.short}`,
          source: 'tc',
          source_id: cuentaId,
          icono: '✂️',
        });
      }
      // Pago: emite si está en [inicio, fin]. Para pagos en el lookback aplicamos
      // los filtros de "ya pagada": (a) movimiento real tipo pago_tc a esta TC en
      // ventana de 7 días, (b) obligación marcada como saldada, (c) fecha antes
      // del corte de saldo de la propia TC (el saldo_inicial ya refleja la deuda).
      const pagoYMD = dateToYMD(pago);
      const esLookbackPago = pago < hoy;
      let emitirPago = true;
      const fechaCorteYMD = dateToYMD(fechaCorte);
      let abonosReales = 0;
      // Saldo de la TC al cierre del corte (solo se resuelve si el corte ya
      // pasó, en el filtro #72 de abajo). Se usa para fijar el monto de los
      // pagos ATRASADOS aquí mismo (ver el push más abajo).
      let deudaCorteResuelta = null;
      if (esLookbackPago) {
        // A1 del audit qa-tester #70 (sesión 2026-05-24): los filtros (a) ±7d
        // de pago_tc match y (c) fechaAntesDelCorte(pagoYMD) eran REDUNDANTES y
        // peligrosos:
        //   - (a) suprimía el evento si había CUALQUIER pago_tc real en ±7d, sin
        //     verificar si cubría la deuda. Un pago parcial dejaba el residual
        //     invisible (la atrasada desaparecía sin razón visible).
        //   - (c) suprimía si pagoYMD <= fecha_corte_saldo. Siempre dominado por
        //     el filtro #73 (más abajo), que usa fechaCorteYMD (corte < pago).
        //
        // Los filtros que siguen vigentes:
        //   - (b) obligación marcada como saldada manualmente — distinto a abonos
        //     reales, es estado explícito del usuario.
        //   - #72 generalizado: corre para TODOS los pagos (no solo lookback),
        //     suma abonosReales completos en (corte, hoy] y suprime solo si
        //     cubren la deuda. Si parcial, deja meta.abonosReales para que
        //     simulateBalance compute el residual.
        //   - #73 caso A2: suprime si fechaCorte <= snapshot.
        //
        // (b) obligación saldada manualmente
        const fakeEv = { tipo: 'pago_tc', source_id: cuentaId, fecha: pagoYMD };
        if (obligacionYaSaldada(fakeEv, 0)) emitirPago = false;
      }
      // Filtro #73 (A2 del audit): si el corte del ciclo es ANTERIOR (<=) al
      // fecha_corte_saldo del TC, no podemos reconstruir la deuda real al corte.
      // El `saldo_inicial` captura el saldo total de la TC en `fecha_corte_saldo`,
      // que es POSTERIOR al cierre del ciclo, e incluye gastos del ciclo nuevo
      // (sin facturar). Asumimos que el usuario ya pagó ese ciclo antes de
      // capturar el snapshot. Suprimir para evitar mostrar "Pagar $X hoy"
      // inflado por gastos post-corte.
      if (emitirPago && fechaAntesDelCorte(cuentaId, fechaCorteYMD)) {
        // Bug A2 (warning): suprimimos silenciosamente porque la asunción es
        // operacional correcta (snapshot post-corte = ciclo saldado). Pero en
        // modo debug, registrar para que el dev/usuario entienda por qué un
        // pago "esperado" no aparece. Activar con localStorage.finanzasiq_debug='1'.
        dlog(`[buildEventCalendar] #73 suprime pago_tc de ${cuentaId} (corte ${fechaCorteYMD} <= fecha_corte_saldo ${CUENTAS_BY_ID[cuentaId] && CUENTAS_BY_ID[cuentaId].fecha_corte}) — asumiendo ciclo saldado pre-snapshot.`);
        emitirPago = false;
      }
      // Filtro generalizado (#72): si el corte del ciclo ya pasó, calcular la
      // deuda al corte y los abonos reales en (corte, hoy]. Si los abonos cubren
      // la deuda o la deuda al corte es 0 (ciclo cerrado en cero), suprimir.
      // Si parcial, guardar meta.abonosReales para que simulateBalance compute
      // el residual correcto. Cubre TODOS los pagos (lookback, hoy, futuro) —
      // los filtros viejos (a)(c) eran redundantes con éste.
      if (emitirPago && fechaCorteYMD < dateToYMD(hoy)) {
        const deudaCorte = balanceByCuentaAt(fechaCorteYMD)[cuentaId] || 0;
        deudaCorteResuelta = deudaCorte;
        if (deudaCorte <= 0) {
          // Caso esquina: ciclo cerrado con saldo $0. No hay nada que pagar.
          // Antes esto producía un evento "Pagar $0" en el calendario (ruido).
          emitirPago = false;
        } else {
          const hoyYMDLocal = dateToYMD(hoy);
          abonosReales = (STATE.movimientos || []).reduce((s, m) => {
            const mYMD = m.fechaStr || (m.fecha instanceof Date ? dateToYMD(m.fecha) : String(m.fecha || ''));
            if (mYMD <= fechaCorteYMD || mYMD > hoyYMDLocal) return s;
            const esPagoTC = m.tipo === 'pago_tc' && m.cuenta_destino === cuentaId;
            const esTransferEntrante = m.tipo === 'transferencia' && m.cuenta_destino === cuentaId;
            if (!esPagoTC && !esTransferEntrante) return s;
            return s + (Number(m.monto) || 0);
          }, 0);
          if (abonosReales >= deudaCorte) emitirPago = false;
        }
      }
      if (emitirPago) {
        // Resolver el monto AQUÍ para los pagos ATRASADOS (pago < hoy).
        // simulateBalance solo proyecta hacia adelante y SE SALTA los eventos del
        // lookback (línea ~2473), así que para una atrasada nunca resolvería su
        // monto: quedaría en null → se mostraría como $0 ("sin pago requerido")
        // en la lista de atrasadas, en la sugerencia del Plan y en el modal
        // "Ejecutar pago TC" (que bloquea con "Monto debe ser > 0"), y la deuda
        // parecería "trasladarse" sola al próximo ciclo sin alertar. El monto del
        // atrasado = deuda al corte − abonos reales, idéntico a como
        // simulateBalance resuelve los cortes ya cerrados de los pagos FUTUROS
        // (ver branch `fechaCorte < hoyYMD` en simulateBalance). Los pagos
        // FUTUROS siguen con monto:null — los sigue resolviendo simulateBalance.
        const montoAtrasada = (esLookbackPago && deudaCorteResuelta != null)
          ? Math.max(0, deudaCorteResuelta - abonosReales)
          : null;
        eventos.push({
          fecha: pagoYMD,
          timestamp: pago.getTime(),
          tipo: 'pago_tc',
          monto: montoAtrasada,
          cuenta_origen: null,
          cuenta_destino: cuentaId,
          descripcion: `Pago ${cuenta.short}`,
          source: 'tc',
          source_id: cuentaId,
          icono: '💳',
          meta: { fechaCorte: fechaCorteYMD, abonosReales },
        });
      }
      // Siguiente pago: un mes después.
      const ny = pago.getMonth() === 11 ? pago.getFullYear() + 1 : pago.getFullYear();
      const nm = pago.getMonth() === 11 ? 0 : pago.getMonth() + 1;
      pago = new Date(ny, nm, diaMesValido(ny, nm, meta.dia_pago));
    }
  });

  // 2.5 Aportes mensuales a fondos activos: cada uno suma a la cajita del fondo
  //     y baja la cuenta origen. Como las cajitas de fondos NO están en
  //     CUENTAS_LIQUIDAS, el aporte reduce la liquidez visible (refleja que
  //     el dinero está comprometido para el gasto futuro).
  //     Cubre lookback (30d hacia atrás) para detectar aportes vencidos no realizados.
  (STATE.fondos || []).filter(f => f.estado === 'activo' && f.aporte_mensual > 0).forEach(f => {
    let fecha = proximaFechaConDia(f.dia_aporte || 1, inicio);
    while (fecha <= fin) {
      const fymd = dateToYMD(fecha);
      const esLookback = fecha < hoy;
      let emitir = true;
      if (esLookback) {
        // (a) ¿Hay transferencia real desde cuenta_origen a cuenta_fondo en ventana cercana?
        const movs = STATE.movimientos || [];
        const base = ymdToDate(fymd);
        const minYMD = dateToYMD(dateAdd(base, -7));
        const maxYMD = dateToYMD(dateAdd(base, 7));
        const cuentaOrigen = f.cuenta_origen_aporte || 'banco_a_ahorros';
        const cuentaFondo = f.cuenta_fondo || cuentaOrigen;
        const hayMov = movs.some(m => {
          const ymdMov = m.fechaStr || (m.fecha instanceof Date ? dateToYMD(m.fecha) : String(m.fecha || ''));
          if (ymdMov < minYMD || ymdMov > maxYMD) return false;
          if (m.tipo !== 'transferencia') return false;
          return m.cuenta_origen === cuentaOrigen && m.cuenta_destino === cuentaFondo;
        });
        if (hayMov) emitir = false;
        if (emitir) {
          const fakeEv = { tipo: 'aporte_fondo', source_id: f.id, fecha: fymd, monto: f.aporte_mensual };
          if (obligacionYaSaldada(fakeEv, f.aporte_mensual)) emitir = false;
        }
        if (emitir && fechaAntesDelCorte(cuentaOrigen, fymd)) emitir = false;
      }
      if (emitir) {
        // A3: incluir montoPagado si la obligación tiene un parcial previo.
        const _evAp = { tipo: 'aporte_fondo', source_id: f.id, fecha: fymd };
        const _mpAp = obligacionMontoPagado(_evAp);
        eventos.push({
          fecha: fymd,
          timestamp: fecha.getTime(),
          tipo: 'aporte_fondo',
          monto: f.aporte_mensual,
          cuenta_origen: f.cuenta_origen_aporte || 'banco_a_ahorros',
          cuenta_destino: f.cuenta_fondo || f.cuenta_origen_aporte,
          descripcion: `Aporte fondo: ${f.nombre}`,
          source: 'fondo',
          source_id: f.id,
          icono: '\u{1F4B0}',
          meta: _mpAp > 0
            ? { fondo_id: f.id, fondo_nombre: f.nombre, montoPagado: _mpAp }
            : { fondo_id: f.id, fondo_nombre: f.nombre },
        });
      }
      const ny = fecha.getMonth() === 11 ? fecha.getFullYear() + 1 : fecha.getFullYear();
      const nm = fecha.getMonth() === 11 ? 0 : fecha.getMonth() + 1;
      fecha = new Date(ny, nm, diaMesValido(ny, nm, f.dia_aporte || 1));
    }
  });

  // 2.6 Ejecución de fondos: si fecha_uso_prevista cae en horizonte (o lookback)
  //     y el fondo está activo o completado, generar el gasto desde la cajita del fondo.
  //     Para ejecuciones en el lookback: si no hay gasto real desde la cajita y no
  //     fue marcada como saldada manualmente, emitir como atrasada.
  (STATE.fondos || []).filter(f =>
    (f.estado === 'activo' || f.estado === 'completado') &&
    f.fecha_uso_prevista
  ).forEach(f => {
    const fecha = ymdToDate(f.fecha_uso_prevista);
    if (fecha < inicio || fecha > fin) return;
    const fymd = f.fecha_uso_prevista;
    const esLookback = fecha < hoy;
    if (esLookback) {
      const cuentaCajita = f.cuenta_fondo || f.cuenta_origen_aporte;
      const movs = STATE.movimientos || [];
      const base = ymdToDate(fymd);
      const minYMD = dateToYMD(dateAdd(base, -7));
      const maxYMD = dateToYMD(dateAdd(base, 7));
      const hayMov = movs.some(m => {
        const ymdMov = m.fechaStr || (m.fecha instanceof Date ? dateToYMD(m.fecha) : String(m.fecha || ''));
        if (ymdMov < minYMD || ymdMov > maxYMD) return false;
        if (m.tipo !== 'gasto') return false;
        return m.cuenta_origen === cuentaCajita;
      });
      if (hayMov) return;
      const fakeEv = { tipo: 'ejecucion_fondo', source_id: f.id, fecha: fymd, monto: f.monto_objetivo };
      if (obligacionYaSaldada(fakeEv, f.monto_objetivo)) return;
      if (fechaAntesDelCorte(cuentaCajita, fymd)) return;
    }
    // A3: parcial previo en la ejecución (el usuario puede haber ejecutado parte
    // del fondo antes de la fecha planificada).
    const _evEj = { tipo: 'ejecucion_fondo', source_id: f.id, fecha: f.fecha_uso_prevista };
    const _mpEj = obligacionMontoPagado(_evEj);
    eventos.push({
      fecha: f.fecha_uso_prevista,
      timestamp: fecha.getTime(),
      tipo: 'ejecucion_fondo',
      monto: f.monto_objetivo,
      cuenta_origen: f.cuenta_fondo || f.cuenta_origen_aporte,
      cuenta_destino: null,
      descripcion: `Ejecución: ${f.nombre}`,
      categoria: f.categoria_gasto,
      subcategoria: f.subcategoria_gasto,
      source: 'fondo',
      source_id: f.id,
      icono: '\u{1F6D2}',
      meta: _mpEj > 0 ? { montoPagado: _mpEj } : {},
    });
  });

  // 3. Buffer presupuestal por mes: presupuesto restante − gasto real − recurrentes
  //    Genera 1 evento por mes que cae al día 25 (o último día disponible si hoy ya pasó el 25).
  //    El motor lo consume de las cuentas líquidas en orden de preferencia.
  const mesesEnHorizonte = new Set();
  let cursor = new Date(hoy);
  while (cursor <= fin) {
    mesesEnHorizonte.add(cursor.getFullYear() + '-' + String(cursor.getMonth() + 1).padStart(2, '0'));
    cursor = dateAdd(cursor, 1);
  }

  const recurrentesActivosGasto = STATE.recurrentes.filter(r => r.activo && r.tipo === 'gasto');

  mesesEnHorizonte.forEach(ym => {
    const buffer = calcularBufferPresupuestal(ym, recurrentesActivosGasto);
    if (buffer.total <= 0) return;
    const [y, m] = ym.split('-').map(Number);
    const ultimoDia = new Date(y, m, 0).getDate();
    // Distribuir el buffer del mes en 4 hitos semanales (días 7, 14, 21, 28
    // del mes, o el último día disponible si es menor). El monto del buffer
    // se reparte entre TODOS los hitos futuros del mes (no solo los del
    // horizonte) para que la cifra por hito sea consistente independiente
    // del horizonte de visualización. Para el mes corriente, las semanas
    // pasadas se omiten porque su gasto ya está en `gasto_real`.
    const diasSemanas = [7, 14, 21, 28].map(d => Math.min(d, ultimoDia));
    const fechasMesFuturas = diasSemanas
      .map(d => new Date(y, m - 1, d))
      .filter(f => f >= hoy);
    if (fechasMesFuturas.length === 0) return;
    const montoPorSemana = buffer.total / fechasMesFuturas.length;
    // Solo generamos eventos para los hitos que están dentro del horizonte
    const fechasEnHorizonte = fechasMesFuturas.filter(f => f <= fin);
    if (fechasEnHorizonte.length === 0) return;
    const cats = Object.keys(buffer.desglose);
    fechasEnHorizonte.forEach((fechaEvento, idx) => {
      const desc = `Presupuesto ${ym} sem ${idx + 1}/${fechasMesFuturas.length} (${cats.slice(0, 4).join(', ')}${cats.length > 4 ? '…' : ''})`;
      eventos.push({
        fecha: dateToYMD(fechaEvento),
        timestamp: fechaEvento.getTime(),
        tipo: 'buffer_presupuesto',
        monto: montoPorSemana,
        cuenta_origen: null,         // resuelto en simulación (cuentas líquidas)
        cuenta_destino: null,
        descripcion: desc,
        source: 'presupuesto',
        source_id: ym + '_w' + (idx + 1),
        icono: '\u{1F4CA}',
        meta: {
          desglose: buffer.desglose, mes: ym,
          semana: idx + 1, total_semanas: fechasMesFuturas.length,
          monto_total_mes: buffer.total,
        },
      });
    });
  });

  // 4. Compras planeadas (wishlist_pre) con fecha objetivo en estado activo.
  //    Cubre lookback (30d) para mostrar compras vencidas no ejecutadas como atrasadas.
  //    Sesión 2026-05-26 §23:
  //      - Filtro positivo via ESTADOS_ACTIVOS_WISHLIST (robusto a estados nuevos).
  //      - `modo='amortizacion_tc'` NUNCA emite evento fantasma — el ahorrado
  //        se consume durante el `pago_tc` proyectado (ver simulateBalance §3.3
  //        del plan; nada que hacer aquí salvo excluir).
  //      - `modo='wishlist_externa'` queda fuera porque su estado terminal es
  //        `ejecutada_externa`, no presente en ESTADOS_ACTIVOS_WISHLIST.
  //      - Heurística defense-in-depth: si CUALQUIER mov del horizonte tiene
  //        `notas LIKE 'link_compra:cpId'`, suprime aunque el filtro de estado
  //        falle (cubre race conditions o filas tocadas a mano en el Sheet).
  (STATE.compras || []).filter(c =>
    ESTADOS_ACTIVOS_WISHLIST.has(String(c.estado)) &&
    String(c.modo || 'wishlist_pre') !== 'amortizacion_tc' &&
    c.fecha_objetivo
  ).forEach(c => {
    const fecha = ymdToDate(c.fecha_objetivo);
    if (fecha < inicio || fecha > fin) return;
    const fymd = c.fecha_objetivo;
    const esLookback = fecha < hoy;
    // §23 defense-in-depth: si CUALQUIER mov en el horizonte tiene
    // 'link_compra:cpId' en notas, suprime el evento independiente de
    // estado/fecha. Cubre el caso degenerado en que linkCompraToMovement
    // falle en actualizar el estado de la compra pero sí toque mov.notas
    // (race condition / rollback parcial / edición manual del Sheet).
    const todosLosMovs = STATE.movimientos || [];
    const hayLink = todosLosMovs.some(m => {
      const notas = String(m.notas || '');
      return notas.indexOf('link_compra:' + c.id) >= 0;
    });
    if (hayLink) return;
    if (esLookback) {
      // Verificación tradicional ±7d alrededor de fecha_objetivo para movs
      // creados por execute_compra (dedup_key 'compra:cp_xxx:...').
      const base = ymdToDate(fymd);
      const minYMD = dateToYMD(dateAdd(base, -7));
      const maxYMD = dateToYMD(dateAdd(base, 7));
      const hayMov = todosLosMovs.some(m => {
        const ymdMov = m.fechaStr || (m.fecha instanceof Date ? dateToYMD(m.fecha) : String(m.fecha || ''));
        if (ymdMov < minYMD || ymdMov > maxYMD) return false;
        const dk = String(m.dedup_key || '');
        return dk.startsWith(`compra:${c.id}:`);
      });
      if (hayMov) return;
      const fakeEv = { tipo: 'compra_planeada', source_id: c.id, fecha: fymd, monto: c.monto_estimado };
      if (obligacionYaSaldada(fakeEv, c.monto_estimado)) return;
    }
    // A3: parcial previo en la compra planeada.
    const _evCp = { tipo: 'compra_planeada', source_id: c.id, fecha: c.fecha_objetivo };
    const _mpCp = obligacionMontoPagado(_evCp);
    eventos.push({
      fecha: c.fecha_objetivo,
      timestamp: fecha.getTime(),
      tipo: 'compra_planeada',
      monto: c.monto_estimado,
      cuenta_origen: 'compras_proyectadas',
      cuenta_destino: null,
      descripcion: c.nombre,
      categoria: c.categoria_sugerida,
      subcategoria: c.subcategoria_sugerida,
      source: 'compra',
      source_id: c.id,
      icono: '🛒',
      meta: _mpCp > 0 ? { montoPagado: _mpCp } : {},
    });
  });

  // Orden cronológico y secundario por tipo (pagos al final del día tras ingresos)
  eventos.sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    const orden = {
      ingreso_recurrente: 0, corte_tc: 1, gasto_recurrente: 2,
      aporte_fondo: 3, buffer_presupuesto: 4,
      compra_planeada: 5, ejecucion_fondo: 6, pago_tc: 7,
    };
    return (orden[a.tipo] ?? 9) - (orden[b.tipo] ?? 9);
  });

  return eventos;
}

// ----------------------------------------------------------------------------
// Simulación: itera día a día y proyecta saldos
// ----------------------------------------------------------------------------

function simulateBalance(eventos, daysAhead = 60) {
  const saldosIniciales = balanceByCuenta();
  const saldos = { ...saldosIniciales };
  const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
  const fin = dateAdd(hoy, daysAhead);

  // snapshots[fechaYMD] = { ...saldos al final de ese día }
  const snapshots = [];
  let evIdx = 0;

  // Resolver pagos de TC: para cada pago_tc, monto = saldo de la TC al día del corte (simulado).
  // Necesitamos pre-computar los cortes (qué saldo tiene la TC justo en el día de corte).
  // Como el corte es ANTES del pago, podemos hacer una pasada única en orden cronológico:
  //  - para cada corte_tc, snapshotear el saldo de esa TC en ese momento
  //  - para cada pago_tc, usar el snapshot del corte anterior como monto a pagar

  const saldoEnCorte = {};  // cuenta_id -> { fechaCorteYMD: saldo_al_corte }

  // Precomputar cuentas con tasa para capitalización diaria
  const cuentasConTasa = CUENTAS.filter(c => c.tasa_anual && c.tasa_anual > 0).map(c => ({
    id: c.id,
    tasaDiaria: Math.pow(1 + c.tasa_anual, 1 / 365) - 1,
  }));

  // Acumulador de intereses generados durante el horizonte (para KPI)
  let interesesAcumulados = 0;
  const interesesPorCuenta = {};

  // Skip eventos del LOOKBACK (atrasadas con fecha < hoy). simulateBalance solo
  // proyecta saldos HACIA ADELANTE; las atrasadas son informativas y se renderizan
  // aparte (calendario mensual, banner rojo, badges en Plan). Sin este skip,
  // evIdx queda atascado en eventos[0] (el primero del lookback) y la condición
  // `eventos[evIdx].fecha === ymd` nunca matchea ningún día desde hoy → ningún
  // pago_tc/corte_tc futuro se procesa → KPIs en $0. Bug pre-existente desde la
  // introducción del lookback en entrada #67, encontrado al revisar el dashboard
  // tras el fix #70 (sesión 2026-05-18).
  const hoyYMDForSkip = dateToYMD(hoy);
  while (evIdx < eventos.length && eventos[evIdx].fecha < hoyYMDForSkip) {
    evIdx++;
  }

  for (let dia = new Date(hoy); dia <= fin; dia = dateAdd(dia, 1)) {
    const ymd = dateToYMD(dia);

    // Capitalización diaria ANTES de procesar eventos del día.
    // Esto suma saldo × tasa_diaria a cada cuenta con tasa configurada.
    // Nota: NO aplicamos al día 0 (hoy) porque balanceByCuenta ya capitalizó hasta hoy.
    if (dia > hoy) {
      cuentasConTasa.forEach(({ id, tasaDiaria }) => {
        const saldoActual = saldos[id] || 0;
        if (saldoActual > 0) {
          const intereses = saldoActual * tasaDiaria;
          saldos[id] = saldoActual + intereses;
          interesesAcumulados += intereses;
          interesesPorCuenta[id] = (interesesPorCuenta[id] || 0) + intereses;
        }
      });
    }

    while (evIdx < eventos.length && eventos[evIdx].fecha === ymd) {
      const ev = eventos[evIdx];
      if (ev.tipo === 'corte_tc') {
        // Snapshot del saldo de la TC en este día (antes de cualquier pago futuro)
        saldoEnCorte[ev.cuenta_destino] = saldoEnCorte[ev.cuenta_destino] || {};
        saldoEnCorte[ev.cuenta_destino][ymd] = saldos[ev.cuenta_destino] || 0;
      } else if (ev.tipo === 'ingreso_recurrente') {
        if (ev.cuenta_destino) saldos[ev.cuenta_destino] = (saldos[ev.cuenta_destino] || 0) + ev.monto;
      } else if (ev.tipo === 'gasto_recurrente') {
        const cuenta = ev.cuenta_origen;
        const meta = CUENTAS_BY_ID[cuenta];
        // A3: si la obligación tiene parcial previo (mov real ya aplicado), el
        // saldo pre-evento ya descuenta ese monto. Restamos solo el faltante.
        const _mp = (ev.meta && ev.meta.montoPagado) || 0;
        const _faltante = Math.max(0, ev.monto - _mp);
        if (meta && meta.naturaleza === 'pasivo') {
          // Gasto a TC → aumenta deuda (no hay cap, las TCs sí pueden subir
          // sin límite excepto por el cupo, que se maneja en alertas aparte)
          saldos[cuenta] = (saldos[cuenta] || 0) + _faltante;
        } else if (cuenta) {
          // Cap a $0: si la cuenta no tiene saldo suficiente, registra faltante
          const disp = Math.max(0, saldos[cuenta] || 0);
          const tomar = Math.min(disp, _faltante);
          saldos[cuenta] = disp - tomar;
          ev.meta = ev.meta || {};
          ev.meta.consumido = tomar;
          ev.meta.faltante = _faltante - tomar;
        }
      } else if (ev.tipo === 'pago_tc') {
        // Resolver monto del pago: el banco factura el saldo de la TC AL DÍA DEL CORTE.
        //   1. Si el corte cae dentro del horizonte simulado, ya se snapshoteó en
        //      saldoEnCorte vía el evento corte_tc (ver branch arriba).
        //   2. Si el corte ya ocurrió ANTES de hoy (ciclo cerrado por el banco antes
        //      de que arranque la simulación), buildEventCalendar NO empuja el corte
        //      como evento (filtro `fechaCorte >= hoy` en línea ~1151) — usamos
        //      balanceByCuentaAt(fechaCorte) para reconstruir el saldo histórico real
        //      de la TC ese día. Esto impide que compras hechas DESPUÉS del corte
        //      pero ANTES de hoy se cuenten erradamente en este pago (deben ir al
        //      ciclo siguiente). Bug detectado 2026-05-18 con banco_c_tc: compra del
        //      18-may inflaba el pago del 21-may aunque el corte fue el 11-may.
        //   3. Fallback final: saldo actual de la TC en la simulación (defensivo —
        //      cubre TCs sin meta.fechaCorte por configuración incompleta).
        const cuentaTC = ev.cuenta_destino;
        const fechaCorte = ev.meta && ev.meta.fechaCorte;
        const abonosReales = (ev.meta && ev.meta.abonosReales) || 0;
        const hoyYMD = dateToYMD(hoy);
        let monto;
        if (fechaCorte && saldoEnCorte[cuentaTC] && saldoEnCorte[cuentaTC][fechaCorte] != null) {
          // Snapshot in-simulation: corte cae dentro del horizonte simulado.
          // En este caso no hay abonosReales porque el corte aún no ocurrió.
          monto = saldoEnCorte[cuentaTC][fechaCorte];
        } else if (fechaCorte && fechaCorte < hoyYMD) {
          // Corte ya cerrado por el banco antes de empezar la simulación.
          // Reconstruir saldo histórico y restar los abonos reales hechos desde
          // el corte hasta hoy (calculados en buildEventCalendar y guardados en
          // meta.abonosReales). Si abonos >= deuda el evento ya fue suprimido
          // arriba (filtro #72), así que aquí siempre llegamos con residual > 0.
          const balCorte = balanceByCuentaAt(fechaCorte);
          monto = Math.max(0, (balCorte[cuentaTC] || 0) - abonosReales);
        } else {
          monto = saldos[cuentaTC] || 0;
        }
        ev.monto = monto;
        if (monto > 0) {
          // Resolver de qué cuenta(s) se paga: usar preferencia por TC.
          // Consumimos en orden cada cuenta hasta su saldo disponible (cap a $0).
          // Si ninguna alcanza, el restante queda como FALTANTE registrado en
          // ev.meta.faltante. NO bajamos cuentas por debajo de $0 — eso permite
          // visualizar el problema de liquidez sin distorsionar saldos.
          // Para banco_c: agotar primero cajita_salidas. Para banco_b_tc: banco_b_ahorros primero.
          const pref = TC_PAGO_PREFERENCIA[cuentaTC] || TC_PAGO_PREFERENCIA_DEFAULT;
          // Sesión 2026-05-26 §23 — Step B.1: amortizaciones activas para esta
          // TC consumen `compras_proyectadas` PRIMERO (antes de preferencia
          // normal). Invariante: compras_proyectadas NO está en CUENTAS_LIQUIDAS,
          // así que consumirla aquí NO infla liquidez — el ahorrado SALIÓ de
          // liquidez cuando se transfirió a CP. Esto evita doble conteo.
          const amortizaciones = (STATE.compras || []).filter(c =>
            c.modo === 'amortizacion_tc' &&
            c.estado === 'amortizando' &&
            c.cuenta_tc_destino === cuentaTC
          );
          const ahorradoEarmarked = amortizaciones.reduce(function (s, c) {
            return s + (Number(c.ahorrado) || 0);
          }, 0);
          const dispCp = Math.max(0, saldos['compras_proyectadas'] || 0);
          const earmarkedReal = Math.min(ahorradoEarmarked, dispCp);
          let restante = monto;
          const repartido = [];
          if (earmarkedReal > 0) {
            const tomar = Math.min(earmarkedReal, restante);
            saldos['compras_proyectadas'] = dispCp - tomar;
            restante -= tomar;
            repartido.push({
              cuenta: 'compras_proyectadas',
              monto: tomar,
              saldoCuentaAlDia: dispCp,
              fuente: 'amortizacion_earmarked',
              compra_ids: amortizaciones.map(function (c) { return c.id; }),
            });
          }
          for (const c of pref) {
            if (restante <= 0) break;
            const disp = Math.max(0, saldos[c] || 0);
            if (disp <= 0) continue;
            const tomar = Math.min(disp, restante);
            saldos[c] -= tomar;
            restante -= tomar;
            // Guardamos el saldo de la cuenta JUSTO ANTES del pago (saldoCuentaAlDia)
            // para que el render pueda mostrar "consume todo" o "queda $X".
            repartido.push({ cuenta: c, monto: tomar, saldoCuentaAlDia: disp });
          }
          ev.cuenta_origen = repartido.length ? repartido[0].cuenta : pref[0];
          ev.meta.repartido = repartido.length > 1;
          ev.meta.repartoDetalle = repartido;
          ev.meta.consumioAmortizacion = earmarkedReal > 0;
          ev.meta.amortizacionIds = amortizaciones.map(function (c) { return c.id; });
          ev.meta.faltante = restante > 0 ? restante : 0;
          ev.meta.consumido = monto - ev.meta.faltante;
          // La deuda de la TC baja SOLO por lo realmente pagado, no por el monto
          // total. Si quedó faltante, la TC mantiene la deuda residual.
          const realmentePagado = monto - restante;
          saldos[cuentaTC] = (saldos[cuentaTC] || 0) - realmentePagado;
        }
      } else if (ev.tipo === 'compra_planeada') {
        // A3: descontar solo el faltante si hubo parcial previo.
        const _mpCp = (ev.meta && ev.meta.montoPagado) || 0;
        const _faltanteCp = Math.max(0, ev.monto - _mpCp);
        // Cap a $0: si la cuenta no alcanza, registra faltante.
        if (ev.cuenta_origen) {
          const disp = Math.max(0, saldos[ev.cuenta_origen] || 0);
          const tomar = Math.min(disp, _faltanteCp);
          saldos[ev.cuenta_origen] = disp - tomar;
          ev.meta = ev.meta || {};
          ev.meta.consumido = tomar;
          ev.meta.faltante = _faltanteCp - tomar;
        }
      } else if (ev.tipo === 'aporte_fondo') {
        // A3: descontar solo el faltante si hubo parcial previo.
        const _mpAp = (ev.meta && ev.meta.montoPagado) || 0;
        const _faltanteAp = Math.max(0, ev.monto - _mpAp);
        // Transferencia interna: saca de cuenta_origen, mete en cuenta_destino (cajita del fondo).
        // Si origen no alcanza, transfiere SOLO lo disponible y registra faltante.
        // La cajita destino sube por el monto realmente transferido (no por el deseado).
        if (ev.cuenta_origen) {
          const disp = Math.max(0, saldos[ev.cuenta_origen] || 0);
          const tomar = Math.min(disp, _faltanteAp);
          saldos[ev.cuenta_origen] = disp - tomar;
          if (ev.cuenta_destino && ev.cuenta_destino !== ev.cuenta_origen) {
            saldos[ev.cuenta_destino] = (saldos[ev.cuenta_destino] || 0) + tomar;
          }
          ev.meta = ev.meta || {};
          ev.meta.consumido = tomar;
          ev.meta.faltante = _faltanteAp - tomar;
        }
      } else if (ev.tipo === 'ejecucion_fondo') {
        // A3: descontar solo el faltante si hubo parcial previo.
        const _mpEj = (ev.meta && ev.meta.montoPagado) || 0;
        const _faltanteEj = Math.max(0, ev.monto - _mpEj);
        // Gasto desde la cajita del fondo: cap a $0 también.
        if (ev.cuenta_origen) {
          const disp = Math.max(0, saldos[ev.cuenta_origen] || 0);
          const tomar = Math.min(disp, _faltanteEj);
          saldos[ev.cuenta_origen] = disp - tomar;
          ev.meta = ev.meta || {};
          ev.meta.consumido = tomar;
          ev.meta.faltante = _faltanteEj - tomar;
        }
      } else if (ev.tipo === 'buffer_presupuesto') {
        // Consume el buffer de las cuentas líquidas en orden de preferencia.
        // Excluye cajita_salidas (esa es para pagar TCs específicamente).
        // Si las cuentas no alcanzan, cap a $0 cada una y registra el faltante
        // en ev.meta.faltante. NO bajamos saldos por debajo de $0.
        const prefBuffer = ['efectivo', 'banco_a_ahorros', 'banco_b_ahorros'];
        let restante = ev.monto;
        const repartido = [];
        for (const c of prefBuffer) {
          if (restante <= 0) break;
          const disp = Math.max(0, saldos[c] || 0);
          if (disp <= 0) continue;
          const tomar = Math.min(disp, restante);
          saldos[c] -= tomar;
          restante -= tomar;
          repartido.push({ cuenta: c, monto: tomar, saldoCuentaAlDia: disp });
        }
        ev.cuenta_origen = repartido.length ? repartido[0].cuenta : prefBuffer[0];
        ev.meta = ev.meta || {};
        ev.meta.repartoDetalle = repartido;
        ev.meta.faltante = restante > 0 ? restante : 0;
        ev.meta.consumido = ev.monto - ev.meta.faltante;
        // FIX (sesión 2026-05-13b): si las líquidas no alcanzan, NO dejamos
        // saldo negativo en la última cuenta — eso confunde visualmente.
        // El faltante queda registrado en ev.meta.faltante para que la UI lo
        // muestre como alerta ("⚠ Falta cubrir $X — usa cajita ahorro").
      }
      evIdx++;
    }
    snapshots.push({ fecha: ymd, saldos: { ...saldos } });
  }

  return {
    snapshots,
    saldoEnCorte,
    saldoFinal: { ...saldos },
    interesesAcumulados,
    interesesPorCuenta,
  };
}

// ----------------------------------------------------------------------------
// Obligaciones de pago: cargar estados modificados + derivar lista virtual
// ----------------------------------------------------------------------------

async function loadObligaciones() {
  try {
    const res = await apiGet('list_obligaciones');
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Error desconocido');
    STATE.obligacionesModificadas = (json.data || []).map(o => ({
      ...o,
      monto_total: Number(o.monto_total) || 0,
      monto_pagado: Number(o.monto_pagado) || 0,
    }));
    dlog(`✅ ${STATE.obligacionesModificadas.length} obligaciones modificadas cargadas`);
  } catch (err) {
    console.warn('No se pudieron cargar obligaciones:', err);
    STATE.obligacionesModificadas = [];
  }
}

// ID determinístico para correlacionar evento del calendario ↔ obligación en Sheet
function obligacionIdFor(evento) {
  const sourceId = evento.source_id || '';
  const ymd = evento.fecha.replace(/-/g, '');
  let tipoCorto = evento.tipo;
  if (tipoCorto === 'pago_tc') tipoCorto = 'tc';
  else if (tipoCorto === 'ejecucion_fondo') tipoCorto = 'fnd';
  else if (tipoCorto === 'compra_planeada') tipoCorto = 'cmp';
  else if (tipoCorto === 'gasto_recurrente') tipoCorto = 'rec';
  else if (tipoCorto === 'aporte_fondo') tipoCorto = 'apo';
  return `obl_${tipoCorto}_${sourceId}_${ymd}`;
}

// Tipos de evento que se materializan como obligaciones en la UI
const TIPOS_OBLIGACION = new Set([
  'pago_tc', 'ejecucion_fondo', 'compra_planeada', 'gasto_recurrente', 'aporte_fondo',
]);

// Construye lista de obligaciones combinando eventos del calendario + estados modificados
function buildObligaciones(eventos, sim) {
  const obligaciones = [];
  const modPorId = {};
  (STATE.obligacionesModificadas || []).forEach(o => { modPorId[o.id] = o; });

  eventos.forEach(ev => {
    if (!TIPOS_OBLIGACION.has(ev.tipo)) return;
    // Filtro mínimo: solo descartar montos no-positivos (0/null/NaN). El
    // calendario tiene espacio por día y "+N más" para días saturados, así
    // que vale la pena mostrar todos los eventos (Spotify $18.5k, gasolina
    // $35k, iCloud $3k, etc.). El umbral viejo de $50k ocultaba splits
    // quincenales legítimos.
    if (ev.tipo === 'gasto_recurrente' && (!ev.monto || ev.monto <= 0)) return;
    if (ev.tipo === 'aporte_fondo' && (!ev.monto || ev.monto <= 0)) return;

    const id = obligacionIdFor(ev);
    const modificado = modPorId[id];

    const obl = {
      id,
      tipo: ev.tipo,
      descripcion: ev.descripcion,
      monto_total: ev.monto || 0,
      monto_pagado: modificado ? modificado.monto_pagado : 0,
      fecha_limite: ev.fecha,
      cuenta_destino: ev.cuenta_destino || '',
      cuenta_origen: ev.cuenta_origen || '',
      estado: modificado ? modificado.estado : 'pendiente',
      source_id: ev.source_id || '',
      notas: modificado ? modificado.notas : '',
      icono: ev.icono || '📌',
      ts: ev.timestamp,
      meta: ev.meta || {},
      categoria: ev.categoria || '',
      subcategoria: ev.subcategoria || '',
    };

    // Calcular faltante por pagar
    obl.faltante = Math.max(0, obl.monto_total - obl.monto_pagado);

    obligaciones.push(obl);
  });

  return obligaciones.sort((a, b) => a.ts - b.ts);
}

// Determina urgencia según fecha
function urgenciaObligacion(obl) {
  const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
  const fecha = ymdToDate(obl.fecha_limite);
  const dias = Math.ceil((fecha - hoy) / (1000 * 60 * 60 * 24));
  if (dias < 0) return 'atrasada';
  if (dias <= 14) return 'urgente';
  if (dias <= 60) return 'proxima';
  return 'lejana';
}

// ----------------------------------------------------------------------------
// Vista por quincena: ingresos esperados, obligaciones, gastos variables, saldo libre
// ----------------------------------------------------------------------------

function getQuincenasEnHorizonte(daysAhead) {
  const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
  const fin = dateAdd(hoy, daysAhead);
  const quincenas = [];

  // Las "quincenas" se definen por la fecha de cada ingreso de nómina:
  // 15 y 30 (o último día) de cada mes. Cada quincena cubre los días desde
  // un ingreso hasta el día ANTERIOR al siguiente ingreso.
  // Buscamos los hitos 15 y 30 de cada mes en el horizonte.
  let cursorY = hoy.getFullYear();
  let cursorM = hoy.getMonth(); // 0-11
  const hitos = [];
  for (let i = 0; i < 6; i++) {  // mira hasta 6 meses adelante
    const ultDia = new Date(cursorY, cursorM + 1, 0).getDate();
    hitos.push(new Date(cursorY, cursorM, Math.min(15, ultDia)));
    hitos.push(new Date(cursorY, cursorM, ultDia)); // último día (típicamente 30/31)
    cursorM++;
    if (cursorM > 11) { cursorM = 0; cursorY++; }
  }
  hitos.sort((a, b) => a - b);

  // Encontrar el hito más cercano a HOY pero no en el pasado
  for (let i = 0; i < hitos.length - 1; i++) {
    const inicio = hitos[i];
    const fin_q = dateAdd(hitos[i + 1], -1);
    // Saltar quincenas pasadas: si su fin < hoy
    if (fin_q < hoy) continue;
    // Saltar las que empiezan después del horizonte solicitado
    if (inicio > fin) break;
    // IMPORTANTE: NO acotar quincena.fin al horizonte. Si la quincena cabe
    // parcialmente en el horizonte, mostrarla COMPLETA (los snapshots del
    // simulador se extienden hasta el fin de la última quincena visible
    // gracias a daysEfectivo en renderPlan). Esto garantiza que los números
    // (buffer, obligaciones, liquidez al final) sean los mismos en 30/60/90d.
    quincenas.push({
      inicio: inicio < hoy ? hoy : inicio,
      fin: fin_q,
      inicio_real: inicio,
      fin_real: fin_q,
    });
  }
  return quincenas;
}

function getEstadoQuincena(quincena, eventos, snapshots) {
  const eventosQ = eventos.filter(e => {
    const ts = e.timestamp;
    return ts >= quincena.inicio.getTime() && ts <= quincena.fin.getTime();
  });

  let ingresos = 0, obligaciones = 0, buffer = 0;
  const listaIngresos = [], listaObligaciones = [], listaBuffer = [];

  eventosQ.forEach(e => {
    const monto = e.monto || 0;
    if (e.tipo === 'ingreso_recurrente') {
      ingresos += monto;
      listaIngresos.push(e);
    } else if (e.tipo === 'gasto_recurrente' || e.tipo === 'compra_planeada' ||
               e.tipo === 'aporte_fondo' || e.tipo === 'ejecucion_fondo' ||
               e.tipo === 'pago_tc') {
      // FIX doble conteo (clase bug #27): un `gasto_recurrente` cargado a una
      // TARJETA DE CRÉDITO (cuenta_origen con naturaleza 'pasivo' — p.ej.
      // rec_spotify / rec_almacenamiento sobre banco_b_tc) NO es una obligación
      // de caja el día que se cobra: no sale dinero de ninguna cuenta líquida.
      // El dinero sale cuando se paga la TC, y el evento `pago_tc` ya factura
      // la deuda COMPLETA al corte (saldoEnCorte / balanceByCuentaAt), que
      // incluye esa misma compra recurrente. Contar el recurrente aquí lo
      // sumaría dos veces a `obligaciones`.
      //
      // La exclusión es INCONDICIONAL — no se condiciona a que el `pago_tc`
      // de esa TC caiga dentro de la quincena. Razonamiento: el recurrente-en-TC
      // nunca es un movimiento de caja en la quincena donde se cobra; es la
      // deuda de la TC la que se paga (en esta quincena o en otra). Si el
      // `pago_tc` cae en una quincena posterior, esa quincena lo absorbe
      // correctamente vía el monto del pago. Si el `pago_tc` fue suprimido
      // (filtros #72/#73 — ya pagado, o corte anterior al snapshot), el cargo
      // ya está saldado o embebido en `saldo_inicial`: tampoco es una
      // obligación futura. En ningún escenario contar el recurrente-en-TC como
      // obligación de la quincena es correcto. Un recurrente sobre cuenta
      // LÍQUIDA (BC, Nu ahorros, efectivo) sí es obligación directa → se cuenta.
      //
      // Tampoco se agrega a `listaObligaciones`: si apareciera en la lista del
      // modal de quincena, la suma visual de los renglones no cuadraría con el
      // total `obligaciones` mostrado (`app.js:~2969`). El cargo del recurrente
      // queda representado por el renglón `pago_tc` de su TC.
      if (e.tipo === 'gasto_recurrente' && e.cuenta_origen) {
        const cuentaOrigen = CUENTAS_BY_ID[e.cuenta_origen];
        if (cuentaOrigen && cuentaOrigen.naturaleza === 'pasivo') {
          return;
        }
      }
      // A3 del audit qa-tester #70: si la obligación tiene parcial previo
      // (mov real ya aplicado), restar solo el FALTANTE en el cómputo de
      // obligaciones de la quincena. Antes contaba el monto bruto duplicando
      // lo ya pagado. pago_tc no se ve afectado: su monto se computa via
      // abonosReales en simulateBalance.
      const montoPagado = (e.meta && e.meta.montoPagado) || 0;
      const faltanteEv = Math.max(0, monto - montoPagado);
      obligaciones += faltanteEv;
      listaObligaciones.push(e);
    } else if (e.tipo === 'buffer_presupuesto') {
      buffer += monto;
      listaBuffer.push(e);
    }
  });

  // FIX doble conteo: el snapshot del PRIMER día de la quincena ya tiene aplicados
  // los eventos de ese día. Si tomamos ese saldo como "liquidez al inicio", entonces
  // los ingresos/gastos de ese día se cuentan dos veces (una en saldo, otra en eventos).
  // Solución: usar el snapshot del día ANTERIOR al inicio. Tres casos según dónde
  // cae la quincena respecto a HOY:
  //   (a) Quincena PASADA completa (fin < hoy) → saldos HISTÓRICOS reconstruidos
  //       con balanceByCuentaAt. Los snapshots de simulateBalance arrancan en HOY
  //       y NO contienen fechas anteriores. Cierra la bandera roja arquitectónica
  //       de la entrada #60 (modal de quincena pasada mostraba balanceByCuenta()
  //       = saldo HOY como "liquidez al inicio"). HOY en producción esta rama no
  //       se ejecuta porque getQuincenasEnHorizonte filtra fin < hoy, pero el
  //       motor queda robusto para cuando se agregue navegación al pasado.
  //   (b) Quincena ACTUAL (inicio <= hoy <= fin) → snapInicio = saldo de HOY
  //       pre-eventos vía balanceByCuenta() (captura movs reales ya registrados
  //       hoy, ej. nómina que ya cayó); snapFin del simulador.
  //   (c) Quincena FUTURA (inicio > hoy) → ambos del simulador.
  const ymdFin = dateToYMD(quincena.fin);
  const diaAnteriorInicio = dateAdd(quincena.inicio, -1);
  const ymdAnteriorInicio = dateToYMD(diaAnteriorInicio);
  const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
  const hoyYMD = dateToYMD(hoy);

  let snapInicio, snapFin;
  if (ymdFin < hoyYMD) {
    // (a) Quincena pasada completa
    snapInicio = { fecha: ymdAnteriorInicio, saldos: balanceByCuentaAt(ymdAnteriorInicio) };
    snapFin = { fecha: ymdFin, saldos: balanceByCuentaAt(ymdFin) };
  } else if (diaAnteriorInicio < hoy) {
    // (b) Quincena actual (inicio <= hoy <= fin)
    snapInicio = { fecha: hoyYMD, saldos: balanceByCuenta() };
    snapFin = snapshots.find(s => s.fecha === ymdFin) || snapshots[snapshots.length - 1];
  } else {
    // (c) Quincena futura
    snapInicio = snapshots.find(s => s.fecha === ymdAnteriorInicio) || snapshots[0];
    snapFin = snapshots.find(s => s.fecha === ymdFin) || snapshots[snapshots.length - 1];
  }

  const liquidoInicial = CUENTAS_LIQUIDAS.reduce((s, c) => s + (snapInicio.saldos[c] || 0), 0);
  const liquidoFinal = CUENTAS_LIQUIDAS.reduce((s, c) => s + (snapFin.saldos[c] || 0), 0);

  // Saldos detallados de cuentas activas al inicio y al final de la quincena
  const saldosCuentasInicio = {};
  const saldosCuentasFin = {};
  CUENTAS.filter(c => c.naturaleza === 'activo' && c.activo !== false).forEach(c => {
    saldosCuentasInicio[c.id] = snapInicio.saldos[c.id] || 0;
    saldosCuentasFin[c.id] = snapFin.saldos[c.id] || 0;
  });

  // CÁLCULO CORRECTO:
  // disponible = liquidez al inicio + ingresos esperados de la quincena
  // comprometido = obligaciones + buffer presupuestal
  // excedente = disponible − comprometido (= cuánto SOBRA o FALTA después de cubrir todo)
  //
  // Nota: `excedente` puede diferir ligeramente de `liquidoFinal` porque
  // simulateBalance también aplica intereses diarios a cajitas. Para la
  // sección visible usamos `liquidoFinal` como referencia (es el saldo real
  // simulado), pero `excedente` es útil para mostrar el flujo de la quincena.
  const disponible = liquidoInicial + ingresos;
  const comprometido = obligaciones + buffer;
  const excedente = disponible - comprometido;

  let estado = 'comodo';
  if (liquidoFinal < 0) {
    estado = 'deficit';   // NO alcanza ni con la liquidez previa
  } else if (liquidoFinal < STATE.buffer_minimo_liquidez) {
    estado = 'ajustado';  // cubre pero queda bajo el buffer mínimo
  }

  return {
    quincena,
    ingresos, obligaciones, buffer,
    disponible, comprometido, excedente,
    liquidoInicial, liquidoFinal,
    saldosCuentasInicio, saldosCuentasFin,
    estado,
    eventos: eventosQ,
    listaIngresos, listaObligaciones, listaBuffer,
  };
}

// Plan de cobertura: solo si la liquidez al final es negativa (déficit real).
// El "excedente negativo" no es déficit si la liquidez previa lo cubre.
function planCobertura(estQ) {
  if (estQ.liquidoFinal >= 0) return [];
  const sugerencias = [];
  const faltante = -estQ.liquidoFinal;
  // 1. ¿Hay saldo en cajita_ahorro suficiente?
  const cajitaAhorro = estQ.saldosCuentasFin['banco_b_cajita_ahorro'] || 0;
  const cajitaSalidas = estQ.saldosCuentasFin['banco_b_cajita_salidas'] || 0;
  if (cajitaAhorro >= faltante) {
    sugerencias.push({
      icono: '💰',
      titulo: 'Mover de cajita ahorro',
      detalle: `La cajita ahorro tiene ${fmtCOP(cajitaAhorro)} proyectado. Puedes transferir ${fmtCOP(faltante)} a Nu Ahorros para cubrir el déficit (queda ${fmtCOP(cajitaAhorro - faltante)} en la cajita).`,
      monto: faltante,
    });
  } else if (cajitaAhorro > 0) {
    sugerencias.push({
      icono: '💰',
      titulo: 'Mover de cajita ahorro (cubre parte)',
      detalle: `La cajita ahorro tiene ${fmtCOP(cajitaAhorro)}. Solo cubre parte del faltante; aún quedarían ${fmtCOP(faltante - cajitaAhorro)} por resolver.`,
      monto: cajitaAhorro,
    });
  }
  // 2. ¿Hay buffer presupuestal que se podría reducir?
  if (estQ.buffer > 100000) {
    sugerencias.push({
      icono: '✂',
      titulo: 'Reducir gasto discrecional',
      detalle: `El buffer presupuestal de esta quincena es ${fmtCOP(estQ.buffer)} (gastos como mercado, comida ocio, caprichos). Si lo reduces a ${fmtCOP(Math.max(0, estQ.buffer - faltante))}, cubrirías el faltante.`,
      monto: Math.min(faltante, estQ.buffer),
    });
  }
  // 3. ¿Hay alguna obligación grande que se pueda aplazar?
  const obligGrandes = estQ.listaObligaciones.filter(o => (o.monto || 0) > 200000).sort((a, b) => (b.monto || 0) - (a.monto || 0));
  if (obligGrandes.length > 0) {
    const top = obligGrandes[0];
    sugerencias.push({
      icono: '⏸',
      titulo: 'Aplazar una obligación grande',
      detalle: `La obligación "${top.descripcion}" de ${fmtCOP(top.monto)} se podría aplazar a una quincena con más holgura. Click en su card en "Próximas obligaciones" para aplazarla.`,
      monto: top.monto,
    });
  }
  // 4. Si nada cubre todo el faltante, sugerir préstamo de TC
  if (sugerencias.length === 0 || faltante > (cajitaAhorro + cajitaSalidas + estQ.buffer)) {
    sugerencias.push({
      icono: '💳',
      titulo: 'Considerar usar TC',
      detalle: `Si ninguna opción cubre el faltante, considera cargar parte de los gastos discrecionales a una TC (Nu o banco_c). Recuerda que esto aumenta tu deuda y los próximos pagos de TC serán mayores.`,
      monto: faltante,
    });
  }
  return sugerencias;
}

// ----------------------------------------------------------------------------
// Modal de detalle de obligación
// ----------------------------------------------------------------------------

function openObligacionModal(id) {
  const obl = (STATE.obligacionesVigentes || []).find(o => o.id === id);
  if (!obl) { toast('Obligación no encontrada', 'error'); return; }
  STATE.obligacionEditing = obl;

  document.getElementById('obligacion-modal-title').textContent = obl.descripcion;
  document.getElementById('obligacion-modal-content').innerHTML = obligacionModalHTML(obl);
  // Bug #23 del audit qa-tester 2026-05-23: status persistía teñido de rojo/verde
  // entre aperturas si una acción anterior fallaba. Reset color + texto.
  const _statusEl = document.getElementById('obligacion-modal-status');
  _statusEl.textContent = '';
  _statusEl.style.color = '';

  // Reset sub-forms
  document.getElementById('obligacion-parcial-form').hidden = true;
  document.getElementById('obligacion-aplazar-form').hidden = true;
  document.getElementById('obligacion-parcial-monto').value = obl.faltante || obl.monto_total;
  document.getElementById('obligacion-aplazar-fecha').value = obl.fecha_limite;

  // Mostrar/ocultar botones según estado y tipo
  const btnPagar = document.getElementById('obligacion-btn-pagar');
  const btnEjecutarTC = document.getElementById('obligacion-btn-ejecutar-tc');
  const btnParcial = document.getElementById('obligacion-btn-parcial');
  const btnAplazar = document.getElementById('obligacion-btn-aplazar');
  const btnCancelar = document.getElementById('obligacion-btn-cancelar');
  const btnVolverPendiente = document.getElementById('obligacion-btn-volver-pendiente');
  const cerrada = obl.estado === 'pagado' || obl.estado === 'cancelado';
  const esPagoTC = obl.tipo === 'pago_tc';

  // Para pago_tc, ocultamos "Registrar pago completo" y mostramos "Ejecutar pago TC"
  // que abre un sub-form para editar monto y cuenta de origen antes de confirmar.
  btnPagar.hidden = cerrada || esPagoTC;
  btnEjecutarTC.hidden = cerrada || !esPagoTC;

  btnParcial.hidden = cerrada;
  btnAplazar.hidden = cerrada;
  btnCancelar.hidden = cerrada;
  // Bug #24 del audit qa-tester 2026-05-23: la primera asignación de
  // btnVolverPendiente.hidden era código muerto — la segunda la sobrescribía
  // inmediatamente. Removida; solo queda la regla canónica: el botón aparece
  // si la obligación tiene un registro persistido en el Sheet (modificada).
  btnVolverPendiente.hidden = !(STATE.obligacionesModificadas || []).some(m => m.id === obl.id);

  // Reset del sub-form de ejecutar pago TC
  const ejForm = document.getElementById('obligacion-ejecutar-tc-form');
  if (ejForm) ejForm.hidden = true;

  document.getElementById('obligacion-modal-backdrop').hidden = false;
}

// Abre el sub-form de Ejecutar Pago TC con valores pre-llenados según preferencia + saldos
function obligacionMostrarEjecutarTC() {
  const obl = STATE.obligacionEditing;
  if (!obl || obl.tipo !== 'pago_tc') return;
  obligacionOcultarSubforms();  // Bug #14 — mutual exclusion entre los 3 sub-forms.

  const balances = balanceByCuenta();
  const tcId = obl.cuenta_destino;
  const preferencia = TC_PAGO_PREFERENCIA[tcId] || TC_PAGO_PREFERENCIA_DEFAULT;

  // Dos montos posibles (bug prepago TC 2026-06-14):
  //   - facturado: lo que el banco cobra ESTE corte (la obligación).
  //   - deudaTotal: toda la deuda viva de la TC, incl. compras del próximo
  //     periodo aún sin facturar. Pagar deudaTotal es un PREPAGO legítimo: baja
  //     ya la deuda y la cuenta de origen; el motor lo propaga al próximo corte
  //     por fechas (no lo recobra). Por eso aquí NO se capa al facturado (a
  //     diferencia de obligacionConfirmarParcial, que sí debe capar — Bug #5).
  const facturado = obl.faltante || obl.monto_total;
  const deudaTotal = Math.max(0, balances[tcId] || 0);

  // Cuenta sugerida: la primera con saldo >= monto. Si ninguna, la primera con más saldo.
  const monto = facturado;
  let cuentaSugerida = preferencia[0];
  let saldoSugerido = balances[preferencia[0]] || 0;
  for (const cid of preferencia) {
    const s = balances[cid] || 0;
    if (s >= monto) { cuentaSugerida = cid; saldoSugerido = s; break; }
    if (s > saldoSugerido) { cuentaSugerida = cid; saldoSugerido = s; }
  }

  // Llenar selector de cuentas de origen (cuentas líquidas activas)
  const select = document.getElementById('obligacion-tc-cuenta');
  const cuentasOrigen = CUENTAS.filter(c =>
    c.activo !== false && c.naturaleza === 'activo' && c.id !== tcId
  );
  select.innerHTML = cuentasOrigen.map(c => {
    const saldo = balances[c.id] || 0;
    return `<option value="${c.id}" ${c.id === cuentaSugerida ? 'selected' : ''}>${c.short} · saldo ${fmtCOPShort(saldo)}</option>`;
  }).join('');

  const montoInput = document.getElementById('obligacion-tc-monto');
  montoInput.value = Math.round(monto);
  document.getElementById('obligacion-tc-fecha').value = dateToYMD(new Date());
  document.getElementById('obligacion-tc-desc').value = obl.descripcion;

  // Chips de monto: "lo facturado" (mínimo del corte) vs "toda la deuda"
  // (prepago). El input sigue editable para montos intermedios. El chip de
  // "toda la deuda" solo aparece si hay deuda viva por encima de lo facturado.
  const presets = document.getElementById('obligacion-tc-presets');
  if (presets) {
    const hayPrepago = deudaTotal > facturado + 1;
    presets.innerHTML =
      `<button type="button" class="tc-pago-chip is-active" data-monto="${Math.round(facturado)}">Lo facturado · ${fmtCOP(facturado)}</button>` +
      (hayPrepago
        ? `<button type="button" class="tc-pago-chip" data-monto="${Math.round(deudaTotal)}">Toda la deuda · ${fmtCOP(deudaTotal)}</button>`
        : '');
    presets.querySelectorAll('.tc-pago-chip').forEach(chip => {
      chip.onclick = () => {
        montoInput.value = chip.dataset.monto;
        presets.querySelectorAll('.tc-pago-chip').forEach(c => c.classList.remove('is-active'));
        chip.classList.add('is-active');
        actualizarHint();
      };
    });
  }

  // Update hint con saldo de la cuenta seleccionada + aviso de prepago.
  const actualizarHint = () => {
    const cid = select.value;
    const s = balances[cid] || 0;
    const m = parseFloat(montoInput.value) || 0;
    const queda = s - m;
    const hint = document.getElementById('obligacion-tc-cuenta-hint');
    const prepago = m > facturado + 1
      ? `💡 Prepago de ${fmtCOP(m - facturado)} que se abona al próximo corte. `
      : '';
    if (queda < 0) {
      hint.innerHTML = `⚠ Saldo insuficiente. Quedaría ${fmtCOP(queda)}`;
      hint.style.color = '#ef4444';
    } else if (queda < 200000) {
      hint.innerHTML = `${prepago}⚠ Tras el pago quedarían ${fmtCOP(queda)} (por debajo de buffer $200k)`;
      hint.style.color = '#f59e0b';
    } else {
      hint.innerHTML = `${prepago}✓ Tras el pago quedarían ${fmtCOP(queda)}`;
      hint.style.color = '#10b981';
    }
  };
  select.onchange = actualizarHint;
  montoInput.oninput = actualizarHint;
  actualizarHint();

  document.getElementById('obligacion-ejecutar-tc-form').hidden = false;
}

function obligacionCancelarEjecutarTC() {
  document.getElementById('obligacion-ejecutar-tc-form').hidden = true;
}

async function obligacionConfirmarEjecutarTC() {
  const obl = STATE.obligacionEditing;
  if (!obl) return;
  const monto = parseFloat(document.getElementById('obligacion-tc-monto').value) || 0;
  const fecha = document.getElementById('obligacion-tc-fecha').value;
  const cuentaOrigen = document.getElementById('obligacion-tc-cuenta').value;
  const descripcion = document.getElementById('obligacion-tc-desc').value;

  if (monto <= 0) {
    document.getElementById('obligacion-modal-status').textContent = 'Monto debe ser > 0';
    document.getElementById('obligacion-modal-status').style.color = '#ef4444';
    return;
  }

  // Decide si es pago completo o parcial según el monto vs obl.faltante
  const esCompleto = monto >= (obl.faltante || obl.monto_total);
  const estado = esCompleto ? 'pagado' : 'parcial';
  const montoPagado = esCompleto ? obl.monto_total : (obl.monto_pagado || 0) + monto;

  const movOpts = {
    tipo: 'pago_tc',
    fecha,
    cuenta_origen: cuentaOrigen,
    cuenta_destino: obl.cuenta_destino,
    monto,
    descripcion,
    dedup_key: `obl_pagotc:${obl.id}:${fecha.replace(/-/g,'')}:${monto}`,
  };

  await marcarObligacion(estado, { monto_pagado: montoPagado, create_movimiento: movOpts });
  document.getElementById('obligacion-ejecutar-tc-form').hidden = true;
}

function closeObligacionModal() {
  document.getElementById('obligacion-modal-backdrop').hidden = true;
  STATE.obligacionEditing = null;
}

function obligacionModalHTML(obl) {
  const hoy = new Date(); hoy.setHours(0,0,0,0);
  const fecha = ymdToDate(obl.fecha_limite);
  const dias = Math.ceil((fecha - hoy) / (1000 * 60 * 60 * 24));
  const diasLabel = dias === 0 ? 'hoy' : dias > 0 ? `en ${dias} días` : `hace ${-dias} días`;

  let planHTML = '';
  if (obl.tipo === 'pago_tc') {
    // Bug #25 + #26 del audit qa-tester 2026-05-23:
    //   - suggestTCPayments([], []) era cómputo desperdiciado (arrays vacíos no
    //     producen output útil; el resultado no se usaba). Removido.
    //   - buildEventCalendar(STATE.planHorizonteDias) recomputaba todo el
    //     calendario CADA vez que se abría el modal. Reusar el caché de
    //     STATE.calData.eventos cuando esté disponible.
    const eventos = (STATE.calData && STATE.calData.eventos)
      ? STATE.calData.eventos
      : buildEventCalendar(STATE.planHorizonteDias);
    const ev = eventos.find(e => obligacionIdFor(e) === obl.id);
    if (ev && ev.meta && ev.meta.repartoDetalle && ev.meta.repartoDetalle.length) {
      planHTML = '<div class="obl-modal-plan"><strong>📋 Plan de pago sugerido:</strong><ul>' +
        ev.meta.repartoDetalle.map(r => {
          const short = (CUENTAS_BY_ID[r.cuenta] && CUENTAS_BY_ID[r.cuenta].short) || r.cuenta;
          const saldo = r.saldoCuentaAlDia != null ? r.saldoCuentaAlDia : null;
          const queda = saldo != null ? saldo - r.monto : null;
          const detalle = saldo != null
            ? (queda <= 1 ? '<small>(consume todo)</small>' : `<small>(queda ${fmtCOP(queda)})</small>`)
            : '';
          return `<li><strong>${escHtml(short)}</strong>: ${fmtCOP(r.monto)} ${detalle}</li>`;
        }).join('') + '</ul></div>';
    }
  } else {
    // Para tipos != pago_tc: select editable de cuenta de origen. Antes era un
    // div estático que mostraba la cuenta heredada del recurrente, sin forma de
    // cambiarla. El default sigue siendo obl.cuenta_origen (heredado) o fallback
    // a banco_a_ahorros. La cuenta efectiva se LEE de este select al hacer
    // click "Marcar pagado" / "Pago parcial". Filtro de cuentas: activas,
    // naturaleza activo, no virtuales (excluye cuentas_por_cobrar/pagar), no
    // sub-cuentas asociadas (excluye cajitas BC).
    const balances = balanceByCuenta();
    const cuentasDisponibles = CUENTAS.filter(c =>
      c.activo !== false &&
      c.naturaleza === 'activo' &&
      c.tipo !== 'cuenta_virtual' &&
      !c.asociada_a
    );
    const cuentaDefault = obl.cuenta_origen || 'banco_a_ahorros';
    planHTML = `
      <div class="obl-modal-cuenta-row">
        <label for="obl-modal-cuenta-select"><strong>📋 Pagar desde:</strong></label>
        <select id="obl-modal-cuenta-select" class="obl-modal-cuenta-select">
          ${cuentasDisponibles.map(c => {
            const saldo = balances[c.id] || 0;
            return `<option value="${c.id}" ${c.id === cuentaDefault ? 'selected' : ''}>${escHtml(c.short)} · saldo ${fmtCOPShort(saldo)}</option>`;
          }).join('')}
        </select>
      </div>
    `;
  }

  const tipoLabel = {
    pago_tc: 'Pago Tarjeta de Crédito',
    ejecucion_fondo: 'Ejecución de fondo',
    compra_planeada: 'Compra planeada',
    gasto_recurrente: 'Gasto recurrente',
    aporte_fondo: 'Aporte a fondo',
  }[obl.tipo] || obl.tipo;

  return `
    <div class="obl-modal-head">
      <div><strong>${tipoLabel}</strong> · <span style="color:var(--text-tertiary)">${fmtFechaCorta(obl.fecha_limite)} (${diasLabel})</span></div>
    </div>
    <div class="obl-modal-monto">
      <strong style="font-size:var(--fs-2xl)">${fmtCOP(obl.monto_total)}</strong>
      ${obl.monto_pagado > 0 ? `<span style="color:var(--text-secondary);font-size:var(--fs-sm)"> · pagado ${fmtCOP(obl.monto_pagado)} · falta ${fmtCOP(obl.faltante)}</span>` : ''}
    </div>
    <div class="obl-modal-estado">
      Estado: <strong>${escHtml(obl.estado)}</strong>
    </div>
    ${planHTML}
    ${obl.notas ? `<div style="font-size:var(--fs-xs);color:var(--text-tertiary);margin-top:8px"><em>${escHtml(obl.notas)}</em></div>` : ''}
  `;
}

async function marcarObligacion(nuevoEstado, opts = {}) {
  const obl = STATE.obligacionEditing;
  if (!obl) return;
  const status = document.getElementById('obligacion-modal-status');
  status.textContent = 'Guardando…';
  status.style.color = 'var(--text-secondary)';

  const body = {
    id: obl.id,
    tipo: obl.tipo,
    descripcion: obl.descripcion,
    monto_total: obl.monto_total,
    fecha_limite: obl.fecha_limite,
    cuenta_destino: obl.cuenta_destino,
    source_id: obl.source_id,
    nuevo_estado: nuevoEstado,
  };
  if (opts.monto_pagado != null) body.monto_pagado = opts.monto_pagado;
  if (opts.fecha_limite_nueva) body.fecha_limite = opts.fecha_limite_nueva;
  if (opts.notas) body.notas = opts.notas;
  if (opts.create_movimiento) body.create_movimiento = opts.create_movimiento;

  const result = await postConfig('mark_obligacion', body);
  if (!result.ok) {
    status.textContent = '❌ Error: ' + (result.error || 'desconocido');
    status.style.color = '#ef4444';
    return;
  }
  status.textContent = '✓ Guardado';
  status.style.color = '#10b981';

  await Promise.all([loadObligaciones(), loadMovimientos()]);
  applyFilters();
  setTimeout(closeObligacionModal, 600);
}

function obligacionConfirmarPagoCompleto() {
  const obl = STATE.obligacionEditing;
  if (!obl) return;

  // Leer cuenta del select editable agregado al modal (no aplica a pago_tc;
  // ese tipo usa el sub-form Ejecutar TC con su propio dropdown). Si el select
  // no existe (caso edge: tipo desconocido), pasamos undefined y
  // obligacionToMovimiento usa el default del recurrente / banco_a_ahorros.
  const sel = document.getElementById('obl-modal-cuenta-select');
  const cuentaOverride = sel ? sel.value : undefined;

  const movOpts = obligacionToMovimiento(obl, obl.faltante || obl.monto_total, cuentaOverride);
  marcarObligacion('pagado', {
    monto_pagado: obl.monto_total,
    create_movimiento: movOpts,
  });
}

// Bug #14 del audit qa-tester 2026-05-23: los 3 sub-forms (parcial, aplazar,
// ejecutar TC) no eran mutually exclusive — abrir uno y luego otro dejaba ambos
// visibles. Helper que oculta TODOS antes de mostrar uno.
function obligacionOcultarSubforms() {
  const ids = ['obligacion-parcial-form', 'obligacion-aplazar-form', 'obligacion-ejecutar-tc-form'];
  ids.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.hidden = true;
  });
}

function obligacionMostrarParcial() {
  obligacionOcultarSubforms();
  document.getElementById('obligacion-parcial-form').hidden = false;
}

function obligacionMostrarAplazar() {
  obligacionOcultarSubforms();
  document.getElementById('obligacion-aplazar-form').hidden = false;
}

// Helper para mostrar feedback de error en el status del modal de obligación.
// Resuelve bug #15 (silent failure en sub-forms con valores inválidos).
function obligacionMostrarErrorStatus(msg) {
  const status = document.getElementById('obligacion-modal-status');
  if (!status) return;
  status.textContent = msg;
  status.style.color = '#ef4444';
}

function obligacionConfirmarParcial() {
  const obl = STATE.obligacionEditing;
  if (!obl) return;
  const monto = Number(document.getElementById('obligacion-parcial-monto').value) || 0;
  if (monto <= 0) {
    obligacionMostrarErrorStatus('Ingresa un monto mayor a cero.');
    return;
  }
  // Bug #5 (audit qa-tester 2026-05-23): clamp del monto al faltante. Sin esto
  // el handler permitía pagos parciales > faltante → sobrepago al backend y
  // movimiento por monto inflado contra cuenta destino. El faltante es el saldo
  // restante por pagar; pagar más implicaría que el usuario está pagando 2
  // obligaciones de un solo click, lo que el motor NO modela.
  const faltante = obl.faltante != null ? Number(obl.faltante) : Number(obl.monto_total) - Number(obl.monto_pagado || 0);
  if (monto > faltante) {
    obligacionMostrarErrorStatus(`El monto excede el faltante (${fmtCOP(faltante)}). Ajustá o usá "Marcar pagado".`);
    return;
  }
  const totalPagado = (obl.monto_pagado || 0) + monto;
  const nuevoEstado = totalPagado >= obl.monto_total ? 'pagado' : 'parcial';
  // Mismo override que obligacionConfirmarPagoCompleto: leer la cuenta editable.
  const sel = document.getElementById('obl-modal-cuenta-select');
  const cuentaOverride = sel ? sel.value : undefined;
  const movOpts = obligacionToMovimiento(obl, monto, cuentaOverride);
  marcarObligacion(nuevoEstado, {
    monto_pagado: totalPagado,
    create_movimiento: movOpts,
  });
}

function obligacionConfirmarAplazar() {
  const obl = STATE.obligacionEditing;
  if (!obl) return;
  const fechaNueva = document.getElementById('obligacion-aplazar-fecha').value;
  if (!fechaNueva) {
    obligacionMostrarErrorStatus('Elegí una fecha nueva.');
    return;
  }
  // Bug #1 (audit qa-tester 2026-05-23): validar que la fecha cambió respecto
  // a la original. El input venía pre-cargado con obl.fecha_limite (línea ~2175);
  // sin esta validación, click directo en "Aplazar" sin tocar el input marcaba
  // estado=aplazado con fecha_limite_nueva = fecha_limite original → estado
  // inconsistente. El bug visual del input invisible (fixeado en sesión 2026-05-23
  // §18) enmascaraba este bug funcional.
  if (fechaNueva === obl.fecha_limite) {
    obligacionMostrarErrorStatus('La fecha nueva debe ser distinta a la original.');
    return;
  }
  // También rechazar fechas estrictamente anteriores a la original (aplazar
  // significa empujar al futuro, no retroceder). Bug #39 del audit (BAJA).
  if (fechaNueva < obl.fecha_limite) {
    obligacionMostrarErrorStatus('La fecha nueva debe ser posterior a la original.');
    return;
  }
  marcarObligacion('aplazado', { fecha_limite_nueva: fechaNueva });
}

async function obligacionConfirmarCancelar() {
  if (!(await confirmModal({
    title: 'Cancelar obligación',
    message: '¿Cancelar esta obligación? Quedará registrada como cancelada y no aparecerá en el plan.',
    confirmText: 'Cancelar obligación',
    danger: true,
  }))) return;
  marcarObligacion('cancelado');
}

async function obligacionVolverPendiente() {
  const obl = STATE.obligacionEditing;
  if (!obl) return;
  if (!(await confirmModal({
    title: 'Volver a pendiente',
    message: '¿Eliminar el estado modificado de esta obligación? Volverá a aparecer como pendiente.',
    confirmText: 'Volver a pendiente',
  }))) return;
  const status = document.getElementById('obligacion-modal-status');
  status.textContent = 'Eliminando estado…';
  const result = await postConfig('delete_obligacion', { id: obl.id });
  if (!result.ok) {
    status.textContent = '❌ Error: ' + (result.error || 'desconocido');
    status.style.color = '#ef4444';
    return;
  }
  status.textContent = '✓ Vuelto a pendiente';
  status.style.color = '#10b981';
  await loadObligaciones();
  applyFilters();
  setTimeout(closeObligacionModal, 600);
}

// Convierte una obligación + monto a un payload de Movimiento
// `cuentaOverride` (opcional): id de cuenta seleccionada por el usuario en el
// modal de obligación. Si está set, sobrescribe el default heredado del
// recurrente. Permite al usuario pagar desde una cuenta distinta sin tener que
// editar el recurrente (caso típico: tengo mejor saldo en banco_b este mes →
// pagar Spotify desde ahí).
function obligacionToMovimiento(obl, monto, cuentaOverride) {
  // Para pago_tc el override viene del sub-form Ejecutar TC, no del modal
  // principal; aquí seguimos respetando obl.cuenta_origen como hasta ahora.
  if (obl.tipo === 'pago_tc') {
    return {
      tipo: 'pago_tc',
      fecha: dateToYMD(new Date()),
      cuenta_origen: cuentaOverride || obl.cuenta_origen || 'banco_a_ahorros',
      cuenta_destino: obl.cuenta_destino,
      monto: monto,
      descripcion: obl.descripcion,
      dedup_key: `obl_pagotc:${obl.id}:${monto}`,
    };
  } else if (obl.tipo === 'aporte_fondo') {
    return {
      tipo: 'transferencia',
      fecha: dateToYMD(new Date()),
      cuenta_origen: cuentaOverride || obl.cuenta_origen || 'banco_a_ahorros',
      cuenta_destino: obl.cuenta_destino,
      monto: monto,
      descripcion: obl.descripcion,
      dedup_key: `obl_aporte:${obl.id}:${monto}`,
    };
  } else if (obl.tipo === 'ejecucion_fondo' || obl.tipo === 'compra_planeada') {
    return {
      tipo: 'gasto',
      fecha: dateToYMD(new Date()),
      cuenta_origen: cuentaOverride || obl.cuenta_origen || 'banco_a_ahorros',
      cuenta_destino: '',
      monto: monto,
      categoria: obl.categoria || 'otros',
      subcategoria: obl.subcategoria || 'imprevistos',
      descripcion: obl.descripcion,
      dedup_key: `obl_ejec:${obl.id}:${monto}`,
    };
  } else {
    // gasto_recurrente y otros
    return {
      tipo: 'gasto',
      fecha: dateToYMD(new Date()),
      cuenta_origen: cuentaOverride || obl.cuenta_origen || 'banco_a_ahorros',
      cuenta_destino: '',
      monto: monto,
      categoria: obl.categoria || 'otros',
      subcategoria: obl.subcategoria || 'imprevistos',
      descripcion: obl.descripcion,
      dedup_key: `obl_rec:${obl.id}:${monto}`,
    };
  }
}

// ----------------------------------------------------------------------------
// Plan de pago de TCs — sugerencias accionables
// ----------------------------------------------------------------------------

function suggestTCPayments(snapshots, eventos) {
  const sugs = [];
  const cuentasLiquidas = CUENTAS_LIQUIDAS;
  const buffer = STATE.buffer_minimo_liquidez;

  // Agrupar pagos_tc próximos por TC
  const pagosPorTC = {};
  eventos.filter(e => e.tipo === 'pago_tc').forEach(e => {
    if (!pagosPorTC[e.cuenta_destino]) pagosPorTC[e.cuenta_destino] = [];
    pagosPorTC[e.cuenta_destino].push(e);
  });

  Object.entries(pagosPorTC).forEach(([tcId, pagos]) => {
    const tc = CUENTAS_BY_ID[tcId];
    if (!tc) return;
    // Solo el próximo pago (el primero cronológicamente). Si está ATRASADO
    // (fecha < hoy y aún con deuda), es el primero de la lista porque los
    // eventos vienen ordenados por fecha ascendente (incluye el lookback).
    const proximo = pagos[0];
    const fechaPago = proximo.fecha;
    const montoPago = proximo.monto || 0;
    const esAtrasado = fechaPago < dateToYMD(new Date()) && montoPago > 0;

    // Saldo proyectado de cuentas líquidas el DÍA ANTES del pago
    const fechaAntes = dateToYMD(dateAdd(ymdToDate(fechaPago), -1));
    const snap = snapshots.find(s => s.fecha === fechaAntes) || snapshots[snapshots.length - 1];
    const liquidezDisponible = cuentasLiquidas.reduce((s, c) => s + (snap.saldos[c] || 0), 0);

    let nivel, mensaje, accion;
    if (esAtrasado) {
      // El pago venció y sigue con deuda. NO se traslada solo al próximo mes:
      // se alerta como ATRASADO para que David lo registre (ya lo pagó) o lo
      // pague. El monto se resolvió en buildEventCalendar (deuda al corte).
      nivel = 'alert';
      mensaje = `⚠ Pago ATRASADO desde el ${fechaPago}: debes ${fmtCOP(montoPago)} del corte ${proximo.meta && proximo.meta.fechaCorte || '—'}. Si ya lo pagaste, regístralo; si no, págalo cuanto antes para evitar intereses y mora.`;
      accion = `Registrar/pagar ${fmtCOP(montoPago)} (atrasado desde ${fechaPago})`;
    } else if (montoPago <= 0) {
      nivel = 'ok';
      mensaje = `No hay deuda pendiente al corte (${proximo.meta && proximo.meta.fechaCorte || 'próximo corte'}). Sin pago requerido.`;
      accion = '';
    } else if (liquidezDisponible >= montoPago + buffer) {
      nivel = 'ok';
      mensaje = `Tienes liquidez suficiente para pagar ${fmtCOP(montoPago)} y mantener buffer de ${fmtCOP(buffer)}.`;
      accion = `Paga ${fmtCOP(montoPago)} el ${fechaPago}`;
    } else if (liquidezDisponible >= montoPago) {
      nivel = 'warn';
      mensaje = `Puedes pagar la deuda completa ${fmtCOP(montoPago)} pero te quedarías con menos de ${fmtCOP(buffer)} de buffer.`;
      accion = `Paga ${fmtCOP(montoPago)} el ${fechaPago} (revisa liquidez)`;
    } else if (liquidezDisponible >= montoPago * 0.5) {
      nivel = 'warn';
      const pagoParcial = Math.max(0, liquidezDisponible - buffer);
      mensaje = `No alcanzas a pagar todo. Liquidez proyectada: ${fmtCOP(liquidezDisponible)}. Sugerencia: paga ${fmtCOP(pagoParcial)} y queda ${fmtCOP(montoPago - pagoParcial)} para el siguiente ciclo (con intereses).`;
      accion = `Paga ${fmtCOP(pagoParcial)} el ${fechaPago}`;
    } else {
      nivel = 'alert';
      mensaje = `⚠ Liquidez insuficiente (${fmtCOP(liquidezDisponible)}) para pagar ${fmtCOP(montoPago)}. Considera mover plata desde cajitas o reprogramar gastos discrecionales.`;
      accion = `Reprogramar liquidez antes del ${fechaPago}`;
    }

    // Detalles de cuenta sugerida (resuelto por la simulación)
    const cuentaSugerida = proximo.cuenta_origen || (TC_PAGO_PREFERENCIA[tcId] || TC_PAGO_PREFERENCIA_DEFAULT)[0];
    const cuentaShort = (CUENTAS_BY_ID[cuentaSugerida] && CUENTAS_BY_ID[cuentaSugerida].short) || cuentaSugerida;
    const repartoDetalle = proximo.meta && proximo.meta.repartoDetalle;
    const faltante = (proximo.meta && proximo.meta.faltante) || 0;

    sugs.push({
      tcId, tcShort: tc.short, fechaPago, montoPago, liquidezDisponible, nivel, mensaje, accion,
      cuentaSugerida, cuentaShort, repartoDetalle, faltante,
    });
  });

  return sugs;
}

// ----------------------------------------------------------------------------
// Alertas de liquidez: días donde el saldo proyectado de cuentas líquidas baja del buffer
// ----------------------------------------------------------------------------

// Detecta eventos del calendario donde el motor no pudo cubrir el gasto/pago
// con la liquidez disponible (ev.meta.faltante > 0). Devuelve lista de alertas
// con info accionable: fecha, tipo de evento, monto faltante, descripción.
function detectFaltantesLiquidez(eventos) {
  return (eventos || [])
    .filter(ev => ev.meta && ev.meta.faltante > 0)
    .map(ev => ({
      fecha: ev.fecha,
      timestamp: ev.timestamp,
      tipo: ev.tipo,
      monto_pedido: ev.monto,
      faltante: ev.meta.faltante,
      consumido: ev.meta.consumido || (ev.monto - ev.meta.faltante),
      descripcion: ev.descripcion || ev.tipo,
    }))
    .sort((a, b) => a.timestamp - b.timestamp);
}

function detectLiquidityAlerts(snapshots) {
  const cuentasLiquidas = CUENTAS_LIQUIDAS;
  const buffer = STATE.buffer_minimo_liquidez;
  const alerts = [];
  let enAlerta = false;
  let inicio = null;

  snapshots.forEach(s => {
    const liquidez = cuentasLiquidas.reduce((sum, c) => sum + (s.saldos[c] || 0), 0);
    if (liquidez < buffer && !enAlerta) {
      enAlerta = true;
      inicio = s.fecha;
    } else if (liquidez >= buffer && enAlerta) {
      alerts.push({ desde: inicio, hasta: s.fecha, severidad: 'media' });
      enAlerta = false;
    }
    if (liquidez < 0) {
      alerts.push({ fecha: s.fecha, liquidez, severidad: 'alta' });
    }
  });
  if (enAlerta) {
    alerts.push({ desde: inicio, hasta: snapshots[snapshots.length - 1].fecha, severidad: 'media' });
  }
  return alerts;
}

// =============================================================================
// PLAN FINANCIERO — Render de la sección
// =============================================================================

function renderPlan() {
  const days = STATE.planHorizonteDias;
  // FIX consistencia entre horizontes: extender el cálculo del simulador hasta
  // el fin de la última quincena visible para que las quincenas que terminan
  // poco después del horizonte tengan datos completos.
  const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
  const quincenasPreview = getQuincenasEnHorizonte(days);
  let daysEfectivo = days;
  if (quincenasPreview.length > 0) {
    const ultimaQuincenaFin = quincenasPreview[quincenasPreview.length - 1].fin_real;
    const diasHastaUltima = Math.ceil((ultimaQuincenaFin - hoy) / (1000 * 60 * 60 * 24));
    daysEfectivo = Math.max(days, diasHastaUltima);
  }
  // El calendario visual permite navegar hasta ~2 meses adelante. Forzamos el
  // horizonte efectivo a un mínimo de 120 días para que los eventos (sobre
  // todo pago_tc, cuyo monto se resuelve en la simulación) estén disponibles
  // en los meses futuros navegables. Los KPIs siguen usando `days` (filtrado
  // más abajo con `eventosHorizonte`/`snapHorizonte`), así que esto no
  // distorsiona los números visibles del Plan.
  const HORIZONTE_MIN_CAL = 120;
  daysEfectivo = Math.max(daysEfectivo, HORIZONTE_MIN_CAL);
  const eventos = buildEventCalendar(daysEfectivo);
  const sim = simulateBalance(eventos, daysEfectivo);
  const sugs = suggestTCPayments(sim.snapshots, eventos);
  const alertas = detectLiquidityAlerts(sim.snapshots);

  // KPIs — usar SOLO eventos y snapshots dentro del horizonte solicitado (days),
  // no del horizonte efectivo extendido (daysEfectivo).
  const finHorizonteMs = dateAdd(hoy, days).getTime();
  const finHorizonteYMD = dateToYMD(dateAdd(hoy, days));
  const eventosHorizonte = eventos.filter(e => e.timestamp <= finHorizonteMs);
  const snapHorizonte = sim.snapshots.find(s => s.fecha === finHorizonteYMD)
    || sim.snapshots[sim.snapshots.length - 1];

  // Solo pagos FUTUROS (timestamp >= hoy) para el KPI del horizonte. Los pagos
  // ATRASADOS (lookback) ahora traen su monto resuelto y se muestran en la
  // alerta roja de atrasadas; incluirlos aquí doble-contaría (la deuda atrasada
  // también está dentro del próximo corte facturado). El KPI es "lo que viene".
  const pagosTC = eventosHorizonte.filter(e => e.tipo === 'pago_tc' && e.timestamp >= hoy.getTime());
  const totalPagosTC = pagosTC.reduce((s, e) => s + (e.monto || 0), 0);
  document.getElementById('plan-kpi-pagos').textContent = `${pagosTC.length}`;
  document.getElementById('plan-kpi-pagos-hint').textContent = `Total ${fmtCOP(totalPagosTC)}`;

  const cuentasLiq = CUENTAS_LIQUIDAS;
  const liquidezFinal = cuentasLiq.reduce((s, c) => s + (snapHorizonte.saldos[c] || 0), 0);
  document.getElementById('plan-kpi-liquidez').textContent = fmtCOP(liquidezFinal);

  let activos = 0, pasivos = 0;
  Object.entries(snapHorizonte.saldos).forEach(([cid, s]) => {
    const c = CUENTAS_BY_ID[cid];
    if (!c) return;
    if (c.naturaleza === 'pasivo') pasivos += s;
    else activos += s;
  });
  const patFinal = activos - pasivos;
  document.getElementById('plan-kpi-patrimonio').textContent = fmtCOP(patFinal);
  const patHoy = patrimonioNeto().neto;
  const delta = patFinal - patHoy;
  document.getElementById('plan-kpi-patrimonio-hint').textContent =
    `${delta >= 0 ? '+' : ''}${fmtCOP(delta)} vs hoy`;

  // KPI: intereses proyectados
  const interesesEl = document.getElementById('plan-kpi-intereses');
  const interesesHintEl = document.getElementById('plan-kpi-intereses-hint');
  if (interesesEl) {
    interesesEl.textContent = fmtCOP(sim.interesesAcumulados || 0);
    if (sim.interesesPorCuenta && Object.keys(sim.interesesPorCuenta).length) {
      const top = Object.entries(sim.interesesPorCuenta)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([cid, monto]) => {
          const short = (CUENTAS_BY_ID[cid] && CUENTAS_BY_ID[cid].short) || cid;
          return `${short} ${fmtCOPShort(monto)}`;
        }).join(' · ');
      interesesHintEl.textContent = top;
    } else {
      interesesHintEl.textContent = 'Rendimientos de cajitas y CDT durante el horizonte';
    }
  }

  // Resumen por quincena
  renderQuincenas(eventos, sim);

  // Obligaciones + ingresos en formato calendario mensual.
  // `eventos` ya cubre al menos 120 días (HORIZONTE_MIN_CAL aplicado arriba),
  // suficiente para los 2 meses navegables del calendario.
  const obligaciones = buildObligaciones(eventos, sim);
  STATE.obligacionesVigentes = obligaciones; // para que el modal pueda buscarlas por id
  // Cache para que la navegación entre meses no recompute el motor del Plan.
  STATE.calData = { eventos, obligaciones, sim, sugs };
  renderCalendarioObligaciones(eventos, obligaciones, sim, sugs);

  // Sugerencias del motor (combina TC suggestions + alertas + faltantes)
  const faltantes = detectFaltantesLiquidez(eventos);
  renderSugerencias(sugs, alertas, faltantes);

  // Línea de evolución del saldo líquido
  renderLiquidezChart(sim.snapshots);

  // Calendario de eventos por semana (detallado, colapsable)
  renderPlanCalendar(eventos);

  // Alertas de liquidez (al final, solo si hay)
  renderLiquidityAlerts(alertas);
}

// ----------------------------------------------------------------------------
// Render: Quincenas
// ----------------------------------------------------------------------------
function renderQuincenas(eventos, sim) {
  const grid = document.getElementById('quincenas-grid');
  if (!grid) return;
  const quincenas = getQuincenasEnHorizonte(STATE.planHorizonteDias);
  if (!quincenas.length) {
    grid.innerHTML = '<p class="compras-empty">Sin quincenas en el horizonte.</p>';
    return;
  }
  // Guardamos el estado de cada quincena en STATE para que el modal acceda
  STATE.quincenasEstado = quincenas.map(q => getEstadoQuincena(q, eventos, sim.snapshots));

  // Entrada #68: precomputar lista global de atrasadas. Se muestran SIEMPRE en
  // la quincena que CONTIENE HOY (la actual), independientemente de en qué
  // quincena venció originalmente. Si quincena tiene HOY adentro, hereda
  // todas las atrasadas del proyecto que sigan sin saldar.
  const atrasadasGlobales = getObligacionesAtrasadas();

  grid.innerHTML = STATE.quincenasEstado.map((est, idx) => {
    const q = est.quincena;
    const config = {
      comodo:    { label: '💚 Cómodo',   border: '#10b981', bg: 'rgba(16,185,129,.06)' },
      ajustado:  { label: '⚠ Ajustado', border: '#f59e0b', bg: 'rgba(245,158,11,.08)' },
      deficit:   { label: '🚨 Déficit',  border: '#ef4444', bg: 'rgba(239,68,68,.08)' },
    }[est.estado];

    // Esta quincena contiene HOY? Si sí, mostrar badge de atrasadas (#68).
    const hoyMs = Date.now();
    const contieneHoy = hoyMs >= q.inicio_real.getTime() && hoyMs <= q.fin_real.getTime() + 86400000;
    const atrasadasDeEstaQuincena = contieneHoy ? atrasadasGlobales : [];
    const atrasadasBadge = atrasadasDeEstaQuincena.length > 0
      ? `<div class="quincena-atrasadas-badge">! ${atrasadasDeEstaQuincena.length} ${atrasadasDeEstaQuincena.length === 1 ? 'obligación atrasada' : 'obligaciones atrasadas'}</div>`
      : '';

    // Faltante total de la quincena: suma de ev.meta.faltante de eventos en rango
    const inicioMs = q.inicio_real.getTime();
    const finMs = q.fin_real.getTime();
    const faltanteTotal = (eventos || [])
      .filter(e => e.meta && e.meta.faltante > 0 && e.timestamp >= inicioMs && e.timestamp <= finMs + 86400000)
      .reduce((s, e) => s + e.meta.faltante, 0);
    const faltanteBadge = faltanteTotal > 0
      ? `<div class="quincena-faltante-badge">⚠ Faltan ${fmtCOPShort(faltanteTotal)} de liquidez</div>`
      : '';

    // Top 3 obligaciones ordenadas por monto desc
    const topObligaciones = est.listaObligaciones.slice()
      .sort((a, b) => (b.monto || 0) - (a.monto || 0))
      .slice(0, 3);
    const restantes = est.listaObligaciones.length - topObligaciones.length;
    const miniLista = topObligaciones.map(e => {
      const cuentaShort = (CUENTAS_BY_ID[e.cuenta_origen] && CUENTAS_BY_ID[e.cuenta_origen].short) || '';
      // A3 render: mostrar faltante si parcial, con indicador visual sutil.
      const mp = (e.meta && e.meta.montoPagado) || 0;
      const faltante = Math.max(0, (e.monto || 0) - mp);
      const montoTxt = mp > 0
        ? `<strong>${fmtCOPShort(faltante)}</strong> <small style="color:var(--text-tertiary)">parcial</small>`
        : `<strong>${fmtCOPShort(e.monto || 0)}</strong>`;
      return `<div class="quincena-mini-row"><span>${escHtml(e.descripcion)}${cuentaShort ? ' · <small>' + escHtml(cuentaShort) + '</small>' : ''}</span>${montoTxt}</div>`;
    }).join('') + (restantes > 0 ? `<div class="quincena-mini-row quincena-mini-more">+ ${restantes} más…</div>` : '');

    // Hero según estado. NH3 (2026-05-16): signo + tag FALTA/SOBRA en la
    // misma línea grande para que no se lea como positivo cuando hay déficit.
    // El emoji status arriba a la derecha no alcanza para alguien apurado.
    let bottomValue, bottomColor, tag, subLabel;
    if (est.estado === 'deficit') {
      bottomValue = -est.liquidoFinal;   // siempre positivo aquí; el signo va aparte
      bottomColor = '#ef4444';
      tag = 'FALTA';
      subLabel = 'para cubrir esta quincena';
    } else if (est.estado === 'ajustado') {
      bottomValue = est.liquidoFinal;
      bottomColor = '#f59e0b';
      tag = 'SOBRA';
      subLabel = 'margen ajustado';
    } else {
      bottomValue = est.liquidoFinal;
      bottomColor = '#10b981';
      tag = 'SOBRA';
      subLabel = 'para gasto extra';
    }

    const signo = est.estado === 'deficit' ? '−' : '+';
    const valorPrincipal = `${signo}${fmtCOP(Math.abs(bottomValue))}`;
    const topInline = topObligaciones.length > 0
      ? topObligaciones.map(e => `${escHtml(e.descripcion)} ${fmtCOPShort(e.monto || 0)}`).join(' · ')
        + (restantes > 0 ? ` · +${restantes} más` : '')
      : '';

    return `
      <div class="quincena-card quincena-card--click" data-quincena-idx="${idx}" style="border-left:4px solid ${config.border};background:${config.bg}">
        <div class="quincena-header">
          <span class="quincena-fechas">${fmtFechaCorta(dateToYMD(q.inicio_real))} → ${fmtFechaCorta(dateToYMD(q.fin_real))}</span>
          <span class="quincena-status">${config.label}</span>
        </div>
        ${atrasadasBadge}
        ${faltanteBadge}
        <div class="quincena-hero quincena-hero--${est.estado}" style="color:${bottomColor}">
          <span class="quincena-hero-value">${valorPrincipal}<span class="quincena-hero-tag">${tag}</span></span>
          <span class="quincena-hero-label">${subLabel}</span>
        </div>
        <div class="quincena-breakdown">
          <div><span>Inicio</span><strong>${fmtCOPShort(est.liquidoInicial)}</strong></div>
          <div><span>Ingresos</span><strong style="color:#10b981">+${fmtCOPShort(est.ingresos)}</strong></div>
          <div><span>Obligaciones</span><strong style="color:#f59e0b">−${fmtCOPShort(est.obligaciones)}</strong></div>
          ${est.buffer > 0 ? `<div><span>Buffer</span><strong style="color:#14b8a6">−${fmtCOPShort(est.buffer)}</strong></div>` : '<div></div>'}
        </div>
        <div class="quincena-liq">→ Liquidez al final: <strong>${fmtCOP(est.liquidoFinal)}</strong></div>
        ${topInline ? `<div class="quincena-top-inline"><span class="quincena-top-label">Top:</span> ${topInline}</div>` : ''}
        <div class="quincena-cta">Click para ver plan completo →</div>
      </div>
    `;
  }).join('');

  grid.querySelectorAll('[data-quincena-idx]').forEach(card => {
    card.addEventListener('click', () => openQuincenaModal(parseInt(card.dataset.quincenaIdx, 10)));
  });
}

// ----------------------------------------------------------------------------
// Modal de detalle de una quincena
// ----------------------------------------------------------------------------

function openQuincenaModal(idx) {
  const est = STATE.quincenasEstado[idx];
  if (!est) return;
  const q = est.quincena;
  const fechas = `${fmtFechaCorta(dateToYMD(q.inicio_real))} → ${fmtFechaCorta(dateToYMD(q.fin_real))}`;

  const config = {
    comodo:   { label: '💚 Cómodo',   color: '#10b981' },
    ajustado: { label: '⚠ Ajustado', color: '#f59e0b' },
    deficit:  { label: '🚨 Déficit',  color: '#ef4444' },
  }[est.estado];

  // Entrada #68: sub-sección ATRASADAS al INICIO del modal (antes de cualquier
  // otra cosa) si la quincena contiene HOY. Las atrasadas pertenecen
  // conceptualmente a la quincena actual aunque hayan vencido en una previa.
  const hoyMs = Date.now();
  const contieneHoy = hoyMs >= q.inicio_real.getTime() && hoyMs <= q.fin_real.getTime() + 86400000;
  const atrasadasModal = contieneHoy ? getObligacionesAtrasadas() : [];
  let atrasadasHTML = '';
  if (atrasadasModal.length > 0) {
    const filas = atrasadasModal.map(o => {
      const hoyD = new Date(); hoyD.setHours(0, 0, 0, 0);
      const fecha = ymdToDate(o.fecha_limite);
      const diasAtras = Math.max(1, Math.ceil((hoyD - fecha) / (1000 * 60 * 60 * 24)));
      const cuentaShort = (CUENTAS_BY_ID[o.cuenta_origen] && CUENTAS_BY_ID[o.cuenta_origen].short) || '';
      const monto = o.faltante > 0 ? o.faltante : o.monto_total;
      return `<li class="qm-atrasada-row" data-qm-atrasada-id="${o.id}">
        <span>
          ${o.icono || '📌'} <strong>${escHtml(o.descripcion)}</strong>
          ${cuentaShort ? `<small>desde ${escHtml(cuentaShort)}</small>` : ''}
          <small class="qm-atrasada-fecha">vencía ${fmtFechaCorta(o.fecha_limite)} · hace ${diasAtras} día${diasAtras === 1 ? '' : 's'}</small>
        </span>
        <strong style="color:#dc2626">${fmtCOP(monto)}</strong>
      </li>`;
    }).join('');
    atrasadasHTML = `
      <div class="qm-section qm-section--atrasadas">
        <h4 class="qm-atrasadas-h">Atrasadas (${atrasadasModal.length})</h4>
        <p class="qm-atrasadas-sub">Vencieron y no las marcaste como pagadas. Toca cada una para gestionarla.</p>
        <ul class="qm-list qm-list--atrasadas">${filas}</ul>
      </div>
    `;
  }

  // Listado de ingresos
  const ingresosHTML = est.listaIngresos.length
    ? '<ul class="qm-list">' + est.listaIngresos.map(e => {
        const cuentaShort = (CUENTAS_BY_ID[e.cuenta_destino] && CUENTAS_BY_ID[e.cuenta_destino].short) || '';
        return `<li><span>${fmtFechaCorta(e.fecha)} · <strong>${escHtml(e.descripcion)}</strong> ${cuentaShort ? '→ ' + escHtml(cuentaShort) : ''}</span><strong style="color:#10b981">+${fmtCOP(e.monto || 0)}</strong></li>`;
      }).join('') + '</ul>'
    : '<p style="color:var(--text-tertiary);font-size:var(--fs-sm)">Sin ingresos esperados en esta quincena.</p>';

  // Listado de obligaciones agrupadas por tipo
  const tipoOrden = { pago_tc: 0, ejecucion_fondo: 1, compra_planeada: 2, gasto_recurrente: 3, aporte_fondo: 4 };
  const obligOrdenadas = est.listaObligaciones.slice().sort((a, b) =>
    (tipoOrden[a.tipo] ?? 9) - (tipoOrden[b.tipo] ?? 9) || (b.monto || 0) - (a.monto || 0)
  );
  const obligacionesHTML = obligOrdenadas.length
    ? '<ul class="qm-list">' + obligOrdenadas.map(e => {
        const tipo = {
          pago_tc: '💳 Pago TC',
          ejecucion_fondo: '🛒 Ejecución fondo',
          compra_planeada: '🛍 Compra',
          gasto_recurrente: '📌 Recurrente',
          aporte_fondo: '💰 Aporte fondo',
        }[e.tipo] || e.tipo;
        const cuentaShort = (CUENTAS_BY_ID[e.cuenta_origen] && CUENTAS_BY_ID[e.cuenta_origen].short) || '';
        const destShort = (CUENTAS_BY_ID[e.cuenta_destino] && CUENTAS_BY_ID[e.cuenta_destino].short) || '';
        // A3 render: mostrar faltante + nota "(parcial: pagado X de Y)" si aplica.
        const mp = (e.meta && e.meta.montoPagado) || 0;
        const faltante = Math.max(0, (e.monto || 0) - mp);
        const montoBlock = mp > 0
          ? `<strong style="color:#ef4444">−${fmtCOP(faltante)}</strong> <small style="color:var(--text-tertiary);font-weight:400">de ${fmtCOPShort(e.monto || 0)} · pagado ${fmtCOPShort(mp)}</small>`
          : `<strong style="color:#ef4444">−${fmtCOP(e.monto || 0)}</strong>`;
        return `<li><span>${fmtFechaCorta(e.fecha)} · ${tipo} · <strong>${escHtml(e.descripcion)}</strong>${cuentaShort ? ' <small>desde ' + escHtml(cuentaShort) + '</small>' : ''}${destShort && e.tipo === 'pago_tc' ? ' <small>→ ' + escHtml(destShort) + '</small>' : ''}</span>${montoBlock}</li>`;
      }).join('') + '</ul>'
    : '<p style="color:var(--text-tertiary);font-size:var(--fs-sm)">Sin obligaciones en esta quincena.</p>';

  // Buffer detallado
  let bufferHTML = '';
  if (est.listaBuffer.length > 0) {
    bufferHTML = '<ul class="qm-list">' + est.listaBuffer.map(e => {
      const desglose = e.meta && e.meta.desglose;
      const cats = desglose ? Object.keys(desglose).join(', ') : '';
      return `<li><span>${fmtFechaCorta(e.fecha)} · Gasto discrecional${cats ? ' (' + cats + ')' : ''}</span><strong style="color:#14b8a6">−${fmtCOP(e.monto || 0)}</strong></li>`;
    }).join('') + '</ul>';
  }

  // Banner de FALTANTES dentro de esta quincena: eventos que el motor no pudo
  // cubrir con la liquidez disponible. Se calcula desde STATE.calData.eventos
  // filtrado por el rango de fechas de la quincena.
  let faltantesHTML = '';
  if (STATE.calData && STATE.calData.eventos) {
    const inicioMs = est.quincena.inicio_real.getTime();
    const finMs = est.quincena.fin_real.getTime();
    const faltantesQ = STATE.calData.eventos.filter(e =>
      e.meta && e.meta.faltante > 0 &&
      e.timestamp >= inicioMs && e.timestamp <= finMs + 86400000
    );
    if (faltantesQ.length > 0) {
      const totalFaltante = faltantesQ.reduce((s, e) => s + e.meta.faltante, 0);
      faltantesHTML = `
        <div class="qm-faltantes-banner">
          <div class="qm-faltantes-head">
            <span class="qm-faltantes-icon">⚠</span>
            <div>
              <strong>Faltan ${fmtCOP(totalFaltante)} de liquidez en esta quincena</strong>
              <div class="qm-faltantes-sub">El motor no pudo cubrir ${faltantesQ.length} ${faltantesQ.length === 1 ? 'evento' : 'eventos'} con las cuentas líquidas (BC + Nu Ahorros + Efectivo + Cajita Salidas)</div>
            </div>
          </div>
          <ul class="qm-faltantes-list">
            ${faltantesQ.map(e => {
              const tipoLabel = {
                pago_tc: '💳 Pago TC',
                buffer_presupuesto: '📊 Buffer presupuestal',
                gasto_recurrente: '📌 Gasto recurrente',
                compra_planeada: '🛍 Compra planeada',
                ejecucion_fondo: '🛒 Ejecución de fondo',
                aporte_fondo: '💰 Aporte a fondo',
              }[e.tipo] || e.tipo;
              return `<li>
                <span>${fmtFechaCorta(e.fecha)} · ${tipoLabel} · <strong>${escHtml(e.descripcion || '')}</strong></span>
                <span class="qm-faltantes-detalle">
                  <small>Pidió ${fmtCOPShort(e.monto)} · solo había ${fmtCOPShort(e.meta.consumido || 0)}</small>
                  <strong style="color:#ef4444">Falta ${fmtCOP(e.meta.faltante)}</strong>
                </span>
              </li>`;
            }).join('')}
          </ul>
          <div class="qm-faltantes-sugerencia">
            <strong>Sugerencia:</strong> transfiere desde <strong>Cajita Ahorro</strong> (${fmtCOPShort(balanceByCuenta()['banco_b_cajita_ahorro'] || 0)} disponibles) o reduce gasto discrecional.
          </div>
        </div>
      `;
    }
  }

  // Plan de cobertura SOLO si hay déficit REAL (liquidoFinal < 0)
  let coberturaHTML = '';
  if (est.liquidoFinal < 0) {
    const sugs = planCobertura(est);
    coberturaHTML = `
      <div class="qm-section qm-section--cobertura">
        <h4>🛠 Plan para cubrir el déficit de ${fmtCOP(-est.liquidoFinal)}</h4>
        ${sugs.length > 0 ? sugs.map(s => `
          <div class="qm-cobertura-row">
            <div class="qm-cobertura-titulo">${s.icono} <strong>${escHtml(s.titulo)}</strong> (cubre ${fmtCOPShort(s.monto)})</div>
            <div class="qm-cobertura-detalle">${escHtml(s.detalle)}</div>
          </div>
        `).join('') : '<p style="font-size:var(--fs-sm);color:var(--text-secondary)">No hay sugerencias automáticas. Considera mover plata desde otras cuentas o usar TC.</p>'}
      </div>
    `;
  } else if (est.excedente < 0 && est.liquidoFinal >= 0) {
    // Caso: el flujo de la quincena es negativo (gastas más de lo que entra),
    // pero la liquidez previa lo cubre. Avisar al usuario para que sepa que
    // estás "consumiendo" del ahorro acumulado.
    coberturaHTML = `
      <div class="qm-section" style="background:rgba(245,158,11,.06);border-left:4px solid #f59e0b;padding:12px 14px;border-radius:6px">
        <h4 style="color:#b45309">⚠ Quincena consume saldo acumulado</h4>
        <p style="font-size:var(--fs-sm);color:var(--text-secondary);margin:0">
          Esta quincena gastas <strong>${fmtCOP(est.comprometido)}</strong> pero solo entran <strong>${fmtCOP(est.ingresos)}</strong>. La diferencia (<strong>${fmtCOP(-est.excedente)}</strong>) se cubre con la liquidez acumulada de quincenas anteriores. Al final quedan <strong>${fmtCOP(est.liquidoFinal)}</strong>.
        </p>
      </div>
    `;
  }

  // Saldos HOY (referencia) + inicio + final de la quincena
  const balancesHoy = balanceByCuenta();
  const liquidoHoy = CUENTAS_LIQUIDAS.reduce((s, c) => s + (balancesHoy[c] || 0), 0);
  const hoyYMD = dateToYMD(new Date());
  const inicioYMD = dateToYMD(est.quincena.inicio_real);
  const arrancaEnFuturo = inicioYMD > hoyYMD;
  const diasParaInicio = Math.max(0, Math.ceil((est.quincena.inicio_real - new Date(hoyYMD + 'T00:00:00')) / (1000 * 60 * 60 * 24)));

  // Eventos entre HOY y el inicio de la quincena (solo si la quincena es futura)
  let eventosPrevios = [];
  if (arrancaEnFuturo) {
    const hoyMs = new Date(hoyYMD + 'T00:00:00').getTime();
    const inicioMs = est.quincena.inicio_real.getTime();
    eventosPrevios = (STATE.quincenasEstado || []).reduce((acc, q) => acc, []); // placeholder
    // Mejor: usar el calendario completo del Plan
    const cal = buildEventCalendar(STATE.planHorizonteDias);
    eventosPrevios = cal.filter(e => e.timestamp >= hoyMs && e.timestamp < inicioMs);
  }

  // Comparativa de saldos por cuenta: HOY → inicio → final
  const cuentasLiquidasYCajitas = CUENTAS.filter(c =>
    c.naturaleza === 'activo' && c.activo !== false &&
    !c.asociada_a &&
    ((balancesHoy[c.id] || 0) > 1 || (est.saldosCuentasInicio[c.id] || 0) > 1 || (est.saldosCuentasFin[c.id] || 0) > 1)
  ).sort((a, b) => (est.saldosCuentasInicio[b.id] || 0) - (est.saldosCuentasInicio[a.id] || 0));

  const saldosHTML = `
    ${arrancaEnFuturo ? `
      <div class="qm-eventos-previos">
        <h5 style="margin:0 0 6px 0;font-size:var(--fs-sm);color:var(--text-secondary)">📍 De HOY (${fmtFechaCorta(hoyYMD)}) al inicio de esta quincena (${fmtFechaCorta(inicioYMD)}) pasan ${diasParaInicio} días, con estos eventos:</h5>
        ${eventosPrevios.length ? `<ul class="qm-list" style="font-size:var(--fs-xs)">${
          eventosPrevios.map(e => {
            const signo = (e.tipo === 'ingreso_recurrente') ? '+' : '−';
            const color = (e.tipo === 'ingreso_recurrente') ? '#10b981' : '#ef4444';
            return `<li><span>${fmtFechaCorta(e.fecha)} · ${escHtml(e.descripcion)}</span><strong style="color:${color}">${signo}${fmtCOP(e.monto || 0)}</strong></li>`;
          }).join('')
        }</ul>` : '<p style="font-size:var(--fs-xs);color:var(--text-tertiary)">Sin eventos previstos en ese rango.</p>'}
      </div>
    ` : ''}
    <table class="qm-saldos-table">
      <thead>
        <tr>
          <th>Cuenta</th>
          <th style="text-align:right">HOY (${fmtFechaCorta(hoyYMD)})</th>
          ${arrancaEnFuturo ? `<th style="text-align:right">Inicio quincena</th>` : ''}
          <th style="text-align:right">Final quincena</th>
          <th style="text-align:right">Δ vs hoy</th>
        </tr>
      </thead>
      <tbody>
        ${cuentasLiquidasYCajitas.map(c => {
          const hoy = balancesHoy[c.id] || 0;
          const ini = est.saldosCuentasInicio[c.id] || 0;
          const fin = est.saldosCuentasFin[c.id] || 0;
          const delta = fin - hoy;
          const color = delta > 0 ? '#10b981' : delta < 0 ? '#ef4444' : 'inherit';
          const sign = delta > 0 ? '+' : '';
          return `<tr>
            <td>${escHtml(c.short)}</td>
            <td style="text-align:right">${fmtCOP(hoy)}</td>
            ${arrancaEnFuturo ? `<td style="text-align:right">${fmtCOP(ini)}</td>` : ''}
            <td style="text-align:right">${fmtCOP(fin)}</td>
            <td style="text-align:right;color:${color}">${sign}${fmtCOP(delta)}</td>
          </tr>`;
        }).join('')}
        <tr style="font-weight:600;border-top:2px solid var(--border-color, #e2e8f0)">
          <td>TOTAL líquidas</td>
          <td style="text-align:right">${fmtCOP(liquidoHoy)}</td>
          ${arrancaEnFuturo ? `<td style="text-align:right">${fmtCOP(est.liquidoInicial)}</td>` : ''}
          <td style="text-align:right">${fmtCOP(est.liquidoFinal)}</td>
          <td style="text-align:right;color:${est.liquidoFinal - liquidoHoy >= 0 ? '#10b981' : '#ef4444'}">${est.liquidoFinal - liquidoHoy >= 0 ? '+' : ''}${fmtCOP(est.liquidoFinal - liquidoHoy)}</td>
        </tr>
      </tbody>
    </table>
    <p style="font-size:var(--fs-xs);color:var(--text-tertiary);margin-top:8px">
      <strong>TOTAL líquidas</strong> incluye solo: BC Ahorros + Nu Ahorros + Efectivo + Cajita Salidas. Las cajitas de fondos (ahorro, etc.) son activo pero no se cuentan como "liquidez disponible" para el plan.
    </p>`;

  document.getElementById('quincena-modal-title').textContent = `Quincena ${fechas}`;
  document.getElementById('quincena-modal-content').innerHTML = `
    <div class="qm-header" style="color:${config.color}">${config.label}</div>
    ${atrasadasHTML}
    ${faltantesHTML}
    <div class="qm-totales">
      <div class="qm-tot-row"><span>Liquidez al inicio</span><strong>${fmtCOP(est.liquidoInicial)}</strong></div>
      <div class="qm-tot-row"><span>+ Ingresos esperados</span><strong style="color:#10b981">${fmtCOP(est.ingresos)}</strong></div>
      <div class="qm-tot-row qm-tot-row--sub"><span>= Disponible total</span><strong>${fmtCOP(est.disponible)}</strong></div>
      <div class="qm-tot-row"><span>− Obligaciones</span><strong style="color:#ef4444">${fmtCOP(est.obligaciones)}</strong></div>
      ${est.buffer > 0 ? `<div class="qm-tot-row"><span>− Buffer presupuestal</span><strong style="color:#14b8a6">${fmtCOP(est.buffer)}</strong></div>` : ''}
      <div class="qm-tot-row qm-tot-row--total">
        <span>${est.liquidoFinal >= 0 ? 'Liquidez al final (sobra)' : 'Déficit real'}</span>
        <strong style="color:${est.liquidoFinal >= 0 ? '#10b981' : '#ef4444'}">${fmtCOP(est.liquidoFinal)}</strong>
      </div>
    </div>

    ${coberturaHTML}

    <div class="qm-section">
      <h4>Ingresos esperados (${est.listaIngresos.length})</h4>
      ${ingresosHTML}
    </div>

    <div class="qm-section">
      <h4>📋 Obligaciones (${est.listaObligaciones.length}) — total ${fmtCOP(est.obligaciones)}</h4>
      ${obligacionesHTML}
    </div>

    ${bufferHTML ? `<div class="qm-section">
      <h4>Buffer presupuestal — total ${fmtCOP(est.buffer)}</h4>
      ${bufferHTML}
    </div>` : ''}

    <div class="qm-section">
      <h4>🏦 Saldos por cuenta — comparativa inicio vs final de la quincena</h4>
      ${saldosHTML}
    </div>
  `;
  // Wire clicks de la sub-sección Atrasadas (entrada #68).
  document.querySelectorAll('[data-qm-atrasada-id]').forEach(row => {
    row.style.cursor = 'pointer';
    row.addEventListener('click', () => {
      const id = row.dataset.qmAtrasadaId;
      closeQuincenaModal();
      setTimeout(() => openObligacionModal(id), 120);
    });
  });
  document.getElementById('quincena-modal-backdrop').hidden = false;
}

function closeQuincenaModal() {
  document.getElementById('quincena-modal-backdrop').hidden = true;
}

// ----------------------------------------------------------------------------
// Render: Calendario de obligaciones e ingresos
// ----------------------------------------------------------------------------
// Reemplaza la doble lista "Obligaciones urgentes" + "Próximas obligaciones"
// por una vista mensual con chips compactos. Navegación entre meses con state
// local en STATE.calMesActual (Date apuntando al primer día del mes visible).
//
// Eventos mostrados:
//  - Obligaciones (todos los tipos de TIPOS_OBLIGACION, ya filtrados por buildObligaciones)
//  - Ingresos recurrentes (sacados directamente de eventos para mostrar el flujo)
//
// Color del chip:
//  - Ingreso → verde
//  - Obligación pagada / cancelada → gris
//  - Obligación atrasada → rojo
//  - Obligación urgente (≤14d) → naranja
//  - Obligación próxima → azul
function renderCalendarioObligaciones(eventos, obligaciones, sim, sugs) {
  // Inicializar mes actual si no está definido
  if (!STATE.calMesActual) {
    const h = new Date();
    STATE.calMesActual = new Date(h.getFullYear(), h.getMonth(), 1);
  }
  const mesRef = STATE.calMesActual;

  // Indexar eventos del mes visible por YMD
  const ingresosEvts = (eventos || []).filter(e => e.tipo === 'ingreso_recurrente');
  const obligacionesVisibles = (obligaciones || []).filter(o => o.estado !== 'cancelado'); // pagadas SÍ se muestran (grises)

  const itemsPorDia = {};  // YMD -> [{kind, label, monto, color, id?, descripcion}]

  // Ingresos
  ingresosEvts.forEach(ev => {
    const d = ymdToDate(ev.fecha);
    if (d.getFullYear() !== mesRef.getFullYear() || d.getMonth() !== mesRef.getMonth()) return;
    (itemsPorDia[ev.fecha] = itemsPorDia[ev.fecha] || []).push({
      kind: 'ingreso',
      icono: '💰',
      descripcion: ev.descripcion,
      monto: ev.monto || 0,
      color: '#10b981',
      bg: 'rgba(16,185,129,.12)',
      id: null,
      // Datos para el botón "Vincular con movimiento real" (feature 9 § 2026-05-28):
      // source_id viene de buildEventCalendar para tipo='ingreso_recurrente'.
      recId: ev.source_id || null,
      fechaEsperada: ev.fecha,
      ordenSort: 0,  // ingresos primero
    });
  });

  // Obligaciones (incluye pagadas)
  obligacionesVisibles.forEach(o => {
    const d = ymdToDate(o.fecha_limite);
    if (d.getFullYear() !== mesRef.getFullYear() || d.getMonth() !== mesRef.getMonth()) return;
    let color = '#3b82f6', bg = 'rgba(59,130,246,.12)';
    if (o.estado === 'pagado') { color = '#94a3b8'; bg = 'rgba(148,163,184,.18)'; }
    else {
      const u = urgenciaObligacion(o);
      if (u === 'atrasada') { color = '#ef4444'; bg = 'rgba(239,68,68,.14)'; }
      else if (u === 'urgente') { color = '#f59e0b'; bg = 'rgba(245,158,11,.14)'; }
    }
    if (o.estado === 'aplazado') { color = '#94a3b8'; bg = 'rgba(148,163,184,.18)'; }
    if (o.estado === 'parcial') { color = '#f59e0b'; bg = 'rgba(245,158,11,.14)'; }

    const iconoTipo = {
      pago_tc: '💳',
      ejecucion_fondo: '🛒',
      compra_planeada: '🛍',
      gasto_recurrente: '📌',
      aporte_fondo: '💰',
    }[o.tipo] || '·';

    (itemsPorDia[o.fecha_limite] = itemsPorDia[o.fecha_limite] || []).push({
      kind: 'obligacion',
      icono: iconoTipo,
      descripcion: o.descripcion,
      monto: o.monto_total || 0,
      // A3 render: si la obligación tiene parcial previo, el cal-chip/dia-evt-monto
      // mostrarán el FALTANTE en grande (no el bruto) — el usuario ve "qué me
      // queda", no "qué me cobraron originalmente".
      montoPagado: Number(o.monto_pagado) || 0,
      color,
      bg,
      id: o.id,
      estado: o.estado,
      ordenSort: 1,
    });
  });

  // Calcular grilla del mes (semanas comienzan en lunes)
  const primerDia = new Date(mesRef.getFullYear(), mesRef.getMonth(), 1);
  const ultDia = new Date(mesRef.getFullYear(), mesRef.getMonth() + 1, 0);
  // getDay(): 0=domingo..6=sábado. Convertir a lun=0..dom=6
  const offsetInicio = (primerDia.getDay() + 6) % 7;
  const totalDias = ultDia.getDate();
  const totalCeldas = Math.ceil((offsetInicio + totalDias) / 7) * 7;
  const hoyDate = new Date(); hoyDate.setHours(0,0,0,0);
  const hoyYMD = dateToYMD(hoyDate);

  // Resumen del mes
  let totalIngresos = 0, totalObligaciones = 0, totalPagado = 0, countPendientes = 0;
  Object.values(itemsPorDia).forEach(lista => {
    lista.forEach(it => {
      if (it.kind === 'ingreso') totalIngresos += it.monto;
      else {
        totalObligaciones += it.monto;
        if (it.estado === 'pagado') totalPagado += it.monto;
        else countPendientes++;
      }
    });
  });

  // Construir celdas — recolectamos también totales por día para detectar
  // días "pesados" (mucho gasto concentrado) y aplicar tinte sutil.
  const totalDiaSalida = {};
  Object.entries(itemsPorDia).forEach(([ymd, lista]) => {
    let s = 0;
    lista.forEach(it => { if (it.kind === 'obligacion' && it.estado !== 'pagado') s += it.monto; });
    totalDiaSalida[ymd] = s;
  });
  const UMBRAL_PESADO = 500000;  // día con >= $500k en obligaciones se considera "pesado"

  // Faltantes por día: agrupa eventos con meta.faltante > 0 por YMD para
  // mostrar indicador visual rojo en los días afectados.
  const faltantePorDia = {};
  (eventos || []).forEach(ev => {
    if (!ev.meta || !ev.meta.faltante || ev.meta.faltante <= 0) return;
    faltantePorDia[ev.fecha] = (faltantePorDia[ev.fecha] || 0) + ev.meta.faltante;
  });

  // a11y: nombre del mes para el aria-label de cada celda (todas comparten mes).
  const mesNombreCal = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'][mesRef.getMonth()];
  const celdas = [];
  for (let i = 0; i < totalCeldas; i++) {
    const diaNum = i - offsetInicio + 1;
    const inMonth = diaNum >= 1 && diaNum <= totalDias;
    if (!inMonth) {
      // Día fuera del mes
      const offsetDia = diaNum < 1 ? diaNum : diaNum - totalDias;
      const fechaOff = dateAdd(diaNum < 1 ? primerDia : ultDia, offsetDia);
      celdas.push(`<div class="cal-cell cal-off"><span class="cal-daynum">${fechaOff.getDate()}</span></div>`);
      continue;
    }
    const fecha = new Date(mesRef.getFullYear(), mesRef.getMonth(), diaNum);
    const ymd = dateToYMD(fecha);
    const items = (itemsPorDia[ymd] || []).slice().sort((a, b) => a.ordenSort - b.ordenSort || b.monto - a.monto);
    const isHoy = ymd === hoyYMD;
    const isPasado = fecha < hoyDate;
    const diaSemana = fecha.getDay(); // 0=domingo..6=sábado
    const isWeekend = diaSemana === 0 || diaSemana === 6;
    const tieneEventos = items.length > 0;
    const tieneIngreso = items.some(it => it.kind === 'ingreso');
    const esPesado = (totalDiaSalida[ymd] || 0) >= UMBRAL_PESADO;
    const faltanteDia = faltantePorDia[ymd] || 0;
    const tieneFaltante = faltanteDia > 0;

    // Construir chips: hasta 3, y si hay más mostrar "+N más". Los chips ya
    // NO son clickeables individualmente — todo el día es la zona clickeable
    // que abre el modal del día con detalle completo.
    const MAX_VISIBLES = 3;
    const visibles = items.slice(0, MAX_VISIBLES);
    const ocultos = items.length - visibles.length;
    const chipsHTML = visibles.map(it => {
      // A3 render: si la obligación está parcial, el chip muestra el faltante.
      // El title detallado sí muestra "X de Y · pagado Z" para hover.
      const faltante = (it.montoPagado > 0) ? Math.max(0, it.monto - it.montoPagado) : it.monto;
      const title = it.montoPagado > 0
        ? `${it.descripcion} · ${fmtCOP(faltante)} (falta) · pagado ${fmtCOP(it.montoPagado)} de ${fmtCOP(it.monto)}${it.estado ? ' · ' + it.estado : ''}`
        : `${it.descripcion} · ${fmtCOP(it.monto)}${it.estado ? ' · ' + it.estado : ''}`;
      const kindCls = it.kind === 'ingreso' ? 'cal-chip--ingreso' : 'cal-chip--obligacion';
      return `<div class="cal-chip ${kindCls}" style="--chip-color:${it.color};--chip-bg:${it.bg}" title="${escHtml(title)}">
        <span class="cal-chip-ico">${it.icono}</span><span class="cal-chip-monto">${fmtCOPShort(faltante)}</span>
      </div>`;
    }).join('');
    const extraHTML = ocultos > 0 ? `<div class="cal-chip-more">+${ocultos} más</div>` : '';

    const cellCls = ['cal-cell'];
    if (isHoy) cellCls.push('cal-today');
    if (isPasado) cellCls.push('cal-pasado');
    if (isWeekend) cellCls.push('cal-weekend');
    if (tieneEventos) cellCls.push('cal-has-events');
    if (tieneIngreso) cellCls.push('cal-has-ingreso');
    if (esPesado) cellCls.push('cal-pesado');
    if (tieneFaltante) cellCls.push('cal-has-faltante');
    // Todas las celdas dentro del mes son clickeables (incluso días vacíos:
    // abren el modal mostrando "Sin eventos" para feedback visual).
    cellCls.push('cal-cell-clickable');

    const hoyBadge = isHoy ? '<span class="cal-today-badge">HOY</span>' : '';
    const faltanteDot = tieneFaltante
      ? `<span class="cal-faltante-dot" title="Falta ${fmtCOP(faltanteDia)} para cubrir los eventos de este día">!</span>`
      : '';

    celdas.push(`
      <div class="${cellCls.join(' ')}" data-cal-ymd="${ymd}" role="button" tabindex="0" aria-label="${diaNum} de ${mesNombreCal}${isHoy ? ' (hoy)' : ''}, ${tieneEventos ? items.length + (items.length === 1 ? ' evento' : ' eventos') : 'sin eventos'}">
        <div class="cal-cell-head">
          <span class="cal-daynum">${diaNum}</span>
          ${hoyBadge}
          ${faltanteDot}
        </div>
        <div class="cal-chips">${chipsHTML}${extraHTML}</div>
      </div>
    `);
  }

  // Guardar para que openDiaModal reuse el mismo cálculo sin recomputar.
  STATE.calItemsPorDia = itemsPorDia;
  // Guardar faltantes por día para que openDiaModal pueda mostrar banner.
  STATE.calFaltantePorDia = faltantePorDia;

  // Render con animación de fade-in
  const cont = document.getElementById('calendario-obligaciones');
  if (cont) {
    cont.classList.remove('cal-anim-in');
    // forzar reflow para reiniciar la animación
    void cont.offsetWidth;
    cont.innerHTML = celdas.join('');
    cont.classList.add('cal-anim-in');
  }

  // Título del mes
  const meses = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];
  const titulo = document.getElementById('cal-titulo');
  if (titulo) titulo.textContent = `${meses[mesRef.getMonth()]} ${mesRef.getFullYear()}`;

  // Resumen del mes — 3 stat-cards en lugar de filas
  const resumen = document.getElementById('cal-resumen');
  if (resumen) {
    const neto = totalIngresos - (totalObligaciones - totalPagado);
    const netoClass = neto >= 0 ? 'cal-stat--positivo' : 'cal-stat--negativo';
    resumen.innerHTML = `
      <div class="cal-stat cal-stat--ingreso">
        <div class="cal-stat-ico">💰</div>
        <div class="cal-stat-body">
          <div class="cal-stat-label">Ingresos esperados</div>
          <div class="cal-stat-valor">${fmtCOP(totalIngresos)}</div>
        </div>
      </div>
      <div class="cal-stat cal-stat--gasto">
        <div class="cal-stat-ico">📌</div>
        <div class="cal-stat-body">
          <div class="cal-stat-label">Obligaciones · <span style="opacity:.7">${countPendientes} pendientes${totalPagado > 0 ? `, ${fmtCOPShort(totalPagado)} pagado` : ''}</span></div>
          <div class="cal-stat-valor">${fmtCOP(totalObligaciones)}</div>
        </div>
      </div>
      <div class="cal-stat ${netoClass}">
        <div class="cal-stat-ico">${neto >= 0 ? '📈' : '📉'}</div>
        <div class="cal-stat-body">
          <div class="cal-stat-label">Neto del mes</div>
          <div class="cal-stat-valor">${fmtCOP(neto)}</div>
        </div>
      </div>
    `;
  }

  // Wire click en celda del día → abrir modal del día con detalle completo.
  // Las celdas fuera del mes (cal-off) no abren modal (pointer-events:none en CSS).
  if (cont) {
    cont.querySelectorAll('.cal-cell-clickable').forEach(cell => {
      const ymd = cell.dataset.calYmd;
      if (!ymd) return;
      cell.addEventListener('click', () => openDiaModal(ymd));
      cell.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openDiaModal(ymd);
        }
      });
    });
  }
}

// ----------------------------------------------------------------------------
// Modal de día: lista detallada de eventos de un día específico
// ----------------------------------------------------------------------------
function openDiaModal(ymd) {
  const items = (STATE.calItemsPorDia && STATE.calItemsPorDia[ymd]) || [];
  const fecha = ymdToDate(ymd);
  const hoy = new Date(); hoy.setHours(0,0,0,0);
  const diasDelta = Math.ceil((fecha - hoy) / (1000 * 60 * 60 * 24));
  const diasLabel = diasDelta === 0 ? 'hoy'
    : diasDelta > 0 ? `en ${diasDelta} día${diasDelta === 1 ? '' : 's'}`
    : `hace ${-diasDelta} día${diasDelta === -1 ? '' : 's'}`;

  const diasSemana = ['Domingo','Lunes','Martes','Miércoles','Jueves','Viernes','Sábado'];
  const meses = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  const tituloFecha = `${diasSemana[fecha.getDay()]} ${fecha.getDate()} de ${meses[fecha.getMonth()]} ${fecha.getFullYear()}`;

  // Resumen del día
  let ingresoTotal = 0, gastoTotal = 0, pagadoTotal = 0;
  items.forEach(it => {
    if (it.kind === 'ingreso') ingresoTotal += it.monto;
    else {
      gastoTotal += it.monto;
      if (it.estado === 'pagado') pagadoTotal += it.monto;
    }
  });
  const netoDia = ingresoTotal - (gastoTotal - pagadoTotal);

  // Set título
  const title = document.getElementById('dia-modal-title');
  if (title) title.innerHTML = `📅 ${tituloFecha} <small style="font-weight:400;opacity:.65;font-size:var(--fs-sm)">· ${diasLabel}</small>`;

  // Construir contenido
  const cont = document.getElementById('dia-modal-content');
  if (!cont) return;

  if (items.length === 0) {
    cont.innerHTML = `<div class="dia-empty">
      <div class="dia-empty-ico">🌤️</div>
      <p>Sin eventos programados para este día.</p>
    </div>`;
    document.getElementById('dia-modal-backdrop').hidden = false;
    return;
  }

  // Resumen header
  const resumenHTML = `
    <div class="dia-resumen">
      ${ingresoTotal > 0 ? `<div class="dia-resumen-item dia-resumen--ingreso"><span>💰 Ingresos</span><strong>${fmtCOP(ingresoTotal)}</strong></div>` : ''}
      ${gastoTotal > 0 ? `<div class="dia-resumen-item dia-resumen--gasto"><span>📌 Obligaciones${pagadoTotal > 0 ? ` <small>(${fmtCOP(pagadoTotal)} ya pagado)</small>` : ''}</span><strong>${fmtCOP(gastoTotal)}</strong></div>` : ''}
      ${(ingresoTotal > 0 && gastoTotal > 0) ? `<div class="dia-resumen-item dia-resumen--neto"><span>= Neto del día</span><strong style="color:${netoDia >= 0 ? '#059669' : '#dc2626'}">${fmtCOP(netoDia)}</strong></div>` : ''}
    </div>
  `;

  // Banner de faltante: si el motor no pudo cubrir algún evento de este día.
  // Toma los datos cacheados en STATE (poblados por renderCalendarioObligaciones)
  // y filtra los eventos del calendario con meta.faltante > 0 en este YMD.
  let faltanteBannerHTML = '';
  const faltanteDia = (STATE.calFaltantePorDia || {})[ymd] || 0;
  if (faltanteDia > 0 && STATE.calData && STATE.calData.eventos) {
    const eventosFalt = STATE.calData.eventos.filter(e => e.fecha === ymd && e.meta && e.meta.faltante > 0);
    const cajitaAhorro = (balanceByCuenta()['banco_b_cajita_ahorro']) || 0;
    faltanteBannerHTML = `
      <div class="dia-faltante-banner">
        <div class="dia-faltante-head">
          <span class="dia-faltante-icon">⚠</span>
          <div>
            <strong>Faltan ${fmtCOP(faltanteDia)} de liquidez para los eventos de este día</strong>
            <div class="dia-faltante-sub">El motor no pudo cubrir ${eventosFalt.length} ${eventosFalt.length === 1 ? 'evento' : 'eventos'} con las cuentas disponibles.</div>
          </div>
        </div>
        <ul class="dia-faltante-list">
          ${eventosFalt.map(e => `<li>
            <span>${escHtml(e.descripcion || e.tipo)}</span>
            <span class="dia-faltante-monto">Pidió ${fmtCOPShort(e.monto)} · falta <strong style="color:#dc2626">${fmtCOP(e.meta.faltante)}</strong></span>
          </li>`).join('')}
        </ul>
        <div class="dia-faltante-sugerencia">
          💡 Sugerencia: transfiere desde <strong>Cajita Ahorro</strong> (${fmtCOPShort(cajitaAhorro)} disponibles) o reduce gasto discrecional.
        </div>
      </div>
    `;
  }

  // Lista de eventos
  const tipoLabel = {
    pago_tc: 'Pago Tarjeta de Crédito',
    ejecucion_fondo: 'Ejecución de fondo',
    compra_planeada: 'Compra planeada',
    gasto_recurrente: 'Gasto recurrente',
    aporte_fondo: 'Aporte a fondo',
  };
  const estadoBadgeMap = {
    pendiente: { label: 'Pendiente', color: '#3b82f6' },
    parcial:   { label: 'Parcial',   color: '#f59e0b' },
    aplazado:  { label: 'Aplazado',  color: '#94a3b8' },
    pagado:    { label: 'Pagado',    color: '#10b981' },
    cancelado: { label: 'Cancelado', color: '#94a3b8' },
  };

  const itemsHTML = items.slice().sort((a, b) => a.ordenSort - b.ordenSort || b.monto - a.monto).map(it => {
    const isObl = it.kind === 'obligacion';
    const obl = isObl ? (STATE.obligacionesVigentes || []).find(o => o.id === it.id) : null;
    const labelTipo = isObl
      ? (tipoLabel[obl ? obl.tipo : ''] || 'Obligación')
      : 'Ingreso recurrente';
    const cuenta = obl
      ? (CUENTAS_BY_ID[obl.cuenta_origen] && CUENTAS_BY_ID[obl.cuenta_origen].short) || obl.cuenta_origen
      : '';
    const cuentaDestino = obl && obl.cuenta_destino
      ? (CUENTAS_BY_ID[obl.cuenta_destino] && CUENTAS_BY_ID[obl.cuenta_destino].short) || obl.cuenta_destino
      : '';
    const categoria = obl && obl.categoria
      ? `${obl.categoria}${obl.subcategoria ? ' / ' + obl.subcategoria : ''}`
      : '';
    const badge = obl ? estadoBadgeMap[obl.estado] : null;
    const badgeHTML = badge
      ? `<span class="dia-evt-badge" style="background:${badge.color}22;color:${badge.color}">${badge.label}</span>`
      : `<span class="dia-evt-badge" style="background:rgba(16,185,129,.15);color:#059669">Esperado</span>`;
    const parcialInfo = obl && obl.monto_pagado > 0
      ? `<div class="dia-evt-meta-row"><span>Ya pagado</span><strong>${fmtCOP(obl.monto_pagado)}</strong></div><div class="dia-evt-meta-row"><span>Falta</span><strong>${fmtCOP(obl.faltante)}</strong></div>`
      : '';
    const notasHTML = obl && obl.notas
      ? `<div class="dia-evt-notas">📝 ${escHtml(obl.notas)}</div>`
      : '';
    const clickable = isObl ? 'dia-evt--clickable' : '';
    const clickAttr = isObl ? `data-evt-obl-id="${it.id}"` : '';
    const cuentaInfo = isObl
      ? (cuenta ? `<div class="dia-evt-meta-row"><span>Desde</span><strong>${escHtml(cuenta)}</strong></div>` : '')
      : (cuentaDestino ? `<div class="dia-evt-meta-row"><span>A</span><strong>${escHtml(cuentaDestino)}</strong></div>` : '');
    const cuentaDestinoTC = isObl && obl && obl.tipo === 'pago_tc' && obl.cuenta_destino
      ? `<div class="dia-evt-meta-row"><span>Hacia</span><strong>${escHtml(cuentaDestino)}</strong></div>`
      : '';

    // Feature 9 (§26 sesión 2026-05-28): botón "Vincular con movimiento real"
    // para ingresos recurrentes esperados (futuros o de hoy). Resuelve el caso
    // de la nómina anticipada por el banco (esperada el 30 pero entró el 28).
    const hoyYMD = dateToYMD(new Date());
    const esEsperadoFuturoOHoy = !isObl && it.kind === 'ingreso' && it.recId
      && it.fechaEsperada && it.fechaEsperada >= hoyYMD;
    const btnVincularHTML = esEsperadoFuturoOHoy
      ? `<button type="button" class="dia-evt-vincular-btn" data-vincular-rec-id="${escHtml(it.recId)}" data-vincular-fecha="${escHtml(it.fechaEsperada)}">🔗 Vincular con movimiento real</button>`
      : '';

    return `
      <div class="dia-evt ${clickable}" ${clickAttr} style="border-left:4px solid ${it.color};background:${it.bg}">
        <div class="dia-evt-head">
          <div class="dia-evt-titulo">
            <span class="dia-evt-ico">${it.icono}</span>
            <div class="dia-evt-titulo-text">
              <div class="dia-evt-desc">${escHtml(it.descripcion)}</div>
              <div class="dia-evt-tipo">${escHtml(labelTipo)}</div>
            </div>
          </div>
          <div class="dia-evt-monto-wrap">
            ${it.montoPagado > 0
              ? `<div class="dia-evt-monto" style="color:${it.color}">${fmtCOP(Math.max(0, it.monto - it.montoPagado))}</div>
                 <div class="dia-evt-monto-sub">de ${fmtCOP(it.monto)} · pagado ${fmtCOP(it.montoPagado)}</div>`
              : `<div class="dia-evt-monto" style="color:${it.color}">${fmtCOP(it.monto)}</div>`}
            ${badgeHTML}
          </div>
        </div>
        <div class="dia-evt-meta">
          ${cuentaInfo}
          ${cuentaDestinoTC}
          ${categoria ? `<div class="dia-evt-meta-row"><span>Categoría</span><strong>${escHtml(categoria)}</strong></div>` : ''}
          ${parcialInfo}
        </div>
        ${notasHTML}
        ${btnVincularHTML}
        ${isObl ? '<div class="dia-evt-hint">Click para gestionar →</div>' : ''}
      </div>
    `;
  }).join('');

  cont.innerHTML = faltanteBannerHTML + resumenHTML + `<div class="dia-eventos-lista">${itemsHTML}</div>`;

  // Wire click en eventos clickeables → modal de obligación
  cont.querySelectorAll('[data-evt-obl-id]').forEach(card => {
    card.addEventListener('click', () => {
      closeDiaModal();
      // pequeño delay para que el transition no se vea atropellada
      setTimeout(() => openObligacionModal(card.dataset.evtOblId), 80);
    });
  });

  // Feature 9: botón "Vincular con movimiento real" en ingresos recurrentes.
  // CAPTURE phase + stopPropagation porque la card es kind='ingreso' (no
  // clickable) pero por defensa por si en futuro lo es.
  cont.querySelectorAll('[data-vincular-rec-id]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const recId = btn.dataset.vincularRecId;
      const fechaEsperada = btn.dataset.vincularFecha;
      closeDiaModal();
      setTimeout(() => openVincularRecurrenteModal(recId, fechaEsperada), 80);
    }, true);
  });

  document.getElementById('dia-modal-backdrop').hidden = false;
}

function closeDiaModal() {
  const bd = document.getElementById('dia-modal-backdrop');
  if (bd) bd.hidden = true;
}

// ============================================================================
// FEATURE 9 (§26 sesión 2026-05-28): Vincular ocurrencia recurrente con mov real
// ----------------------------------------------------------------------------
// Caso de uso: nómina esperada el 30 pero entró el 28 (banco la anticipó por
// fin de semana). El user toca "Vincular con movimiento real" → modal lista
// los movs candidatos del mismo tipo+cuenta en ventana ±7d → user selecciona
// uno → POST link_mov_to_recurrente guarda nota
// `link_recurrente:<rec_id>:<fecha_esperada>` en el mov → recurrenteYaAplicado
// detecta esa nota y suprime el evento del calendario.
// ============================================================================

let _vincularRecState = null;  // { recId, fechaEsperada, candidatos, selected }

function openVincularRecurrenteModal(recId, fechaEsperada) {
  const rec = (STATE.recurrentes || []).find(r => String(r.id) === String(recId));
  if (!rec) { toast('Recurrente no encontrada', 'error'); return; }
  const base = ymdToDate(fechaEsperada);
  const minTs = dateAdd(base, -7).getTime();
  const maxTs = dateAdd(base, 7).getTime() + (24 * 60 * 60 * 1000 - 1);

  // Candidatos: mismo tipo (ingreso/gasto), misma cuenta (origen o destino
  // según tipo), fecha dentro de ±7 días, NO ya vinculado al MISMO rec en
  // esta misma fecha esperada (idempotente). Otros vínculos a otras fechas
  // del mismo rec sí los muestra (raro pero posible si el banco paga 2 en
  // un mismo periodo).
  const tagYa = 'link_recurrente:' + String(rec.id) + ':' + String(fechaEsperada);
  const candidatos = (STATE.movimientos || []).filter(m => {
    if (m.tipo !== rec.tipo) return false;
    const cuentaMov = rec.tipo === 'ingreso' ? m.cuenta_destino : m.cuenta_origen;
    if (cuentaMov !== rec.cuenta) return false;
    const ts = m.timestamp || (m.fecha instanceof Date ? m.fecha.getTime() : 0);
    if (ts < minTs || ts > maxTs) return false;
    if (String(m.notas || '').indexOf(tagYa) >= 0) return false;
    return true;
  }).sort((a, b) => {
    // Prioridad: cercanía a la fecha esperada (anticipados y atrasados intercalados)
    const da = Math.abs((a.timestamp || 0) - base.getTime());
    const db = Math.abs((b.timestamp || 0) - base.getTime());
    return da - db;
  });

  _vincularRecState = { rec, fechaEsperada, candidatos, selected: candidatos[0] ? candidatos[0].id : null };

  const titleEl = document.getElementById('vincular-rec-modal-title');
  const introEl = document.getElementById('vincular-rec-modal-intro');
  const listEl  = document.getElementById('vincular-rec-modal-list');
  const statusEl = document.getElementById('vincular-rec-modal-status');
  const btnConfirm = document.getElementById('vincular-rec-confirm');

  if (!titleEl || !listEl) {
    toast('Modal de vinculación no encontrado en el HTML', 'error');
    return;
  }

  const cuentaShort = (CUENTAS_BY_ID[rec.cuenta] && CUENTAS_BY_ID[rec.cuenta].short) || rec.cuenta;
  titleEl.textContent = `🔗 Vincular ${rec.descripcion}`;
  introEl.innerHTML = `Esperaba <strong>${fmtCOP(rec.monto)}</strong> en <strong>${escHtml(cuentaShort)}</strong> para el <strong>${escHtml(fechaEsperada)}</strong>. Selecciona el movimiento real que cubre esta ocurrencia (ventana de ±7 días).`;
  statusEl.textContent = '';
  statusEl.className = 'modal-status';

  if (candidatos.length === 0) {
    listEl.innerHTML = `<div class="vincular-rec-empty">⚠ No hay movimientos del mismo tipo (${escHtml(rec.tipo)}) en la cuenta ${escHtml(cuentaShort)} dentro de ±7 días de ${escHtml(fechaEsperada)}. Si la nómina entró fuera de esa ventana, registra el mov manualmente o ajusta el rango.</div>`;
    btnConfirm.disabled = true;
  } else {
    listEl.innerHTML = candidatos.map(m => {
      const ymd = m.fechaStr || (m.fecha instanceof Date ? dateToYMD(m.fecha) : '');
      const deltaDias = Math.round((m.timestamp - base.getTime()) / (1000 * 60 * 60 * 24));
      const deltaLbl = deltaDias === 0 ? 'misma fecha' : deltaDias > 0 ? `+${deltaDias}d` : `${deltaDias}d`;
      const merch = m.merchant || m.descripcion || '(sin nombre)';
      const checked = (m.id === _vincularRecState.selected) ? 'checked' : '';
      return `
        <label class="vincular-rec-item">
          <input type="radio" name="vincular-rec-mov" value="${escHtml(m.id)}" ${checked}>
          <div class="vincular-rec-item-body">
            <div class="vincular-rec-item-head">
              <strong>${fmtCOP(m.monto)}</strong>
              <span class="vincular-rec-item-fecha">${escHtml(ymd)} · <small>${deltaLbl}</small></span>
            </div>
            <div class="vincular-rec-item-desc">${escHtml(merch)}</div>
          </div>
        </label>
      `;
    }).join('');
    btnConfirm.disabled = false;
    listEl.querySelectorAll('input[name="vincular-rec-mov"]').forEach(r => {
      r.addEventListener('change', e => {
        _vincularRecState.selected = e.target.value;
      });
    });
  }

  document.getElementById('vincular-rec-modal-backdrop').hidden = false;
}

function closeVincularRecurrenteModal() {
  const bd = document.getElementById('vincular-rec-modal-backdrop');
  if (bd) bd.hidden = true;
  _vincularRecState = null;
}

async function confirmarVincularRecurrente() {
  const state = _vincularRecState;
  if (!state || !state.selected) return;
  const statusEl = document.getElementById('vincular-rec-modal-status');
  const btnConfirm = document.getElementById('vincular-rec-confirm');
  statusEl.textContent = 'Vinculando…';
  statusEl.className = 'modal-status';
  btnConfirm.disabled = true;

  let r = {};
  try {
    // Patrón canónico (ver confirmarAsociarReembolso): apiPost retorna
    // el Response; hay que hacer .json() para obtener el body parseado.
    const res = await apiPost('link_mov_to_recurrente', {
      movimiento_id: state.selected,
      recurrente_id: state.rec.id,
      fecha_esperada: state.fechaEsperada,
    });
    r = await res.json();
  } catch (e) {
    statusEl.textContent = `Error de red: ${e.message || e}`;
    statusEl.className = 'modal-status error';
    btnConfirm.disabled = false;
    return;
  }

  if (!r.ok) {
    statusEl.textContent = `Error: ${r.error || 'no se pudo vincular'}`;
    statusEl.className = 'modal-status error';
    btnConfirm.disabled = false;
    return;
  }

  // Optimistic update: agregar la nota localmente al mov para que
  // recurrenteYaAplicado() detecte el vínculo sin esperar a loadMovimientos.
  const mov = STATE.movimientos.find(m => m.id === state.selected);
  if (mov) {
    const tag = `link_recurrente:${state.rec.id}:${state.fechaEsperada}`;
    const notasActuales = String(mov.notas || '');
    if (notasActuales.indexOf(tag) < 0) {
      mov.notas = notasActuales ? `${notasActuales},${tag}` : tag;
    }
  }

  toast(r.already
    ? `✓ Ya estaba vinculado (idempotente)`
    : `✓ Vinculado con ${state.rec.descripcion}`);
  closeVincularRecurrenteModal();
  applyFilters();  // re-render del calendario (que ahora suprime la ocurrencia esperada)

  // Refresco diferido contra el Sheet real (igual que otros flujos)
  setTimeout(async () => {
    try {
      await loadMovimientos();
      applyFilters();
    } catch (_) { /* silent */ }
  }, 5000);
}

// ----------------------------------------------------------------------------
// Render: Sugerencias del motor
// ----------------------------------------------------------------------------
function renderSugerencias(sugs, alertas, faltantes) {
  const card = document.getElementById('plan-sugerencias-card');
  const cont = document.getElementById('plan-sugerencias');
  const list = [];

  sugs.forEach(s => {
    if (s.nivel === 'ok') return;
    list.push({
      icono: s.nivel === 'alert' ? '🚨' : '⚠',
      texto: `<strong>${escHtml(s.tcShort)}</strong>: ${escHtml(s.mensaje)}`,
    });
  });

  // Faltantes de liquidez: el motor no pudo cubrir un gasto/pago proyectado.
  // Se muestra de PRIMERO porque es lo más accionable: te dice exactamente
  // qué día y de cuánto y sugiere de dónde sacar la plata.
  (faltantes || []).forEach(f => {
    const tipoLabel = {
      pago_tc: 'Pago de TC',
      buffer_presupuesto: 'Buffer presupuestal',
      gasto_recurrente: 'Gasto recurrente',
      compra_planeada: 'Compra planeada',
      ejecucion_fondo: 'Ejecución de fondo',
      aporte_fondo: 'Aporte a fondo',
    }[f.tipo] || f.tipo;
    list.unshift({
      icono: '⚠',
      texto: `<strong>${fmtFechaCorta(f.fecha)}</strong> · ${tipoLabel} <strong>${fmtCOP(f.monto_pedido)}</strong> no cabe en liquidez. Falta <strong style="color:#ef4444">${fmtCOP(f.faltante)}</strong>. Sugerencia: transfiere desde <strong>Cajita Ahorro</strong> o reduce gasto discrecional.`,
    });
  });

  alertas.forEach(a => {
    if (a.fecha != null) {
      list.push({
        icono: '🚨',
        texto: `<strong>${fmtFechaCorta(a.fecha)}</strong>: saldo líquido proyectado <strong>${fmtCOP(a.liquidez)}</strong> (negativo)`,
      });
    } else if (a.desde && a.hasta) {
      list.push({
        icono: '⚠',
        texto: `Liquidez bajo buffer ($200k) entre <strong>${fmtFechaCorta(a.desde)}</strong> y <strong>${fmtFechaCorta(a.hasta)}</strong>`,
      });
    }
  });

  if (!list.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  cont.innerHTML = list.map(s => `<div class="plan-sug-row">${s.icono} ${s.texto}</div>`).join('');
}

function renderTCSuggestions(sugs) {
  const cont = document.getElementById('plan-tc-suggestions');
  if (!cont) return; // elemento ya no existe en HTML; las sugerencias TC ahora viven en obligaciones cards
  if (!sugs.length) {
    cont.innerHTML = `<p style="color:var(--text-tertiary);text-align:center;padding:16px">No hay TCs configuradas con dia_corte / dia_pago. Click "Recurrentes" arriba para configurarlos.</p>`;
    return;
  }
  cont.innerHTML = sugs.map(s => {
    const colorBg = s.nivel === 'ok' ? 'rgba(16,185,129,.08)' : s.nivel === 'warn' ? 'rgba(245,158,11,.10)' : 'rgba(239,68,68,.10)';
    const colorBorder = s.nivel === 'ok' ? '#10b981' : s.nivel === 'warn' ? '#f59e0b' : '#ef4444';
    const icono = s.nivel === 'ok' ? '✅' : s.nivel === 'warn' ? '⚠' : '🚨';

    let cuentaInfo = '';
    if (s.repartoDetalle && s.repartoDetalle.length > 1) {
      // Pago repartido entre varias cuentas — mostrar desglose claro
      const partes = s.repartoDetalle.map(r => {
        const meta = CUENTAS_BY_ID[r.cuenta];
        const short = (meta && meta.short) || r.cuenta;
        const saldoEnFecha = (r.saldoCuentaAlDia != null) ? r.saldoCuentaAlDia : null;
        const queda = saldoEnFecha != null ? saldoEnFecha - r.monto : null;
        const detalleSaldo = saldoEnFecha != null
          ? (queda <= 1 ? '<span style="color:var(--text-tertiary)">(consume todo)</span>' : `<span style="color:var(--text-tertiary)">(queda ${fmtCOP(queda)})</span>`)
          : '';
        return `<li><strong>${escHtml(short)}</strong>: ${fmtCOP(r.monto)} ${detalleSaldo}</li>`;
      }).join('');
      cuentaInfo = `
        <div class="plan-tc-cuenta">
          <div class="plan-tc-reparto-label">Reparto sugerido del pago:</div>
          <ul class="plan-tc-reparto">${partes}</ul>
          ${s.faltante > 0 ? `<div style="color:#ef4444;font-size:var(--fs-xs);margin-top:4px">⚠ Faltan ${fmtCOP(s.faltante)} para completar el pago</div>` : ''}
        </div>`;
    } else if (s.cuentaShort) {
      cuentaInfo = `<div class="plan-tc-cuenta">Pagar desde: <strong>${escHtml(s.cuentaShort)}</strong></div>`;
    }

    return `
      <div class="plan-tc-card" style="background:${colorBg};border-left:4px solid ${colorBorder}">
        <div class="plan-tc-card-header">
          <strong>${icono} ${escHtml(s.tcShort)}</strong>
          <span class="plan-tc-fecha">${fmtFechaCorta(s.fechaPago)}</span>
        </div>
        <div class="plan-tc-monto">A pagar: <strong>${fmtCOP(s.montoPago)}</strong> · Liquidez disponible al día: ${fmtCOP(s.liquidezDisponible)}</div>
        ${cuentaInfo}
        <div class="plan-tc-mensaje">${escHtml(s.mensaje)}</div>
        ${s.accion ? `<div class="plan-tc-accion">${escHtml(s.accion)}</div>` : ''}
      </div>
    `;
  }).join('');
}

function renderLiquidezChart(snapshots) {
  const canvas = document.getElementById('chart-plan-liquidez');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (STATE.charts.planLiquidez) STATE.charts.planLiquidez.destroy();

  const cuentasLiq = CUENTAS_LIQUIDAS;
  const labels = snapshots.map(s => fmtFechaCorta(s.fecha));
  const dataLiq = snapshots.map(s => cuentasLiq.reduce((sum, c) => sum + (s.saldos[c] || 0), 0));
  const dataPat = snapshots.map(s => {
    let a = 0, p = 0;
    Object.entries(s.saldos).forEach(([cid, v]) => {
      const c = CUENTAS_BY_ID[cid];
      if (!c) return;
      if (c.naturaleza === 'pasivo') p += v; else a += v;
    });
    return a - p;
  });

  STATE.charts.planLiquidez = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [
        { label: 'Liquidez disponible', data: dataLiq, borderColor: '#3b82f6', backgroundColor: hexA('#3b82f6', .1), borderWidth: 2, fill: true, tension: .25, pointRadius: 0 },
        { label: 'Patrimonio neto', data: dataPat, borderColor: '#6d5cf7', backgroundColor: 'transparent', borderWidth: 2, borderDash: [4, 4], tension: .25, pointRadius: 0 },
      ],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { position: 'top', labels: { boxWidth: 10, font: { size: 11 } } },
        tooltip: { callbacks: { label: c => `${c.dataset.label}: ${fmtCOP(c.parsed.y)}` } },
      },
      scales: {
        x: { grid: { display: false }, ticks: { maxTicksLimit: 12, font: { size: 10 } } },
        y: { ticks: { callback: v => fmtCOPShort(v) }, grid: { color: 'rgba(0,0,0,.04)' } },
      },
    },
  });
}

function renderPlanCalendar(eventos) {
  const cont = document.getElementById('plan-calendar');
  const stats = document.getElementById('plan-calendar-stats');
  if (!eventos.length) {
    cont.innerHTML = `<p style="color:var(--text-tertiary);text-align:center;padding:16px">Sin eventos esperados en el horizonte.</p>`;
    stats.textContent = '';
    return;
  }

  // Agrupar por semana ISO (lunes-domingo)
  const semanas = new Map();
  eventos.forEach(e => {
    const fecha = ymdToDate(e.fecha);
    const dow = (fecha.getDay() + 6) % 7; // lunes=0
    const lunes = dateAdd(fecha, -dow);
    const key = dateToYMD(lunes);
    if (!semanas.has(key)) semanas.set(key, []);
    semanas.get(key).push(e);
  });

  const totalIngresos = eventos.filter(e => e.tipo === 'ingreso_recurrente').reduce((s, e) => s + e.monto, 0);
  const totalGastos = eventos.filter(e => e.tipo === 'gasto_recurrente' || e.tipo === 'compra_planeada').reduce((s, e) => s + e.monto, 0);
  const totalBuffer = eventos.filter(e => e.tipo === 'buffer_presupuesto').reduce((s, e) => s + e.monto, 0);
  const totalPagosTC = eventos.filter(e => e.tipo === 'pago_tc').reduce((s, e) => s + (e.monto || 0), 0);
  stats.innerHTML = `${eventos.length} eventos · +${fmtCOPShort(totalIngresos)} ing · −${fmtCOPShort(totalGastos)} gst · −${fmtCOPShort(totalBuffer)} buffer · −${fmtCOPShort(totalPagosTC)} pago TC`;

  cont.innerHTML = [...semanas.entries()].map(([lunes, evts]) => {
    const fechaLunes = ymdToDate(lunes);
    const domingo = dateAdd(fechaLunes, 6);
    const labelSemana = `Semana ${fmtFechaCorta(lunes)} → ${fmtFechaCorta(dateToYMD(domingo))}`;
    const items = evts.map(e => {
      const tipoLabel = {
        ingreso_recurrente: 'ingreso',
        gasto_recurrente: 'gasto',
        pago_tc: 'pago TC',
        corte_tc: 'corte TC',
        compra_planeada: 'compra',
        buffer_presupuesto: 'presupuesto',
        aporte_fondo: 'aporte fondo',
        ejecucion_fondo: 'ejec. fondo',
      }[e.tipo] || e.tipo;
      const colorClass = {
        ingreso_recurrente: 'plan-evt--income',
        gasto_recurrente: 'plan-evt--expense',
        pago_tc: 'plan-evt--paytc',
        corte_tc: 'plan-evt--cut',
        compra_planeada: 'plan-evt--compra',
        buffer_presupuesto: 'plan-evt--buffer',
        aporte_fondo: 'plan-evt--aporte',
        ejecucion_fondo: 'plan-evt--ejecfnd',
      }[e.tipo] || '';
      return `
        <li class="plan-evt ${colorClass}">
          <span class="plan-evt-fecha">${fmtFechaCorta(e.fecha)}</span>
          <span class="plan-evt-icon">${e.icono || '•'}</span>
          <span class="plan-evt-desc">${escHtml(e.descripcion)}</span>
          <span class="plan-evt-tipo">${tipoLabel}</span>
          <span class="plan-evt-monto">${e.monto != null ? fmtCOP(e.monto) : '—'}</span>
        </li>
      `;
    }).join('');
    return `
      <div class="plan-week">
        <h4 class="plan-week-title">${labelSemana} <span class="plan-week-count">${evts.length} eventos</span></h4>
        <ul class="plan-evt-list">${items}</ul>
      </div>
    `;
  }).join('');
}

function renderLiquidityAlerts(alerts) {
  const card = document.getElementById('plan-alerts-card');
  const cont = document.getElementById('plan-alerts-list');
  if (!alerts.length) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  cont.innerHTML = alerts.map(a => {
    if (a.fecha != null) {
      // alerta puntual de saldo negativo
      return `<div class="plan-alert plan-alert--high">🚨 <strong>${fmtFechaCorta(a.fecha)}</strong> — Saldo líquido proyectado en ${fmtCOP(a.liquidez)} (negativo)</div>`;
    }
    return `<div class="plan-alert plan-alert--med">⚠ Liquidez por debajo del buffer (${fmtCOP(STATE.buffer_minimo_liquidez)}) entre <strong>${fmtFechaCorta(a.desde)}</strong> y <strong>${fmtFechaCorta(a.hasta)}</strong></div>`;
  }).join('');
}

// ----------------------------------------------------------------------------
// Modal de recurrentes — listar, agregar, editar, eliminar
// ----------------------------------------------------------------------------

function openRecurrentesModal() {
  populateRecurrentesForm();
  renderRecurrentesList();
  renderTCFechasList();
  resetRecurrentesForm();
  document.getElementById('recurrentes-modal-backdrop').hidden = false;
}

function closeRecurrentesModal() {
  document.getElementById('recurrentes-modal-backdrop').hidden = true;
  STATE.recurrenteEditing = null;
}

function populateRecurrentesForm() {
  const form = document.getElementById('recurrentes-form');
  // categorías según tipo seleccionado
  function fill(catSel, subSel, tipo) {
    const cats = Object.keys(CATEGORIAS).filter(k => CATEGORIAS[k].tipo === tipo);
    catSel.innerHTML = cats.map(c => `<option value="${c}">${c}</option>`).join('');
    subSel.innerHTML = (CATEGORIAS[catSel.value] || {}).subs?.map(s => `<option value="${s}">${s}</option>`).join('') || '';
  }
  fill(form.categoria, form.subcategoria, form.tipo.value);
  form.tipo.onchange = () => fill(form.categoria, form.subcategoria, form.tipo.value);
  form.categoria.onchange = () => {
    const subs = (CATEGORIAS[form.categoria.value] || {}).subs || [];
    form.subcategoria.innerHTML = subs.map(s => `<option value="${s}">${s}</option>`).join('');
  };
  // Cuentas (todas las activas)
  const cuentas = CUENTAS.filter(c => !c.asociada_a);
  form.cuenta.innerHTML = cuentas.map(c => `<option value="${c.id}">${c.short}</option>`).join('');
}

function renderRecurrentesList() {
  const cont = document.getElementById('recurrentes-list');
  if (!STATE.recurrentes.length) {
    cont.innerHTML = '<p style="color:var(--text-tertiary)">Sin recurrentes configurados.</p>';
    return;
  }
  // Ordenar: activos primero, luego por día
  const list = STATE.recurrentes.slice().sort((a, b) => {
    if (a.activo !== b.activo) return a.activo ? -1 : 1;
    return (a.dia_mes || 0) - (b.dia_mes || 0);
  });
  cont.innerHTML = `
    <table class="recurrentes-table">
      <thead>
        <tr><th>Tipo</th><th>Día</th><th>Descripción</th><th>Monto</th><th>Cuenta</th><th>Estado</th><th></th></tr>
      </thead>
      <tbody>
        ${list.map(r => `
          <tr ${!r.activo ? 'style="opacity:.55"' : ''}>
            <td>${r.tipo === 'ingreso' ? '💰' : '💸'}</td>
            <td>${r.dia_mes}</td>
            <td>${escHtml(r.descripcion)}<br><small style="color:var(--text-tertiary)">${escHtml(r.categoria)}/${escHtml(r.subcategoria)}</small></td>
            <td>${fmtCOP(r.monto)}</td>
            <td><small>${escHtml(r.cuenta)}</small></td>
            <td>${r.activo ? '✓' : '—'}</td>
            <td><button class="btn btn-ghost btn-xs" data-edit-rec="${r.id}">✏️</button> <button class="btn btn-ghost btn-xs" data-del-rec="${r.id}">🗑</button></td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
  cont.querySelectorAll('[data-edit-rec]').forEach(b => b.addEventListener('click', () => fillRecurrenteForm(b.dataset.editRec)));
  cont.querySelectorAll('[data-del-rec]').forEach(b => b.addEventListener('click', () => deleteRecurrenteRow(b.dataset.delRec)));
}

function renderTCFechasList() {
  const cont = document.getElementById('recurrentes-tc-list');
  const tcs = CUENTAS.filter(c => c.naturaleza === 'pasivo');
  cont.innerHTML = tcs.map(tc => {
    const meta = STATE.cuentasMeta[tc.id] || {};
    return `
      <div class="tc-fecha-row" data-tc-id="${tc.id}">
        <span class="tc-fecha-name"><strong>${tc.short}</strong></span>
        <label>Día corte: <input type="number" class="tc-input" data-field="dia_corte" min="1" max="31" value="${meta.dia_corte || ''}"></label>
        <label>Día pago: <input type="number" class="tc-input" data-field="dia_pago" min="1" max="31" value="${meta.dia_pago || ''}"></label>
        <button class="btn btn-ghost btn-xs" data-save-tc="${tc.id}">💾 Guardar</button>
      </div>
    `;
  }).join('');
  cont.querySelectorAll('[data-save-tc]').forEach(b => b.addEventListener('click', () => saveTCFechas(b.dataset.saveTc)));
}

async function saveTCFechas(tcId) {
  const row = document.querySelector(`[data-tc-id="${tcId}"]`);
  if (!row) return;
  const dia_corte = row.querySelector('[data-field="dia_corte"]').value;
  const dia_pago = row.querySelector('[data-field="dia_pago"]').value;
  const result = await postConfig('update_cuenta_tc', { cuenta_id: tcId, dia_corte, dia_pago });
  if (!result.ok) {
    toast('Error guardando: ' + (result.error || 'desconocido'), 'error');
    return;
  }
  toast('Fechas TC guardadas');
  await loadRecurrentesYCuentasMeta();
  renderTCFechasList();
  renderPlan();
}

function fillRecurrenteForm(id) {
  const r = STATE.recurrentes.find(x => x.id === id);
  if (!r) return;
  STATE.recurrenteEditing = id;
  const form = document.getElementById('recurrentes-form');
  form.id.value = r.id;
  form.tipo.value = r.tipo;
  // Re-popular categorías para el tipo correcto
  populateRecurrentesForm();
  form.tipo.value = r.tipo;
  // Esperar a que populate corra
  setTimeout(() => {
    const cats = Object.keys(CATEGORIAS).filter(k => CATEGORIAS[k].tipo === r.tipo);
    form.categoria.innerHTML = cats.map(c => `<option value="${c}">${c}</option>`).join('');
    form.categoria.value = r.categoria;
    const subs = (CATEGORIAS[r.categoria] || {}).subs || [];
    form.subcategoria.innerHTML = subs.map(s => `<option value="${s}">${s}</option>`).join('');
    form.subcategoria.value = r.subcategoria;
    form.dia_mes.value = r.dia_mes;
    form.monto.value = r.monto;
    form.descripcion.value = r.descripcion || '';
    form.cuenta.value = r.cuenta || '';
    form.activo.checked = !!r.activo;
    form.notas.value = r.notas || '';
    if (form.regla_dia) form.regla_dia.value = r.regla_dia || '';
    if (form.patron_match) form.patron_match.value = r.patron_match || '';
  }, 0);
}

function resetRecurrentesForm() {
  const form = document.getElementById('recurrentes-form');
  form.reset();
  form.id.value = '';
  form.tipo.value = 'gasto';
  form.activo.checked = true;
  STATE.recurrenteEditing = null;
  populateRecurrentesForm();
  document.getElementById('recurrentes-form-status').textContent = '';
}

async function saveRecurrenteForm(e) {
  e.preventDefault();
  const form = document.getElementById('recurrentes-form');
  const status = document.getElementById('recurrentes-form-status');
  const recurrente = {
    tipo: form.tipo.value,
    categoria: form.categoria.value,
    subcategoria: form.subcategoria.value,
    monto: Number(form.monto.value) || 0,
    dia_mes: parseInt(form.dia_mes.value, 10) || 1,
    cuenta: form.cuenta.value,
    descripcion: form.descripcion.value.trim(),
    activo: form.activo.checked,
    notas: form.notas.value.trim(),
    regla_dia: form.regla_dia ? form.regla_dia.value : '',
    patron_match: form.patron_match ? form.patron_match.value.trim() : '',
  };
  if (!recurrente.descripcion || recurrente.monto <= 0) {
    status.textContent = '⚠ Descripción y monto son obligatorios.';
    status.style.color = '#ef4444';
    return;
  }
  status.textContent = 'Guardando…';
  status.style.color = 'var(--text-secondary)';

  const id = form.id.value;
  let result;
  if (id) result = await postConfig('update_recurrente', { id, fields: recurrente });
  else    result = await postConfig('add_recurrente', { recurrente });

  if (!result.ok) {
    status.textContent = '❌ Error: ' + (result.error || 'desconocido');
    status.style.color = '#ef4444';
    return;
  }
  status.textContent = '✓ Guardado';
  status.style.color = '#10b981';
  await loadRecurrentesYCuentasMeta();
  renderRecurrentesList();
  resetRecurrentesForm();
  renderPlan();
}

async function deleteRecurrenteRow(id) {
  const r = STATE.recurrentes.find(x => x.id === id);
  if (!r) return;
  if (!(await confirmModal({
    title: 'Eliminar recurrente',
    message: `¿Eliminar el recurrente "${r.descripcion}"?`,
    confirmText: 'Eliminar',
    danger: true,
  }))) return;
  const result = await postConfig('delete_recurrente', { id });
  if (!result.ok) {
    toast('Error: ' + (result.error || 'desconocido'), 'error');
    return;
  }
  toast('Recurrente eliminado');
  await loadRecurrentesYCuentasMeta();
  renderRecurrentesList();
  renderPlan();
}

// =============================================================================
// FONDOS (sinking funds) — load + render + CRUD + aporte + ejecutar
// =============================================================================

async function loadFondos() {
  try {
    const res = await apiGet('list_fondos');
    const json = await res.json();
    if (!json.ok) throw new Error(json.error || 'Error desconocido');
    STATE.fondos = (json.data || []).map(f => ({
      ...f,
      monto_objetivo: Number(f.monto_objetivo) || 0,
      aporte_mensual: Number(f.aporte_mensual) || 0,
      ahorrado_actual: Number(f.ahorrado_actual) || 0,
      dia_aporte: parseInt(f.dia_aporte, 10) || 1,
    }));
    dlog(`✅ ${STATE.fondos.length} fondos cargados`);
  } catch (err) {
    console.warn('No se pudieron cargar fondos:', err);
    STATE.fondos = [];
  }
}

const FONDOS_ESTADO_BADGE = {
  activo:     { label: '✓ Activo',     color: '#3b82f6' },
  pausado:    { label: '⏸ Pausado',    color: '#94a3b8' },
  completado: { label: '🎯 Completado', color: '#10b981' },
  ejecutado:  { label: '✅ Ejecutado',  color: '#6b7280' },
  cancelado:  { label: '✖ Cancelado',  color: '#ef4444' },
};

function renderFondos() {
  const grid = document.getElementById('fondos-grid');
  if (!grid) return;

  // Resumen
  const activos = STATE.fondos.filter(f => f.estado === 'activo' || f.estado === 'completado');
  const totalAhorrado = activos.reduce((s, f) => s + (f.ahorrado_actual || 0), 0);
  const totalObjetivo = activos.reduce((s, f) => s + (f.monto_objetivo || 0), 0);
  const totalAporteMensual = activos.filter(f => f.estado === 'activo').reduce((s, f) => s + (f.aporte_mensual || 0), 0);

  document.getElementById('fondos-count-activos').textContent = String(activos.length);
  document.getElementById('fondos-count-hint').textContent = `${activos.filter(f => f.estado === 'completado').length} completados, ${activos.filter(f => f.estado === 'activo').length} en curso`;
  document.getElementById('fondos-total-ahorrado').textContent = fmtCOP(totalAhorrado);
  document.getElementById('fondos-total-objetivo').textContent = fmtCOP(totalObjetivo);
  const pctTotal = totalObjetivo > 0 ? (totalAhorrado / totalObjetivo) * 100 : 0;
  document.getElementById('fondos-progress-hint').textContent = `${pctTotal.toFixed(0)}% acumulado`;
  document.getElementById('fondos-aporte-mensual').textContent = fmtCOP(totalAporteMensual);

  // Filtros
  const f = STATE.fondosFilters;
  let list = STATE.fondos.slice();
  if (f.estado === 'activos') {
    list = list.filter(x => x.estado !== 'ejecutado' && x.estado !== 'cancelado');
  } else if (f.estado !== 'todos') {
    list = list.filter(x => x.estado === f.estado);
  }
  if (f.sort === 'fecha_uso') {
    list.sort((a, b) => (a.fecha_uso_prevista || '9999').localeCompare(b.fecha_uso_prevista || '9999'));
  } else if (f.sort === 'progreso') {
    list.sort((a, b) => {
      const pa = a.monto_objetivo > 0 ? (a.ahorrado_actual / a.monto_objetivo) : 0;
      const pb = b.monto_objetivo > 0 ? (b.ahorrado_actual / b.monto_objetivo) : 0;
      return pb - pa;
    });
  } else if (f.sort === 'aporte') {
    list.sort((a, b) => (b.aporte_mensual || 0) - (a.aporte_mensual || 0));
  } else if (f.sort === 'objetivo') {
    list.sort((a, b) => (b.monto_objetivo || 0) - (a.monto_objetivo || 0));
  }

  if (!list.length) {
    grid.innerHTML = `<p class="compras-empty">No hay fondos${f.estado !== 'todos' ? ' con esos filtros' : ' creados todavía'}. Click "Agregar fondo" para empezar.</p>`;
    return;
  }

  grid.innerHTML = list.map(fondoCardHTML).join('');
  grid.querySelectorAll('[data-fondo-id]').forEach(el => {
    el.addEventListener('click', () => openFondoModal(el.dataset.fondoId));
  });
}

function fondoCardHTML(f) {
  const pct = f.monto_objetivo > 0 ? Math.min(100, (f.ahorrado_actual / f.monto_objetivo) * 100) : 0;
  const faltante = Math.max(0, f.monto_objetivo - f.ahorrado_actual);
  const isClosed = f.estado === 'ejecutado' || f.estado === 'cancelado';
  const estadoBadge = FONDOS_ESTADO_BADGE[f.estado] || FONDOS_ESTADO_BADGE.activo;

  // Análisis de viabilidad: dado el aporte mensual y la fecha de uso, ¿llegamos?
  let viabilidad = '';
  if (f.fecha_uso_prevista && !isClosed && faltante > 0) {
    const obj = ymdToDate(f.fecha_uso_prevista);
    const hoy = new Date(); hoy.setHours(0,0,0,0);
    const dias = Math.ceil((obj - hoy) / (1000 * 60 * 60 * 24));
    if (dias > 0) {
      const meses = Math.max(1, dias / 30);
      const necesarioPorMes = Math.ceil(faltante / meses);
      if (f.aporte_mensual >= necesarioPorMes) {
        viabilidad = `<div class="compra-viabilidad">📅 ${Math.ceil(meses)} meses · aporte ${fmtCOPShort(f.aporte_mensual)}/mes ✓ alcanzas (necesitas ${fmtCOPShort(necesarioPorMes)})</div>`;
      } else if (f.aporte_mensual > 0) {
        viabilidad = `<div class="compra-viabilidad compra-viabilidad--alert">📅 ${Math.ceil(meses)} meses · aporte ${fmtCOPShort(f.aporte_mensual)}/mes ⚠ insuficiente (necesitas ${fmtCOPShort(necesarioPorMes)})</div>`;
      } else {
        viabilidad = `<div class="compra-viabilidad compra-viabilidad--alert">📅 ${Math.ceil(meses)} meses · sin aporte mensual configurado (necesitas ${fmtCOPShort(necesarioPorMes)}/mes)</div>`;
      }
    } else if (dias === 0) {
      viabilidad = `<div class="compra-viabilidad compra-viabilidad--alert">📅 Hoy es la fecha</div>`;
    } else {
      viabilidad = `<div class="compra-viabilidad compra-viabilidad--alert">Vencido hace ${-dias} días</div>`;
    }
  } else if (f.estado === 'completado') {
    viabilidad = `<div class="compra-viabilidad" style="background:rgba(16,185,129,.1);color:#10b981">✓ Ahorro completo, listo para ejecutar</div>`;
  }

  const ejecutadoInfo = f.estado === 'ejecutado' && f.movimiento_id_ejecucion
    ? `<div class="compra-ejecutada-info">✓ Movimiento ${f.movimiento_id_ejecucion.slice(0, 18)}…</div>`
    : '';

  const cuentaShort = (CUENTAS_BY_ID[f.cuenta_fondo] && CUENTAS_BY_ID[f.cuenta_fondo].short) || f.cuenta_fondo;

  return `
    <div class="compra-card ${isClosed ? 'compra-card--closed' : ''}" data-fondo-id="${f.id}">
      <div class="compra-card-header">
        <h4 class="compra-nombre">${escHtml(f.nombre)}</h4>
        <span class="compra-badge" style="background:${estadoBadge.color}22;color:${estadoBadge.color}">${estadoBadge.label}</span>
      </div>
      <div class="compra-meta">
        ${f.fecha_uso_prevista ? `<span class="compra-meta-item">🗓 ${fmtFechaCorta(f.fecha_uso_prevista)}</span>` : ''}
        ${f.aporte_mensual > 0 ? `<span class="compra-meta-item">💸 ${fmtCOPShort(f.aporte_mensual)}/mes</span>` : ''}
        ${cuentaShort ? `<span class="compra-meta-item">🏦 ${escHtml(cuentaShort)}</span>` : ''}
      </div>
      <div class="compra-progress">
        <div class="compra-progress-bar"><div class="compra-progress-fill" style="width:${pct}%;background:${pct >= 100 ? '#10b981' : 'var(--brand-primary,#6d5cf7)'}"></div></div>
        <div class="compra-progress-info">
          <strong>${fmtCOP(f.ahorrado_actual)}</strong> / ${fmtCOP(f.monto_objetivo)} <span class="compra-pct">(${pct.toFixed(0)}%)</span>
          ${faltante > 0 && !isClosed ? `<span class="compra-faltante">· faltan ${fmtCOP(faltante)}</span>` : ''}
        </div>
      </div>
      ${viabilidad}
      ${ejecutadoInfo}
      ${f.notas ? `<div class="compra-notas">${escHtml(f.notas)}</div>` : ''}
    </div>
  `;
}

// -----------------------------------------------------------------------------
// Modal de fondo
// -----------------------------------------------------------------------------

function openFondoModal(id) {
  const form = document.getElementById('fondo-modal-form');
  const title = document.getElementById('fondo-modal-title');
  const meta = document.getElementById('fondo-modal-meta');
  const delBtn = document.getElementById('fondo-modal-delete');
  const aporteBtn = document.getElementById('fondo-modal-aportar');
  const ejecBtn = document.getElementById('fondo-modal-ejecutar');
  const status = document.getElementById('fondo-modal-status');
  status.textContent = '';

  populateFondoSelectors(form);

  if (id) {
    const f = STATE.fondos.find(x => x.id === id);
    if (!f) { toast('Fondo no encontrado', 'error'); return; }
    STATE.fondoEditing = id;
    title.textContent = 'Editar fondo';
    meta.innerHTML = `<small>ID: <code>${f.id}</code> · creado ${f.creado_en ? fmtFechaCorta(f.creado_en.slice(0,10)) : '—'}</small>`;
    form.id.value = f.id;
    form.nombre.value = f.nombre || '';
    form.monto_objetivo.value = f.monto_objetivo || 0;
    form.fecha_uso_prevista.value = f.fecha_uso_prevista || '';
    form.periodicidad.value = f.periodicidad || 'unica';
    form.aporte_mensual.value = f.aporte_mensual || 0;
    form.dia_aporte.value = f.dia_aporte || 15;
    form.estado.value = f.estado || 'activo';
    form.ahorrado_actual.value = f.ahorrado_actual || 0;
    form.cuenta_origen_aporte.value = f.cuenta_origen_aporte || 'banco_a_ahorros';
    form.cuenta_fondo.value = f.cuenta_fondo || '';
    form.categoria_gasto.value = f.categoria_gasto || '';
    fillFondoSubcatsFor(form, form.categoria_gasto.value);
    form.subcategoria_gasto.value = f.subcategoria_gasto || '';
    form.notas.value = f.notas || '';
    delBtn.hidden = false;
    aporteBtn.hidden = !(f.estado === 'activo' || f.estado === 'completado');
    ejecBtn.hidden = (f.estado === 'ejecutado' || f.estado === 'cancelado');
  } else {
    STATE.fondoEditing = null;
    title.textContent = 'Nuevo fondo';
    meta.innerHTML = '';
    form.reset();
    form.id.value = '';
    form.estado.value = 'activo';
    form.periodicidad.value = 'anual';
    form.dia_aporte.value = 15;
    form.cuenta_origen_aporte.value = 'banco_a_ahorros';
    delBtn.hidden = true;
    aporteBtn.hidden = true;
    ejecBtn.hidden = true;
  }
  document.getElementById('fondo-modal-backdrop').hidden = false;
}

function closeFondoModal() {
  document.getElementById('fondo-modal-backdrop').hidden = true;
  STATE.fondoEditing = null;
}

function populateFondoSelectors(form) {
  const cuentas = CUENTAS.filter(c => !c.asociada_a);
  form.cuenta_origen_aporte.innerHTML = cuentas.map(c => `<option value="${c.id}">${c.short}</option>`).join('');
  form.cuenta_fondo.innerHTML = `<option value="">(igual a la cuenta origen)</option>` + cuentas.map(c => `<option value="${c.id}">${c.short}</option>`).join('');
  const cats = Object.keys(CATEGORIAS).filter(k => CATEGORIAS[k].tipo === 'gasto');
  form.categoria_gasto.innerHTML = cats.map(c => `<option value="${c}">${c}</option>`).join('');
  form.categoria_gasto.onchange = () => fillFondoSubcatsFor(form, form.categoria_gasto.value);
  fillFondoSubcatsFor(form, form.categoria_gasto.value);
}

function fillFondoSubcatsFor(form, cat) {
  const subs = (CATEGORIAS[cat] && CATEGORIAS[cat].subs) || [];
  form.subcategoria_gasto.innerHTML = subs.map(s => `<option value="${s}">${s}</option>`).join('');
}

async function saveFondoModal(e) {
  e.preventDefault();
  const form = document.getElementById('fondo-modal-form');
  const status = document.getElementById('fondo-modal-status');
  const fondo = {
    nombre: form.nombre.value.trim(),
    monto_objetivo: Number(form.monto_objetivo.value) || 0,
    fecha_uso_prevista: form.fecha_uso_prevista.value,
    periodicidad: form.periodicidad.value,
    aporte_mensual: Number(form.aporte_mensual.value) || 0,
    dia_aporte: parseInt(form.dia_aporte.value, 10) || 1,
    estado: form.estado.value,
    ahorrado_actual: Number(form.ahorrado_actual.value) || 0,
    cuenta_origen_aporte: form.cuenta_origen_aporte.value,
    cuenta_fondo: form.cuenta_fondo.value || form.cuenta_origen_aporte.value,
    categoria_gasto: form.categoria_gasto.value,
    subcategoria_gasto: form.subcategoria_gasto.value,
    notas: form.notas.value.trim(),
  };
  if (!fondo.nombre || fondo.monto_objetivo <= 0) {
    status.textContent = '⚠ Nombre y monto objetivo son obligatorios.';
    status.style.color = '#ef4444';
    return;
  }
  status.textContent = 'Guardando…';
  status.style.color = 'var(--text-secondary)';

  const id = form.id.value;
  let result;
  if (id) result = await postConfig('update_fondo', { id, fields: fondo });
  else    result = await postConfig('add_fondo', { fondo });

  if (!result.ok) {
    status.textContent = '❌ Error: ' + (result.error || 'desconocido');
    status.style.color = '#ef4444';
    return;
  }
  status.textContent = '✓ Guardado';
  status.style.color = '#10b981';
  await loadFondos();
  renderFondos();
  setTimeout(closeFondoModal, 600);
}

async function deleteFondo() {
  const id = document.getElementById('fondo-modal-form').id.value;
  if (!id) return;
  const f = STATE.fondos.find(x => x.id === id);
  if (!f) return;
  if (!(await confirmModal({
    title: 'Eliminar fondo',
    message: `¿Eliminar el fondo "${f.nombre}"?\n\nNota: los aportes ya hechos NO se eliminan, quedan en Movimientos.`,
    confirmText: 'Eliminar',
    danger: true,
  }))) return;
  const result = await postConfig('delete_fondo', { id });
  if (!result.ok) { toast('Error: ' + (result.error || 'desconocido'), 'error'); return; }
  toast('Fondo eliminado');
  await loadFondos();
  renderFondos();
  closeFondoModal();
}

// Aporte modal
function openAporteModal() {
  const id = document.getElementById('fondo-modal-form').id.value;
  if (!id) return;
  const f = STATE.fondos.find(x => x.id === id);
  if (!f) return;

  const form = document.getElementById('aporte-modal-form');
  const meta = document.getElementById('aporte-modal-meta');
  const status = document.getElementById('aporte-modal-status');
  status.textContent = '';

  meta.innerHTML = `<strong>${escHtml(f.nombre)}</strong> · ahorrado ${fmtCOP(f.ahorrado_actual)} de ${fmtCOP(f.monto_objetivo)}<br><small>Se creará una <code>transferencia interna</code> desde ${escHtml(f.cuenta_origen_aporte || 'BC')} → ${escHtml(f.cuenta_fondo || f.cuenta_origen_aporte)}.</small>`;
  form.id.value = f.id;
  form.monto.value = f.aporte_mensual || 0;
  form.fecha.value = dateToYMD(new Date());
  form.descripcion.value = `Aporte ${f.nombre}`;
  document.getElementById('aporte-modal-backdrop').hidden = false;
}

function closeAporteModal() {
  document.getElementById('aporte-modal-backdrop').hidden = true;
}

async function confirmAporte(e) {
  e.preventDefault();
  const form = document.getElementById('aporte-modal-form');
  const status = document.getElementById('aporte-modal-status');
  const opts = {
    monto: Number(form.monto.value) || 0,
    fecha: form.fecha.value,
    descripcion: form.descripcion.value.trim(),
  };
  if (opts.monto <= 0) { status.textContent = '⚠ Monto inválido'; status.style.color = '#ef4444'; return; }
  status.textContent = 'Creando aporte…';
  status.style.color = 'var(--text-secondary)';
  const result = await postConfig('aporte_fondo', { id: form.id.value, opts });
  if (!result.ok) {
    status.textContent = '❌ Error: ' + (result.error || 'desconocido');
    status.style.color = '#ef4444';
    return;
  }
  status.textContent = `✓ Aporte registrado · ahorrado: ${fmtCOP(result.ahorrado_actual || 0)}`;
  status.style.color = '#10b981';
  toast('Aporte creado');
  await Promise.all([loadMovimientos(), loadFondos()]);
  applyFilters();
  setTimeout(() => { closeAporteModal(); closeFondoModal(); }, 800);
}

// Ejecutar fondo modal
function openEjecutarFondoModal() {
  const id = document.getElementById('fondo-modal-form').id.value;
  if (!id) return;
  const f = STATE.fondos.find(x => x.id === id);
  if (!f) return;

  const form = document.getElementById('ejecutar-fondo-modal-form');
  const meta = document.getElementById('ejecutar-fondo-modal-meta');
  const status = document.getElementById('ejecutar-fondo-modal-status');
  status.textContent = '';

  const cats = Object.keys(CATEGORIAS).filter(k => CATEGORIAS[k].tipo === 'gasto');
  form.categoria.innerHTML = cats.map(c => `<option value="${c}">${c}</option>`).join('');
  form.categoria.onchange = () => {
    const subs = (CATEGORIAS[form.categoria.value] || {}).subs || [];
    form.subcategoria.innerHTML = subs.map(s => `<option value="${s}">${s}</option>`).join('');
  };

  const cuentaFondo = (CUENTAS_BY_ID[f.cuenta_fondo] && CUENTAS_BY_ID[f.cuenta_fondo].short) || f.cuenta_fondo;
  meta.innerHTML = `<strong>${escHtml(f.nombre)}</strong> · ahorrado ${fmtCOP(f.ahorrado_actual)} · objetivo ${fmtCOP(f.monto_objetivo)}<br><small>Se creará un <code>gasto</code> desde <strong>${escHtml(cuentaFondo)}</strong> y el fondo quedará marcado como ejecutado.</small>`;
  form.id.value = f.id;
  form.monto_real.value = f.monto_objetivo || 0;
  form.descripcion.value = f.nombre;
  form.fecha.value = dateToYMD(new Date());
  form.categoria.value = f.categoria_gasto || cats[0];
  const subs = (CATEGORIAS[form.categoria.value] || {}).subs || [];
  form.subcategoria.innerHTML = subs.map(s => `<option value="${s}">${s}</option>`).join('');
  form.subcategoria.value = f.subcategoria_gasto || subs[0] || '';
  document.getElementById('ejecutar-fondo-modal-backdrop').hidden = false;
}

function closeEjecutarFondoModal() {
  document.getElementById('ejecutar-fondo-modal-backdrop').hidden = true;
}

async function confirmEjecutarFondo(e) {
  e.preventDefault();
  const form = document.getElementById('ejecutar-fondo-modal-form');
  const status = document.getElementById('ejecutar-fondo-modal-status');
  const id = form.id.value;
  const opts = {
    monto_real: Number(form.monto_real.value) || 0,
    descripcion: form.descripcion.value.trim(),
    fecha: form.fecha.value,
    categoria: form.categoria.value,
    subcategoria: form.subcategoria.value,
  };
  if (opts.monto_real <= 0) { status.textContent = '⚠ Monto inválido'; status.style.color = '#ef4444'; return; }
  status.textContent = 'Ejecutando…';
  status.style.color = 'var(--text-secondary)';
  const result = await postConfig('execute_fondo', { id, opts });
  if (!result.ok) {
    status.textContent = '❌ Error: ' + (result.error || 'desconocido');
    status.style.color = '#ef4444';
    return;
  }
  status.textContent = result.already_executed ? '⚠ Ya estaba ejecutado' : `✓ Movimiento creado: ${result.movimiento_id || ''}`;
  status.style.color = '#10b981';
  toast('Fondo ejecutado');
  await Promise.all([loadMovimientos(), loadFondos()]);
  applyFilters();
  setTimeout(() => { closeEjecutarFondoModal(); closeFondoModal(); }, 800);
}

// =============================================================================
// CSV PARSER
// =============================================================================
function parseCSV(text) {
  const lines = [];
  let cur = [], cell = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i], n = text[i + 1];
    if (c === '"') {
      if (inQ && n === '"') { cell += '"'; i++; }
      else inQ = !inQ;
    } else if (c === ',' && !inQ) { cur.push(cell); cell = ''; }
    else if (c === '\n' && !inQ) { cur.push(cell); lines.push(cur); cur = []; cell = ''; }
    else if (c !== '\r') { cell += c; }
  }
  if (cell !== '' || cur.length) { cur.push(cell); lines.push(cur); }
  if (lines.length < 2) return [];

  const headers = lines[0].map(h => h.trim().toLowerCase().replace(/^[​-‍﻿]/g, ''));
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].length === 1 && !lines[i][0].trim()) continue;
    const o = {};
    headers.forEach((h, idx) => o[h] = (lines[i][idx] || '').trim());
    rows.push(o);
  }
  return rows;
}

function parseRow(row) {
  if (!row.id) return null;
  const monto = parseFloat((row.monto || '').replace(/[^\d.-]/g, ''));
  if (!isFinite(monto) || monto <= 0) return null;
  const fecha = parseDate(row.fecha);
  if (!fecha) return null;

  const tipo = (row.tipo || 'gasto').toLowerCase();
  if (!['gasto', 'ingreso', 'transferencia', 'pago_tc'].includes(tipo)) return null;

  const cat = (row.categoria || '').toLowerCase().trim();
  const subcat = (row.subcategoria || '').toLowerCase().trim();
  // Fallback robusto para descripción: además de la canónica `descripcion` (col 12 del
  // schema, post-fix de bug #7), el Sheet podría tener columnas extras como
  // `descripcion_libre`. Si la canónica está vacía, recorremos las keys del row buscando
  // cualquier columna cuyo nombre contenga "descrip" y tomamos el primer valor no vacío.
  let descripcion = row.descripcion || '';
  if (!descripcion) {
    for (const k of Object.keys(row)) {
      if (k === 'descripcion') continue;
      if (k.toLowerCase().includes('descrip') && row[k]) {
        descripcion = row[k];
        break;
      }
    }
  }

  // Columna `revisado` (#47): TRUE | '' (vacío = nunca revisado / legacy).
  // Coerción a boolean para que el frontend trabaje con `t.revisado` directo.
  // Cualquier valor truthy ('TRUE', 'true', '1', true) cuenta como revisado.
  const revisadoRaw = String(row.revisado || '').trim().toUpperCase();
  const revisado = revisadoRaw === 'TRUE' || revisadoRaw === '1' || revisadoRaw === 'YES';

  return {
    id: row.id,
    fecha,
    fechaStr: row.fecha,
    timestamp: fecha.getTime(),
    hora: row.hora || '',
    tipo,
    cuenta_origen: row.cuenta_origen || '',
    cuenta_destino: row.cuenta_destino || '',
    monto,
    moneda: row.moneda || 'COP',
    categoria: cat,
    subcategoria: subcat,
    merchant: row.merchant || '',
    descripcion,
    fuente: row.fuente || '',
    dedup_key: row.dedup_key || '',
    notas: row.notas || '',
    revisado,
  };
}

function parseDate(s) {
  if (!s) return null;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return new Date(+iso[1], +iso[2] - 1, +iso[3]);
  const eu = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (eu) {
    const a = +eu[1], b = +eu[2], y = +eu[3];
    return a > 12 ? new Date(y, b - 1, a) : new Date(y, b - 1, a);
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

// =============================================================================
// FORMATTERS
// =============================================================================
function fmtCOP(n) {
  if (!isFinite(n)) return '—';
  const v = Math.round(n);
  const abs = Math.abs(v).toLocaleString('es-CO');
  const sign = v < 0 ? '−' : '';
  return `${sign}$${abs}`;
}
function fmtCOPShort(n) {
  if (!isFinite(n)) return '—';
  const a = Math.abs(n);
  if (a >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
  return `$${Math.round(n)}`;
}
function fmtPct(n, decimals = 1) {
  if (!isFinite(n)) return '—';
  return `${n.toFixed(decimals)}%`;
}
function fmtDate(d) {
  if (!(d instanceof Date)) return '';
  const meses = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  return `${d.getDate()} ${meses[d.getMonth()]} ${String(d.getFullYear()).slice(2)}`;
}
function ymKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function capitalize(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : ''; }

// =============================================================================
// FILTROS
// =============================================================================
function applyFilters() {
  const f = STATE.filters;
  let result = STATE.movimientos.slice();

  if (f.month && f.month !== 'all') {
    let ym;
    if (f.month === 'current') ym = ymKey(new Date());
    else ym = f.month;
    result = result.filter(t => ymKey(t.fecha) === ym);
  }

  if (f.dateStart) result = result.filter(t => t.timestamp >= f.dateStart);
  if (f.dateEnd) result = result.filter(t => t.timestamp <= f.dateEnd);
  if (f.category !== 'all') result = result.filter(t => t.categoria === f.category);
  if (f.subcategory !== 'all') result = result.filter(t => t.subcategoria === f.subcategory);
  if (f.account !== 'all') result = result.filter(t => t.cuenta_origen === f.account || t.cuenta_destino === f.account);
  if (f.type !== 'all') result = result.filter(t => t.tipo === f.type);
  if (f.revisado === 'no_revisados') result = result.filter(t => !t.revisado);
  else if (f.revisado === 'revisados') result = result.filter(t => t.revisado);
  if (f.search) {
    const s = f.search.toLowerCase();
    // Bug #10 del audit qa-tester 2026-05-23: categoria/subcategoria no
    // lowercaseaban. Funciona hoy porque parseRow (línea ~4455) ya lowercasea,
    // pero si entrara una categoria "Mixed_Case" sin pasar por parseRow, el
    // search no la encontraría. Defensa explícita aquí también.
    result = result.filter(t =>
      (t.merchant || '').toLowerCase().includes(s) ||
      (t.descripcion || '').toLowerCase().includes(s) ||
      (t.categoria || '').toLowerCase().includes(s) ||
      (t.subcategoria || '').toLowerCase().includes(s)
    );
  }

  STATE.filtered = result;
  STATE.page = 1;
  renderAll();
  updateFiltersBadge();
}

// N5 — badge contador en el botón [Filtros].
// Cuando hay filtros aplicados y el panel está cerrado, el usuario no tiene
// señal visual de que los KPIs están filtrados. Antes era fácil leer cifras
// incompletas creyéndolas del mes completo.
// Cuenta cuántos filtros del panel de filtros están activos. Compartido por
// updateFiltersBadge (badge en el botón) y renderAccionables (subtítulo
// "independiente de filtros" — NH1).
function countActiveFilters() {
  const f = STATE.filters;
  let count = 0;
  if (f.dateStart) count++;
  if (f.dateEnd) count++;
  if (f.category && f.category !== 'all') count++;
  if (f.subcategory && f.subcategory !== 'all') count++;
  if (f.account && f.account !== 'all') count++;
  if (f.type && f.type !== 'all') count++;
  if (f.revisado && f.revisado !== 'all') count++;
  // El campo search vive fuera del panel de filtros (en la tabla); su propio
  // input ya es indicador visual.
  return count;
}

function updateFiltersBadge() {
  const btn = document.getElementById('btn-filters');
  if (!btn) return;
  const count = countActiveFilters();
  let badge = btn.querySelector('.btn-filters-badge');
  if (count > 0) {
    if (!badge) {
      badge = document.createElement('span');
      badge.className = 'btn-filters-badge';
      btn.appendChild(badge);
    }
    badge.textContent = String(count);
    badge.hidden = false;
  } else if (badge) {
    badge.hidden = true;
  }
}

// =============================================================================
// CÁLCULOS
// =============================================================================
function totalsFor(list) {
  let gastos = 0, ingresos = 0;
  list.forEach(t => {
    if (t.tipo === 'gasto') gastos += t.monto;
    else if (t.tipo === 'ingreso') ingresos += t.monto;
  });
  const balance = ingresos - gastos;
  const ahorroPct = ingresos > 0 ? (balance / ingresos) * 100 : 0;
  return { gastos, ingresos, balance, ahorroPct };
}

function totalsByMonth() {
  const map = new Map();
  STATE.movimientos.forEach(t => {
    const k = ymKey(t.fecha);
    if (!map.has(k)) map.set(k, { gastos: 0, ingresos: 0 });
    if (t.tipo === 'gasto') map.get(k).gastos += t.monto;
    else if (t.tipo === 'ingreso') map.get(k).ingresos += t.monto;
  });
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function gastosByCategoria(list) {
  const m = new Map();
  list.filter(t => t.tipo === 'gasto').forEach(t => {
    const c = t.categoria || 'sin_clasificar';
    m.set(c, (m.get(c) || 0) + t.monto);
  });
  return [...m.entries()].sort(([, a], [, b]) => b - a);
}

function gastosByCuentaPorMes(months = 6) {
  const result = new Map();
  const cutoff = monthsAgoKey(months);
  STATE.movimientos.filter(t => t.tipo === 'gasto' && ymKey(t.fecha) >= cutoff).forEach(t => {
    const ym = ymKey(t.fecha);
    if (!result.has(ym)) result.set(ym, {});
    const c = CUENTAS_BY_ID[t.cuenta_origen];
    const k = c ? c.short : 'Otra';
    result.get(ym)[k] = (result.get(ym)[k] || 0) + t.monto;
  });
  return result;
}

function monthsAgoKey(n) {
  const d = new Date();
  d.setMonth(d.getMonth() - n + 1);
  return ymKey(d);
}

// Calcula días entre dos fechas YYYY-MM-DD (sin precisión horaria)
function diasEntre(yyyy_mm_dd_desde, hastaDate) {
  if (!yyyy_mm_dd_desde) return 0;
  const desde = new Date(yyyy_mm_dd_desde + 'T00:00:00');
  const ms = hastaDate - desde;
  return ms / (1000 * 60 * 60 * 24);
}

// Capitalización compuesta diaria: saldo_t = saldo_0 × (1 + tasa)^(días/365)
function capitalizar(saldoBase, tasaAnual, dias) {
  if (!tasaAnual || tasaAnual <= 0 || dias <= 0) return saldoBase;
  return saldoBase * Math.pow(1 + tasaAnual, dias / 365);
}

// Calcula saldos al fin del día `fechaYMD` (YYYY-MM-DD). Si `fechaYMD` es null/undefined/inválido, usa hoy.
// Cierra el gap QA #A6: el modal de quincena pasada usaba balanceByCuenta() = saldo HOY como "saldo al
// inicio de la quincena", lo que mostraba números engañosos para quincenas pasadas. Esta función
// permite reconstruir el saldo histórico filtrando movs por `fecha <= fechaYMD` y capitalizando solo
// hasta `fechaYMD` (no extrapolando intereses futuros).
// Invariante: balanceByCuentaAt() sin argumento === balanceByCuenta() === balanceByCuentaAt(hoyYMD).
function balanceByCuentaAt(fechaYMD) {
  const out = {};
  // Resolver fechaTarget: si fechaYMD es string YYYY-MM-DD válido, usar ese día; si no, hoy.
  let fechaTarget;
  if (typeof fechaYMD === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(fechaYMD)) {
    fechaTarget = new Date(fechaYMD + 'T00:00:00');
  } else {
    fechaTarget = new Date();
  }
  fechaTarget.setHours(0, 0, 0, 0);
  const fechaTargetYMD = fechaTarget.getFullYear() + '-' +
    String(fechaTarget.getMonth() + 1).padStart(2, '0') + '-' +
    String(fechaTarget.getDate()).padStart(2, '0');

  // 1. Para cada cuenta, aplicar capitalización al saldo_inicial desde fecha_corte hasta fechaTarget.
  //    Si fechaTarget < fecha_corte, no aplica capitalización (dias <= 0 → capitalizar() devuelve base).
  CUENTAS.forEach(c => {
    const base = c.saldo_inicial || 0;
    if (c.tasa_anual && c.tasa_anual > 0 && c.fecha_corte) {
      const dias = diasEntre(c.fecha_corte, fechaTarget);
      out[c.id] = capitalizar(base, c.tasa_anual, dias);
    } else {
      out[c.id] = base;
    }
  });

  // 2. Cada movimiento con fecha <= fechaTargetYMD que toque una cuenta con tasa_anual genera sus
  //    propios intereses desde la fecha del movimiento hasta fechaTarget. Para cuentas sin tasa, se
  //    suman/restan directamente. Movs posteriores a fechaTargetYMD se ignoran (saldo histórico).
  STATE.movimientos.forEach(t => {
    // Filtro temporal: solo aplicar movs hasta fechaTarget inclusive
    if (t.fechaStr > fechaTargetYMD) return;

    const origenC = CUENTAS_BY_ID[t.cuenta_origen];
    const destinoC = CUENTAS_BY_ID[t.cuenta_destino];

    // Guard: si el mov toca una cuenta inactiva, lo ignoramos. Bloqueado por la
    // Decisión 4-A del consolidado 2026-05-16. Solo aplicable ahora porque el
    // CDT migró a saldo_inicial=0 (sin fecha_corte), así que ignorar sus movs
    // históricos no descuadra el saldo. Cierra QA #A2 (movs fantasma sobre
    // cuentas desactivadas dejaban el saldo en negativo).
    if ((origenC && origenC.activo === false) || (destinoC && destinoC.activo === false)) return;

    const passOrigen = origenC && (!origenC.fecha_corte || t.fechaStr > origenC.fecha_corte);
    const passDestino = destinoC && (!destinoC.fecha_corte || t.fechaStr > destinoC.fecha_corte);

    // monto aplicado a una cuenta: con o sin capitalización según la tasa.
    function aplicado(cuenta) {
      if (!cuenta) return t.monto;
      if (!cuenta.tasa_anual || cuenta.tasa_anual <= 0) return t.monto;
      const dias = diasEntre(t.fechaStr, fechaTarget);
      return capitalizar(t.monto, cuenta.tasa_anual, dias);
    }

    if (t.tipo === 'gasto' && origenC && passOrigen) {
      if (origenC.naturaleza === 'activo') out[origenC.id] -= aplicado(origenC);
      else out[origenC.id] += aplicado(origenC);
    } else if (t.tipo === 'ingreso' && destinoC && passDestino) {
      out[destinoC.id] += aplicado(destinoC);
    } else if (t.tipo === 'transferencia') {
      // Para cuentas ACTIVAS la dirección es natural: origen baja, destino sube.
      // Para cuentas PASIVAS la dirección se invierte porque el "saldo" representa DEUDA:
      //   - Cuando una pasiva es DESTINO (recibe plata) significa que estamos PAGANDO la deuda → baja saldo.
      //   - Cuando una pasiva es ORIGEN (sale plata) significa que la deuda creció (nos prestaron) → sube saldo.
      // Este patrón es simétrico al de cuentas_por_cobrar (activo) y necesario para cuentas_por_pagar.
      if (origenC && passOrigen) {
        if (origenC.naturaleza === 'pasivo') out[origenC.id] += aplicado(origenC);
        else out[origenC.id] -= aplicado(origenC);
      }
      if (destinoC && passDestino) {
        if (destinoC.naturaleza === 'pasivo') out[destinoC.id] -= aplicado(destinoC);
        else out[destinoC.id] += aplicado(destinoC);
      }
    } else if (t.tipo === 'pago_tc') {
      if (origenC && passOrigen) out[origenC.id] -= aplicado(origenC);
      if (destinoC && passDestino) out[destinoC.id] -= aplicado(destinoC);
    }
  });
  return out;
}

// Wrapper backward-compatible. balanceByCuenta() === balanceByCuentaAt() (sin arg → hoy).
function balanceByCuenta() {
  return balanceByCuentaAt();
}

function patrimonioNeto() {
  const balances = balanceByCuenta();
  let activos = 0, pasivos = 0;
  CUENTAS.forEach(c => {
    if (!c.naturaleza) return;
    const v = balances[c.id] || 0;
    if (c.naturaleza === 'activo') activos += v;
    else pasivos += v;
  });
  return { activos, pasivos, neto: activos - pasivos };
}

// Simétrico a patrimonioNeto pero a una fecha histórica. Útil para gráficos retrospectivos
// y como dato del modal de quincena pasada (estado patrimonial al inicio/fin de la quincena).
function patrimonioNetoAt(fechaYMD) {
  const balances = balanceByCuentaAt(fechaYMD);
  let activos = 0, pasivos = 0;
  CUENTAS.forEach(c => {
    if (!c.naturaleza) return;
    const v = balances[c.id] || 0;
    if (c.naturaleza === 'activo') activos += v;
    else pasivos += v;
  });
  return { activos, pasivos, neto: activos - pasivos };
}

// =============================================================================
// RENDER MASTER
// =============================================================================
function renderAll() {
  renderOverview();
  renderTransactions();
  renderAccounts();
  renderCards();
  renderBudget();
  renderMetas();
  renderCompras();
  renderFondos();
  renderPlan();
  renderAlerts();
  // Sincroniza .card--hidden class y data-state del botón eye sobre todas las
  // cards con data-hide-card-id (estáticas + JS-rendered). Debe correr DESPUÉS
  // de los renders para que las cards recién pintadas adopten su estado.
  syncHiddenCardsDOM();
}

// =============================================================================
// SECTION: OVERVIEW
// =============================================================================
// Obligaciones ATRASADAS (entrada #68, sesión 2026-05-18).
// Helper usado por renderAccionables (chip danger en la accionables-row del
// Resumen). El banner rojo dedicado fue removido en sesión 2026-05-24 §21 — el
// chip cubre la señalización (+ badge nav + sección Alertas + quincenas Plan).
// Prefiere STATE.obligacionesVigentes (poblado por renderPlan dentro de
// renderAll) y filtra por urgencia='atrasada' + estado pendiente (excluye
// pagado/cancelado/aplazado parcialmente saldado).
//
// Fallback: en el primer render renderOverview se ejecuta ANTES que renderPlan,
// así que STATE.obligacionesVigentes puede estar vacío. En ese caso construimos
// inline una lista mínima (eventos+obligaciones con horizonte corto) para que
// el chip aparezca desde el primer paint, sin esperar al segundo.
function getObligacionesAtrasadas() {
  let lista = STATE.obligacionesVigentes;
  if (!lista || lista.length === 0) {
    try {
      const eventos = buildEventCalendar(STATE.planHorizonteDias || 60);
      const sim = simulateBalance(eventos, STATE.planHorizonteDias || 60);
      lista = buildObligaciones(eventos, sim);
      // No tocamos STATE.obligacionesVigentes acá — renderPlan lo poblará después.
    } catch (e) {
      return [];
    }
  }
  return lista.filter(o => {
    if (!o) return false;
    // Excluir estados terminales o aplazados. Las parciales con faltante > 0
    // SÍ se consideran (todavía deben plata) — alineado con obligacionYaSaldada.
    if (o.estado === 'pagado' || o.estado === 'cancelado' || o.estado === 'aplazado') return false;
    if (o.monto_pagado >= o.monto_total && o.monto_total > 0) return false;
    return urgenciaObligacion(o) === 'atrasada';
  }).sort((a, b) => {
    // Más vieja primero (más urgente).
    const fa = ymdToDate(a.fecha_limite).getTime();
    const fb = ymdToDate(b.fecha_limite).getTime();
    return fa - fb;
  });
}

// Tira de chips accionables en el Resumen (Decisión 3-C, sesión 2026-05-16).
// Solo aparecen los que tengan valor accionable HOY. Cada chip navega a la
// sección relevante con filtros pre-aplicados. Cero chips activos → tira oculta.
function renderAccionables() {
  const el = document.getElementById('accionables-row');
  if (!el) return;
  const chips = [];

  // 0. Obligaciones ATRASADAS (entrada #68) — SIEMPRE primero porque es lo
  // más urgente. kind 'danger' (rojo intenso, font-weight 700) domina visualmente.
  const atrasadas = getObligacionesAtrasadas();
  if (atrasadas.length > 0) {
    chips.push({
      kind: 'danger',
      icon: '!',
      text: atrasadas.length === 1
        ? '1 obligación atrasada'
        : `${atrasadas.length} obligaciones atrasadas`,
      action: 'atrasadas',
    });
  }

  // 1. Movs sin clasificar (gastos en otros/sin_clasificar)
  const sinClasif = STATE.movimientos.filter(t =>
    t.tipo === 'gasto' &&
    (!t.categoria || (t.categoria === 'otros' && t.subcategoria === 'sin_clasificar'))
  );
  if (sinClasif.length > 0) {
    chips.push({
      kind: 'warn',
      icon: '?',
      text: `${sinClasif.length} sin clasificar`,
      action: 'sin_clasif',
    });
  }

  // 2. Me deben (cuentas_por_cobrar > 0)
  const balances = balanceByCuenta();
  const cobrar = balances['cuentas_por_cobrar'] || 0;
  if (cobrar > 0) {
    chips.push({
      kind: 'info',
      icon: 'i',
      text: `${fmtCOPShort(cobrar)} me deben`,
      action: 'me_deben',
    });
  }

  // 3. Yo debo (cuentas_por_pagar > 0)
  const pagar = balances['cuentas_por_pagar'] || 0;
  if (pagar > 0) {
    chips.push({
      kind: 'warn',
      icon: '⚠',
      text: `${fmtCOPShort(pagar)} yo debo`,
      action: 'yo_debo',
    });
  }

  // 4. Próximo pago TC (el más cercano dentro de 14d).
  //
  // ⚠ BUG FIX (2026-05-20): este bloque ANTES recalculaba la fecha de pago
  // desde dia_corte/dia_pago y usaba `balances[cuentaId]` (= saldo ACTUAL de
  // la TC) como monto del chip. Eso bypassa por completo el motor de ciclos:
  //   - No suprime ciclos ya pagados (filtro #72: abonos reales >= deuda al
  //     corte → evento eliminado). El usuario pagó la banco_c TC en full y el
  //     chip seguía pidiéndola.
  //   - `balances[cuentaId]` es la deuda TOTAL hoy, que incluye compras
  //     POST-corte pertenecientes al ciclo SIGUIENTE (junio). El chip mostraba
  //     ~$813k (compras de junio) como si vencieran hoy.
  // Fix: consumir buildEventCalendar + simulateBalance, igual que el Plan
  // (suggestTCPayments) y getObligacionesAtrasadas. El motor ya resuelve:
  //   (a) supresión de ciclos saldados (#72/#73),
  //   (b) monto = deuda al corte − abonos reales en (corte, hoy] (#72),
  //   (c) fechado correcto del ciclo (el de junio cae fuera de la ventana 14d).
  const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
  try {
    const evCal = buildEventCalendar(STATE.planHorizonteDias || 60);
    simulateBalance(evCal, STATE.planHorizonteDias || 60); // resuelve ev.monto de los pago_tc
    const hoyYMDChip = dateToYMD(hoy);
    const proxPagos = evCal
      .filter(e => e.tipo === 'pago_tc' && e.fecha >= hoyYMDChip && (e.monto || 0) > 0)
      .map(e => {
        const dias = Math.round((ymdToDate(e.fecha) - hoy) / (1000 * 60 * 60 * 24));
        return { ev: e, dias };
      })
      .filter(p => p.dias >= 0 && p.dias <= 14)
      .sort((a, b) => a.dias - b.dias);
    if (proxPagos.length > 0) {
      const p = proxPagos[0];
      const cuenta = CUENTAS_BY_ID[p.ev.cuenta_destino];
      const short = (cuenta && cuenta.short) || p.ev.cuenta_destino;
      chips.push({
        kind: p.dias <= 3 ? 'urgent' : 'info',
        icon: '!',
        text: `Pago ${short} ${p.dias === 0 ? 'hoy' : 'en ' + p.dias + 'd'}: ${fmtCOPShort(p.ev.monto)}`,
        action: 'pago_tc:' + p.ev.cuenta_destino,
      });
    }
  } catch (e) {
    // Si el motor falla (config incompleta), no mostramos el chip — preferible
    // a mostrar un monto incorrecto. El Plan sigue siendo la fuente autoritativa.
    console.warn('renderAccionables: no se pudo resolver próximo pago TC:', e);
  }

  // UX NH1: subtítulo "Acciones de hoy · independientes de filtros" cuando
  // hay filtros activos. Evita que el usuario piense que los chips reflejan
  // el dataset filtrado (siempre se calculan sobre la totalidad).
  const ctxEl = document.getElementById('accionables-context');
  if (chips.length === 0) {
    el.hidden = true;
    el.innerHTML = '';
    if (ctxEl) ctxEl.hidden = true;
    return;
  }
  if (ctxEl) ctxEl.hidden = countActiveFilters() === 0;
  el.hidden = false;
  el.innerHTML = chips.map(c =>
    `<button class="accionable-chip accionable-chip--${c.kind}" data-action="${c.action}">
      <span class="accionable-icon">${c.icon}</span>
      <span class="accionable-text">${c.text}</span>
    </button>`
  ).join('');
  // Bind clicks (delegación sería más limpia pero hay solo un row, no se re-crea más)
  el.querySelectorAll('.accionable-chip').forEach(btn => {
    btn.addEventListener('click', () => {
      const a = btn.dataset.action;
      if (a === 'atrasadas') {
        // Entrada #68 — navegar a Plan y abrir modal de la PRIMERA atrasada
        // (la más vieja). Si no hay, simplemente cae a Plan.
        const atras = getObligacionesAtrasadas();
        switchSection('plan');
        if (atras.length > 0) setTimeout(() => openObligacionModal(atras[0].id), 120);
      } else if (a === 'sin_clasif') {
        STATE.filters.category = 'otros';
        STATE.filters.subcategory = 'all';
        STATE.filters.type = 'gasto';
        const catSel = document.getElementById('filter-category');
        const typeSel = document.getElementById('filter-type');
        if (catSel) catSel.value = 'otros';
        if (typeSel) typeSel.value = 'gasto';
        populateSubcategoryFilter();
        switchSection('transactions');
        applyFilters();
      } else if (a === 'me_deben') {
        switchSection('accounts');
        // Sub-pestaña "Me deben" — si el dashboard la tiene como vista separada,
        // basta con switchSection. Si no, queda en la lista general de cuentas.
      } else if (a === 'yo_debo') {
        switchSection('accounts');
      } else if (a.startsWith('pago_tc:')) {
        switchSection('cards');
      }
    });
  });
}

// Hero "LIQUIDEZ HOY" (Decisión #4 del consolidado, sesión 2026-05-17).
// Versión mínima de la "vista Hoy" — suma las cuentas líquidas y muestra el
// número grande encima del kpi-grid. Independiente de filtros: siempre HOY.
// Cierra la decisión sin rediseñar el Resumen entero (los chips de #39 ya
// cubren el 70% del comportamiento accionable).
function renderLiquidezHoy() {
  const el = document.getElementById('liquidez-hero');
  if (!el) return;
  const bal = balanceByCuenta();
  let total = 0;
  const cuentasActivas = [];
  CUENTAS_LIQUIDAS.forEach(id => {
    const cuenta = CUENTAS_BY_ID[id];
    if (!cuenta || cuenta.activo === false) return;
    const v = bal[id] || 0;
    total += v;
    cuentasActivas.push({ short: cuenta.short, valor: v });
  });
  const valEl = document.getElementById('liquidez-hero-value');
  const detEl = document.getElementById('liquidez-hero-detail');
  const badgeEl = document.getElementById('liquidez-hero-badge');
  if (valEl) valEl.textContent = fmtCOP(total);
  if (detEl) {
    detEl.innerHTML = cuentasActivas.map(c =>
      `<span class="liquidez-hero-pill"><span class="liquidez-hero-pill-label">${c.short}</span><strong>${fmtCOPShort(c.valor)}</strong></span>`
    ).join('');
  }
  if (badgeEl) {
    const n = cuentasActivas.length;
    badgeEl.textContent = `${n} cuenta${n === 1 ? '' : 's'} ${n === 1 ? 'activa' : 'activas'}`;
  }
  el.hidden = false;
}

function renderOverview() {
  renderAccionables();
  renderLiquidezHoy();
  const tot = totalsFor(STATE.filtered);
  const prev = previousMonthTotals();

  setKpi('kpi-ingresos', fmtCOP(tot.ingresos));
  setKpi('kpi-gastos', fmtCOP(tot.gastos));
  setKpi('kpi-balance', fmtCOP(tot.balance));
  setKpi('kpi-ahorro', fmtPct(tot.ahorroPct));
  // Subtítulo de período en los KPIs sensibles al filtro mes (sesión §22 cont).
  const periodLbl = periodLabelForMonth(STATE.filters.month);
  const ingresosPer = document.getElementById('kpi-ingresos-period');
  const gastosPer = document.getElementById('kpi-gastos-period');
  if (ingresosPer) ingresosPer.textContent = periodLbl;
  if (gastosPer) gastosPer.textContent = periodLbl;
  const pat = patrimonioNeto();
  setKpi('kpi-patrimonio', fmtCOP(pat.neto));
  document.getElementById('kpi-patrimonio-sub').textContent =
    `${fmtCOPShort(pat.activos)} activos − ${fmtCOPShort(pat.pasivos)} deuda`;

  setTrend('kpi-ingresos-trend', pctDelta(tot.ingresos, prev.ingresos), prev.label);
  setTrend('kpi-gastos-trend', pctDelta(tot.gastos, prev.gastos), prev.label, true);
  setTrend('kpi-balance-trend', pctDelta(tot.balance, prev.balance), prev.label);
  const prevAhorroPct = prev.ingresos > 0 ? (prev.balance / prev.ingresos) * 100 : 0;
  setTrend('kpi-ahorro-trend', tot.ahorroPct - prevAhorroPct, prev.label, false, true);

  drawGastosCategoriaChart();
  drawNominaBonosChart();
  drawPresupuestoRealChart();
  renderAlertsList(document.getElementById('alerts-list'), 4);
  drawProyeccionQuincenasChart();
  renderLastTxs();
  renderBudgetMini();
  if (typeof window.renderTimelineRio === 'function') window.renderTimelineRio();
}

function previousMonthTotals() {
  const f = STATE.filters;
  let curYm;
  if (f.month && f.month !== 'all' && f.month !== 'current') curYm = f.month;
  else { curYm = ymKey(new Date()); }
  const [y, m] = curYm.split('-').map(Number);
  const prevDate = new Date(y, m - 2, 1);
  const prevYm = ymKey(prevDate);
  const list = STATE.movimientos.filter(t => ymKey(t.fecha) === prevYm);
  const tot = totalsFor(list);
  const meses = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  return { ...tot, label: capitalize(meses[prevDate.getMonth()]) + ' ' + prevDate.getFullYear() };
}

function pctDelta(a, b) {
  if (b === 0 || !isFinite(b)) return null;
  return ((a - b) / Math.abs(b)) * 100;
}

function setKpi(id, value) {
  const el = document.getElementById(id);
  if (!el) return;
  // M4 — count-up animado solo en el PRIMER render por elemento. Re-renders
  // posteriores aplican el valor directo (sin pestañeo en filtros/cambios de
  // mes). Si el valor no es numérico (ej. '—' en loading) o si el usuario
  // tiene prefers-reduced-motion, va directo al textContent.
  const target = parseKpiNumber(value);
  const wasEmpty = !_kpiSeen.has(id);
  const reduce = typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (target !== null && wasEmpty && !reduce) {
    _kpiSeen.add(id);
    animateKpiCountUp(el, target, value);
    return;
  }
  _kpiSeen.add(id);
  el.textContent = value;
}
const _kpiSeen = new Set();
function parseKpiNumber(text) {
  if (text === null || text === undefined) return null;
  const s = String(text);
  // Detecta signo aunque haya un símbolo de moneda en medio: "-$500.000" → -500000
  const negative = /-/.test(s.split(/[\d]/)[0] || '');
  const m = s.match(/[\d.,]+/);
  if (!m) return null;
  let clean = m[0];
  // Formato Colombia: "." = miles, "," = decimal ($1.234.567 ó 12,5%)
  // Formato JS toFixed: "." = decimal (12.5%, 12.50)
  // Heurística: si hay "," → es es-CO (cambiar . por nada, , por .)
  // Si no, y hay múltiples ".", son miles. Si hay UN solo "." con 3 dígitos
  // después, también es miles ("1.234"). Si UN "." con menos de 3, es decimal.
  if (clean.includes(',')) {
    clean = clean.replace(/\./g, '').replace(/,/g, '.');
  } else {
    const parts = clean.split('.');
    if (parts.length > 2 || (parts.length === 2 && parts[1].length === 3)) {
      clean = clean.replace(/\./g, '');
    }
  }
  const n = parseFloat(clean);
  if (!Number.isFinite(n)) return null;
  return negative ? -Math.abs(n) : n;
}
function animateKpiCountUp(el, target, finalText) {
  // Duración 600ms con easeOutCubic. Si el target es 0 saltamos directo.
  if (target === 0) { el.textContent = finalText; return; }
  const start = performance.now();
  const dur = 600;
  const ease = t => 1 - Math.pow(1 - t, 3);
  // Determinamos formato observando el finalText (prefijo $, sufijo %, etc.)
  const hasMoney = /\$/.test(finalText);
  const hasPct = /%/.test(finalText);
  const negative = target < 0;
  const absTarget = Math.abs(target);
  function frame(now) {
    const t = Math.min(1, (now - start) / dur);
    const v = absTarget * ease(t);
    if (hasMoney) {
      el.textContent = (negative ? '-' : '') + '$' + Math.round(v).toLocaleString('es-CO');
    } else if (hasPct) {
      el.textContent = (negative ? '-' : '') + v.toFixed(1) + '%';
    } else {
      el.textContent = (negative ? '-' : '') + Math.round(v).toLocaleString('es-CO');
    }
    if (t < 1) requestAnimationFrame(frame);
    else el.textContent = finalText;  // valor final exacto
  }
  requestAnimationFrame(frame);
}
function setTrend(id, delta, label, invert = false, isPct = false) {
  const el = document.getElementById(id); if (!el) return;
  if (delta === null || delta === undefined || !isFinite(delta)) {
    el.textContent = '—'; el.className = 'kpi-trend kpi-trend--muted'; return;
  }
  const positive = invert ? delta < 0 : delta > 0;
  // La flecha refleja la dirección matemática del delta (▲ sube, ▼ baja).
  // El color (positive) señala bueno/malo según contexto (invert=true para Gastos).
  // Ej: Gastos +12% → ▲ rojo (subió y es malo). Gastos −5% → ▼ verde (bajó y es bueno).
  const arrow = delta === 0 ? '•' : (delta > 0 ? '▲' : '▼');
  const txt = isPct ? `${delta >= 0 ? '+' : ''}${delta.toFixed(1)} pp` : `${delta >= 0 ? '+' : ''}${delta.toFixed(1)}%`;
  el.textContent = `${arrow} ${txt} vs. ${label}`;
  el.className = 'kpi-trend ' + (positive ? 'kpi-trend--up' : 'kpi-trend--down');
}

function drawSparklines() {
  const series = totalsByMonth().slice(-6);
  if (!series.length) return;
  const labels = series.map(([k]) => k);
  drawSpark('ingresos', labels, series.map(([, v]) => v.ingresos), '#10b981');
  drawSpark('gastos', labels, series.map(([, v]) => v.gastos), '#ef4444');
  drawSpark('balance', labels, series.map(([, v]) => v.ingresos - v.gastos), '#3b82f6');
  drawSpark('ahorro', labels, series.map(([, v]) => v.ingresos > 0 ? ((v.ingresos - v.gastos) / v.ingresos) * 100 : 0), '#f59e0b');
}
function drawSpark(key, labels, data, color) {
  const canvas = document.querySelector(`canvas[data-spark="${key}"]`);
  if (!canvas) return;
  if (STATE.charts['spark_' + key]) STATE.charts['spark_' + key].destroy();
  STATE.charts['spark_' + key] = new Chart(canvas.getContext('2d'), {
    type: 'line',
    data: {
      labels, datasets: [{
        data, borderColor: color, backgroundColor: hexA(color, .12),
        borderWidth: 2, pointRadius: 0, fill: true, tension: .35,
      }]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: { legend: { display: false }, tooltip: { enabled: false } },
      scales: { x: { display: false }, y: { display: false } },
    },
  });
}

// G1 — "En qué se va la plata": doughnut del gasto del periodo por categoría.
// Reemplaza al viejo "Gastos por Cuenta (Tendencia)". Reutiliza gastosByCategoria.
function drawGastosCategoriaChart() {
  const canvas = document.getElementById('chart-gastos-categoria');
  if (!canvas) return;
  const centerEl = document.getElementById('gastos-cat-center');
  const legendEl = document.getElementById('legend-gastos-cat');
  if (STATE.charts.gastosCat) STATE.charts.gastosCat.destroy();

  const data = gastosByCategoria(STATE.filtered); // [[categoria, monto], ...] desc
  if (!data.length) {
    if (centerEl) centerEl.innerHTML = '';
    if (legendEl) legendEl.innerHTML = '<span style="color:var(--text-tertiary);font-size:var(--fs-xs)">Sin gastos en el periodo</span>';
    return;
  }
  const total = data.reduce((s, [, m]) => s + m, 0);
  const labels = data.map(([c]) => capitalize(c));
  const values = data.map(([, m]) => m);
  const colors = data.map(([c]) => (CATEGORIAS[c] || {}).color || '#94a3b8');

  STATE.charts.gastosCat = new Chart(canvas.getContext('2d'), {
    type: 'doughnut',
    data: { labels, datasets: [{ data: values, backgroundColor: colors, borderWidth: 0 }] },
    options: {
      responsive: true, maintainAspectRatio: false, cutout: '64%',
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: ctx => {
              const pct = total > 0 ? Math.round(ctx.parsed / total * 100) : 0;
              return `${ctx.label}: ${fmtCOP(ctx.parsed)} (${pct}%)`;
            },
          },
        },
      },
    },
  });

  // Total al centro del doughnut (overlay HTML absoluto, sin plugin extra).
  if (centerEl) {
    centerEl.innerHTML =
      '<span class="donut-center__label">Gasto del periodo</span>' +
      `<span class="donut-center__value">${fmtCOPShort(total)}</span>`;
  }
  // Leyenda: top 5 categorías con monto y % del total.
  if (legendEl) {
    legendEl.innerHTML = data.slice(0, 5).map(([c, m]) => {
      const pct = total > 0 ? Math.round(m / total * 100) : 0;
      const color = (CATEGORIAS[c] || {}).color || '#94a3b8';
      return `<div class="legend-item">
        <span class="dot" style="background:${color}"></span>
        <span>${capitalize(c)}</span>
        <span class="legend-amount">${fmtCOPShort(m)}</span>
        <span class="legend-pct">${pct}%</span>
      </div>`;
    }).join('');
  }
}

function prettifyYm(ym) {
  const [y, m] = ym.split('-');
  const meses = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  return `${capitalize(meses[+m - 1])} ${y.slice(2)}`;
}

// G3 — "Nómina: base vs bonos". Serie mensual (últimos N meses) de los ingresos
// con categoria='nomina', partiendo subcategoria='bono' (extraordinario, no
// recurrente) del resto (base: salario y cualquier otra subcat).
// Independiente del filtro de mes — siempre muestra la historia reciente, como
// los sparklines. Fuente de subcategorías ya existe en datos (mig_016a/b).
function nominaByMonth(months = 6) {
  const cutoff = monthsAgoKey(months);
  const map = new Map();
  STATE.movimientos.forEach(t => {
    if (t.tipo !== 'ingreso' || t.categoria !== 'nomina') return;
    const ym = ymKey(t.fecha);
    if (ym < cutoff) return;
    if (!map.has(ym)) map.set(ym, { base: 0, bono: 0 });
    if (t.subcategoria === 'bono') map.get(ym).bono += t.monto;
    else map.get(ym).base += t.monto;
  });
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
}

function drawNominaBonosChart() {
  const canvas = document.getElementById('chart-nomina-bonos');
  if (!canvas) return;
  const legendEl = document.getElementById('legend-nomina-bonos');
  const emptyEl = document.getElementById('nomina-bonos-empty');
  if (STATE.charts.nominaBonos) STATE.charts.nominaBonos.destroy();

  const data = nominaByMonth(6);
  const totalBase = data.reduce((s, [, v]) => s + v.base, 0);
  const totalBono = data.reduce((s, [, v]) => s + v.bono, 0);
  // Empty-state: sin datos de nómina en la ventana → mensaje, sin canvas roto.
  if (!data.length || (totalBase + totalBono) === 0) {
    canvas.style.display = 'none';
    if (legendEl) legendEl.innerHTML = '';
    if (emptyEl) emptyEl.hidden = false;
    return;
  }
  canvas.style.display = '';
  if (emptyEl) emptyEl.hidden = true;

  const labels = data.map(([k]) => prettifyYm(k));
  const baseColor = (CATEGORIAS.nomina || {}).color || '#10b981';
  const bonoColor = '#f59e0b';

  STATE.charts.nominaBonos = new Chart(canvas.getContext('2d'), {
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Base', data: data.map(([, v]) => v.base), backgroundColor: (ctx) => chartBarGradient(ctx, baseColor, 'x'), borderRadius: 4, stack: 'nomina', barPercentage: .64 },
        { label: 'Bono', data: data.map(([, v]) => v.bono), backgroundColor: (ctx) => chartBarGradient(ctx, bonoColor, 'x'), borderRadius: 4, stack: 'nomina', barPercentage: .64 },
      ],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: ctx => `${ctx.dataset.label}: ${fmtCOP(ctx.parsed.y)}`,
            footer: items => {
              const tot = items.reduce((s, it) => s + it.parsed.y, 0);
              return tot > 0 ? `Total mes: ${fmtCOP(tot)}` : '';
            },
          },
        },
      },
      scales: {
        x: { stacked: true, grid: { display: false }, ticks: { font: { size: 10 } } },
        y: { stacked: true, ticks: { callback: v => fmtCOPShort(v), font: { size: 9 } }, grid: { color: 'rgba(0,0,0,.04)' } },
      },
    },
  });

  // Leyenda + resumen: total base, total bono y % del bono sobre la nómina total.
  if (legendEl) {
    const totalNom = totalBase + totalBono;
    const pctBono = totalNom > 0 ? Math.round(totalBono / totalNom * 100) : 0;
    legendEl.innerHTML =
      `<div class="legend-item"><span class="dot" style="background:${baseColor}"></span><span>Base</span><span class="legend-amount">${fmtCOPShort(totalBase)}</span></div>` +
      `<div class="legend-item"><span class="dot" style="background:${bonoColor}"></span><span>Bonos</span><span class="legend-amount">${fmtCOPShort(totalBono)}</span><span class="legend-pct">${pctBono}%</span></div>`;
  }
}

// Label legible del período del filtro activo. Usado en los KPIs Total Ingresos
// y Total Gastos del Resumen para que el usuario sepa a qué mes corresponde
// el total. Resuelve 'current' / YM actual → "de este mes"; YM pasada del año
// actual → "de mayo"; otro año → "de mayo 2025"; 'all' → "todos los meses".
function periodLabelForMonth(filterMonth) {
  if (!filterMonth || filterMonth === 'all') return 'todos los meses';
  const ahora = new Date();
  const curYM = ymKey(ahora);
  if (filterMonth === 'current' || filterMonth === curYM) return 'de este mes';
  const [y, m] = filterMonth.split('-');
  const mesesLargos = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  const mesName = mesesLargos[+m - 1];
  if (!mesName) return 'del período seleccionado';
  return String(ahora.getFullYear()) === y ? `de ${mesName}` : `de ${mesName} ${y}`;
}

// Helper P2 #6 — gradient para barras de Chart.js. Devuelve un CanvasGradient
// desde un color hex base. axis='x' = barras verticales (gradient vertical:
// sólido en la base, fade al tope). axis='y' = barras horizontales (sólido a
// la izquierda, fade a la derecha). Si chartArea aún no está calculada
// (primer paint), devuelve el color base como fallback.
function chartBarGradient(context, baseColor, axis) {
  const chart = context.chart;
  const area = chart.chartArea;
  if (!area) return baseColor;
  const c = chart.ctx;
  let g;
  if (axis === 'x') {
    g = c.createLinearGradient(0, area.bottom, 0, area.top);
    g.addColorStop(0, baseColor);
    g.addColorStop(1, hexA(baseColor, 0.45));
  } else {
    g = c.createLinearGradient(area.left, 0, area.right, 0);
    g.addColorStop(0, baseColor);
    g.addColorStop(1, hexA(baseColor, 0.55));
  }
  return g;
}

// G2 — "Presupuesto vs gasto real": barras horizontales agrupadas por categoría
// (presupuesto gris + gastado con color semáforo). Reutiliza budgetVsReal().
function drawPresupuestoRealChart() {
  const canvas = document.getElementById('chart-presupuesto-real');
  if (!canvas) return;
  const emptyEl = document.getElementById('presupuesto-real-empty');
  if (STATE.charts.presupReal) STATE.charts.presupReal.destroy();

  const rows = budgetVsReal().slice(0, 8); // top 8 por % de uso
  if (!rows.length) {
    if (emptyEl) emptyEl.hidden = false;
    canvas.style.display = 'none';
    return;
  }
  if (emptyEl) emptyEl.hidden = true;
  canvas.style.display = '';

  const labels = rows.map(r => capitalize(r.cat));
  const colorReal = rows.map(r => r.cls === 'over' ? '#ef4444' : r.cls === 'warn' ? '#f59e0b' : '#10b981');

  STATE.charts.presupReal = new Chart(canvas.getContext('2d'), {
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: 'Presupuesto', data: rows.map(r => r.limit), backgroundColor: 'rgba(148,163,184,.30)', borderRadius: 4, barPercentage: .92, categoryPercentage: .68 },
        { label: 'Gastado', data: rows.map(r => r.used), backgroundColor: (ctx) => chartBarGradient(ctx, colorReal[ctx.dataIndex], 'y'), borderRadius: 4, barPercentage: .92, categoryPercentage: .68 },
      ],
    },
    options: {
      indexAxis: 'y',
      responsive: true, maintainAspectRatio: false,
      plugins: {
        legend: { position: 'top', labels: { boxWidth: 8, font: { size: 10 } } },
        tooltip: {
          callbacks: {
            label: ctx => `${ctx.dataset.label}: ${fmtCOP(ctx.parsed.x)}`,
            afterLabel: ctx => ctx.datasetIndex === 1 ? `Uso: ${rows[ctx.dataIndex].pct}% del presupuesto` : '',
          },
        },
      },
      scales: {
        x: { ticks: { callback: v => fmtCOPShort(v), font: { size: 9 } }, grid: { color: 'rgba(0,0,0,.04)' } },
        y: { grid: { display: false }, ticks: { font: { size: 10 } } },
      },
    },
  });
}

// Etiqueta corta para el eje X de la gráfica de quincenas (ej. "15 may").
function quincenaShortLabel(q) {
  const meses = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  const d = q.inicio_real || q.inicio;
  return `${d.getDate()} ${meses[d.getMonth()]}`;
}

// G3 — "Proyección a futuro": una barra por quincena con el líquido proyectado
// al cierre, coloreada por estado (cómodo/ajustado/déficit). Reemplaza al viejo
// "Histórico" + "Proyección fin de mes". Misma cadena motor que renderQuincenas.
function drawProyeccionQuincenasChart() {
  const canvas = document.getElementById('chart-proyeccion-quincenas');
  if (!canvas) return;
  const emptyEl = document.getElementById('proyeccion-quincenas-empty');
  if (STATE.charts.proyQuinc) STATE.charts.proyQuinc.destroy();

  // renderOverview puede correr antes que renderPlan, así que la cadena
  // calendario → simulación → estado se computa aquí de forma independiente,
  // con fallback ante cualquier error (mismo patrón que getObligacionesAtrasadas).
  let estados = [];
  try {
    const days = STATE.planHorizonteDias || 60;
    const eventos = buildEventCalendar(days);
    const sim = simulateBalance(eventos, days);
    const quincenas = getQuincenasEnHorizonte(days);
    estados = quincenas.map(q => getEstadoQuincena(q, eventos, sim.snapshots));
  } catch (e) {
    estados = [];
  }
  if (!estados.length) {
    if (emptyEl) emptyEl.hidden = false;
    canvas.style.display = 'none';
    return;
  }
  if (emptyEl) emptyEl.hidden = true;
  canvas.style.display = '';

  const colorByEstado = { comodo: '#10b981', ajustado: '#f59e0b', deficit: '#ef4444' };
  const labels = estados.map(e => quincenaShortLabel(e.quincena));
  const values = estados.map(e => e.liquidoFinal);
  const colors = estados.map(e => colorByEstado[e.estado] || '#94a3b8');

  STATE.charts.proyQuinc = new Chart(canvas.getContext('2d'), {
    type: 'bar',
    data: { labels, datasets: [{ data: values, backgroundColor: (ctx) => chartBarGradient(ctx, colors[ctx.dataIndex], 'x'), borderRadius: 6, barPercentage: .62 }] },
    options: {
      responsive: true, maintainAspectRatio: false,
      onClick: () => switchSection('plan'),
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: ctx => `Líquido al cierre: ${fmtCOP(ctx.parsed.y)}`,
            afterLabel: ctx => {
              const est = estados[ctx.dataIndex];
              const txt = { comodo: 'Cómodo', ajustado: 'Ajustado', deficit: 'Déficit' }[est.estado] || est.estado;
              return `Estado: ${txt}`;
            },
          },
        },
      },
      scales: {
        x: { grid: { display: false }, ticks: { font: { size: 10 } } },
        y: { ticks: { callback: v => fmtCOPShort(v), font: { size: 9 } }, grid: { color: 'rgba(0,0,0,.04)' } },
      },
    },
  });
}

function renderLastTxs() {
  const tbody = document.getElementById('overview-tx-body');
  const list = STATE.filtered.slice(0, 6);
  if (!list.length) {
    tbody.innerHTML = `<div class="tx-feed-empty">Sin transacciones en el periodo.</div>`;
    return;
  }
  tbody.innerHTML = list.map(t => txCompactRow(t)).join('');
}

// ── Drill MODAL para KPI ingresos/gastos (refactor 2026-05-23).
// Click en card "Total Ingresos" / "Total Gastos" → abre modal con la lista
// del periodo (STATE.filtered, NO toca STATE.filters globales). Reusa
// .modal-backdrop / .modal estándar — hereda fadein del backdrop y modalIn
// del modal (scale + slide). Cerrar (×, click backdrop, Escape) no deja
// filtro residual en el dashboard.
let _kpiDrillOpenFor = null;
function toggleKpiDrill(kpi) {
  if (_kpiDrillOpenFor === kpi) { closeKpiDrill(); return; }
  openKpiDrillModal(kpi);
}
function openKpiDrillModal(kpi) {
  const backdrop = document.getElementById('kpi-modal-backdrop');
  const titleEl = document.getElementById('kpi-modal-title');
  const bodyEl = document.getElementById('kpi-modal-body');
  if (!backdrop || !titleEl || !bodyEl) return;
  _kpiDrillOpenFor = kpi;
  const tipo = kpi === 'ingresos' ? 'ingreso' : 'gasto';
  const label = kpi === 'ingresos' ? 'Ingresos del periodo' : 'Gastos del periodo';
  // t.fecha es Date object (parseRow lo convierte); t.fechaStr es el YMD string.
  // Sort lexicográfico sobre fechaStr = sort cronológico correcto (formato ISO).
  const list = STATE.filtered.filter(t => t.tipo === tipo)
    .slice().sort((a,b) => (b.fechaStr || '').localeCompare(a.fechaStr || ''));
  const total = list.reduce((s,t) => s + (Number(t.monto) || 0), 0);
  titleEl.textContent = label;
  if (!list.length) {
    bodyEl.innerHTML = `<div class="kpi-drill-empty">Sin ${kpi} en el periodo.</div>`;
  } else {
    const sign = tipo === 'ingreso' ? '+' : '−';
    const summary = `<div class="kpi-drill-summary">
      <span>${list.length} movimiento${list.length === 1 ? '' : 's'}</span>
      <strong class="tx-amount tx-amount--${tipo === 'ingreso' ? 'in' : 'out'}">${sign}${fmtCOP(total)}</strong>
    </div>`;
    const rows = list.map(t => txCompactRow(t)).join('');
    bodyEl.innerHTML = summary + `<div class="tx-feed">${rows}</div>`;
  }
  backdrop.hidden = false;
  // Resaltar la card del KPI activo en el grid (visual feedback al volver).
  document.querySelectorAll('.kpi-card').forEach(c => {
    c.classList.toggle('is-expanded', c.dataset.kpi === kpi);
  });
}
function closeKpiDrill() {
  _kpiDrillOpenFor = null;
  const backdrop = document.getElementById('kpi-modal-backdrop');
  if (backdrop) backdrop.hidden = true;
  document.querySelectorAll('.kpi-card.is-expanded').forEach(c => c.classList.remove('is-expanded'));
}

// ── User card popover (sidebar footer) ──
// Menú simple con:
//   - Sincronizar ahora (dispara el handler de #btn-refresh)
//   - Info de última actualización
// Click outside cierra. Escape cierra.
// NOTA sesión §24: theme picker eliminado. El dashboard usa un único lenguaje
// visual (editorial) hardcodeado en <html data-theme="editorial">. Los bloques
// [data-theme="dark|banco|neon|sunset"] en styles.css quedan inertes.
function initUserCardPopover() {
  const btn = document.getElementById('user-card-btn');
  const pop = document.getElementById('user-popover');
  if (!btn || !pop) return;

  const close = () => {
    pop.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
  };
  const open = () => {
    // Refresca el timestamp en el popover desde el span del footer
    const last = document.getElementById('last-update');
    const popLast = document.getElementById('user-pop-last');
    if (last && popLast) popLast.textContent = last.textContent.replace(/^Última:\s*/, '') || '—';
    pop.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
  };

  btn.addEventListener('click', e => {
    e.stopPropagation();
    pop.hidden ? open() : close();
  });

  // Item: Sincronizar ahora → click programático a btn-refresh.
  // Mismo fix #21: cerrar el drawer mobile antes del click programático.
  const itemSync = document.getElementById('user-pop-sync');
  if (itemSync) itemSync.addEventListener('click', () => {
    close();
    document.getElementById('app')?.classList.remove('menu-open');
    const rbtn = document.getElementById('btn-refresh');
    if (rbtn) rbtn.click();
  });

  // Click outside cierra.
  document.addEventListener('click', e => {
    if (pop.hidden) return;
    if (e.target === btn || btn.contains(e.target)) return;
    if (pop.contains(e.target)) return;
    close();
  });
  // Escape cierra.
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !pop.hidden) close();
  });
}

function txCompactRow(t) {
  // Feed row con avatar circular (P2 #9). Conserva el pill de cuenta con color
  // del banco — el usuario lo prefiere así sobre el estilo Lovable plano.
  const cuentaId = t.tipo === 'ingreso' ? t.cuenta_destino : t.cuenta_origen;
  const cuenta = CUENTAS_BY_ID[cuentaId];
  const cuentaPill = cuenta
    ? `<span class="tx-pill tx-pill--${bankClass(cuenta.banco)}">${cuenta.short}</span>`
    : '';
  // Avatar: ícono + clase semántica que pinta el fondo del círculo.
  const avatarMap = {
    gasto:         { ico: '−', cls: 'tx-feed-avatar--gasto' },
    ingreso:       { ico: '↑', cls: 'tx-feed-avatar--ingreso' },
    transferencia: { ico: '⇄', cls: 'tx-feed-avatar--transfer' },
    pago_tc:       { ico: '⇄', cls: 'tx-feed-avatar--paytc' },
  };
  const av = avatarMap[t.tipo] || avatarMap.gasto;
  // Signo del monto
  const signTxt = t.tipo === 'gasto' ? `−${fmtCOP(t.monto)}`
    : t.tipo === 'ingreso' ? `+${fmtCOP(t.monto)}`
    : fmtCOP(t.monto);
  const amountCls = t.tipo === 'gasto' ? 'tx-amount--out'
    : t.tipo === 'ingreso' ? 'tx-amount--in'
    : t.tipo === 'pago_tc' ? 'tx-amount--paytc'
    : 'tx-amount--transfer';
  const catColor = (CATEGORIAS[t.categoria] || {}).color || '#94a3b8';
  const catTag = t.categoria
    ? `<span class="cat-tag" style="--brand-primary:${catColor}">${capitalize(t.categoria)}</span>`
    : '';
  const desc = t.descripcion || t.merchant || '—';
  const descShort = desc.length > 40 ? desc.slice(0, 40) + '…' : desc;
  // a11y: nombre accesible descriptivo para el row clickeable (role=button).
  // Sin esto el lector de pantalla concatena los hijos sueltos sin contexto.
  const tipoLabel = { gasto: 'Gasto', ingreso: 'Ingreso', transferencia: 'Transferencia', pago_tc: 'Pago de tarjeta' }[t.tipo] || 'Movimiento';
  const ariaLabel = `${tipoLabel}: ${desc}, ${signTxt}` +
    `${t.categoria ? ', ' + capitalize(t.categoria) : ''}` +
    `${cuenta ? ', ' + cuenta.short : ''}, ${fmtDate(t.fecha)}. Pulsa para editar.`;
  return `<div class="tx-feed-row" data-id="${t.id}" role="button" tabindex="0" aria-label="${escHtml(ariaLabel)}">
    <div class="tx-feed-avatar ${av.cls}" aria-hidden="true">${av.ico}</div>
    <div class="tx-feed-body">
      <div class="tx-feed-desc">${escHtml(descShort)}</div>
      <div class="tx-feed-meta">
        ${catTag}
        ${cuentaPill}
        <span class="tx-feed-date">${fmtDate(t.fecha)}</span>
      </div>
    </div>
    <div class="tx-feed-amount tx-amount ${amountCls}">${signTxt}</div>
  </div>`;
}
function bankClass(b) {
  const x = (b || '').toLowerCase();
  if (x.includes('banco_a') || x.includes('banco a')) return 'banco_a';
  if (x.includes('banco_b') || x.includes('banco b')) return 'banco_b';
  if (x.includes('banco_c') || x.includes('banco c')) return 'banco_c';
  return 'efectivo';
}

// Helper compartido: cruza los presupuestos configurados con el gasto real del
// periodo filtrado. Devuelve filas {cat, limit, used, pct, cls} ordenadas por %
// de uso desc. Lo consumen renderBudgetMini (lista) y drawPresupuestoRealChart.
function budgetVsReal() {
  const gastosCat = Object.fromEntries(gastosByCategoria(STATE.filtered));
  return Object.entries(STATE.config.presupuestos)
    .filter(([, limit]) => limit > 0)
    .map(([cat, limit]) => {
      const used = gastosCat[cat] || 0;
      const pct = limit > 0 ? Math.round((used / limit) * 100) : 0;
      const cls = pct > 100 ? 'over' : pct > 80 ? 'warn' : 'ok';
      return { cat, limit, used, pct, cls };
    })
    .sort((a, b) => b.pct - a.pct);
}

function renderBudgetMini() {
  const gastosCat = Object.fromEntries(gastosByCategoria(STATE.filtered));
  const cats = budgetVsReal();

  const top = cats.slice(0, 5);
  const list = document.getElementById('budget-mini-list');
  // Quick Win #2 — empty state: si no hay ningún presupuesto configurado,
  // ofrecer un acceso directo a la sección Presupuestos en vez de silencio.
  if (!cats.length) {
    list.innerHTML = `<div style="text-align:center;padding:18px 12px;color:var(--text-tertiary);font-size:var(--fs-sm)">
      Aún no has configurado presupuestos.<br>
      <a href="#" class="card-link" data-section="budget" style="display:inline-block;margin-top:6px">Ir a Presupuestos →</a>
    </div>`;
    document.getElementById('budget-mini-summary').innerHTML = '';
    return;
  }
  list.innerHTML = top.map(b => {
    const cls = b.pct > 100 ? 'over' : b.pct > 80 ? 'warn' : 'ok';
    const fillColor = cls === 'over' ? '#ef4444' : cls === 'warn' ? '#f59e0b' : '#10b981';
    const meta = CATEGORIAS[b.cat] || { color: '#94a3b8', icon: '•' };
    return `<div class="budget-mini-row-wrap">
      <div class="budget-mini-row">
        <span class="icon-wrap" style="background:${hexA(meta.color, .12)};color:${meta.color}">${meta.icon}</span>
        <span>
          <span class="budget-mini-name">${capitalize(b.cat)}</span><br>
          <span class="budget-mini-amounts">${fmtCOP(b.used)} / ${fmtCOP(b.limit)}</span>
        </span>
        <span class="budget-mini-pct budget-mini-pct--${cls}">${b.pct}%</span>
      </div>
      <div class="budget-mini-bar"><div class="budget-mini-bar-fill" style="width:${Math.min(b.pct, 100)}%;background:${fillColor}"></div></div>
    </div>`;
  }).join('');

  const totalLimit = Object.values(STATE.config.presupuestos).reduce((s, n) => s + n, 0);
  const totalGasto = Object.values(gastosCat).reduce((s, n) => s + n, 0);
  const totalPct = totalLimit > 0 ? Math.round(totalGasto / totalLimit * 100) : 0;

  document.getElementById('budget-mini-summary').innerHTML = `
    <div class="summary-block"><span class="summary-label">Total presupuestado</span><span class="summary-amount">${fmtCOP(totalLimit)}</span></div>
    <div class="summary-block"><span class="summary-label">Total gastado</span><span class="summary-amount">${fmtCOP(totalGasto)}</span></div>
    <div class="summary-block" style="text-align:right"><span class="summary-label">Del presupuesto</span><span class="summary-amount" style="color:${totalPct > 100 ? '#ef4444' : '#10b981'}">${totalPct}%</span></div>
  `;
}

// =============================================================================
// SECTION: TRANSACTIONS
// =============================================================================
function renderTransactions() {
  const tbody = document.getElementById('tx-table-body');
  const sorted = sortListBy(STATE.filtered, STATE.sort.key, STATE.sort.dir);
  const start = (STATE.page - 1) * CONFIG.ROWS_PER_PAGE;
  const page = sorted.slice(start, start + CONFIG.ROWS_PER_PAGE);
  if (!page.length) { tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;padding:24px;color:var(--text-tertiary)">Sin transacciones.</td></tr>`; }
  else { tbody.innerHTML = page.map(t => txFullRow(t)).join(''); }
  renderPagination(sorted.length);

  document.querySelectorAll('#tx-table th.sortable').forEach(th => {
    th.classList.remove('asc', 'desc');
    if (th.dataset.sort === STATE.sort.key) {
      th.classList.add(STATE.sort.dir);
      th.setAttribute('aria-sort', STATE.sort.dir === 'asc' ? 'ascending' : 'descending');
    } else {
      th.setAttribute('aria-sort', 'none');
    }
  });

  // Footer-summary: sumas sobre TODAS las filas filtradas (no solo las de la
  // página actual). Útil para "cuánto gasté en X categoría", etc.
  renderTransactionsFooter(STATE.filtered);
}

function renderTransactionsFooter(rows) {
  const footer = document.getElementById('tx-footer-summary');
  if (!footer) return;
  if (!rows || !rows.length) {
    footer.hidden = true;
    return;
  }
  footer.hidden = false;
  let ingresos = 0, gastos = 0, pagoTC = 0;
  rows.forEach(t => {
    const m = Number(t.monto) || 0;
    if (t.tipo === 'ingreso') ingresos += m;
    else if (t.tipo === 'gasto') gastos += m;
    else if (t.tipo === 'pago_tc') pagoTC += m;
    // transferencias internas: no afectan el neto financiero
  });
  const neto = ingresos - gastos;
  document.getElementById('tx-footer-count').textContent = rows.length;
  document.getElementById('tx-footer-ingresos').textContent = fmtCOP(ingresos);
  document.getElementById('tx-footer-gastos').textContent = fmtCOP(gastos);
  document.getElementById('tx-footer-paytc').textContent = fmtCOP(pagoTC);
  const netoEl = document.getElementById('tx-footer-neto');
  netoEl.textContent = (neto >= 0 ? '+' : '') + fmtCOP(neto).replace('−', '-');
  netoEl.style.color = neto >= 0 ? '#10b981' : '#ef4444';
}

function txFullRow(t) {
  const cuentaId = t.tipo === 'ingreso' ? t.cuenta_destino : t.cuenta_origen;
  const cuenta = CUENTAS_BY_ID[cuentaId];
  const cuentaPill = cuenta
    ? `<span class="tx-pill tx-pill--${bankClass(cuenta.banco)}">${cuenta.short}</span>`
    : `<span class="tx-pill">—</span>`;
  const tipoLabel = t.tipo === 'pago_tc' ? 'Pago TC' : capitalize(t.tipo);
  // Flecha como en el feed del Resumen — consistencia visual entre tabla y
  // feed. La flecha + el color del pill comunican el tipo a un vistazo.
  const tipoIcoMap = { gasto: '−', ingreso: '+', transferencia: '⇄', pago_tc: '↪' };
  const tipoIco = tipoIcoMap[t.tipo] || '•';
  const tipoPill = `<span class="tx-pill tx-pill--tipo tx-pill--tipo-${t.tipo}"><span class="tx-tipo-ico" aria-hidden="true">${tipoIco}</span>${tipoLabel}</span>`;
  const sign = t.tipo === 'gasto' ? `-${fmtCOP(t.monto)}`
    : t.tipo === 'ingreso' ? `+${fmtCOP(t.monto)}`
      : t.tipo === 'pago_tc' ? `↪ ${fmtCOP(t.monto)}`
        : `↔ ${fmtCOP(t.monto)}`;
  const cls = t.tipo === 'gasto' ? 'tx-amount--out'
    : t.tipo === 'ingreso' ? 'tx-amount--in'
      : t.tipo === 'pago_tc' ? 'tx-amount--paytc' : 'tx-amount--transfer';
  const catMeta = CATEGORIAS[t.categoria] || {};
  const catColor = catMeta.color || '#94a3b8';
  const catIcon = catMeta.icon || '';
  // Bugs #29 #30 del audit qa-tester 2026-05-23: descripcion/merchant y
  // subcategoria interpolados raw → si entrara un `<` en una descripción del
  // Sheet, rompía layout. Patrón consistente con txCompactRow que sí escapa.
  // Sesión 2026-05-24 §21: emoji de categoría reemplaza el punto de color en
  // .cat-tag::before. El campo CATEGORIAS[cat].icon ya existía pero no se
  // renderizaba en la tabla. aria-hidden porque el texto sigue siendo la
  // fuente para screen readers.
  const cat = t.categoria
    ? `<span class="cat-tag" style="--brand-primary:${catColor}">${catIcon ? `<span class="cat-tag-emoji" aria-hidden="true">${catIcon}</span>` : ''}${capitalize(t.categoria)}${t.subcategoria ? ` · ${escHtml(t.subcategoria)}` : ''}</span>`
    : `<span class="cat-tag">—</span>`;
  const desc = t.descripcion || t.merchant || '—';
  const descTrunc = desc.length > 50 ? desc.slice(0, 50) + '…' : desc;
  const descTruncEsc = escHtml(descTrunc);
  // #47: badge 👁 inline cuando el mov está revisado, y botón toggle en las
  // acciones de la fila. El badge es discreto (opacity .6) para no robar
  // atención sobre los no revisados. El botón usa data-toggle-rev para
  // el handler delegado de la tabla.
  const revBadge = t.revisado
    ? '<span class="tx-rev-badge" title="Revisado">✓</span>'
    : '';
  const revBtn = t.revisado
    ? `<button class="row-rev row-rev--on" data-toggle-rev="${t.id}" aria-label="Desmarcar como revisado" title="Desmarcar revisado"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12z" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="3" fill="currentColor"/></svg></button>`
    : `<button class="row-rev" data-toggle-rev="${t.id}" aria-label="Marcar como revisado" title="Marcar revisado"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8S1 12 1 12z" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="2"/></svg></button>`;
  // N1 — los data-label permiten el modo "cards apilables" en mobile (CSS
  // reglas en .tx-table en styles.css convierten cada <tr> en bloque).
  return `<tr data-id="${t.id}" class="${t.revisado ? 'tx-row--revisado' : ''}">
    <td data-label="Fecha">${fmtDate(t.fecha)}</td>
    <td data-label="Tipo">${tipoPill}</td>
    <td data-label="Descripción">${revBadge}${descTruncEsc}</td>
    <td data-label="Categoría">${cat}</td>
    <td data-label="Cuenta">${cuentaPill}</td>
    <td class="ta-r" data-label="Monto"><span class="tx-amount ${cls}">${sign}</span></td>
    <td class="tx-row-actions"><span class="tx-row-actions__group">${revBtn}<button class="row-edit" data-edit="${t.id}" aria-label="Editar movimiento" title="Editar"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></button></span><button class="row-del" data-del-tx="${t.id}" aria-label="Borrar movimiento" title="Borrar"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2m3 0v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6h14z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M10 11v6M14 11v6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg></button></td>
  </tr>`;
}

// #47: toggle revisado desde la tabla de transacciones. Usa el endpoint
// update_movimiento (whitelist incluye 'revisado' tras la entrada #47). El
// optimistic update refleja el cambio al instante; el refresh CSV a los 5s
// reconcilia. Si el backend falla, revierte el flag local y muestra toast error.
async function toggleRevisado(movId) {
  const t = STATE.movimientos.find(m => m.id === movId);
  if (!t) { toast('Movimiento no encontrado', 'error'); return; }
  const nuevoValor = !t.revisado;
  // Optimistic update
  t.revisado = nuevoValor;
  applyFilters();
  try {
    const r = await postConfig('update_movimiento', {
      id: movId,
      fields: { revisado: nuevoValor },
    });
    if (!r.ok) throw new Error(r.error || 'desconocido');
    toast(nuevoValor ? '👁 Marcado revisado' : 'Desmarcado');
  } catch (err) {
    // Revertir
    t.revisado = !nuevoValor;
    applyFilters();
    toast('No se pudo actualizar revisado: ' + err.message, 'error');
  }
}

// ── BORRAR MOVIMIENTO (feature P1) ───────────────────────────────────────────
// Caso de uso: el OCR creó un duplicado y hoy hay que abrir Google Sheets para
// borrarlo a mano. Este flujo lo hace desde el dashboard con un modal de
// confirmación (NUNCA confirm() nativo) + optimistic update.

// Detecta si un movimiento está VINCULADO al ciclo de deuda/préstamo, de modo
// que borrarlo dejaría una contraparte inconsistente. Dos formas de vínculo:
//
//   1. El mov ES un abono/reembolso — su columna `notas` contiene
//      `link_prestamo:<id>` o `link_deuda:<id>` apuntando al préstamo/deuda
//      que parcial o totalmente salda. Borrarlo deja ese préstamo/deuda con
//      marcas `saldado:`/`pagada:` en notas pero sin el movimiento de respaldo.
//
//   2. El mov ES la deuda/préstamo raíz — otros movimientos lo referencian con
//      `link_prestamo:<este_id>` / `link_deuda:<este_id>`. Borrarlo deja esos
//      abonos apuntando a un id inexistente.
//
// Devuelve { vinculado: bool, motivo: string } — `motivo` es texto para el
// aviso del modal. NO se hace cleanup automático en cascada (decisión de la
// primera versión, documentada también en deleteMovimiento de config_dashboard.gs):
// el usuario decide informado, el backend borra solo la fila pedida.
function detectarVinculoMovimiento(mov) {
  if (!mov) return { vinculado: false, motivo: '' };
  const notas = String(mov.notas || '');

  // Forma 1 — el mov es un abono que apunta a otro.
  const apuntaA = notas.match(/link_(?:prestamo|deuda):([^\s,;]+)/);
  if (apuntaA) {
    const padre = STATE.movimientos.find(m => m.id === apuntaA[1]);
    const quien = padre
      ? (padre.descripcion || padre.merchant || padre.id)
      : apuntaA[1];
    return {
      vinculado: true,
      motivo: `Este movimiento es un abono vinculado a "${quien}". Si lo borrás, ese préstamo/deuda quedará marcado como pagado sin su movimiento de respaldo. Revisá la contraparte manualmente.`,
    };
  }

  // Forma 2 — el mov es la deuda/préstamo raíz referenciada por abonos.
  const abonos = STATE.movimientos.filter(m => {
    if (m.id === mov.id) return false;
    return String(m.notas || '').includes('link_prestamo:' + mov.id) ||
           String(m.notas || '').includes('link_deuda:' + mov.id);
  });
  if (abonos.length) {
    return {
      vinculado: true,
      motivo: `${abonos.length} movimiento(s) de abono/reembolso apuntan a este registro. Si lo borrás, esos abonos quedarán huérfanos (apuntando a un id inexistente). Revisalos manualmente.`,
    };
  }

  return { vinculado: false, motivo: '' };
}

function openDeleteTxModal(id) {
  const t = STATE.movimientos.find(x => x.id === id);
  if (!t) { toast('Movimiento no encontrado', 'error'); return; }
  STATE.txDeleting = id;

  const tipoLabel = t.tipo === 'pago_tc' ? 'Pago TC' : capitalize(t.tipo);
  const desc = t.descripcion || t.merchant || '—';
  const summary = document.getElementById('delete-tx-summary');
  summary.innerHTML = `
    <dt>Fecha</dt><dd>${fmtDate(t.fecha)}</dd>
    <dt>Tipo</dt><dd>${tipoLabel}</dd>
    <dt>Monto</dt><dd>${fmtCOP(t.monto)}</dd>
    <dt>Descripción</dt><dd>${desc}</dd>
  `;

  const warnEl = document.getElementById('delete-tx-warn');
  const vinculo = detectarVinculoMovimiento(t);
  if (vinculo.vinculado) {
    warnEl.textContent = vinculo.motivo;
    warnEl.hidden = false;
  } else {
    warnEl.textContent = '';
    warnEl.hidden = true;
  }

  const status = document.getElementById('delete-tx-modal-status');
  status.textContent = '';
  status.style.color = '';
  const confirmBtn = document.getElementById('delete-tx-modal-confirm');
  confirmBtn.disabled = false;
  confirmBtn.textContent = 'Borrar';
  document.getElementById('delete-tx-modal-backdrop').hidden = false;
}

function closeDeleteTxModal() {
  const bd = document.getElementById('delete-tx-modal-backdrop');
  if (bd) bd.hidden = true;
  STATE.txDeleting = null;
}

async function confirmDeleteTx() {
  const id = STATE.txDeleting;
  if (!id) return;
  const t = STATE.movimientos.find(x => x.id === id);
  if (!t) { toast('Movimiento no encontrado', 'error'); closeDeleteTxModal(); return; }

  const status = document.getElementById('delete-tx-modal-status');
  const confirmBtn = document.getElementById('delete-tx-modal-confirm');
  confirmBtn.disabled = true;
  confirmBtn.textContent = 'Borrando…';
  status.textContent = '';
  status.style.color = '';

  try {
    const r = await postConfig('delete_movimiento', { id });
    if (!r.ok || !r.deleted) throw new Error(r.error || 'no se pudo borrar');

    // Optimistic update: sacar de STATE.movimientos y re-renderizar.
    const idx = STATE.movimientos.findIndex(m => m.id === id);
    if (idx >= 0) STATE.movimientos.splice(idx, 1);
    applyFilters();
    closeDeleteTxModal();
    toast('🗑 Movimiento borrado');
  } catch (err) {
    status.textContent = '❌ Error: ' + (err.message || 'no se pudo borrar');
    status.style.color = '#ef4444';
    confirmBtn.disabled = false;
    confirmBtn.textContent = 'Borrar';
  }
}

function sortListBy(list, key, dir) {
  const m = dir === 'asc' ? 1 : -1;
  const out = list.slice();
  out.sort((a, b) => {
    if (key === 'fecha') return (a.timestamp - b.timestamp) * m;
    if (key === 'monto') return (a.monto - b.monto) * m;
    // Bug #9 del audit qa-tester 2026-05-23: la columna Descripción renderiza
    // `t.descripcion || t.merchant || '—'`, pero sortListBy usaba solo `t[key]`
    // → filas con descripcion="Café" y merchant="" sorteaban como "" aunque
    // visualmente tenían texto. Fix: para key='descripcion', usar el mismo
    // fallback que el render.
    if (key === 'descripcion') {
      const av = a.descripcion || a.merchant || '';
      const bv = b.descripcion || b.merchant || '';
      return String(av).localeCompare(String(bv)) * m;
    }
    return String(a[key] || '').localeCompare(String(b[key] || '')) * m;
  });
  return out;
}

function renderPagination(total) {
  const pages = Math.ceil(total / CONFIG.ROWS_PER_PAGE);
  const c = document.getElementById('table-pagination');
  if (pages <= 1) { c.innerHTML = ''; return; }
  let h = `<button ${STATE.page <= 1 ? 'disabled' : ''} data-page="${STATE.page - 1}">‹</button>`;
  for (let i = 1; i <= pages; i++) {
    if (i === 1 || i === pages || Math.abs(i - STATE.page) <= 1) {
      h += `<button class="${i === STATE.page ? 'active' : ''}" data-page="${i}">${i}</button>`;
    } else if (Math.abs(i - STATE.page) === 2) {
      h += `<span style="padding:0 6px;color:var(--text-tertiary)">…</span>`;
    }
  }
  h += `<button ${STATE.page >= pages ? 'disabled' : ''} data-page="${STATE.page + 1}">›</button>`;
  c.innerHTML = h;
}

// =============================================================================
// SECTION: ACCOUNTS
// =============================================================================
// Orden visual de las cards en la sección Cuentas (sesión 2026-05-24 §21).
// Agrupa por banco: banco_a → banco_b → banco_c → virtuales/efectivo.
// Dentro de cada grupo se preserva el orden de CUENTAS (sort estable vía idx).
// Las virtuales tienen orden explícito al final: yo_debo, me_deben, compras, efectivo.
function bancoSortKey(c) {
  const banco = (c.banco || '').toLowerCase();
  if (banco === 'banco_a') return 1;
  if (banco === 'banco_b') return 2;
  if (banco === 'banco_c' || banco === 'banco_c') return 3;
  return 4;
}
const VIRTUAL_ORDER = {
  cuentas_por_pagar: 1,
  cuentas_por_cobrar: 2,
  compras_proyectadas: 3,
  efectivo: 4,
};

function renderAccounts() {
  const grid = document.getElementById('accounts-grid');
  if (!grid) return;
  const balances = balanceByCuenta();
  const cuentasPrincipales = CUENTAS
    .filter(c => !c.asociada_a && c.activo !== false)
    .map((c, idx) => ({ c, idx }))
    .sort((a, b) => {
      const ka = bancoSortKey(a.c);
      const kb = bancoSortKey(b.c);
      if (ka !== kb) return ka - kb;
      if (ka === 4) {
        const oa = VIRTUAL_ORDER[a.c.id] || 99;
        const ob = VIRTUAL_ORDER[b.c.id] || 99;
        if (oa !== ob) return oa - ob;
      }
      return a.idx - b.idx;
    })
    .map(x => x.c);
  grid.innerHTML = cuentasPrincipales.map(c => {
    const saldo = balances[c.id] || 0;
    const isPasivo = c.naturaleza === 'pasivo';
    let extra = '';
    let interactive = false;
    if (isPasivo && c.limite) {
      const pct = (saldo / c.limite) * 100;
      extra = `<div class="account-meta">Cupo usado: ${fmtPct(pct)} de ${fmtCOPShort(c.limite)}</div>
               <div class="account-bar"><div class="account-bar-fill" style="width:${Math.min(pct, 100)}%;background:${pct > 80 ? '#ef4444' : '#f59e0b'}"></div></div>`;
    } else if (c.tipo === 'cdt') {
      extra = `<div class="account-meta">CDT — vence pronto. Liquida a Nu Ahorros.</div>`;
    } else if (c.id === 'compras_proyectadas') {
      // Card especial: enriquece con info del módulo Compras planeadas (wishlist).
      const activas = (STATE.compras || []).filter(x => x.estado !== 'ejecutada' && x.estado !== 'cancelada');
      const totalEstimado = activas.reduce((s, x) => s + (x.monto_estimado || 0), 0);
      const totalAhorrado = activas.reduce((s, x) => s + (x.ahorrado || 0), 0);
      const cuentaProgressPct = totalEstimado > 0 ? Math.min(100, (saldo / totalEstimado) * 100) : 0;
      if (activas.length === 0) {
        extra = `<div class="account-meta">Sin compras planeadas. Crea una en la sección <strong>Compras</strong>.</div>`;
      } else {
        const proxima = activas.slice().sort((a, b) =>
          (a.fecha_objetivo || '9999').localeCompare(b.fecha_objetivo || '9999'),
        )[0];
        extra = `
          <div class="account-meta">
            <strong>${activas.length}</strong> ${activas.length === 1 ? 'compra activa' : 'compras activas'} · estimadas <strong>${fmtCOPShort(totalEstimado)}</strong>
          </div>
          <div class="account-bar"><div class="account-bar-fill" style="width:${cuentaProgressPct}%;background:${cuentaProgressPct >= 100 ? '#10b981' : 'var(--brand-primary,#6d5cf7)'}"></div></div>
          <div class="account-meta-sub">
            En cuenta: <strong>${fmtCOP(saldo)}</strong> · asignado en wishlist: <strong>${fmtCOP(totalAhorrado)}</strong>
          </div>
          ${proxima && proxima.fecha_objetivo ? `<div class="account-meta-sub">Próxima: <em>${escHtml(proxima.nombre)}</em> (${fmtFechaCorta(proxima.fecha_objetivo)})</div>` : ''}
        `;
      }
      interactive = true;
    } else if (c.tipo === 'cajita') {
      const cuentaPadre = c.banco === 'banco_a' ? 'BC Ahorros' : 'Nu Ahorros';
      extra = `<div class="account-meta">Sub-cuenta dentro de ${cuentaPadre}</div>`;
    }
    // TODA cuenta ahora es clickeable y abre el modal de detalle, excepto
    // compras_proyectadas que mantiene su navegación directa a la sección Compras.
    const goSection = (c.id === 'compras_proyectadas') ? 'compras' : '';
    const dataAttrs = goSection
      ? ` data-go-section="${goSection}"`
      : ` data-cuenta-id="${c.id}"`;
    const isClickable = interactive || c.id !== 'compras_proyectadas';
    const cls = 'account-card' + (isClickable ? ' account-card--interactive' : '');
    const hideCardId = `account-card:${c.id}`;
    return `<div class="${cls}" data-hide-card-id="${hideCardId}"${dataAttrs} style="--account-color:${c.color}">
      ${bancoLogoHTML(c)}
      ${hideBtnHTML(hideCardId)}
      <span class="account-bank">${c.banco}</span>
      <h4 class="account-name">${c.short}</h4>
      ${c.last_4 ? `<span class="account-mask">•••• ${c.last_4}</span>` : ''}
      <div class="account-saldo ${isPasivo ? 'account-saldo--debt' : ''}">${fmtCOP(saldo)}</div>
      ${extra}
    </div>`;
  }).join('') +
    `<button type="button" class="account-card account-card--add" id="account-add-card">
       <span class="account-add-icon">+</span>
       <span class="account-add-label">Agregar cuenta</span>
     </button>`;

  // Botón "+ Agregar cuenta" → modal de creación (Fase 3 — CRUD de cuentas).
  document.getElementById('account-add-card')?.addEventListener('click', () => openCuentaEditModal(null));

  // Hacer click en la card de compras_proyectadas → ir a sección Compras.
  grid.querySelectorAll('[data-go-section]').forEach(el => {
    el.addEventListener('click', () => switchSection(el.dataset.goSection));
  });
  // Click en cualquier otra cuenta → abrir modal de detalle con evolución y
  // últimos movimientos.
  grid.querySelectorAll('[data-cuenta-id]').forEach(el => {
    el.addEventListener('click', () => openCuentaModal(el.dataset.cuentaId));
  });

  // ── Patrimonio Hero (KPI + sparkline 12m + delta + tendencia) ──
  renderPatrimonioHero();
  // ── Composición (donut Líquido / Cajitas / Deuda TC) ──
  renderPatrimonioComposicion();
}

// Construye la serie de patrimonio neto de los últimos N meses usando el motor
// histórico (patrimonioNetoAt) — NO la aproximación de runningNet que ignoraba
// deuda TC e intereses. Devuelve [{ym, fechaYMD, neto}, ...] orden ascendente.
function patrimonioSerieMensual(meses) {
  const out = [];
  const hoy = new Date();
  for (let i = meses - 1; i >= 0; i--) {
    const d = new Date(hoy.getFullYear(), hoy.getMonth() - i + 1, 0); // último día del mes
    // Si el último día es HOY o después → usamos HOY como punto.
    const cap = hoy < d ? hoy : d;
    const ymd = dateToYMD(cap);
    out.push({
      ym: ymKey(d),
      fechaYMD: ymd,
      neto: patrimonioNetoAt(ymd).neto,
    });
  }
  return out;
}

function renderPatrimonioHero() {
  const serie = patrimonioSerieMensual(12);
  const last = serie[serie.length - 1] || { neto: 0 };
  const prev = serie[serie.length - 2] || { neto: 0 };
  const valueEl = document.getElementById('patrimonio-hero-value');
  const trendEl = document.getElementById('patrimonio-hero-trend');
  const deltaEl = document.getElementById('patrimonio-hero-delta');
  if (valueEl) valueEl.textContent = fmtCOP(last.neto);
  // Delta vs mes anterior
  const delta = last.neto - prev.neto;
  const pct = prev.neto !== 0 ? (delta / Math.abs(prev.neto)) * 100 : 0;
  if (deltaEl) {
    const sign = delta >= 0 ? '+' : '−';
    const cls = delta >= 0 ? 'pos' : 'neg';
    const pctStr = isFinite(pct) ? ` · ${delta >= 0 ? '▲' : '▼'} ${Math.abs(pct).toFixed(1)}% vs mes anterior` : '';
    deltaEl.innerHTML = `<span class="${cls}">Δ ${sign}${fmtCOP(Math.abs(delta))}</span>${pctStr}`;
  }
  // Tendencia 3m: regresión lineal simple sobre los últimos 3 puntos
  if (trendEl) {
    const trend = tendenciaUltimosN(serie.map(p => p.neto), 3);
    trendEl.className = 'patrimonio-hero-trend ' +
      (trend.label === 'crece rápido' || trend.label === 'crece estable' ? 'patrimonio-hero-trend--up'
      : trend.label === 'cayendo'   || trend.label === 'cae lento'      ? 'patrimonio-hero-trend--down'
      :                                                                   'patrimonio-hero-trend--flat');
    trendEl.textContent = trend.label;
  }
  // Eje del sparkline (etiquetas extremos)
  const fromEl = document.getElementById('sparkline-axis-from');
  const toEl   = document.getElementById('sparkline-axis-to');
  if (fromEl && serie[0]) fromEl.textContent = prettifyYm(serie[0].ym);
  if (toEl)               toEl.textContent   = 'HOY';
  // Sparkline 12m (Chart.js)
  const cx = document.getElementById('chart-patrimonio-sparkline');
  if (cx) {
    if (STATE.charts.patrimonio) STATE.charts.patrimonio.destroy();
    const color = getComputedStyle(document.documentElement).getPropertyValue('--brand-primary').trim() || '#6d5cf7';
    STATE.charts.patrimonio = new Chart(cx.getContext('2d'), {
      type: 'line',
      data: {
        labels: serie.map(p => prettifyYm(p.ym)),
        datasets: [{
          data: serie.map(p => p.neto),
          borderColor: color,
          backgroundColor: hexA(color, .14),
          borderWidth: 2, fill: true, tension: .35,
          pointRadius: 0, pointHoverRadius: 4,
        }],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { title: c => c[0].label, label: c => maskIfHidden('patrimonio-hero', fmtCOP(c.parsed.y)) } },
        },
        scales: {
          x: { display: false },
          y: { display: false, beginAtZero: false },
        },
        elements: { line: { borderJoinStyle: 'round' } },
      },
    });
  }
}

// Tendencia simple sobre los últimos N puntos: pendiente normalizada al valor
// medio. Devuelve { slope, label } con etiquetas humanas.
function tendenciaUltimosN(arr, n) {
  if (arr.length < n) n = arr.length;
  if (n < 2) return { slope: 0, label: 'sin datos' };
  const last = arr.slice(-n);
  const xs = last.map((_, i) => i);
  const ys = last;
  const xMean = xs.reduce((s,v) => s + v, 0) / n;
  const yMean = ys.reduce((s,v) => s + v, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) { num += (xs[i] - xMean) * (ys[i] - yMean); den += (xs[i] - xMean) ** 2; }
  const slope = den !== 0 ? num / den : 0;
  // Normalizar al valor absoluto medio para tener un % por mes
  const pctMes = Math.abs(yMean) > 0 ? (slope / Math.abs(yMean)) * 100 : 0;
  let label;
  if (pctMes >  5)      label = 'crece rápido';
  else if (pctMes >  1) label = 'crece estable';
  else if (pctMes > -1) label = 'estable';
  else if (pctMes > -5) label = 'cae lento';
  else                  label = 'cayendo';
  return { slope, label };
}

function renderPatrimonioComposicion() {
  const balances = balanceByCuenta();
  let liquido = 0, cajitas = 0, deuda = 0;
  CUENTAS.forEach(c => {
    if (c.activo === false) return;
    const v = balances[c.id] || 0;
    // Bug #36 del audit qa-tester 2026-05-23: si una TC tiene saldo NEGATIVO
    // (sobre-pago temporal), `deuda += v` la suma como negativo → Chart.js
    // renderiza un sector negativo (visual roto, leyenda confusa). Clamp a 0:
    // semánticamente "sobre-pago" no es "deuda negativa" para este donut.
    if (c.naturaleza === 'pasivo') { deuda += Math.max(0, v); return; }
    if (c.naturaleza !== 'activo') return;
    if (CUENTAS_LIQUIDAS.includes(c.id)) liquido += v;
    else cajitas += v;
  });
  // Mostrar en valor absoluto para deuda (siempre se renderiza positivo en donut)
  const buckets = [
    { name: 'Líquido',  value: liquido, color: '#10b981' },
    { name: 'Cajitas',  value: cajitas, color: '#3b82f6' },
    { name: 'Deuda TC', value: deuda,   color: '#ef4444' },
  ];
  const total = liquido + cajitas + deuda;
  // Donut
  const cx = document.getElementById('chart-patrimonio-composicion');
  if (cx) {
    if (STATE.charts.activosPasivos) STATE.charts.activosPasivos.destroy();
    STATE.charts.activosPasivos = new Chart(cx.getContext('2d'), {
      type: 'doughnut',
      data: {
        labels: buckets.map(b => b.name),
        datasets: [{
          data: buckets.map(b => b.value),
          backgroundColor: buckets.map(b => b.color),
          borderWidth: 0,
        }],
      },
      options: {
        responsive: true, maintainAspectRatio: false, cutout: '70%',
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { label: c => `${c.label}: ${maskIfHidden('patrimonio-composicion', fmtCOP(c.parsed))}` } },
        },
      },
    });
  }
  // Leyenda custom (más rica que la default de Chart.js)
  const legEl = document.getElementById('patrimonio-composicion-legend');
  if (legEl) {
    legEl.innerHTML = buckets.map(b => {
      const pct = total > 0 ? (b.value / total) * 100 : 0;
      return `<div class="legend-row">
        <span class="legend-swatch" style="background:${b.color}"></span>
        <span class="legend-name">${b.name}</span>
        <span class="legend-pct">${pct.toFixed(0)}%</span>
        <span class="legend-value">${fmtCOPShort(b.value)}</span>
      </div>`;
    }).join('');
  }
}

// =============================================================================
// Modal de detalle de cuenta (drill-down)
// Muestra: header con saldo + KPIs (3m), serie temporal de saldo, lista de
// últimos movimientos, botón Reconciliar saldo. Compatible con activos y
// pasivos (TCs).
// =============================================================================
// ── Conciliación (cascada "a dónde se va la plata") — backlog §9 Fase D.
// Descompone el cambio del saldo de una cuenta desde su saldo_inicial hasta hoy
// en buckets por tipo de movimiento. Usa EXACTAMENTE los mismos signos y guards
// que balanceByCuentaAt (el motor de saldos) pero con montos CRUDOS (sin
// capitalización); la capitalización + cualquier residuo se captura en la fila
// "Intereses", de modo que la cascada SIEMPRE reconcilia con el saldo real.
// Devuelve null para las cuentas virtuales de deuda (tienen su propia vista).
function conciliacionCuenta(cuentaId) {
  const c = CUENTAS_BY_ID[cuentaId];
  if (!c) return null;
  if (cuentaId === 'cuentas_por_cobrar' || cuentaId === 'cuentas_por_pagar') return null;
  const esPasivo = c.naturaleza === 'pasivo';
  const corte = c.fecha_corte || '';
  const saldoInicial = c.saldo_inicial || 0;

  let ingresos = 0, gastos = 0, transferIn = 0, transferOut = 0, pagoTcSale = 0, pagoTcBaja = 0;
  STATE.movimientos.forEach(t => {
    const esOrigen = t.cuenta_origen === cuentaId;
    const esDestino = t.cuenta_destino === cuentaId;
    if (!esOrigen && !esDestino) return;
    // Mismo guard de cuentas inactivas que el motor: si CUALQUIER lado está
    // inactivo, el mov se ignora por completo (no cambia este saldo).
    const origenC = CUENTAS_BY_ID[t.cuenta_origen];
    const destinoC = CUENTAS_BY_ID[t.cuenta_destino];
    if ((origenC && origenC.activo === false) || (destinoC && destinoC.activo === false)) return;
    // Mismo guard temporal: solo movs posteriores a la fecha_corte del saldo.
    if (corte && !(t.fechaStr > corte)) return;
    const m = Number(t.monto) || 0;
    if (t.tipo === 'gasto' && esOrigen) gastos += m;
    else if (t.tipo === 'ingreso' && esDestino) ingresos += m;
    else if (t.tipo === 'transferencia') {
      if (esOrigen) transferOut += m;
      if (esDestino) transferIn += m;
    } else if (t.tipo === 'pago_tc') {
      if (esOrigen) pagoTcSale += m;   // cuenta activa que paga: sale plata
      if (esDestino) pagoTcBaja += m;  // TC que recibe el pago: baja la deuda
    }
  });

  const saldoActual = balanceByCuentaAt()[cuentaId] || 0;

  // Filas con efecto SIGNADO sobre el saldo, idéntico a balanceByCuentaAt.
  const rows = [{ label: esPasivo ? 'Deuda inicial' : 'Saldo inicial', value: saldoInicial, base: true }];
  if (esPasivo) {
    // El "saldo" es deuda: gasto la sube (+), pago_tc/transfer-destino la bajan (−).
    if (gastos) rows.push({ label: 'Compras nuevas', value: +gastos });
    if (pagoTcBaja) rows.push({ label: 'Pagos a la tarjeta', value: -pagoTcBaja });
    if (transferOut) rows.push({ label: 'Cargos / ajustes', value: +transferOut });
    if (transferIn) rows.push({ label: 'Abonos / ajustes', value: -transferIn });
  } else {
    if (ingresos) rows.push({ label: 'Ingresos', value: +ingresos });
    if (gastos) rows.push({ label: 'Gastos', value: -gastos });
    if (transferIn) rows.push({ label: 'Transferencias recibidas', value: +transferIn });
    if (transferOut) rows.push({ label: 'Transferencias enviadas', value: -transferOut });
    if (pagoTcSale) rows.push({ label: 'Pagos de tarjeta', value: -pagoTcSale });
    if (pagoTcBaja) rows.push({ label: 'Abonos recibidos', value: -pagoTcBaja });
  }
  // Residuo = intereses/capitalización (+ cualquier descuadre). Reconcilia por
  // construcción: sumExplicado + residuo === saldoActual.
  const sumExplicado = rows.reduce((s, r) => s + r.value, 0);
  const residuo = saldoActual - sumExplicado;
  if (Math.abs(residuo) >= 1) {
    rows.push({ label: residuo >= 0 ? 'Intereses ganados' : 'Ajuste', value: residuo });
  }
  return { rows, saldoActual, esPasivo };
}

function conciliacionPanelHTML(cuentaId) {
  const con = conciliacionCuenta(cuentaId);
  if (!con) return '';
  const rowsHTML = con.rows.map(r => {
    if (r.base) {
      return `<div class="concil-row concil-row--base">
        <span class="concil-label">${r.label}</span>
        <span class="concil-val">${fmtCOP(r.value)}</span>
      </div>`;
    }
    const cls = r.value >= 0 ? 'concil-val--pos' : 'concil-val--neg';
    const sign = r.value >= 0 ? '+' : '−';
    return `<div class="concil-row">
      <span class="concil-label">${r.label}</span>
      <span class="concil-val ${cls}">${sign} ${fmtCOP(Math.abs(r.value))}</span>
    </div>`;
  }).join('');
  const totalLabel = con.esPasivo ? 'Deuda actual' : 'Saldo actual';
  return `
    <div class="cuenta-modal-list-wrap">
      <h4 class="cuenta-modal-section-title">🧾 A dónde se fue la plata <span class="concil-check" title="La cascada cuadra con el saldo real">✓ cuadra</span></h4>
      <div class="concil-panel">
        ${rowsHTML}
        <div class="concil-row concil-row--total">
          <span class="concil-label">= ${totalLabel}</span>
          <span class="concil-val">${fmtCOP(con.saldoActual)}</span>
        </div>
      </div>
    </div>`;
}

function openCuentaModal(cuentaId) {
  const c = CUENTAS_BY_ID[cuentaId];
  if (!c) { toast('Cuenta no encontrada', 'error'); return; }
  STATE.cuentaModalEditing = cuentaId;

  const balances = balanceByCuenta();
  const saldo = balances[cuentaId] || 0;
  const isPasivo = c.naturaleza === 'pasivo';
  const isTC = isPasivo;

  const hoy = new Date(); hoy.setHours(0,0,0,0);

  // Movimientos que afectan esta cuenta
  const movsCuenta = STATE.movimientos.filter(t => {
    if (t.cuenta_origen === cuentaId || t.cuenta_destino === cuentaId) return true;
    return false;
  });

  // KPIs últimos 30 días sobre esta cuenta. t.fecha ya es Date (parseRow lo normaliza),
  // así que la comparación se hace directamente — usar ymdToDate(Date) rompe (Invalid Date).
  const treintaDias = dateAdd(hoy, -30);
  const movs30 = movsCuenta.filter(t => t.fecha instanceof Date ? t.fecha >= treintaDias : ymdToDate(t.fechaStr || t.fecha) >= treintaDias);
  let entra30 = 0, sale30 = 0;
  movs30.forEach(t => {
    const m = Number(t.monto) || 0;
    if (isPasivo) {
      if (t.tipo === 'gasto' && t.cuenta_origen === cuentaId) sale30 += m;  // deuda sube
      else if (t.tipo === 'pago_tc' && t.cuenta_destino === cuentaId) entra30 += m;  // deuda baja
      // Para cuentas_por_pagar las transacciones son transferencias (no gasto/pago_tc).
      // Destino=cuentas_por_pagar → pago de deuda (entra30, baja saldo pasivo).
      // Origen=cuentas_por_pagar → nuevo préstamo recibido (sale30, sube saldo pasivo).
      else if (t.tipo === 'transferencia' && t.cuenta_destino === cuentaId) entra30 += m;
      else if (t.tipo === 'transferencia' && t.cuenta_origen === cuentaId) sale30 += m;
    } else {
      if (t.tipo === 'ingreso' && t.cuenta_destino === cuentaId) entra30 += m;
      else if (t.tipo === 'transferencia' && t.cuenta_destino === cuentaId) entra30 += m;
      else if (t.tipo === 'gasto' && t.cuenta_origen === cuentaId) sale30 += m;
      else if (t.tipo === 'pago_tc' && t.cuenta_origen === cuentaId) sale30 += m;
      else if (t.tipo === 'transferencia' && t.cuenta_origen === cuentaId) sale30 += m;
    }
  });

  // Últimos 15 movimientos (orden desc)
  const ultimos = movsCuenta
    .slice()
    .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
    .slice(0, 15);

  // KPIs labels (cambian si es TC, cuentas_por_cobrar o cuentas_por_pagar)
  let labelEntra, labelSale;
  if (cuentaId === 'cuentas_por_pagar') {
    labelEntra = '✓ Pagos hechos (30d)';
    labelSale  = '🤝 Préstamos recibidos (30d)';
  } else if (isPasivo) {
    labelEntra = '↓ Pagos a deuda (30d)';
    labelSale  = '↑ Compras nuevas (30d)';
  } else if (cuentaId === 'cuentas_por_cobrar') {
    labelEntra = '🤝 Nuevos préstamos (30d)';
    labelSale  = '✓ Cobros recibidos (30d)';
  } else {
    labelEntra = '↑ Entradas (30d)';
    labelSale  = '↓ Salidas (30d)';
  }
  const colorEntra = '#10b981';
  const colorSale  = isPasivo ? '#ef4444' : '#ef4444';

  // Sección especial para cuentas_por_cobrar: lista detallada de préstamos
  // pendientes vs saldados, con botón "Marcar saldado" en cada pendiente.
  let prestamosHTML = '';
  if (cuentaId === 'cuentas_por_cobrar') {
    const todosPrestamos = STATE.movimientos.filter(m =>
      m.tipo === 'transferencia' && m.cuenta_destino === 'cuentas_por_cobrar'
    );
    // Bug audit qa-tester #38b: usar regex estricta — `notas.includes('saldado')`
    // matcheaba `saldado_parcial` como saldado completo. Un préstamo con
    // ',saldado_parcial:2026-05-10:30000' (parcial) caía en "Saldados recientes"
    // en el dashboard pero aparecía como pendiente en el endpoint del bot.
    // Token boundary: inicio o coma/espacio antes; lookahead negativo para `_parcial`.
    const reSaldado = /(^|[,\s])saldado:(?!_parcial)/i;
    const pendientes = todosPrestamos.filter(m => !reSaldado.test(String(m.notas || '')));
    const saldados = todosPrestamos.filter(m => reSaldado.test(String(m.notas || '')));
    pendientes.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    saldados.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

    const pendientesRows = pendientes.map(p => {
      const deudor = (p.descripcion || '').replace(/^Préstamo a /i, '').trim() || 'sin especificar';
      // Capa 4 (#58): parciales + barra de progreso visual
      const info = prestamoMontoRestante(p);
      const tieneParciales = info.parciales.length > 0;
      const pctPagado = info.monto_original > 0 ? Math.min(100, Math.round((info.pagado / info.monto_original) * 100)) : 0;
      const progresoHTML = tieneParciales ? `
        <div class="me-deben-progress">
          <div class="me-deben-progress-bar" style="width:${pctPagado}%"></div>
        </div>
        <div class="me-deben-progress-text">${fmtCOP(info.pagado)} de ${fmtCOP(info.monto_original)} pagado (${pctPagado}%) · ${info.parciales.length} parcial${info.parciales.length > 1 ? 'es' : ''}</div>
      ` : '';
      const montoDisplay = tieneParciales
        ? `<div class="me-deben-row-monto">${fmtCOP(info.restante)}<span class="me-deben-row-monto-original"> de ${fmtCOP(info.monto_original)}</span></div>`
        : `<div class="me-deben-row-monto">${fmtCOP(info.monto_original)}</div>`;
      return `
        <div class="me-deben-row${tieneParciales ? ' me-deben-row--has-parciales' : ''}">
          <div class="me-deben-row-info">
            <div class="me-deben-row-deudor">👤 ${escHtml(deudor)}</div>
            <div class="me-deben-row-meta">
              <span class="me-deben-row-fecha">${fmtFechaCorta(p.fechaStr || dateToYMD(p.fecha))}</span>
              <span class="me-deben-row-cuenta">desde ${escHtml((CUENTAS_BY_ID[p.cuenta_origen] && CUENTAS_BY_ID[p.cuenta_origen].short) || p.cuenta_origen)}</span>
            </div>
            ${progresoHTML}
          </div>
          ${montoDisplay}
          <button type="button" class="btn btn-success btn-sm me-deben-saldar" data-prestamo-id="${p.id}">✓ Saldar</button>
        </div>
      `;
    }).join('');

    // Capa 4 (#58): "Ingresos sin asociar (30d)" — segunda oportunidad para marcar
    // como reembolso un ingreso que ya entró clasificado como otros_ingresos. Heurística:
    // categoria === 'otros_ingresos' (incluye reembolso/regalo_recibido/venta/freelance),
    // últimos 30 días, NO ya transformado en transferencia desde cuentas_por_cobrar.
    const hoyMs = new Date().getTime();
    const hace30dMs = hoyMs - 30 * 24 * 3600 * 1000;
    const ingresosSinAsociar = STATE.movimientos.filter(m =>
      m.tipo === 'ingreso' &&
      m.categoria === 'otros_ingresos' &&
      (m.timestamp || 0) >= hace30dMs
    ).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

    const sinAsociarRows = ingresosSinAsociar.map(i => {
      const merch = (i.merchant || '').trim() || '(sin merchant)';
      const sub = i.subcategoria ? ` · ${escHtml(i.subcategoria)}` : '';
      const cuentaDest = (CUENTAS_BY_ID[i.cuenta_destino] && CUENTAS_BY_ID[i.cuenta_destino].short) || i.cuenta_destino || '?';
      // §32: si el deudor calza con >=2 préstamos pendientes, abrir el modal MULTI
      // (repartir el ingreso). Espejo del yo-debo-asociar-multi.
      const prestamosDelDeudor = contarPrestamosDelDeudor(merch, pendientes);
      const esMulti = prestamosDelDeudor.length >= 2;
      const btnHTML = esMulti
        ? `<button type="button" class="btn btn-primary btn-sm me-deben-asociar-multi" data-ingreso-id="${i.id}">🤝 Repartir <span class="yo-debo-asociar-multi-label">${prestamosDelDeudor.length} préstamos</span></button>`
        : `<button type="button" class="btn btn-primary btn-sm me-deben-asociar" data-ingreso-id="${i.id}">🤝 Asociar</button>`;
      return `
        <div class="me-deben-row me-deben-row--sin-asociar">
          <div class="me-deben-row-info">
            <div class="me-deben-row-deudor">📥 ${escHtml(merch)}</div>
            <div class="me-deben-row-meta">
              <span class="me-deben-row-fecha">${fmtFechaCorta(i.fechaStr || dateToYMD(i.fecha))}</span>
              <span class="me-deben-row-cuenta">en ${escHtml(cuentaDest)}${sub}</span>
            </div>
          </div>
          <div class="me-deben-row-monto" style="color:#10b981">${fmtCOP(i.monto)}</div>
          ${btnHTML}
        </div>
      `;
    }).join('');

    const saldadosCount = saldados.length;
    const saldadosRows = saldados.slice(0, 5).map(p => {
      const deudor = (p.descripcion || '').replace(/^Préstamo a /i, '').trim() || 'sin especificar';
      const fechaSaldo = (String(p.notas || '').match(/saldado:(\d{4}-\d{2}-\d{2})/) || [])[1] || '';
      return `
        <div class="me-deben-row me-deben-row--saldado">
          <div class="me-deben-row-info">
            <div class="me-deben-row-deudor">✓ ${escHtml(deudor)}</div>
            <div class="me-deben-row-meta">
              <span class="me-deben-row-fecha">prestado ${fmtFechaCorta(p.fechaStr || dateToYMD(p.fecha))}${fechaSaldo ? ' · saldado ' + fmtFechaCorta(fechaSaldo) : ''}</span>
            </div>
          </div>
          <div class="me-deben-row-monto" style="color:var(--text-tertiary)">${fmtCOP(p.monto)}</div>
        </div>
      `;
    }).join('');

    prestamosHTML = `
      <div class="cuenta-modal-list-wrap">
        <div class="cuenta-modal-section-head">
          <h4 class="cuenta-modal-section-title">🤝 Préstamos pendientes (${pendientes.length})</h4>
          <button type="button" class="btn btn-primary btn-sm" id="me-deben-registrar">➕ Registrar préstamo nuevo</button>
        </div>
        ${pendientes.length === 0
          ? '<p style="color:var(--text-tertiary);text-align:center;padding:16px">No tienes préstamos pendientes de cobro. Cuando le prestes plata a alguien, usa el botón <strong>➕ Registrar préstamo nuevo</strong> de arriba para anotarlo aquí.</p>'
          : `<div class="me-deben-list">${pendientesRows}</div>`}
      </div>
      ${ingresosSinAsociar.length > 0 ? `
        <div class="cuenta-modal-list-wrap">
          <h4 class="cuenta-modal-section-title">📥 Ingresos sin asociar (30d · ${ingresosSinAsociar.length})</h4>
          <p class="me-deben-hint">Si alguno de estos era un reembolso de un préstamo, asócialo aquí para evitar doble conteo.</p>
          <div class="me-deben-list">${sinAsociarRows}</div>
        </div>
      ` : ''}
      ${saldadosCount > 0 ? `
        <div class="cuenta-modal-list-wrap">
          <h4 class="cuenta-modal-section-title">✓ Saldados recientes (${saldadosCount})</h4>
          <div class="me-deben-list">${saldadosRows}</div>
        </div>
      ` : ''}
    `;
  }

  // Sección especial para cuentas_por_pagar (simétrica a cuentas_por_cobrar):
  // lista de deudas pendientes (préstamos recibidos no pagados) vs pagadas,
  // con botón "✓ Pagar" en cada pendiente.
  // Una deuda pendiente se identifica como movimiento tipo=transferencia con
  // cuenta_origen=cuentas_por_pagar (salida desde el pasivo = sube deuda) que
  // NO tenga "pagada:" en notas. Las transferencias con cuenta_destino=cuentas_por_pagar
  // son los pagos hechos hacia esa deuda.
  if (cuentaId === 'cuentas_por_pagar') {
    const todasDeudas = STATE.movimientos.filter(m =>
      m.tipo === 'transferencia' && m.cuenta_origen === 'cuentas_por_pagar'
    );
    // Bug audit qa-tester #38b: usar regex estricta — `notas.includes('pagada')`
    // matcheaba `pagada_parcial` como pagada completa. Una deuda con
    // ',pagada_parcial:2026-05-15:30000' (parcial) caía en "Pagadas recientes"
    // en el dashboard pero aparecía como pendiente en el endpoint del bot.
    // Coherente con _esDeudaSaldada de pago_deuda.gs (token boundary +
    // lookahead negativo para `_parcial`).
    const rePagada = /(^|[,\s])pagada:(?!_parcial)/i;
    const deudasPendientes = todasDeudas.filter(m => !rePagada.test(String(m.notas || '')));
    const deudasPagadas = todasDeudas.filter(m => rePagada.test(String(m.notas || '')));
    deudasPendientes.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    deudasPagadas.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

    const deudasPendientesRows = deudasPendientes.map(p => {
      const acreedor = (p.descripcion || '').replace(/^Préstamo de /i, '').trim() || 'sin especificar';
      // Capa 4 ciclo pago_deuda (simétrico al reembolso #58):
      // barra de progreso visual cuando hay abonos parciales previos.
      const info = deudaMontoRestante(p);
      const tieneParciales = info.parciales.length > 0;
      const pctPagado = info.monto_original > 0 ? Math.min(100, Math.round((info.pagado / info.monto_original) * 100)) : 0;
      const progresoHTML = tieneParciales ? `
        <div class="me-deben-progress yo-debo-progress">
          <div class="me-deben-progress-bar yo-debo-progress-bar" style="width:${pctPagado}%"></div>
        </div>
        <div class="me-deben-progress-text">${fmtCOP(info.pagado)} de ${fmtCOP(info.monto_original)} pagado (${pctPagado}%) · ${info.parciales.length} abono${info.parciales.length > 1 ? 's' : ''}</div>
      ` : '';
      const montoDisplay = tieneParciales
        ? `<div class="me-deben-row-monto">${fmtCOP(info.restante)}<span class="me-deben-row-monto-original"> de ${fmtCOP(info.monto_original)}</span></div>`
        : `<div class="me-deben-row-monto">${fmtCOP(info.monto_original)}</div>`;
      return `
        <div class="me-deben-row${tieneParciales ? ' me-deben-row--has-parciales' : ''}">
          <div class="me-deben-row-info">
            <div class="me-deben-row-deudor">👤 ${escHtml(acreedor)}</div>
            <div class="me-deben-row-meta">
              <span class="me-deben-row-fecha">${fmtFechaCorta(p.fechaStr || dateToYMD(p.fecha))}</span>
              <span class="me-deben-row-cuenta">a ${escHtml((CUENTAS_BY_ID[p.cuenta_destino] && CUENTAS_BY_ID[p.cuenta_destino].short) || p.cuenta_destino)}</span>
            </div>
            ${progresoHTML}
          </div>
          ${montoDisplay}
          <div class="yo-debo-row-actions">
            <button type="button" class="btn btn-outline btn-sm yo-debo-abonar" data-deuda-id="${p.id}">💵 Registrar abono</button>
            <button type="button" class="btn btn-success btn-sm yo-debo-pagar" data-deuda-id="${p.id}">✓ Pagar</button>
          </div>
        </div>
      `;
    }).join('');

    // Capa 4 ciclo pago_deuda: "Pagos sin asociar (30d)" — segunda oportunidad
    // para marcar como pago a una deuda un gasto que ya entró por el banco.
    // Heurística: ventana 30d, tipo='gasto' SOLAMENTE (NO transferencias),
    // cuenta_origen != cuentas_por_pagar (no es deuda nueva), notas SIN
    // 'link_deuda:' (no ya asociado). Solo aparece si hay deudas pendientes.
    //
    // qa-audit (2026-05-24) CRIT#1 — endurecido a `tipo === 'gasto'` only.
    // En este sistema las transferencias son entre cuentas propias
    // (BC↔Efectivo, BC↔banco_b, Bre-B interno) — un pago a un acreedor externo
    // se captura como `gasto` con merchant del acreedor, NO como `transferencia`.
    // Aceptar transferencias mezclaba casos (bugs A2/A3 del qa-audit:
    // BC→Efectivo y BC→cuentas_por_cobrar se aceptaban erroneamente como
    // pago_deuda destruyendo el flujo original). Filtro queda alineado con la
    // validacion del backend (pago_deuda.gs#_asociarPagoDeudaInner).
    const _hoyMsYD = new Date().getTime();
    const _hace30dMsYD = _hoyMsYD - 30 * 24 * 3600 * 1000;
    // INC-3 fix: excluir gastos con cuenta_origen TC. El backend
    // (pago_deuda.gs#_esCuentaTC) tambien rechaza, pero filtrar aqui evita
    // que el usuario vea un boton que va a fallar. Pagar deuda con TC migra
    // el pasivo en vez de saldarlo y el balance engine no lo contabiliza
    // correctamente (la deuda TC desaparece silenciosamente).
    const pagosSinAsociar = deudasPendientes.length === 0 ? [] : STATE.movimientos.filter(m => {
      if (m.tipo !== 'gasto') return false;
      if (m.cuenta_origen === 'cuentas_por_pagar') return false;
      const ctaOrig = CUENTAS_BY_ID[m.cuenta_origen];
      if (ctaOrig && ctaOrig.tipo === 'tarjeta_credito') return false;
      if (String(m.notas || '').toLowerCase().includes('link_deuda:')) return false;
      if ((m.timestamp || 0) < _hace30dMsYD) return false;
      return true;
    });
    // Ranking: primero los que matchean exacto el restante de alguna deuda
    // pendiente (alta probabilidad de ser ese pago), después por fecha desc.
    const _montosRestantes = new Set(deudasPendientes.map(d => Math.round(Number(deudaMontoRestante(d).restante))));
    pagosSinAsociar.sort((a, b) => {
      const aMatch = _montosRestantes.has(Math.round(Number(a.monto))) ? 0 : 1;
      const bMatch = _montosRestantes.has(Math.round(Number(b.monto))) ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      return (b.timestamp || 0) - (a.timestamp || 0);
    });

    const pagosSinAsociarRows = pagosSinAsociar.map(m => {
      const merch = (m.merchant || m.descripcion || '').trim() || '(sin descripción)';
      const cuentaOri = (CUENTAS_BY_ID[m.cuenta_origen] && CUENTAS_BY_ID[m.cuenta_origen].short) || m.cuenta_origen || '?';
      const matchExacto = _montosRestantes.has(Math.round(Number(m.monto)));
      const tipoLabel = m.tipo === 'gasto' ? '💸' : '↔';
      // Capa 4 MULTI (#59): si el merchant del mov calza con >=2 deudas
      // pendientes del mismo acreedor, abrir el modal MULTI directamente
      // (el usuario probablemente quiere repartir entre las 2). Si calza
      // con 1 sola o ninguna, el modal singular sigue siendo la opción
      // simple — pero el modal singular ofrece un link "repartir entre
      // varias" para forzar el modo multi cuando el matching falla.
      const deudasDelAcreedor = contarDeudasDelAcreedor(merch, deudasPendientes);
      const esMulti = deudasDelAcreedor.length >= 2;
      const btnLabel = esMulti
        ? `💸 Asociar <span class="yo-debo-asociar-multi-label">${deudasDelAcreedor.length} deudas</span>`
        : '💸 Es pago de deuda';
      const btnClass = esMulti ? 'yo-debo-asociar-multi' : 'yo-debo-asociar';
      return `
        <div class="me-deben-row me-deben-row--sin-asociar yo-debo-row--sin-asociar${matchExacto ? ' yo-debo-row--match' : ''}">
          <div class="me-deben-row-info">
            <div class="me-deben-row-deudor">${tipoLabel} ${escHtml(merch)}${matchExacto ? ' <span class="yo-debo-match-badge">monto calza</span>' : ''}</div>
            <div class="me-deben-row-meta">
              <span class="me-deben-row-fecha">${fmtFechaCorta(m.fechaStr || dateToYMD(m.fecha))}</span>
              <span class="me-deben-row-cuenta">desde ${escHtml(cuentaOri)}</span>
            </div>
          </div>
          <div class="me-deben-row-monto" style="color:#ef4444">${fmtCOP(m.monto)}</div>
          <button type="button" class="btn btn-primary btn-sm ${btnClass}" data-mov-id="${m.id}">${btnLabel}</button>
        </div>
      `;
    }).join('');

    // Capa 4 ciclo pago_deuda — DESVINCULAR (D2 §9 #8): pagos ya asociados a una
    // deuda, con opción de revertir si el usuario se equivocó. Representante del
    // grupo = transferencia a cuentas_por_pagar con link_deuda y SIN
    // split_pago_padre (es decir, padre o singular — los hijos del split se
    // muestran agregados, no como filas sueltas).
    const pagosAsociados = STATE.movimientos.filter(m =>
      m.tipo === 'transferencia' &&
      m.cuenta_destino === 'cuentas_por_pagar' &&
      String(m.notas || '').includes('link_deuda:') &&
      !String(m.notas || '').includes('split_pago_padre:')
    );
    pagosAsociados.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

    const _acreedorDeDeuda = (deudaId) => {
      const d = STATE.movimientos.find(x => x.id === deudaId);
      return d ? ((d.descripcion || '').replace(/^Préstamo de /i, '').trim() || 'acreedor') : deudaId;
    };
    const pagosAsociadosRows = pagosAsociados.map(m => {
      const hijos = STATE.movimientos.filter(x => String(x.notas || '').includes('split_pago_padre:' + m.id));
      const montoTotal = Number(m.monto) + hijos.reduce((s, h) => s + Number(h.monto), 0);
      const linkIds = [m, ...hijos]
        .map(x => (String(x.notas || '').match(/link_deuda:(\S+)/) || [])[1])
        .filter(Boolean);
      const acreedores = [...new Set(linkIds.map(_acreedorDeDeuda))];
      const esMulti = hijos.length > 0 || linkIds.length > 1;
      const label = esMulti
        ? `${linkIds.length} deudas (${acreedores.slice(0, 2).map(escHtml).join(', ')}${acreedores.length > 2 ? '…' : ''})`
        : escHtml(acreedores[0] || 'deuda');
      return `
        <div class="me-deben-row me-deben-row--asociado">
          <div class="me-deben-row-info">
            <div class="me-deben-row-deudor">🔗 ${label}</div>
            <div class="me-deben-row-meta">
              <span class="me-deben-row-fecha">${fmtFechaCorta(m.fechaStr || dateToYMD(m.fecha))}</span>
              <span class="me-deben-row-cuenta">desde ${escHtml((CUENTAS_BY_ID[m.cuenta_origen] && CUENTAS_BY_ID[m.cuenta_origen].short) || m.cuenta_origen)}</span>
              ${esMulti ? '<span class="me-deben-row-cuenta">· split</span>' : ''}
            </div>
          </div>
          <div class="me-deben-row-monto">${fmtCOP(montoTotal)}</div>
          <button type="button" class="btn btn-outline btn-sm yo-debo-desvincular" data-mov-id="${m.id}">🔓 Desvincular</button>
        </div>
      `;
    }).join('');

    const deudasPagadasCount = deudasPagadas.length;
    const deudasPagadasRows = deudasPagadas.slice(0, 5).map(p => {
      const acreedor = (p.descripcion || '').replace(/^Préstamo de /i, '').trim() || 'sin especificar';
      const fechaPago = (String(p.notas || '').match(/pagada:(\d{4}-\d{2}-\d{2})/) || [])[1] || '';
      return `
        <div class="me-deben-row me-deben-row--saldado">
          <div class="me-deben-row-info">
            <div class="me-deben-row-deudor">✓ ${escHtml(acreedor)}</div>
            <div class="me-deben-row-meta">
              <span class="me-deben-row-fecha">recibido ${fmtFechaCorta(p.fechaStr || dateToYMD(p.fecha))}${fechaPago ? ' · pagado ' + fmtFechaCorta(fechaPago) : ''}</span>
            </div>
          </div>
          <div class="me-deben-row-monto" style="color:var(--text-tertiary)">${fmtCOP(p.monto)}</div>
        </div>
      `;
    }).join('');

    // Si la deuda inicial está sólo en saldo_inicial (sin movimiento trazable),
    // mostrar una nota informativa para que el usuario sepa que no es bug.
    const saldoActual = balanceByCuenta()[cuentaId] || 0;
    const totalPendientesTrazables = deudasPendientes.reduce((s, d) => s + d.monto, 0);
    const diferencia = saldoActual - totalPendientesTrazables;
    const hayDeudaNoTrazable = Math.abs(diferencia) > 1;

    prestamosHTML = `
      <div class="cuenta-modal-list-wrap">
        <div class="cuenta-modal-section-head">
          <h4 class="cuenta-modal-section-title">📌 Deudas pendientes (${deudasPendientes.length})</h4>
          <button type="button" class="btn btn-primary btn-sm" id="yo-debo-registrar">➕ Registrar deuda nueva</button>
        </div>
        ${deudasPendientes.length === 0
          ? '<p style="color:var(--text-tertiary);text-align:center;padding:16px">No tienes deudas pendientes. Cuando alguien te preste plata o pague algo por ti, usa el botón <strong>➕ Registrar deuda nueva</strong> de arriba para anotarla aquí.</p>'
          : `<div class="me-deben-list">${deudasPendientesRows}</div>`}
        ${hayDeudaNoTrazable ? `<p style="color:var(--text-tertiary);font-size:var(--fs-xs);text-align:center;padding:8px 16px;font-style:italic">⚠ Hay ${fmtCOP(Math.abs(diferencia))} de deuda en saldo_inicial sin movimiento trazable a un acreedor específico.</p>` : ''}
      </div>
      ${pagosSinAsociar.length > 0 ? `
        <div class="cuenta-modal-list-wrap">
          <h4 class="cuenta-modal-section-title">📤 Pagos sin asociar (30d · ${pagosSinAsociar.length})</h4>
          <p class="me-deben-hint">Si alguno de estos pagos saldó una deuda pendiente, asócialo aquí para que cierre la deuda y evitar doble conteo.</p>
          <div class="me-deben-list">${pagosSinAsociarRows}</div>
        </div>
      ` : ''}
      ${pagosAsociados.length > 0 ? `
        <div class="cuenta-modal-list-wrap">
          <h4 class="cuenta-modal-section-title">🔗 Pagos asociados (${pagosAsociados.length})</h4>
          <p class="me-deben-hint">¿Asociaste un pago por error? Desvincúlalo: el gasto vuelve a quedar sin clasificar y la deuda se reabre. Si era un split, se borran las filas extra.</p>
          <div class="me-deben-list">${pagosAsociadosRows}</div>
        </div>
      ` : ''}
      ${deudasPagadasCount > 0 ? `
        <div class="cuenta-modal-list-wrap">
          <h4 class="cuenta-modal-section-title">✓ Pagadas recientes (${deudasPagadasCount})</h4>
          <div class="me-deben-list">${deudasPagadasRows}</div>
        </div>
      ` : ''}
    `;
  }

  // Render
  document.getElementById('cuenta-modal-title').textContent = `${c.short} · ${c.banco}`;
  const cont = document.getElementById('cuenta-modal-content');
  cont.innerHTML = `
    <div class="cuenta-modal-summary">
      <div class="cuenta-modal-saldo-block">
        <div class="cuenta-modal-saldo-label">${cuentaId === 'cuentas_por_pagar' ? 'Deuda actual' : (isPasivo ? 'Deuda actual' : (cuentaId === 'cuentas_por_cobrar' ? 'Me deben' : 'Saldo actual'))}</div>
        <div class="cuenta-modal-saldo-value" style="color:${isPasivo ? '#ef4444' : (cuentaId === 'cuentas_por_cobrar' ? '#ec4899' : '#10b981')}">${fmtCOP(saldo)}</div>
        ${c.last_4 ? `<div class="cuenta-modal-mask">•••• ${c.last_4}</div>` : ''}
      </div>
      <div class="cuenta-modal-kpis">
        <div class="cuenta-modal-kpi">
          <span class="cuenta-modal-kpi-label">${labelEntra}</span>
          <strong style="color:${colorEntra}">${fmtCOP(entra30)}</strong>
        </div>
        <div class="cuenta-modal-kpi">
          <span class="cuenta-modal-kpi-label">${labelSale}</span>
          <strong style="color:${colorSale}">${fmtCOP(sale30)}</strong>
        </div>
        <div class="cuenta-modal-kpi">
          <span class="cuenta-modal-kpi-label">📊 Movimientos 30d</span>
          <strong>${movs30.length}</strong>
        </div>
      </div>
    </div>

    ${conciliacionPanelHTML(cuentaId)}

    ${prestamosHTML}

    ${(cuentaId !== 'cuentas_por_cobrar' && cuentaId !== 'cuentas_por_pagar') ? `
    <div class="cuenta-modal-list-wrap">
      <h4 class="cuenta-modal-section-title">📋 Últimos movimientos</h4>
      ${ultimos.length === 0
        ? '<p style="color:var(--text-tertiary);text-align:center;padding:16px">Sin movimientos en esta cuenta.</p>'
        : `<div class="cuenta-modal-list">${ultimos.map(t => cuentaModalRowHTML(t, cuentaId, isPasivo)).join('')}</div>`}
    </div>` : ''}

    <div class="cuenta-modal-actions">
      <button type="button" class="btn btn-outline" id="cuenta-btn-reconciliar">🧮 Reconciliar saldo</button>
      <button type="button" class="btn btn-outline" id="cuenta-btn-editar">✏ Editar cuenta</button>
    </div>
  `;

  // Wire del botón Reconciliar saldo + botones Saldar + botones Pagar.
  setTimeout(() => {
    document.getElementById('cuenta-btn-reconciliar')?.addEventListener('click', mostrarReconciliarSaldo);
    document.getElementById('cuenta-btn-editar')?.addEventListener('click', () => {
      closeCuentaModal();
      openCuentaEditModal(cuentaId);
    });
    document.querySelectorAll('.me-deben-saldar').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        openSaldarPrestamoModal(btn.dataset.prestamoId);
      });
    });
    document.querySelectorAll('.yo-debo-pagar').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        openPagarDeudaModal(btn.dataset.deudaId);
      });
    });
    // Registrar abono directo (parcial o total) a una deuda — crea un gasto y lo
    // asocia vía asociar_pago_deuda (acepta parciales nativamente).
    document.querySelectorAll('.yo-debo-abonar').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        openAbonoDeudaModal(btn.dataset.deudaId);
      });
    });
    document.getElementById('yo-debo-registrar')?.addEventListener('click', e => {
      e.stopPropagation();
      openRegistrarDeudaModal();
    });
    document.getElementById('me-deben-registrar')?.addEventListener('click', e => {
      e.stopPropagation();
      openRegistrarPrestamoModal();
    });
    document.querySelectorAll('.me-deben-asociar').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        openAsociarReembolsoModal(btn.dataset.ingresoId);
      });
    });
    // §32: reembolso MULTI — repartir un ingreso entre varios préstamos del mismo deudor.
    document.querySelectorAll('.me-deben-asociar-multi').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        openAsociarMultiModal(btn.dataset.ingresoId, 'reembolso');
      });
    });
    // Capa 4 ciclo pago_deuda: simétrico a me-deben-asociar.
    document.querySelectorAll('.yo-debo-asociar').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        openAsociarPagoDeudaModal(btn.dataset.movId);
      });
    });
    // Capa 4 ciclo pago_deuda — variante MULTI (#59): cuando el merchant del
    // mov calza con >=2 deudas del mismo acreedor, abrir el modal multi para
    // repartir manualmente (caso C del usuario).
    // Capa 4 ciclo pago_deuda — DESVINCULAR (D2 §9 #8).
    document.querySelectorAll('.yo-debo-desvincular').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        confirmarDesasociarPagoDeuda(btn.dataset.movId);
      });
    });
    document.querySelectorAll('.yo-debo-asociar-multi').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        openAsociarMultiModal(btn.dataset.movId);
      });
    });
  }, 50);

  // Sub-form de reconciliar: oculto inicialmente
  document.getElementById('reconciliar-form').hidden = true;
  document.getElementById('cuenta-modal-status').textContent = '';
  document.getElementById('cuenta-modal-backdrop').hidden = false;
}

function closeCuentaModal() {
  document.getElementById('cuenta-modal-backdrop').hidden = true;
  STATE.cuentaModalEditing = null;
}

// =============================================================================
// Modal CREAR / EDITAR cuenta (Fase 3 — CRUD de cuentas desde el dashboard).
// Distinto del modal de detalle (openCuentaModal). "Eliminar" = desactivar.
// =============================================================================
function openCuentaEditModal(id) {
  const form = document.getElementById('cuenta-edit-form');
  const title = document.getElementById('cuenta-edit-modal-title');
  const meta = document.getElementById('cuenta-edit-modal-meta');
  const delBtn = document.getElementById('cuenta-edit-delete');
  const reactBtn = document.getElementById('cuenta-edit-reactivar');
  const status = document.getElementById('cuenta-edit-modal-status');
  const aviso = document.getElementById('cuenta-edit-last4-aviso');
  status.textContent = '';
  aviso.hidden = true;
  form.reset();

  if (id) {
    const c = CUENTAS_BY_ID[id];
    if (!c) { toast('Cuenta no encontrada', 'error'); return; }
    STATE.cuentaEditEditing = id;
    title.textContent = `Editar ${c.short || c.id}`;
    meta.innerHTML = `<small>ID: <code>${c.id}</code> — no editable</small>`;
    form.cuenta_id.value = c.id;
    form.cuenta_id.readOnly = true;
    form.short.value = c.short || '';
    form.banco.value = c.banco || '';
    form.tipo.value = c.tipo || 'cuenta_ahorros';
    form.naturaleza.value = c.naturaleza || 'activo';
    form.saldo_inicial.value = c.saldo_inicial || 0;
    form.fecha_corte.value = cuentaFechaStr(c.fecha_corte);
    form.last_4.value = c.last_4 || '';
    form.limite.value = c.limite || 0;
    form.dia_corte.value = c.dia_corte || '';
    form.dia_pago.value = c.dia_pago || '';
    form.tasa_anual.value = c.tasa_anual || 0;
    form.tipo_capitalizacion.value = c.tipo_capitalizacion || '';
    form.color.value = c.color || '#94a3b8';
    form.notas.value = c.notas || '';
    const inactiva = c.activo === false;
    delBtn.hidden = inactiva;
    reactBtn.hidden = !inactiva;
  } else {
    STATE.cuentaEditEditing = null;
    title.textContent = 'Nueva cuenta';
    meta.innerHTML = '';
    form.cuenta_id.value = '';
    form.cuenta_id.readOnly = false;
    form.tipo.value = 'cuenta_ahorros';
    form.naturaleza.value = 'activo';
    form.color.value = '#94a3b8';
    delBtn.hidden = true;
    reactBtn.hidden = true;
  }
  document.getElementById('cuenta-edit-modal-backdrop').hidden = false;
}

function closeCuentaEditModal() {
  document.getElementById('cuenta-edit-modal-backdrop').hidden = true;
  STATE.cuentaEditEditing = null;
}

// Refresca el catálogo y todo lo que depende de CUENTAS tras un cambio.
async function refreshTrasCuentaCRUD() {
  await loadCuentas();
  populateAccountFilters();
  populateModalSelectors();
  applyFilters();
}

async function saveCuentaEditModal(e) {
  e.preventDefault();
  const form = document.getElementById('cuenta-edit-form');
  const status = document.getElementById('cuenta-edit-modal-status');
  const aviso = document.getElementById('cuenta-edit-last4-aviso');
  const editingId = STATE.cuentaEditEditing;

  const cid = String(form.cuenta_id.value || '').trim();
  if (!editingId) {
    if (!/^[a-z0-9_]+$/.test(cid)) {
      status.textContent = '⚠ El ID solo admite minúsculas, números y guion bajo.';
      status.style.color = '#ef4444';
      return;
    }
    if (CUENTAS_BY_ID[cid]) {
      status.textContent = `⚠ Ya existe una cuenta con ID "${cid}".`;
      status.style.color = '#ef4444';
      return;
    }
  }
  if (!form.banco.value.trim()) {
    status.textContent = '⚠ El banco es obligatorio.';
    status.style.color = '#ef4444';
    return;
  }

  const cuenta = {
    id: cid,
    banco: form.banco.value.trim(),
    tipo: form.tipo.value,
    naturaleza: form.naturaleza.value,
    last_4: form.last_4.value.trim(),
    saldo_inicial: Number(form.saldo_inicial.value) || 0,
    fecha_corte: form.fecha_corte.value || '',
    dia_corte: form.dia_corte.value ? parseInt(form.dia_corte.value, 10) : '',
    dia_pago: form.dia_pago.value ? parseInt(form.dia_pago.value, 10) : '',
    tasa_anual: Number(form.tasa_anual.value) || 0,
    tipo_capitalizacion: form.tipo_capitalizacion.value,
    limite: Number(form.limite.value) || 0,
    color: form.color.value || '#94a3b8',
    short: form.short.value.trim() || cid,
    notas: form.notas.value.trim(),
  };

  status.textContent = 'Guardando…';
  status.style.color = 'var(--text-secondary)';

  let result;
  if (editingId) {
    result = await postConfig('update_cuenta', { cuenta_id: editingId, fields: cuenta });
  } else {
    result = await postConfig('add_cuenta', { cuenta });
  }
  if (!result || !result.ok) {
    status.textContent = '❌ Error: ' + ((result && result.error) || 'desconocido');
    status.style.color = '#ef4444';
    return;
  }
  status.textContent = '✓ Guardado';
  status.style.color = '#10b981';
  // Capturar last_4 ORIGINAL antes del refresh (CUENTAS_BY_ID se reescribe).
  // Bug #22 del audit qa-tester 2026-05-23: el aviso de "agregar al catálogo"
  // aparecía CADA vez que la cuenta tenía last_4, incluso si solo cambió el
  // color/notas. Ahora solo se muestra cuando last_4 cambió respecto al original
  // (o cuando es cuenta NUEVA con last_4).
  const last4Original = editingId && CUENTAS_BY_ID[editingId] ? (CUENTAS_BY_ID[editingId].last_4 || '') : '';

  await refreshTrasCuentaCRUD();

  // Si la cuenta tiene last_4 Y cambió respecto al original (o es nueva), avisar.
  const last4Cambio = cuenta.last_4 && cuenta.last_4 !== last4Original;
  if (last4Cambio) {
    aviso.hidden = false;
    aviso.textContent = `Nota: esta cuenta tiene tarjeta ••••${cuenta.last_4}. ` +
      'Para que la ingesta automática (OCR/email) la reconozca, agrega su last_4 ' +
      'al catálogo del nodo "Code: pre_extract" en DAVID actualizado trans.json y re-importa el workflow.';
    setTimeout(closeCuentaEditModal, 3500);
  } else {
    setTimeout(closeCuentaEditModal, 700);
  }
}

async function deleteCuentaEdit() {
  const id = STATE.cuentaEditEditing;
  if (!id) return;
  const c = CUENTAS_BY_ID[id];
  if (!(await confirmModal({
    title: 'Desactivar cuenta',
    message: `¿Desactivar la cuenta "${(c && c.short) || id}"?\n\nDesaparece de saldos, gráficas y selectores, pero su historial de movimientos se conserva intacto. Es reversible (Reactivar).`,
    confirmText: 'Desactivar',
    danger: true,
  }))) return;
  const result = await postConfig('delete_cuenta', { cuenta_id: id });
  if (!result || !result.ok) {
    toast('Error: ' + ((result && result.error) || 'desconocido'), 'error');
    return;
  }
  toast('Cuenta desactivada');
  await refreshTrasCuentaCRUD();
  closeCuentaEditModal();
}

async function reactivarCuentaEdit() {
  const id = STATE.cuentaEditEditing;
  if (!id) return;
  const result = await postConfig('update_cuenta', { cuenta_id: id, fields: { activo: true } });
  if (!result || !result.ok) {
    toast('Error: ' + ((result && result.error) || 'desconocido'), 'error');
    return;
  }
  toast('Cuenta reactivada');
  await refreshTrasCuentaCRUD();
  closeCuentaEditModal();
}

function cuentaModalRowHTML(t, cuentaId, isPasivo) {
  const catColor = (CATEGORIAS[t.categoria] || {}).color || '#94a3b8';
  // Signo y color del monto según el efecto en esta cuenta
  let sign = '', color = 'var(--text-primary)', label = capitalize(t.tipo);
  const m = Number(t.monto) || 0;
  if (isPasivo) {
    if (t.tipo === 'gasto' && t.cuenta_origen === cuentaId) { sign = '+'; color = '#ef4444'; label = 'Compra'; }
    else if (t.tipo === 'pago_tc' && t.cuenta_destino === cuentaId) { sign = '−'; color = '#10b981'; label = 'Pago a deuda'; }
  } else {
    if (t.tipo === 'gasto' && t.cuenta_origen === cuentaId) { sign = '−'; color = '#ef4444'; }
    else if (t.tipo === 'ingreso' && t.cuenta_destino === cuentaId) { sign = '+'; color = '#10b981'; }
    else if (t.tipo === 'transferencia' && t.cuenta_destino === cuentaId) { sign = '+'; color = '#3b82f6'; label = 'Transferencia ↓'; }
    else if (t.tipo === 'transferencia' && t.cuenta_origen === cuentaId) { sign = '−'; color = '#f59e0b'; label = 'Transferencia ↑'; }
    else if (t.tipo === 'pago_tc' && t.cuenta_origen === cuentaId) { sign = '−'; color = '#f59e0b'; label = 'Pago TC'; }
  }
  const desc = t.descripcion || t.merchant || '—';
  // Bug #30 del audit qa-tester 2026-05-23: t.subcategoria interpolado raw.
  const catLabel = t.categoria ? `<span class="cm-row-cat" style="background:${hexA(catColor, .12)};color:${catColor}">${capitalize(t.categoria)}${t.subcategoria ? ' · ' + escHtml(t.subcategoria) : ''}</span>` : '';
  return `
    <div class="cuenta-modal-row">
      <div class="cm-row-left">
        <div class="cm-row-fecha">${fmtFechaCorta(t.fechaStr || t.fecha)}</div>
        <div class="cm-row-desc">${escHtml(desc)}</div>
        <div class="cm-row-tipo">${label} ${catLabel}</div>
      </div>
      <div class="cm-row-monto" style="color:${color}">${sign}${fmtCOP(m)}</div>
    </div>
  `;
}

// -----------------------------------------------------------------------------
// Reconciliar saldo: crea un movimiento de ajuste cuando el sistema y el banco
// no coinciden. La diferencia se modela como ingreso (otros/ajuste_positivo) o
// gasto (otros/imprevistos) según el signo.
// -----------------------------------------------------------------------------
function mostrarReconciliarSaldo() {
  const cuentaId = STATE.cuentaModalEditing;
  if (!cuentaId) return;
  const c = CUENTAS_BY_ID[cuentaId];
  const balances = balanceByCuenta();
  const saldoSistema = balances[cuentaId] || 0;

  document.getElementById('reconciliar-saldo-sistema').textContent = fmtCOP(saldoSistema);
  document.getElementById('reconciliar-saldo-real').value = '';
  document.getElementById('reconciliar-diff').style.display = 'none';

  // Recalcula diferencia al cambiar el input
  const inputReal = document.getElementById('reconciliar-saldo-real');
  inputReal.oninput = () => {
    const real = parseFloat(inputReal.value);
    if (!isFinite(real)) {
      document.getElementById('reconciliar-diff').style.display = 'none';
      return;
    }
    const diff = real - saldoSistema;
    const diffEl = document.getElementById('reconciliar-diff');
    if (diff === 0) {
      diffEl.innerHTML = `✓ <strong>Ya están alineados.</strong> No se necesita ajuste.`;
      diffEl.style.background = 'rgba(16,185,129,.10)';
      diffEl.style.color = '#10b981';
    } else if (diff > 0) {
      diffEl.innerHTML = `↑ Tu saldo real es <strong>${fmtCOP(diff)}</strong> mayor al sistema. Se creará un <strong>ingreso</strong> de ajuste.`;
      diffEl.style.background = 'rgba(16,185,129,.10)';
      diffEl.style.color = '#059669';
    } else {
      diffEl.innerHTML = `↓ Tu saldo real es <strong>${fmtCOP(-diff)}</strong> menor al sistema. Se creará un <strong>gasto</strong> de ajuste.`;
      diffEl.style.background = 'rgba(239,68,68,.10)';
      diffEl.style.color = '#dc2626';
    }
    diffEl.style.display = 'block';
  };

  document.getElementById('reconciliar-form').hidden = false;
}

function cancelarReconciliar() {
  document.getElementById('reconciliar-form').hidden = true;
}

// Heurística para decidir qué cuenta usar como contraparte al reconciliar una TC
// cuando la deuda baja (pago_tc de ajuste): la cuenta más usada en pagos_tc
// históricos hacia esa TC. Fallback: banco_a_ahorros (cuenta operativa
// principal, patrón usado en obligacionToMovimiento línea ~2470). Resuelve bug #8
// del audit qa-tester 2026-05-23 (antes hardcoded a 'efectivo' → si el usuario
// no opera con efectivo, dejaba esa cuenta en negativo artificial).
function inferirContrapartePagoTC(cuentaTCId) {
  const pagosPrevios = (STATE.movimientos || []).filter(t =>
    t.tipo === 'pago_tc' && t.cuenta_destino === cuentaTCId && t.cuenta_origen
  );
  if (!pagosPrevios.length) return 'banco_a_ahorros';
  // Tally de cuenta_origen
  const counts = {};
  pagosPrevios.forEach(t => { counts[t.cuenta_origen] = (counts[t.cuenta_origen] || 0) + 1; });
  let mejor = null, max = 0;
  Object.keys(counts).forEach(k => { if (counts[k] > max) { max = counts[k]; mejor = k; } });
  return mejor || 'banco_a_ahorros';
}

async function confirmarReconciliar() {
  const cuentaId = STATE.cuentaModalEditing;
  if (!cuentaId) return;
  const c = CUENTAS_BY_ID[cuentaId];
  const balances = balanceByCuenta();
  const saldoSistema = balances[cuentaId] || 0;
  const saldoReal = parseFloat(document.getElementById('reconciliar-saldo-real').value);
  if (!isFinite(saldoReal)) {
    toast('Ingresa un saldo real válido', 'warn');
    return;
  }
  const diff = saldoReal - saldoSistema;
  if (diff === 0) {
    toast('Sin diferencia: nada que ajustar');
    return;
  }
  const status = document.getElementById('cuenta-modal-status');
  status.textContent = 'Creando ajuste…';
  status.style.color = 'var(--text-secondary)';

  // Bug #7 del audit qa-tester 2026-05-23: el mov se creaba sin `fecha` ni
  // `dedup_key`. Sin fecha el backend usa hoy en UTC (puede caer en día distinto
  // al esperado en TZ Colombia). Sin dedup_key, reconciliar 2× la misma diferencia
  // creaba 2 ajustes → corrupción contable. Fix:
  //   - fecha = dateToYMD(new Date()) → respeta TZ local (patrón entrada #69).
  //   - dedup_key determinista basado en cuenta + fecha + diff redondeado → si el
  //     usuario aprieta dos veces el mismo botón, el backend rechaza el duplicado.
  const fechaYMD = dateToYMD(new Date());
  const diffRedondeado = Math.round(diff);  // estabilidad ante diferencias de decimales
  const baseMeta = {
    fecha: fechaYMD,
    merchant: 'AJUSTE RECONCILIACION',
    fuente: 'reconciliacion_dashboard',
  };

  const esActivo = c.naturaleza === 'activo';
  // Para activos:
  //   - diff > 0 → ingreso a la cuenta
  //   - diff < 0 → gasto desde la cuenta
  // Para pasivos (TC):
  //   - diff > 0 → la deuda real es mayor → gasto desde la TC (categoria=otros)
  //   - diff < 0 → la deuda real es menor → pago_tc a la TC
  let mov;
  if (esActivo) {
    if (diff > 0) {
      mov = {
        ...baseMeta,
        tipo: 'ingreso',
        cuenta_destino: cuentaId,
        monto: diff,
        categoria: 'otros_ingresos',
        subcategoria: 'reembolso',
        descripcion: 'Ajuste de reconciliación',
        dedup_key: `reconciliacion:${cuentaId}:${fechaYMD}:up:${diffRedondeado}`,
      };
    } else {
      mov = {
        ...baseMeta,
        tipo: 'gasto',
        cuenta_origen: cuentaId,
        monto: -diff,
        categoria: 'otros',
        subcategoria: 'imprevistos',
        descripcion: 'Ajuste de reconciliación',
        dedup_key: `reconciliacion:${cuentaId}:${fechaYMD}:down:${-diffRedondeado}`,
      };
    }
  } else {
    // Pasivo (TC). Aumentar deuda = gasto desde TC. Disminuir deuda = pago_tc.
    if (diff > 0) {
      mov = {
        ...baseMeta,
        tipo: 'gasto',
        cuenta_origen: cuentaId,
        monto: diff,
        categoria: 'otros',
        subcategoria: 'imprevistos',
        descripcion: 'Ajuste de reconciliación (deuda subió)',
        dedup_key: `reconciliacion:${cuentaId}:${fechaYMD}:tcup:${diffRedondeado}`,
      };
    } else {
      // Bug #8: usar cuenta operativa real, no 'efectivo' hardcoded.
      const contraparte = inferirContrapartePagoTC(cuentaId);
      mov = {
        ...baseMeta,
        tipo: 'pago_tc',
        cuenta_origen: contraparte,
        cuenta_destino: cuentaId,
        monto: -diff,
        descripcion: 'Ajuste de reconciliación (deuda bajó)',
        dedup_key: `reconciliacion:${cuentaId}:${fechaYMD}:tcdown:${-diffRedondeado}`,
      };
    }
  }

  const r = await postConfig('add_movimiento', { movimiento: mov });
  if (!r.ok) {
    status.textContent = `❌ Error: ${r.error || 'no se pudo crear ajuste'}`;
    status.style.color = '#ef4444';
    return;
  }
  status.textContent = '✓ Ajuste creado';
  status.style.color = '#10b981';
  await loadMovimientos();
  applyFilters();
  setTimeout(() => {
    document.getElementById('reconciliar-form').hidden = true;
    // Re-abrir el modal con datos actualizados
    openCuentaModal(cuentaId);
  }, 600);
}

// =============================================================================
// Helpers de parciales (Capa 4 del botón Reembolso, #58)
// Espejos del modelo en reembolsos.gs (Apps Script). Parsean la convención
// de notas "parcial:X@YYYY-MM-DD" acumulada cuando hay pagos parciales,
// y calculan el monto restante de cada préstamo.
// =============================================================================
function parsearParciales(notas) {
  if (!notas) return [];
  const re = /parcial:(\d+(?:\.\d+)?)@(\d{4}-\d{2}-\d{2})/g;
  const out = [];
  let m;
  while ((m = re.exec(notas)) !== null) {
    out.push({ monto: Number(m[1]), fecha: m[2] });
  }
  out.sort((a, b) => a.fecha < b.fecha ? -1 : (a.fecha > b.fecha ? 1 : 0));
  return out;
}

function prestamoMontoRestante(prestamo) {
  const montoOriginal = Number(prestamo.monto) || 0;
  const parciales = parsearParciales(prestamo.notas || '');
  const pagado = parciales.reduce((s, p) => s + p.monto, 0);
  return {
    monto_original: montoOriginal,
    pagado: pagado,
    restante: montoOriginal - pagado,
    parciales: parciales
  };
}

// =============================================================================
// Modal "Asociar reembolso" (Capa 4 del botón Reembolso, #58)
// Permite asociar un ingreso ya capturado a un préstamo pendiente. Llama al
// endpoint mark_reembolso del Web App (mismo backend que usa el bot, Capa 3).
// =============================================================================
async function openAsociarReembolsoModal(ingresoId) {
  const ingreso = STATE.movimientos.find(m => m.id === ingresoId);
  if (!ingreso) { toast('Ingreso no encontrado', 'error'); return; }

  // Marcar modo y resetear título — el modal se comparte con el flujo
  // pago_deuda (Capa 4 ciclo Yo debo). Sin esto, abrir reembolso después
  // de pago_deuda dejaba el título "💸 Asociar a una deuda".
  const backdrop = document.getElementById('asociar-modal-backdrop');
  backdrop.dataset.mode = 'reembolso';
  document.getElementById('asociar-modal-title').textContent = '🤝 Asociar a un préstamo';

  const meta = document.getElementById('asociar-modal-meta');
  const list = document.getElementById('asociar-modal-list');
  const status = document.getElementById('asociar-modal-status');
  const cuentaDest = (CUENTAS_BY_ID[ingreso.cuenta_destino] && CUENTAS_BY_ID[ingreso.cuenta_destino].short) || ingreso.cuenta_destino;
  const merch = ingreso.merchant || '(sin merchant)';
  const sub = ingreso.subcategoria ? ` · ${ingreso.subcategoria}` : '';

  meta.innerHTML = `
    <div class="asociar-meta-line">📥 <strong>${fmtCOP(ingreso.monto)}</strong> en <code>${escHtml(cuentaDest)}</code> de <em>${escHtml(merch)}</em></div>
    <div class="asociar-meta-line">${fmtFechaCorta(ingreso.fechaStr || dateToYMD(ingreso.fecha))}${sub}</div>
  `;
  list.innerHTML = '<p style="color:var(--text-tertiary);text-align:center;padding:24px">⏳ Cargando préstamos pendientes...</p>';
  status.textContent = '';
  STATE.asociarIngresoId = ingresoId;
  document.getElementById('asociar-modal-backdrop').hidden = false;

  try {
    const res = await apiGet('list_prestamos_pendientes');
    const data = await res.json();
    if (!data.ok) {
      list.innerHTML = `<p style="color:#ef4444;text-align:center;padding:16px">⚠ Error: ${escHtml(data.error || 'sin detalle')}</p>`;
      return;
    }
    renderAsociarReembolsoLista(ingreso, data.prestamos || []);
  } catch (err) {
    list.innerHTML = `<p style="color:#ef4444;text-align:center;padding:16px">⚠ Error de red: ${escHtml(String(err))}</p>`;
  }
}

function renderAsociarReembolsoLista(ingreso, prestamos) {
  const list = document.getElementById('asociar-modal-list');
  if (prestamos.length === 0) {
    list.innerHTML = '<p style="color:var(--text-tertiary);text-align:center;padding:24px">No tienes préstamos pendientes. Este ingreso queda como está.</p>';
    return;
  }
  const montoIngreso = Number(ingreso.monto) || 0;
  // Mostramos los préstamos con marker visual si calzan exacto.
  const rows = prestamos.map((p, idx) => {
    const restante = Number(p.monto_restante) || 0;
    const cubreExacto = Math.abs(restante - montoIngreso) < 0.01;
    const esMayor = montoIngreso > restante + 0.01;
    let etiqueta, modo, montoAplicado, hint;
    if (cubreExacto) {
      etiqueta = '✓ Cierra el préstamo';
      modo = 'total';
      montoAplicado = restante;
      hint = `Aplica los ${fmtCOP(restante)} y cierra el préstamo.`;
    } else if (esMayor) {
      etiqueta = `↧ Cierra (ajusta a ${fmtCOPShort(restante)})`;
      modo = 'total';
      montoAplicado = restante;
      hint = `El ingreso (${fmtCOP(montoIngreso)}) es mayor. Se ajusta a ${fmtCOP(restante)}; los ${fmtCOP(montoIngreso - restante)} restantes deberás capturarlos aparte.`;
    } else {
      etiqueta = `📥 Pago parcial (${fmtCOPShort(montoIngreso)})`;
      modo = 'parcial';
      montoAplicado = montoIngreso;
      hint = `Aplica los ${fmtCOP(montoIngreso)} como parcial. Queda pendiente ${fmtCOP(restante - montoIngreso)}.`;
    }
    const tieneParciales = (p.parciales || []).length > 0;
    const progresoMini = tieneParciales
      ? `<div class="asociar-prestamo-parciales">Ya pagado: ${fmtCOP(p.pagado_parcial)} de ${fmtCOP(p.monto_original)}</div>`
      : '';
    return `
      <div class="asociar-prestamo-card${cubreExacto ? ' asociar-prestamo-card--match' : ''}">
        <div class="asociar-prestamo-header">
          <div class="asociar-prestamo-deudor">👤 ${escHtml(p.deudor || '(sin nombre)')}</div>
          <div class="asociar-prestamo-restante">${fmtCOP(restante)} <span class="asociar-prestamo-restante-label">restante</span></div>
        </div>
        <div class="asociar-prestamo-meta">${fmtFechaCorta(p.fecha)} · ${escHtml(p.descripcion || '')}</div>
        ${progresoMini}
        <div class="asociar-prestamo-hint">${hint}</div>
        <button type="button" class="btn btn-primary asociar-prestamo-aplicar"
                data-prestamo-id="${escHtml(p.id)}"
                data-modo="${modo}"
                data-monto="${montoAplicado}">${etiqueta}</button>
      </div>
    `;
  }).join('');
  list.innerHTML = rows;
  // Wire
  document.querySelectorAll('.asociar-prestamo-aplicar').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      confirmarAsociarReembolso({
        ingreso: ingreso,
        prestamoId: btn.dataset.prestamoId,
        modo: btn.dataset.modo,
        montoAplicado: Number(btn.dataset.monto)
      });
    });
  });
}

async function confirmarAsociarReembolso({ ingreso, prestamoId, modo, montoAplicado }) {
  const status = document.getElementById('asociar-modal-status');
  const buttons = document.querySelectorAll('.asociar-prestamo-aplicar');
  buttons.forEach(b => b.disabled = true);
  status.textContent = '⏳ Aplicando...';
  status.style.color = 'var(--text-tertiary)';
  try {
    const res = await apiPost('mark_reembolso', {
      ingreso_id: ingreso.id,
      prestamo_id: prestamoId,
      modo: modo,
      monto_aplicado: montoAplicado,
    });
    const r = await res.json();
    if (!r.ok) {
      status.textContent = `❌ ${r.error || 'Error desconocido'}`;
      status.style.color = '#ef4444';
      buttons.forEach(b => b.disabled = false);
      return;
    }
    if (r.already) {
      status.textContent = '✓ Ya estaba aplicado (idempotente)';
    } else if (r.cerro_prestamo) {
      status.textContent = `✓ Reembolso aplicado · préstamo saldado`;
    } else {
      status.textContent = `✓ Pago parcial aplicado · quedan ${fmtCOP(r.monto_restante_post || 0)}`;
    }
    status.style.color = '#10b981';
    // Reload + cerrar modal
    await loadMovimientos();
    applyFilters();
    setTimeout(() => {
      document.getElementById('asociar-modal-backdrop').hidden = true;
      // Re-abrir el modal de cuentas_por_cobrar con datos frescos
      openCuentaModal('cuentas_por_cobrar');
    }, 900);
  } catch (err) {
    status.textContent = `❌ Error de red: ${err}`;
    status.style.color = '#ef4444';
    buttons.forEach(b => b.disabled = false);
  }
}

// =============================================================================
// Modal "Asociar pago de deuda" (Capa 4 del ciclo Yo debo, simétrico al
// reembolso #58). Permite asociar un gasto/transferencia ya capturado a una
// deuda pendiente. Llama al endpoint `asociar_pago_deuda` del Web App.
//
// El modal `asociar-modal-backdrop` se REUSA — se distingue el flujo via
// `dataset.mode='reembolso'|'pago_deuda'`. Razón: la UI es 95% idéntica
// (header + meta + lista de candidatos + status); solo cambian título, copy
// del meta header, color del progreso y endpoint. Reusar evita duplicar
// ~150 líneas de markup + JS y mantiene 1 punto de mantenimiento.
// =============================================================================
// Cálculo PURO (testeable, sin DOM) del estado de un abono contra una deuda.
// Dado el monto restante de la deuda y el abono propuesto, decide si el abono es
// válido, si salda la deuda (cierra) o si la deja parcial, y cuánto queda después.
// Tolerancia 0.01 para igualar el criterio del backend (pago_deuda.gs usa la misma
// tolerancia al decidir `cerraria`). Espejo en outputs/test_abono_parcial_yo_debo.js.
function calcAbonoEstado(restante, abono) {
  const r = Number(restante);
  const a = Number(abono);
  if (!isFinite(a) || a <= 0) {
    return { valido: false, error: 'monto_no_positivo', cierra: false, restantePost: r };
  }
  if (!isFinite(r) || r <= 0) {
    return { valido: false, error: 'sin_restante', cierra: false, restantePost: 0 };
  }
  // El backend rechaza el sobrepago (monto_pagado <= restante). Validamos igual acá.
  if (a > r + 0.01) {
    return { valido: false, error: 'excede_restante', cierra: false, restantePost: r };
  }
  const cierra = a >= r - 0.01;  // iguala (con tolerancia) el restante → salda
  const restantePost = Math.max(0, r - a);  // clamp anti-sobrepago
  return { valido: true, error: null, cierra, restantePost };
}

function deudaMontoRestante(deuda) {
  // Espejo de prestamoMontoRestante pero para deudas: parciales en notas
  // tienen el formato ',pagada_parcial:YYYY-MM-DD:monto' (diferente del
  // formato 'parcial:monto@YYYY-MM-DD' de préstamos cobrar — convención
  // legacy que no vale la pena unificar ahora). Coherente con
  // _parseParcialesDeuda de pago_deuda.gs.
  const montoOriginal = Number(deuda.monto) || 0;
  const notas = String(deuda.notas || '');
  const re = /pagada_parcial:(\d{4}-\d{2}-\d{2}):(-?\d+(?:\.\d+)?)/g;
  const parciales = [];
  let m;
  while ((m = re.exec(notas)) !== null) {
    parciales.push({ fecha: m[1], monto: Number(m[2]) });
  }
  parciales.sort((a, b) => a.fecha < b.fecha ? -1 : (a.fecha > b.fecha ? 1 : 0));
  const pagado = parciales.reduce((s, p) => s + p.monto, 0);
  return {
    monto_original: montoOriginal,
    pagado: pagado,
    restante: Math.max(0, montoOriginal - pagado),  // clamp anti-sobrepago
    parciales: parciales
  };
}

async function openAsociarPagoDeudaModal(movId) {
  const mov = STATE.movimientos.find(m => m.id === movId);
  if (!mov) { toast('Movimiento no encontrado', 'error'); return; }

  // Marcar modo en el backdrop ANTES de mostrar (los handlers de submit lo leen).
  const backdrop = document.getElementById('asociar-modal-backdrop');
  backdrop.dataset.mode = 'pago_deuda';

  // Header del modal contextualizado para "pago de deuda".
  document.getElementById('asociar-modal-title').textContent = '💸 Asociar a una deuda';

  const meta = document.getElementById('asociar-modal-meta');
  const list = document.getElementById('asociar-modal-list');
  const status = document.getElementById('asociar-modal-status');
  const cuentaOri = (CUENTAS_BY_ID[mov.cuenta_origen] && CUENTAS_BY_ID[mov.cuenta_origen].short) || mov.cuenta_origen;
  const merch = mov.merchant || mov.descripcion || '(sin descripción)';
  const tipoLabel = mov.tipo === 'gasto' ? '💸 Gasto' : '↔ Transferencia';
  const sub = mov.categoria ? ` · ${mov.categoria}` : '';

  meta.innerHTML = `
    <div class="asociar-meta-line">${tipoLabel} de <strong>${fmtCOP(mov.monto)}</strong> desde <code>${escHtml(cuentaOri)}</code> a <em>${escHtml(merch)}</em></div>
    <div class="asociar-meta-line">${fmtFechaCorta(mov.fechaStr || dateToYMD(mov.fecha))}${sub}</div>
  `;
  list.innerHTML = '<p style="color:var(--text-tertiary);text-align:center;padding:24px">⏳ Cargando deudas pendientes...</p>';
  status.textContent = '';
  STATE.asociarMovPagoDeudaId = movId;
  backdrop.hidden = false;

  try {
    const res = await apiGet('list_deudas_pendientes');
    const data = await res.json();
    if (!data.ok) {
      list.innerHTML = `<p style="color:#ef4444;text-align:center;padding:16px">⚠ Error: ${escHtml(data.error || 'sin detalle')}</p>`;
      return;
    }
    renderAsociarPagoDeudaLista(mov, data.deudas || []);
  } catch (err) {
    list.innerHTML = `<p style="color:#ef4444;text-align:center;padding:16px">⚠ Error de red: ${escHtml(String(err))}</p>`;
  }
}

function renderAsociarPagoDeudaLista(mov, deudas) {
  const list = document.getElementById('asociar-modal-list');
  if (deudas.length === 0) {
    list.innerHTML = '<p style="color:var(--text-tertiary);text-align:center;padding:24px">No tienes deudas pendientes. Este movimiento queda como está.</p>';
    return;
  }
  const montoMov = Number(mov.monto) || 0;
  const rows = deudas.map(d => {
    const restante = Number(d.monto_restante) || 0;
    const cubreExacto = Math.abs(restante - montoMov) < 0.01;
    const esMayor = montoMov > restante + 0.01;
    let etiqueta, montoAplicado, hint;
    if (cubreExacto) {
      etiqueta = '✓ Cierra la deuda';
      montoAplicado = restante;
      hint = `Aplica los ${fmtCOP(restante)} y cierra la deuda.`;
    } else if (esMayor) {
      etiqueta = `↧ Cierra (ajusta a ${fmtCOPShort(restante)})`;
      montoAplicado = restante;
      hint = `El pago (${fmtCOP(montoMov)}) es mayor que la deuda. Se ajusta a ${fmtCOP(restante)}; los ${fmtCOP(montoMov - restante)} restantes deberás capturarlos aparte.`;
    } else {
      etiqueta = `💸 Abono parcial (${fmtCOPShort(montoMov)})`;
      montoAplicado = montoMov;
      hint = `Aplica los ${fmtCOP(montoMov)} como abono. Queda pendiente ${fmtCOP(restante - montoMov)}.`;
    }
    const tieneParciales = (d.parciales || []).length > 0;
    const progresoMini = tieneParciales
      ? `<div class="asociar-prestamo-parciales">Ya pagado: ${fmtCOP(d.pagado_parcial)} de ${fmtCOP(d.monto_original)}</div>`
      : '';
    const acreedor = d.acreedor || (d.descripcion || '').replace(/^Préstamo de /i, '').trim() || '(sin nombre)';
    return `
      <div class="asociar-prestamo-card asociar-deuda-card${cubreExacto ? ' asociar-prestamo-card--match' : ''}">
        <div class="asociar-prestamo-header">
          <div class="asociar-prestamo-deudor">👤 ${escHtml(acreedor)}</div>
          <div class="asociar-prestamo-restante asociar-deuda-restante">${fmtCOP(restante)} <span class="asociar-prestamo-restante-label">restante</span></div>
        </div>
        <div class="asociar-prestamo-meta">${fmtFechaCorta(d.fecha)} · ${escHtml(d.descripcion || '')}</div>
        ${progresoMini}
        <div class="asociar-prestamo-hint">${hint}</div>
        <button type="button" class="btn btn-primary asociar-prestamo-aplicar asociar-deuda-aplicar"
                data-deuda-id="${escHtml(d.id)}"
                data-monto="${montoAplicado}">${etiqueta}</button>
      </div>
    `;
  }).join('');
  // Capa 4 MULTI (#59): link "Repartir entre varias deudas" al pie del modal
  // singular. Útil si la heurística merchant→acreedor falla y el usuario quiere
  // forzar el modo multi (ej. merchant escrito raro en una deuda).
  const switchHTML = deudas.length >= 2 ? `
    <div class="asociar-mode-switch">
      ¿Pagaste varias deudas con un mismo pago?
      <button type="button" id="asociar-switch-to-multi" data-mov-id="${escHtml(mov.id)}">Repartir entre varias deudas →</button>
    </div>
  ` : '';
  list.innerHTML = rows + switchHTML;
  document.querySelectorAll('.asociar-deuda-aplicar').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      confirmarAsociarPagoDeuda({
        movimiento: mov,
        deudaId: btn.dataset.deudaId,
        montoPagado: Number(btn.dataset.monto)
      });
    });
  });
  const switchBtn = document.getElementById('asociar-switch-to-multi');
  if (switchBtn) {
    switchBtn.addEventListener('click', e => {
      e.stopPropagation();
      const movId = switchBtn.dataset.movId;
      document.getElementById('asociar-modal-backdrop').hidden = true;
      openAsociarMultiModal(movId);
    });
  }
}

async function confirmarAsociarPagoDeuda({ movimiento, deudaId, montoPagado }) {
  const status = document.getElementById('asociar-modal-status');
  const buttons = document.querySelectorAll('.asociar-deuda-aplicar');
  buttons.forEach(b => b.disabled = true);
  status.textContent = '⏳ Aplicando...';
  status.style.color = 'var(--text-tertiary)';
  try {
    const res = await apiPost('asociar_pago_deuda', {
      movimiento_id: movimiento.id,
      deuda_id: deudaId,
      monto_pagado: montoPagado,
      fecha: dateToYMD(new Date()),
    });
    const r = await res.json();
    if (!r.ok) {
      status.textContent = `❌ ${r.error || 'Error desconocido'}`;
      status.style.color = '#ef4444';
      buttons.forEach(b => b.disabled = false);
      return;
    }
    // Buscar acreedor del lado del cliente para el toast.
    const deudaLocal = STATE.movimientos.find(m => m.id === deudaId);
    const acreedor = deudaLocal ? (deudaLocal.descripcion || '').replace(/^Préstamo de /i, '').trim() || 'acreedor' : 'acreedor';
    if (r.already) {
      status.textContent = '✓ Ya estaba aplicado (idempotente)';
    } else if (r.cerro_deuda) {
      status.textContent = `✓ Pago aplicado · deuda con ${acreedor} saldada`;
    } else {
      status.textContent = `✓ Abono aplicado · quedan ${fmtCOP(r.monto_restante_post || 0)}`;
    }
    status.style.color = '#10b981';
    // Optimistic update local del movimiento original (transformación in-place).
    // El reembolso (Capa 4 #58) hacía UNSHIFT de un mov NUEVO porque allá la
    // operación crea un mov adicional. Acá NO: el endpoint transforma el mismo
    // mov. Espejamos exactamente eso del lado del cliente.
    const movLocal = STATE.movimientos.find(x => x.id === movimiento.id);
    if (movLocal && !r.already) {
      movLocal.tipo = 'transferencia';
      movLocal.cuenta_destino = 'cuentas_por_pagar';
      // cuenta_origen se conserva (el backend la respeta).
      movLocal.categoria = '';
      movLocal.subcategoria = '';
      movLocal.merchant = 'Pago de deuda';
      movLocal.descripcion = `Pago a ${acreedor}`;
      // Ajustar monto si el backend lo ajustó (caso pago > restante).
      if (r.movimiento && typeof r.movimiento.monto !== 'undefined') {
        movLocal.monto = Number(r.movimiento.monto);
      }
      const notasPrevias = String(movLocal.notas || '').trim();
      const linkTag = `link_deuda:${deudaId}`;
      if (!notasPrevias.includes(linkTag)) {
        movLocal.notas = notasPrevias ? (notasPrevias + ' ' + linkTag) : linkTag;
      }
      // NO tocamos `revisado`: si el usuario ya lo había marcado como revisado
      // mantiene esa flag. Solo si era falso queda falso. La transformación es
      // semántica, no implica "no revisado de nuevo".
    }
    // Optimistic update de las notas de la deuda original.
    if (deudaLocal && !r.already) {
      const tag = r.cerro_deuda ? 'pagada' : 'pagada_parcial';
      const hoy = dateToYMD(new Date());
      const sufijo = `,${tag}:${hoy}:${montoPagado}`;
      deudaLocal.notas = String(deudaLocal.notas || '') + sufijo;
    }
    // Reload + cerrar modal + reabrir cuenta para reflejar.
    await loadMovimientos();
    applyFilters();
    setTimeout(() => {
      document.getElementById('asociar-modal-backdrop').hidden = true;
      // Volver al modal de cuentas_por_pagar con datos frescos.
      openCuentaModal('cuentas_por_pagar');
    }, 900);
  } catch (err) {
    status.textContent = `❌ Error de red: ${err}`;
    status.style.color = '#ef4444';
    buttons.forEach(b => b.disabled = false);
  }
}

// =============================================================================
// DESVINCULAR pago de deuda (D2 §9 #8) — reversa de asociar (singular + multi).
// Endpoint `desasociar_pago_deuda` (pago_deuda.gs). El backend restaura el gasto
// a "sin clasificar", des-marca/reabre las deudas y borra las filas hijas si era
// un split. Atómico + idempotente.
// =============================================================================
async function confirmarDesasociarPagoDeuda(movId) {
  const esMulti = STATE.movimientos.some(m => String(m.notas || '').includes('split_pago_padre:' + movId));
  const ok = await confirmModal({
    title: 'Desvincular pago de deuda',
    message: esMulti
      ? 'Este pago está repartido entre varias deudas (split). Al desvincular: se borran las filas extra del split, el gasto vuelve a quedar SIN CLASIFICAR (perdió su categoría al asociarse) y las deudas se reabren. ¿Continuar?'
      : 'Al desvincular, el gasto vuelve a quedar SIN CLASIFICAR (perdió su categoría/comercio al asociarse) y la deuda se reabre. ¿Continuar?',
    confirmText: 'Sí, desvincular',
    danger: true,
  });
  if (!ok) return;
  try {
    // CRÍTICO (§26.10): apiPost devuelve el Response, NO el JSON. Parsear primero.
    const res = await apiPost('desasociar_pago_deuda', { movimiento_id: movId });
    const r = await res.json();
    if (!r.ok) {
      toast(`❌ ${r.error || 'No se pudo desvincular'}`, 'error');
      return;
    }
    if (r.already) {
      toast('Ese pago no estaba asociado a ninguna deuda.', 'info');
    } else {
      const nd = r.n_deudas_desmarcadas || 0;
      const extra = r.n_filas_hijas_borradas ? ` · ${r.n_filas_hijas_borradas} fila(s) del split borradas` : '';
      toast(`✓ Desvinculado · ${nd} deuda(s) reabierta(s)${extra}. El gasto quedó sin clasificar.`, 'success');
    }
    // Recargar datos reales y reabrir el modal con estado fresco.
    await loadMovimientos();
    applyFilters();
    openCuentaModal('cuentas_por_pagar');
  } catch (err) {
    toast(`❌ Error de red: ${err}`, 'error');
  }
}

// =============================================================================
// Modal MULTI: repartir un pago entre N deudas (Capa 4 ciclo pago_deuda — variante
// MULTI). Cubre los 3 casos operativos del usuario que el modal singular no
// resolvía:
//   A. Suma exacta: $50k+$20k=$70k, paga $70k → cierran las 2.
//   B. Parcial-elegir: $50k+$30k=$80k, paga $70k → 1 cierra + 1 parcial; el
//      usuario elige A CUÁL va el restante (FIFO automático del bot decide solo).
//   C. Preferencia: paga $70k contra $50k+$30k pero quiere $40k+$30k (split
//      manual no-FIFO).
//
// El bot tiene 2 atajos (FIFO automático + "una sola"); este modal es la
// "tercera opción" del usuario cuando ninguno de los atajos aplica, y la
// red de seguridad cuando se olvidó de procesar al momento.
//
// Backend: endpoint `asociar_pago_deuda_multi` (escrito por data-architect en
// pago_deuda.gs). Espera { asociaciones:[{deuda_id, monto}], movimiento_id }.
// Validaciones server-side: suma == mov.monto (0.01 tol), monto > 0,
// monto <= restante, deudas únicas, deudas pendientes, mov no asociado.
//
// El frontend PRE-VALIDA todas esas reglas para que el botón "Aplicar" se
// habilite/deshabilite en vivo, y el contador muestre feedback claro.
// =============================================================================

// Normaliza un merchant/acreedor para matching fuzzy (lowercase, sin tildes,
// sin caracteres no alfa, sin espacios extras). Espejo de la versión del
// listener n8n (build_apply_multi → normMerchant). Centralizar acá significa
// que cualquier cambio se replica al backend si llegara a divergir.
function normalizarAcreedor(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Cuenta cuántas deudas pendientes tiene el acreedor inferido de un mov.
// Heurística: matching fuzzy bidireccional (substring) entre merchant del mov
// y acreedor / descripción de la deuda. Coincide con la lógica del listener
// para que UI y bot estén alineados.
function contarDeudasDelAcreedor(merchant, deudasPendientes) {
  const merchantNorm = normalizarAcreedor(merchant);
  if (!merchantNorm) return [];
  return (deudasPendientes || []).filter(d => {
    const acreedor = (d.descripcion || '').replace(/^Préstamo de /i, '').trim() || d.acreedor || '';
    const aNorm = normalizarAcreedor(acreedor);
    if (!aNorm) return false;
    return merchantNorm.indexOf(aNorm) >= 0 || aNorm.indexOf(merchantNorm) >= 0;
  });
}

// Espejo "Me deben" (§32): préstamos pendientes cuyo deudor calza con el merchant
// del ingreso. Usado para decidir si un ingreso sin asociar abre el modal MULTI
// (>=2 préstamos del mismo deudor) o el singular.
function contarPrestamosDelDeudor(merchant, prestamosPendientes) {
  const merchantNorm = normalizarAcreedor(merchant);
  if (!merchantNorm) return [];
  return (prestamosPendientes || []).filter(p => {
    const deudor = (p.descripcion || '').replace(/^Préstamo a /i, '').trim() || p.deudor || '';
    const dNorm = normalizarAcreedor(deudor);
    if (!dNorm) return false;
    return merchantNorm.indexOf(dNorm) >= 0 || dNorm.indexOf(merchantNorm) >= 0;
  });
}

// Distribuye un monto sobre N deudas en orden FIFO. Espejo (frontend) de
// distribuirFifo en pago_deuda.gs. Retorna { asignaciones: {deuda_id: monto},
// sobrante, n_cerradas }. Si el monto supera la suma de restantes, sobrante > 0.
function distribuirFifoLocal(deudas, montoTotal) {
  const asignaciones = {};
  let restante = Number(montoTotal) || 0;
  let nCerradas = 0;
  // Ordenar por fecha asc (más vieja primero)
  const ordenadas = (deudas || []).slice().sort((a, b) => {
    const fa = String(a.fechaStr || a.fecha || '');
    const fb = String(b.fechaStr || b.fecha || '');
    return fa < fb ? -1 : (fa > fb ? 1 : 0);
  });
  for (let i = 0; i < ordenadas.length && restante > 0.005; i++) {
    const d = ordenadas[i];
    const dRest = Number(d.monto_restante) || 0;
    if (dRest <= 0) continue;
    const aplicar = Math.min(dRest, restante);
    asignaciones[d.id] = aplicar;
    if (Math.abs(aplicar - dRest) < 0.01) nCerradas++;
    restante -= aplicar;
  }
  return { asignaciones, sobrante: restante, n_cerradas: nCerradas };
}

// Config por modo del modal multi (reparte 1 mov entre N deudas/préstamos).
// El modal singular ya comparte estructura vía dataset.mode; replicamos acá.
// `pago_deuda` (default) es la ruta original INTACTA; `reembolso` es el espejo
// "Me deben" (§32) que pega a mark_reembolso_multi (backend ya desplegado).
const MULTI_MODES = {
  pago_deuda: {
    mode: 'pago_deuda',
    title: '💸 Repartir pago entre deudas',
    listAction: 'list_deudas_pendientes', dataKey: 'deudas',
    idField: 'deuda_id', postAction: 'asociar_pago_deuda_multi', movIdField: 'movimiento_id',
    metaIcon: '💸', metaVerbo: 'Gasto', metaPrep: 'desde', cuentaField: 'cuenta_origen',
    persona: 'acreedor', personaPlural: 'acreedores', entidad: 'deuda', entidadPlural: 'deudas',
    personaDe: (d) => (d.descripcion || '').replace(/^Préstamo de /i, '').trim() || d.acreedor || '',
  },
  reembolso: {
    mode: 'reembolso',
    title: '🤝 Repartir reembolso entre préstamos',
    listAction: 'list_prestamos_pendientes', dataKey: 'prestamos',
    idField: 'prestamo_id', postAction: 'mark_reembolso_multi', movIdField: 'ingreso_id',
    metaIcon: '📥', metaVerbo: 'Ingreso', metaPrep: 'en', cuentaField: 'cuenta_destino',
    persona: 'deudor', personaPlural: 'deudores', entidad: 'préstamo', entidadPlural: 'préstamos',
    personaDe: (p) => p.deudor || (p.descripcion || '').replace(/^Préstamo a /i, '').trim() || '',
  },
};
function _multiCfg() {
  const m = document.getElementById('asociar-multi-modal-backdrop');
  return MULTI_MODES[(m && m.dataset.mode) || 'pago_deuda'] || MULTI_MODES.pago_deuda;
}

// Estado vivo del modal multi: el mov a repartir, todas las deudas/préstamos
// pendientes + los inferidos por persona, las asignaciones actuales (id -> monto),
// las marcadas (id -> bool).
//
// Single source of truth: cualquier cambio en STATE.multiModal recalcula el
// contador y el render incremental de cards.
function _multiModalState() {
  if (!STATE.multiModal) {
    STATE.multiModal = {
      mov: null,
      deudasAcreedor: [],
      deudasOtros: [],
      asignaciones: {},   // deuda_id -> monto
      marcadas: {},        // deuda_id -> bool
      othersExpanded: false,
      sobranteModo: ''     // '' | 'ingreso' | 'debo' | 'sin_clasificar' (solo reembolso)
    };
  }
  return STATE.multiModal;
}

async function openAsociarMultiModal(movId, modo = 'pago_deuda') {
  const mov = STATE.movimientos.find(m => m.id === movId);
  if (!mov) { toast('Movimiento no encontrado', 'error'); return; }

  const backdrop = document.getElementById('asociar-multi-modal-backdrop');
  backdrop.dataset.mode = MULTI_MODES[modo] ? modo : 'pago_deuda';
  const cfg = _multiCfg();
  const meta = document.getElementById('asociar-multi-modal-meta');
  const prompt = document.getElementById('asociar-multi-modal-prompt');
  const list = document.getElementById('asociar-multi-modal-list');
  const others = document.getElementById('asociar-multi-modal-others');
  const status = document.getElementById('asociar-multi-modal-status');
  const titleEl = document.getElementById('asociar-multi-modal-title');
  if (titleEl) titleEl.textContent = cfg.title;

  // Meta header — monto + cuenta (origen en pago_deuda, destino en reembolso) + fecha + persona.
  const cuentaId = mov[cfg.cuentaField];
  const cuentaShort = (CUENTAS_BY_ID[cuentaId] && CUENTAS_BY_ID[cuentaId].short) || cuentaId || '?';
  const merch = mov.merchant || mov.descripcion || '(sin descripción)';
  meta.innerHTML = `
    <div class="asociar-meta-line">${cfg.metaIcon} ${cfg.metaVerbo} de <strong>${fmtCOP(mov.monto)}</strong> ${cfg.metaPrep} <code>${escHtml(cuentaShort)}</code></div>
    <div class="asociar-meta-line">${fmtFechaCorta(mov.fechaStr || dateToYMD(mov.fecha))} · <em>${escHtml(merch)}</em></div>
  `;
  prompt.textContent = `⏳ Cargando ${cfg.entidadPlural} pendientes...`;
  list.innerHTML = '';
  others.hidden = true;
  status.textContent = '';

  // Reset estado
  const st = _multiModalState();
  st.mov = mov;
  st.deudasAcreedor = [];
  st.deudasOtros = [];
  st.asignaciones = {};
  st.marcadas = {};
  st.othersExpanded = false;
  st.sobranteModo = '';
  // Reset panel de sobrante (solo se muestra en reembolso con suma < ingreso).
  const sobrantePanel = document.getElementById('asociar-multi-sobrante');
  if (sobrantePanel) sobrantePanel.hidden = true;

  backdrop.hidden = false;

  try {
    const res = await apiGet(cfg.listAction);
    const data = await res.json();
    if (!data.ok) {
      prompt.innerHTML = `<span style="color:#ef4444">⚠ Error: ${escHtml(data.error || 'sin detalle')}</span>`;
      return;
    }
    _multiModalLoaded(mov, data[cfg.dataKey] || []);
  } catch (err) {
    prompt.innerHTML = `<span style="color:#ef4444">⚠ Error de red: ${escHtml(String(err))}</span>`;
  }
}

function _multiModalLoaded(mov, deudas) {
  const st = _multiModalState();
  const cfg = _multiCfg();
  // Separar los items de la persona inferida (acreedor/deudor) vs el resto.
  const merchantNorm = normalizarAcreedor(mov.merchant || mov.descripcion || '');
  const conAcreedor = [];
  const sinAcreedor = [];
  for (const d of (deudas || [])) {
    if (Number(d.monto_restante) <= 0) continue;  // ya saldadas, skip
    const acreedor = cfg.personaDe(d);
    const aNorm = normalizarAcreedor(acreedor);
    let match = false;
    if (merchantNorm && aNorm) {
      match = merchantNorm.indexOf(aNorm) >= 0 || aNorm.indexOf(merchantNorm) >= 0;
    }
    if (match) conAcreedor.push(d);
    else sinAcreedor.push(d);
  }
  // Ordenar cada grupo por fecha asc (FIFO friendly)
  const byFechaAsc = (a, b) => {
    const fa = String(a.fecha || ''), fb = String(b.fecha || '');
    return fa < fb ? -1 : (fa > fb ? 1 : 0);
  };
  conAcreedor.sort(byFechaAsc);
  sinAcreedor.sort(byFechaAsc);
  st.deudasAcreedor = conAcreedor;
  st.deudasOtros = sinAcreedor;

  // Pre-poblar FIFO sobre las del acreedor (las que más probablemente quiere).
  // Si no hay deudas del acreedor → caer a "todas" para que el usuario al menos
  // pueda marcar manualmente.
  const baseFifo = conAcreedor.length > 0 ? conAcreedor : sinAcreedor;
  const fifo = distribuirFifoLocal(baseFifo, mov.monto);
  // Las del acreedor con monto>0 quedan MARCADAS con el monto FIFO. Las que no
  // les tocó nada quedan DESmarcadas (decisión documentada en spec).
  for (const d of baseFifo) {
    if (fifo.asignaciones[d.id] && fifo.asignaciones[d.id] > 0) {
      st.marcadas[d.id] = true;
      st.asignaciones[d.id] = fifo.asignaciones[d.id];
    } else {
      st.marcadas[d.id] = false;
      st.asignaciones[d.id] = 0;
    }
  }

  // Render
  _multiModalRender();
}

function _multiModalRender() {
  const st = _multiModalState();
  const cfg = _multiCfg();
  const mov = st.mov;
  if (!mov) return;

  const prompt = document.getElementById('asociar-multi-modal-prompt');
  const list = document.getElementById('asociar-multi-modal-list');
  const others = document.getElementById('asociar-multi-modal-others');
  const othersList = document.getElementById('asociar-multi-others-list');
  const othersToggle = document.getElementById('asociar-multi-others-toggle');
  const othersLabel = document.querySelector('.asociar-multi-others-label');

  // Texto del prompt
  const totalAcreedor = st.deudasAcreedor.length;
  if (totalAcreedor === 0 && st.deudasOtros.length === 0) {
    prompt.innerHTML = `<span style="color:var(--text-tertiary)">No tienes ${cfg.entidadPlural} pendientes. Este movimiento queda como está.</span>`;
    list.innerHTML = '';
    others.hidden = true;
    document.getElementById('asociar-multi-submit').disabled = true;
    _multiModalCounterUpdate();
    return;
  }

  const acreedorLabel = st.deudasAcreedor.length > 0 ? cfg.personaDe(st.deudasAcreedor[0]) : '';

  if (st.deudasAcreedor.length > 0) {
    prompt.innerHTML = `Asignás a cada ${cfg.entidad} con <strong>${escHtml(acreedorLabel || 'la persona')}</strong>:`;
  } else {
    prompt.innerHTML = `<span style="color:#f59e0b">⚠ No encontré ${cfg.entidadPlural} de un ${cfg.persona} que calce con "${escHtml(mov.merchant || '')}"</span>. Marcá manualmente los que correspondan abajo:`;
  }

  // Render del grupo principal (del acreedor) — o todos si no hay match.
  const principal = st.deudasAcreedor.length > 0 ? st.deudasAcreedor : st.deudasOtros;
  list.innerHTML = principal.map(d => _multiModalCardHTML(d, mov)).join('');

  // Render del grupo "otros" sólo si HAY match de acreedor (sino ya están todas arriba).
  if (st.deudasAcreedor.length > 0 && st.deudasOtros.length > 0) {
    othersList.innerHTML = st.deudasOtros.map(d => _multiModalCardHTML(d, mov)).join('');
    othersLabel.textContent = `Mostrar ${cfg.entidadPlural} de otros ${cfg.personaPlural} (${st.deudasOtros.length})`;
    others.hidden = false;
    othersList.hidden = !st.othersExpanded;
    othersToggle.setAttribute('aria-expanded', st.othersExpanded ? 'true' : 'false');
  } else {
    others.hidden = true;
  }

  _multiModalWireCards();
  _multiModalCounterUpdate();
}

function _multiModalCardHTML(d, mov) {
  const st = _multiModalState();
  const marcada = !!st.marcadas[d.id];
  const asignado = Number(st.asignaciones[d.id]) || 0;
  const restante = Number(d.monto_restante) || 0;
  const acreedor = _multiCfg().personaDe(d) || '(sin nombre)';

  // Determinar badge según el monto asignado vs restante.
  let badge = '';
  let cardClass = '';
  if (marcada && asignado > 0) {
    if (Math.abs(asignado - restante) < 0.01) {
      badge = '<span class="asociar-multi-card-badge asociar-multi-card-badge--cierra">cierra ✓</span>';
      cardClass = ' asociar-multi-card--cierra';
    } else if (asignado > restante + 0.01) {
      badge = '<span class="asociar-multi-card-badge asociar-multi-card-badge--excede">⚠ excede</span>';
      cardClass = ' asociar-multi-card--excede';
    } else {
      badge = '<span class="asociar-multi-card-badge asociar-multi-card-badge--parcial">parcial</span>';
    }
  }
  if (marcada) cardClass += ' asociar-multi-card--checked';
  else cardClass += ' asociar-multi-card--disabled';

  const inputVal = marcada ? Math.round(asignado || 0) : '';
  const inputDisabled = marcada ? '' : 'disabled';

  return `
    <div class="asociar-multi-card${cardClass}" data-deuda-id="${escHtml(d.id)}">
      <div class="asociar-multi-card-head">
        <input type="checkbox" class="asociar-multi-check"
               data-deuda-id="${escHtml(d.id)}"
               ${marcada ? 'checked' : ''}
               aria-label="Incluir deuda con ${escHtml(acreedor)}">
        <div class="asociar-multi-card-title">👤 ${escHtml(acreedor)}</div>
        <div class="asociar-multi-card-restante">${fmtCOP(restante)}</div>
      </div>
      <div class="asociar-multi-card-meta">
        ${fmtFechaCorta(d.fecha)} · ${escHtml(d.descripcion || '')}
        ${(d.parciales && d.parciales.length > 0) ? ` · ya pagado ${fmtCOP(d.pagado_parcial || 0)}` : ''}
      </div>
      <div class="asociar-multi-card-input-row">
        <span class="asociar-multi-card-input-label">Asignar:</span>
        <input type="number" class="asociar-multi-card-input"
               data-deuda-id="${escHtml(d.id)}"
               inputmode="numeric"
               min="0" max="${restante}" step="1"
               value="${inputVal}"
               ${inputDisabled}
               aria-label="Monto a asignar a esta deuda">
        ${badge}
      </div>
    </div>
  `;
}

function _multiModalWireCards() {
  // Checkbox toggle
  document.querySelectorAll('.asociar-multi-check').forEach(cb => {
    cb.addEventListener('change', e => {
      const id = cb.dataset.deudaId;
      const st = _multiModalState();
      st.marcadas[id] = cb.checked;
      if (!cb.checked) {
        st.asignaciones[id] = 0;
      } else {
        // Al marcar de nuevo, sugerir min(restante, sobrante actual).
        const deuda = st.deudasAcreedor.concat(st.deudasOtros).find(d => d.id === id);
        const restante = deuda ? Number(deuda.monto_restante) : 0;
        const sobrante = _multiModalSobrante();
        st.asignaciones[id] = Math.max(0, Math.min(restante, sobrante));
      }
      _multiModalRender();
    });
  });
  // Input change
  document.querySelectorAll('.asociar-multi-card-input').forEach(inp => {
    inp.addEventListener('input', e => {
      const id = inp.dataset.deudaId;
      const st = _multiModalState();
      const v = Number(inp.value) || 0;
      st.asignaciones[id] = Math.max(0, v);
      // Re-render sólo la card afectada (evita perder foco del input).
      _multiModalCardRerender(id);
      _multiModalCounterUpdate();
    });
  });
}

// Re-render parcial de UNA card cuando cambia el monto (no perder foco).
// Actualiza badge + clases de la card sin reescribir el input.
function _multiModalCardRerender(deudaId) {
  const st = _multiModalState();
  const card = document.querySelector(`.asociar-multi-card[data-deuda-id="${CSS.escape(deudaId)}"]`);
  if (!card) return;
  const allDeudas = st.deudasAcreedor.concat(st.deudasOtros);
  const d = allDeudas.find(x => x.id === deudaId);
  if (!d) return;
  const marcada = !!st.marcadas[deudaId];
  const asignado = Number(st.asignaciones[deudaId]) || 0;
  const restante = Number(d.monto_restante) || 0;

  // Update classes
  card.classList.toggle('asociar-multi-card--checked', marcada);
  card.classList.toggle('asociar-multi-card--disabled', !marcada);
  card.classList.toggle('asociar-multi-card--cierra',
    marcada && asignado > 0 && Math.abs(asignado - restante) < 0.01);
  card.classList.toggle('asociar-multi-card--excede',
    marcada && asignado > restante + 0.01);

  // Update badge
  const row = card.querySelector('.asociar-multi-card-input-row');
  const existingBadge = row.querySelector('.asociar-multi-card-badge');
  if (existingBadge) existingBadge.remove();
  if (marcada && asignado > 0) {
    let badgeHTML = '';
    if (Math.abs(asignado - restante) < 0.01) {
      badgeHTML = '<span class="asociar-multi-card-badge asociar-multi-card-badge--cierra">cierra ✓</span>';
    } else if (asignado > restante + 0.01) {
      badgeHTML = '<span class="asociar-multi-card-badge asociar-multi-card-badge--excede">⚠ excede</span>';
    } else {
      badgeHTML = '<span class="asociar-multi-card-badge asociar-multi-card-badge--parcial">parcial</span>';
    }
    row.insertAdjacentHTML('beforeend', badgeHTML);
  }
}

// Calcula la suma actual de asignaciones marcadas.
function _multiModalSumaAsignada() {
  const st = _multiModalState();
  let suma = 0;
  for (const id in st.marcadas) {
    if (st.marcadas[id]) suma += Number(st.asignaciones[id]) || 0;
  }
  return suma;
}

function _multiModalSobrante() {
  const st = _multiModalState();
  if (!st.mov) return 0;
  return Math.max(0, Number(st.mov.monto) - _multiModalSumaAsignada());
}

// Muestra/oculta el panel de sobrante (solo modo reembolso, suma < ingreso) y
// refleja la opción activa (st.sobranteModo). `monto` es el sobrante a mostrar.
function _multiModalSobranteRender(mostrar, monto) {
  const panel = document.getElementById('asociar-multi-sobrante');
  if (!panel) return;
  if (!mostrar) { panel.hidden = true; return; }
  const st = _multiModalState();
  panel.hidden = false;
  const textEl = document.getElementById('asociar-multi-sobrante-text');
  if (textEl) {
    textEl.innerHTML = `Te transfirieron <strong>${fmtCOP(monto)}</strong> de más — ¿qué hacés con eso?`;
  }
  panel.querySelectorAll('.asociar-multi-sobrante-opt').forEach(btn => {
    const activa = btn.dataset.sobranteModo === st.sobranteModo;
    btn.classList.toggle('asociar-multi-sobrante-opt--active', activa);
    btn.setAttribute('aria-checked', activa ? 'true' : 'false');
  });
}

function _multiModalCounterUpdate() {
  const st = _multiModalState();
  const cfg = _multiCfg();
  const mov = st.mov;
  if (!mov) return;
  const target = Number(mov.monto) || 0;
  const suma = _multiModalSumaAsignada();
  const diff = suma - target;

  const esReembolso = cfg.mode === 'reembolso';
  const sobrante = diff < 0 ? -diff : 0;

  const counter = document.getElementById('asociar-multi-counter');
  const sumEl = document.getElementById('asociar-multi-counter-sum');
  const targetEl = document.getElementById('asociar-multi-counter-target');
  const statusEl = document.getElementById('asociar-multi-counter-status');
  const submitBtn = document.getElementById('asociar-multi-submit');
  if (!counter || !sumEl || !targetEl || !statusEl || !submitBtn) return;

  // Panel de sobrante: solo aplica en reembolso con suma < ingreso (sobra plata).
  // En cualquier otro caso (pago_deuda, o suma >= ingreso) lo ocultamos.
  const mostrarSobrante = esReembolso && diff < 0;
  _multiModalSobranteRender(mostrarSobrante, sobrante);

  sumEl.textContent = fmtCOP(suma);
  targetEl.textContent = fmtCOP(target);

  // Validaciones pre-submit (espejo del backend):
  //   1. Suma exacta (tolerancia 0.01)
  //   2. Cada monto marcado > 0
  //   3. Cada monto marcado <= restante de su deuda
  //   4. Al menos 1 deuda marcada
  let problemas = [];
  let nAsignadas = 0;
  for (const id in st.marcadas) {
    if (!st.marcadas[id]) continue;
    nAsignadas++;
    const monto = Number(st.asignaciones[id]) || 0;
    if (monto <= 0) problemas.push('monto_cero');
    const deuda = st.deudasAcreedor.concat(st.deudasOtros).find(d => d.id === id);
    if (deuda && monto > Number(deuda.monto_restante) + 0.01) problemas.push('excede:' + id);
  }
  const sumaExacta = Math.abs(diff) < 0.01;
  const tieneExcedo = problemas.some(p => p.startsWith('excede:'));
  const tieneCero = problemas.includes('monto_cero');

  // Actualizar estilo + texto + estado del botón
  counter.classList.remove('asociar-multi-counter--ok',
                           'asociar-multi-counter--falta',
                           'asociar-multi-counter--excede');

  if (nAsignadas === 0) {
    statusEl.textContent = `Marcá al menos un ${cfg.entidad}`;
    submitBtn.disabled = true;
    submitBtn.textContent = '✓ Aplicar asociaciones';
    return;
  }
  if (tieneCero) {
    statusEl.textContent = `⚠ Hay ${cfg.entidadPlural} marcad${cfg.mode === 'reembolso' ? 'os' : 'as'} con monto $0. Asigná o desmarcá.`;
    counter.classList.add('asociar-multi-counter--excede');
    submitBtn.disabled = true;
    return;
  }
  if (tieneExcedo) {
    statusEl.textContent = `⚠ Hay asignaciones que exceden el restante de su ${cfg.entidad}.`;
    counter.classList.add('asociar-multi-counter--excede');
    submitBtn.disabled = true;
    return;
  }
  if (sumaExacta) {
    statusEl.textContent = '✓ Listo';
    counter.classList.add('asociar-multi-counter--ok');
    submitBtn.disabled = false;
    submitBtn.textContent = `✓ Aplicar ${nAsignadas} ${nAsignadas === 1 ? 'asociación' : 'asociaciones'}`;
    return;
  }
  if (diff < 0) {
    // Reembolso: la suma < ingreso es VÁLIDA → el faltante es "sobrante" (me
    // transfirieron de más). El usuario debe elegir qué hacer con el sobrante.
    if (esReembolso) {
      counter.classList.add('asociar-multi-counter--falta');
      if (!st.sobranteModo) {
        statusEl.textContent = `Elegí qué hacer con el sobrante de ${fmtCOP(sobrante)}`;
        submitBtn.disabled = true;
        return;
      }
      statusEl.textContent = `✓ Aplicar ${nAsignadas} + sobrante`;
      counter.classList.remove('asociar-multi-counter--falta');
      counter.classList.add('asociar-multi-counter--ok');
      submitBtn.disabled = false;
      submitBtn.textContent = `✓ Aplicar ${nAsignadas} ${nAsignadas === 1 ? 'asociación' : 'asociaciones'} + sobrante`;
      return;
    }
    // pago_deuda: comportamiento original (exige suma exacta).
    statusEl.textContent = `Faltan ${fmtCOP(-diff)} por asignar`;
    counter.classList.add('asociar-multi-counter--falta');
    submitBtn.disabled = true;
    return;
  }
  // diff > 0
  statusEl.textContent = `Excede ${fmtCOP(diff)} del total · reducí alguna asignación`;
  counter.classList.add('asociar-multi-counter--excede');
  submitBtn.disabled = true;
}

// Botón "↩ Auto-distribuir restante (FIFO)": redistribuye el sobrante actual
// entre las deudas marcadas (en orden FIFO) que aún tengan espacio (asignado <
// restante). Si todas están llenas y aún sobra → marca y rellena las siguientes
// del acreedor que estaban desmarcadas.
function _multiModalAutoDistribuir() {
  const st = _multiModalState();
  if (!st.mov) return;
  const sobrante = _multiModalSobrante();
  // Si la suma ya es exacta, nada que hacer.
  if (Math.abs(sobrante) < 0.01) {
    toast('Ya está exacto', 'info');
    return;
  }
  // Si la suma EXCEDE el total, la "auto-distribución" no aplica (el usuario
  // tiene que reducir manualmente). Mensaje claro.
  if (sobrante < 0) {
    toast('La suma excede el total. Reducí alguna asignación.', 'warn');
    return;
  }

  let restanteAdistribuir = sobrante;
  // Paso 1: rellenar las marcadas que tienen monto < restante.
  const marcadasOrdenadas = st.deudasAcreedor.concat(st.deudasOtros)
    .filter(d => st.marcadas[d.id])
    .sort((a, b) => {
      const fa = String(a.fecha || ''), fb = String(b.fecha || '');
      return fa < fb ? -1 : (fa > fb ? 1 : 0);
    });
  for (const d of marcadasOrdenadas) {
    if (restanteAdistribuir <= 0.005) break;
    const actual = Number(st.asignaciones[d.id]) || 0;
    const restante = Number(d.monto_restante) || 0;
    const espacio = restante - actual;
    if (espacio <= 0.005) continue;
    const sumar = Math.min(espacio, restanteAdistribuir);
    st.asignaciones[d.id] = actual + sumar;
    restanteAdistribuir -= sumar;
  }
  // Paso 2: si aún sobra, marcar y rellenar las del acreedor desmarcadas en
  // orden FIFO.
  if (restanteAdistribuir > 0.005) {
    const desmarcadas = st.deudasAcreedor
      .filter(d => !st.marcadas[d.id])
      .sort((a, b) => {
        const fa = String(a.fecha || ''), fb = String(b.fecha || '');
        return fa < fb ? -1 : (fa > fb ? 1 : 0);
      });
    for (const d of desmarcadas) {
      if (restanteAdistribuir <= 0.005) break;
      const restante = Number(d.monto_restante) || 0;
      if (restante <= 0.005) continue;
      const sumar = Math.min(restante, restanteAdistribuir);
      st.marcadas[d.id] = true;
      st.asignaciones[d.id] = sumar;
      restanteAdistribuir -= sumar;
    }
  }
  _multiModalRender();
}

async function _multiModalSubmit() {
  const st = _multiModalState();
  const cfg = _multiCfg();
  const mov = st.mov;
  if (!mov) return;
  const statusEl = document.getElementById('asociar-multi-modal-status');
  const submitBtn = document.getElementById('asociar-multi-submit');

  // Construir array de asociaciones con monto > 0 y marcadas.
  const asociaciones = [];
  for (const id in st.marcadas) {
    if (!st.marcadas[id]) continue;
    const monto = Number(st.asignaciones[id]) || 0;
    if (monto > 0) asociaciones.push({ [cfg.idField]: id, monto });
  }
  if (asociaciones.length === 0) {
    statusEl.textContent = `Marcá al menos un ${cfg.entidad} con monto > 0`;
    statusEl.style.color = '#ef4444';
    return;
  }

  // Reembolso con sobrante (suma < ingreso): hay que clasificarlo. Si el usuario
  // no eligió, bloqueamos (el backend exige sobrante.modo cuando suma < ingreso).
  const sobrante = cfg.mode === 'reembolso' ? _multiModalSobrante() : 0;
  if (cfg.mode === 'reembolso' && sobrante > 0.01 && !st.sobranteModo) {
    statusEl.textContent = `Elegí qué hacer con el sobrante de ${fmtCOP(sobrante)}`;
    statusEl.style.color = '#ef4444';
    return;
  }

  // Confirmación si solo es 1 — sugerir usar el modal singular. Si son >=2,
  // ir directo (es el caso de uso del modal multi).
  if (asociaciones.length === 1) {
    if (!(await confirmModal({
      title: 'Solo 1 asociación marcada',
      message: `Marcaste solo 1 ${cfg.entidad}. Para asociaciones simples usá el botón de asociar individual. ¿Continuar igualmente?`,
      confirmText: 'Continuar'
    }))) return;
  }

  statusEl.textContent = '⏳ Aplicando...';
  statusEl.style.color = 'var(--text-tertiary)';
  submitBtn.disabled = true;

  try {
    const body = {
      [cfg.movIdField]: mov.id,
      asociaciones: asociaciones,
      fecha: dateToYMD(new Date()),
    };
    // Solo reembolso con sobrante real (suma < ingreso): clasificar el faltante.
    // Si suma == ingreso (sobrante≈0) NO se manda sobrante (regla del backend).
    if (cfg.mode === 'reembolso' && sobrante > 0.01) {
      body.sobrante = { modo: st.sobranteModo };
    }
    const res = await apiPost(cfg.postAction, body);
    const r = await res.json();
    if (!r.ok) {
      statusEl.textContent = `❌ ${r.error || 'Error desconocido'}`;
      statusEl.style.color = '#ef4444';
      submitBtn.disabled = false;
      return;
    }

    // Construir toast post-éxito
    const cerradas = Number(r.n_cerradas || 0);
    const total = Number(r.n_asociaciones || asociaciones.length);
    const parciales = total - cerradas;
    let toastMsg;
    if (r.already) {
      toastMsg = '✓ Ya estaba aplicado (idempotente)';
    } else if (parciales === 0) {
      toastMsg = `✓ Repartido · ${cerradas} ${cerradas === 1 ? cfg.entidad + ' cerrad' + (cfg.mode === 'reembolso' ? 'o' : 'a') : cfg.entidadPlural + ' cerrad' + (cfg.mode === 'reembolso' ? 'os' : 'as')}`;
    } else if (cerradas === 0) {
      toastMsg = `✓ Repartido · ${parciales} ${parciales === 1 ? 'abono parcial' : 'abonos parciales'}`;
    } else {
      toastMsg = `✓ Repartido · ${cerradas} cerrad${cfg.mode === 'reembolso' ? 'o' : 'a'}${cerradas === 1 ? '' : 's'} + ${parciales} parcial${parciales === 1 ? '' : 'es'}`;
    }
    statusEl.textContent = toastMsg;
    statusEl.style.color = '#10b981';
    toast(toastMsg, 'ok');

    // Optimistic update SOLO en pago_deuda (su shape: r.movimientos + r.deudas).
    // En reembolso el retorno trae r.prestamos → saltamos el optimistic y dejamos
    // que el reload refresque (más simple, sin divergencia de shape). §32.
    if (!r.already && cfg.mode === 'pago_deuda') {
      _multiModalOptimisticUpdate(mov, r);
    }

    // Reload + close diferido. Reabrir la cuenta virtual del modo.
    await loadMovimientos();
    applyFilters();
    const cuentaReabrir = cfg.mode === 'reembolso' ? 'cuentas_por_cobrar' : 'cuentas_por_pagar';
    setTimeout(() => {
      const backdrop = document.getElementById('asociar-multi-modal-backdrop');
      if (backdrop) backdrop.hidden = true;
      openCuentaModal(cuentaReabrir);
    }, 900);
  } catch (err) {
    statusEl.textContent = `❌ Error de red: ${err}`;
    statusEl.style.color = '#ef4444';
    submitBtn.disabled = false;
  }
}

function _multiModalOptimisticUpdate(movOriginal, resp) {
  const movs = Array.isArray(resp.movimientos) ? resp.movimientos : [];
  if (movs.length === 0) return;

  // Fila 0 = el mov original mutado. Actualizamos in-place en STATE.movimientos.
  const padre = movs.find(m => m.es_padre) || movs[0];
  const padreLocal = STATE.movimientos.find(x => x.id === movOriginal.id);
  if (padreLocal && padre) {
    padreLocal.tipo = padre.tipo || 'transferencia';
    padreLocal.cuenta_destino = padre.cuenta_destino || 'cuentas_por_pagar';
    padreLocal.cuenta_origen = padre.cuenta_origen || padreLocal.cuenta_origen;
    padreLocal.monto = Number(padre.monto) || padreLocal.monto;
    padreLocal.categoria = '';
    padreLocal.subcategoria = '';
    padreLocal.merchant = padre.merchant || 'Pago de deuda';
    padreLocal.descripcion = padre.descripcion || padreLocal.descripcion;
    if (padre.dedup_key) padreLocal.dedup_key = padre.dedup_key;
    if (padre.notas) padreLocal.notas = padre.notas;
  }

  // Hijos (filas N-1) — UNSHIFT en STATE.movimientos.
  const hijos = movs.filter(m => !m.es_padre);
  for (const hijo of hijos) {
    if (!hijo || !hijo.id) continue;
    // Defensa: si por algún motivo el id ya existe, no duplicar.
    if (STATE.movimientos.find(x => x.id === hijo.id)) continue;
    STATE.movimientos.unshift({
      id: hijo.id,
      dedup_key: hijo.dedup_key,
      fecha: movOriginal.fecha,
      fechaStr: movOriginal.fechaStr || dateToYMD(movOriginal.fecha),
      timestamp: movOriginal.timestamp,
      tipo: hijo.tipo,
      cuenta_origen: hijo.cuenta_origen,
      cuenta_destino: hijo.cuenta_destino,
      monto: Number(hijo.monto),
      moneda: 'COP',
      categoria: '',
      subcategoria: '',
      merchant: hijo.merchant || 'Pago de deuda',
      descripcion: hijo.descripcion || 'Pago a deuda',
      notas: hijo.notas || '',
      revisado: false,
    });
  }

  // Deudas: actualizar notas in-place.
  const deudas = Array.isArray(resp.deudas) ? resp.deudas : [];
  for (const dr of deudas) {
    if (!dr || !dr.id) continue;
    const deudaLocal = STATE.movimientos.find(x => x.id === dr.id);
    if (deudaLocal && dr.notas) {
      deudaLocal.notas = dr.notas;
    }
  }
}

function closeAsociarMultiModal() {
  const backdrop = document.getElementById('asociar-multi-modal-backdrop');
  if (backdrop) backdrop.hidden = true;
  const st = _multiModalState();
  st.mov = null;
  st.deudasAcreedor = [];
  st.deudasOtros = [];
  st.asignaciones = {};
  st.marcadas = {};
  st.othersExpanded = false;
}

// =============================================================================
// Modal "Marcar saldado": registra el reembolso de un préstamo pendiente.
// Crea transferencia cuentas_por_cobrar → cuenta destino y marca el préstamo
// original con notas+=saldado:fecha:monto para que la vista pueda filtrarlo.
// =============================================================================
function openSaldarPrestamoModal(prestamoId) {
  const prestamo = STATE.movimientos.find(m => m.id === prestamoId);
  if (!prestamo) { toast('Préstamo no encontrado', 'error'); return; }
  STATE.saldarPrestamoId = prestamoId;
  const deudor = (prestamo.descripcion || '').replace(/^Préstamo a /i, '').trim() || 'sin especificar';
  // Cuentas líquidas activas para recibir el pago (excluye TCs y compras_proyectadas).
  const cuentasOpts = CUENTAS.filter(c =>
    c.activo !== false &&
    c.naturaleza === 'activo' &&
    c.id !== 'cuentas_por_cobrar' &&
    c.id !== 'compras_proyectadas'
  );
  openSaldarModal({
    mode: 'saldar_prestamo',
    movRef: prestamo,
    contraparte: deudor,
    contraparteLabel: 'Deudor',
    titulo: 'Saldar préstamo',
    cuentaLabel: '¿A qué cuenta te pagaron?',
    cuentasOpts,
    cuentaDefault: 'banco_a_ahorros',
  });
}

// Bug #6 del audit qa-tester 2026-05-23: parsea las notas para sumar pagos
// parciales PREVIOS y compararlos con el monto original. Si el usuario hizo
// un `pagada_parcial:2026-05-01:100k` antes y ahora paga $200k de una deuda
// total de $300k, sin esto el handler marcaba "pagada_parcial" porque solo
// comparaba el pago NUEVO ($200k < $300k). Ahora: $100k + $200k = $300k →
// "pagada". Patrón de notas: ',TIPO:YMD:monto' donde TIPO es uno de los
// tipos parciales conocidos.
function sumarParcialesPrevios(notas, tipoBase) {
  if (!notas) return 0;
  const regex = new RegExp(`${tipoBase}:[^,]*?:(-?\\d+(?:\\.\\d+)?)`, 'g');
  let total = 0;
  let m;
  while ((m = regex.exec(notas)) !== null) {
    const v = Number(m[1]);
    if (isFinite(v)) total += v;
  }
  return total;
}

async function confirmarSaldarPrestamo({ prestamo, cuentaDestino, montoRecibido, fechaPago, deudor }) {
  // dedup_key EXPLÍCITO con prefijo manual: + HHMMSS. Sin esto, add_movimiento
  // genera `internal:fecha:monto:cuentas-ordenadas` y dos reembolsos parciales
  // del mismo monto/día/banco colisionarían → el segundo se descartaría por
  // dedup → reembolso perdido. El HHMMSS los distingue. Simétrico a registrarDeudaSubmit.
  const _now = new Date();
  const _hhmmss = `${String(_now.getHours()).padStart(2,'0')}${String(_now.getMinutes()).padStart(2,'0')}${String(_now.getSeconds()).padStart(2,'0')}`;
  const _slug = String(deudor || 'prestamo').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'prestamo';
  const _dedupKey = `manual:cuentas_por_cobrar:${String(fechaPago).replace(/-/g, '')}:${_hhmmss}:${montoRecibido}:reemb-${_slug}`;
  // 1. Crear movimiento nuevo de transferencia: cuentas_por_cobrar → cuenta_destino
  const mov = {
    tipo: 'transferencia',
    fecha: fechaPago,
    cuenta_origen: 'cuentas_por_cobrar',
    cuenta_destino: cuentaDestino,
    monto: montoRecibido,
    moneda: 'COP',
    categoria: '',
    subcategoria: '',
    merchant: 'Reembolso de préstamo',
    descripcion: `Reembolso de ${deudor}`,
    fuente: 'saldo_dashboard',
    notas: `link_prestamo:${prestamo.id}`,
    dedup_key: _dedupKey,
  };

  const r1 = await postConfig('add_movimiento', { movimiento: mov });
  if (!r1.ok) {
    toast('No se pudo registrar el reembolso: ' + (r1.error || 'error desconocido'), 'error');
    return;
  }

  // 2. Actualizar el préstamo original con notas saldado:fecha:monto.
  // Bug #6: incluir reembolsos parciales previos en el cómputo.
  const parcialesPrevios = sumarParcialesPrevios(prestamo.notas, 'saldado_parcial');
  const totalSaldado = parcialesPrevios + Number(montoRecibido);
  const tipoSaldo = totalSaldado >= Number(prestamo.monto) ? 'saldado' : 'saldado_parcial';
  const notasNuevas = (prestamo.notas || '') + `,${tipoSaldo}:${fechaPago}:${montoRecibido}`;
  const r2 = await postConfig('update_movimiento', {
    id: prestamo.id,
    fields: { notas: notasNuevas },
  });

  // OPTIMISTIC UPDATE del movimiento NUEVO (r1) — siempre, porque r1.ok=true.
  const movId = (r1.movimiento && r1.movimiento.id) || ('mov_local_' + Date.now());
  const nuevoMovLocal = {
    id: movId,
    fecha: ymdToDate(fechaPago),
    fechaStr: fechaPago,
    timestamp: ymdToDate(fechaPago).getTime(),
    hora: '',
    tipo: 'transferencia',
    cuenta_origen: 'cuentas_por_cobrar',
    cuenta_destino: cuentaDestino,
    monto: montoRecibido,
    moneda: 'COP',
    categoria: '',
    subcategoria: '',
    merchant: 'Reembolso de préstamo',
    descripcion: `Reembolso de ${deudor}`,
    fuente: 'saldo_dashboard',
    dedup_key: (r1.movimiento && r1.movimiento.dedup_key) || _dedupKey,
    notas: `link_prestamo:${prestamo.id}`,
    revisado: false,  // Bug #35: consistencia con parseRow (default no revisado).
  };
  STATE.movimientos.unshift(nuevoMovLocal);

  // NH2: no mentir cuando r2 falla. Antes: marcábamos `presLocal.notas`
  // localmente y mostrábamos toast de éxito incluso si el backend descartó
  // la marca — silent partial success. El refresh a los 5s revertía la
  // marca local y el préstamo reaparecía sin explicación.
  if (r2.ok) {
    const presLocal = STATE.movimientos.find(m => m.id === prestamo.id);
    if (presLocal) presLocal.notas = notasNuevas;
    toast(`✓ Préstamo de ${deudor} saldado: ${fmtCOP(montoRecibido)}`);
  } else {
    console.warn('[saldar] r1.ok pero r2 falló', { prestamoId: prestamo.id, r2 });
    toast(
      `Reembolso de ${fmtCOP(montoRecibido)} registrado, pero el préstamo de ${deudor} sigue marcado como pendiente. ` +
      `Edita el movimiento original a mano (ID ${prestamo.id}) o reintenta desde la lista. ` +
      `Detalle: ${r2.error || 'sin detalle'}`,
      'error'
    );
  }

  applyFilters();
  // Re-abrir el modal con datos actualizados (lectura optimista del state)
  setTimeout(() => openCuentaModal('cuentas_por_cobrar'), 100);

  // En background, sincronizar con el sheet real para confirmar
  // (el CSV puede tener cache de unos segundos; esto valida pasado ese tiempo).
  setTimeout(async () => {
    try {
      await loadMovimientos();
      applyFilters();
    } catch (_) { /* silent — la versión local ya está visible */ }
  }, 5000);
}

// -----------------------------------------------------------------------------
// PAGAR DEUDA (simétrico a SALDAR PRÉSTAMO pero para cuentas_por_pagar):
// abre prompts para elegir cuenta de origen del pago y registra una
// transferencia <cuenta_pago> → cuentas_por_pagar. Marca el movimiento original
// del préstamo recibido con `pagada:fecha:monto` en notas para que salga de la
// lista de pendientes.
// -----------------------------------------------------------------------------
function openPagarDeudaModal(deudaId) {
  const deuda = STATE.movimientos.find(m => m.id === deudaId);
  if (!deuda) { toast('Deuda no encontrada', 'error'); return; }
  STATE.pagarDeudaId = deudaId;
  const acreedor = (deuda.descripcion || '').replace(/^Préstamo de /i, '').trim() || 'sin especificar';
  const cuentasOpts = CUENTAS.filter(c =>
    c.activo !== false &&
    c.naturaleza === 'activo' &&
    c.id !== 'cuentas_por_cobrar' &&
    c.id !== 'cuentas_por_pagar' &&
    c.id !== 'compras_proyectadas'
  );
  openSaldarModal({
    mode: 'pagar_deuda',
    movRef: deuda,
    contraparte: acreedor,
    contraparteLabel: 'Acreedor',
    titulo: 'Pagar deuda',
    cuentaLabel: '¿Desde qué cuenta vas a pagar?',
    cuentasOpts,
    cuentaDefault: 'banco_a_ahorros',
  });
}

// Modal unificado para Saldar préstamo / Pagar deuda. Reemplaza los 3 prompt()
// nativos que eran el peor flujo mobile del dashboard (UX#1 del consolidado).
// El submit ramifica entre confirmarSaldarPrestamo y confirmarPagarDeuda según
// el modo guardado en el backdrop.
function openSaldarModal(opts) {
  const backdrop = document.getElementById('saldar-modal-backdrop');
  const form = document.getElementById('saldar-modal-form');
  const monto = Number(opts.movRef.monto) || 0;
  const hoy = new Date(); const yyyy = hoy.getFullYear();
  const hoyStr = `${yyyy}-${String(hoy.getMonth() + 1).padStart(2, '0')}-${String(hoy.getDate()).padStart(2, '0')}`;

  backdrop.dataset.mode = opts.mode;
  document.getElementById('saldar-modal-title').textContent = opts.titulo;
  document.getElementById('saldar-modal-meta').innerHTML = `
    <span class="meta-pill">${opts.contraparteLabel}: ${opts.contraparte}</span>
    <span class="meta-pill">${fmtCOP(monto)}</span>
    <span class="meta-pill">${opts.movRef.fechaStr || fmtDate(opts.movRef.fecha)}</span>
  `;
  document.getElementById('saldar-modal-cuenta-label').firstChild.textContent = opts.cuentaLabel;

  // Poblar select de cuentas
  const sel = form.cuenta;
  sel.innerHTML = opts.cuentasOpts.map(c =>
    `<option value="${c.id}" ${c.id === opts.cuentaDefault ? 'selected' : ''}>${c.short}</option>`
  ).join('');

  form.monto.value = monto;
  form.fecha.value = hoyStr;
  document.getElementById('saldar-modal-hint').textContent = '';
  document.getElementById('saldar-modal-status').textContent = '';
  document.getElementById('saldar-modal-status').className = 'modal-status';
  backdrop.hidden = false;
  setTimeout(() => sel.focus(), 50);

  // Live hint: si el monto excede el original, advertir inline (no confirm anidado).
  const hintEl = document.getElementById('saldar-modal-hint');
  const updateHint = () => {
    const v = Number(form.monto.value) || 0;
    if (v > monto) {
      hintEl.textContent = `⚠ Monto excede el original (${fmtCOP(monto)}). Vas a continuar de todas formas.`;
      hintEl.style.color = '#b45309';
    } else if (v > 0 && v < monto) {
      hintEl.textContent = `Pago parcial. Restará ${fmtCOP(monto - v)}.`;
      hintEl.style.color = 'var(--text-tertiary)';
    } else {
      hintEl.textContent = '';
    }
  };
  form.monto.oninput = updateHint;
}

function closeSaldarModal() {
  document.getElementById('saldar-modal-backdrop').hidden = true;
  STATE.saldarPrestamoId = null;
  STATE.pagarDeudaId = null;
}

async function saldarModalSubmit(e) {
  e.preventDefault();
  const backdrop = document.getElementById('saldar-modal-backdrop');
  const form = e.target;
  const mode = backdrop.dataset.mode;
  const cuenta = form.cuenta.value;
  const monto = Number(form.monto.value) || 0;
  const fecha = form.fecha.value;
  const status = document.getElementById('saldar-modal-status');

  if (!cuenta) { status.textContent = '⚠ Elige una cuenta'; status.className = 'modal-status error'; return; }
  if (!monto || monto <= 0) { status.textContent = '⚠ Monto inválido'; status.className = 'modal-status error'; return; }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) { status.textContent = '⚠ Fecha inválida'; status.className = 'modal-status error'; return; }

  status.textContent = 'Guardando…';
  status.className = 'modal-status';

  if (mode === 'saldar_prestamo') {
    const prestamo = STATE.movimientos.find(m => m.id === STATE.saldarPrestamoId);
    if (!prestamo) { status.textContent = '⚠ Préstamo no encontrado'; status.className = 'modal-status error'; return; }
    const deudor = (prestamo.descripcion || '').replace(/^Préstamo a /i, '').trim() || 'sin especificar';
    await confirmarSaldarPrestamo({ prestamo, cuentaDestino: cuenta, montoRecibido: monto, fechaPago: fecha, deudor });
  } else if (mode === 'pagar_deuda') {
    const deuda = STATE.movimientos.find(m => m.id === STATE.pagarDeudaId);
    if (!deuda) { status.textContent = '⚠ Deuda no encontrada'; status.className = 'modal-status error'; return; }
    const acreedor = (deuda.descripcion || '').replace(/^Préstamo de /i, '').trim() || 'sin especificar';
    await confirmarPagarDeuda({ deuda, cuentaOrigen: cuenta, montoPagado: monto, fechaPago: fecha, acreedor });
  }
  closeSaldarModal();
}

async function confirmarPagarDeuda({ deuda, cuentaOrigen, montoPagado, fechaPago, acreedor }) {
  // dedup_key EXPLÍCITO con prefijo manual: + HHMMSS. Sin esto, add_movimiento
  // genera `internal:fecha:monto:cuentas-ordenadas` y dos abonos parciales del
  // mismo monto/día/banco colisionarían → el segundo se descartaría por dedup →
  // pago perdido. El HHMMSS los distingue. Simétrico a registrarDeudaSubmit.
  const _now = new Date();
  const _hhmmss = `${String(_now.getHours()).padStart(2,'0')}${String(_now.getMinutes()).padStart(2,'0')}${String(_now.getSeconds()).padStart(2,'0')}`;
  const _slug = String(acreedor || 'deuda').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'deuda';
  const _dedupKey = `manual:cuentas_por_pagar:${String(fechaPago).replace(/-/g, '')}:${_hhmmss}:${montoPagado}:pago-${_slug}`;
  // 1. Crear movimiento nuevo de transferencia: cuenta_origen → cuentas_por_pagar
  const mov = {
    tipo: 'transferencia',
    fecha: fechaPago,
    cuenta_origen: cuentaOrigen,
    cuenta_destino: 'cuentas_por_pagar',
    monto: montoPagado,
    moneda: 'COP',
    categoria: '',
    subcategoria: '',
    merchant: 'Pago de deuda',
    descripcion: `Pago a ${acreedor}`,
    fuente: 'saldo_dashboard',
    notas: `link_deuda:${deuda.id}`,
    dedup_key: _dedupKey,
  };

  const r1 = await postConfig('add_movimiento', { movimiento: mov });
  if (!r1.ok) {
    toast('No se pudo registrar el pago: ' + (r1.error || 'error desconocido'), 'error');
    return;
  }

  // 2. Marcar la deuda original con pagada:fecha:monto.
  // Bug #6: incluir abonos parciales previos en el cómputo.
  const parcialesPrevios = sumarParcialesPrevios(deuda.notas, 'pagada_parcial');
  const totalPagado = parcialesPrevios + Number(montoPagado);
  const tipoPago = totalPagado >= Number(deuda.monto) ? 'pagada' : 'pagada_parcial';
  const notasNuevas = (deuda.notas || '') + `,${tipoPago}:${fechaPago}:${montoPagado}`;
  const r2 = await postConfig('update_movimiento', {
    id: deuda.id,
    fields: { notas: notasNuevas },
  });

  // OPTIMISTIC UPDATE del movimiento NUEVO (r1) — siempre, porque r1.ok=true.
  const movId = (r1.movimiento && r1.movimiento.id) || ('mov_local_' + Date.now());
  const nuevoMovLocal = {
    id: movId,
    fecha: ymdToDate(fechaPago),
    fechaStr: fechaPago,
    timestamp: ymdToDate(fechaPago).getTime(),
    hora: '',
    tipo: 'transferencia',
    cuenta_origen: cuentaOrigen,
    cuenta_destino: 'cuentas_por_pagar',
    monto: montoPagado,
    moneda: 'COP',
    categoria: '',
    subcategoria: '',
    merchant: 'Pago de deuda',
    descripcion: `Pago a ${acreedor}`,
    fuente: 'saldo_dashboard',
    dedup_key: (r1.movimiento && r1.movimiento.dedup_key) || _dedupKey,
    notas: `link_deuda:${deuda.id}`,
    revisado: false,  // Bug #35: consistencia con parseRow (default no revisado).
  };
  STATE.movimientos.unshift(nuevoMovLocal);

  // NH2: igual que en confirmarSaldarPrestamo — si r2 falla NO marcamos
  // `deudaLocal.notas` ni mostramos toast de éxito. La transferencia es
  // real (r1.ok), pero la deuda sigue pendiente y el usuario tiene que
  // saberlo o re-aparece en la lista sin explicación.
  if (r2.ok) {
    const deudaLocal = STATE.movimientos.find(m => m.id === deuda.id);
    if (deudaLocal) deudaLocal.notas = notasNuevas;
    toast(`✓ Pago a ${acreedor} registrado: ${fmtCOP(montoPagado)}`);
  } else {
    console.warn('[pagar] r1.ok pero r2 falló', { deudaId: deuda.id, r2 });
    toast(
      `Pago de ${fmtCOP(montoPagado)} registrado, pero la deuda con ${acreedor} sigue marcada como pendiente. ` +
      `Edita el movimiento original a mano (ID ${deuda.id}) o reintenta desde la lista. ` +
      `Detalle: ${r2.error || 'sin detalle'}`,
      'error'
    );
  }

  applyFilters();
  setTimeout(() => openCuentaModal('cuentas_por_pagar'), 100);

  setTimeout(async () => {
    try {
      await loadMovimientos();
      applyFilters();
    } catch (_) { /* silent */ }
  }, 5000);
}

// =============================================================================
// REGISTRAR ABONO DIRECTO a una deuda "Yo debo" (parcial o total).
// Decidido con David: cada deuda pendiente del modal cuentas_por_pagar tiene un
// botón "💵 Registrar abono" que abre un mini-form (monto + cuenta de origen +
// fecha). El backend YA soporta parciales: hacemos DOS llamadas a endpoints
// existentes (NO se toca Apps Script):
//   1. add_movimiento → crea el GASTO del abono (tipo=gasto, cuenta_origen=elegida,
//      monto=abono). Se le da un dedup_key 'manual:' propio para que dos abonos
//      idénticos el mismo día no colisionen por upsert.
//   2. asociar_pago_deuda → asocia ESE gasto (su id) a la deuda con monto_pagado=abono.
//      El backend transforma el gasto en transferencia in-place, acumula
//      'pagada_parcial:fecha:monto' (o 'pagada:' si salda) en las notas de la deuda
//      y devuelve monto_restante_post / cerro_deuda.
//
// Diferencia con "✓ Pagar" (confirmarPagarDeuda): ese flujo crea directamente una
// transferencia con link_deuda y marca la deuda él mismo (sin el endpoint). Este
// flujo pasa por asociar_pago_deuda — misma fuente de verdad que el bot Telegram.
//
// Riesgo documentado en la UI: el abono crea un gasto; si ese pago luego entra por
// OCR/bot habría doble conteo. Por eso el hint "úsalo solo si el pago no lo captura
// el bot automáticamente".
// =============================================================================
function openAbonoDeudaModal(deudaId) {
  const deuda = STATE.movimientos.find(m => m.id === deudaId);
  if (!deuda) { toast('Deuda no encontrada', 'error'); return; }
  const backdrop = document.getElementById('abono-modal-backdrop');
  const form = document.getElementById('abono-modal-form');
  if (!backdrop || !form) return;

  STATE.abonoDeudaId = deudaId;
  const acreedor = (deuda.descripcion || '').replace(/^Préstamo de /i, '').trim() || 'sin especificar';
  const info = deudaMontoRestante(deuda);
  const restante = info.restante;

  document.getElementById('abono-modal-title').textContent = `💵 Registrar abono · ${acreedor}`;
  document.getElementById('abono-modal-meta').innerHTML = `
    <span class="meta-pill">Acreedor: ${escHtml(acreedor)}</span>
    <span class="meta-pill">Saldo restante: ${fmtCOP(restante)}</span>
    ${info.parciales.length > 0 ? `<span class="meta-pill">${info.parciales.length} abono${info.parciales.length > 1 ? 's' : ''} previo${info.parciales.length > 1 ? 's' : ''}</span>` : ''}
  `;

  // Poblar select de cuenta de origen (de dónde sale el dinero). Solo cuentas
  // activas tipo activo, excluyendo las virtuales y TC (el backend rechaza TC).
  const cuentasOpts = CUENTAS.filter(c =>
    c.activo !== false &&
    c.naturaleza === 'activo' &&
    c.tipo !== 'tarjeta_credito' &&
    c.id !== 'cuentas_por_cobrar' &&
    c.id !== 'cuentas_por_pagar' &&
    c.id !== 'compras_proyectadas'
  );
  form.cuenta_origen.innerHTML = cuentasOpts.map(c =>
    `<option value="${c.id}" ${c.id === 'banco_a_ahorros' ? 'selected' : ''}>${escHtml(c.short)}</option>`
  ).join('');

  // Reset campos.
  form.monto.value = '';
  form.fecha.value = dateToYMD(new Date());

  // Guardar el restante en el dataset para validación + hint en vivo.
  backdrop.dataset.restante = String(restante);

  const hintEl = document.getElementById('abono-modal-hint');
  hintEl.textContent = '';
  hintEl.style.color = 'var(--text-tertiary)';
  const updateHint = () => {
    const est = calcAbonoEstado(restante, Number(form.monto.value));
    if (!est.valido) {
      if (est.error === 'excede_restante') {
        hintEl.textContent = `⚠ El abono no puede superar el saldo restante (${fmtCOP(restante)}).`;
        hintEl.style.color = '#b45309';
      } else {
        hintEl.textContent = '';
      }
      return;
    }
    if (est.cierra) {
      hintEl.textContent = `Este abono salda la deuda por completo. ✓`;
      hintEl.style.color = '#10b981';
    } else {
      hintEl.textContent = `Abono parcial. Quedará un restante de ${fmtCOP(est.restantePost)}.`;
      hintEl.style.color = 'var(--text-tertiary)';
    }
  };
  form.monto.oninput = updateHint;

  const status = document.getElementById('abono-modal-status');
  status.textContent = '';
  status.className = 'modal-status';

  backdrop.hidden = false;
  setTimeout(() => form.monto.focus(), 50);
}

function closeAbonoDeudaModal() {
  const backdrop = document.getElementById('abono-modal-backdrop');
  if (backdrop) backdrop.hidden = true;
  STATE.abonoDeudaId = null;
}

async function abonoDeudaSubmit(e) {
  e.preventDefault();
  const form = e.target;
  const status = document.getElementById('abono-modal-status');
  const deuda = STATE.movimientos.find(m => m.id === STATE.abonoDeudaId);
  if (!deuda) { status.textContent = '⚠ Deuda no encontrada'; status.className = 'modal-status error'; return; }

  const acreedor = (deuda.descripcion || '').replace(/^Préstamo de /i, '').trim() || 'sin especificar';
  const cuentaOrigen = form.cuenta_origen.value;
  const abono = Number(form.monto.value);
  const fecha = form.fecha.value;
  const restante = deudaMontoRestante(deuda).restante;

  // Validaciones cliente (espejo del backend) — calcAbonoEstado decide validez.
  if (!cuentaOrigen) {
    status.textContent = '⚠ Elige la cuenta de donde salió el dinero';
    status.className = 'modal-status error';
    return;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
    status.textContent = '⚠ Fecha inválida';
    status.className = 'modal-status error';
    return;
  }
  const est = calcAbonoEstado(restante, abono);
  if (!est.valido) {
    status.textContent = est.error === 'excede_restante'
      ? `⚠ El abono (${fmtCOP(abono)}) supera el saldo restante (${fmtCOP(restante)}).`
      : '⚠ Escribe un monto mayor a 0';
    status.className = 'modal-status error';
    return;
  }

  status.textContent = 'Registrando abono…';
  status.className = 'modal-status';

  // dedup_key 'manual:' explícito: dos abonos del mismo monto/día/cuenta no deben
  // colisionar por upsert. HHMMSS los distingue. (El backend regenera a 'paydebt:'
  // al asociar, pero el gasto necesita un key único al crearse.)
  const _now = new Date();
  const _hhmmss = `${String(_now.getHours()).padStart(2,'0')}${String(_now.getMinutes()).padStart(2,'0')}${String(_now.getSeconds()).padStart(2,'0')}`;
  const _slug = String(acreedor || 'deuda').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'deuda';
  const _dedupKey = `manual:${cuentaOrigen}:${String(fecha).replace(/-/g, '')}:${_hhmmss}:${abono}:abono-${_slug}`;

  // 1. Crear el GASTO del abono.
  const mov = {
    tipo: 'gasto',
    fecha: fecha,
    cuenta_origen: cuentaOrigen,
    cuenta_destino: '',
    monto: abono,
    moneda: 'COP',
    categoria: '',
    subcategoria: '',
    merchant: `Abono deuda ${acreedor}`,
    descripcion: `Abono deuda ${acreedor}`,
    fuente: 'saldo_dashboard',
    notas: '',
    dedup_key: _dedupKey,
  };
  let r1;
  try {
    r1 = await postConfig('add_movimiento', { movimiento: mov });
  } catch (err) {
    status.textContent = `❌ Error de red al crear el gasto: ${err}`;
    status.className = 'modal-status error';
    return;
  }
  if (!r1.ok || !r1.movimiento || !r1.movimiento.id) {
    status.textContent = `❌ No se pudo registrar el gasto: ${r1.error || 'sin detalle'}`;
    status.className = 'modal-status error';
    return;
  }
  const movId = r1.movimiento.id;

  // 2. Asociar ese gasto a la deuda vía asociar_pago_deuda (acepta parciales).
  let r2;
  try {
    const res = await apiPost('asociar_pago_deuda', {
      movimiento_id: movId,
      deuda_id: deuda.id,
      monto_pagado: abono,
      fecha: fecha,
    });
    r2 = await res.json();
  } catch (err) {
    // El gasto ya se creó pero NO se asoció → avisar para que no quede inconsistente.
    status.textContent = `⚠ El gasto se creó (ID ${movId}) pero NO se asoció a la deuda (error de red: ${err}). Asócialo a mano desde "Pagos sin asociar".`;
    status.className = 'modal-status error';
    return;
  }
  if (!r2.ok) {
    status.textContent = `⚠ El gasto se creó (ID ${movId}) pero NO se asoció: ${r2.error || 'sin detalle'}. Asócialo a mano desde "Pagos sin asociar".`;
    status.className = 'modal-status error';
    return;
  }

  if (r2.cerro_deuda) {
    toast(`✓ Abono de ${fmtCOP(abono)} registrado · deuda con ${acreedor} saldada`);
  } else {
    toast(`✓ Abono de ${fmtCOP(abono)} registrado · quedan ${fmtCOP(r2.monto_restante_post != null ? r2.monto_restante_post : est.restantePost)}`);
  }

  closeAbonoDeudaModal();

  // Recargar datos reales y reabrir el modal con el nuevo saldo restante.
  try {
    await loadMovimientos();
    applyFilters();
  } catch (_) { /* el toast ya confirmó; el refresh diferido lo alcanzará */ }
  setTimeout(() => openCuentaModal('cuentas_por_pagar'), 100);
}

// =============================================================================
// REGISTRAR DEUDA NUEVA — "Yo debo".
// Contraer una deuda nueva se modela como un movimiento transferencia con
// cuenta_origen=cuentas_por_pagar (salida desde el pasivo = sube la deuda).
//  - Si la plata entró a una cuenta real del usuario: cuenta_destino = ese banco.
//  - Si nadie le pasó plata (un amigo pagó algo por él): cuenta_destino = ''.
// El render de "Yo debo" detecta estas transferencias automáticamente, así que
// la deuda creada aparece de inmediato en la lista "Deudas pendientes".
// =============================================================================
function openRegistrarDeudaModal() {
  const backdrop = document.getElementById('deuda-modal-backdrop');
  const form = document.getElementById('deuda-modal-form');
  if (!backdrop || !form) return;

  const cuentasOpts = CUENTAS.filter(c =>
    c.activo !== false &&
    c.naturaleza === 'activo' &&
    c.id !== 'cuentas_por_cobrar' &&
    c.id !== 'cuentas_por_pagar' &&
    c.id !== 'compras_proyectadas'
  );

  // Poblar select de cuenta destino (banco al que entró la plata).
  form.cuenta_destino.innerHTML = cuentasOpts.map(c =>
    `<option value="${c.id}">${escHtml(c.short)}</option>`
  ).join('');

  // Reset de campos.
  form.monto.value = '';
  form.acreedor.value = '';
  form.fecha.value = dateToYMD(new Date());
  form.entro_cuenta.value = 'no';
  // El radio "no" viene checked por HTML; lo forzamos por si reabren el modal.
  Array.from(form.entro_cuenta).forEach(r => { r.checked = (r.value === 'no'); });

  const cuentaLabel = document.getElementById('deuda-modal-cuenta-label');
  const syncCuentaVisible = () => {
    const entro = form.entro_cuenta.value === 'si';
    cuentaLabel.hidden = !entro;
    form.cuenta_destino.disabled = !entro;
  };
  syncCuentaVisible();
  Array.from(form.entro_cuenta).forEach(r => { r.onchange = syncCuentaVisible; });

  const status = document.getElementById('deuda-modal-status');
  status.textContent = '';
  status.className = 'modal-status';

  backdrop.hidden = false;
  setTimeout(() => form.monto.focus(), 50);
}

function closeRegistrarDeudaModal() {
  document.getElementById('deuda-modal-backdrop').hidden = true;
}

async function registrarDeudaSubmit(e) {
  e.preventDefault();
  const form = e.target;
  const status = document.getElementById('deuda-modal-status');

  const monto = Number(form.monto.value) || 0;
  const acreedor = (form.acreedor.value || '').trim() || 'sin especificar';
  const entroCuenta = form.entro_cuenta.value === 'si';
  const fecha = form.fecha.value;

  if (!monto || monto <= 0) {
    status.textContent = '⚠ Escribe cuánto te prestaron (mayor a 0)';
    status.className = 'modal-status error';
    return;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
    status.textContent = '⚠ Fecha inválida';
    status.className = 'modal-status error';
    return;
  }
  // Bug #40 del audit qa-tester 2026-05-23: validar que la fecha NO sea futura
  // (no se "te prestó" algo que aún no recibiste). Pasado lejano se permite
  // (puede ser una deuda histórica que recién registrás).
  const hoyYMD = dateToYMD(new Date());
  if (fecha > hoyYMD) {
    status.textContent = '⚠ La fecha no puede ser futura.';
    status.className = 'modal-status error';
    return;
  }
  const cuentaDestino = entroCuenta ? form.cuenta_destino.value : '';
  if (entroCuenta && !cuentaDestino) {
    status.textContent = '⚠ Elige a qué cuenta entró la plata';
    status.className = 'modal-status error';
    return;
  }

  status.textContent = 'Guardando…';
  status.className = 'modal-status';

  // dedup_key EXPLÍCITO con prefijo manual: para evitar la colisión con el
  // dedup_key internal: que add_movimiento genera por defecto para
  // transferencias. Una deuda contraída (cuentas_por_pagar→banco $X) y un abono
  // (banco→cuentas_por_pagar $X) el mismo día generarían el MISMO key
  // internal:fecha:monto:cuentas-ordenadas porque las cuentas ordenadas son
  // idénticas → una se descartaría por dedup. add_movimiento (addMovimientoManual
  // en config_dashboard.gs:1547) respeta `mov.dedup_key` si viene provisto.
  const now = new Date();
  const hhmmss = `${String(now.getHours()).padStart(2,'0')}${String(now.getMinutes()).padStart(2,'0')}${String(now.getSeconds()).padStart(2,'0')}`;
  const slug = acreedor.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'deuda';
  const dedupKey = `manual:cuentas_por_pagar:${fecha.replace(/-/g, '')}:${hhmmss}:${monto}:${slug}`;

  const movimiento = {
    tipo: 'transferencia',
    fecha,
    cuenta_origen: 'cuentas_por_pagar',
    cuenta_destino: cuentaDestino,
    monto,
    moneda: 'COP',
    categoria: '',
    subcategoria: '',
    merchant: 'Deuda contraída',
    descripcion: `Préstamo de ${acreedor}`,
    fuente: 'manual_dashboard',
    notas: '',
    dedup_key: dedupKey,
  };

  const r = await postConfig('add_movimiento', { movimiento });
  // Backend retorna { ok: true, movimiento: { id, dedup_key } }.
  if (!(r.ok && r.movimiento && r.movimiento.id)) {
    status.textContent = `Error: ${r.error || 'no se pudo registrar la deuda'}`;
    status.className = 'modal-status error';
    return;
  }

  // Optimistic update: insertamos el mov local para que la lista "Deudas
  // pendientes" lo muestre de inmediato sin esperar el CSV publicado.
  const movLocal = {
    id: r.movimiento.id,
    fecha: ymdToDate(fecha),
    fechaStr: fecha,
    timestamp: ymdToDate(fecha).getTime(),
    hora: '',
    tipo: 'transferencia',
    cuenta_origen: 'cuentas_por_pagar',
    cuenta_destino: cuentaDestino,
    monto,
    moneda: 'COP',
    categoria: '',
    subcategoria: '',
    merchant: 'Deuda contraída',
    descripcion: `Préstamo de ${acreedor}`,
    fuente: 'manual_dashboard',
    dedup_key: r.movimiento.dedup_key || dedupKey,
    notas: '',
    revisado: false,  // Bug #35: consistencia con parseRow.
  };
  STATE.movimientos.unshift(movLocal);

  toast(`✓ Deuda con ${acreedor} registrada: ${fmtCOP(monto)}`);
  closeRegistrarDeudaModal();
  applyFilters();
  setTimeout(() => openCuentaModal('cuentas_por_pagar'), 100);

  // Refresco diferido contra el Sheet real (igual que confirmarPagarDeuda).
  setTimeout(async () => {
    try {
      await loadMovimientos();
      applyFilters();
    } catch (_) { /* silent */ }
  }, 5000);
}

// =============================================================================
// REGISTRAR PRÉSTAMO NUEVO — "Me deben". Espejo exacto de registrarDeudaSubmit.
// Prestar plata se modela como un movimiento transferencia con
// cuenta_destino=cuentas_por_cobrar (entrada al activo = sube lo que me deben) y
// cuenta_origen = la cuenta real de donde salió la plata.
// A diferencia de "deuda", NO hay toggle "¿entró/salió plata?": cuando prestás
// plata SIEMPRE sale de una cuenta real tuya. El render de "Me deben" detecta
// estas transferencias automáticamente (m.cuenta_destino === 'cuentas_por_cobrar').
// =============================================================================
function openRegistrarPrestamoModal() {
  const backdrop = document.getElementById('prestamo-modal-backdrop');
  const form = document.getElementById('prestamo-modal-form');
  if (!backdrop || !form) return;

  // Select de cuenta de origen: solo cuentas reales (naturaleza=activo), igual
  // criterio que el modal de deuda. cuentas_por_cobrar / cuentas_por_pagar /
  // compras_proyectadas son virtuales y no pueden ser origen real de un préstamo.
  const cuentasOpts = CUENTAS.filter(c =>
    c.activo !== false &&
    c.naturaleza === 'activo' &&
    c.id !== 'cuentas_por_cobrar' &&
    c.id !== 'cuentas_por_pagar' &&
    c.id !== 'compras_proyectadas'
  );

  // Las cuentas reales van primero (caso común → default seleccionado). Al final,
  // la opción "préstamo previo al punto cero": dinero prestado ANTES de que el
  // sistema existiera, que no salió de ninguna cuenta actual. Centinela
  // '__externo__' (truthy → pasa la validación de "elige cuenta"); en el submit
  // se mapea a cuenta_origen='' para que el motor de saldos omita el lado origen.
  form.cuenta_origen.innerHTML = cuentasOpts.map(c =>
    `<option value="${c.id}">${escHtml(c.short)}</option>`
  ).join('') +
    '<option value="__externo__">Ninguna — préstamo previo (no salió de una cuenta)</option>';

  // Reset de campos.
  form.monto.value = '';
  form.deudor.value = '';
  form.fecha.value = dateToYMD(new Date());

  const status = document.getElementById('prestamo-modal-status');
  status.textContent = '';
  status.className = 'modal-status';

  backdrop.hidden = false;
  setTimeout(() => form.monto.focus(), 50);
}

function closeRegistrarPrestamoModal() {
  document.getElementById('prestamo-modal-backdrop').hidden = true;
}

async function registrarPrestamoSubmit(e) {
  e.preventDefault();
  const form = e.target;
  const status = document.getElementById('prestamo-modal-status');

  const monto = Number(form.monto.value) || 0;
  const deudor = (form.deudor.value || '').trim() || 'sin especificar';
  const cuentaOrigen = form.cuenta_origen.value;
  const fecha = form.fecha.value;

  if (!monto || monto <= 0) {
    status.textContent = '⚠ Escribe cuánto prestaste (mayor a 0)';
    status.className = 'modal-status error';
    return;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
    status.textContent = '⚠ Fecha inválida';
    status.className = 'modal-status error';
    return;
  }
  // Bug #40: validar que la fecha del préstamo no sea futura.
  const hoyYMDp = dateToYMD(new Date());
  if (fecha > hoyYMDp) {
    status.textContent = '⚠ La fecha no puede ser futura.';
    status.className = 'modal-status error';
    return;
  }
  if (!cuentaOrigen) {
    status.textContent = '⚠ Elige de qué cuenta salió la plata';
    status.className = 'modal-status error';
    return;
  }

  // Préstamo previo al punto cero: la plata salió ANTES de que el sistema
  // existiera, así que NO debe descontarse de ninguna cuenta actual. El centinela
  // '__externo__' se mapea a cuenta_origen='' → en balanceByCuentaAt el lado
  // origen se omite (CUENTAS_BY_ID[''] === undefined → falla el guard
  // `origenC && passOrigen`) y solo cuentas_por_cobrar sube. Cuando te paguen, el
  // reembolso (reembolsos.gs) transforma el ingreso a cuentas_por_cobrar→tu cuenta
  // real e IGNORA este cuenta_origen, así que el ciclo cierra correcto: la plata
  // entra a tu cuenta real sin que nunca se haya descontado de nada.
  const cuentaOrigenFinal = cuentaOrigen === '__externo__' ? '' : cuentaOrigen;

  status.textContent = 'Guardando…';
  status.className = 'modal-status';

  // dedup_key EXPLÍCITO con prefijo manual: para evitar la colisión con el
  // dedup_key internal: que add_movimiento genera por defecto para
  // transferencias. Un préstamo dado (banco→cuentas_por_cobrar $X) y un reembolso
  // recibido (cuentas_por_cobrar→banco $X) el mismo día generarían el MISMO key
  // internal:fecha:monto:cuentas-ordenadas porque las cuentas ordenadas son
  // idénticas → una se descartaría por dedup. HHMMSS (6 dígitos) distingue dos
  // préstamos idénticos el mismo día. Espejo exacto de registrarDeudaSubmit.
  const now = new Date();
  const hhmmss = `${String(now.getHours()).padStart(2,'0')}${String(now.getMinutes()).padStart(2,'0')}${String(now.getSeconds()).padStart(2,'0')}`;
  const slug = deudor.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'prestamo';
  const dedupKey = `manual:cuentas_por_cobrar:${fecha.replace(/-/g, '')}:${hhmmss}:${monto}:${slug}`;

  const movimiento = {
    tipo: 'transferencia',
    fecha,
    cuenta_origen: cuentaOrigenFinal,
    cuenta_destino: 'cuentas_por_cobrar',
    monto,
    moneda: 'COP',
    categoria: '',
    subcategoria: '',
    merchant: 'Préstamo dado',
    descripcion: `Préstamo a ${deudor}`,
    fuente: 'manual_dashboard',
    notas: '',
    dedup_key: dedupKey,
  };

  const r = await postConfig('add_movimiento', { movimiento });
  // Backend retorna { ok: true, movimiento: { id, dedup_key } }.
  if (!(r.ok && r.movimiento && r.movimiento.id)) {
    status.textContent = `Error: ${r.error || 'no se pudo registrar el préstamo'}`;
    status.className = 'modal-status error';
    return;
  }

  // Optimistic update: insertamos el mov local para que la lista "Préstamos
  // pendientes" lo muestre de inmediato sin esperar el CSV publicado.
  const movLocal = {
    id: r.movimiento.id,
    fecha: ymdToDate(fecha),
    fechaStr: fecha,
    timestamp: ymdToDate(fecha).getTime(),
    hora: '',
    tipo: 'transferencia',
    cuenta_origen: cuentaOrigenFinal,
    cuenta_destino: 'cuentas_por_cobrar',
    monto,
    moneda: 'COP',
    categoria: '',
    subcategoria: '',
    merchant: 'Préstamo dado',
    descripcion: `Préstamo a ${deudor}`,
    fuente: 'manual_dashboard',
    dedup_key: r.movimiento.dedup_key || dedupKey,
    notas: '',
    revisado: false,  // Bug #35: consistencia con parseRow.
  };
  STATE.movimientos.unshift(movLocal);

  toast(`✓ Préstamo a ${deudor} registrado: ${fmtCOP(monto)}`);
  closeRegistrarPrestamoModal();
  applyFilters();
  setTimeout(() => openCuentaModal('cuentas_por_cobrar'), 100);

  // Refresco diferido contra el Sheet real (igual que registrarDeudaSubmit).
  setTimeout(async () => {
    try {
      await loadMovimientos();
      applyFilters();
    } catch (_) { /* silent */ }
  }, 5000);
}

// =============================================================================
// SECTION: CARDS (TC)
// =============================================================================
function renderCards() {
  const balances = balanceByCuenta();
  const tcs = CUENTAS.filter(c => c.naturaleza === 'pasivo' && c.activo !== false);
  const grid = document.getElementById('cards-grid');
  if (!grid) return;
  const hoy = new Date(); hoy.setHours(0,0,0,0);

  // Próximos pagos TC resueltos por el MISMO motor que el Plan
  // (buildEventCalendar + simulateBalance), para que la card NO contradiga al
  // Plan. Reemplaza el cálculo viejo desde dia_corte/dia_pago, que ocultaba el
  // pago inminente del ciclo anterior (asumía que ya estaba "automatizado") —
  // ese es exactamente el anti-patrón que prohibió el fix 2026-05-20 en
  // renderAccionables (recalcular fecha desde dia_corte/dia_pago + usar saldo
  // actual como monto). Mapa: cuenta_id -> { fecha, monto } del 1er pago futuro.
  const proxPagoTCPorCuenta = {};
  try {
    const horizonte = STATE.planHorizonteDias || 60;
    const evCal = buildEventCalendar(horizonte);
    simulateBalance(evCal, horizonte); // resuelve ev.monto de los pago_tc
    const hoyYMDCard = dateToYMD(hoy);
    evCal
      .filter(e => e.tipo === 'pago_tc' && e.fecha >= hoyYMDCard && (e.monto || 0) > 0)
      .sort((a, b) => (a.fecha < b.fecha ? -1 : a.fecha > b.fecha ? 1 : 0))
      .forEach(e => {
        if (!proxPagoTCPorCuenta[e.cuenta_destino]) {
          proxPagoTCPorCuenta[e.cuenta_destino] = { fecha: e.fecha, monto: e.monto };
        }
      });
  } catch (err) {
    // Si el motor falla (config incompleta), caemos al cálculo por dia_pago
    // (sin monto) en cada card — preferible a romper el render de Tarjetas.
    console.warn('renderCards: no se pudo resolver próximos pagos TC desde el motor:', err);
  }

  grid.innerHTML = tcs.map(c => {
    const deuda = balances[c.id] || 0;
    // "A pagar este corte" = lo facturado del próximo pago resuelto por el motor
    // (mismo origen que el Plan). null = ciclo al día (sin pago pendiente). Esto
    // distingue lo facturado de la deuda TOTAL viva (que incluye compras del
    // próximo periodo aún sin facturar). Ver bug prepago TC 2026-06-14.
    const facturadoCorte = proxPagoTCPorCuenta[c.id] ? proxPagoTCPorCuenta[c.id].monto : null;
    const disponible = (c.limite || 0) - deuda;
    const usoPct = c.limite > 0 ? Math.min((deuda / c.limite) * 100, 100) : 0;
    // Asignar la clase de color según el ID. cuentas_por_pagar ("Yo debo") es
    // una cuenta virtual de tipo TC pero NO es de banco_b — antes caía a tc-banco-b
    // por descarte y se veía morada igual que la TC del banco B. Ahora tiene su propia
    // variante tc-yodebo con color rojo distintivo.
    const cls = c.id === 'cuentas_por_pagar' ? 'tc-yodebo'
              : c.id.includes('banco_c')        ? 'tc-banco-c'
              :                                 'tc-banco-b';

    // Próximo corte y próximo pago según meta.dia_corte y meta.dia_pago
    const meta = STATE.cuentasMeta[c.id] || {};
    let corteHTML = '';
    let pagoHTML = '';
    let planHTML = '';
    let calBtnHTML = '';

    if (meta.dia_corte && meta.dia_pago) {
      const fechaCorte = proximaFechaConDia(meta.dia_corte, hoy);
      const diasCorte = Math.ceil((fechaCorte - hoy) / (1000 * 60 * 60 * 24));
      const corteTone = diasCorte <= 3 ? '#ef4444' : diasCorte <= 7 ? '#f59e0b' : '#3b82f6';
      corteHTML = `
        <div class="tc-card-next-item">
          <div class="tc-card-next-icon" style="background:${corteTone}22;color:${corteTone}">✂️</div>
          <div class="tc-card-next-body">
            <div class="tc-card-next-label">Próximo corte</div>
            <div class="tc-card-next-value">${fmtFechaCorta(dateToYMD(fechaCorte))}</div>
            <div class="tc-card-next-hint" style="color:${corteTone}">${diasCorte === 0 ? 'hoy' : `en ${diasCorte}d`}</div>
          </div>
        </div>`;

      // Próximo pago: el realmente PENDIENTE, resuelto por el motor (mismo que el
      // Plan). Incluye el pago del ciclo anterior aún sin pagar (ej. Nu corte
      // 29-may → pago 18-jun) con su monto facturado. Antes este bloque
      // recalculaba la fecha desde dia_corte/dia_pago y, cuando dia_pago < dia_corte,
      // SALTABA al ciclo siguiente (mostraba 18-jul en vez de 18-jun) asumiendo
      // que el pago inminente ya estaba automatizado → ocultaba el pago más
      // urgente y contradecía al Plan. Fallback al cálculo viejo solo si el motor
      // no resolvió un pago para este TC (config incompleta / ciclo ya saldado).
      const pagoMotor = proxPagoTCPorCuenta[c.id];
      let fechaPago, montoPago = null;
      if (pagoMotor) {
        fechaPago = ymdToDate(pagoMotor.fecha);
        montoPago = pagoMotor.monto;
      } else if (meta.dia_pago > meta.dia_corte) {
        fechaPago = proximaFechaConDia(meta.dia_pago, hoy);
      } else {
        const pagoM = fechaCorte.getMonth() === 11 ? 0 : fechaCorte.getMonth() + 1;
        const pagoY = fechaCorte.getMonth() === 11 ? fechaCorte.getFullYear() + 1 : fechaCorte.getFullYear();
        fechaPago = new Date(pagoY, pagoM, diaMesValido(pagoY, pagoM, meta.dia_pago));
      }
      const diasPago = Math.ceil((fechaPago - hoy) / (1000 * 60 * 60 * 24));
      const pagoTone = diasPago <= 3 ? '#ef4444' : diasPago <= 7 ? '#f59e0b' : '#10b981';
      const montoPagoHTML = montoPago != null
        ? `<div class="tc-card-next-amount">${fmtCOP(montoPago)}</div>`
        : '';
      pagoHTML = `
        <div class="tc-card-next-item">
          <div class="tc-card-next-icon" style="background:${pagoTone}22;color:${pagoTone}">💳</div>
          <div class="tc-card-next-body">
            <div class="tc-card-next-label">Próximo pago</div>
            <div class="tc-card-next-value">${fmtFechaCorta(dateToYMD(fechaPago))}</div>
            <div class="tc-card-next-hint" style="color:${pagoTone}">${diasPago === 0 ? 'hoy' : `en ${diasPago}d`}</div>
            ${montoPagoHTML}
          </div>
        </div>`;

      // Plan de pago: cuentas de preferencia + reparto si la primera no alcanza
      const preferencia = TC_PAGO_PREFERENCIA[c.id] || TC_PAGO_PREFERENCIA_DEFAULT;
      const reparto = [];
      let restante = deuda;
      for (const cid of preferencia) {
        if (restante <= 0) break;
        const saldoCuenta = balances[cid] || 0;
        if (saldoCuenta <= 0) continue;
        const usar = Math.min(saldoCuenta, restante);
        reparto.push({ cuenta: cid, monto: usar, queda: saldoCuenta - usar });
        restante -= usar;
      }
      const cubierto = deuda - restante;
      const cubrePct = deuda > 0 ? (cubierto / deuda) * 100 : 100;

      planHTML = `
        <div class="tc-card-plan">
          <div class="tc-card-plan-header">
            <span class="tc-card-plan-title">📋 Plan de pago sugerido</span>
            <span class="tc-card-plan-pct" style="color:${cubrePct >= 100 ? '#10b981' : cubrePct >= 70 ? '#f59e0b' : '#ef4444'}">
              ${cubrePct >= 100 ? '✓ Cubre 100%' : `${cubrePct.toFixed(0)}% cubierto`}
            </span>
          </div>
          ${reparto.length === 0
            ? `<div class="tc-card-plan-empty">Sin deuda al corte</div>`
            : reparto.map(r => {
                const short = (CUENTAS_BY_ID[r.cuenta] && CUENTAS_BY_ID[r.cuenta].short) || r.cuenta;
                return `<div class="tc-card-plan-row">
                  <span class="tc-card-plan-cuenta">${escHtml(short)}</span>
                  <span class="tc-card-plan-monto">${fmtCOP(r.monto)}</span>
                  <small class="tc-card-plan-queda">${r.queda <= 1 ? '(consume todo)' : `queda ${fmtCOPShort(r.queda)}`}</small>
                </div>`;
              }).join('')
          }
          ${restante > 0 ? `<div class="tc-card-plan-faltante">⚠ Faltan ${fmtCOP(restante)} — necesitas liberar liquidez</div>` : ''}
        </div>`;

      calBtnHTML = `<button type="button" class="tc-card-cal-btn" data-tc-cal-id="${c.id}" data-tc-cal-pago="${dateToYMD(fechaPago)}">📅 Ver en calendario</button>`;
    } else {
      corteHTML = `<div class="tc-card-next-empty">⚠ Configura día de corte y pago para ver próximas fechas y plan</div>`;
    }

    const hideTcId = `tc-card:${c.id}`;
    return `<div class="tc-card ${cls}" data-tc-id="${c.id}" data-hide-card-id="${hideTcId}" role="button" tabindex="0" aria-label="Detalle de ${escHtml(c.short)}">
      ${hideBtnHTML(hideTcId)}
      <div class="tc-card-header">
        <span class="tc-card-name">${escHtml(c.short)}</span>
        <span class="tc-card-mask">•••• ${escHtml(c.last_4 || '')}</span>
      </div>
      <div class="tc-card-debt-row">
        <div class="tc-card-debt-col">
          <span class="tc-card-debt-label">A pagar este corte</span>
          <div class="tc-card-debt tc-card-debt--corte">${facturadoCorte != null ? fmtCOP(facturadoCorte) : 'Al día'}</div>
        </div>
        <div class="tc-card-debt-col tc-card-debt-col--total">
          <span class="tc-card-debt-label">Deuda total</span>
          <div class="tc-card-debt tc-card-debt--total">${fmtCOP(deuda)}</div>
        </div>
      </div>
      <div class="tc-card-meta">
        <div><span class="label">Cupo total</span><span class="value">${fmtCOPShort(c.limite)}</span></div>
        <div><span class="label">Disponible</span><span class="value">${fmtCOPShort(disponible)}</span></div>
        <div><span class="label">% usado</span><span class="value">${fmtPct(usoPct)}</span></div>
      </div>
      <div class="tc-card-bar"><div class="tc-card-bar-fill" style="width:${usoPct}%"></div></div>
      <div class="tc-card-next">
        ${corteHTML}
        ${pagoHTML}
      </div>
      ${planHTML}
      ${calBtnHTML}
    </div>`;
  }).join('');

  // Wire botones "Ver en calendario": llevan a Plan posicionado en el mes del pago.
  grid.querySelectorAll('[data-tc-cal-id]').forEach(btn => {
    btn.addEventListener('click', e => {
      // Bug #19 (audit qa-tester 2026-05-23) + propagación: el sub-botón NO debe
      // disparar el handler de la card entera (que ahora abre el modal). Sin
      // stopPropagation, click en "Ver en calendario" abriría además el modal.
      e.stopPropagation();
      const ymd = btn.dataset.tcCalPago;
      if (ymd) {
        const d = ymdToDate(ymd);
        STATE.calMesActual = new Date(d.getFullYear(), d.getMonth(), 1);
      }
      switchSection('plan');
    });
  });

  // Bug #19 del audit qa-tester 2026-05-23: las cards de TC tenían cursor pointer
  // y hover-lift pero ningún handler de click. Falsa affordance. Fix: click en
  // la card abre el modal de detalle (mismo patrón que las account-cards).
  grid.querySelectorAll('[data-tc-id]').forEach(card => {
    card.addEventListener('click', () => {
      const tcId = card.dataset.tcId;
      if (tcId) openCuentaModal(tcId);
    });
    card.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const tcId = card.dataset.tcId;
        if (tcId) openCuentaModal(tcId);
      }
    });
  });

  // Utilización por TC con zona crítica (regla del 30% del score crediticio).
  // Reemplaza el chart de barras de 6m (compras vs pagos) que no daba decisión.
  renderTCUtilization(tcs, balances);
}

// Clasifica una utilización (% deuda/cupo) en zona y devuelve { zone, label, hint }.
//   <30%  → safe (zona verde, score sano)
//   30-70 → warn (alerta amarilla, baja score)
//   >70%  → risk (zona roja, señal financiera grave)
function utilizationZone(pct) {
  if (pct < 30) return { zone: 'safe', label: 'sano',    hint: 'Por debajo del 30% — score tranquilo.' };
  if (pct < 70) return { zone: 'warn', label: 'cuidado', hint: 'Arriba de 30% baja tu score crediticio.' };
  return                { zone: 'risk', label: 'riesgo',  hint: 'Arriba de 70% es señal de riesgo financiero.' };
}

function renderTCUtilization(tcs, balances) {
  const wrap = document.getElementById('tc-utilization');
  const sumEl = document.getElementById('tc-utilization-summary');
  if (!wrap) return;
  if (!tcs || !tcs.length) {
    wrap.innerHTML = '<div class="tc-util-empty">No tienes tarjetas de crédito activas.</div>';
    if (sumEl) sumEl.innerHTML = '';
    return;
  }
  // Marcar la TC más crítica con .has-alert para activar el "respira" (M6).
  let maxPct = -1, maxIdx = -1;
  const rows = tcs.map((c, idx) => {
    const deuda = Math.max(0, balances[c.id] || 0);
    const limite = c.limite || 0;
    const disponible = Math.max(0, limite - deuda);
    const pct = limite > 0 ? Math.min((deuda / limite) * 100, 100) : 0;
    if (pct > maxPct) { maxPct = pct; maxIdx = idx; }
    const z = utilizationZone(pct);
    const color = c.color || '#94a3b8';
    const mask = c.last_4 ? `•••• ${c.last_4}` : '';
    return `<div class="tc-util-row" style="--tc-color:${color}">
      <div class="tc-util-header">
        <span class="tc-util-name">${c.short || c.id}</span>
        <span class="tc-util-mask">${mask}</span>
        <span class="tc-util-pct tc-util-pct--${z.zone}">${pct.toFixed(0)}%</span>
      </div>
      <div class="tc-util-bar-wrap" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct.toFixed(0)}" aria-label="Utilización de ${c.short || c.id}: ${pct.toFixed(0)}%">
        <div class="tc-util-bar-fill tc-util-bar-fill--${z.zone}" style="width:${pct}%"></div>
      </div>
      <div class="tc-util-meta">
        <span><strong>${fmtCOP(deuda)}</strong> usados</span>
        <span>de <strong>${fmtCOP(limite)}</strong></span>
        <span>disponible <strong>${fmtCOP(disponible)}</strong></span>
      </div>
    </div>`;
  }).join('');
  wrap.innerHTML = rows;
  // Aplicar .has-alert SOLO a la card de la TC más crítica si está en warn/risk
  // (M6: solo una "respira" — sino el dashboard parece epileptic).
  document.querySelectorAll('.tc-card.has-alert').forEach(el => el.classList.remove('has-alert'));
  if (maxIdx >= 0 && maxPct >= 30) {
    const tcCards = document.querySelectorAll('#cards-grid .tc-card');
    if (tcCards[maxIdx]) tcCards[maxIdx].classList.add('has-alert');
  }
  // Summary global: utilización agregada
  if (sumEl) {
    const totalDeuda = tcs.reduce((s, c) => s + Math.max(0, balances[c.id] || 0), 0);
    const totalCupo  = tcs.reduce((s, c) => s + (c.limite || 0), 0);
    const totalPct = totalCupo > 0 ? (totalDeuda / totalCupo) * 100 : 0;
    const z = utilizationZone(totalPct);
    sumEl.innerHTML = `<span>Total: ${fmtCOP(totalDeuda)} de ${fmtCOP(totalCupo)} · <strong class="tc-util-pct--${z.zone}">${totalPct.toFixed(0)}%</strong></span><span>${z.hint}</span>`;
  }
}

// =============================================================================
// SECTION: BUDGET
// =============================================================================
function renderBudget() {
  const grid = document.getElementById('budget-grid');
  if (!grid) return;
  const gastosCat = Object.fromEntries(gastosByCategoria(STATE.filtered));
  const cats = Object.keys(CATEGORIAS).filter(c => CATEGORIAS[c].tipo === 'gasto');

  grid.innerHTML = cats.map(cat => {
    const limit = STATE.config.presupuestos[cat] || 0;
    const used = gastosCat[cat] || 0;
    const pct = limit > 0 ? (used / limit) * 100 : 0;
    const fill = pct > 100 ? '#ef4444' : pct > 80 ? '#f59e0b' : '#10b981';
    // La card entera es clickeable y abre el modal de detalle con buscador
    // multi-mes. El input de presupuesto NO debe disparar el click — eso lo
    // resuelve el handler con e.target.matches('input') al delegar.
    return `<div class="budget-card budget-card--interactive" data-budget-cat-card="${cat}" role="button" tabindex="0" aria-label="Ver movimientos de ${cat}">
      <div class="budget-card-header">
        <span class="budget-card-name">${CATEGORIAS[cat].icon} ${capitalize(cat)}</span>
        <div class="budget-card-input">
          <span>$</span>
          <input type="number" min="0" step="50000" value="${limit}" data-budget-cat="${cat}">
        </div>
      </div>
      <div class="budget-card-progress"><div class="budget-card-progress-fill" style="width:${Math.min(pct, 100)}%;background:${fill}"></div></div>
      <div class="budget-card-meta">
        <span>${fmtCOP(used)} usado</span>
        <span>${fmtPct(pct, 0)}</span>
      </div>
      <div class="budget-card-cta">Ver movimientos →</div>
    </div>`;
  }).join('');
}

// =============================================================================
// SECTION: BUDGET — Modal de detalle por categoría
// =============================================================================
// Permite ver TODOS los movimientos de una categoría con buscador multi-mes
// y filtros por subcategoría/cuenta/texto. Sin red — todo se calcula sobre
// STATE.movimientos (ya cargado por loadMovimientos).
// =============================================================================

function resetBudgetCategoryModalFilters() {
  const m = STATE.budgetCatModal;
  m.range = 'month';
  m.from = '';
  m.to = '';
  m.subcat = '';
  m.cuenta = '';
  m.search = '';
  m.page = 1;
  // Reflejar en el DOM
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  setVal('budget-cat-filter-range', 'month');
  setVal('budget-cat-filter-from', '');
  setVal('budget-cat-filter-to', '');
  setVal('budget-cat-filter-subcat', '');
  setVal('budget-cat-filter-cuenta', '');
  setVal('budget-cat-filter-search', '');
  const custom = document.getElementById('budget-cat-custom-range');
  if (custom) custom.hidden = true;
}

function openBudgetCategoryModal(cat) {
  if (!cat || !CATEGORIAS[cat]) return;
  STATE.budgetCatModal.cat = cat;
  resetBudgetCategoryModalFilters();

  // Título con icono
  const meta = CATEGORIAS[cat];
  const titleEl = document.getElementById('budget-cat-modal-title');
  if (titleEl) titleEl.innerHTML = `${meta.icon || '📂'} ${capitalize(cat)}`;

  // Poblar selector de subcategorías
  const subSel = document.getElementById('budget-cat-filter-subcat');
  if (subSel) {
    const subs = meta.subs || [];
    subSel.innerHTML = `<option value="">Todas</option>` +
      subs.map(s => `<option value="${escHtml(s)}">${escHtml(s)}</option>`).join('');
  }

  // Poblar selector de cuentas (todas las activas no asociadas).
  // Para ingresos las cuentas relevantes son destino; para gastos, origen.
  // El renderizador escoge el lado correcto al filtrar.
  const cuentaSel = document.getElementById('budget-cat-filter-cuenta');
  if (cuentaSel) {
    const cuentas = CUENTAS.filter(c => !c.asociada_a && c.activo !== false);
    cuentaSel.innerHTML = `<option value="">Todas</option>` +
      cuentas.map(c => `<option value="${c.id}">${escHtml(c.short)}</option>`).join('');
  }

  document.getElementById('budget-cat-modal-backdrop').hidden = false;
  renderBudgetCategoryModalContent();
}

function closeBudgetCategoryModal() {
  document.getElementById('budget-cat-modal-backdrop').hidden = true;
  STATE.budgetCatModal.cat = null;
}

// Devuelve [fechaInicioYMD, fechaFinYMD] según el range del modal.
// '' significa "sin límite por ese lado" — el filtro lo trata como pasar todo.
function getBudgetCategoryDateRange() {
  const m = STATE.budgetCatModal;
  const hoy = new Date();
  const yyyy = hoy.getFullYear();
  const mm = String(hoy.getMonth() + 1).padStart(2, '0');
  const dd = String(hoy.getDate()).padStart(2, '0');
  const hoyYMD = `${yyyy}-${mm}-${dd}`;

  if (m.range === 'month') {
    return [`${yyyy}-${mm}-01`, hoyYMD];
  }
  if (m.range === 'last3' || m.range === 'last6') {
    const n = m.range === 'last3' ? 3 : 6;
    const d = new Date(yyyy, hoy.getMonth() - n + 1, 1);
    const y = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    return [`${y}-${mo}-01`, hoyYMD];
  }
  if (m.range === 'year') {
    return [`${yyyy}-01-01`, hoyYMD];
  }
  if (m.range === 'all') {
    return ['', ''];
  }
  if (m.range === 'custom') {
    return [m.from || '', m.to || ''];
  }
  return ['', ''];
}

// Aplica todos los filtros del modal sobre STATE.movimientos y devuelve la
// lista resultante. Solo movs de la categoría activa. Para tipos ingreso, el
// lado "cuenta" se evalúa contra cuenta_destino; para gastos, cuenta_origen.
function getBudgetCategoryFilteredMovs() {
  const m = STATE.budgetCatModal;
  if (!m.cat) return [];
  const [fromYMD, toYMD] = getBudgetCategoryDateRange();
  const meta = CATEGORIAS[m.cat] || { tipo: 'gasto' };
  const tipoCat = meta.tipo;
  const search = (m.search || '').trim().toLowerCase();

  return STATE.movimientos.filter(t => {
    if ((t.categoria || '') !== m.cat) return false;
    // Solo filas cuyo TIPO concuerda con la categoría (gasto/ingreso).
    if (t.tipo !== tipoCat) return false;
    if (fromYMD && t.fechaStr < fromYMD) return false;
    if (toYMD && t.fechaStr > toYMD) return false;
    if (m.subcat && (t.subcategoria || '') !== m.subcat) return false;
    if (m.cuenta) {
      const lado = tipoCat === 'ingreso' ? t.cuenta_destino : t.cuenta_origen;
      if (lado !== m.cuenta) return false;
    }
    if (search) {
      const blob = [t.descripcion, t.merchant, t.subcategoria, t.notas]
        .map(x => (x || '').toString().toLowerCase())
        .join(' ');
      if (!blob.includes(search)) return false;
    }
    return true;
  });
}

function renderBudgetCategoryModalContent() {
  const m = STATE.budgetCatModal;
  if (!m.cat) return;
  const meta = CATEGORIAS[m.cat] || { tipo: 'gasto' };
  const tipoCat = meta.tipo;
  const movs = getBudgetCategoryFilteredMovs();

  // KPIs: total, # transacciones, promedio, top subcategoría
  const total = movs.reduce((s, t) => s + (t.monto || 0), 0);
  const promedio = movs.length ? total / movs.length : 0;
  const topSubMap = new Map();
  movs.forEach(t => {
    const k = t.subcategoria || '(sin subcat)';
    topSubMap.set(k, (topSubMap.get(k) || 0) + (t.monto || 0));
  });
  let topSub = '—';
  let topSubMonto = 0;
  for (const [k, v] of topSubMap.entries()) {
    if (v > topSubMonto) { topSub = k; topSubMonto = v; }
  }

  // Label dinámico del KPI principal según tipo (gasto vs ingreso)
  const labelTotal = tipoCat === 'ingreso' ? 'Total ingresado' : 'Total gastado';

  const kpisEl = document.getElementById('budget-cat-kpis');
  if (kpisEl) {
    kpisEl.innerHTML = `
      <div class="bcm-kpi">
        <span class="bcm-kpi-label">${labelTotal}</span>
        <strong class="bcm-kpi-value">${fmtCOP(total)}</strong>
      </div>
      <div class="bcm-kpi">
        <span class="bcm-kpi-label">Transacciones</span>
        <strong class="bcm-kpi-value">${movs.length}</strong>
      </div>
      <div class="bcm-kpi">
        <span class="bcm-kpi-label">Promedio</span>
        <strong class="bcm-kpi-value">${fmtCOP(promedio)}</strong>
      </div>
      <div class="bcm-kpi">
        <span class="bcm-kpi-label">Top subcategoría</span>
        <strong class="bcm-kpi-value bcm-kpi-value--sm">${escHtml(topSub)}</strong>
        <small class="bcm-kpi-sub">${fmtCOP(topSubMonto)}</small>
      </div>
    `;
  }

  // Lista paginada
  const listEl = document.getElementById('budget-cat-list');
  if (!listEl) return;
  if (!movs.length) {
    listEl.innerHTML = `<div class="bcm-empty">No hay movimientos para los filtros aplicados.</div>`;
    document.getElementById('budget-cat-pagination').innerHTML = '';
    return;
  }
  // Orden descendente por fecha (más recientes primero)
  const ordenados = movs.slice().sort((a, b) => (b.fechaStr || '').localeCompare(a.fechaStr || ''));
  const pageSize = m.pageSize;
  const totalPages = Math.max(1, Math.ceil(ordenados.length / pageSize));
  if (m.page > totalPages) m.page = totalPages;
  const start = (m.page - 1) * pageSize;
  const slice = ordenados.slice(start, start + pageSize);

  listEl.innerHTML = slice.map(t => {
    const cuentaId = tipoCat === 'ingreso' ? t.cuenta_destino : t.cuenta_origen;
    const cuenta = CUENTAS_BY_ID[cuentaId];
    const cuentaLbl = cuenta ? cuenta.short : (cuentaId || '—');
    const cuentaColor = cuenta?.color || '#94a3b8';
    const descrip = t.descripcion || t.merchant || '(sin descripción)';
    const fechaTxt = fmtFechaCorta(t.fechaStr);
    const signo = tipoCat === 'ingreso' ? '+' : '−';
    const colorMonto = tipoCat === 'ingreso' ? 'var(--kpi-green-fg, #10b981)' : 'var(--kpi-red-fg, #ef4444)';
    return `<div class="bcm-row">
      <div class="bcm-row-left">
        <div class="bcm-row-date">${escHtml(fechaTxt)}</div>
        <div class="bcm-row-desc">${escHtml(descrip)}</div>
        <div class="bcm-row-meta">
          ${t.subcategoria ? `<span class="bcm-tag">${escHtml(t.subcategoria)}</span>` : ''}
          <span class="bcm-tag" style="--tag-dot:${cuentaColor}">${escHtml(cuentaLbl)}</span>
          ${t.merchant && t.merchant !== descrip ? `<span class="bcm-tag bcm-tag--soft">${escHtml(t.merchant)}</span>` : ''}
        </div>
      </div>
      <div class="bcm-row-amount" style="color:${colorMonto}">${signo}${fmtCOP(t.monto)}</div>
    </div>`;
  }).join('');

  // Paginación: Anterior, números (con elipsis si hay muchas), Siguiente
  const pagEl = document.getElementById('budget-cat-pagination');
  if (pagEl) {
    if (totalPages <= 1) {
      pagEl.innerHTML = `<span class="bcm-pag-info">Mostrando ${ordenados.length} movimiento${ordenados.length === 1 ? '' : 's'}</span>`;
    } else {
      const btn = (p, label, disabled, active) =>
        `<button type="button" data-bcm-page="${p}"${disabled ? ' disabled' : ''} class="${active ? 'bcm-pag-btn bcm-pag-btn--active' : 'bcm-pag-btn'}">${label}</button>`;
      const nums = [];
      const max = Math.min(totalPages, 7);
      let startP = Math.max(1, m.page - 3);
      let endP = Math.min(totalPages, startP + max - 1);
      startP = Math.max(1, endP - max + 1);
      for (let p = startP; p <= endP; p++) nums.push(btn(p, String(p), false, p === m.page));
      pagEl.innerHTML = `
        <span class="bcm-pag-info">Página ${m.page} de ${totalPages} · ${ordenados.length} mov.</span>
        <div class="bcm-pag-buttons">
          ${btn(m.page - 1, '‹', m.page === 1, false)}
          ${nums.join('')}
          ${btn(m.page + 1, '›', m.page === totalPages, false)}
        </div>
      `;
    }
  }
}

// =============================================================================
// SECTION: METAS (multi-meta)
// Reemplaza el viejo renderSavings que solo manejaba una meta en config.
// Las metas viven en la pestaña `metas` del Sheet. Tipos:
//   - ahorro:     objetivo = saldo a alcanzar en una o más cuentas
//   - deuda:      objetivo = bajar saldo de una cuenta pasiva
//   - patrimonio: objetivo = neto total (activos − pasivos)
// =============================================================================

async function loadMetas() {
  try {
    const res = await apiGet('list_metas');
    const json = await res.json();
    STATE.metas = (json.data || []).map(m => ({
      ...m,
      monto_objetivo: Number(m.monto_objetivo) || 0,
      valor_inicial: Number(m.valor_inicial) || 0,
      aporte_mensual_sugerido: Number(m.aporte_mensual_sugerido) || 0,
      cuentas_tracked: String(m.cuentas_tracked || '').split(',').map(s => s.trim()).filter(Boolean),
    }));
    dlog(`✅ ${STATE.metas.length} metas cargadas`);
  } catch (err) {
    console.warn('No se pudieron cargar metas:', err);
    STATE.metas = [];
  }
}

// Calcula progreso de una meta según su tipo. Retorna {actual, objetivo, valor_inicial, pct, faltante}.
function calcProgresoMeta(meta) {
  const balances = balanceByCuenta();
  const objetivo = Number(meta.monto_objetivo) || 0;
  const valor_inicial = Number(meta.valor_inicial) || 0;
  let actual = 0;

  if (meta.tipo === 'patrimonio') {
    // Sumar saldos de activos, restar pasivos
    let activos = 0, pasivos = 0;
    Object.entries(balances).forEach(([cid, s]) => {
      const c = CUENTAS_BY_ID[cid];
      if (!c || c.activo === false) return;
      if (c.naturaleza === 'pasivo') pasivos += s || 0;
      else activos += s || 0;
    });
    actual = activos - pasivos;
  } else {
    // ahorro o deuda: sumar saldos de las cuentas tracked
    const cuentas = meta.cuentas_tracked || [];
    actual = cuentas.reduce((s, cid) => s + (balances[cid] || 0), 0);
  }

  // Cálculo de % según tipo:
  //   - ahorro/patrimonio: progreso = (actual − inicial) / (objetivo − inicial)
  //   - deuda: progreso = (inicial − actual) / (inicial − objetivo). Si objetivo=0 → (inicial-actual)/inicial
  let pct = 0;
  let faltante = 0;
  if (meta.tipo === 'deuda') {
    const denom = Math.max(1, valor_inicial - objetivo);
    pct = (valor_inicial - actual) / denom * 100;
    faltante = Math.max(0, actual - objetivo);
  } else {
    const denom = Math.max(1, objetivo - valor_inicial);
    pct = (actual - valor_inicial) / denom * 100;
    faltante = Math.max(0, objetivo - actual);
  }
  pct = Math.max(0, Math.min(100, pct));
  return { actual, objetivo, valor_inicial, pct, faltante };
}

// Capacidad mensual real = ingreso − presupuesto total
function getCapacidadMensual() {
  const ingreso = STATE.config.ingreso_fijo_mensual || 0;
  const presupuestos = STATE.config.presupuestos || {};
  const totalPres = Object.values(presupuestos).reduce((s, v) => s + (Number(v) || 0), 0);
  return Math.max(0, ingreso - totalPres);
}

// Calcula aporte mensual requerido para alcanzar la meta a tiempo
function calcAporteRequerido(meta) {
  if (!meta.fecha_limite) return 0;
  const { faltante } = calcProgresoMeta(meta);
  const target = ymdToDate(meta.fecha_limite);
  const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
  const dias = Math.max(1, Math.ceil((target - hoy) / (1000 * 60 * 60 * 24)));
  const meses = Math.max(1, dias / 30);
  return faltante / meses;
}

// Viabilidad: req vs capacidad mensual disponible (descontando aportes de otras metas)
function calcViabilidad(meta, aportesOtras) {
  const capacidad = getCapacidadMensual();
  const req = calcAporteRequerido(meta);
  const disp = Math.max(0, capacidad - aportesOtras);
  if (req === 0) return { req, capacidad, disp, nivel: 'ok' };
  if (req <= disp * 0.7) return { req, capacidad, disp, nivel: 'ok' };
  if (req <= disp) return { req, capacidad, disp, nivel: 'apretado' };
  return { req, capacidad, disp, nivel: 'inviable' };
}

function renderMetas() {
  const grid = document.getElementById('metas-grid');
  const resumenActivas = document.getElementById('metas-resumen-activas');
  const resumenAvance = document.getElementById('metas-resumen-avance');
  const resumenCapacidad = document.getElementById('metas-resumen-capacidad');
  const resumenCapacidadHint = document.getElementById('metas-resumen-capacidad-hint');
  const resumenAportes = document.getElementById('metas-resumen-aportes');
  const resumenAportesHint = document.getElementById('metas-resumen-aportes-hint');
  if (!grid) return;

  const filters = STATE.metasFilters;
  let lista = (STATE.metas || []).slice();

  // Filtrar por estado
  if (filters.estado === 'activas') lista = lista.filter(m => m.estado === 'activa');
  else if (filters.estado !== 'todas') lista = lista.filter(m => m.estado === filters.estado);
  // Filtrar por tipo
  if (filters.tipo !== 'todos') lista = lista.filter(m => m.tipo === filters.tipo);

  // Resumen
  const activas = (STATE.metas || []).filter(m => m.estado === 'activa');
  const totalObjetivo = activas.reduce((s, m) => s + (m.monto_objetivo - m.valor_inicial), 0);
  const totalAvance = activas.reduce((s, m) => {
    const p = calcProgresoMeta(m);
    return s + Math.max(0, p.actual - p.valor_inicial);
  }, 0);
  const pctTotal = totalObjetivo > 0 ? Math.min(100, totalAvance / totalObjetivo * 100) : 0;
  const capacidad = getCapacidadMensual();
  const ingreso = STATE.config.ingreso_fijo_mensual || 0;
  const presupuestoTotal = Object.values(STATE.config.presupuestos || {}).reduce((s, v) => s + (Number(v) || 0), 0);
  const totalAportes = activas.reduce((s, m) => s + calcAporteRequerido(m), 0);

  if (resumenActivas) resumenActivas.textContent = `${activas.length}`;
  if (resumenAvance) resumenAvance.textContent = `${pctTotal.toFixed(0)}%`;
  if (resumenCapacidad) resumenCapacidad.textContent = fmtCOP(capacidad);
  if (resumenCapacidadHint) resumenCapacidadHint.textContent = `${fmtCOPShort(ingreso)} − ${fmtCOPShort(presupuestoTotal)} (presup.)`;
  if (resumenAportes) {
    resumenAportes.textContent = fmtCOP(totalAportes);
    const color = totalAportes <= capacidad ? '#10b981' : totalAportes <= capacidad * 1.2 ? '#f59e0b' : '#ef4444';
    resumenAportes.style.color = color;
  }
  if (resumenAportesHint) {
    if (totalAportes === 0) resumenAportesHint.textContent = 'Sin metas con fecha límite';
    else if (totalAportes <= capacidad) resumenAportesHint.textContent = `✓ Cabe en tu capacidad`;
    else resumenAportesHint.textContent = `⚠ Excede capacidad por ${fmtCOPShort(totalAportes - capacidad)}`;
  }

  // Sort
  const sortFn = {
    prioridad:      (a, b) => { const o = {alta:0,media:1,baja:2}; return (o[a.prioridad]||1) - (o[b.prioridad]||1); },
    fecha_limite:   (a, b) => String(a.fecha_limite || '9999').localeCompare(String(b.fecha_limite || '9999')),
    progreso:       (a, b) => calcProgresoMeta(b).pct - calcProgresoMeta(a).pct,
    monto_objetivo: (a, b) => (b.monto_objetivo || 0) - (a.monto_objetivo || 0),
    creado_en:      (a, b) => String(b.creado_en || '').localeCompare(String(a.creado_en || '')),
  }[filters.sort] || ((a, b) => 0);
  lista.sort(sortFn);

  if (lista.length === 0) {
    grid.innerHTML = `<div class="metas-empty">
      <div class="metas-empty-ico">🎯</div>
      <h4>Sin metas configuradas</h4>
      <p>Crea tu primera meta para empezar a trackear objetivos de ahorro, deuda o patrimonio.</p>
    </div>`;
    return;
  }

  // Calcular aportes acumulados para viabilidad
  const aportesPrev = lista.map(() => 0);
  for (let i = 0; i < lista.length; i++) {
    if (lista[i].estado !== 'activa') continue;
    aportesPrev[i] = lista.slice(0, i).reduce((s, m) => s + (m.estado === 'activa' ? calcAporteRequerido(m) : 0), 0);
  }

  grid.innerHTML = lista.map((m, idx) => metaCardHTML(m, aportesPrev[idx])).join('');
  grid.querySelectorAll('[data-meta-id]').forEach(el => {
    el.addEventListener('click', () => openMetaModal(el.dataset.metaId));
  });
}

function metaCardHTML(m, aportesOtras) {
  const p = calcProgresoMeta(m);
  const cumplida = m.estado === 'cumplida' || p.pct >= 100;
  const viabilidad = calcViabilidad(m, aportesOtras || 0);
  const tipoLabel = {
    ahorro: { label: '💰 Ahorro', color: '#10b981', bg: 'rgba(16,185,129,.10)' },
    deuda:  { label: '💳 Deuda',  color: '#f59e0b', bg: 'rgba(245,158,11,.10)' },
    patrimonio: { label: '📈 Patrimonio', color: '#6366f1', bg: 'rgba(99,102,241,.10)' },
  }[m.tipo] || { label: m.tipo, color: '#94a3b8', bg: 'rgba(148,163,184,.10)' };

  const prioBadge = {
    alta:  { label: '🔴 Alta',  color: '#ef4444' },
    media: { label: '🟡 Media', color: '#f59e0b' },
    baja:  { label: '⚪ Baja',  color: '#94a3b8' },
  }[m.prioridad] || { label: 'Media', color: '#f59e0b' };

  const estadoBadge = {
    activa:    { label: 'Activa',    color: '#3b82f6' },
    cumplida:  { label: '✓ Cumplida', color: '#10b981' },
    pausada:   { label: '⏸ Pausada',  color: '#94a3b8' },
    cancelada: { label: '✖ Cancelada', color: '#ef4444' },
  }[m.estado] || { label: m.estado, color: '#94a3b8' };

  // Días restantes
  let fechaInfo = '';
  if (m.fecha_limite) {
    const target = ymdToDate(m.fecha_limite);
    const hoy = new Date(); hoy.setHours(0,0,0,0);
    const dias = Math.ceil((target - hoy) / (1000 * 60 * 60 * 24));
    const tone = dias < 0 ? '#ef4444' : dias <= 30 ? '#f59e0b' : 'var(--text-tertiary)';
    fechaInfo = `<span class="meta-card-fecha" style="color:${tone}">📅 ${fmtFechaCorta(m.fecha_limite)} · ${dias < 0 ? `hace ${-dias}d` : dias === 0 ? 'hoy' : `en ${dias}d`}</span>`;
  }

  // Cuentas asociadas
  let cuentasInfo = '';
  if (m.tipo === 'patrimonio') {
    cuentasInfo = '<div class="meta-card-cuentas">📊 Patrimonio total</div>';
  } else if (m.cuentas_tracked && m.cuentas_tracked.length) {
    const shorts = m.cuentas_tracked
      .map(cid => (CUENTAS_BY_ID[cid] && CUENTAS_BY_ID[cid].short) || cid)
      .join(' + ');
    cuentasInfo = `<div class="meta-card-cuentas">🏦 ${escHtml(shorts)}</div>`;
  }

  // Viabilidad
  let viaInfo = '';
  if (m.estado === 'activa' && m.fecha_limite && viabilidad.req > 0) {
    const txt = {
      ok: `✓ Viable · ahorra ${fmtCOPShort(viabilidad.req)}/mes`,
      apretado: `⚠ Apretado · requiere ${fmtCOPShort(viabilidad.req)}/mes`,
      inviable: `🚨 Inviable · requiere ${fmtCOPShort(viabilidad.req)}/mes vs ${fmtCOPShort(viabilidad.disp)} disponibles`,
    }[viabilidad.nivel];
    const color = { ok: '#10b981', apretado: '#f59e0b', inviable: '#ef4444' }[viabilidad.nivel];
    viaInfo = `<div class="meta-card-viabilidad" style="color:${color}">${txt}</div>`;
  }

  const barColor = cumplida ? '#10b981' : m.tipo === 'deuda' ? '#f59e0b' : '#6366f1';
  const barGradient = cumplida ? 'linear-gradient(90deg,#10b981,#34d399)' :
    m.tipo === 'deuda' ? 'linear-gradient(90deg,#f59e0b,#fb923c)' :
    'linear-gradient(90deg,#6366f1,#8b5cf6)';

  const montoLabel = m.tipo === 'deuda' ? 'Deuda actual' : 'Saldo actual';
  const restanteLabel = m.tipo === 'deuda' ? 'Por pagar' : 'Falta';

  return `
    <div class="meta-card ${cumplida ? 'meta-card--cumplida' : ''}" data-meta-id="${m.id}">
      <div class="meta-card-head">
        <span class="meta-card-tipo" style="background:${tipoLabel.bg};color:${tipoLabel.color}">${tipoLabel.label}</span>
        <span class="meta-card-prioridad" style="color:${prioBadge.color}">${prioBadge.label}</span>
      </div>
      <h4 class="meta-card-nombre">${escHtml(m.nombre)}</h4>
      ${cuentasInfo}
      <div class="meta-card-progress">
        <div class="meta-card-amounts">
          <div>
            <div class="meta-card-amount-label">${montoLabel}</div>
            <div class="meta-card-amount-value" style="color:${barColor}">${fmtCOP(p.actual)}</div>
          </div>
          <div style="text-align:right">
            <div class="meta-card-amount-label">de ${fmtCOPShort(p.objetivo)}</div>
            <div class="meta-card-amount-value" style="font-size:var(--fs-base);color:var(--text-secondary)">${p.pct.toFixed(0)}%</div>
          </div>
        </div>
        <div class="meta-card-bar">
          <div class="meta-card-bar-fill" style="width:${p.pct}%;background:${barGradient}"></div>
        </div>
        <div class="meta-card-footer">
          <span>${restanteLabel}: <strong>${fmtCOP(p.faltante)}</strong></span>
          <span class="meta-card-estado" style="color:${estadoBadge.color}">${estadoBadge.label}</span>
        </div>
      </div>
      ${fechaInfo ? `<div class="meta-card-meta">${fechaInfo}</div>` : ''}
      ${viaInfo}
      ${m.notas ? `<div class="meta-card-notas">${escHtml(m.notas)}</div>` : ''}
    </div>
  `;
}

// -----------------------------------------------------------------------------
// Modal: agregar/editar meta
// -----------------------------------------------------------------------------
function openMetaModal(id) {
  STATE.metaEditing = id;
  const m = id ? (STATE.metas || []).find(x => x.id === id) : null;

  document.getElementById('meta-modal-title').textContent = m ? 'Editar meta' : 'Nueva meta';
  document.getElementById('meta-form-id').value = m ? m.id : '';
  document.getElementById('meta-form-nombre').value = m ? m.nombre : '';
  document.getElementById('meta-form-tipo').value = m ? m.tipo : 'ahorro';
  document.getElementById('meta-form-monto').value = m ? m.monto_objetivo : '';
  document.getElementById('meta-form-fecha').value = m ? m.fecha_limite : '';
  document.getElementById('meta-form-valor-inicial').value = m ? m.valor_inicial : '';
  document.getElementById('meta-form-aporte').value = m ? m.aporte_mensual_sugerido : '';
  document.getElementById('meta-form-estado').value = m ? m.estado : 'activa';
  document.getElementById('meta-form-prioridad').value = m ? m.prioridad : 'media';
  document.getElementById('meta-form-notas').value = m ? m.notas : '';

  // Mostrar/ocultar botones según contexto
  document.getElementById('meta-modal-cumplir').hidden = !m || m.estado === 'cumplida';
  document.getElementById('meta-modal-delete').hidden = !m;
  document.getElementById('meta-modal-status').textContent = '';

  refreshCuentasModal();
  if (m && m.cuentas_tracked) {
    m.cuentas_tracked.forEach(cid => {
      const cb = document.querySelector(`#meta-form-cuentas input[value="${cid}"]`);
      if (cb) cb.checked = true;
    });
  }
  recalcAporteSugeridoModal();
  document.getElementById('meta-modal-backdrop').hidden = false;
  // El replay de la animación lo dispara initModalStacking() vía
  // MutationObserver — no hace falta llamarlo manualmente acá.
}

function closeMetaModal() {
  document.getElementById('meta-modal-backdrop').hidden = true;
  STATE.metaEditing = null;
}

function refreshCuentasModal() {
  const tipo = document.getElementById('meta-form-tipo').value;
  const wrap = document.getElementById('meta-form-cuentas-wrap');
  const cont = document.getElementById('meta-form-cuentas');
  if (tipo === 'patrimonio') {
    wrap.hidden = true;
    cont.innerHTML = '';
    return;
  }
  wrap.hidden = false;
  // Filtrar cuentas según tipo: ahorro → activos, deuda → pasivos
  const cuentas = CUENTAS.filter(c => {
    if (c.activo === false) return false;
    if (tipo === 'deuda') return c.naturaleza === 'pasivo';
    return c.naturaleza === 'activo';
  });
  // Filtrar el "—" del banco para cuentas virtuales (cuentas_por_cobrar,
  // cuentas_por_pagar, compras_proyectadas) que no son de un banco real —
  // antes aparecía como "Me deben (—)" o similar. Si banco está vacío o es
  // '—', omitir el pill entre paréntesis.
  cont.innerHTML = cuentas.map(c => {
    const bancoOk = c.banco && c.banco.trim() && c.banco.trim() !== '—';
    const bancoPill = bancoOk
      ? ` <small style="color:var(--text-tertiary)">(${escHtml(c.banco)})</small>`
      : '';
    return `<label class="meta-cuenta-cb">
      <input type="checkbox" value="${c.id}">
      <span>${escHtml(c.short)}${bancoPill}</span>
    </label>`;
  }).join('');
}

function recalcAporteSugeridoModal() {
  const monto = parseFloat(document.getElementById('meta-form-monto').value) || 0;
  const fecha = document.getElementById('meta-form-fecha').value;
  const tipo = document.getElementById('meta-form-tipo').value;
  const valIni = parseFloat(document.getElementById('meta-form-valor-inicial').value) || 0;
  const aporteEl = document.getElementById('meta-form-aporte');
  if (!monto || !fecha || !aporteEl) { if (aporteEl) aporteEl.value = ''; return; }
  // Bug #37 del audit qa-tester 2026-05-23: `new Date(fecha)` con string YYYY-MM-DD
  // parsea UTC midnight → en Colombia (UTC-5) es 19:00 del día anterior. Diff vs
  // hoy queda 5h corrido → en el borde puede dar 0 o -1 días extras y romper el
  // cálculo de aporte mensual. Fix: ymdToDate parsea LOCAL midnight (patrón #69).
  const target = ymdToDate(fecha);
  const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
  const dias = Math.max(1, Math.ceil((target - hoy) / (1000 * 60 * 60 * 24)));
  const meses = Math.max(1, dias / 30);
  let faltante = 0;
  if (tipo === 'deuda') {
    // Sin saldo actual conocido, asumir valor_inicial como deuda inicial; objetivo es bajarla
    faltante = Math.max(0, valIni - monto);
  } else {
    faltante = Math.max(0, monto - valIni);
  }
  aporteEl.value = Math.round(faltante / meses);
}

async function saveMetaFromModal(e) {
  e.preventDefault();
  const id = document.getElementById('meta-form-id').value;
  const cuentas = Array.from(document.querySelectorAll('#meta-form-cuentas input:checked')).map(cb => cb.value);
  const meta = {
    nombre: document.getElementById('meta-form-nombre').value.trim(),
    tipo: document.getElementById('meta-form-tipo').value,
    monto_objetivo: parseFloat(document.getElementById('meta-form-monto').value) || 0,
    fecha_limite: document.getElementById('meta-form-fecha').value,
    cuentas_tracked: cuentas.join(','),
    valor_inicial: parseFloat(document.getElementById('meta-form-valor-inicial').value) || 0,
    aporte_mensual_sugerido: parseFloat(document.getElementById('meta-form-aporte').value) || 0,
    estado: document.getElementById('meta-form-estado').value,
    prioridad: document.getElementById('meta-form-prioridad').value,
    notas: document.getElementById('meta-form-notas').value.trim(),
  };
  if (!meta.nombre || !meta.monto_objetivo) {
    document.getElementById('meta-modal-status').textContent = 'Nombre y monto son obligatorios';
    document.getElementById('meta-modal-status').style.color = '#ef4444';
    return;
  }
  document.getElementById('meta-modal-status').textContent = 'Guardando…';
  document.getElementById('meta-modal-status').style.color = 'var(--text-secondary)';

  const r = id
    ? await postConfig('update_meta', { id, fields: meta })
    : await postConfig('add_meta', { meta });
  if (!r.ok) {
    document.getElementById('meta-modal-status').textContent = `Error: ${r.error || 'no se pudo guardar'}`;
    document.getElementById('meta-modal-status').style.color = '#ef4444';
    return;
  }
  toast(id ? 'Meta actualizada' : 'Meta creada');
  await loadMetas();
  renderMetas();
  closeMetaModal();
}

async function deleteMetaFromModal() {
  const id = document.getElementById('meta-form-id').value;
  if (!id) return;
  const m = (STATE.metas || []).find(x => x.id === id);
  if (!(await confirmModal({
    title: 'Eliminar meta',
    message: `¿Eliminar la meta "${m ? m.nombre : ''}"? Solo borra la meta — los saldos de tus cuentas no se tocan.`,
    confirmText: 'Eliminar',
    danger: true,
  }))) return;
  document.getElementById('meta-modal-status').textContent = 'Eliminando…';
  const r = await postConfig('delete_meta', { id });
  if (!r.ok) {
    document.getElementById('meta-modal-status').textContent = `Error: ${r.error || 'no se pudo eliminar'}`;
    document.getElementById('meta-modal-status').style.color = '#ef4444';
    return;
  }
  toast('Meta eliminada');
  await loadMetas();
  renderMetas();
  closeMetaModal();
}

async function marcarMetaCumplida() {
  const id = document.getElementById('meta-form-id').value;
  if (!id) return;
  const r = await postConfig('update_meta', { id, fields: { estado: 'cumplida', cumplido_en: new Date().toISOString() } });
  if (!r.ok) {
    document.getElementById('meta-modal-status').textContent = `Error: ${r.error || 'no se pudo'}`;
    document.getElementById('meta-modal-status').style.color = '#ef4444';
    return;
  }
  toast('🎉 Meta marcada cumplida');
  await loadMetas();
  renderMetas();
  closeMetaModal();
}

// =============================================================================
// ALERTS
// =============================================================================
// =============================================================================
// ALERTAS — DISMISS PERSISTENTE (P3 #10b)
// =============================================================================
// Hash determinista de (kind, title). Si el título cambia (% distinto, otra
// cuenta), el id cambia y la alerta vuelve a aparecer. djb2 simple.
function alertId(kind, title) {
  let h = 5381;
  const s = `${kind}|${title}`;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return 'a' + h.toString(36);
}

function loadDismissedAlerts() {
  try {
    const raw = localStorage.getItem('dismissedAlerts');
    STATE.dismissedAlerts = new Set(raw ? JSON.parse(raw) : []);
  } catch (e) {
    STATE.dismissedAlerts = new Set();
  }
}

function persistDismissedAlerts() {
  try {
    localStorage.setItem('dismissedAlerts', JSON.stringify([...STATE.dismissedAlerts]));
  } catch (e) {}
}

function dismissAlert(id) {
  if (!id) return;
  STATE.dismissedAlerts.add(id);
  persistDismissedAlerts();
  // Re-render de las 2 listas + badge.
  renderAlertsList(document.getElementById('alerts-list-full'));
  renderAlertsList(document.getElementById('alerts-list'), 4);
  updateAlertsBadge();
}

function undismissAllAlerts() {
  STATE.dismissedAlerts.clear();
  persistDismissedAlerts();
  renderAlertsList(document.getElementById('alerts-list-full'));
  renderAlertsList(document.getElementById('alerts-list'), 4);
  updateAlertsBadge();
}

function buildAlerts() {
  const alerts = [];
  const tot = totalsFor(STATE.filtered);
  const gastosCat = Object.fromEntries(gastosByCategoria(STATE.filtered));
  const balances = balanceByCuenta();

  // Faltantes de liquidez del Plan: el motor no pudo cubrir eventos proyectados
  // con la liquidez disponible. Se incluyen ANTES de otras alertas para que
  // queden visibles en el panel del Resumen (que muestra solo las primeras N).
  // Toma los faltantes desde STATE.calData.eventos si el Plan ya se renderizó.
  if (STATE.calData && STATE.calData.eventos) {
    const faltantes = detectFaltantesLiquidez(STATE.calData.eventos);
    // Solo los próximos 14 días para que el Resumen muestre lo accionable
    const hoy = new Date(); hoy.setHours(0,0,0,0);
    const limite = dateAdd(hoy, 14).getTime();
    const proximos = faltantes.filter(f => f.timestamp <= limite);
    // Agrupar por fecha para no inundar la lista
    const porFecha = {};
    proximos.forEach(f => {
      porFecha[f.fecha] = porFecha[f.fecha] || { fecha: f.fecha, count: 0, total: 0 };
      porFecha[f.fecha].count++;
      porFecha[f.fecha].total += f.faltante;
    });
    Object.values(porFecha).sort((a, b) => a.fecha.localeCompare(b.fecha)).forEach(g => {
      alerts.push({
        kind: 'danger',
        icon: '⚠',
        title: `Falta liquidez para ${fmtFechaCorta(g.fecha)}`,
        text: `${g.count} ${g.count === 1 ? 'evento' : 'eventos'} sin cubrir · falta ${fmtCOP(g.total)}. Transfiere desde Cajita Ahorro.`,
        target: 'plan',
      });
    });
  }

  Object.entries(STATE.config.presupuestos).forEach(([cat, limit]) => {
    if (limit > 0 && gastosCat[cat] > limit) {
      const pct = (gastosCat[cat] / limit * 100).toFixed(0);
      alerts.push({ kind: 'danger', icon: '⚠', title: `Superaste tu presupuesto de ${cat}`, text: `Llevas un ${pct}% de lo presupuestado`, target: 'budget' });
    } else if (limit > 0 && gastosCat[cat] > limit * 0.8) {
      const pct = (gastosCat[cat] / limit * 100).toFixed(0);
      alerts.push({ kind: 'warn', icon: '⚠', title: `${capitalize(cat)} cerca del límite`, text: `Llevas ${pct}% del presupuesto`, target: 'budget' });
    }
  });

  CUENTAS.filter(c => c.naturaleza === 'pasivo' && c.limite > 0).forEach(c => {
    const deuda = balances[c.id] || 0;
    const pct = (deuda / c.limite) * 100;
    if (pct > 80) alerts.push({ kind: 'danger', icon: '!', title: `${c.short} cerca del cupo`, text: `Llevas ${pct.toFixed(0)}% del cupo (${fmtCOPShort(deuda)} / ${fmtCOPShort(c.limite)})`, target: 'cards' });
    else if (pct > 60) alerts.push({ kind: 'warn', icon: '!', title: `Vigila ${c.short}`, text: `Cupo usado: ${pct.toFixed(0)}%`, target: 'cards' });
  });

  if (tot.ingresos > 0 && tot.ahorroPct < 10) {
    alerts.push({ kind: 'warn', icon: 'i', title: `Capacidad de ahorro baja`, text: `Apenas ${fmtPct(tot.ahorroPct)}. Revisa categorías discrecionales.`, target: 'overview' });
  } else if (tot.ahorroPct > 30) {
    alerts.push({ kind: 'good', icon: '✓', title: `¡Excelente capacidad de ahorro!`, text: `Estás ahorrando ${fmtPct(tot.ahorroPct)} de tus ingresos.`, target: 'overview' });
  }

  const cdt = CUENTAS.find(c => c.tipo === 'cdt' && c.activo !== false);
  if (cdt) {
    alerts.push({ kind: 'info', icon: 'i', title: `CDT vence pronto`, text: `Liquidación esperada el 2026-05-11. Modela como transferencia + intereses.`, target: 'accounts' });
  }

  const sinClasif = STATE.filtered.filter(t => t.tipo === 'gasto' && (!t.categoria || (t.categoria === 'otros' && t.subcategoria === 'sin_clasificar')));
  if (sinClasif.length > 0) {
    alerts.push({ kind: 'info', icon: 'i', title: `${sinClasif.length} transacciones sin clasificar`, text: `Clasifícalas vía Telegram o desde Transacciones.`, target: 'transactions' });
  }

  // Asignar id estable y filtrar las descartadas (P3 #10b).
  return alerts
    .map(a => ({ ...a, id: alertId(a.kind, a.title) }))
    .filter(a => !STATE.dismissedAlerts.has(a.id));
}

function renderAlertsList(container, max = 0) {
  if (!container) return;
  const alerts = buildAlerts();
  const list = max ? alerts.slice(0, max) : alerts;
  const dismissedCount = STATE.dismissedAlerts.size;
  const restoreLink = dismissedCount > 0
    ? `<button type="button" class="alerts-restore" data-alerts-restore>↻ Volver a mostrar ${dismissedCount} descartada${dismissedCount > 1 ? 's' : ''}</button>`
    : '';

  if (!list.length) {
    container.innerHTML =
      `<div class="alert alert--good"><span class="alert-icon">✓</span><div class="alert-body"><span class="alert-title">Todo en orden</span><span class="alert-text">No hay alertas activas en el periodo.</span></div></div>`
      + restoreLink;
  } else {
    container.innerHTML = list.map(a => `
      <div class="alert alert--${a.kind}" data-alert-target="${a.target || ''}" data-alert-id="${a.id}" role="button" tabindex="0" aria-label="Ir a ${a.target || 'sección relacionada'}">
        <span class="alert-icon">${a.icon}</span>
        <div class="alert-body">
          <span class="alert-title">${a.title}</span>
          <span class="alert-text">${a.text}</span>
        </div>
        <button type="button" class="alert-dismiss" data-alert-dismiss="${a.id}" aria-label="Descartar alerta" title="Descartar">×</button>
      </div>
    `).join('') + restoreLink;
  }

  // Wire: click en card → switchSection(target). Click en botón ✕ → dismiss.
  // El listener del botón hace stopPropagation para no disparar la navegación.
  container.querySelectorAll('[data-alert-dismiss]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      dismissAlert(btn.dataset.alertDismiss);
    });
  });
  container.querySelectorAll('[data-alert-target]').forEach(card => {
    const target = card.dataset.alertTarget;
    if (!target) return;
    card.addEventListener('click', () => switchSection(target));
    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); switchSection(target); }
    });
  });
  const restoreBtn = container.querySelector('[data-alerts-restore]');
  if (restoreBtn) restoreBtn.addEventListener('click', undismissAllAlerts);
}

function renderAlerts() {
  renderAlertsList(document.getElementById('alerts-list-full'));
  updateAlertsBadge();
}

// P3 #10 — Badge rojo en el nav-item de Alertas. Cuenta solo alertas
// accionables (danger + warn). Info y good no inflan el badge para que el
// rojo signifique "tengo que actuar". `9+` si pasa de 9 (cabe en la pill).
function updateAlertsBadge() {
  const badge = document.getElementById('nav-alerts-badge');
  if (!badge) return;
  const alerts = buildAlerts();
  const count = alerts.filter(a => a.kind === 'danger' || a.kind === 'warn').length;
  if (count > 0) {
    badge.textContent = count > 9 ? '9+' : String(count);
    badge.hidden = false;
  } else {
    badge.textContent = '';
    badge.hidden = true;
  }
}

// =============================================================================
// MODAL EDIT
// =============================================================================
function openEditModal(id) {
  const t = STATE.movimientos.find(x => x.id === id);
  if (!t) return;
  STATE.txEditing = id;

  const meta = document.getElementById('tx-modal-meta');
  meta.innerHTML = `
    <span class="meta-pill">ID: ${t.id}</span>
    <span class="meta-pill">${fmtDate(t.fecha)}</span>
    <span class="meta-pill">${fmtCOP(t.monto)}</span>
    <span class="meta-pill">${t.fuente || '—'}</span>
  `;

  const form = document.getElementById('tx-modal-form');
  form.tipo.value = t.tipo;
  form.merchant.value = t.merchant || '';
  form.descripcion.value = t.descripcion || '';
  form.cuenta_origen.value = t.cuenta_origen || '';
  form.cuenta_destino.value = t.cuenta_destino || '';
  // N3 — popular fecha/monto. `t.fecha` viene como Date; <input type=date>
  // necesita YYYY-MM-DD en hora local (no usar toISOString por desfase TZ).
  if (form.fecha) {
    if (t.fecha instanceof Date && !isNaN(t.fecha)) {
      const y = t.fecha.getFullYear();
      const m = String(t.fecha.getMonth() + 1).padStart(2, '0');
      const d = String(t.fecha.getDate()).padStart(2, '0');
      form.fecha.value = `${y}-${m}-${d}`;
    } else {
      form.fecha.value = '';
    }
  }
  if (form.monto) form.monto.value = isFinite(t.monto) ? t.monto : '';

  fillCategoriasFor(form, t.tipo);
  form.categoria.value = t.categoria || '';
  fillSubcatsFor(form, form.categoria.value);
  form.subcategoria.value = t.subcategoria || '';

  // Re-sincronizar los selects editoriales con el value real (los `.value=`
  // programáticos no emiten 'change'). Ver nota en openCreateTxModal.
  syncEditorialSelects(form);

  document.getElementById('tx-modal-status').textContent = '';
  document.getElementById('tx-modal-status').className = 'modal-status';
  document.getElementById('tx-modal-backdrop').hidden = false;
}
function closeEditModal() {
  document.getElementById('tx-modal-backdrop').hidden = true;
  STATE.txEditing = null;
  // Restaurar UI por defecto (modo edit) por si venía del flujo create.
  const titleEl = document.getElementById('tx-modal-title');
  if (titleEl) titleEl.textContent = 'Editar transacción';
  const saveBtn = document.getElementById('tx-modal-save');
  if (saveBtn) saveBtn.textContent = 'Guardar';
  const meta = document.getElementById('tx-modal-meta');
  if (meta) meta.hidden = false;
  const hint = document.querySelector('#tx-modal-form .modal-hint');
  if (hint) hint.hidden = false;
}

// Crear transacción nueva desde el dashboard (Decisión #2, sesión 2026-05-18).
// Reusa el tx-modal cambiando título, ocultando meta de mov original, y
// marcando STATE.txEditing='__new__' para que saveModal escoja el path de
// add_movimiento en lugar de update_movimiento.
function openCreateTxModal(prefill) {
  STATE.txEditing = '__new__';
  const meta = document.getElementById('tx-modal-meta');
  if (meta) { meta.innerHTML = ''; meta.hidden = true; }
  const titleEl = document.getElementById('tx-modal-title');
  if (titleEl) titleEl.textContent = 'Agregar transacción';
  const saveBtn = document.getElementById('tx-modal-save');
  if (saveBtn) saveBtn.textContent = 'Crear';
  // El hint "solo para corregir errores OCR" no aplica al modo create.
  const hint = document.querySelector('#tx-modal-form .modal-hint');
  if (hint) hint.hidden = true;

  const form = document.getElementById('tx-modal-form');
  form.reset();
  const tipo = (prefill && prefill.tipo) || 'gasto';
  form.tipo.value = tipo;
  form.merchant.value = (prefill && prefill.merchant) || '';
  form.descripcion.value = (prefill && prefill.descripcion) || '';
  form.cuenta_origen.value = (prefill && prefill.cuenta_origen) || '';
  form.cuenta_destino.value = (prefill && prefill.cuenta_destino) || '';
  // Fecha default = hoy local (YYYY-MM-DD).
  if (form.fecha) {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    form.fecha.value = `${y}-${m}-${day}`;
  }
  if (form.monto) form.monto.value = '';

  fillCategoriasFor(form, tipo);
  form.categoria.value = (prefill && prefill.categoria) || '';
  fillSubcatsFor(form, form.categoria.value);
  form.subcategoria.value = (prefill && prefill.subcategoria) || '';

  // Fix "cuenta fantasma": form.reset() y los `.value=` programáticos NO disparan
  // 'change', así que el select editorial (select-editorial.js) no refresca su
  // etiqueta visible y queda mostrando el valor anterior aunque el value real esté
  // vacío. Emitimos 'change' para re-sincronizar el trigger con el value real.
  syncEditorialSelects(form);

  document.getElementById('tx-modal-status').textContent = '';
  document.getElementById('tx-modal-status').className = 'modal-status';
  document.getElementById('tx-modal-backdrop').hidden = false;
}
// Re-sincroniza los <select> editoriales de un form tras cambios programáticos de
// value/reset (que no emiten 'change'). Reusable en cualquier modal con selects.
function syncEditorialSelects(form) {
  if (!form) return;
  form.querySelectorAll('select').forEach(sel => {
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
function fillCategoriasFor(form, tipo) {
  const cats = Object.keys(CATEGORIAS).filter(c => {
    if (tipo === 'gasto') return CATEGORIAS[c].tipo === 'gasto';
    if (tipo === 'ingreso') return CATEGORIAS[c].tipo === 'ingreso';
    return true;
  });
  form.categoria.innerHTML = `<option value="">—</option>` + cats.map(c => `<option value="${c}">${CATEGORIAS[c].icon} ${capitalize(c)}</option>`).join('');
}
function fillSubcatsFor(form, cat) {
  const subs = (CATEGORIAS[cat] || {}).subs || [];
  form.subcategoria.innerHTML = `<option value="">—</option>` + subs.map(s => `<option value="${s}">${s.replace(/_/g, ' ')}</option>`).join('');
}
function populateModalSelectors() {
  const form = document.getElementById('tx-modal-form');
  if (!form) return;
  const accs = `<option value="">—</option>` + CUENTAS.map(c => `<option value="${c.id}">${c.short}</option>`).join('');
  form.cuenta_origen.innerHTML = accs;
  form.cuenta_destino.innerHTML = accs;
  fillCategoriasFor(form, 'gasto');
}
async function saveModal(e) {
  e.preventDefault();
  if (!STATE.txEditing) return;
  const form = e.target;

  // ── Modo CREATE (Decisión #2, sesión 2026-05-18) ──
  if (STATE.txEditing === '__new__') {
    const status = document.getElementById('tx-modal-status');
    const tipo = form.tipo.value;
    const monto = Number(form.monto.value);
    if (!isFinite(monto) || monto <= 0) {
      status.textContent = 'Monto requerido (> 0)';
      status.className = 'modal-status error';
      return;
    }
    if (tipo === 'transferencia' && (!form.cuenta_origen.value || !form.cuenta_destino.value)) {
      status.textContent = 'Transferencia: origen y destino son requeridos';
      status.className = 'modal-status error';
      return;
    }
    if ((tipo === 'gasto' || tipo === 'pago_tc') && !form.cuenta_origen.value) {
      status.textContent = `${tipo === 'pago_tc' ? 'Pago TC' : 'Gasto'}: cuenta origen requerida`;
      status.className = 'modal-status error';
      return;
    }
    if (tipo === 'ingreso' && !form.cuenta_destino.value) {
      status.textContent = 'Ingreso: cuenta destino requerida';
      status.className = 'modal-status error';
      return;
    }
    const mov = {
      tipo,
      fecha: form.fecha && form.fecha.value ? form.fecha.value : undefined,
      monto,
      cuenta_origen: form.cuenta_origen.value || '',
      cuenta_destino: form.cuenta_destino.value || '',
      categoria: form.categoria.value || '',
      subcategoria: form.subcategoria.value || '',
      merchant: form.merchant.value || '',
      descripcion: form.descripcion.value || '',
      fuente: 'manual_dashboard',
    };
    status.textContent = 'Creando…';
    status.className = 'modal-status';
    const r = await postConfig('add_movimiento', { movimiento: mov });
    // Backend retorna { ok: true, movimiento: { id, dedup_key } }.
    if (r.ok && r.movimiento && r.movimiento.id) {
      status.textContent = '✓ Creada en el Sheet';
      status.classList.add('success');
      await loadMovimientos();
      applyFilters();
      setTimeout(() => closeEditModal(), 600);
    } else {
      status.textContent = `Error: ${r.error || 'no se pudo crear'}`;
      status.classList.add('error');
    }
    return;
  }

  // ── Modo EDIT (path original) ──
  const fields = {
    tipo: form.tipo.value,
    cuenta_origen: form.cuenta_origen.value,
    cuenta_destino: form.cuenta_destino.value,
    categoria: form.categoria.value,
    subcategoria: form.subcategoria.value,
    merchant: form.merchant.value,
    descripcion: form.descripcion.value,
  };
  // N3 — fecha/monto se mandan SOLO si el usuario los cambió o si están
  // explícitamente vacíos (caso edge: borró un valor). El backend acepta
  // ambos en la whitelist (config_dashboard.gs).
  const original = STATE.movimientos.find(x => x.id === STATE.txEditing);
  if (form.fecha && form.fecha.value) {
    const nuevaFechaYMD = form.fecha.value;
    const origYMD = original && original.fecha instanceof Date
      ? `${original.fecha.getFullYear()}-${String(original.fecha.getMonth() + 1).padStart(2, '0')}-${String(original.fecha.getDate()).padStart(2, '0')}`
      : '';
    if (nuevaFechaYMD !== origYMD) fields.fecha = nuevaFechaYMD;
  }
  if (form.monto && form.monto.value !== '') {
    const nuevoMonto = Number(form.monto.value);
    if (isFinite(nuevoMonto) && nuevoMonto !== Number(original && original.monto)) {
      fields.monto = nuevoMonto;
    }
  }
  const status = document.getElementById('tx-modal-status');
  status.textContent = 'Guardando…';
  status.className = 'modal-status';
  const r = await postConfig('update_movimiento', { id: STATE.txEditing, fields });
  if (r.ok && r.updated) {
    status.textContent = '✓ Guardado en el Sheet';
    status.classList.add('success');
    const t = STATE.movimientos.find(x => x.id === STATE.txEditing);
    if (t) {
      // Optimistic update; si cambió fecha, reconstruir Date local + timestamp.
      Object.assign(t, fields);
      if (fields.fecha) {
        const [yy, mm, dd] = fields.fecha.split('-').map(Number);
        t.fecha = new Date(yy, (mm || 1) - 1, dd || 1);
        t.timestamp = t.fecha.getTime();
      }
      if (fields.monto != null) t.monto = Number(fields.monto);
    }
    setTimeout(() => { closeEditModal(); applyFilters(); }, 600);
  } else {
    status.textContent = `Error: ${r.error || 'no se pudo guardar'}`;
    status.classList.add('error');
  }
}

// =============================================================================
// HANDLERS
// =============================================================================

// Bug #17 del audit qa-tester 2026-05-23: múltiples save handlers (saveModal,
// saveCompraModal, saveFondoModal, etc.) no desactivaban su botón submit
// durante el await postConfig. Doble-click rápido podía disparar 2 saves; los
// flujos sin dedup_key natural (add_compra, add_fondo, add_meta, add_recurrente,
// add_cuenta) creaban duplicados.
//
// Bug #16 del audit qa-tester 2026-05-23: reemplaza los 7 confirm() nativos
// por un modal custom Promise-based. Reusa el modal-backdrop estándar
// (#confirm-modal-backdrop). Devuelve Promise<boolean>: true si el usuario
// confirma, false si cancela / Escape / click backdrop.
let _confirmModalResolve = null;
function confirmModal({ title = 'Confirmar', message = '', confirmText = 'Confirmar', danger = false } = {}) {
  // Si hay otro modal de confirmación abierto, resolvemos el previo a false
  // antes de abrir el nuevo (no debería pasar, pero defensa).
  if (_confirmModalResolve) {
    try { _confirmModalResolve(false); } catch (_) {}
    _confirmModalResolve = null;
  }
  const backdrop = document.getElementById('confirm-modal-backdrop');
  const titleEl = document.getElementById('confirm-modal-title');
  const msgEl = document.getElementById('confirm-modal-message');
  const okBtn = document.getElementById('confirm-modal-confirm');
  if (!backdrop || !titleEl || !msgEl || !okBtn) {
    // Fallback al confirm nativo si por algún motivo el modal no está en el DOM.
    return Promise.resolve(window.confirm(message || title));
  }
  titleEl.textContent = title;
  msgEl.textContent = message;
  okBtn.textContent = confirmText;
  // Variante visual danger: ya hay clase .btn-danger en el proyecto.
  okBtn.classList.toggle('btn-danger', !!danger);
  okBtn.classList.toggle('btn-primary', !danger);
  backdrop.hidden = false;
  // Focus al botón de confirmar (cómodo para usuarios de teclado).
  setTimeout(() => okBtn.focus(), 50);
  return new Promise(resolve => { _confirmModalResolve = resolve; });
}
function _closeConfirmModal(result) {
  const backdrop = document.getElementById('confirm-modal-backdrop');
  if (backdrop) backdrop.hidden = true;
  if (_confirmModalResolve) {
    const r = _confirmModalResolve;
    _confirmModalResolve = null;
    r(!!result);
  }
}

// Wrapper que envuelve cualquier handler `submit` para:
//   - Bloquear re-entradas mientras el handler está en vuelo (dataset.busy).
//   - Disable todos los botones type=submit del form (cosmético + a11y).
// Cero tocar la lógica interna del handler — se aplica en el binding.
function withDoubleSubmitGuard(handler) {
  return async function (e) {
    const form = e.currentTarget || e.target;
    if (!form) return handler(e);
    if (form.dataset && form.dataset.busy === '1') {
      e.preventDefault();
      return;
    }
    const submitBtns = form.querySelectorAll
      ? Array.from(form.querySelectorAll('button[type="submit"]'))
      : [];
    if (form.dataset) form.dataset.busy = '1';
    submitBtns.forEach(b => { b.disabled = true; });
    try {
      return await handler(e);
    } finally {
      if (form.dataset) delete form.dataset.busy;
      submitBtns.forEach(b => { b.disabled = false; });
    }
  };
}

function bindHandlers() {
  initUserCardPopover();
  document.querySelectorAll('.nav-item').forEach(a => {
    a.addEventListener('click', e => {
      e.preventDefault();
      navigateToSection(a.dataset.section);
      document.getElementById('app').classList.remove('menu-open');
    });
  });
  // Delegado en body porque algunos .card-link[data-section] aparecen
  // dinámicamente (ej. empty state de renderBudgetMini).
  document.body.addEventListener('click', e => {
    const link = e.target.closest('.card-link[data-section]');
    if (!link) return;
    e.preventDefault();
    navigateToSection(link.dataset.section);
  });
  // Atrás/Adelante del navegador (y edición manual del hash) → cambiar sección.
  window.addEventListener('hashchange', () => switchSection(sectionFromHash()));
  document.getElementById('menu-toggle').addEventListener('click', () => {
    const app = document.getElementById('app');
    app.classList.toggle('menu-open');
    // Bug #12: sincronizar visibility del overlay con la clase menu-open.
    const overlay = document.getElementById('sidebar-overlay');
    if (overlay) overlay.hidden = !app.classList.contains('menu-open');
  });
  document.getElementById('sidebar-close').addEventListener('click', () => {
    document.getElementById('app').classList.remove('menu-open');
    const overlay = document.getElementById('sidebar-overlay');
    if (overlay) overlay.hidden = true;
  });
  // Bug #12 — click en overlay cierra el drawer mobile.
  document.getElementById('sidebar-overlay')?.addEventListener('click', () => {
    document.getElementById('app').classList.remove('menu-open');
    document.getElementById('sidebar-overlay').hidden = true;
  });

  document.getElementById('btn-filters').addEventListener('click', () => {
    const bar = document.getElementById('filters-bar');
    bar.hidden = !bar.hidden;
    // Bug #18 del audit qa-tester 2026-05-23: el atributo aria-expanded venía
    // en el HTML pero el handler no lo actualizaba. Screen readers leían
    // siempre "false" aunque el panel estuviera abierto.
    document.getElementById('btn-filters').setAttribute('aria-expanded', String(!bar.hidden));
  });
  document.getElementById('btn-clear-filters').addEventListener('click', () => {
    STATE.filters.dateStart = null; STATE.filters.dateEnd = null;
    STATE.filters.category = 'all'; STATE.filters.subcategory = 'all';
    STATE.filters.account = 'all'; STATE.filters.type = 'all';
    STATE.filters.revisado = 'all';
    document.getElementById('filter-date-start').value = '';
    document.getElementById('filter-date-end').value = '';
    document.getElementById('filter-category').value = 'all';
    populateSubcategoryFilter();
    document.getElementById('filter-account').value = 'all';
    document.getElementById('filter-type').value = 'all';
    const revSel = document.getElementById('filter-revisado'); if (revSel) revSel.value = 'all';
    applyFilters();
  });
  ['filter-date-start', 'filter-date-end', 'filter-category', 'filter-subcategory', 'filter-account', 'filter-type', 'filter-revisado'].forEach(id => {
    const el = document.getElementById(id); if (!el) return;
    el.addEventListener('change', e => {
      const v = e.target.value;
      // Bug #3 del audit qa-tester 2026-05-23: `new Date("YYYY-MM-DD")` parsea
      // como UTC midnight → en Colombia (UTC-5) es 19:00 del día anterior. Para
      // dateEnd, `setHours(23,59,59)` actuaba sobre componentes locales → terminaba
      // como 23:59:59 LOCAL del día anterior → tx del día solicitado quedaban
      // EXCLUIDAS. Fix: ymdToDate parsea como medianoche LOCAL (`'YYYY-MM-DDT00:00:00'`).
      // Patrón documentado en entrada #69 (TZ Colombia).
      if (id === 'filter-date-start') STATE.filters.dateStart = v ? ymdToDate(v).getTime() : null;
      else if (id === 'filter-date-end') STATE.filters.dateEnd = v ? ymdToDate(v).setHours(23, 59, 59, 999) : null;
      else if (id === 'filter-category') { STATE.filters.category = v; STATE.filters.subcategory = 'all'; populateSubcategoryFilter(); }
      else if (id === 'filter-subcategory') STATE.filters.subcategory = v;
      else if (id === 'filter-account') STATE.filters.account = v;
      else if (id === 'filter-type') STATE.filters.type = v;
      else if (id === 'filter-revisado') STATE.filters.revisado = v;
      applyFilters();
    });
  });

  document.getElementById('month-select').addEventListener('change', e => {
    STATE.filters.month = e.target.value;
    applyFilters();
  });

  document.getElementById('btn-refresh').addEventListener('click', async () => {
    showLoading(true);
    // Bug #33 del audit qa-tester 2026-05-23: el texto "Sincronizado" del
    // sidebar era estático. Si la sync fallaba, seguía diciendo "Sincronizado".
    // Ahora reflejamos el estado real: Sincronizando → Sincronizado / Error.
    const statusEl = document.getElementById('user-status');
    const statusText = document.getElementById('user-status-text');
    if (statusText) statusText.textContent = 'Sincronizando…';
    if (statusEl) statusEl.classList.remove('user-status--error');
    let okSync = true;
    try {
      await Promise.all([loadMovimientos(), loadConfig()]);
      populateMonthSelector();
      applyFilters();
    } catch (e) {
      okSync = false;
      console.warn('[sync] error', e);
    }
    showLoading(false);
    setLastUpdate();
    if (okSync) {
      if (statusText) statusText.textContent = 'Sincronizado';
      toast('Datos sincronizados');
    } else {
      if (statusText) statusText.textContent = 'Error de sincronización';
      if (statusEl) statusEl.classList.add('user-status--error');
      toast('Falló la sincronización; revisa tu conexión', 'error');
    }
  });

  document.getElementById('btn-add-tx').addEventListener('click', () => {
    // Decisión #2 (sesión 2026-05-18): deep-link a Transacciones + modal de
    // creación pre-poblado. Reemplaza el toast vacío que era el principal
    // dead-end del topbar.
    switchSection('transactions');
    document.getElementById('app').classList.remove('menu-open');
    openCreateTxModal();
  });

  document.getElementById('table-search').addEventListener('input', e => {
    STATE.filters.search = e.target.value;
    applyFilters();
  });

  document.querySelectorAll('#tx-table th.sortable').forEach(th => {
    th.addEventListener('click', () => {
      const k = th.dataset.sort;
      if (STATE.sort.key === k) STATE.sort.dir = STATE.sort.dir === 'asc' ? 'desc' : 'asc';
      else { STATE.sort.key = k; STATE.sort.dir = 'desc'; }
      renderTransactions();
    });
  });

  document.getElementById('table-pagination').addEventListener('click', e => {
    const btn = e.target.closest('button');
    if (!btn || !btn.dataset.page) return;
    STATE.page = parseInt(btn.dataset.page, 10);
    renderTransactions();
  });
  document.getElementById('tx-table-body').addEventListener('click', e => {
    const revBtn = e.target.closest('[data-toggle-rev]');
    if (revBtn) { e.stopPropagation(); toggleRevisado(revBtn.dataset.toggleRev); return; }
    const delBtn = e.target.closest('[data-del-tx]');
    if (delBtn) { e.stopPropagation(); openDeleteTxModal(delBtn.dataset.delTx); return; }
    const editBtn = e.target.closest('[data-edit]');
    if (editBtn) openEditModal(editBtn.dataset.edit);
  });
  // Modal borrar movimiento (feature P1) — confirmación + optimistic delete.
  document.getElementById('delete-tx-modal-close')?.addEventListener('click', closeDeleteTxModal);
  document.getElementById('delete-tx-modal-cancel')?.addEventListener('click', closeDeleteTxModal);
  document.getElementById('delete-tx-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'delete-tx-modal-backdrop') closeDeleteTxModal();
  });
  document.getElementById('delete-tx-modal-confirm')?.addEventListener('click', confirmDeleteTx);
  document.getElementById('overview-tx-body').addEventListener('click', e => {
    const row = e.target.closest('[data-id]');
    if (row) openEditModal(row.dataset.id);
  });
  // El body del modal KPI también muestra rows con data-id (P2 #9): mismo
  // handler para abrir el modal de detalle al click.
  document.getElementById('kpi-modal-body')?.addEventListener('click', e => {
    const row = e.target.closest('[data-id]');
    if (row) openEditModal(row.dataset.id);
  });

  document.getElementById('tx-modal-close').addEventListener('click', closeEditModal);
  document.getElementById('tx-modal-cancel').addEventListener('click', closeEditModal);
  document.getElementById('tx-modal-backdrop').addEventListener('click', e => {
    if (e.target.id === 'tx-modal-backdrop') closeEditModal();
  });
  // Modal saldar/pagar (UX#1 — reemplazo de los 3 prompt() nativos).
  document.getElementById('saldar-modal-close')?.addEventListener('click', closeSaldarModal);
  document.getElementById('saldar-modal-cancel')?.addEventListener('click', closeSaldarModal);
  document.getElementById('saldar-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'saldar-modal-backdrop') closeSaldarModal();
  });
  document.getElementById('saldar-modal-form')?.addEventListener('submit', withDoubleSubmitGuard(saldarModalSubmit));
  // Modal Registrar deuda nueva ("Yo debo")
  document.getElementById('deuda-modal-close')?.addEventListener('click', closeRegistrarDeudaModal);
  document.getElementById('deuda-modal-cancel')?.addEventListener('click', closeRegistrarDeudaModal);
  document.getElementById('deuda-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'deuda-modal-backdrop') closeRegistrarDeudaModal();
  });
  document.getElementById('deuda-modal-form')?.addEventListener('submit', withDoubleSubmitGuard(registrarDeudaSubmit));
  // Modal Registrar abono directo a una deuda ("Yo debo")
  document.getElementById('abono-modal-close')?.addEventListener('click', closeAbonoDeudaModal);
  document.getElementById('abono-modal-cancel')?.addEventListener('click', closeAbonoDeudaModal);
  document.getElementById('abono-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'abono-modal-backdrop') closeAbonoDeudaModal();
  });
  document.getElementById('abono-modal-form')?.addEventListener('submit', withDoubleSubmitGuard(abonoDeudaSubmit));
  // Modal Registrar préstamo nuevo ("Me deben") — espejo del modal de deuda
  document.getElementById('prestamo-modal-close')?.addEventListener('click', closeRegistrarPrestamoModal);
  document.getElementById('prestamo-modal-cancel')?.addEventListener('click', closeRegistrarPrestamoModal);
  document.getElementById('prestamo-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'prestamo-modal-backdrop') closeRegistrarPrestamoModal();
  });
  document.getElementById('prestamo-modal-form')?.addEventListener('submit', withDoubleSubmitGuard(registrarPrestamoSubmit));
  // Modal Asociar Reembolso (#58, Capa 4 del botón Reembolso)
  document.getElementById('asociar-modal-close')?.addEventListener('click', () => {
    document.getElementById('asociar-modal-backdrop').hidden = true;
  });
  document.getElementById('asociar-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'asociar-modal-backdrop') {
      document.getElementById('asociar-modal-backdrop').hidden = true;
    }
  });
  // Modal Asociar MULTI (#59, Capa 4 variante MULTI del botón pago_deuda)
  document.getElementById('asociar-multi-modal-close')?.addEventListener('click', closeAsociarMultiModal);
  document.getElementById('asociar-multi-cancel')?.addEventListener('click', closeAsociarMultiModal);
  document.getElementById('asociar-multi-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'asociar-multi-modal-backdrop') closeAsociarMultiModal();
  });
  document.getElementById('asociar-multi-submit')?.addEventListener('click', _multiModalSubmit);
  document.getElementById('asociar-multi-autodistribute')?.addEventListener('click', _multiModalAutoDistribuir);
  // Opciones del panel de sobrante (solo reembolso). Botones estáticos → wire 1 vez.
  document.querySelectorAll('#asociar-multi-sobrante .asociar-multi-sobrante-opt').forEach(btn => {
    btn.addEventListener('click', () => {
      const st = _multiModalState();
      st.sobranteModo = btn.dataset.sobranteModo || '';
      _multiModalCounterUpdate();
    });
  });
  document.getElementById('asociar-multi-others-toggle')?.addEventListener('click', () => {
    const st = _multiModalState();
    st.othersExpanded = !st.othersExpanded;
    const othersList = document.getElementById('asociar-multi-others-list');
    const othersToggle = document.getElementById('asociar-multi-others-toggle');
    othersList.hidden = !st.othersExpanded;
    othersToggle.setAttribute('aria-expanded', st.othersExpanded ? 'true' : 'false');
  });
  const txForm = document.getElementById('tx-modal-form');
  txForm.addEventListener('submit', withDoubleSubmitGuard(saveModal));
  txForm.tipo.addEventListener('change', e => {
    fillCategoriasFor(e.target.form, e.target.value);
    fillSubcatsFor(e.target.form, '');
  });
  txForm.categoria.addEventListener('change', e => {
    fillSubcatsFor(e.target.form, e.target.value);
  });

  document.getElementById('budget-grid').addEventListener('change', async e => {
    const inp = e.target.closest('[data-budget-cat]');
    if (!inp) return;
    const cat = inp.dataset.budgetCat;
    const v = parseFloat(inp.value) || 0;
    STATE.config.presupuestos[cat] = v;
    renderOverview();
    const r = await postConfig('update_config', { key: `presupuesto.${cat}`, value: v });
    if (r.ok) toast(`Presupuesto de ${cat} guardado`);
    else toast(`No se pudo guardar: ${r.error}`, 'warn');
  });

  // Click en la card (excepto en el input de presupuesto) abre el modal de
  // detalle de la categoría con buscador multi-mes.
  document.getElementById('budget-grid').addEventListener('click', e => {
    // El input editable y su contenedor no deben disparar la apertura del modal.
    if (e.target.closest('.budget-card-input')) return;
    const card = e.target.closest('[data-budget-cat-card]');
    if (!card) return;
    openBudgetCategoryModal(card.dataset.budgetCatCard);
  });
  // Soporte de teclado: Enter o Espacio sobre una card abre el modal.
  document.getElementById('budget-grid').addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const card = e.target.closest('[data-budget-cat-card]');
    if (!card) return;
    e.preventDefault();
    openBudgetCategoryModal(card.dataset.budgetCatCard);
  });

  // -------- Modal de categoría de presupuesto --------
  document.getElementById('budget-cat-modal-close')?.addEventListener('click', closeBudgetCategoryModal);
  document.getElementById('budget-cat-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'budget-cat-modal-backdrop') closeBudgetCategoryModal();
  });
  document.getElementById('budget-cat-filter-range')?.addEventListener('change', e => {
    STATE.budgetCatModal.range = e.target.value;
    // Mostrar/ocultar inputs de rango personalizado
    document.getElementById('budget-cat-custom-range').hidden = e.target.value !== 'custom';
    STATE.budgetCatModal.page = 1;
    renderBudgetCategoryModalContent();
  });
  document.getElementById('budget-cat-filter-from')?.addEventListener('change', e => {
    STATE.budgetCatModal.from = e.target.value;
    STATE.budgetCatModal.page = 1;
    renderBudgetCategoryModalContent();
  });
  document.getElementById('budget-cat-filter-to')?.addEventListener('change', e => {
    STATE.budgetCatModal.to = e.target.value;
    STATE.budgetCatModal.page = 1;
    renderBudgetCategoryModalContent();
  });
  document.getElementById('budget-cat-filter-subcat')?.addEventListener('change', e => {
    STATE.budgetCatModal.subcat = e.target.value;
    STATE.budgetCatModal.page = 1;
    renderBudgetCategoryModalContent();
  });
  document.getElementById('budget-cat-filter-cuenta')?.addEventListener('change', e => {
    STATE.budgetCatModal.cuenta = e.target.value;
    STATE.budgetCatModal.page = 1;
    renderBudgetCategoryModalContent();
  });
  document.getElementById('budget-cat-filter-search')?.addEventListener('input', e => {
    STATE.budgetCatModal.search = e.target.value;
    STATE.budgetCatModal.page = 1;
    renderBudgetCategoryModalContent();
  });
  document.getElementById('budget-cat-clear-filters')?.addEventListener('click', () => {
    resetBudgetCategoryModalFilters();
    renderBudgetCategoryModalContent();
  });
  document.getElementById('budget-cat-pagination')?.addEventListener('click', e => {
    const btn = e.target.closest('[data-bcm-page]');
    if (!btn || btn.disabled) return;
    STATE.budgetCatModal.page = Number(btn.dataset.bcmPage);
    renderBudgetCategoryModalContent();
  });

  // -------- Metas (multi-meta) --------
  document.getElementById('btn-add-meta')?.addEventListener('click', () => openMetaModal(null));
  document.getElementById('metas-filter-estado')?.addEventListener('change', e => { STATE.metasFilters.estado = e.target.value; renderMetas(); });
  document.getElementById('metas-filter-tipo')?.addEventListener('change', e => { STATE.metasFilters.tipo = e.target.value; renderMetas(); });
  document.getElementById('metas-sort')?.addEventListener('change', e => { STATE.metasFilters.sort = e.target.value; renderMetas(); });
  document.getElementById('meta-modal-close')?.addEventListener('click', closeMetaModal);
  document.getElementById('meta-modal-cancel')?.addEventListener('click', closeMetaModal);
  document.getElementById('meta-modal-backdrop')?.addEventListener('click', e => { if (e.target.id === 'meta-modal-backdrop') closeMetaModal(); });
  document.getElementById('meta-modal-form')?.addEventListener('submit', withDoubleSubmitGuard(saveMetaFromModal));
  document.getElementById('meta-modal-cumplir')?.addEventListener('click', marcarMetaCumplida);
  document.getElementById('meta-modal-delete')?.addEventListener('click', deleteMetaFromModal);
  // Recalcular aporte sugerido al cambiar monto, fecha o tipo
  ['meta-form-monto','meta-form-fecha','meta-form-tipo','meta-form-valor-inicial'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', recalcAporteSugeridoModal);
    document.getElementById(id)?.addEventListener('change', recalcAporteSugeridoModal);
  });
  // Cuando cambia el tipo, refrescar lista de cuentas relevantes
  document.getElementById('meta-form-tipo')?.addEventListener('change', refreshCuentasModal);

  document.querySelectorAll('.kpi-card').forEach(card => {
    card.addEventListener('click', () => {
      const k = card.dataset.kpi;
      // Drill-down INLINE para ingresos/gastos: expande panel debajo del kpi-grid
      // sin cambiar de sección y SIN tocar STATE.filters. Cerrar (×) no deja
      // filtro residual en el dashboard.
      if (k === 'gastos' || k === 'ingresos') { toggleKpiDrill(k); return; }
      if (k === 'patrimonio') switchSection('accounts');
      // N2 — drill-down de KPIs antes inertes (Flujo del mes / Capacidad de Ahorro)
      else if (k === 'balance') {
        // Bug #20 del audit qa-tester 2026-05-23: el handler solo seteaba type='all'
        // pero NO limpiaba dateStart/dateEnd/category/account/revisado. Si el usuario
        // llegaba con filtros previos, la sección Transacciones quedaba con un set
        // mixto inesperado. Fix: limpiar todos los filtros (equivalente a "limpiar"
        // antes de cambiar de sección).
        STATE.filters.dateStart = null; STATE.filters.dateEnd = null;
        STATE.filters.category = 'all'; STATE.filters.subcategory = 'all';
        STATE.filters.account = 'all';
        STATE.filters.type = 'all'; STATE.filters.revisado = 'all';
        document.getElementById('filter-date-start').value = '';
        document.getElementById('filter-date-end').value = '';
        document.getElementById('filter-category').value = 'all';
        populateSubcategoryFilter();
        document.getElementById('filter-account').value = 'all';
        document.getElementById('filter-type').value = 'all';
        document.getElementById('filter-revisado').value = 'all';
        switchSection('transactions');
        applyFilters();
      }
      else if (k === 'ahorro') switchSection('budget');
    });
  });
  document.getElementById('kpi-modal-close')?.addEventListener('click', closeKpiDrill);

  // Bug #16 — modal de confirmación genérico (reemplaza los 7 confirm() nativos).
  document.getElementById('confirm-modal-close')?.addEventListener('click', () => _closeConfirmModal(false));
  document.getElementById('confirm-modal-cancel')?.addEventListener('click', () => _closeConfirmModal(false));
  document.getElementById('confirm-modal-confirm')?.addEventListener('click', () => _closeConfirmModal(true));
  document.getElementById('confirm-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'confirm-modal-backdrop') _closeConfirmModal(false);
  });
  // Click en backdrop (fuera del modal) también cierra.
  document.getElementById('kpi-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'kpi-modal-backdrop') closeKpiDrill();
  });

  // Stacking de modales: garantiza que un modal abierto sobre otro quede al
  // frente (ver initModalStacking + bloque de comentario en styles.css .modal-backdrop).
  initModalStacking();

  // Escape cierra SOLO el modal de arriba (top-most), no todos a la vez:
  // así, con dos modales apilados (ej. cuenta-modal -> deuda-modal), la
  // primera Escape cierra deuda-modal y deja cuenta-modal visible debajo;
  // la segunda Escape cierra cuenta-modal. Si no hay forma de identificar el
  // modal de arriba se cae al cierre masivo de respaldo.
  const closeAllModals = () => {
    closeEditModal(); closeCompraModal(); closeExecuteModal(); closeRecurrentesModal();
    closeFondoModal(); closeAporteModal(); closeEjecutarFondoModal(); closeObligacionModal();
    closeQuincenaModal(); closeDiaModal(); closeMetaModal(); closeCuentaModal();
    closeSaldarModal(); closeRegistrarDeudaModal(); closeRegistrarPrestamoModal();
    closeDeleteTxModal();
    const asoc = document.getElementById('asociar-modal-backdrop'); if (asoc) asoc.hidden = true;
    closeAsociarMultiModal();
    const budg = document.getElementById('budget-cat-modal-backdrop'); if (budg) budg.hidden = true;
  };
  // Mapa backdropId -> función de cierre dedicada (preserva limpieza de STATE).
  const MODAL_CLOSERS = {
    'tx-modal-backdrop': closeEditModal,
    'compra-modal-backdrop': closeCompraModal,
    'execute-modal-backdrop': closeExecuteModal,
    'recurrentes-modal-backdrop': closeRecurrentesModal,
    'fondo-modal-backdrop': closeFondoModal,
    'aporte-modal-backdrop': closeAporteModal,
    'aporte-compra-modal-backdrop': closeAporteCompraModal,
    'asignar-saldo-modal-backdrop': closeAsignarSaldoModal,
    'ejecutar-fondo-modal-backdrop': closeEjecutarFondoModal,
    'obligacion-modal-backdrop': closeObligacionModal,
    'quincena-modal-backdrop': closeQuincenaModal,
    'dia-modal-backdrop': closeDiaModal,
    'meta-modal-backdrop': closeMetaModal,
    'cuenta-modal-backdrop': closeCuentaModal,
    'cuenta-edit-modal-backdrop': closeCuentaEditModal,
    'saldar-modal-backdrop': closeSaldarModal,
    'deuda-modal-backdrop': closeRegistrarDeudaModal,
    'abono-modal-backdrop': closeAbonoDeudaModal,
    'prestamo-modal-backdrop': closeRegistrarPrestamoModal,
    'delete-tx-modal-backdrop': closeDeleteTxModal,
    'asociar-modal-backdrop': bd => { const el = document.getElementById('asociar-modal-backdrop'); if (el) el.hidden = true; },
    'asociar-multi-modal-backdrop': closeAsociarMultiModal,
    // Sesión 2026-05-26 §23 — nuevos modales del módulo Compras.
    'compra-disambig-modal-backdrop': closeCompraDisambigModal,
    'link-compra-modal-backdrop': closeLinkCompraModal,
    'liquidar-amort-modal-backdrop': closeLiquidarAmortizacionModal,
    'budget-cat-modal-backdrop': bd => { const el = document.getElementById('budget-cat-modal-backdrop'); if (el) el.hidden = true; },
    'kpi-modal-backdrop': closeKpiDrill,
    'confirm-modal-backdrop': () => _closeConfirmModal(false),  // Bug #16
    // Feature 9 (§26 sesión 2026-05-28)
    'vincular-rec-modal-backdrop': closeVincularRecurrenteModal,
  };
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    const top = getTopModalBackdrop();
    if (top && MODAL_CLOSERS[top.id]) {
      MODAL_CLOSERS[top.id](top);
    } else {
      closeAllModals();
    }
  });

  // -------- Compras planeadas --------
  // §23: el botón "+ Agregar" ahora abre el disambiguation modal (3 modos).
  document.getElementById('btn-add-compra')?.addEventListener('click', openCompraDisambigModal);
  document.getElementById('compras-filter-estado')?.addEventListener('change', e => { STATE.comprasFilters.estado = e.target.value; renderCompras(); });
  document.getElementById('compras-filter-prioridad')?.addEventListener('change', e => { STATE.comprasFilters.prioridad = e.target.value; renderCompras(); });
  document.getElementById('compras-sort')?.addEventListener('change', e => { STATE.comprasFilters.sort = e.target.value; renderCompras(); });
  document.getElementById('compra-modal-close')?.addEventListener('click', closeCompraModal);
  document.getElementById('compra-modal-cancel')?.addEventListener('click', closeCompraModal);
  document.getElementById('compra-modal-backdrop')?.addEventListener('click', e => { if (e.target.id === 'compra-modal-backdrop') closeCompraModal(); });
  document.getElementById('compra-modal-form')?.addEventListener('submit', withDoubleSubmitGuard(saveCompraModal));
  document.getElementById('compra-modal-delete')?.addEventListener('click', deleteCompra);
  document.getElementById('compra-modal-execute')?.addEventListener('click', openExecuteModal);
  // §23: botón "Liquidar amortización" dentro del modal de edición (inserción dinámica).
  document.getElementById('compra-modal-meta')?.addEventListener('click', e => {
    const btn = e.target.closest && e.target.closest('#compra-modal-liquidar-amort');
    if (!btn) return;
    const id = document.getElementById('compra-modal-form').id.value;
    if (id) {
      closeCompraModal();
      openLiquidarAmortizacionModal(id);
    }
  });
  // Execute modal
  document.getElementById('execute-modal-close')?.addEventListener('click', closeExecuteModal);
  document.getElementById('execute-modal-cancel')?.addEventListener('click', closeExecuteModal);
  document.getElementById('execute-modal-backdrop')?.addEventListener('click', e => { if (e.target.id === 'execute-modal-backdrop') closeExecuteModal(); });
  document.getElementById('execute-modal-form')?.addEventListener('submit', withDoubleSubmitGuard(confirmExecuteCompra));

  // -------- §23: Compra Disambiguation + Link + Liquidate --------
  document.getElementById('compra-disambig-close')?.addEventListener('click', closeCompraDisambigModal);
  document.getElementById('compra-disambig-cancel')?.addEventListener('click', closeCompraDisambigModal);
  document.getElementById('compra-disambig-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'compra-disambig-modal-backdrop') closeCompraDisambigModal();
  });
  document.querySelectorAll('.compra-disambig-opt').forEach(btn => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode;
      closeCompraDisambigModal();
      if (mode === 'wishlist_pre') {
        openCompraModal(null);
      } else if (mode === 'wishlist_externa' || mode === 'amortizacion_tc') {
        openLinkCompraModal(mode);
      }
    });
  });
  // Link compra modal
  document.getElementById('link-compra-modal-close')?.addEventListener('click', closeLinkCompraModal);
  document.getElementById('link-compra-modal-cancel')?.addEventListener('click', closeLinkCompraModal);
  document.getElementById('link-compra-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'link-compra-modal-backdrop') closeLinkCompraModal();
  });
  document.getElementById('link-compra-modal-form')?.addEventListener('submit', withDoubleSubmitGuard(submitLinkCompraModal));
  // Search dentro del list
  document.getElementById('link-compra-modal-form')?.querySelector('input[name="busqueda"]')?.addEventListener('input', e => {
    const mode = document.getElementById('link-compra-modal-form').mode.value;
    renderLinkCompraMovList(mode, e.target.value);
  });
  // Liquidar amortizacion modal
  document.getElementById('liquidar-amort-modal-close')?.addEventListener('click', closeLiquidarAmortizacionModal);
  document.getElementById('liquidar-amort-modal-cancel')?.addEventListener('click', closeLiquidarAmortizacionModal);
  document.getElementById('liquidar-amort-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'liquidar-amort-modal-backdrop') closeLiquidarAmortizacionModal();
  });
  document.getElementById('liquidar-amort-modal-form')?.addEventListener('submit', withDoubleSubmitGuard(submitLiquidarAmortizacionModal));

  // -------- Plan financiero --------
  document.getElementById('plan-horizon-tabs')?.addEventListener('click', e => {
    if (e.target.tagName !== 'BUTTON') return;
    document.querySelectorAll('#plan-horizon-tabs button').forEach(b => b.classList.remove('active'));
    e.target.classList.add('active');
    STATE.planHorizonteDias = parseInt(e.target.dataset.h, 10) || 60;
    renderPlan();
  });
  document.getElementById('btn-edit-recurrentes')?.addEventListener('click', openRecurrentesModal);
  document.getElementById('recurrentes-modal-close')?.addEventListener('click', closeRecurrentesModal);

  // -------- Navegación del calendario de obligaciones --------
  const navCal = (deltaMeses) => {
    if (!STATE.calMesActual) {
      const h = new Date();
      STATE.calMesActual = new Date(h.getFullYear(), h.getMonth(), 1);
    }
    if (deltaMeses === 0) {
      const h = new Date();
      STATE.calMesActual = new Date(h.getFullYear(), h.getMonth(), 1);
    } else {
      STATE.calMesActual = new Date(
        STATE.calMesActual.getFullYear(),
        STATE.calMesActual.getMonth() + deltaMeses,
        1
      );
    }
    // Re-renderizar con datos cacheados (no recomputa el motor del Plan).
    if (STATE.calData) {
      renderCalendarioObligaciones(
        STATE.calData.eventos, STATE.calData.obligaciones,
        STATE.calData.sim,     STATE.calData.sugs
      );
    }
  };
  document.getElementById('cal-prev')?.addEventListener('click', () => navCal(-1));
  document.getElementById('cal-next')?.addEventListener('click', () => navCal(+1));
  document.getElementById('cal-hoy')?.addEventListener('click', () => navCal(0));
  document.getElementById('recurrentes-modal-backdrop')?.addEventListener('click', e => { if (e.target.id === 'recurrentes-modal-backdrop') closeRecurrentesModal(); });
  document.getElementById('recurrentes-form')?.addEventListener('submit', saveRecurrenteForm);
  document.getElementById('recurrentes-form-clear')?.addEventListener('click', resetRecurrentesForm);

  // -------- Fondos --------
  document.getElementById('btn-add-fondo')?.addEventListener('click', () => openFondoModal(null));
  document.getElementById('fondos-filter-estado')?.addEventListener('change', e => { STATE.fondosFilters.estado = e.target.value; renderFondos(); });
  document.getElementById('fondos-sort')?.addEventListener('change', e => { STATE.fondosFilters.sort = e.target.value; renderFondos(); });
  document.getElementById('fondo-modal-close')?.addEventListener('click', closeFondoModal);
  document.getElementById('fondo-modal-cancel')?.addEventListener('click', closeFondoModal);
  document.getElementById('fondo-modal-backdrop')?.addEventListener('click', e => { if (e.target.id === 'fondo-modal-backdrop') closeFondoModal(); });
  document.getElementById('fondo-modal-form')?.addEventListener('submit', withDoubleSubmitGuard(saveFondoModal));
  document.getElementById('fondo-modal-delete')?.addEventListener('click', deleteFondo);
  document.getElementById('fondo-modal-aportar')?.addEventListener('click', openAporteModal);

  // Modal CREAR / EDITAR cuenta (Fase 3 — CRUD de cuentas).
  document.getElementById('cuenta-edit-modal-close')?.addEventListener('click', closeCuentaEditModal);
  document.getElementById('cuenta-edit-cancel')?.addEventListener('click', closeCuentaEditModal);
  document.getElementById('cuenta-edit-modal-backdrop')?.addEventListener('click', e => { if (e.target.id === 'cuenta-edit-modal-backdrop') closeCuentaEditModal(); });
  document.getElementById('cuenta-edit-form')?.addEventListener('submit', withDoubleSubmitGuard(saveCuentaEditModal));
  document.getElementById('cuenta-edit-delete')?.addEventListener('click', deleteCuentaEdit);
  document.getElementById('cuenta-edit-reactivar')?.addEventListener('click', reactivarCuentaEdit);
  document.getElementById('fondo-modal-ejecutar')?.addEventListener('click', openEjecutarFondoModal);
  // Aporte
  document.getElementById('aporte-modal-close')?.addEventListener('click', closeAporteModal);
  document.getElementById('aporte-modal-cancel')?.addEventListener('click', closeAporteModal);
  document.getElementById('aporte-modal-backdrop')?.addEventListener('click', e => { if (e.target.id === 'aporte-modal-backdrop') closeAporteModal(); });
  document.getElementById('aporte-modal-form')?.addEventListener('submit', withDoubleSubmitGuard(confirmAporte));
  document.getElementById('compra-modal-aportar')?.addEventListener('click', openAporteCompraModal);
  document.getElementById('aporte-compra-modal-close')?.addEventListener('click', closeAporteCompraModal);
  document.getElementById('aporte-compra-modal-cancel')?.addEventListener('click', closeAporteCompraModal);
  document.getElementById('aporte-compra-modal-backdrop')?.addEventListener('click', e => { if (e.target.id === 'aporte-compra-modal-backdrop') closeAporteCompraModal(); });
  document.getElementById('aporte-compra-modal-form')?.addEventListener('submit', withDoubleSubmitGuard(confirmAporteCompra));

  // Asignar saldo libre a compras planeadas.
  document.getElementById('btn-asignar-saldo')?.addEventListener('click', openAsignarSaldoModal);
  document.getElementById('asignar-saldo-modal-close')?.addEventListener('click', closeAsignarSaldoModal);
  document.getElementById('asignar-saldo-modal-cancel')?.addEventListener('click', closeAsignarSaldoModal);
  document.getElementById('asignar-saldo-modal-backdrop')?.addEventListener('click', e => { if (e.target.id === 'asignar-saldo-modal-backdrop') closeAsignarSaldoModal(); });
  document.getElementById('asignar-saldo-modal-confirm')?.addEventListener('click', confirmAsignarSaldo);
  // Ejecutar
  document.getElementById('ejecutar-fondo-modal-close')?.addEventListener('click', closeEjecutarFondoModal);
  document.getElementById('ejecutar-fondo-modal-cancel')?.addEventListener('click', closeEjecutarFondoModal);
  document.getElementById('ejecutar-fondo-modal-backdrop')?.addEventListener('click', e => { if (e.target.id === 'ejecutar-fondo-modal-backdrop') closeEjecutarFondoModal(); });
  document.getElementById('ejecutar-fondo-modal-form')?.addEventListener('submit', confirmEjecutarFondo);

  // -------- Quincenas --------
  document.getElementById('quincena-modal-close')?.addEventListener('click', closeQuincenaModal);
  document.getElementById('quincena-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'quincena-modal-backdrop') closeQuincenaModal();
  });

  // -------- Día del calendario --------
  document.getElementById('dia-modal-close')?.addEventListener('click', closeDiaModal);
  document.getElementById('dia-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'dia-modal-backdrop') closeDiaModal();
  });

  // -------- Vincular recurrente (feature 9) --------
  document.getElementById('vincular-rec-modal-close')?.addEventListener('click', closeVincularRecurrenteModal);
  document.getElementById('vincular-rec-cancel')?.addEventListener('click', closeVincularRecurrenteModal);
  document.getElementById('vincular-rec-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'vincular-rec-modal-backdrop') closeVincularRecurrenteModal();
  });
  document.getElementById('vincular-rec-confirm')?.addEventListener('click', confirmarVincularRecurrente);

  // -------- Obligaciones --------
  document.getElementById('obligacion-modal-close')?.addEventListener('click', closeObligacionModal);
  document.getElementById('obligacion-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'obligacion-modal-backdrop') closeObligacionModal();
  });
  document.getElementById('obligacion-btn-pagar')?.addEventListener('click', obligacionConfirmarPagoCompleto);
  document.getElementById('obligacion-btn-parcial')?.addEventListener('click', obligacionMostrarParcial);
  document.getElementById('obligacion-parcial-cancelar')?.addEventListener('click', () => {
    document.getElementById('obligacion-parcial-form').hidden = true;
  });
  document.getElementById('obligacion-parcial-confirmar')?.addEventListener('click', obligacionConfirmarParcial);
  document.getElementById('obligacion-btn-aplazar')?.addEventListener('click', obligacionMostrarAplazar);
  document.getElementById('obligacion-aplazar-cancelar')?.addEventListener('click', () => {
    document.getElementById('obligacion-aplazar-form').hidden = true;
  });
  document.getElementById('obligacion-aplazar-confirmar')?.addEventListener('click', obligacionConfirmarAplazar);
  document.getElementById('obligacion-btn-cancelar')?.addEventListener('click', obligacionConfirmarCancelar);
  document.getElementById('obligacion-btn-volver-pendiente')?.addEventListener('click', obligacionVolverPendiente);
  // Ejecutar pago TC (sub-form con monto + cuenta editables)
  document.getElementById('obligacion-btn-ejecutar-tc')?.addEventListener('click', obligacionMostrarEjecutarTC);
  document.getElementById('obligacion-tc-cancelar')?.addEventListener('click', obligacionCancelarEjecutarTC);
  document.getElementById('obligacion-tc-confirmar')?.addEventListener('click', obligacionConfirmarEjecutarTC);

  // -------- Modal de detalle de cuenta + Reconciliar --------
  document.getElementById('cuenta-modal-close')?.addEventListener('click', closeCuentaModal);
  document.getElementById('cuenta-modal-backdrop')?.addEventListener('click', e => {
    if (e.target.id === 'cuenta-modal-backdrop') closeCuentaModal();
  });
  document.getElementById('reconciliar-cancelar')?.addEventListener('click', cancelarReconciliar);
  document.getElementById('reconciliar-confirmar')?.addEventListener('click', confirmarReconciliar);
}

// =============================================================================
// Routing por hash — cada pestaña tiene su propia URL (#overview, #compras, …)
// para que los botones Atrás/Adelante del navegador y los bookmarks funcionen.
// Hash (no History API) porque el dashboard es estático en CF Pages: un refresh
// en /compras daría 404 sin un _redirects de SPA fallback; con hash el server
// solo ve "/" y el cliente resuelve la sección. Single source of truth = hash.
// =============================================================================
const NAV_SECTIONS = ['overview', 'transactions', 'accounts', 'cards', 'budget', 'savings', 'compras', 'plan', 'fondos', 'alerts'];

function sectionFromHash() {
  const h = (location.hash || '').replace(/^#\/?/, '').trim();
  return NAV_SECTIONS.includes(h) ? h : 'overview';
}

// Punto único de navegación: cambia el hash y deja que 'hashchange' dispare el
// switchSection. Si el hash ya es el mismo (re-click en la pestaña activa),
// hashchange no se dispara → forzamos el switch directo.
function navigateToSection(sec) {
  if (!NAV_SECTIONS.includes(sec)) sec = 'overview';
  const targetHash = '#' + sec;
  if (location.hash === targetHash) {
    switchSection(sec);
  } else {
    location.hash = targetHash;
  }
}

function switchSection(sec) {
  document.querySelectorAll('.nav-item').forEach(a => {
    const on = a.dataset.section === sec;
    a.classList.toggle('active', on);
    if (on) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
  const target = document.getElementById('section-' + sec);
  if (target) target.classList.add('active');
  // Marcar la sección activa en el body para que el CSS pueda esconder
  // filtros globales y el month-picker en secciones donde no aplican.
  document.body.dataset.section = sec;
  // Si la sección no soporta filtros, cerrar el panel si estuviera abierto.
  const filtersBar = document.getElementById('filters-bar');
  if (filtersBar && !['overview', 'transactions'].includes(sec)) filtersBar.hidden = true;
  const titles = {
    overview: 'Resumen Financiero',
    transactions: 'Transacciones',
    accounts: 'Cuentas y Saldos',
    cards: 'Tarjetas de Crédito',
    budget: 'Presupuestos',
    savings: 'Metas de Ahorro',
    compras: 'Compras planeadas',
    plan: 'Plan financiero',
    fondos: 'Fondos (sinking funds)',
    alerts: 'Sugerencias y Alertas',
  };
  document.getElementById('section-title').textContent = titles[sec] || 'Dashboard';
  // Topbar hint contextual por sección (Quick Win #5). Antes siempre decía
  // "Así van tus finanzas el día de hoy" — confuso en Plan/Fondos/Compras.
  const hints = {
    overview: 'Así van tus finanzas el día de hoy',
    transactions: 'Todo el historial filtrable',
    accounts: 'Saldos por cuenta y patrimonio neto',
    cards: 'Tarjetas, cupos y próximos cortes',
    budget: 'Presupuestos por categoría del mes',
    savings: 'Objetivos en curso',
    compras: 'Wishlist y ejecución',
    plan: `Proyección a ${STATE.planHorizonteDias || 60} días`,
    fondos: 'Sinking funds activos',
    alerts: 'Sugerencias accionables',
  };
  const hintEl = document.getElementById('topbar-hint');
  if (hintEl) hintEl.textContent = hints[sec] || hints.overview;
  if (sec === 'accounts') setTimeout(renderAccounts, 50);
  if (sec === 'cards') setTimeout(renderCards, 50);
  if (sec === 'compras') setTimeout(renderCompras, 50);
  if (sec === 'plan') setTimeout(renderPlan, 50);
  if (sec === 'fondos') setTimeout(renderFondos, 50);
}

// Bug #4 del audit qa-tester 2026-05-23: ambas funciones eran append-only —
// cada vez que refreshTrasCuentaCRUD las llamaba (tras crear/editar/desactivar
// una cuenta), las opciones se DUPLICABAN en el dropdown. Lo mismo aplica a
// populateCategoryFilters (latente porque hoy solo se llama 1× al init, pero
// si en futuro lo llamamos tras agregar categoría, mismo problema).
// Fix: resetear innerHTML a la opción "Todas" antes de poblar.
function populateAccountFilters() {
  const sel = document.getElementById('filter-account');
  if (!sel) return;
  sel.innerHTML = '<option value="all">Todas</option>';
  CUENTAS.filter(c => !c.asociada_a).forEach(c => {
    const opt = document.createElement('option'); opt.value = c.id; opt.textContent = c.short;
    sel.appendChild(opt);
  });
}
function populateCategoryFilters() {
  const sel = document.getElementById('filter-category');
  if (!sel) return;
  sel.innerHTML = '<option value="all">Todas</option>';
  Object.keys(CATEGORIAS).forEach(c => {
    const opt = document.createElement('option'); opt.value = c; opt.textContent = `${CATEGORIAS[c].icon} ${capitalize(c)}`;
    sel.appendChild(opt);
  });
  populateSubcategoryFilter();
}

// Si filter-category es 'all', listar todas las subs agrupadas por cat
// (optgroup). Si es una cat específica, listar solo las subs de esa cat.
// Reset del valor a 'all' cuando la cat cambia (la sub anterior puede no
// existir en la nueva cat).
function populateSubcategoryFilter() {
  const sel = document.getElementById('filter-subcategory');
  if (!sel) return;
  const cat = STATE.filters.category;
  sel.innerHTML = '<option value="all">Todas</option>';
  if (cat === 'all') {
    Object.keys(CATEGORIAS).forEach(c => {
      const subs = (CATEGORIAS[c] && CATEGORIAS[c].subs) || [];
      if (!subs.length) return;
      const group = document.createElement('optgroup');
      group.label = `${CATEGORIAS[c].icon} ${capitalize(c)}`;
      subs.forEach(s => {
        const opt = document.createElement('option');
        opt.value = s; opt.textContent = s.replace(/_/g, ' ');
        group.appendChild(opt);
      });
      sel.appendChild(group);
    });
  } else {
    const subs = (CATEGORIAS[cat] && CATEGORIAS[cat].subs) || [];
    subs.forEach(s => {
      const opt = document.createElement('option');
      opt.value = s; opt.textContent = s.replace(/_/g, ' ');
      sel.appendChild(opt);
    });
  }
  // Preservar la selección actual si la sub sigue existiendo
  const valid = Array.from(sel.querySelectorAll('option')).some(o => o.value === STATE.filters.subcategory);
  sel.value = valid ? STATE.filters.subcategory : 'all';
  if (!valid) STATE.filters.subcategory = 'all';
}

function populateMonthSelector() {
  const sel = document.getElementById('month-select');
  const months = new Set();
  STATE.movimientos.forEach(t => months.add(ymKey(t.fecha)));
  const arr = [...months].sort().reverse();
  sel.innerHTML = `<option value="all">Todo el periodo</option><option value="current">Mes actual</option>`;
  const meses = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
  arr.forEach(ym => {
    const [y, m] = ym.split('-').map(Number);
    const opt = document.createElement('option');
    opt.value = ym; opt.textContent = `${meses[m - 1]} ${y}`;
    sel.appendChild(opt);
  });
  sel.value = STATE.filters.month;
}

function showLoading(on) {
  const el = document.getElementById('loading-overlay');
  if (!el) return;
  if (on) { el.classList.remove('hidden'); el.style.display = 'flex'; }
  else { el.classList.add('hidden'); setTimeout(() => el.style.display = 'none', 350); }
}

function setLastUpdate() {
  // Hora local de Bogotá vía Intl.DateTimeFormat — análogo al fix de wizard_engine.nowBogota.
  // Antes usaba new Date().getHours/getMinutes (TZ del navegador), inconsistente si viajás.
  const parts = new Intl.DateTimeFormat('es-CO', {
    timeZone: 'America/Bogota',
    day: '2-digit', month: 'short',
    hour: '2-digit', minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const g = (t) => (parts.find(p => p.type === t) || {}).value || '';
  const t = `${parseInt(g('day'), 10)} ${g('month').replace('.', '')}, ${g('hour')}:${g('minute')}`;
  const el = document.getElementById('last-update');
  if (el) el.textContent = `Última: ${t}`;
}

let toastTimer;
// level: 'info' (default) | 'warn' | 'error'. Error/warn quedan visibles más
// tiempo (6s/5s) y con color propio porque comunican fallas que el usuario
// debe leer antes de que se vayan; success/info se quedan 3.5s.
function toast(msg, level) {
  const el = document.getElementById('toast');
  // M5 — toast de éxito incluye un SVG check que se "dibuja" en 450ms.
  // Solo se aplica al toast neutral (success); warn/error mantienen estilo plano.
  el.classList.remove('toast--warn', 'toast--error', 'toast--with-check');
  const isSuccess = !level || level === 'success';
  if (isSuccess) {
    el.innerHTML = '<svg class="toast-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4 4 10-10"/></svg>' +
      '<span></span>';
    el.querySelector('span').textContent = msg;
    el.classList.add('toast--with-check');
  } else {
    el.textContent = msg;
    if (level === 'warn')  el.classList.add('toast--warn');
    if (level === 'error') el.classList.add('toast--error');
  }
  el.hidden = false;
  clearTimeout(toastTimer);
  const dur = level === 'error' ? 6000 : (level === 'warn' ? 5000 : 3500);
  toastTimer = setTimeout(() => { el.hidden = true; }, dur);
}

function hexA(hex, alpha) {
  const m = hex.replace('#', '');
  const bigint = parseInt(m.length === 3 ? m.split('').map(c => c + c).join('') : m, 16);
  const r = (bigint >> 16) & 255, g = (bigint >> 8) & 255, b = bigint & 255;
  return `rgba(${r},${g},${b},${alpha})`;
}

// =============================================================================
// STACKING DE MODALES — fix bug modal-sobre-modal (2026-05-20)
// =============================================================================
// Problema: todos los .modal-backdrop comparten z-index BASE 200 (styles.css).
// Cuando se abre un modal mientras OTRO ya está visible (ej. cuenta-modal ->
// "Registrar deuda nueva" -> deuda-modal), con z-index empatado ganaba el que
// estaba más abajo en el DOM, no el que el usuario acababa de invocar. Como
// deuda/saldar/asociar-modal están ANTES en index.html que cuenta-modal, el
// modal nuevo aparecía DETRÁS del de abajo: el usuario no veía el formulario.
//
// Fix: un MutationObserver global vigila el atributo `hidden` de TODOS los
// .modal-backdrop. Cada vez que uno pasa de oculto a visible se le asigna
// inline z-index = MODAL_Z_BASE + (nº de modales ya abiertos antes que él),
// garantizando que el ÚLTIMO en abrirse quede al frente. Al ocultarse se le
// limpia el z-index inline (vuelve al base 200 del CSS).
//
// Ventajas de este approach vs hardcodear capas:
//  - Cero cambios en las ~16 funciones open*/close* existentes.
//  - No requiere clasificar cada modal como "primario" o "secundario":
//    el secundario es, por definición, el que se abre después.
//  - Cualquier modal NUEVO queda cubierto automáticamente con solo tener la
//    clase .modal-backdrop y mostrarse/ocultarse vía el atributo `hidden`.
//  - Soporta N niveles de anidación (no solo 2).
//
// NO bloquea scroll del body: los .modal-backdrop son position:fixed inset:0
// y cubren toda la pantalla — no hay scroll-lock que restaurar.
// =============================================================================
const MODAL_Z_BASE = 200;

// Devuelve los backdrops de modal actualmente visibles, ordenados de abajo
// (menor z-index) hacia arriba (mayor). Útil para tests y para el handler de
// Escape (cerrar solo el modal de arriba).
function getOpenModalBackdrops() {
  return Array.from(document.querySelectorAll('.modal-backdrop'))
    .filter(bd => !bd.hidden)
    .sort((a, b) => {
      const za = parseInt(a.style.zIndex, 10) || MODAL_Z_BASE;
      const zb = parseInt(b.style.zIndex, 10) || MODAL_Z_BASE;
      return za - zb;
    });
}

// El backdrop visible que está más al frente (mayor z-index), o null.
function getTopModalBackdrop() {
  const open = getOpenModalBackdrops();
  return open.length ? open[open.length - 1] : null;
}

function initModalStacking() {
  const backdrops = Array.from(document.querySelectorAll('.modal-backdrop'));
  if (!backdrops.length) return;

  const restack = (target) => {
    if (target.hidden) {
      // Se cerró: limpiar z-index inline -> vuelve al base 200 del CSS.
      target.style.removeProperty('z-index');
      return;
    }
    // Se abrió (o reapareció): cuántos OTROS modales están visibles ya.
    const yaAbiertos = backdrops.filter(bd => bd !== target && !bd.hidden).length;
    target.style.zIndex = String(MODAL_Z_BASE + yaAbiertos);
    // Replay de la animación de apertura (fade-in + scale + blur). CSS
    // animations no se repiten al cambiar display:none→flex; sin esto, solo
    // el primer open animaría. Forzamos reflow para reiniciar.
    const modal = target.querySelector('.modal');
    [target, modal].filter(Boolean).forEach(el => {
      el.style.animation = 'none';
      // eslint-disable-next-line no-unused-expressions
      el.offsetHeight;  // trigger reflow
      el.style.animation = '';
    });
  };

  const obs = new MutationObserver(muts => {
    for (const m of muts) {
      if (m.attributeName === 'hidden') restack(m.target);
    }
  });
  backdrops.forEach(bd => {
    obs.observe(bd, { attributes: true, attributeFilter: ['hidden'] });
    // Estado inicial: si algún modal ya estuviera visible al cargar, normalizar.
    if (!bd.hidden) restack(bd);
  });
}
