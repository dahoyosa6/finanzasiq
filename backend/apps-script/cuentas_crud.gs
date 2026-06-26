/**
 * cuentas_crud.gs — CRUD de cuentas bancarias y tarjetas.
 *
 * Fuente de verdad: la pestana `Cuentas` del Sheet. Resuelve el anti-pattern
 * historico (DISENO_v2 #66) donde el catalogo vivia hardcodeado en app.js y en
 * el Code node del bot. Ahora el dashboard carga las cuentas en runtime via el
 * endpoint `list_cuentas`, y este archivo expone el CRUD.
 *
 * Convencion de "eliminar": NO se borra la fila; se pone `activo = FALSE`. El
 * historial de movimientos de esa cuenta se conserva intacto y es reversible.
 *
 * Mapeo catalogo (app.js#CUENTAS / bot) <-> columnas del Sheet:
 *   catalogo.id           <->  Sheet.cuenta_id
 *   catalogo.fecha_corte  <->  Sheet.fecha_corte_saldo
 *   el resto de los campos comparten nombre.
 *
 * Depende de helpers globales de config_dashboard.gs: toNumber(), jsonOut().
 */

const CUENTAS_HEADERS = [
  'cuenta_id', 'banco', 'tipo', 'naturaleza', 'last_4', 'activo',
  'saldo_inicial', 'fecha_corte_saldo', 'dia_corte', 'dia_pago',
  'tasa_anual', 'tipo_capitalizacion', 'notas',
  'limite', 'color', 'short', 'asociada_a',
];

const CUENTAS_NATURALEZAS = ['activo', 'pasivo'];

/**
 * Garantiza que la pestana `Cuentas` exista y tenga las 17 columnas. Si la
 * pestana existe con un subconjunto de headers (estado legacy de 13 columnas),
 * agrega las que falten al final SIN tocar los datos existentes.
 */
function ensureCuentasSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName('Cuentas');
  if (!sheet) {
    sheet = ss.insertSheet('Cuentas');
    sheet.getRange(1, 1, 1, CUENTAS_HEADERS.length).setValues([CUENTAS_HEADERS]);
    sheet.getRange(1, 1, 1, CUENTAS_HEADERS.length).setFontWeight('bold').setBackground('#f3f3f3');
    sheet.setFrozenRows(1);
    return sheet;
  }
  const lastCol = Math.max(sheet.getLastColumn(), 1);
  const current = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
  const missing = CUENTAS_HEADERS.filter(h => current.indexOf(h) === -1);
  if (missing.length) {
    sheet.getRange(1, lastCol + 1, 1, missing.length).setValues([missing]);
    sheet.getRange(1, 1, 1, lastCol + missing.length).setFontWeight('bold').setBackground('#f3f3f3');
  }
  return sheet;
}

/** Mapa header -> indice 0-based, leido de la fila 1 del sheet. */
function _cuentasColMap(sheet) {
  const lastCol = sheet.getLastColumn();
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
  const map = {};
  headers.forEach((h, i) => { map[h] = i; });
  return map;
}

function _cuentaBool(v) {
  if (v === true) return true;
  if (v === false) return false;
  const s = String(v).trim().toLowerCase();
  return s === 'true' || s === 'verdadero' || s === '1' || s === 'si' || s === 'sí';
}

function _cuentaYmd(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'America/Bogota', 'yyyy-MM-dd');
  return String(v || '').trim();
}

function _cuentaDia(v) {
  if (v === '' || v == null) return '';
  const n = parseInt(v, 10);
  return (n >= 1 && n <= 31) ? n : '';
}

/**
 * Lee la pestana `Cuentas` y devuelve objetos con la forma del catalogo en
 * memoria (clave `id`, no `cuenta_id`; `fecha_corte`, no `fecha_corte_saldo`).
 * Es lo que consumen el dashboard (loadCuentas) y el bot (calc_saldo).
 */
function readCuentas() {
  const sheet = ensureCuentasSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const colMap = _cuentasColMap(sheet);
  const data = sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).getValues();
  const out = [];
  for (let r = 0; r < data.length; r++) {
    const row = data[r];
    const get = (h) => (colMap[h] != null ? row[colMap[h]] : '');
    const id = String(get('cuenta_id') || '').trim();
    if (!id) continue;
    out.push({
      id: id,
      cuenta_id: id,   // alias: consumidores que esperan el nombre de columna del Sheet
      banco: String(get('banco') || ''),
      tipo: String(get('tipo') || ''),
      naturaleza: String(get('naturaleza') || 'activo') === 'pasivo' ? 'pasivo' : 'activo',
      last_4: String(get('last_4') || ''),
      activo: _cuentaBool(get('activo')),
      saldo_inicial: toNumber(get('saldo_inicial')),
      fecha_corte: _cuentaYmd(get('fecha_corte_saldo')),
      dia_corte: _cuentaDia(get('dia_corte')),
      dia_pago: _cuentaDia(get('dia_pago')),
      tasa_anual: toNumber(get('tasa_anual')),
      tipo_capitalizacion: String(get('tipo_capitalizacion') || ''),
      notas: String(get('notas') || ''),
      limite: toNumber(get('limite')),
      color: String(get('color') || ''),
      short: String(get('short') || ''),
      asociada_a: String(get('asociada_a') || ''),
    });
  }
  return out;
}

/** Convierte un objeto catalogo {id, fecha_corte, ...} a una fila en orden CUENTAS_HEADERS. */
function _cuentaToRow(c) {
  const naturaleza = (c.naturaleza === 'pasivo') ? 'pasivo' : 'activo';
  const valByHeader = {
    cuenta_id:           String(c.id || c.cuenta_id || '').trim(),
    banco:               String(c.banco || '').slice(0, 80),
    tipo:                String(c.tipo || '').slice(0, 40),
    naturaleza:          naturaleza,
    last_4:              String(c.last_4 || '').slice(0, 8),
    activo:              (c.activo === false) ? 'FALSE' : 'TRUE',
    saldo_inicial:       toNumber(c.saldo_inicial),
    fecha_corte_saldo:   _cuentaYmd(c.fecha_corte || c.fecha_corte_saldo),
    dia_corte:           _cuentaDia(c.dia_corte),
    dia_pago:            _cuentaDia(c.dia_pago),
    tasa_anual:          toNumber(c.tasa_anual),
    tipo_capitalizacion: String(c.tipo_capitalizacion || ''),
    notas:               String(c.notas || ''),
    limite:              toNumber(c.limite),
    color:               String(c.color || '#94a3b8'),
    short:               String(c.short || c.id || c.cuenta_id || '').slice(0, 40),
    asociada_a:          String(c.asociada_a || ''),
  };
  return CUENTAS_HEADERS.map(h => (h in valByHeader ? valByHeader[h] : ''));
}

/** Crea una cuenta nueva. `c` viene con forma de catalogo. Rechaza id duplicado. */
function addCuenta(c) {
  c = c || {};
  const id = String(c.id || c.cuenta_id || '').trim();
  if (!id) throw new Error('cuenta_id es obligatorio');
  if (!/^[a-z0-9_]+$/.test(id)) {
    throw new Error('cuenta_id solo admite minusculas, numeros y guion bajo');
  }
  if (!c.banco || !c.tipo || !c.naturaleza) {
    throw new Error('banco, tipo y naturaleza son obligatorios');
  }
  if (CUENTAS_NATURALEZAS.indexOf(c.naturaleza) === -1) {
    throw new Error('naturaleza debe ser activo o pasivo');
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheet = ensureCuentasSheet();
    if (readCuentas().some(x => x.id === id)) {
      throw new Error('Ya existe una cuenta con id ' + id);
    }
    sheet.appendRow(_cuentaToRow(c));
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  return readCuentas().filter(x => x.id === id)[0] || null;
}

/**
 * Actualiza campos de una cuenta. `fields` viene con forma de catalogo. El
 * `cuenta_id` NO es editable (clave primaria). Whitelist de columnas.
 */
function updateCuenta(id, fields) {
  id = String(id || '').trim();
  if (!id) throw new Error('id requerido');
  fields = fields || {};

  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheet = ensureCuentasSheet();
    const colMap = _cuentasColMap(sheet);
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return false;

    const idCol = colMap['cuenta_id'];
    const ids = sheet.getRange(2, idCol + 1, lastRow - 1, 1).getValues();
    let rowIdx = -1;
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0]).trim() === id) { rowIdx = i + 2; break; }
    }
    if (rowIdx < 0) return false;

    // catalogo -> { col: header del sheet, fn: normalizador }
    const ALLOWED = {
      banco:               { col: 'banco', fn: v => String(v || '').slice(0, 80) },
      tipo:                { col: 'tipo', fn: v => String(v || '').slice(0, 40) },
      naturaleza:          { col: 'naturaleza', fn: v => v === 'pasivo' ? 'pasivo' : 'activo' },
      last_4:              { col: 'last_4', fn: v => String(v || '').slice(0, 8) },
      activo:              { col: 'activo', fn: v => (v === false || String(v).toUpperCase() === 'FALSE') ? 'FALSE' : 'TRUE' },
      saldo_inicial:       { col: 'saldo_inicial', fn: v => toNumber(v) },
      fecha_corte:         { col: 'fecha_corte_saldo', fn: v => _cuentaYmd(v) },
      fecha_corte_saldo:   { col: 'fecha_corte_saldo', fn: v => _cuentaYmd(v) },
      dia_corte:           { col: 'dia_corte', fn: v => _cuentaDia(v) },
      dia_pago:            { col: 'dia_pago', fn: v => _cuentaDia(v) },
      tasa_anual:          { col: 'tasa_anual', fn: v => toNumber(v) },
      tipo_capitalizacion: { col: 'tipo_capitalizacion', fn: v => String(v || '') },
      notas:               { col: 'notas', fn: v => String(v || '') },
      limite:              { col: 'limite', fn: v => toNumber(v) },
      color:               { col: 'color', fn: v => String(v || '') },
      short:               { col: 'short', fn: v => String(v || '').slice(0, 40) },
      asociada_a:          { col: 'asociada_a', fn: v => String(v || '') },
    };

    Object.keys(fields).forEach(k => {
      const spec = ALLOWED[k];
      if (!spec) return;                       // ignora id / cuenta_id / claves no permitidas
      const ci = colMap[spec.col];
      if (ci == null) return;
      sheet.getRange(rowIdx, ci + 1).setValue(spec.fn(fields[k]));
    });
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  return true;
}

/**
 * "Elimina" una cuenta = la desactiva (`activo = FALSE`). NO borra la fila ni
 * sus movimientos. Reversible con update_cuenta { activo: true }.
 */
function deleteCuenta(id) {
  return updateCuenta(id, { activo: false });
}
