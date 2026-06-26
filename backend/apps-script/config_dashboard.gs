/**
 * config_dashboard.gs
 * ----------------------------------------------------------------------------
 * Pestaña `config_dashboard` del Sheet `finanzas_visual` + Web App endpoint.
 *
 * Esta pestaña es la fuente de verdad para:
 *   - Presupuestos por categoría (y opcionalmente por subcategoría)
 *   - Meta de ahorro (nombre, monto, fecha_limite)
 *   - Ingreso fijo mensual de referencia
 *   - Preferencias del dashboard (tema default, etc.)
 *
 * El dashboard FinanzasIQ lee esta pestaña vía Web App (doGet) y la actualiza
 * mediante doPost. Reemplaza al localStorage que usaba la versión vieja.
 *
 * También expone endpoints para editar Movimientos desde el dashboard
 * (action=update_movimiento).
 *
 * Cómo desplegar:
 *   1. Editor de Apps Script (Extensiones → Apps Script en el Sheet).
 *   2. Pegar este archivo entero.
 *   3. Ejecutar setupConfigDashboard() una vez para crear la pestaña con
 *      headers y filas semilla.
 *   4. Implementar como Web App: Implementar → Nueva implementación →
 *      tipo "Aplicación web" → Ejecutar como "Yo" → Acceso "Cualquier persona".
 *      Copiar la URL y pegarla en `app.js > CONFIG.WEB_APP_URL`.
 *   5. Para autorizar escritura desde el dashboard, definir un secreto en
 *      `SCRIPT_PROPS.WEB_APP_SECRET` (ver función `setSecret()` abajo) y
 *      usar el mismo en `app.js > CONFIG.WEB_APP_SECRET`.
 * ----------------------------------------------------------------------------
 */

const CONFIG_SHEET_NAME = 'config_dashboard';
const MOVIMIENTOS_SHEET_NAME = 'Movimientos';
const CUENTAS_SHEET_NAME = 'Cuentas';
const CATEGORIAS_SHEET_NAME = 'Categorias';
const COMPRAS_SHEET_NAME = 'compras_planeadas';
const RECURRENTES_SHEET_NAME = 'recurrentes';
const FONDOS_SHEET_NAME = 'fondos';
const OBLIGACIONES_SHEET_NAME = 'obligaciones_pagos';

const OBLIGACIONES_HEADERS = [
  'id', 'tipo', 'descripcion', 'monto_total', 'monto_pagado', 'fecha_limite',
  'cuenta_destino', 'estado', 'source_id', 'notas', 'creado_en', 'ejecutado_en',
];

const OBLIGACIONES_ESTADOS = ['pendiente', 'parcial', 'pagado', 'aplazado', 'cancelado'];

const FONDOS_HEADERS = [
  'id', 'nombre', 'monto_objetivo', 'fecha_uso_prevista', 'periodicidad',
  'aporte_mensual', 'dia_aporte', 'ahorrado_actual',
  'cuenta_origen_aporte', 'cuenta_fondo',
  'categoria_gasto', 'subcategoria_gasto',
  'estado', 'notas',
  'creado_en', 'ejecutado_en', 'movimiento_id_ejecucion',
];

const FONDOS_ESTADOS = ['activo', 'pausado', 'completado', 'ejecutado', 'cancelado'];
const FONDOS_PERIODICIDADES = ['unica', 'anual', 'semestral', 'trimestral', 'irregular'];

const METAS_SHEET_NAME = 'metas';
const METAS_HEADERS = [
  'id', 'nombre', 'tipo', 'monto_objetivo', 'fecha_limite',
  'cuentas_tracked', 'valor_inicial', 'aporte_mensual_sugerido',
  'estado', 'prioridad', 'notas',
  'creado_en', 'cumplido_en',
];
const METAS_TIPOS = ['ahorro', 'deuda', 'patrimonio'];
const METAS_ESTADOS = ['activa', 'cumplida', 'pausada', 'cancelada'];
const METAS_PRIORIDADES = ['alta', 'media', 'baja'];

const COMPRAS_HEADERS = [
  'id', 'nombre', 'monto_estimado', 'prioridad', 'fecha_objetivo',
  'estado', 'ahorrado', 'categoria_sugerida', 'subcategoria_sugerida',
  'notas', 'creado_en', 'ejecutado_en', 'movimiento_id_ejecucion',
  // ▼ Sesión 2026-05-26 §23 — soporte wishlist_externa + amortizacion_tc.
  // Append-only: filas legacy quedan con campos vacíos = modo='wishlist_pre'.
  'modo',                  // 'wishlist_pre' | 'wishlist_externa' | 'amortizacion_tc'
  'movimiento_id_ref',     // mov pre-existente vinculado (Casos A/B)
  'cuenta_tc_destino',     // id de TC (solo Caso B 'amortizacion_tc')
];

const RECURRENTES_HEADERS = [
  'id', 'tipo', 'categoria', 'subcategoria', 'monto', 'dia_mes',
  'cuenta', 'descripcion', 'activo', 'notas',
  'regla_dia',     // '' | 'dia_habil_anterior' | 'nomina_q2_habil'
  'patron_match',  // substring (case-insensitive) buscado en merchant/descripcion/notas
                   //  del movimiento real para detectar match y evitar doble conteo.
];
const RECURRENTES_REGLAS_DIA = ['', 'dia_habil_anterior', 'nomina_q2_habil'];

const COMPRAS_ESTADOS = [
  'planeada', 'ahorrando', 'lista', 'ejecutada', 'cancelada',
  // Sesión 2026-05-26 §23
  'ejecutada_externa',  // wishlist_externa: vinculada a mov OCR pre-existente
  'amortizando',        // amortizacion_tc: apartando contra deuda TC
  'amortizada',         // amortizacion_tc: pago_tc real liquidó el earmark
];
const COMPRAS_MODOS = ['wishlist_pre', 'wishlist_externa', 'amortizacion_tc'];
const COMPRAS_ESTADOS_ACTIVOS_WISHLIST = ['planeada', 'ahorrando', 'lista'];
const COMPRAS_ESTADOS_TERMINALES = ['ejecutada', 'ejecutada_externa', 'amortizada', 'cancelada'];
// Matriz (modo, estado) legal. Validada en addCompraPlaneada y updateCompraPlaneada.
const COMPRAS_MATRIZ_LEGAL = {
  wishlist_pre:     ['planeada', 'ahorrando', 'lista', 'ejecutada', 'cancelada'],
  wishlist_externa: ['ejecutada_externa', 'cancelada'],
  amortizacion_tc:  ['amortizando', 'amortizada', 'cancelada'],
};
const COMPRAS_PRIORIDADES = ['alta', 'media', 'baja'];
const RECURRENTES_TIPOS = ['gasto', 'ingreso'];

const CONFIG_HEADERS = ['key', 'valor', 'tipo', 'notas'];

/** Filas semilla para la pestaña config_dashboard. */
const CONFIG_SEED_ROWS = [
  // --- Presupuestos por categoría (gasto) ---
  // Topes aprobados sesión 2026-05-12. Suma total $2.640.000 = 80% del ingreso
  // mensual de $3.300.000. Los $660.000 restantes (20%) van a ahorro/inversión.
  // Recurrentes fijos por categoría (no rebajables): arriendo+celular+iCloud = $1.077k
  // (servicios), gasolina+parqueadero+SOAT+lavada = $189k (transporte), gimnasio
  // $86k, Spotify $18.5k (entretenimiento). Total recurrentes = $1.371k.
  ['presupuesto.mercado',          '500000', 'number', 'Punto medio del rango $450-$550k'],
  ['presupuesto.comida de ocio',   '275000', 'number', 'Extremo inferior del rango ($250-$400k) — apretado'],
  ['presupuesto.transporte',       '250000', 'number', 'Recurrentes $189k + $61k buffer apps/extras'],
  ['presupuesto.entretenimiento',   '50000', 'number', 'Spotify $18.5k + $31.5k cine/conciertos'],
  ['presupuesto.servicios',       '1100000', 'number', 'Arriendo $1M + Celular $74k + iCloud $3k + buffer $23k'],
  ['presupuesto.salud',             '85000', 'number', 'Punto medio del rango'],
  ['presupuesto.educación',         '90000', 'number', 'Punto medio del rango'],
  ['presupuesto.gimnasio',          '90000', 'number', 'Mensualidad $86k + buffer'],
  ['presupuesto.caprichos',        '150000', 'number', 'Discrecional — extremo inferior. Lo grande va a compras_planeadas'],
  ['presupuesto.otros',             '50000', 'number', 'Buffer técnico para imprevistos sin categoría'],

  // --- Meta de ahorro ---
  ['meta.nombre',           'Fondo de emergencia', 'string', ''],
  ['meta.monto',            '10000000',            'number', 'COP'],
  ['meta.fecha_limite',     '2026-12-31',          'date',   'YYYY-MM-DD'],

  // --- Referencias ---
  ['ingreso_fijo_mensual',  '3000000', 'number', 'Nómina quincenal x 2 = baseline (valor de ejemplo)'],
  ['tema_default',          'light',   'string', 'light | dark'],
  ['mes_default',           'actual',  'string', 'actual | YYYY-MM'],
];

// =============================================================================
// SETUP
// =============================================================================

/**
 * Crea la pestaña config_dashboard (idempotente).
 * Si la pestaña ya existe, NO sobreescribe valores — solo añade headers/seed
 * para keys que no existen todavía.
 */
function setupConfigDashboard() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(CONFIG_SHEET_NAME);

  if (!sheet) {
    sheet = ss.insertSheet(CONFIG_SHEET_NAME);
    sheet.getRange(1, 1, 1, CONFIG_HEADERS.length).setValues([CONFIG_HEADERS]);
    sheet.getRange(1, 1, 1, CONFIG_HEADERS.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
    Logger.log('Pestaña config_dashboard creada.');
  }

  // Cargar keys existentes
  const lastRow = sheet.getLastRow();
  const existingKeys = new Set();
  if (lastRow > 1) {
    const keysCol = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
    keysCol.forEach(([k]) => { if (k) existingKeys.add(String(k).trim()); });
  }

  // Append solo lo que falte
  const toAppend = CONFIG_SEED_ROWS.filter(row => !existingKeys.has(row[0]));
  if (toAppend.length > 0) {
    sheet.getRange(sheet.getLastRow() + 1, 1, toAppend.length, CONFIG_HEADERS.length)
         .setValues(toAppend);
    Logger.log(`Añadidas ${toAppend.length} filas semilla.`);
  } else {
    Logger.log('Pestaña config_dashboard ya está completa, no se modifica.');
  }

  // Anchos legibles
  sheet.setColumnWidth(1, 280);
  sheet.setColumnWidth(2, 180);
  sheet.setColumnWidth(3, 80);
  sheet.setColumnWidth(4, 360);

  return sheet;
}

/** Define el secreto compartido para escrituras vía Web App. Ejecutar UNA vez. */
function setSecret() {
  // ⚠ Cambia este string por uno propio antes de ejecutar.
  const secret = 'cambia-esto-por-un-secreto-largo-y-aleatorio';
  PropertiesService.getScriptProperties().setProperty('WEB_APP_SECRET', secret);
  Logger.log('Secreto guardado en ScriptProperties.');
}

// =============================================================================
// WEB APP — doGet / doPost
// =============================================================================

/**
 * GET — devuelve toda la config + catálogos auxiliares como JSON.
 * Sin auth (lectura pública dentro del scope del Sheet ya publicado).
 */

// Ejecuta un lector de catálogo de forma aislada: si falla, NO tumba el resto
// del bundle `?action=all` (devuelve null para ese campo y loguea el error).
// Sin esto, una sola excepción (p.ej. una función no definida) hacía que el
// dashboard perdiera recurrentes/fondos/metas a la vez.
function safeRead(label, fn) {
  try {
    return fn();
  } catch (e) {
    Logger.log('safeRead(' + label + ') falló: ' + e);
    return null;
  }
}

function doGet(e) {
  try {
    const action = (e && e.parameter && e.parameter.action) || 'config';

    if (action === 'config') {
      return jsonOut({ ok: true, data: readConfig() });
    }
    if (action === 'all') {
      return jsonOut({
        ok: true,
        data: {
          // Cada lector va envuelto en una función: si una función no estuviera
          // definida (p.ej. cuentas_crud.gs sin pegar), el error se levanta DENTRO
          // del try de safeRead y se aísla — no tumba el resto del bundle.
          config:       safeRead('config', function () { return readConfig(); }),
          cuentas:      safeRead('cuentas', function () { return readCuentas(); }),
          categorias:   safeRead('categorias', function () { return readSheetAsObjects(CATEGORIAS_SHEET_NAME); }),
          compras:      safeRead('compras', function () { return readComprasPlaneadas(); }),
          recurrentes:  safeRead('recurrentes', function () { return readRecurrentes(); }),
          fondos:       safeRead('fondos', function () { return readFondos(); }),
          obligaciones: safeRead('obligaciones', function () { return readObligaciones(); }),
        },
      });
    }
    if (action === 'categorias') {
      // Catálogo dinámico de categorías (§31). Fuente de verdad = pestaña
      // Categorias. Lo consumen el dashboard (loadCategorias) y el bot (5 Code
      // nodes), eliminando la duplicación hardcodeada que causó el Bug 7 (§26.8).
      // Sin secret (lectura). Devuelve listas por tipo + subcategorías por
      // categoría, en el orden del Sheet, excluyendo activa=FALSE.
      return jsonOut(buildCategoriasEstructura());
    }
    if (action === 'list_obligaciones') {
      return jsonOut({ ok: true, data: readObligaciones() });
    }
    if (action === 'list_compras') {
      return jsonOut({ ok: true, data: readComprasPlaneadas() });
    }
    if (action === 'list_amortizaciones_pendientes') {
      // Sesión 2026-05-26 §23. Usado por bot /amortizar y botón inline pago_tc.
      // body opcional: { tc_id?: 'banco_c_tc' } → filtra por cuenta_tc_destino.
      const tcId = (e && e.parameter && e.parameter.tc_id) || '';
      return jsonOut({ ok: true, amortizaciones: listAmortizacionesPendientes(tcId) });
    }
    if (action === 'list_recurrentes') {
      return jsonOut({ ok: true, data: readRecurrentes() });
    }
    if (action === 'list_fondos') {
      return jsonOut({ ok: true, data: readFondos() });
    }
    if (action === 'list_metas') {
      return jsonOut({ ok: true, data: readMetas() });
    }
    if (action === 'list_prestamos_pendientes') {
      // Endpoint para el dashboard (seccion "Me deben" / "Ingresos sin asociar")
      // y el bot (auto-match al recibir ingreso). Sin secret porque es lectura.
      // body opcional: { deudor?: 'jose', desdeYMD?: 'YYYY-MM-DD' }
      const deudor   = e.parameter.deudor || '';
      const desdeYMD = e.parameter.desdeYMD || '';
      const prestamos = listPrestamosPendientes({ deudor: deudor, desdeYMD: desdeYMD });
      return jsonOut({ ok: true, prestamos: prestamos });
    }
    if (action === 'list_deudas_pendientes') {
      // Endpoint para el dashboard ("Yo debo") y el bot (auto-match al
      // recibir un gasto/transferencia saliente). Sin secret (lectura).
      // body opcional: { acreedor?: 'juan', desdeYMD?: 'YYYY-MM-DD' }
      // Definido en pago_deuda.gs (ver entrada espejo del ciclo Reembolso #55).
      const acreedor = e.parameter.acreedor || '';
      const desdeYMD = e.parameter.desdeYMD || '';
      const deudas = listDeudasPendientes({ acreedor: acreedor, desdeYMD: desdeYMD });
      return jsonOut({ ok: true, deudas: deudas });
    }
    if (action === 'list_cuentas') {
      return jsonOut({ ok: true, data: readCuentas() });
    }
    if (action === 'list_movimientos') {
      // Datos EN VIVO de la pestaña Movimientos (reemplaza al CSV publish que
      // tenía cache server-side de ~5 min no busteable — bloqueante §12.6 del
      // DISENO_v2). Lectura pública sin secret: la pestaña ya estaba expuesta
      // como CSV publicado. Para el deploy público, el gate de auth se resuelve
      // aparte (bloqueante B2 — refactor del WEB_APP_SECRET, fuera de scope).
      return jsonOut({ ok: true, data: readMovimientos() });
    }
    return jsonOut({ ok: false, error: `acción desconocida: ${action}` });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  }
}

/**
 * POST — escrituras autenticadas con `secret`.
 * Acciones soportadas:
 *   - update_config:    body = { secret, key, value }
 *   - bulk_config:      body = { secret, entries: { key: value, ... } }
 *   - update_movimiento: body = { secret, id, fields: { categoria, subcategoria, descripcion, ... } }
 */
function doPost(e) {
  try {
    const body = JSON.parse(e.postData.contents || '{}');
    const expected = PropertiesService.getScriptProperties().getProperty('WEB_APP_SECRET');
    if (!expected || body.secret !== expected) {
      return jsonOut({ ok: false, error: 'unauthorized' });
    }

    const action = body.action;
    if (action === 'update_config') {
      writeConfig({ [body.key]: body.value });
      return jsonOut({ ok: true });
    }
    if (action === 'bulk_config') {
      writeConfig(body.entries || {});
      return jsonOut({ ok: true, count: Object.keys(body.entries || {}).length });
    }
    if (action === 'update_movimiento') {
      const updated = updateMovimiento(body.id, body.fields || {});
      return jsonOut({ ok: true, updated });
    }
    if (action === 'add_compra') {
      const result = addCompraPlaneada(body.compra || {});
      return jsonOut({ ok: true, compra: result });
    }
    if (action === 'update_compra') {
      const result = updateCompraPlaneada(body.id, body.fields || {});
      return jsonOut({ ok: true, updated: result });
    }
    if (action === 'delete_compra') {
      const result = deleteCompraPlaneada(body.id);
      return jsonOut({ ok: true, deleted: result });
    }
    if (action === 'execute_compra') {
      // body: { secret, action, id, opts: { fecha, hora, monto_real, descripcion, categoria, subcategoria } }
      const result = executeCompraPlaneada(body.id, body.opts || {});
      return jsonOut({ ok: true, ...result });
    }
    if (action === 'link_compra_to_movement') {
      // Sesión 2026-05-26 §23. body: { secret, action, cp_id, mov_id, opts:
      //   { mode: 'externa'|'amortizacion', devolver_ahorrado_a?, cuenta_tc_destino? } }
      const result = linkCompraToMovement(body.cp_id, body.mov_id, body.opts || {});
      return jsonOut(result);
    }
    if (action === 'liquidate_amortizacion') {
      // Sesión 2026-05-26 §23. body: { secret, action, cp_id, opts:
      //   { cuenta_destino?, fecha? } }
      const result = liquidateAmortizacion(body.cp_id, body.opts || {});
      return jsonOut(result);
    }
    if (action === 'add_recurrente') {
      const result = addRecurrente(body.recurrente || {});
      return jsonOut({ ok: true, recurrente: result });
    }
    if (action === 'update_recurrente') {
      const result = updateRecurrente(body.id, body.fields || {});
      return jsonOut({ ok: true, updated: result });
    }
    if (action === 'delete_recurrente') {
      const result = deleteRecurrente(body.id);
      return jsonOut({ ok: true, deleted: result });
    }
    if (action === 'link_mov_to_recurrente') {
      // Sesión 2026-05-28 — vincular manualmente un mov real con la ocurrencia
      // esperada de una recurrente (ej. nómina anticipada por el banco).
      // body: { secret, action, movimiento_id, recurrente_id, fecha_esperada }
      const result = linkMovimientoARecurrente(
        body.movimiento_id, body.recurrente_id, body.fecha_esperada);
      return jsonOut(result);
    }
    if (action === 'update_cuenta_tc') {
      // body: { secret, action, cuenta_id, dia_corte, dia_pago }
      const result = updateCuentaTC(body.cuenta_id, body.dia_corte, body.dia_pago);
      return jsonOut({ ok: true, updated: result });
    }
    if (action === 'add_cuenta') {
      // body: { secret, action, cuenta: {id, banco, tipo, naturaleza, ...} }
      const result = addCuenta(body.cuenta || {});
      return jsonOut({ ok: true, cuenta: result });
    }
    if (action === 'update_cuenta') {
      // body: { secret, action, cuenta_id, fields: {...} }
      const result = updateCuenta(body.cuenta_id, body.fields || {});
      return jsonOut({ ok: true, updated: result });
    }
    if (action === 'delete_cuenta') {
      // body: { secret, action, cuenta_id } — desactiva (activo=FALSE), no borra.
      const result = deleteCuenta(body.cuenta_id);
      return jsonOut({ ok: true, deleted: result });
    }
    if (action === 'add_fondo') {
      const result = addFondo(body.fondo || {});
      return jsonOut({ ok: true, fondo: result });
    }
    if (action === 'update_fondo') {
      const result = updateFondo(body.id, body.fields || {});
      return jsonOut({ ok: true, updated: result });
    }
    if (action === 'delete_fondo') {
      const result = deleteFondo(body.id);
      return jsonOut({ ok: true, deleted: result });
    }
    if (action === 'aporte_fondo') {
      // body: { secret, action, id, monto, fecha?, descripcion? }
      const result = aporteFondo(body.id, body.opts || {});
      return jsonOut({ ok: true, ...result });
    }
    if (action === 'aporte_compra') {
      // body: { secret, action, id, opts: { monto, cuenta_origen?, fecha?, descripcion? } }
      const result = aporteCompra(body.id, body.opts || {});
      return jsonOut({ ok: true, ...result });
    }
    if (action === 'execute_fondo') {
      const result = executeFondo(body.id, body.opts || {});
      return jsonOut({ ok: true, ...result });
    }
    if (action === 'add_meta') {
      const result = addMeta(body.meta || {});
      return jsonOut({ ok: true, meta: result });
    }
    if (action === 'update_meta') {
      const result = updateMeta(body.id, body.fields || {});
      return jsonOut({ ok: true, updated: result });
    }
    if (action === 'delete_meta') {
      const result = deleteMeta(body.id);
      return jsonOut({ ok: true, deleted: result });
    }
    if (action === 'mark_obligacion') {
      // body: { secret, action, id, tipo, descripcion, monto_total, fecha_limite,
      //        cuenta_destino, source_id, nuevo_estado, monto_pagado?, notas?,
      //        create_movimiento? (bool), movimiento_opts? }
      const result = markObligacion(body);
      return jsonOut({ ok: true, ...result });
    }
    if (action === 'delete_obligacion') {
      const result = deleteObligacion(body.id);
      return jsonOut({ ok: true, deleted: result });
    }
    if (action === 'mark_reembolso') {
      // Marca un ingreso como reembolso de un prestamo (entrada #55 del DISENO_v2).
      // body: { secret, action, ingreso_id, prestamo_id, modo: 'total'|'parcial',
      //         monto_aplicado, fecha? }
      // Edita el ingreso a tipo=transferencia + actualiza notas del prestamo.
      // Atomico (LockService). Idempotente.
      const result = markReembolso(body);
      return jsonOut({ ok: true, ...result });
    }
    if (action === 'asociar_pago_deuda') {
      // Espejo simetrico de mark_reembolso para el ciclo "Yo debo".
      // Marca un gasto/transferencia saliente como pago de una deuda previa.
      // body: { secret, action, movimiento_id, deuda_id, monto_pagado, fecha? }
      // Edita el mov a tipo=transferencia con cuenta_destino=cuentas_por_pagar
      // + actualiza notas de la deuda raiz (',pagada:' o ',pagada_parcial:').
      // Atomico (LockService). Idempotente. Definido en pago_deuda.gs.
      const result = asociarPagoDeuda(body);
      return jsonOut({ ok: true, ...result });
    }
    if (action === 'asociar_pago_deuda_multi') {
      // Split de 1 movimiento (gasto) a N pagos de deudas (mismo acreedor o
      // distintos). Resuelve el caso operativo donde el usuario paga varias
      // deudas en una sola transferencia.
      // body: { secret, action, movimiento_id, asociaciones: [{deuda_id, monto}, ...], fecha? }
      // Atomico (LockService 20s). Idempotente sobre el set completo.
      // Definido en pago_deuda.gs.
      const result = asociarPagoDeudaMulti(body);
      return jsonOut({ ok: true, ...result });
    }
    if (action === 'mark_reembolso_multi') {
      // Espejo simetrico de asociar_pago_deuda_multi para el ciclo "Me deben".
      // body: { secret, action, ingreso_id, asociaciones: [{prestamo_id, monto}, ...], fecha? }
      // Definido en reembolsos.gs.
      const result = markReembolsoMulti(body);
      return jsonOut({ ok: true, ...result });
    }
    if (action === 'desasociar_pago_deuda') {
      // Reversa de asociar_pago_deuda (singular + multi). Backlog D2 (§9 #8).
      // body: { secret, action, movimiento_id }
      // Restaura el gasto (sin clasificar), des-marca/reabre las deudas y borra
      // las filas hijas si era un split. Atomico (LockService). Idempotente.
      // Definido en pago_deuda.gs.
      const result = desasociarPagoDeuda(body);
      return jsonOut({ ok: true, ...result });
    }
    if (action === 'add_movimiento') {
      // Crea un movimiento manual (reconciliación, ejecución de pago TC manual, etc.).
      // body: { secret, action, movimiento: {...} }
      const result = addMovimientoManual(body.movimiento || {});
      return jsonOut({ ok: true, movimiento: result });
    }
    if (action === 'delete_movimiento') {
      // Borra una fila de Movimientos por id (feature "borrar movimiento", P1).
      // body: { secret, action, id }
      // Caso de uso principal: eliminar duplicados del OCR sin abrir el Sheet.
      const result = deleteMovimiento(body.id);
      return jsonOut(result);
    }
    return jsonOut({ ok: false, error: `acción desconocida: ${action}` });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err), stack: err.stack });
  }
}

// =============================================================================
// HELPERS
// =============================================================================

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function readConfig() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CONFIG_SHEET_NAME);
  if (!sheet) return {};
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return {};

  const data = sheet.getRange(2, 1, lastRow - 1, CONFIG_HEADERS.length).getValues();
  const out = {};
  data.forEach(([key, valor, tipo]) => {
    if (!key) return;
    const k = String(key).trim();
    if (tipo === 'number') {
      const n = parseFloat(String(valor).replace(/[^\d.-]/g, ''));
      out[k] = isNaN(n) ? 0 : n;
    } else if (tipo === 'date') {
      out[k] = valor instanceof Date ? Utilities.formatDate(valor, 'America/Bogota', 'yyyy-MM-dd') : String(valor || '');
    } else {
      out[k] = String(valor || '');
    }
  });
  return out;
}

function writeConfig(entries) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CONFIG_SHEET_NAME);
  if (!sheet) throw new Error('config_dashboard no existe — corre setupConfigDashboard()');

  const lastRow = sheet.getLastRow();
  const existing = lastRow > 1
    ? sheet.getRange(2, 1, lastRow - 1, CONFIG_HEADERS.length).getValues()
    : [];

  // Mapa key → row number
  const keyToRow = {};
  existing.forEach(([k], i) => { if (k) keyToRow[String(k).trim()] = i + 2; });

  Object.entries(entries).forEach(([key, value]) => {
    const row = keyToRow[key];
    if (row) {
      // Sólo sobreescribe valor (col 2)
      sheet.getRange(row, 2).setValue(value);
    } else {
      // append nueva key, tipo inferido
      const tipo = typeof value === 'number' ? 'number' : 'string';
      sheet.appendRow([key, value, tipo, '']);
    }
  });

  SpreadsheetApp.flush();
}

function readSheetAsObjects(sheetName) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(sheetName);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  if (lastRow < 2) return [];
  const all = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  const headers = all[0].map(h => String(h).trim());
  return all.slice(1).map(row => {
    const o = {};
    headers.forEach((h, i) => { o[h] = row[i]; });
    return o;
  });
}

/**
 * Construye el catálogo dinámico de categorías desde la pestaña Categorias (§31).
 * Fuente de verdad única para dashboard + bot. Preserva el orden del Sheet y
 * excluye filas con activa=FALSE (patrón `activo !== false` del proyecto).
 *
 * Retorna: {
 *   ok: true,
 *   listas: { gasto: ['mercado', ...], ingreso: ['nomina', ...] },  // cats únicas por tipo
 *   subcategorias: { 'mercado': ['supermercado', ...], ... }        // subs por categoría
 * }
 */
function buildCategoriasEstructura() {
  const rows = readSheetAsObjects(CATEGORIAS_SHEET_NAME);
  const listas = { gasto: [], ingreso: [] };
  const subcategorias = {};
  const seen = { gasto: {}, ingreso: {} };
  rows.forEach(function (r) {
    const cat = String(r.categoria || '').trim();
    const sub = String(r.subcategoria || '').trim();
    const aplica = String(r.aplica_a || '').trim();
    const activa = String(r.activa).trim().toUpperCase();
    if (!cat || activa === 'FALSE') return;
    if (aplica === 'gasto' && !seen.gasto[cat]) { listas.gasto.push(cat); seen.gasto[cat] = true; }
    if (aplica === 'ingreso' && !seen.ingreso[cat]) { listas.ingreso.push(cat); seen.ingreso[cat] = true; }
    if (!subcategorias[cat]) subcategorias[cat] = [];
    if (sub && subcategorias[cat].indexOf(sub) < 0) subcategorias[cat].push(sub);
  });
  return { ok: true, listas: listas, subcategorias: subcategorias };
}

// =============================================================================
// COMPRAS PLANEADAS (wishlist) — CRUD
// =============================================================================

/**
 * Migración explícita §23 — agrega las 3 columnas nuevas a la pestaña
 * compras_planeadas (modo, movimiento_id_ref, cuenta_tc_destino).
 *
 * Idempotente: se puede correr múltiples veces. Solo agrega columnas que faltan.
 * NO toca filas existentes ni headers que ya tengan cualquier valor.
 *
 * Cómo correrla:
 *   1. Abrir Apps Script del Sheet
 *   2. Seleccionar la función `migrateComprasSchemaV23` en el dropdown
 *   3. Click "Ejecutar"
 *   4. Verificar el log: "✓ Migración completa: N columnas agregadas" o "ya estaba al día"
 */
function migrateComprasSchemaV23() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(COMPRAS_SHEET_NAME);
  if (!sheet) {
    Logger.log('⚠ Pestaña compras_planeadas no existe. Crear primero con setupComprasPlaneadas.');
    return { ok: false, error: 'pestaña no existe' };
  }
  const lastColBefore = sheet.getLastColumn();
  ensureComprasSheet();  // dispara la migración interna
  const lastColAfter = sheet.getLastColumn();
  const added = Math.max(0, lastColAfter - lastColBefore);
  if (added > 0) {
    Logger.log('✓ Migración completa: ' + added + ' columnas agregadas (' + lastColBefore + ' → ' + lastColAfter + ')');
  } else {
    Logger.log('◦ compras_planeadas ya estaba al día (' + lastColAfter + ' columnas)');
  }
  return { ok: true, columnas_antes: lastColBefore, columnas_despues: lastColAfter, agregadas: added };
}

/** Lee la pestaña compras_planeadas y devuelve [{id, nombre, ...}, ...] tipados. */
function readComprasPlaneadas() {
  // §23 v3: dispara migración automática al leer (idempotente). Cubre el caso
  // donde el usuario solo invoca GET (action=list_compras o action=all) y nunca
  // pasa por el path de write que también disparaba ensureComprasSheet.
  ensureComprasSheet();
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(COMPRAS_SHEET_NAME);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const lastCol = Math.max(sheet.getLastColumn(), COMPRAS_HEADERS.length);
  const all = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  const headers = all[0].map(h => String(h).trim());
  const out = [];
  for (let r = 1; r < all.length; r++) {
    const row = all[r];
    if (!row[0]) continue; // sin id → fila vacía
    const o = {};
    headers.forEach((h, i) => { o[h] = row[i]; });
    // Tipar
    o.monto_estimado = toNumber(o.monto_estimado);
    o.ahorrado = toNumber(o.ahorrado);
    if (o.fecha_objetivo instanceof Date) {
      o.fecha_objetivo = Utilities.formatDate(o.fecha_objetivo, 'America/Bogota', 'yyyy-MM-dd');
    } else {
      o.fecha_objetivo = String(o.fecha_objetivo || '');
    }
    if (o.creado_en instanceof Date) o.creado_en = o.creado_en.toISOString();
    if (o.ejecutado_en instanceof Date) o.ejecutado_en = o.ejecutado_en.toISOString();
    out.push(o);
  }
  return out;
}

function toNumber(v) {
  if (typeof v === 'number') return v;
  const n = parseFloat(String(v || '').replace(/[^\d.-]/g, ''));
  return isNaN(n) ? 0 : n;
}

function genCompraId() {
  // cp_ + 8 chars timestamp-base36 + 4 random
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 6);
  return 'cp_' + (t + r).slice(0, 12);
}

function ensureComprasSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(COMPRAS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(COMPRAS_SHEET_NAME);
    sheet.getRange(1, 1, 1, COMPRAS_HEADERS.length).setValues([COMPRAS_HEADERS]);
    sheet.getRange(1, 1, 1, COMPRAS_HEADERS.length).setFontWeight('bold').setBackground('#f3f3f3');
    sheet.setFrozenRows(1);
    return sheet;
  }
  // Migración automática §23: si la pestaña existe pero le faltan los headers
  // nuevos (modo, movimiento_id_ref, cuenta_tc_destino) al final, los agrega
  // sin tocar las filas existentes. Idempotente: solo escribe headers vacíos.
  // Defensivo: si col 14-16 ya tiene CUALQUIER otro nombre de header, NO toca
  // nada (el usuario tendría que renombrar manualmente).
  const lastCol = sheet.getLastColumn();
  if (lastCol < COMPRAS_HEADERS.length) {
    // Leer headers actuales (puede ser que lastCol = 13 sin headers en 14-16,
    // o que el getRange devuelva strings vacíos para cols extra).
    const currentRange = sheet.getRange(1, 1, 1, Math.max(lastCol, 1));
    const currentHeaders = currentRange.getValues()[0].map(function (h) {
      return String(h || '').trim();
    });
    // Verificar si los headers existentes son un prefijo de COMPRAS_HEADERS.
    // (los primeros 13 deberían coincidir con la versión legacy).
    const headersToAppend = [];
    for (let i = 0; i < COMPRAS_HEADERS.length; i++) {
      if (i < currentHeaders.length) continue;  // ya existe (con cualquier valor)
      headersToAppend.push(COMPRAS_HEADERS[i]);
    }
    if (headersToAppend.length > 0) {
      const startCol = currentHeaders.length + 1;
      sheet.getRange(1, startCol, 1, headersToAppend.length)
           .setValues([headersToAppend])
           .setFontWeight('bold')
           .setBackground('#f3f3f3');
      SpreadsheetApp.flush();
      Logger.log('compras_planeadas: agregadas ' + headersToAppend.length +
                 ' columnas nuevas: ' + headersToAppend.join(', '));
    }
  }
  return sheet;
}

/**
 * Crea un nuevo item en la wishlist. `compra` = { nombre, monto_estimado,
 * prioridad, fecha_objetivo, ... }.
 *
 * Soporta 3 modos (sesión 2026-05-26 §23):
 *   - modo='wishlist_pre' (default): flujo original; estado default='planeada'.
 *   - modo='wishlist_externa': vincula a mov pre-existente. Requiere
 *     `movimiento_id_ref`. Estado default='ejecutada_externa'.
 *     Internamente delega a linkCompraToMovement (single source of truth para
 *     idempotency + side effects sobre mov.notas).
 *   - modo='amortizacion_tc': aparta contra deuda TC. Requiere
 *     `movimiento_id_ref` Y `cuenta_tc_destino`. Estado default='amortizando'.
 *     También delega a linkCompraToMovement.
 */
function addCompraPlaneada(compra) {
  const sheet = ensureComprasSheet();
  if (!compra.nombre || !compra.monto_estimado) {
    throw new Error('nombre y monto_estimado son obligatorios');
  }
  // Normalizar modo (default retrocompat = 'wishlist_pre').
  const modo = COMPRAS_MODOS.indexOf(compra.modo) >= 0 ? compra.modo : 'wishlist_pre';
  // Validar campos requeridos por modo ANTES de crear la fila.
  if (modo === 'wishlist_externa' || modo === 'amortizacion_tc') {
    if (!compra.movimiento_id_ref) {
      throw new Error('modo=' + modo + ' requiere movimiento_id_ref');
    }
  }
  if (modo === 'amortizacion_tc' && !compra.cuenta_tc_destino) {
    throw new Error('modo=amortizacion_tc requiere cuenta_tc_destino');
  }
  // Estado default por modo.
  const estadoDefault = modo === 'wishlist_externa' ? 'ejecutada_externa'
                      : modo === 'amortizacion_tc' ? 'amortizando'
                      : 'planeada';
  // Validar matriz (modo, estado) si el caller pasó estado explícito.
  let estadoInicial = estadoDefault;
  if (compra.estado) {
    if (COMPRAS_MATRIZ_LEGAL[modo].indexOf(compra.estado) < 0) {
      throw new Error('estado "' + compra.estado + '" no válido para modo=' + modo);
    }
    estadoInicial = compra.estado;
  }
  const id = genCompraId();
  const now = new Date().toISOString();
  const row = [
    id,
    String(compra.nombre).slice(0, 200),
    toNumber(compra.monto_estimado),
    COMPRAS_PRIORIDADES.indexOf(compra.prioridad) >= 0 ? compra.prioridad : 'media',
    String(compra.fecha_objetivo || ''),
    estadoInicial,
    toNumber(compra.ahorrado || 0),
    String(compra.categoria_sugerida || 'caprichos'),
    String(compra.subcategoria_sugerida || 'otros'),
    String(compra.notas || ''),
    now,
    '',  // ejecutado_en (lo setea linkCompraToMovement para wishlist_externa)
    '',  // movimiento_id_ejecucion (lo usa solo execute_compra original)
    modo,
    '',  // movimiento_id_ref (lo setea linkCompraToMovement)
    '',  // cuenta_tc_destino (lo setea linkCompraToMovement para amortizacion_tc)
  ];
  sheet.appendRow(row);
  SpreadsheetApp.flush();
  // Si es modo con link, delegar para registrar side effects (mov.notas, etc.)
  if (modo === 'wishlist_externa' || modo === 'amortizacion_tc') {
    const linkOpts = {
      mode: modo === 'wishlist_externa' ? 'externa' : 'amortizacion',
      devolver_ahorrado_a: compra.devolver_ahorrado_a || '',
      cuenta_tc_destino: compra.cuenta_tc_destino || '',
    };
    linkCompraToMovement(id, compra.movimiento_id_ref, linkOpts);
  }
  // Devolver el item recién creado (re-leído).
  const all = readComprasPlaneadas();
  return all.find(function(c) { return c.id === id; });
}

/**
 * Actualiza campos editables de una compra. Devuelve true si encontró fila.
 *
 * Reglas (sesión 2026-05-26 §23):
 *   - `modo`, `movimiento_id_ref`, `cuenta_tc_destino` son READ-ONLY post-creación.
 *     Cualquier intento de cambio se ignora silenciosamente (defensive).
 *   - Si la compra está en estado terminal (ejecutada/ejecutada_externa/
 *     amortizada/cancelada), SOLO se permite editar `notas`. Otros campos se
 *     ignoran.
 *   - Cambios de `estado` validan contra COMPRAS_MATRIZ_LEGAL[modo].
 */
function updateCompraPlaneada(id, fields) {
  if (!id) throw new Error('id requerido');
  const sheet = ensureComprasSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  const lastCol = Math.max(sheet.getLastColumn(), COMPRAS_HEADERS.length);
  const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  let rowIdx = -1;
  let row = null;
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(id).trim()) {
      rowIdx = i + 2;
      row = data[i];
      break;
    }
  }
  if (rowIdx < 0) return false;
  // Hidratar modo y estado actuales (defensivo: si modo vacío → 'wishlist_pre').
  const idxModo   = COMPRAS_HEADERS.indexOf('modo');
  const idxEstado = COMPRAS_HEADERS.indexOf('estado');
  const modoActual   = (idxModo   >= 0 && row[idxModo])   ? String(row[idxModo])   : 'wishlist_pre';
  const estadoActual = (idxEstado >= 0 && row[idxEstado]) ? String(row[idxEstado]) : 'planeada';
  const esTerminal = COMPRAS_ESTADOS_TERMINALES.indexOf(estadoActual) >= 0;

  // Whitelist de campos editables (NO se pueden tocar id, creado_en,
  // movimiento_id_ejecucion, modo, movimiento_id_ref, cuenta_tc_destino).
  const ALLOWED = {
    nombre:                function (v) { return String(v || '').slice(0, 200); },
    monto_estimado:        function (v) { return toNumber(v); },
    prioridad:             function (v) { return COMPRAS_PRIORIDADES.indexOf(v) >= 0 ? v : 'media'; },
    fecha_objetivo:        function (v) { return String(v || ''); },
    estado:                function (v) {
      // Validar matriz (modo, estado).
      if (COMPRAS_ESTADOS.indexOf(v) < 0) return estadoActual;
      const legal = COMPRAS_MATRIZ_LEGAL[modoActual] || [];
      if (legal.indexOf(v) < 0) {
        throw new Error('estado "' + v + '" no válido para modo=' + modoActual);
      }
      return v;
    },
    ahorrado:              function (v) { return toNumber(v); },
    categoria_sugerida:    function (v) { return String(v || ''); },
    subcategoria_sugerida: function (v) { return String(v || ''); },
    notas:                 function (v) { return String(v || ''); },
    ejecutado_en:          function (v) { return String(v || ''); },
  };
  // Si el estado actual es terminal → solo notas editable.
  const editablesEnTerminal = { notas: true };

  Object.keys(fields).forEach(function (k) {
    if (!(k in ALLOWED)) return;  // ignora modo/movimiento_id_ref/cuenta_tc_destino
    if (esTerminal && !editablesEnTerminal[k]) return;
    const ci = COMPRAS_HEADERS.indexOf(k);
    if (ci < 0) return;
    sheet.getRange(rowIdx, ci + 1).setValue(ALLOWED[k](fields[k]));
  });
  SpreadsheetApp.flush();
  return true;
}

/** Borra una fila por id. */
function deleteCompraPlaneada(id) {
  if (!id) throw new Error('id requerido');
  const sheet = ensureComprasSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  const data = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(id).trim()) {
      sheet.deleteRow(i + 2);
      SpreadsheetApp.flush();
      return true;
    }
  }
  return false;
}

/**
 * Ejecuta una compra planeada:
 *   1. Crea una fila nueva en Movimientos (tipo=gasto, cuenta_origen=compras_proyectadas)
 *   2. Marca la compra como estado=ejecutada y guarda el movimiento_id_ejecucion + ejecutado_en
 *
 * Operación atómica: si falla la creación del movimiento, NO actualiza la compra.
 *
 * `opts` permite override del monto_real (si fue distinto al estimado), descripción, fecha,
 * categoría/subcategoría finales (default: los sugeridos en la compra).
 */
function executeCompraPlaneada(id, opts) {
  opts = opts || {};
  const sheet = ensureComprasSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) throw new Error('compra no encontrada');
  const lastCol = Math.max(sheet.getLastColumn(), COMPRAS_HEADERS.length);
  const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  let rowIdx = -1, compra = null;
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(id).trim()) {
      rowIdx = i + 2;
      compra = {};
      COMPRAS_HEADERS.forEach((h, j) => { compra[h] = data[i][j]; });
      break;
    }
  }
  if (rowIdx < 0) throw new Error('compra no encontrada: ' + id);
  // Guard §23: amortizaciones se liquidan vía liquidate_amortizacion, NO con
  // execute_compra (mensaje didáctico estilo §22.4 — explica por qué).
  const modoCompra = String(compra.modo || 'wishlist_pre');
  if (modoCompra === 'amortizacion_tc') {
    throw new Error('Esta compra está en modo amortización TC. Para liquidarla usá liquidate_amortizacion (o el botón "Marcar amortizaciones liquidadas" en el plan, o /amortizar en el bot). execute_compra crearía un gasto duplicado contra compras_proyectadas.');
  }
  if (modoCompra === 'wishlist_externa') {
    throw new Error('Esta compra ya está vinculada a un movimiento externo (modo=wishlist_externa). No se puede ejecutar de nuevo.');
  }
  if (String(compra.estado).trim() === 'ejecutada') {
    return { already_executed: true, movimiento_id: compra.movimiento_id_ejecucion };
  }

  // 1. Crear movimiento en Movimientos
  const monto = toNumber(opts.monto_real != null ? opts.monto_real : compra.monto_estimado);
  if (!monto || monto <= 0) throw new Error('monto inválido');

  // MODELO DE TRANSFERENCIA (sesión 2026-05-30): el gasto sale de una cuenta
  // REAL elegida por el usuario. Si la compra tenía ahorro pre-apartado en
  // compras_proyectadas (CP), se libera ese ahorro de vuelta a la cuenta real
  // con una transferencia interna CP→R, evitando doble conteo de liquidez.
  // Efecto neto en liquidez = -(monto - usarAhorrado); CP baja por usarAhorrado.
  const cuentaReal = String(opts.cuenta_origen || 'banco_a_ahorros');
  // Clamp defensivo a [0, monto]; el frontend ya lo capa al saldo real de CP.
  let usarAhorrado = Math.max(0, Math.min(toNumber(opts.usar_ahorrado || 0), monto));

  const now = new Date();
  const fecha = opts.fecha || Utilities.formatDate(now, 'America/Bogota', 'yyyy-MM-dd');
  const hora = opts.hora || Utilities.formatDate(now, 'America/Bogota', 'HH:mm');
  const ymd = fecha.replace(/-/g, '');
  const hm = hora.replace(/:/g, '');
  const slug = String(opts.descripcion || compra.nombre).toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 20).replace(/^_|_$/g, '');
  const movId = 'mov_' + ymd + hm + '_cp' + String(id).slice(3, 11);
  const dedupKey = 'compra:' + String(id) + ':' + ymd + ':' + monto;

  // Row 1 (SIEMPRE): gasto completo desde la cuenta real elegida.
  const mov = {
    id: movId,
    fecha,
    hora,
    tipo: 'gasto',
    cuenta_origen: cuentaReal,
    cuenta_destino: '',
    monto: monto,
    moneda: 'COP',
    categoria: String(opts.categoria || compra.categoria_sugerida || 'caprichos'),
    subcategoria: String(opts.subcategoria || compra.subcategoria_sugerida || 'otros'),
    merchant: '',
    descripcion: String(opts.descripcion || compra.nombre),
    fuente: 'compra_planeada',
    dedup_key: dedupKey,
    email_msg_id: '',
    creado_en: now.toISOString(),
    notas: 'compra_planeada_id:' + id,
  };

  // Append a Movimientos respetando el orden de columnas del header
  const movSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MOVIMIENTOS_SHEET_NAME);
  if (!movSheet) throw new Error('Pestaña Movimientos no existe');
  const movHeaders = movSheet.getRange(1, 1, 1, movSheet.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const movRow = movHeaders.map(h => mov[h] != null ? mov[h] : '');
  movSheet.appendRow(movRow);

  // Row 2 (SOLO si usarAhorrado > 0): transferencia de liberación del ahorro
  // pre-apartado, desde compras_proyectadas hacia la cuenta real (mismo prefijo
  // 'cpdevol:' que la devolución de ahorrado del Caso A — semánticamente idéntico).
  let transferMovId = '';
  if (usarAhorrado > 0) {
    transferMovId = movId + '_dev';
    const devDedupKey = 'cpdevol:' + String(id) + ':' + ymd + ':' + usarAhorrado;
    const movDev = {
      id: transferMovId,
      fecha,
      hora,
      tipo: 'transferencia',
      cuenta_origen: 'compras_proyectadas',
      cuenta_destino: cuentaReal,
      monto: usarAhorrado,
      moneda: 'COP',
      categoria: '',
      subcategoria: '',
      merchant: '',
      descripcion: 'Liberación ahorro: ' + String(compra.nombre || ''),
      fuente: 'compra_planeada',
      dedup_key: devDedupKey,
      email_msg_id: '',
      creado_en: now.toISOString(),
      notas: 'compra_planeada_id:' + id + ',liberacion_ahorro',
    };
    const movDevRow = movHeaders.map(h => movDev[h] != null ? movDev[h] : '');
    movSheet.appendRow(movDevRow);
  }

  // 2. Marcar compra como ejecutada
  const estadoCol = COMPRAS_HEADERS.indexOf('estado') + 1;
  const ejecutadoEnCol = COMPRAS_HEADERS.indexOf('ejecutado_en') + 1;
  const movIdCol = COMPRAS_HEADERS.indexOf('movimiento_id_ejecucion') + 1;
  sheet.getRange(rowIdx, estadoCol).setValue('ejecutada');
  sheet.getRange(rowIdx, ejecutadoEnCol).setValue(now.toISOString());
  sheet.getRange(rowIdx, movIdCol).setValue(movId);
  SpreadsheetApp.flush();

  return {
    movimiento_id: movId,
    dedup_key: dedupKey,
    monto: monto,
    usar_ahorrado: usarAhorrado,
    resto_real: monto - usarAhorrado,
    transfer_mov_id: transferMovId,
  };
}

/**
 * Registra un abono incremental hacia una compra planeada (sesión 2026-05-30).
 * MODELO DE TRANSFERENCIA (espejo de aporteFondo + cierra el ciclo §27): crea
 * una transferencia interna desde una cuenta REAL elegida -> compras_proyectadas
 * (CP) y suma el monto al campo `ahorrado` de la compra. CP sube y `ahorrado`
 * sube en el mismo monto, por lo que la conciliacion CP<->ahorrado se mantiene
 * en 0. Al ejecutar la compra, ese ahorro pre-apartado se libera via la
 * transferencia 'cpdevol:' de executeCompraPlaneada.
 *
 * opts: { monto, cuenta_origen?, fecha?, descripcion? }
 */
function aporteCompra(id, opts) {
  opts = opts || {};
  const sheet = ensureComprasSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) throw new Error('compra no encontrada: ' + id);
  const lastCol = Math.max(sheet.getLastColumn(), COMPRAS_HEADERS.length);
  const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  let rowIdx = -1, compra = null;
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(id).trim()) {
      rowIdx = i + 2;
      compra = {};
      COMPRAS_HEADERS.forEach((h, j) => { compra[h] = data[i][j]; });
      break;
    }
  }
  if (rowIdx < 0) throw new Error('compra no encontrada: ' + id);

  const estadoCompra = String(compra.estado || '').trim();
  const terminal = ['ejecutada', 'ejecutada_externa', 'amortizada', 'cancelada'];
  if (terminal.indexOf(estadoCompra) >= 0) {
    throw new Error('No se puede abonar a una compra ya ' + estadoCompra + '.');
  }
  const modoCompra = String(compra.modo || 'wishlist_pre');
  if (modoCompra === 'wishlist_externa') {
    throw new Error('Esta compra ya fue pagada por fuera; no acepta abonos.');
  }

  const monto = toNumber(opts.monto);
  if (!monto || monto <= 0) throw new Error('monto invalido');
  const cuentaOrigen = String(opts.cuenta_origen || 'banco_a_ahorros');

  const now = new Date();
  const fecha = opts.fecha || Utilities.formatDate(now, 'America/Bogota', 'yyyy-MM-dd');
  const hora = Utilities.formatDate(now, 'America/Bogota', 'HH:mm');
  const ymd = fecha.replace(/-/g, '');
  const hm = hora.replace(/:/g, '');
  const movId = 'mov_' + ymd + hm + '_apcp' + String(id).slice(3, 11);
  const dedupKey = 'aportecp:' + String(id) + ':' + ymd + ':' + monto;

  const mov = {
    id: movId,
    fecha,
    hora,
    tipo: 'transferencia',
    cuenta_origen: cuentaOrigen,
    cuenta_destino: 'compras_proyectadas',
    monto: monto,
    moneda: 'COP',
    categoria: '',
    subcategoria: '',
    merchant: '',
    descripcion: opts.descripcion || ('Abono: ' + compra.nombre),
    fuente: 'compra_aporte',
    dedup_key: dedupKey,
    email_msg_id: '',
    creado_en: now.toISOString(),
    notas: 'compra_planeada_id:' + id + ',abono',
  };

  const movSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MOVIMIENTOS_SHEET_NAME);
  if (!movSheet) throw new Error('Pestaña Movimientos no existe');
  const movHeaders = movSheet.getRange(1, 1, 1, movSheet.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const movRow = movHeaders.map(h => mov[h] != null ? mov[h] : '');
  movSheet.appendRow(movRow);

  const nuevoAhorrado = toNumber(compra.ahorrado) + monto;
  const ahorradoCol = COMPRAS_HEADERS.indexOf('ahorrado') + 1;
  sheet.getRange(rowIdx, ahorradoCol).setValue(nuevoAhorrado);
  SpreadsheetApp.flush();

  return { movimiento_id: movId, ahorrado: nuevoAhorrado };
}

// =============================================================================
// LINK COMPRA <-> MOVIMIENTO + LIQUIDACION AMORTIZACION (sesión 2026-05-26 §23)
//
// Tres funciones que cierran el gap de doble conteo §9.10 del DISENO_v2 y
// habilitan el ciclo Caso B (amortización post-compra TC).
//
//   linkCompraToMovement(cpId, movId, opts)
//     Atómico, idempotente. Vincula una compra (modo='wishlist_externa' o
//     'amortizacion_tc') a un movimiento pre-existente. Agrega 'link_compra:'
//     a mov.notas (única source of truth de la asociación) y persiste
//     movimiento_id_ref + cuenta_tc_destino en la compra. Opcionalmente crea
//     transferencia de devolución del ahorrado (solo Caso A).
//
//   liquidateAmortizacion(cpId, opts)
//     Cierra el ciclo Caso B. Crea transferencia compras_proyectadas →
//     cuenta_destino por compra.ahorrado, marca compra como 'amortizada'.
//     Llamable desde dashboard (botón en plan) y desde bot (callback liqamort:).
//
//   listAmortizacionesPendientes(tcId)
//     Helper de lectura para el bot (/amortizar) y el botón inline del workflow
//     'DAVID actualizado trans' cuando entra un pago_tc real.
// =============================================================================

/**
 * Helper interno: busca un mov por id en la pestaña Movimientos.
 * Devuelve { rowIdx, headers, mov } o null si no existe.
 * rowIdx es 1-indexed (listo para getRange).
 */
function _findMovimiento(movId) {
  if (!movId) return null;
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MOVIMIENTOS_SHEET_NAME);
  if (!sheet) throw new Error('Pestaña Movimientos no existe');
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  const lastCol = sheet.getLastColumn();
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); });
  const idxId = headers.indexOf('id');
  if (idxId < 0) throw new Error('Movimientos sin columna id');
  const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][idxId] || '').trim() === String(movId).trim()) {
      const mov = {};
      headers.forEach(function (h, j) { mov[h] = data[i][j]; });
      return { rowIdx: i + 2, headers: headers, mov: mov, sheet: sheet };
    }
  }
  return null;
}

/**
 * Helper interno: hidrata una compra por id desde la pestaña compras_planeadas.
 * Devuelve { rowIdx, compra } o null. rowIdx es 1-indexed.
 */
function _findCompra(cpId) {
  if (!cpId) return null;
  const sheet = ensureComprasSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  const lastCol = Math.max(sheet.getLastColumn(), COMPRAS_HEADERS.length);
  const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(cpId).trim()) {
      const compra = {};
      COMPRAS_HEADERS.forEach(function (h, j) { compra[h] = data[i][j]; });
      // Normalizar modo (retrocompat con filas legacy sin la columna).
      if (!compra.modo) compra.modo = 'wishlist_pre';
      return { rowIdx: i + 2, compra: compra, sheet: sheet };
    }
  }
  return null;
}

/**
 * Vincula una compra a un movimiento pre-existente. Atómico + idempotente.
 *
 * opts:
 *   - mode: 'externa' (Caso A, default) | 'amortizacion' (Caso B)
 *   - devolver_ahorrado_a: id de cuenta líquida (solo Caso A; opcional)
 *   - cuenta_tc_destino: id de TC (REQUERIDO Caso B; debe coincidir con mov.cuenta_origen)
 *
 * Validaciones (orden importa — más baratas primero):
 *   1. Compra existe; estado ∈ COMPRAS_ESTADOS_ACTIVOS_WISHLIST.
 *   2. Mov existe.
 *   3. mov.tipo === 'gasto'. Rechazar pago_tc / transferencia con mensaje didáctico.
 *   4. Caso B: mov.cuenta_origen es tipo='tarjeta_credito' (helper _esCuentaTC §22.1).
 *   5. Caso B: opts.cuenta_tc_destino === mov.cuenta_origen.
 *   6. Idempotency: si mov.notas contiene 'link_compra:'+cpId → already_linked.
 *   7. Rechazar si mov tiene reembolso activo o es split-padre.
 *
 * Side effects (en orden, con rollback en mov.notas si compra falla):
 *   A. mov.notas += ' | link_compra:'+cpId
 *   B. Compra: modo + estado + movimiento_id_ref + (ejecutado_en|cuenta_tc_destino)
 *   C. Caso A con opts.devolver_ahorrado_a: crea transferencia cpdevol:<id>:<ymd>:<monto>
 */
function linkCompraToMovement(cpId, movId, opts) {
  opts = opts || {};
  // 1. Compra
  const cFound = _findCompra(cpId);
  if (!cFound) throw new Error('compra no encontrada: ' + cpId);
  const compra = cFound.compra;
  // Estados vinculables:
  //   - activos de wishlist (planeada/ahorrando/lista) → flujo normal post-creación
  //   - amortizando/ejecutada_externa con movimiento_id_ref VACÍO → flujo atómico
  //     desde addCompraPlaneada (la fila se crea con estado default del modo y
  //     LUEGO se delega aquí; aún no tiene mov_ref).
  const estadoOk = COMPRAS_ESTADOS_ACTIVOS_WISHLIST.indexOf(String(compra.estado)) >= 0;
  const estadoIntermedio = (compra.estado === 'amortizando' || compra.estado === 'ejecutada_externa')
                           && !String(compra.movimiento_id_ref || '').trim();
  if (!estadoOk && !estadoIntermedio) {
    // Idempotency a nivel compra: si ya está linkeada al mismo mov, OK.
    if ((compra.estado === 'amortizando' || compra.estado === 'ejecutada_externa')
        && String(compra.movimiento_id_ref) === String(movId)) {
      return { already_linked: true, cp_id: cpId, mov_id: movId };
    }
    throw new Error('compra ' + cpId + ' no está en estado vinculable (estado=' + compra.estado + ')');
  }
  // 2. Mov
  const mFound = _findMovimiento(movId);
  if (!mFound) throw new Error('movimiento no encontrado: ' + movId);
  const mov = mFound.mov;
  // 3. Tipo
  if (String(mov.tipo) !== 'gasto') {
    throw new Error('No podés vincular una compra a un mov tipo "' + mov.tipo + '". Solo gastos son vinculables — un pago_tc no es una compra (eso es saldar deuda), una transferencia tampoco. Si la compra fue por TC, capturala como gasto y vinculala aquí.');
  }
  // 4. Caso B: cuenta_origen debe ser TC
  const mode = opts.mode === 'amortizacion' ? 'amortizacion' : 'externa';
  if (mode === 'amortizacion') {
    if (!_esCuentaTC(mov.cuenta_origen)) {
      throw new Error('modo=amortizacion_tc requiere que el mov tenga cuenta_origen tipo tarjeta_credito (recibido: ' + mov.cuenta_origen + '). Si pagaste con BC/Nu/efectivo, usá modo wishlist_externa.');
    }
    // 5. cuenta_tc_destino debe coincidir
    if (opts.cuenta_tc_destino && String(opts.cuenta_tc_destino) !== String(mov.cuenta_origen)) {
      throw new Error('cuenta_tc_destino (' + opts.cuenta_tc_destino + ') no coincide con mov.cuenta_origen (' + mov.cuenta_origen + ')');
    }
  }
  // 6. Idempotency
  const notasActual = String(mov.notas || '');
  const linkTag = 'link_compra:' + cpId;
  if (notasActual.indexOf(linkTag) >= 0) {
    return { already_linked: true, cp_id: cpId, mov_id: movId };
  }
  // Anti-misuse: si el mov YA está linkeado a OTRA compra, rechazar (split 1-a-N
  // está fuera de scope v1; ver Out of scope §11 del plan).
  if (/link_compra:cp_/.test(notasActual)) {
    throw new Error('Este movimiento ya está vinculado a otra compra. Multi-vínculo 1-a-N es v2.');
  }
  // 7. Reembolso activo / split-padre
  if (/(^|[,\s|])parcial:/i.test(notasActual) ||
      notasActual.indexOf('reembolso_pendiente') >= 0) {
    throw new Error('No se puede vincular: el movimiento tiene un reembolso activo. Cerrá el ciclo de reembolso primero.');
  }
  if (notasActual.indexOf('split_parent') >= 0 ||
      notasActual.indexOf('split_pago_padre:') >= 0) {
    throw new Error('No se puede vincular: el movimiento es un split-padre. Vinculá las filas hijas individualmente.');
  }

  // Side effects (rollback manual si falla compra).
  // A. mov.notas
  const movNotasIdx = mFound.headers.indexOf('notas');
  if (movNotasIdx < 0) throw new Error('Movimientos sin columna notas');
  const notasNuevas = notasActual ? (notasActual + ' | ' + linkTag) : linkTag;
  mFound.sheet.getRange(mFound.rowIdx, movNotasIdx + 1).setValue(notasNuevas);

  // B. Compra
  const now = new Date();
  const updates = {};
  if (mode === 'externa') {
    updates.modo = 'wishlist_externa';
    updates.estado = 'ejecutada_externa';
    updates.movimiento_id_ref = movId;
    updates.ejecutado_en = now.toISOString();
  } else {
    updates.modo = 'amortizacion_tc';
    updates.estado = 'amortizando';
    updates.movimiento_id_ref = movId;
    updates.cuenta_tc_destino = opts.cuenta_tc_destino || mov.cuenta_origen;
    // ejecutado_en queda vacío hasta amortizada.
  }
  try {
    Object.keys(updates).forEach(function (k) {
      const ci = COMPRAS_HEADERS.indexOf(k);
      if (ci < 0) return;
      cFound.sheet.getRange(cFound.rowIdx, ci + 1).setValue(updates[k]);
    });
  } catch (err) {
    // Rollback mov.notas si la actualización de compra falla.
    mFound.sheet.getRange(mFound.rowIdx, movNotasIdx + 1).setValue(notasActual);
    SpreadsheetApp.flush();
    throw new Error('Error actualizando compra; rollback ejecutado. Detalle: ' + err);
  }

  // C. Caso A: devolución opcional del ahorrado a cuenta líquida.
  let transferId = null;
  if (mode === 'externa' && opts.devolver_ahorrado_a) {
    const ahorrado = toNumber(compra.ahorrado);
    if (ahorrado > 0) {
      const fecha = Utilities.formatDate(now, 'America/Bogota', 'yyyy-MM-dd');
      const hora = Utilities.formatDate(now, 'America/Bogota', 'HH:mm');
      const ymd = fecha.replace(/-/g, '');
      const dedupKey = 'cpdevol:' + cpId + ':' + ymd + ':' + ahorrado;
      const result = addMovimientoManual({
        tipo: 'transferencia',
        cuenta_origen: 'compras_proyectadas',
        cuenta_destino: String(opts.devolver_ahorrado_a),
        monto: ahorrado,
        fecha: fecha,
        hora: hora,
        descripcion: 'Devolución earmark — ' + String(compra.nombre || ''),
        fuente: 'link_compra_externa',
        dedup_key: dedupKey,
        notas: 'devolucion_de:' + cpId,
      });
      transferId = result.id;
    }
  }
  SpreadsheetApp.flush();
  return {
    ok: true,
    cp_id: cpId,
    mov_id: movId,
    mode: mode,
    estado: updates.estado,
    transfer_id: transferId,
  };
}

/**
 * Liquida una amortización: cierra el ciclo Caso B cuando el pago_tc real
 * ya ocurrió y los earmarks de compras_proyectadas pueden moverse a la
 * cuenta líquida desde donde el banco realmente sacó el dinero.
 *
 * Crea: transferencia compras_proyectadas → opts.cuenta_destino por
 * compra.ahorrado con dedup_key='cpamort:<cpId>:<ymd>:<monto>'.
 * Marca: compra.estado='amortizada', compra.ejecutado_en=now.
 *
 * Si compra.ahorrado === 0, NO crea transferencia (solo cambia estado).
 *
 * opts:
 *   - cuenta_destino: id cuenta líquida (default 'banco_a_ahorros').
 *   - fecha: ymd (default = hoy en Bogotá).
 */
function liquidateAmortizacion(cpId, opts) {
  opts = opts || {};
  const cFound = _findCompra(cpId);
  if (!cFound) throw new Error('compra no encontrada: ' + cpId);
  const compra = cFound.compra;
  if (compra.modo !== 'amortizacion_tc') {
    throw new Error('liquidate_amortizacion solo aplica a compras con modo=amortizacion_tc (recibido: modo=' + compra.modo + ')');
  }
  if (compra.estado === 'amortizada') {
    return { already_liquidated: true, cp_id: cpId };
  }
  if (compra.estado !== 'amortizando') {
    throw new Error('compra en estado ' + compra.estado + ' no puede liquidarse (esperado: amortizando)');
  }
  const now = new Date();
  const fecha = String(opts.fecha || Utilities.formatDate(now, 'America/Bogota', 'yyyy-MM-dd'));
  const ymd = fecha.replace(/-/g, '');
  const ahorrado = toNumber(compra.ahorrado);
  const cuentaDestino = String(opts.cuenta_destino || 'banco_a_ahorros');
  let transferId = null;
  if (ahorrado > 0) {
    const dedupKey = 'cpamort:' + cpId + ':' + ymd + ':' + ahorrado;
    const hora = Utilities.formatDate(now, 'America/Bogota', 'HH:mm');
    const result = addMovimientoManual({
      tipo: 'transferencia',
      cuenta_origen: 'compras_proyectadas',
      cuenta_destino: cuentaDestino,
      monto: ahorrado,
      fecha: fecha,
      hora: hora,
      descripcion: 'Liquidación amortización — ' + String(compra.nombre || ''),
      fuente: 'liquidate_amortizacion',
      dedup_key: dedupKey,
      notas: 'liquida_amortizacion:' + cpId,
    });
    transferId = result.id;
  }
  // Mark estado=amortizada
  const idxEstado      = COMPRAS_HEADERS.indexOf('estado');
  const idxEjecutadoEn = COMPRAS_HEADERS.indexOf('ejecutado_en');
  if (idxEstado >= 0)      cFound.sheet.getRange(cFound.rowIdx, idxEstado + 1).setValue('amortizada');
  if (idxEjecutadoEn >= 0) cFound.sheet.getRange(cFound.rowIdx, idxEjecutadoEn + 1).setValue(now.toISOString());
  SpreadsheetApp.flush();
  return {
    ok: true,
    cp_id: cpId,
    transfer_id: transferId,
    ahorrado: ahorrado,
    cuenta_destino: cuentaDestino,
  };
}

/**
 * Lista amortizaciones activas (estado='amortizando', modo='amortizacion_tc').
 * Si tcId está presente, filtra por cuenta_tc_destino === tcId.
 * Usado por: bot /amortizar y botón inline en pago_tc saliente.
 */
function listAmortizacionesPendientes(tcId) {
  return readComprasPlaneadas().filter(function (c) {
    if (c.modo !== 'amortizacion_tc') return false;
    if (c.estado !== 'amortizando') return false;
    if (tcId && String(c.cuenta_tc_destino) !== String(tcId)) return false;
    return true;
  }).map(function (c) {
    return {
      id: c.id,
      nombre: c.nombre,
      ahorrado: c.ahorrado,
      monto_estimado: c.monto_estimado,
      movimiento_id_ref: c.movimiento_id_ref,
      cuenta_tc_destino: c.cuenta_tc_destino,
    };
  });
}

// =============================================================================

// =============================================================================
// RECURRENTES — CRUD
// =============================================================================

function readRecurrentes() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(RECURRENTES_SHEET_NAME);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const lastCol = Math.max(sheet.getLastColumn(), RECURRENTES_HEADERS.length);
  const all = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  const headers = all[0].map(h => String(h).trim());
  const out = [];
  for (let r = 1; r < all.length; r++) {
    const row = all[r];
    if (!row[0]) continue;
    const o = {};
    headers.forEach((h, i) => { o[h] = row[i]; });
    o.monto = toNumber(o.monto);
    o.dia_mes = parseInt(String(o.dia_mes).replace(/[^\d]/g, ''), 10) || 1;
    o.activo = String(o.activo).toUpperCase() === 'TRUE';
    out.push(o);
  }
  return out;
}

function genRecurrenteId() {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 6);
  return 'rec_' + (t + r).slice(0, 12);
}

function ensureRecurrentesSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(RECURRENTES_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(RECURRENTES_SHEET_NAME);
    sheet.getRange(1, 1, 1, RECURRENTES_HEADERS.length).setValues([RECURRENTES_HEADERS]);
    sheet.getRange(1, 1, 1, RECURRENTES_HEADERS.length).setFontWeight('bold').setBackground('#f3f3f3');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

/**
 * MIGRACIÓN — agrega columnas regla_dia y patron_match a recurrentes y
 * configura las filas de nómina con su regla y patrón.
 *
 * Idempotente: corre solo lo que falte. Se puede llamar múltiples veces sin
 * efectos secundarios.
 *
 * Cómo correrla:
 *   1. Abrir Apps Script del Sheet
 *   2. Seleccionar la función `migrateRecurrentesReglaDia` en el dropdown
 *   3. Click "Ejecutar"
 *   4. Verificar el log: debería decir "✓ Migración completa"
 *
 * Cambios que aplica:
 *   - Agrega columnas 'regla_dia' y 'patron_match' al header si no existen
 *   - rec_nomina_q1: dia_mes=14, regla_dia='dia_habil_anterior', patron_match='nomina'
 *   - rec_nomina_q2: regla_dia='nomina_q2_habil', patron_match='nomina'
 */
function migrateRecurrentesReglaDia() {
  const sheet = ensureRecurrentesSheet();
  const lastRow = sheet.getLastRow();

  // PASO 1: asegurar columnas regla_dia y patron_match
  function asegurarColumna(nombre) {
    const lastCol = sheet.getLastColumn();
    const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
    if (headers.indexOf(nombre) >= 0) {
      Logger.log('  · Columna ' + nombre + ' ya existe');
      return;
    }
    sheet.getRange(1, lastCol + 1).setValue(nombre);
    sheet.getRange(1, lastCol + 1).setFontWeight('bold').setBackground('#f3f3f3');
    Logger.log('  + Agregada columna ' + nombre + ' en posición ' + (lastCol + 1));
  }
  asegurarColumna('regla_dia');
  asegurarColumna('patron_match');

  // Re-leer headers después de los posibles cambios
  const headersNuevo = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const idCol = headersNuevo.indexOf('id');
  const diaMesCol = headersNuevo.indexOf('dia_mes');
  const reglaColFinal = headersNuevo.indexOf('regla_dia');
  const patronCol = headersNuevo.indexOf('patron_match');

  if (idCol < 0 || diaMesCol < 0 || reglaColFinal < 0 || patronCol < 0) {
    throw new Error('Headers requeridos no encontrados: id=' + idCol + ' dia_mes=' + diaMesCol + ' regla_dia=' + reglaColFinal + ' patron_match=' + patronCol);
  }

  // PASO 2: actualizar filas de nómina
  if (lastRow < 2) {
    Logger.log('  · Sin filas para migrar');
    return;
  }
  const data = sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn()).getValues();
  const updates = [
    { id: 'rec_nomina_q1', dia_mes: 14, regla_dia: 'dia_habil_anterior', patron_match: 'nomina' },
    { id: 'rec_nomina_q2', dia_mes: 30, regla_dia: 'nomina_q2_habil',    patron_match: 'nomina' },
  ];

  let cambios = 0;
  updates.forEach(u => {
    for (let i = 0; i < data.length; i++) {
      if (String(data[i][idCol]).trim() !== u.id) continue;
      const filaRow = i + 2;
      const diaActual = parseInt(String(data[i][diaMesCol]).replace(/[^\d]/g, ''), 10);
      const reglaActual = String(data[i][reglaColFinal] || '').trim();
      const patronActual = String(data[i][patronCol] || '').trim();

      if (diaActual !== u.dia_mes) {
        sheet.getRange(filaRow, diaMesCol + 1).setValue(u.dia_mes);
        Logger.log('  + ' + u.id + ': dia_mes ' + diaActual + ' → ' + u.dia_mes);
        cambios++;
      }
      if (reglaActual !== u.regla_dia) {
        sheet.getRange(filaRow, reglaColFinal + 1).setValue(u.regla_dia);
        Logger.log('  + ' + u.id + ': regla_dia "' + reglaActual + '" → "' + u.regla_dia + '"');
        cambios++;
      }
      if (patronActual !== u.patron_match) {
        sheet.getRange(filaRow, patronCol + 1).setValue(u.patron_match);
        Logger.log('  + ' + u.id + ': patron_match "' + patronActual + '" → "' + u.patron_match + '"');
        cambios++;
      }
      break;
    }
  });

  SpreadsheetApp.flush();
  Logger.log('✓ Migración completa. ' + cambios + ' cambio(s) aplicados.');
  return { ok: true, cambios };
}

function addRecurrente(r) {
  const sheet = ensureRecurrentesSheet();
  if (!r.descripcion || !r.monto) {
    throw new Error('descripcion y monto son obligatorios');
  }
  const id = r.id && String(r.id).trim() ? String(r.id).trim() : genRecurrenteId();
  const dia = parseInt(String(r.dia_mes).replace(/[^\d]/g, ''), 10) || 1;
  const reglaDia = RECURRENTES_REGLAS_DIA.indexOf(r.regla_dia) >= 0 ? r.regla_dia : '';
  const row = [
    id,
    RECURRENTES_TIPOS.indexOf(r.tipo) >= 0 ? r.tipo : 'gasto',
    String(r.categoria || ''),
    String(r.subcategoria || ''),
    toNumber(r.monto),
    Math.max(1, Math.min(31, dia)),
    String(r.cuenta || ''),
    String(r.descripcion || '').slice(0, 200),
    (r.activo === false || String(r.activo).toUpperCase() === 'FALSE') ? 'FALSE' : 'TRUE',
    String(r.notas || ''),
    reglaDia,
    String(r.patron_match || '').slice(0, 100),
  ];
  sheet.appendRow(row);
  SpreadsheetApp.flush();
  return readRecurrentes().find(x => x.id === id);
}

function updateRecurrente(id, fields) {
  if (!id) throw new Error('id requerido');
  const sheet = ensureRecurrentesSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  const data = sheet.getRange(2, 1, lastRow - 1, RECURRENTES_HEADERS.length).getValues();
  let rowIdx = -1;
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(id).trim()) {
      rowIdx = i + 2;
      break;
    }
  }
  if (rowIdx < 0) return false;

  const ALLOWED = {
    tipo:         v => RECURRENTES_TIPOS.indexOf(v) >= 0 ? v : 'gasto',
    categoria:    v => String(v || ''),
    subcategoria: v => String(v || ''),
    monto:        v => toNumber(v),
    dia_mes:      v => Math.max(1, Math.min(31, parseInt(String(v).replace(/[^\d]/g, ''), 10) || 1)),
    cuenta:       v => String(v || ''),
    descripcion:  v => String(v || '').slice(0, 200),
    activo:       v => (v === false || String(v).toUpperCase() === 'FALSE') ? 'FALSE' : 'TRUE',
    notas:        v => String(v || ''),
    regla_dia:    v => RECURRENTES_REGLAS_DIA.indexOf(v) >= 0 ? v : '',
    patron_match: v => String(v || '').slice(0, 100),
  };
  Object.entries(fields).forEach(([k, v]) => {
    if (!(k in ALLOWED)) return;
    const ci = RECURRENTES_HEADERS.indexOf(k);
    if (ci < 0) return;
    sheet.getRange(rowIdx, ci + 1).setValue(ALLOWED[k](v));
  });
  SpreadsheetApp.flush();
  return true;
}

function deleteRecurrente(id) {
  if (!id) throw new Error('id requerido');
  const sheet = ensureRecurrentesSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  const data = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(id).trim()) {
      sheet.deleteRow(i + 2);
      SpreadsheetApp.flush();
      return true;
    }
  }
  return false;
}

// Vincula manualmente un movimiento real con la ocurrencia esperada de una
// recurrente en una fecha específica. Se materializa como una nota
// `link_recurrente:<recurrente_id>:<fecha_esperada_ymd>` en el campo `notas`
// del movimiento. recurrenteYaAplicado() en app.js detecta esa nota y
// suprime el evento esperado del calendario para evitar doble conteo.
//
// Caso de uso: nómina esperada el día 30 pero el banco la paga el día 28
// por fin de semana. El user toca "Vincular" en el evento del 30 → escoge
// la nómina del 28 → esta función guarda el vínculo.
//
// Idempotente: si el vínculo ya existe en las notas, devuelve already=true
// sin tocar nada.
function linkMovimientoARecurrente(movId, recurrenteId, fechaEsperada) {
  if (!movId) throw new Error('movimiento_id requerido');
  if (!recurrenteId) throw new Error('recurrente_id requerido');
  if (!fechaEsperada || !/^\d{4}-\d{2}-\d{2}$/.test(String(fechaEsperada))) {
    throw new Error('fecha_esperada inválida (YYYY-MM-DD)');
  }
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MOVIMIENTOS_SHEET_NAME);
  if (!sheet) throw new Error('Pestaña Movimientos no existe');
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
  const idCol = headers.indexOf('id');
  const notasCol = headers.indexOf('notas');
  if (idCol < 0) throw new Error('columna id no encontrada en Movimientos');
  if (notasCol < 0) throw new Error('columna notas no encontrada en Movimientos');
  if (lastRow < 2) return { ok: false, error: 'sin movimientos' };

  const ids = sheet.getRange(2, idCol + 1, lastRow - 1, 1).getValues();
  let rowIdx = -1;
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]).trim() === String(movId).trim()) {
      rowIdx = i + 2;
      break;
    }
  }
  if (rowIdx < 0) return { ok: false, error: 'movimiento no encontrado' };

  const notasActuales = String(sheet.getRange(rowIdx, notasCol + 1).getValue() || '');
  const tag = 'link_recurrente:' + String(recurrenteId) + ':' + String(fechaEsperada);
  if (notasActuales.indexOf(tag) >= 0) {
    return { ok: true, already: true, tag: tag };
  }
  const nuevasNotas = notasActuales ? (notasActuales + ',' + tag) : tag;
  sheet.getRange(rowIdx, notasCol + 1).setValue(nuevasNotas);
  SpreadsheetApp.flush();
  return { ok: true, already: false, tag: tag, notas: nuevasNotas };
}

// =============================================================================
// CUENTAS — actualizar dia_corte / dia_pago de TCs
// =============================================================================

function updateCuentaTC(cuenta_id, dia_corte, dia_pago) {
  if (!cuenta_id) throw new Error('cuenta_id requerido');
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CUENTAS_SHEET_NAME);
  if (!sheet) throw new Error('Pestaña Cuentas no existe');
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
  const idCol = headers.indexOf('cuenta_id');
  const corteCol = headers.indexOf('dia_corte');
  const pagoCol = headers.indexOf('dia_pago');
  if (idCol < 0) throw new Error('columna cuenta_id no encontrada');
  if (corteCol < 0 || pagoCol < 0) throw new Error('columnas dia_corte / dia_pago no existen — corre setupEstructuraV2 primero');

  const ids = sheet.getRange(2, idCol + 1, lastRow - 1, 1).getValues();
  let rowIdx = -1;
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]).trim() === String(cuenta_id).trim()) {
      rowIdx = i + 2;
      break;
    }
  }
  if (rowIdx < 0) return false;

  const corte = parseInt(String(dia_corte).replace(/[^\d]/g, ''), 10);
  const pago  = parseInt(String(dia_pago).replace(/[^\d]/g, ''), 10);
  if (corte >= 1 && corte <= 31) sheet.getRange(rowIdx, corteCol + 1).setValue(corte);
  if (pago >= 1 && pago <= 31)   sheet.getRange(rowIdx, pagoCol + 1).setValue(pago);
  SpreadsheetApp.flush();
  return true;
}

// =============================================================================
// FONDOS (sinking funds) — CRUD + aporte + ejecución
// =============================================================================

function readFondos() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(FONDOS_SHEET_NAME);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const lastCol = Math.max(sheet.getLastColumn(), FONDOS_HEADERS.length);
  const all = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  const headers = all[0].map(h => String(h).trim());
  const out = [];
  for (let r = 1; r < all.length; r++) {
    const row = all[r];
    if (!row[0]) continue;
    const o = {};
    headers.forEach((h, i) => { o[h] = row[i]; });
    o.monto_objetivo = toNumber(o.monto_objetivo);
    o.aporte_mensual = toNumber(o.aporte_mensual);
    o.ahorrado_actual = toNumber(o.ahorrado_actual);
    o.dia_aporte = parseInt(String(o.dia_aporte).replace(/[^\d]/g, ''), 10) || 1;
    if (o.fecha_uso_prevista instanceof Date) {
      o.fecha_uso_prevista = Utilities.formatDate(o.fecha_uso_prevista, 'America/Bogota', 'yyyy-MM-dd');
    } else {
      o.fecha_uso_prevista = String(o.fecha_uso_prevista || '');
    }
    if (o.creado_en instanceof Date) o.creado_en = o.creado_en.toISOString();
    if (o.ejecutado_en instanceof Date) o.ejecutado_en = o.ejecutado_en.toISOString();
    out.push(o);
  }
  return out;
}

function genFondoId() {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 6);
  return 'fnd_' + (t + r).slice(0, 12);
}

function ensureFondosSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(FONDOS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(FONDOS_SHEET_NAME);
    sheet.getRange(1, 1, 1, FONDOS_HEADERS.length).setValues([FONDOS_HEADERS]);
    sheet.getRange(1, 1, 1, FONDOS_HEADERS.length).setFontWeight('bold').setBackground('#f3f3f3');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function addFondo(f) {
  const sheet = ensureFondosSheet();
  if (!f.nombre || !f.monto_objetivo) {
    throw new Error('nombre y monto_objetivo son obligatorios');
  }
  const id = genFondoId();
  const now = new Date().toISOString();
  const dia = parseInt(String(f.dia_aporte).replace(/[^\d]/g, ''), 10) || 1;
  const row = [
    id,
    String(f.nombre).slice(0, 200),
    toNumber(f.monto_objetivo),
    String(f.fecha_uso_prevista || ''),
    FONDOS_PERIODICIDADES.indexOf(f.periodicidad) >= 0 ? f.periodicidad : 'unica',
    toNumber(f.aporte_mensual || 0),
    Math.max(1, Math.min(31, dia)),
    toNumber(f.ahorrado_actual || 0),
    String(f.cuenta_origen_aporte || 'banco_a_ahorros'),
    String(f.cuenta_fondo || ''),
    String(f.categoria_gasto || ''),
    String(f.subcategoria_gasto || ''),
    FONDOS_ESTADOS.indexOf(f.estado) >= 0 ? f.estado : 'activo',
    String(f.notas || ''),
    now,
    '',
    '',
  ];
  sheet.appendRow(row);
  SpreadsheetApp.flush();
  return readFondos().find(x => x.id === id);
}

function updateFondo(id, fields) {
  if (!id) throw new Error('id requerido');
  const sheet = ensureFondosSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  const data = sheet.getRange(2, 1, lastRow - 1, FONDOS_HEADERS.length).getValues();
  let rowIdx = -1;
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(id).trim()) {
      rowIdx = i + 2;
      break;
    }
  }
  if (rowIdx < 0) return false;

  const ALLOWED = {
    nombre:                v => String(v || '').slice(0, 200),
    monto_objetivo:        v => toNumber(v),
    fecha_uso_prevista:    v => String(v || ''),
    periodicidad:          v => FONDOS_PERIODICIDADES.indexOf(v) >= 0 ? v : 'unica',
    aporte_mensual:        v => toNumber(v),
    dia_aporte:            v => Math.max(1, Math.min(31, parseInt(String(v).replace(/[^\d]/g, ''), 10) || 1)),
    ahorrado_actual:       v => toNumber(v),
    cuenta_origen_aporte:  v => String(v || ''),
    cuenta_fondo:          v => String(v || ''),
    categoria_gasto:       v => String(v || ''),
    subcategoria_gasto:    v => String(v || ''),
    estado:                v => FONDOS_ESTADOS.indexOf(v) >= 0 ? v : 'activo',
    notas:                 v => String(v || ''),
    ejecutado_en:          v => String(v || ''),
  };
  Object.entries(fields).forEach(([k, v]) => {
    if (!(k in ALLOWED)) return;
    const ci = FONDOS_HEADERS.indexOf(k);
    if (ci < 0) return;
    sheet.getRange(rowIdx, ci + 1).setValue(ALLOWED[k](v));
  });
  SpreadsheetApp.flush();
  return true;
}

function deleteFondo(id) {
  if (!id) throw new Error('id requerido');
  const sheet = ensureFondosSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  const data = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(id).trim()) {
      sheet.deleteRow(i + 2);
      SpreadsheetApp.flush();
      return true;
    }
  }
  return false;
}

// =============================================================================
// METAS — objetivos de saldo/deuda/patrimonio. CRUD simple (sin operaciones
// atómicas: el progreso se calcula en el frontend con saldos actuales).
// =============================================================================

function ensureMetasSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(METAS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(METAS_SHEET_NAME);
    sheet.getRange(1, 1, 1, METAS_HEADERS.length).setValues([METAS_HEADERS]);
    sheet.getRange(1, 1, 1, METAS_HEADERS.length).setFontWeight('bold').setBackground('#f3f3f3');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function readMetas() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(METAS_SHEET_NAME);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const lastCol = Math.max(sheet.getLastColumn(), METAS_HEADERS.length);
  const all = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  const headers = all[0].map(h => String(h).trim());
  const out = [];
  for (let r = 1; r < all.length; r++) {
    const row = all[r];
    if (!row[0]) continue;
    const o = {};
    headers.forEach((h, i) => { o[h] = row[i]; });
    o.monto_objetivo = toNumber(o.monto_objetivo);
    o.valor_inicial = toNumber(o.valor_inicial);
    o.aporte_mensual_sugerido = toNumber(o.aporte_mensual_sugerido);
    o.cuentas_tracked = String(o.cuentas_tracked || '');
    if (o.fecha_limite instanceof Date) {
      o.fecha_limite = Utilities.formatDate(o.fecha_limite, 'America/Bogota', 'yyyy-MM-dd');
    } else {
      o.fecha_limite = String(o.fecha_limite || '');
    }
    if (o.creado_en instanceof Date) o.creado_en = o.creado_en.toISOString();
    if (o.cumplido_en instanceof Date) o.cumplido_en = o.cumplido_en.toISOString();
    out.push(o);
  }
  return out;
}

function genMetaId() {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 6);
  return 'meta_' + (t + r).slice(0, 12);
}

function addMeta(m) {
  const sheet = ensureMetasSheet();
  if (!m.nombre || !m.monto_objetivo) {
    throw new Error('nombre y monto_objetivo son obligatorios');
  }
  const tipo = METAS_TIPOS.indexOf(m.tipo) >= 0 ? m.tipo : 'ahorro';
  const estado = METAS_ESTADOS.indexOf(m.estado) >= 0 ? m.estado : 'activa';
  const prioridad = METAS_PRIORIDADES.indexOf(m.prioridad) >= 0 ? m.prioridad : 'media';
  const id = genMetaId();
  const now = new Date().toISOString();
  const row = [
    id,
    String(m.nombre).slice(0, 200),
    tipo,
    toNumber(m.monto_objetivo),
    String(m.fecha_limite || ''),
    String(m.cuentas_tracked || ''),
    toNumber(m.valor_inicial || 0),
    toNumber(m.aporte_mensual_sugerido || 0),
    estado,
    prioridad,
    String(m.notas || ''),
    now,
    '',
  ];
  sheet.appendRow(row);
  SpreadsheetApp.flush();
  return readMetas().find(x => x.id === id);
}

function updateMeta(id, fields) {
  if (!id) throw new Error('id requerido');
  const sheet = ensureMetasSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  const data = sheet.getRange(2, 1, lastRow - 1, METAS_HEADERS.length).getValues();
  let rowIdx = -1;
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(id).trim()) {
      rowIdx = i + 2;
      break;
    }
  }
  if (rowIdx < 0) return false;

  const ALLOWED = {
    nombre:                  v => String(v || '').slice(0, 200),
    tipo:                    v => METAS_TIPOS.indexOf(v) >= 0 ? v : 'ahorro',
    monto_objetivo:          v => toNumber(v),
    fecha_limite:            v => String(v || ''),
    cuentas_tracked:         v => String(v || ''),
    valor_inicial:           v => toNumber(v),
    aporte_mensual_sugerido: v => toNumber(v),
    estado:                  v => METAS_ESTADOS.indexOf(v) >= 0 ? v : 'activa',
    prioridad:               v => METAS_PRIORIDADES.indexOf(v) >= 0 ? v : 'media',
    notas:                   v => String(v || ''),
    cumplido_en:             v => String(v || ''),
  };
  Object.entries(fields).forEach(([k, v]) => {
    if (!(k in ALLOWED)) return;
    const ci = METAS_HEADERS.indexOf(k);
    if (ci < 0) return;
    sheet.getRange(rowIdx, ci + 1).setValue(ALLOWED[k](v));
  });
  // Side effect: si pasó a estado=cumplida y no había cumplido_en, llenarlo.
  if (fields.estado === 'cumplida' && !fields.cumplido_en) {
    const ci = METAS_HEADERS.indexOf('cumplido_en');
    if (ci >= 0) sheet.getRange(rowIdx, ci + 1).setValue(new Date().toISOString());
  }
  SpreadsheetApp.flush();
  return true;
}

function deleteMeta(id) {
  if (!id) throw new Error('id requerido');
  const sheet = ensureMetasSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  const data = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(id).trim()) {
      sheet.deleteRow(i + 2);
      SpreadsheetApp.flush();
      return true;
    }
  }
  return false;
}

/**
 * Crea una transferencia interna desde cuenta_origen_aporte → cuenta_fondo,
 * y suma al campo ahorrado_actual del fondo. Útil cuando se hace el aporte
 * mensual real (manual o programado).
 *
 * opts: { monto, fecha?, descripcion? }
 */
function aporteFondo(id, opts) {
  opts = opts || {};
  const fondos = readFondos();
  const fondo = fondos.find(f => f.id === id);
  if (!fondo) throw new Error('fondo no encontrado: ' + id);
  if (fondo.estado !== 'activo' && fondo.estado !== 'completado') {
    throw new Error('fondo no acepta aportes en estado: ' + fondo.estado);
  }

  const monto = toNumber(opts.monto || fondo.aporte_mensual);
  if (!monto || monto <= 0) throw new Error('monto inválido');

  const now = new Date();
  const fecha = opts.fecha || Utilities.formatDate(now, 'America/Bogota', 'yyyy-MM-dd');
  const hora = Utilities.formatDate(now, 'America/Bogota', 'HH:mm');
  const ymd = fecha.replace(/-/g, '');
  const hm = hora.replace(/:/g, '');
  const movId = 'mov_' + ymd + hm + '_apo' + String(id).slice(4, 12);
  const dedupKey = 'aporte:' + id + ':' + ymd + ':' + monto;

  const mov = {
    id: movId,
    fecha,
    hora,
    tipo: 'transferencia',
    cuenta_origen: fondo.cuenta_origen_aporte || 'banco_a_ahorros',
    cuenta_destino: fondo.cuenta_fondo || '',
    monto,
    moneda: 'COP',
    categoria: '',
    subcategoria: '',
    merchant: '',
    descripcion: opts.descripcion || `Aporte ${fondo.nombre}`,
    fuente: 'fondo_aporte',
    dedup_key: dedupKey,
    email_msg_id: '',
    creado_en: now.toISOString(),
    notas: 'fondo_id:' + id,
  };

  // Append a Movimientos
  const movSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MOVIMIENTOS_SHEET_NAME);
  if (!movSheet) throw new Error('Pestaña Movimientos no existe');
  const movHeaders = movSheet.getRange(1, 1, 1, movSheet.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const movRow = movHeaders.map(h => mov[h] != null ? mov[h] : '');
  movSheet.appendRow(movRow);

  // Sumar al ahorrado_actual
  const nuevoAhorrado = toNumber(fondo.ahorrado_actual) + monto;
  const fondoCompleto = nuevoAhorrado >= toNumber(fondo.monto_objetivo);
  updateFondo(id, {
    ahorrado_actual: nuevoAhorrado,
    estado: fondoCompleto ? 'completado' : fondo.estado,
  });

  return { movimiento_id: movId, ahorrado_actual: nuevoAhorrado, completo: fondoCompleto };
}

/**
 * Ejecuta el fondo: crea Movimientos tipo=gasto desde cuenta_fondo, marca
 * estado=ejecutado y guarda movimiento_id_ejecucion + ejecutado_en.
 *
 * opts: { fecha?, monto_real?, descripcion?, categoria?, subcategoria? }
 */
function executeFondo(id, opts) {
  opts = opts || {};
  const fondos = readFondos();
  const fondo = fondos.find(f => f.id === id);
  if (!fondo) throw new Error('fondo no encontrado: ' + id);
  if (fondo.estado === 'ejecutado') {
    return { already_executed: true, movimiento_id: fondo.movimiento_id_ejecucion };
  }

  const monto = toNumber(opts.monto_real != null ? opts.monto_real : fondo.monto_objetivo);
  if (!monto || monto <= 0) throw new Error('monto inválido');

  const now = new Date();
  const fecha = opts.fecha || Utilities.formatDate(now, 'America/Bogota', 'yyyy-MM-dd');
  const hora = Utilities.formatDate(now, 'America/Bogota', 'HH:mm');
  const ymd = fecha.replace(/-/g, '');
  const hm = hora.replace(/:/g, '');
  const movId = 'mov_' + ymd + hm + '_fnd' + String(id).slice(4, 12);
  const dedupKey = 'fondo:' + id + ':' + ymd + ':' + monto;

  const mov = {
    id: movId,
    fecha,
    hora,
    tipo: 'gasto',
    cuenta_origen: fondo.cuenta_fondo || fondo.cuenta_origen_aporte || 'banco_a_ahorros',
    cuenta_destino: '',
    monto,
    moneda: 'COP',
    categoria: String(opts.categoria || fondo.categoria_gasto || ''),
    subcategoria: String(opts.subcategoria || fondo.subcategoria_gasto || ''),
    merchant: '',
    descripcion: String(opts.descripcion || fondo.nombre),
    fuente: 'fondo_ejecucion',
    dedup_key: dedupKey,
    email_msg_id: '',
    creado_en: now.toISOString(),
    notas: 'fondo_id:' + id,
  };

  const movSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MOVIMIENTOS_SHEET_NAME);
  if (!movSheet) throw new Error('Pestaña Movimientos no existe');
  const movHeaders = movSheet.getRange(1, 1, 1, movSheet.getLastColumn()).getValues()[0].map(h => String(h).trim());
  const movRow = movHeaders.map(h => mov[h] != null ? mov[h] : '');
  movSheet.appendRow(movRow);

  updateFondo(id, {
    estado: 'ejecutado',
    ejecutado_en: now.toISOString(),
  });
  // movimiento_id_ejecucion no está en ALLOWED de updateFondo (correcto: solo lo seteamos acá)
  // por eso lo escribimos directo:
  const sheet = ensureFondosSheet();
  const lastRow = sheet.getLastRow();
  const data = sheet.getRange(2, 1, lastRow - 1, FONDOS_HEADERS.length).getValues();
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(id).trim()) {
      const col = FONDOS_HEADERS.indexOf('movimiento_id_ejecucion') + 1;
      sheet.getRange(i + 2, col).setValue(movId);
      break;
    }
  }
  SpreadsheetApp.flush();

  return { movimiento_id: movId, dedup_key: dedupKey, monto: monto };
}

// =============================================================================
// OBLIGACIONES DE PAGO — tracking de estados (pagado/parcial/aplazado/cancelado)
// =============================================================================

function readObligaciones() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(OBLIGACIONES_SHEET_NAME);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const lastCol = Math.max(sheet.getLastColumn(), OBLIGACIONES_HEADERS.length);
  const all = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  const headers = all[0].map(h => String(h).trim());
  const out = [];
  for (let r = 1; r < all.length; r++) {
    const row = all[r];
    if (!row[0]) continue;
    const o = {};
    headers.forEach((h, i) => { o[h] = row[i]; });
    o.monto_total = toNumber(o.monto_total);
    o.monto_pagado = toNumber(o.monto_pagado);
    if (o.fecha_limite instanceof Date) {
      o.fecha_limite = Utilities.formatDate(o.fecha_limite, 'America/Bogota', 'yyyy-MM-dd');
    } else {
      o.fecha_limite = String(o.fecha_limite || '');
    }
    if (o.creado_en instanceof Date) o.creado_en = o.creado_en.toISOString();
    if (o.ejecutado_en instanceof Date) o.ejecutado_en = o.ejecutado_en.toISOString();
    out.push(o);
  }
  return out;
}

function ensureObligacionesSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(OBLIGACIONES_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(OBLIGACIONES_SHEET_NAME);
    sheet.getRange(1, 1, 1, OBLIGACIONES_HEADERS.length).setValues([OBLIGACIONES_HEADERS]);
    sheet.getRange(1, 1, 1, OBLIGACIONES_HEADERS.length).setFontWeight('bold').setBackground('#f3f3f3');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

/**
 * Marca o crea una obligación con un estado nuevo.
 * Si el ID ya existe, actualiza la fila. Si no, la crea.
 * Opcionalmente crea un Movimiento atómicamente (cuando se marca como pagado/parcial).
 *
 * body: {
 *   id, tipo, descripcion, monto_total, fecha_limite, cuenta_destino, source_id,
 *   nuevo_estado: 'pagado'|'parcial'|'aplazado'|'cancelado',
 *   monto_pagado?: number (para parcial),
 *   notas?: string,
 *   create_movimiento?: { tipo, fecha, cuenta_origen, cuenta_destino, monto,
 *                        categoria, subcategoria, descripcion, dedup_key }
 * }
 */
function markObligacion(body) {
  if (!body.id) throw new Error('id requerido');
  if (OBLIGACIONES_ESTADOS.indexOf(body.nuevo_estado) < 0) {
    throw new Error('estado inválido: ' + body.nuevo_estado);
  }

  const sheet = ensureObligacionesSheet();
  const lastRow = sheet.getLastRow();
  const data = lastRow >= 2
    ? sheet.getRange(2, 1, lastRow - 1, OBLIGACIONES_HEADERS.length).getValues()
    : [];

  // Buscar fila existente por id
  let rowIdx = -1;
  let existing = null;
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(body.id).trim()) {
      rowIdx = i + 2;
      existing = {};
      OBLIGACIONES_HEADERS.forEach((h, j) => { existing[h] = data[i][j]; });
      break;
    }
  }

  const now = new Date().toISOString();
  const montoTotal = toNumber(body.monto_total);
  const montoPagado = body.monto_pagado != null
    ? toNumber(body.monto_pagado)
    : (body.nuevo_estado === 'pagado' ? montoTotal
       : (existing ? toNumber(existing.monto_pagado) : 0));

  const fila = {
    id: body.id,
    tipo: body.tipo || (existing && existing.tipo) || 'personalizado',
    descripcion: body.descripcion || (existing && existing.descripcion) || '',
    monto_total: montoTotal,
    monto_pagado: montoPagado,
    fecha_limite: body.fecha_limite || (existing && existing.fecha_limite) || '',
    cuenta_destino: body.cuenta_destino || (existing && existing.cuenta_destino) || '',
    estado: body.nuevo_estado,
    source_id: body.source_id || (existing && existing.source_id) || '',
    notas: body.notas != null ? body.notas : (existing && existing.notas) || '',
    creado_en: (existing && existing.creado_en) || now,
    ejecutado_en: body.nuevo_estado === 'pagado' ? now : ((existing && existing.ejecutado_en) || ''),
  };

  let movimientoCreado = null;
  if (body.create_movimiento && body.create_movimiento.monto > 0) {
    const movOpts = body.create_movimiento;
    const movSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MOVIMIENTOS_SHEET_NAME);
    if (!movSheet) throw new Error('Pestaña Movimientos no existe');
    const movHeaders = movSheet.getRange(1, 1, 1, movSheet.getLastColumn()).getValues()[0].map(h => String(h).trim());

    const nowDate = new Date();
    const fecha = movOpts.fecha || Utilities.formatDate(nowDate, 'America/Bogota', 'yyyy-MM-dd');
    const hora = Utilities.formatDate(nowDate, 'America/Bogota', 'HH:mm');
    const ymd = fecha.replace(/-/g, '');
    const hm = hora.replace(/:/g, '');
    const movId = 'mov_' + ymd + hm + '_obl' + String(body.id).slice(4, 12);

    const mov = {
      id: movId,
      fecha,
      hora,
      tipo: movOpts.tipo || 'gasto',
      cuenta_origen: movOpts.cuenta_origen || '',
      cuenta_destino: movOpts.cuenta_destino || '',
      monto: toNumber(movOpts.monto),
      moneda: 'COP',
      categoria: movOpts.categoria || '',
      subcategoria: movOpts.subcategoria || '',
      merchant: '',
      descripcion: movOpts.descripcion || fila.descripcion,
      fuente: 'obligacion_pago',
      dedup_key: movOpts.dedup_key || ('obl:' + body.id + ':' + ymd + ':' + toNumber(movOpts.monto)),
      email_msg_id: '',
      creado_en: nowDate.toISOString(),
      notas: 'obligacion_id:' + body.id,
    };
    const movRow = movHeaders.map(h => mov[h] != null ? mov[h] : '');
    movSheet.appendRow(movRow);
    movimientoCreado = movId;
  }

  // Escribir o actualizar fila de obligación
  const rowValues = OBLIGACIONES_HEADERS.map(h => fila[h] != null ? fila[h] : '');
  if (rowIdx > 0) {
    sheet.getRange(rowIdx, 1, 1, OBLIGACIONES_HEADERS.length).setValues([rowValues]);
  } else {
    sheet.appendRow(rowValues);
  }
  SpreadsheetApp.flush();

  return { obligacion: fila, movimiento_id: movimientoCreado };
}

function deleteObligacion(id) {
  if (!id) throw new Error('id requerido');
  const sheet = ensureObligacionesSheet();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;
  const data = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][0]).trim() === String(id).trim()) {
      sheet.deleteRow(i + 2);
      SpreadsheetApp.flush();
      return true;
    }
  }
  return false;
}

// =============================================================================

/**
 * Crea un movimiento manual desde el dashboard (reconciliación, pago TC manual, etc.).
 * Acepta los mismos campos que la pestaña Movimientos. Genera id, dedup_key,
 * creado_en automáticamente si no vienen en el payload.
 *
 * mov: { tipo, fecha, hora?, cuenta_origen?, cuenta_destino?, monto, categoria?,
 *        subcategoria?, descripcion?, merchant?, fuente?, dedup_key?, notas? }
 */
/**
 * Lee TODA la pestaña Movimientos y la devuelve como array de objetos keyed
 * por header. Endpoint `list_movimientos` — reemplaza al CSV publish.
 *
 * Normalización de tipos: `getValues()` de Apps Script devuelve `Date` nativos
 * para celdas con formato fecha y `Number` para celdas numéricas. El parser del
 * frontend (`parseRow`) históricamente consumía strings del CSV. Para que el
 * shape JSON calce sin reescribir el parser, normalizamos AQUÍ:
 *   - `fecha`: Date → 'yyyy-MM-dd' (zona America/Bogota). Crítico: usar la TZ
 *     local, no toISOString() — un Date a medianoche local en UTC-5 es el día
 *     anterior 19:00 UTC, y toISOString().slice(0,10) daría la fecha equivocada.
 *   - `hora`: Date → 'HH:mm'. Si ya viene como string ('14:30') se conserva.
 *   - `creado_en`: Date → ISO completo (timestamp, no se compara con el motor).
 *   - resto de columnas (monto, montos, ids, flags): se devuelven tal cual.
 *     `monto` puede llegar como Number o como string; `parseRow` ya lo coacciona.
 *
 * Sin caché: `getValues()` lee el estado actual del Sheet en cada invocación.
 * El Web App de Apps Script no cachea respuestas de `ContentService`.
 */
function readMovimientos() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MOVIMIENTOS_SHEET_NAME);
  if (!sheet) return [];
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  if (lastRow < 2 || lastCol < 1) return [];

  const all = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  const headers = all[0].map(h => String(h).trim());
  const TZ = 'America/Bogota';
  const out = [];

  for (let r = 1; r < all.length; r++) {
    const row = all[r];
    const o = {};
    headers.forEach((h, i) => {
      let v = row[i];
      if (h === 'fecha') {
        // Día calendario — formatear en TZ local, nunca UTC.
        v = (v instanceof Date) ? Utilities.formatDate(v, TZ, 'yyyy-MM-dd') : String(v == null ? '' : v);
      } else if (h === 'hora') {
        v = (v instanceof Date) ? Utilities.formatDate(v, TZ, 'HH:mm') : String(v == null ? '' : v);
      } else if (h === 'creado_en') {
        v = (v instanceof Date) ? v.toISOString() : String(v == null ? '' : v);
      } else if (v instanceof Date) {
        // Cualquier otra columna que caiga como Date (defensivo).
        v = Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
      } else if (v == null) {
        v = '';
      }
      o[h] = v;
    });
    // Saltar filas sin id (vacías / separadores).
    if (!o.id || !String(o.id).trim()) continue;
    out.push(o);
  }
  return out;
}

function addMovimientoManual(mov) {
  if (!mov.tipo) throw new Error('tipo requerido');
  if (!mov.monto || toNumber(mov.monto) <= 0) throw new Error('monto > 0 requerido');

  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MOVIMIENTOS_SHEET_NAME);
  if (!sheet) throw new Error('Pestaña Movimientos no existe');
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(h => String(h).trim());

  const nowDate = new Date();
  const fecha = String(mov.fecha || Utilities.formatDate(nowDate, 'America/Bogota', 'yyyy-MM-dd'));
  const hora = String(mov.hora || Utilities.formatDate(nowDate, 'America/Bogota', 'HH:mm'));
  const ymd = fecha.replace(/-/g, '');
  const hm = hora.replace(/:/g, '');
  const monto = toNumber(mov.monto);
  const id = String(mov.id || 'mov_' + ymd + hm + '_man' + Math.random().toString(36).slice(2, 6));

  // dedup_key por defecto: prefijo según tipo.
  // Para gasto/ingreso agregamos un sufijo random de 4 chars para evitar la
  // colisión QA #A4 (dos llamadas idénticas en el mismo minuto desde el bot,
  // ej. saldar dos préstamos parciales del mismo monto el mismo día). Internal
  // y pago_tc NO llevan sufijo: deben coincidir con los dedup_keys que genera
  // el OCR para permitir dedup natural si el banco también envía email.
  let dedupKey = mov.dedup_key;
  if (!dedupKey) {
    if (mov.tipo === 'pago_tc') {
      dedupKey = `paytc:${ymd}:${hm}:${monto}:${mov.cuenta_origen || ''}|${mov.cuenta_destino || ''}`;
    } else if (mov.tipo === 'transferencia') {
      const ordered = [mov.cuenta_origen, mov.cuenta_destino].filter(Boolean).sort().join('|');
      dedupKey = `internal:${ymd}:${monto}:${ordered}`;
    } else {
      const cuenta = mov.cuenta_origen || mov.cuenta_destino || '';
      const rand4 = Math.random().toString(36).slice(2, 6);
      dedupKey = `${cuenta}:${ymd}:${hm}:${monto}:${(mov.descripcion || '').slice(0, 20)}:${rand4}`;
    }
  }

  const filled = {
    id,
    fecha,
    hora,
    tipo: mov.tipo,
    cuenta_origen: String(mov.cuenta_origen || ''),
    cuenta_destino: String(mov.cuenta_destino || ''),
    monto,
    moneda: 'COP',
    categoria: String(mov.categoria || ''),
    subcategoria: String(mov.subcategoria || ''),
    merchant: String(mov.merchant || ''),
    descripcion: String(mov.descripcion || ''),
    fuente: String(mov.fuente || 'manual_dashboard'),
    dedup_key: dedupKey,
    email_msg_id: '',
    creado_en: nowDate.toISOString(),
    notas: String(mov.notas || ''),
    // `revisado` (#47): default '' = no revisado. Movs creados manualmente desde
    // el dashboard NO se auto-marcan como revisados (el usuario decide explícito).
    revisado: '',
  };

  const row = headers.map(h => filled[h] != null ? filled[h] : '');
  sheet.appendRow(row);
  SpreadsheetApp.flush();
  return { id, dedup_key: dedupKey };
}

/**
 * Regenera el dedup_key preservando el formato del original.
 *
 * Hay 4 formatos posibles para gasto/ingreso según la fuente del mov:
 *   - OCR canónico (Code: pre_extract):  cta:monto:ymd:slug
 *   - addMovimientoManual (con sufijo):  cta:ymd:hm:monto:desc20:rand4
 *   - Wizard (con prefijo + sufijo):     manual:cta:ymd:hm:monto:slug:cid4
 *   - Legacy sin sufijo (pre-#37):       cta:ymd:hm:monto:desc20
 *
 * Para internal/paytc hay un único formato (sin prefijo/sufijo) que comparte
 * el OCR y todas las fuentes manuales — eso permite dedup natural.
 *
 * Esta función detecta el formato del `dkOriginal` y regenera con los nuevos
 * valores preservando prefijo `manual:` y sufijo `:[a-z0-9]{4}` si existían.
 * Crítico: NO inventar sufijo donde no había (rompería idempotencia con OCR);
 * NO quitar sufijo donde había (rompería unicidad QA#A3/#A4).
 *
 * Documentado tras la auditoría v2 del 2026-05-16 (consolidado_v2.md, fix
 * del bloqueante Data N1 / QA R4 introducido por entrada #34).
 */
function regenerateDedupKey(dkOriginal, ctx) {
  const tipo = ctx.tipo, cta_o = ctx.cta_o, cta_d = ctx.cta_d;
  const ymd = ctx.ymd, hm = ctx.hm, monto = ctx.monto, desc = ctx.desc;

  // FIX D1 (qa-audit 2026-05-24): si el mov fue transformado por pago_deuda el
  // dedup_key trae prefijo `paydebt:` (ver `pago_deuda.gs` ~L472). Como el tipo
  // resultante es `transferencia`, sin esta rama caería en la genérica y
  // degradaría a `internal:<ymd>:<monto>:<ctas>` PERDIENDO el prefijo `paydebt:`
  // — esto reabre CRIT#3: un re-procesamiento del email original (o un email
  // Bre-B real del mismo monto/fecha/cuentas) colisionaría por upsert y
  // revertiría la transformación.
  //
  // Detección por ESTRUCTURA del dkOriginal (prefijo), no por `tipo` del ctx,
  // porque el tipo en el Sheet ya es `transferencia` (post-transformación).
  //
  // HHMMSS: preservamos el sufijo original cuando está presente — el dedup_key
  // identifica el evento "pago_deuda", no la última edición del usuario, y
  // mantener el HHMMSS original conserva trazabilidad al momento de la
  // transformación inicial. Si por alguna razón (corrupción / borrado manual)
  // el sufijo no está, generamos uno nuevo (fallback de seguridad).
  //
  // Edge: si el usuario revierte la transformación a mano (cambia tipo='gasto'
  // sin tocar dedup_key), igual preservamos el prefijo `paydebt:`. Es
  // responsabilidad del flujo de "desasociar" (D2 — endpoint
  // `desasociar_pago_deuda` pendiente) cambiar el prefijo, no de esta función.
  if (typeof dkOriginal === 'string' && dkOriginal.indexOf('paydebt:') === 0) {
    const cuentasCanon = [String(cta_o || ''), String(cta_d || 'cuentas_por_pagar')]
      .map(c => c.toLowerCase()).sort().join('|');
    // FIX CRIT-1 (qa-audit multi 2026-05-24): el multi agrega sufijo :idx (:0,
    // :1, ...) al HHMMSS para distinguir las N filas hijas que comparten
    // ymd/monto/cuentas. El regex original /:(\d{6})$/ NO matchea esos sufijos
    // (cae al fallback HHMMSS=new Date() y PIERDE :idx). Ampliamos para
    // capturar el HHMMSS y el sufijo opcional `:<digitos>` (singular legacy
    // termina sin sufijo; multi termina en `:0`, `:1`, etc).
    const mOrig = dkOriginal.match(/:(\d{6})(:\d+)?$/);
    let hhmmss;
    if (mOrig) {
      hhmmss = mOrig[1];
    } else {
      const _n = new Date();
      hhmmss = ('0' + _n.getHours()).slice(-2) +
               ('0' + _n.getMinutes()).slice(-2) +
               ('0' + _n.getSeconds()).slice(-2);
    }
    const idxSuffix = (mOrig && mOrig[2]) ? mOrig[2] : '';
    return 'paydebt:' + ymd + ':' + monto + ':' + cuentasCanon + ':' + hhmmss + idxSuffix;
  }

  // FIX CRIT-2 (qa-audit multi 2026-05-24): rama `internal:...:r<idx>` del
  // reembolso multi (formato: internal:ymd:monto:ctas:HHMMSS:r0, :r1, ...).
  // Sin esto cae a la rama genérica `tipo === 'transferencia'` (abajo) que
  // descarta HHMMSS + sufijo, degradando a `internal:ymd:monto:ctas` (4 partes)
  // → COLISIONA con cualquier transferencia Bre-B real del mismo monto/dia/cuentas.
  // El test C3 del qa-audit multi cubre esto. La rama va ANTES de la genérica
  // para que el matcher estricto del prefijo `internal:...:r<idx>` la atrape
  // primero (la genérica matchea cualquier `transferencia`).
  if (typeof dkOriginal === 'string' && /^internal:.*:r\d+$/.test(dkOriginal)) {
    const cuentasCanon = [String(cta_o || ''), String(cta_d || 'cuentas_por_cobrar')]
      .map(c => c.toLowerCase()).sort().join('|');
    const mOrig = dkOriginal.match(/:(\d{6})(:r\d+)?$/);
    let hhmmss;
    if (mOrig) {
      hhmmss = mOrig[1];
    } else {
      const _n = new Date();
      hhmmss = ('0' + _n.getHours()).slice(-2) +
               ('0' + _n.getMinutes()).slice(-2) +
               ('0' + _n.getSeconds()).slice(-2);
    }
    const idxSuffix = (mOrig && mOrig[2]) ? mOrig[2] : '';
    return 'internal:' + ymd + ':' + monto + ':' + cuentasCanon + ':' + hhmmss + idxSuffix;
  }

  if (tipo === 'pago_tc') {
    return `paytc:${ymd}:${hm}:${monto}:${cta_o}|${cta_d}`;
  }
  if (tipo === 'transferencia') {
    const ordered = [cta_o, cta_d].filter(Boolean).sort().join('|');
    return `internal:${ymd}:${monto}:${ordered}`;
  }

  // gasto / ingreso — detectar formato del dedup_key original por ESTRUCTURA
  // (número de partes y prefijo), no por regex sobre el final, porque palabras
  // de 4 letras en slug/desc (ej. "cafe", "ropa") matchean falsamente un regex
  // genérico `:[a-z0-9]{4}$`.
  const cta = cta_o || cta_d || '';
  const parts = dkOriginal.split(':');

  if (parts[0] === 'manual') {
    // Wizard: manual:cta:ymd:hm:monto:slug[:cid4] → 6 o 7 partes
    const slug = String(desc || tipo || 'manual').toLowerCase()
      .replace(/[^a-z0-9]+/g, '_').slice(0, 20).replace(/^_|_$/g, '');
    const sufijo = parts.length >= 7 ? `:${parts[6]}` : ':wxxx';
    return `manual:${cta || 'efectivo'}:${ymd}:${hm}:${monto}:${slug}${sufijo}`;
  }

  // OCR canónico: cta:monto:ymd:slug → 4 partes, parte 1 es número.
  if (parts.length === 4 && /^\d+(\.\d+)?$/.test(parts[1])) {
    const merchantSlug = (desc || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 30);
    return `${cta || 'unknown'}:${monto}:${ymd}:${merchantSlug}`;
  }

  // addMovimientoManual (con o sin sufijo) o legacy.
  // Formato: cta:ymd:hm:monto:desc20[:rand4] → 5 partes (sin sufijo) o 6 (con).
  const sufijoMan = parts.length >= 6 ? `:${parts[5]}` : '';
  return `${cta}:${ymd}:${hm}:${monto}:${desc.slice(0, 20)}${sufijoMan}`;
}

function updateMovimiento(id, fields) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MOVIMIENTOS_SHEET_NAME);
  if (!sheet) throw new Error(`Pestaña ${MOVIMIENTOS_SHEET_NAME} no existe`);
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
  const idCol = headers.indexOf('id');
  if (idCol < 0) throw new Error('columna id no encontrada en Movimientos');
  if (lastRow < 2) return false;

  const ids = sheet.getRange(2, idCol + 1, lastRow - 1, 1).getValues();
  let rowIndex = -1;
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]).trim() === String(id).trim()) {
      rowIndex = i + 2;
      break;
    }
  }
  if (rowIndex < 0) return false;

  // Whitelist. `fecha` y `monto` agregados 2026-05-16 (N3) para cerrar el hueco
  // de corrección de errores OCR. `revisado` agregado 2026-05-16 (#47, Data #3
  // del consolidado) para que el listener (botón 👁 OK) y el dashboard puedan
  // marcar movs como revisados sin tener una ruta privilegiada distinta. Validamos
  // tipo y regeneramos dedup_key si fecha/monto/tipo/cuenta/descripción cambian,
  // para que un re-procesamiento de email no duplique.
  const ALLOWED = new Set([
    'categoria', 'subcategoria', 'descripcion', 'merchant',
    'cuenta_origen', 'cuenta_destino', 'tipo', 'notas',
    'fecha', 'monto',
    'revisado',
  ]);

  const normalized = {};
  Object.entries(fields).forEach(([col, val]) => {
    if (!ALLOWED.has(col)) return;
    if (col === 'monto') {
      const n = Number(String(val).replace(/[^0-9.-]/g, ''));
      if (!isFinite(n) || n <= 0) throw new Error(`monto inválido: ${val}`);
      normalized[col] = n;
    } else if (col === 'fecha') {
      const s = String(val);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`fecha inválida (use YYYY-MM-DD): ${val}`);
      normalized[col] = s;
    } else if (col === 'revisado') {
      // Coerción a TRUE / '' (vacío). Acepta JS bool, string 'TRUE'/'FALSE',
      // 'true'/'false', 1/0, ''. Cualquier valor "verdadero" → 'TRUE'; cualquier
      // valor falsy o explícitamente 'FALSE' → ''. Usamos string vacío en vez de
      // 'FALSE' para preservar la distinción "nunca revisado" (legacy/migración)
      // vs "explícitamente desmarcado".
      const s = String(val).trim().toUpperCase();
      const truthy = (val === true || val === 1 || s === 'TRUE' || s === '1' || s === 'YES' || s === 'Y');
      normalized[col] = truthy ? 'TRUE' : '';
    } else {
      normalized[col] = val;
    }
  });

  Object.entries(normalized).forEach(([col, val]) => {
    const ci = headers.indexOf(col);
    if (ci < 0) return;
    sheet.getRange(rowIndex, ci + 1).setValue(val);
  });

  const touchesKey = ['fecha', 'monto', 'tipo', 'cuenta_origen', 'cuenta_destino', 'descripcion']
    .some(k => k in normalized);
  if (touchesKey) {
    const rowVals = sheet.getRange(rowIndex, 1, 1, lastCol).getValues()[0];
    const get = (col) => {
      const ci = headers.indexOf(col);
      return ci >= 0 ? rowVals[ci] : '';
    };
    const fecha = String(get('fecha') || '');
    const hora  = String(get('hora')  || '');
    const tipo  = String(get('tipo')  || '');
    const cta_o = String(get('cuenta_origen') || '');
    const cta_d = String(get('cuenta_destino') || '');
    const desc  = String(get('descripcion')   || '');
    const monto = Number(get('monto')) || 0;
    const ymd = fecha.replace(/-/g, '');
    const hm  = hora.replace(/:/g, '');
    const dkCol = headers.indexOf('dedup_key');
    const dkOriginal = dkCol >= 0 ? String(rowVals[dkCol] || '') : '';
    const newKey = regenerateDedupKey(dkOriginal, { tipo, cta_o, cta_d, ymd, hm, monto, desc });
    if (dkCol >= 0 && newKey) sheet.getRange(rowIndex, dkCol + 1).setValue(newKey);
  }

  SpreadsheetApp.flush();
  return true;
}

/**
 * Borra una fila de la pestaña Movimientos por `id`.
 *
 * Feature "borrar movimiento" (P1) — caso de uso principal: eliminar un
 * duplicado del OCR sin tener que abrir Google Sheets a mano.
 *
 * Contrato:
 *   - id no encontrado  → { ok: false, error: 'movimiento no encontrado: <id>' }
 *   - id ausente/vacío  → { ok: false, error: 'id requerido' }
 *   - éxito             → { ok: true, deleted: true, id: <id> }
 *
 * Borra la fila REAL con `deleteRow` (no la deja en blanco): una fila vacía
 * dejaría un hueco que `readMovimientos` saltea por la guarda `if (!o.id)`,
 * pero ensuciaría el Sheet y correría el riesgo de que un append futuro
 * reescriba sobre ella inconsistentemente. `deleteRow` colapsa el rango.
 *
 * DECISIÓN SOBRE MOVIMIENTOS VINCULADOS (primera versión, deliberada):
 *   Los movimientos de deuda/préstamo se relacionan vía marcadores de texto en
 *   la columna `notas` (`link_deuda:<id>`, `link_prestamo:<id>`, `pagada:`,
 *   etc.). Borrar un movimiento vinculado deja la contraparte inconsistente:
 *     - borrar un abono → la deuda/préstamo queda con saldo "pagado" sin su
 *       movimiento de respaldo;
 *     - borrar una deuda/préstamo referenciada por abonos → los abonos quedan
 *       apuntando (`link_deuda:<id>`) a un id inexistente.
 *   Esta versión NO hace cleanup automático de links (no reescribe `notas` de
 *   la contraparte ni borra en cascada): sería un cambio de mayor alcance que
 *   toca los flujos de deuda/préstamo recién corregidos. En su lugar, la UI del
 *   dashboard detecta el vínculo y ADVIERTE al usuario en el modal de
 *   confirmación. El backend borra exactamente la fila pedida y nada más.
 *   El frontend hace la detección de vínculos porque ya tiene STATE.movimientos
 *   completo en memoria; el endpoint se mantiene mínimo y de responsabilidad
 *   única (borrar una fila). Si en el futuro se quiere cleanup en cascada,
 *   hacerlo como acción separada y explícita.
 *
 * Atómico vía LockService: evita que un append concurrente (OCR/n8n) corra el
 * índice de la fila entre el lookup y el deleteRow.
 */
function deleteMovimiento(id) {
  if (id == null || !String(id).trim()) {
    return { ok: false, error: 'id requerido' };
  }
  const target = String(id).trim();

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (lockErr) {
    return { ok: false, error: 'no se pudo obtener lock — reintenta' };
  }

  try {
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(MOVIMIENTOS_SHEET_NAME);
    if (!sheet) return { ok: false, error: `Pestaña ${MOVIMIENTOS_SHEET_NAME} no existe` };

    const lastRow = sheet.getLastRow();
    const lastCol = sheet.getLastColumn();
    if (lastRow < 2 || lastCol < 1) {
      return { ok: false, error: `movimiento no encontrado: ${target}` };
    }

    const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(h => String(h).trim());
    const idCol = headers.indexOf('id');
    if (idCol < 0) throw new Error('columna id no encontrada en Movimientos');

    const ids = sheet.getRange(2, idCol + 1, lastRow - 1, 1).getValues();
    let rowIndex = -1;
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0]).trim() === target) {
        rowIndex = i + 2;
        break;
      }
    }
    if (rowIndex < 0) {
      return { ok: false, error: `movimiento no encontrado: ${target}` };
    }

    sheet.deleteRow(rowIndex);
    SpreadsheetApp.flush();
    return { ok: true, deleted: true, id: target };
  } catch (err) {
    return { ok: false, error: String(err) };
  } finally {
    lock.releaseLock();
  }
}
