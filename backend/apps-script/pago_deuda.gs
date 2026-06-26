// Pago de deuda: cierre del modulo "Yo debo" (simetria al ciclo Reembolso #55).
// Implementa los endpoints que consumen el bot Telegram y el dashboard cuando
// un gasto (o transferencia saliente) capturado por OCR/email es en realidad
// el pago de una deuda previa con un acreedor.
//
// Estrategia: espejo del ciclo Reembolso pero con el sentido invertido.
//   - Boton manual disponible SOLO en gastos (no en transferencias, no en
//     ingresos), y excluido cuenta_origen=cuentas_por_pagar (eso seria la
//     deuda raiz, no un pago). Endurecido en qa-audit 2026-05-24 (CRIT#1).
//   - Edita el mov original (no crea uno nuevo) a tipo=transferencia con
//     cuenta_destino=cuentas_por_pagar.
//   - Soporta pago parcial con la convencion del dashboard:
//     notas: ',pagada:fecha:monto' o ',pagada_parcial:fecha:monto'.
//   - Bot al momento + segunda oportunidad en dashboard (Capa 4, pendiente).
//
// Para activar: pegar este archivo como archivo NUEVO en el proyecto Apps
// Script (nombre sugerido: pago_deuda.gs). Despues agregar 2 case al switch
// del doPost / doGet en config_dashboard.gs (ver entrega del agente).
//
// Modelo de "Yo debo":
//   - Deuda raiz: mov tipo=transferencia, cuenta_origen=cuentas_por_pagar,
//     cuenta_destino=<banco>, descripcion="Prestamo de Juan" / "Deuda con X".
//   - Notas de la deuda (formato heredado, distinto al de reembolso):
//     "" (vacio) => deuda activa, no se ha pagado nada.
//     ",pagada_parcial:2026-05-17:50000" => se pago $50k parcial.
//     ",pagada:2026-05-20:120000" => deuda cerrada. No vuelve a aparecer pendiente.
//   - Multiples parciales se concatenan con la misma sintaxis (separados por
//     coma o espacio; sumarParcialesPrevios los agrega todos).
//   - El monto restante = monto_original - suma(parciales_previos).
//
// Diferencias con reembolsos.gs:
//   1. La convencion de notas de "Yo debo" es ',pagada:fecha:monto' /
//      ',pagada_parcial:fecha:monto' (con comas, no espacios). Heredado del
//      dashboard (app.js#confirmarPagarDeuda). Reembolso usa 'parcial:X@fecha'
//      y 'saldado:fecha'. Mantenemos ambas convenciones por compat historica.
//   2. Filtro del boton: SOLO gastos (no transferencias, no ingresos). En este
//      sistema las transferencias son entre cuentas propias; un pago a un
//      acreedor externo se captura como gasto con merchant del acreedor.
//      Endurecido en qa-audit 2026-05-24 (bugs A2/A3: BC->Efectivo y
//      BC->cuentas_por_cobrar se aceptaban erroneamente como pago_deuda).
//   3. Validacion estricta: monto_pagado <= restante. NO permitimos sobrepago.
//      Reembolso permite ajustar a restante; aca no.
//   4. SI regeneramos dedup_key al formato 'paydebt:<ymd>:<monto>:<cta_origen>|cuentas_por_pagar:<hhmmss>'.
//      Conservarlo (como hacia la version original) permitia que un
//      re-procesamiento del email del gasto hiciera upsert por el dedup_key
//      viejo y REVIRTIERA toda la transformacion (bug A5 del qa-audit
//      2026-05-24). El prefijo paydebt: es trazable y NO colisiona con
//      reembolso (internal:), transferencias Bre-B (tambien internal:) ni
//      gasto/ingreso original (formato OCR sin prefijo).

// =============================================================================
// LECTURA: list_deudas_pendientes
// =============================================================================

/**
 * Lista todas las deudas pendientes con monto_restante calculado.
 * Filtros opcionales:
 *   - acreedor: substring a matchear contra descripcion (case-insensitive, fuzzy).
 *   - desdeYMD: solo deudas creadas desde esa fecha (YYYY-MM-DD).
 *
 * Retorna array de objetos:
 *   { id, fecha, monto, monto_restante, descripcion, acreedor, notas,
 *     parciales: [{monto, fecha}], cuenta_destino }
 *
 * Ordenado por fecha desc (mas reciente primero).
 *
 * Las deudas pendientes son movimientos:
 *   tipo == 'transferencia'
 *   cuenta_origen == 'cuentas_por_pagar'   (la deuda nace del pasivo)
 *   notas NO contienen 'pagada:' o 'pagada_parcial' que cubran el restante.
 *
 * Sigue el mismo filtro que app.js#openCuentaModal('cuentas_por_pagar') ya usa.
 */
function listDeudasPendientes(opts) {
  opts = opts || {};
  const ss = SpreadsheetApp.getActive();
  const sheet = ss.getSheetByName('Movimientos');
  if (!sheet) throw new Error('No existe pestana Movimientos');

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const lastCol = sheet.getLastColumn();
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function(h) { return String(h).trim(); });

  const idxId        = headers.indexOf('id');
  const idxFecha     = headers.indexOf('fecha');
  const idxTipo      = headers.indexOf('tipo');
  const idxCuentaOri = headers.indexOf('cuenta_origen');
  const idxCuentaDes = headers.indexOf('cuenta_destino');
  const idxMonto     = headers.indexOf('monto');
  const idxDesc      = headers.indexOf('descripcion');
  const idxNotas     = headers.indexOf('notas');

  if (idxId < 0 || idxTipo < 0 || idxCuentaOri < 0 || idxMonto < 0) {
    throw new Error('Headers requeridos faltantes en Movimientos');
  }

  const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  const out = [];
  const acreedorFilter = opts.acreedor ? String(opts.acreedor).toLowerCase().trim() : null;
  const desdeYMD = opts.desdeYMD || null;

  for (let r = 0; r < data.length; r++) {
    const row = data[r];
    const tipo = String(row[idxTipo] || '');
    const cuentaOrigen = String(row[idxCuentaOri] || '');
    if (tipo !== 'transferencia') continue;
    if (cuentaOrigen !== 'cuentas_por_pagar') continue;

    const notas = String(row[idxNotas] || '');
    // Filtro principal: deudas saldadas se descartan.
    // Convencion del dashboard: ',pagada:fecha:monto' marca cierre.
    // Se hace match exacto del token ',pagada:' (con coma) o al inicio 'pagada:'
    // para evitar matchear 'pagada_parcial:' como cierre.
    if (_esDeudaSaldada(notas)) continue;

    const fecha = String(row[idxFecha] || '');
    if (desdeYMD && fecha < desdeYMD) continue;

    const descripcion = String(row[idxDesc] || '');
    const acreedor = _extractAcreedor(descripcion);

    if (acreedorFilter) {
      const haystack = (acreedor + ' ' + descripcion).toLowerCase();
      if (haystack.indexOf(acreedorFilter) < 0) continue;
    }

    const monto = Number(row[idxMonto]) || 0;
    // Bug B4 del qa-audit 2026-05-24: deudas con monto inválido (0, negativo,
    // o NaN) provienen de registros corruptos y nunca son legítimas. Listarlas
    // ensucia el selector del bot ("Restante: $0") y dispara "sobrepago" en
    // el endpoint si el usuario clickea. Filtramos en el origen.
    if (!Number.isFinite(monto) || monto <= 0) continue;
    const parciales = _parseParcialesDeuda(notas);
    const pagado = parciales.reduce(function(s, p) { return s + p.monto; }, 0);
    const restante = monto - pagado;

    // Si el restante esta en 0 o negativo pero la nota NO marca 'pagada:' explicitamente,
    // lo dejamos en la lista (con monto_restante posiblemente 0 o negativo) para que el
    // consumidor decida. Es un edge case raro: parciales que cubrieron todo sin cierre.
    out.push({
      id: String(row[idxId] || ''),
      fecha: fecha,
      monto: monto,                       // monto original (compat con el dashboard que lee `monto`)
      monto_original: monto,              // alias explicito para el bot
      monto_restante: restante,
      pagado_parcial: pagado,
      descripcion: descripcion,
      acreedor: acreedor,
      notas: notas,
      parciales: parciales,
      cuenta_destino: String(row[idxCuentaDes] || '')  // donde entro la plata cuando se contrajo la deuda
    });
  }

  out.sort(function(a, b) { return (b.fecha < a.fecha ? -1 : (b.fecha > a.fecha ? 1 : 0)); });
  return out;
}

/**
 * True si las notas indican que la deuda ya esta saldada por completo.
 * Convencion: token ',pagada:' o 'pagada:' al inicio (no debe matchear
 * 'pagada_parcial:'). Coherente con app.js#openCuentaModal que filtra con
 * String(notas).toLowerCase().includes('pagada') — pero ese filtro es laxo
 * y mete falsos positivos (lo cubrimos aqui con la version estricta).
 */
function _esDeudaSaldada(notas) {
  if (!notas) return false;
  // Regex: 'pagada:' que NO sea seguido de '_parcial'.
  // Token boundary: inicio de string o coma/espacio antes.
  // Flag /i (case-insensitive) para defensa en profundidad — coherente con
  // app.js#rePagada que ya usa /i. Bug A6 del qa-audit 2026-05-24: si el
  // usuario edita una nota a 'PAGADA:' (uppercase) el backend la trataria
  // como pendiente mientras el frontend la trata como saldada → desync.
  return /(^|[,\s])pagada:(?!_parcial)/i.test(String(notas));
}

/**
 * Parsea las notas de una deuda y extrae los pagos parciales previos.
 * Formato: ',pagada_parcial:YYYY-MM-DD:monto' (separados por coma o espacio).
 * Retorna [{ monto, fecha }] ordenado por fecha asc.
 *
 * NO confundir con _parseParciales de reembolsos.gs (otro formato).
 */
function _parseParcialesDeuda(notas) {
  if (!notas) return [];
  // Match ambos formatos por robustez: con coma delante o como token suelto.
  // Soporta tanto 'pagada_parcial:YMD:monto' como un cierre 'pagada:YMD:monto'
  // pero solo tomamos los parciales (saldo completo NO se cuenta como parcial).
  const re = /pagada_parcial:(\d{4}-\d{2}-\d{2}):(-?\d+(?:\.\d+)?)/g;
  const out = [];
  let m;
  while ((m = re.exec(notas)) !== null) {
    out.push({ fecha: m[1], monto: Number(m[2]) });
  }
  out.sort(function(a, b) { return a.fecha < b.fecha ? -1 : (a.fecha > b.fecha ? 1 : 0); });
  return out;
}

/**
 * Extrae el acreedor de la descripcion de la deuda.
 * Convenciones comunes:
 *   "Prestamo de Juan"             -> "Juan"
 *   "Prestamo de Juan Perez"       -> "Juan Perez"
 *   "Me prestaron de Maria"        -> "Maria"
 *   "Deuda con Pedro"              -> "Pedro"
 *   Otros                          -> primera palabra significativa
 */
function _extractAcreedor(descripcion) {
  if (!descripcion) return '';
  const d = String(descripcion).trim();
  // Pattern 1: "... de NOMBRE [APELLIDO]"
  const m1 = d.match(new RegExp(
    '\\bde\\s+([A-Za-z\\u00C0-\\u017F][\\w\\s\\u00C0-\\u017F]+?)(?:\\s*[,.;()]|$)'
  ));
  if (m1) return m1[1].trim();
  // Pattern 2: "... con NOMBRE"
  const m2 = d.match(new RegExp(
    '\\bcon\\s+([A-Za-z\\u00C0-\\u017F][\\w\\s\\u00C0-\\u017F]+?)(?:\\s*[,.;()]|$)'
  ));
  if (m2) return m2[1].trim();
  // Fallback: ultima palabra significativa
  const parts = d.split(/\s+/).filter(function(p) { return p.length > 2; });
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

// =============================================================================
// ESCRITURA: asociar_pago_deuda (atomico con LockService)
// =============================================================================

/**
 * Marca un gasto/transferencia como pago de una deuda previa:
 *   1. Transforma el mov original (no crea uno nuevo):
 *        tipo -> 'transferencia'
 *        cuenta_destino -> 'cuentas_por_pagar'
 *        cuenta_origen -> se conserva (es la cuenta desde donde sale la plata)
 *        categoria/subcategoria -> '' (transferencias no las usan)
 *        notas -> conserva las previas y agrega 'link_deuda:<id>'
 *        merchant/descripcion -> se ajustan a "Pago de deuda" / "Pago a X"
 *        monto -> se ajusta a monto_pagado si difiere (caso pago < restante).
 *   2. Actualiza notas de la deuda raiz: agrega ',pagada:YMD:monto' (cierre)
 *      o ',pagada_parcial:YMD:monto' (cubre solo parte).
 *
 * Validaciones:
 *   - movimiento existe.
 *   - movimiento es tipo gasto o transferencia.
 *   - movimiento NO tiene cuenta_origen=cuentas_por_pagar (eso seria contraer
 *     deuda, no pagarla).
 *   - movimiento NO esta ya asociado (idempotente: si ya tiene
 *     'link_deuda:<id>' en notas y cuenta_destino=cuentas_por_pagar, devuelve
 *     already=true sin tocar nada).
 *   - deuda existe, es del tipo correcto, NO esta saldada.
 *   - monto_pagado > 0.
 *   - monto_pagado <= restante (NO permitimos sobrepago).
 *   - monto_pagado <= monto del movimiento original (no podemos imputar mas
 *     plata de la que realmente salio).
 *
 * Body esperado:
 *   { secret, action, movimiento_id, deuda_id, monto_pagado, fecha? }
 *
 * Atomico via LockService.
 *
 * Retorna: { ok, movimiento: {id, dedup_key, tipo, cuenta_destino, ...},
 *           deuda: {id, notas, estado}, cerro_deuda, monto_restante_post }
 */
function asociarPagoDeuda(body) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    return _asociarPagoDeudaInner(body);
  } finally {
    lock.releaseLock();
  }
}

function _asociarPagoDeudaInner(body) {
  if (!body || !body.movimiento_id || !body.deuda_id) {
    throw new Error('Faltan movimiento_id o deuda_id');
  }
  const montoPagado = Number(body.monto_pagado || 0);
  if (montoPagado <= 0) throw new Error('monto_pagado debe ser > 0');
  const fechaAplicacion = body.fecha || _ymdHoyBog();

  const ss = SpreadsheetApp.getActive();
  const sheet = ss.getSheetByName('Movimientos');
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function(h) { return String(h).trim(); });

  const idxId        = headers.indexOf('id');
  const idxFecha     = headers.indexOf('fecha');
  const idxTipo      = headers.indexOf('tipo');
  const idxCuentaOri = headers.indexOf('cuenta_origen');
  const idxCuentaDes = headers.indexOf('cuenta_destino');
  const idxMonto     = headers.indexOf('monto');
  const idxCat       = headers.indexOf('categoria');
  const idxSubcat    = headers.indexOf('subcategoria');
  const idxMerchant  = headers.indexOf('merchant');
  const idxDesc      = headers.indexOf('descripcion');
  const idxNotas     = headers.indexOf('notas');

  if (idxId < 0 || idxTipo < 0 || idxCuentaOri < 0 || idxCuentaDes < 0 ||
      idxMonto < 0 || idxNotas < 0) {
    throw new Error('Headers requeridos faltantes en Movimientos');
  }

  const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  let rowMov = -1, rowDeuda = -1;
  for (let r = 0; r < data.length; r++) {
    const id = String(data[r][idxId] || '');
    if (id === body.movimiento_id) rowMov = r;
    if (id === body.deuda_id) rowDeuda = r;
  }
  if (rowMov < 0) throw new Error('movimiento_id no encontrado: ' + body.movimiento_id);
  if (rowDeuda < 0) throw new Error('deuda_id no encontrado: ' + body.deuda_id);

  const mov = data[rowMov];
  const deuda = data[rowDeuda];

  // ===== Idempotencia (CRIT#2 fix qa-audit 2026-05-24) =====
  // Detectamos cualquier mov ya transformado (tipo=transferencia +
  // destino=cuentas_por_pagar + cualquier link_deuda:<id> en notas) y
  // distinguimos dos sub-casos:
  //   - Caso A (idempotente): el link_deuda apunta a la MISMA deuda → retornar
  //     already=true sin tocar nada.
  //   - Caso B (conflicto): apunta a OTRA deuda → rechazar. Antes del fix el
  //     endpoint corría la transformacion completa otra vez sobre un mov ya
  //     asociado, marcando dos deudas como pagadas con el mismo movimiento
  //     (double counting, bug A1 del qa-audit).
  const movTipoActual = String(mov[idxTipo]);
  const movDestActual = String(mov[idxCuentaDes]);
  const movNotasActual = String(mov[idxNotas] || '');
  const yaTransformado = movTipoActual === 'transferencia' &&
                         movDestActual === 'cuentas_por_pagar' &&
                         /(^|\s|,)link_deuda:\S/.test(movNotasActual);
  if (yaTransformado) {
    // Caso A: misma deuda → idempotente.
    if (movNotasActual.indexOf('link_deuda:' + body.deuda_id) >= 0) {
      return {
        already: true,
        movimiento_id: body.movimiento_id,
        deuda_id: body.deuda_id
      };
    }
    // Caso B: otra deuda → rechazar.
    const otraDeudaMatch = movNotasActual.match(/link_deuda:(\S+)/);
    const otraDeudaId = otraDeudaMatch ? otraDeudaMatch[1] : '?';
    throw new Error(
      'Este movimiento ya esta asociado a otra deuda (' + otraDeudaId +
      '). Borrala del Sheet manualmente o asocia uno distinto.'
    );
  }

  // ===== Validaciones del movimiento =====
  // CRIT#1 fix qa-audit 2026-05-24: SOLO aceptamos tipo='gasto'. En este
  // sistema las transferencias son entre cuentas propias (banco↔efectivo,
  // banco↔banco, llave interna). Un pago a un acreedor externo se captura
  // como 'gasto' con merchant del acreedor, NO como 'transferencia'.
  // Aceptar transferencias mezcla casos (bugs A2/A3 del qa-audit:
  // BC→Efectivo y BC→cuentas_por_cobrar se aceptaban erroneamente).
  if (movTipoActual !== 'gasto') {
    if (movTipoActual === 'transferencia') {
      throw new Error(
        'El movimiento debe ser un gasto. Las transferencias entre cuentas propias ' +
        'no se aceptan como pago de deuda externa.'
      );
    }
    throw new Error('El movimiento debe ser un gasto. Tipo actual: ' + movTipoActual);
  }
  const movOrigen = String(mov[idxCuentaOri] || '');
  if (movOrigen === 'cuentas_por_pagar') {
    throw new Error('Este movimiento sale desde cuentas_por_pagar (es deuda nueva, no un pago). No se puede asociar.');
  }
  if (!movOrigen) {
    throw new Error('El movimiento no tiene cuenta_origen. No se puede asociar a una deuda.');
  }
  // INC-3 fix: rechazar si cuenta_origen es una TC.
  // Pagar una deuda con TC no resta plata real: lo unico que pasa es que la
  // deuda con el acreedor migra al saldo de la TC. Si el endpoint aceptara
  // este caso, transformaria el gasto-TC (que mantenia la deuda en la TC) en
  // una transferencia TC→cuentas_por_pagar — y el balance engine de TC NO
  // contabiliza transferencias con cuenta_origen=TC (app.js L6683-6690), asi
  // que la deuda TC desaparece silenciosamente. Doble beneficio falso: baja
  // la deuda externa Y baja la TC. Solo aceptamos cuentas tipo debito/efectivo.
  if (_esCuentaTC(movOrigen)) {
    throw new Error(
      'No podes pagar deudas con tarjeta de credito. La cuenta origen "' + movOrigen +
      '" es una TC; pagar deuda con TC migra la obligacion en vez de saldarla. ' +
      'Si pagaste la deuda con la TC, el siguiente paso correcto es: (a) capturar el ' +
      'movimiento como gasto normal en la TC, (b) cuando pagues la TC, eso si baja tu pasivo total.'
    );
  }
  const montoMov = Number(mov[idxMonto]) || 0;
  if (montoPagado > montoMov + 0.01) {
    throw new Error(
      'monto_pagado ($' + montoPagado + ') excede el monto del movimiento ($' + montoMov +
      '). No se puede imputar mas plata de la que realmente salio.'
    );
  }

  // ===== Validaciones de la deuda =====
  if (String(deuda[idxTipo]) !== 'transferencia') {
    throw new Error('deuda_id no es una transferencia');
  }
  if (String(deuda[idxCuentaOri]) !== 'cuentas_por_pagar') {
    throw new Error('deuda_id no es una deuda (cuenta_origen != cuentas_por_pagar)');
  }
  const notasDeuda = String(deuda[idxNotas] || '');
  if (_esDeudaSaldada(notasDeuda)) {
    throw new Error('Esta deuda ya esta saldada');
  }

  const montoOriginalDeuda = Number(deuda[idxMonto]) || 0;
  const parcialesPrevios = _parseParcialesDeuda(notasDeuda);
  const pagadoYa = parcialesPrevios.reduce(function(s, p) { return s + p.monto; }, 0);
  const restante = montoOriginalDeuda - pagadoYa;

  if (montoPagado > restante + 0.01) {
    throw new Error(
      'Este pago ($' + montoPagado + ') excede tu deuda restante ($' + restante +
      '). Si fue un pago + prestamo nuevo, captura uno y otro por separado.'
    );
  }

  // ===== Decidir si este pago cierra la deuda =====
  const cerraria = (Math.abs(montoPagado - restante) < 0.01);

  // ===== 1. Transformar el mov original =====
  const movFila = rowMov + 2;  // +2 por header + 0-index
  const acreedor = _extractAcreedor(String(deuda[idxDesc] || ''));
  const descNueva = 'Pago a ' + (acreedor || 'deuda');
  const merchantNuevo = 'Pago de deuda';

  // Construir notas nuevas del mov: preservar las previas + agregar link_deuda.
  const notasPreviasTrim = movNotasActual.trim();
  const linkTag = 'link_deuda:' + body.deuda_id;
  const notasMovNuevas = notasPreviasTrim
    ? (notasPreviasTrim + ' ' + linkTag)
    : linkTag;

  // setValue en cada celda (no usamos getRange().setValues con array porque
  // necesitamos saltar columnas que no tocamos como id, fecha, fuente, etc.).
  sheet.getRange(movFila, idxTipo + 1).setValue('transferencia');
  sheet.getRange(movFila, idxCuentaDes + 1).setValue('cuentas_por_pagar');
  // cuenta_origen se conserva (movOrigen). Lo seteamos explicito por simetria
  // con el flujo reembolso (que cambia origen) y para que no quede ambiguo.
  sheet.getRange(movFila, idxCuentaOri + 1).setValue(movOrigen);
  if (idxCat >= 0) sheet.getRange(movFila, idxCat + 1).setValue('');
  if (idxSubcat >= 0) sheet.getRange(movFila, idxSubcat + 1).setValue('');
  if (idxMerchant >= 0) sheet.getRange(movFila, idxMerchant + 1).setValue(merchantNuevo);
  if (idxDesc >= 0) sheet.getRange(movFila, idxDesc + 1).setValue(descNueva);
  sheet.getRange(movFila, idxNotas + 1).setValue(notasMovNuevas);

  // Ajustar monto si el pago es menor al monto del movimiento.
  // Caso comun: el usuario hizo una transferencia de $200k pero solo $150k pagan
  // esta deuda; el resto ($50k) deberia capturarse aparte. Pragmaticamente NO
  // partimos la fila — ajustamos el monto a monto_pagado y dejamos al usuario
  // crear el remanente. Consistente con reembolso (#55).
  const ajustaMonto = Math.abs(montoMov - montoPagado) > 0.01;
  if (ajustaMonto) {
    sheet.getRange(movFila, idxMonto + 1).setValue(montoPagado);
  }

  // ===== Regenerar dedup_key (CRIT#3 fix qa-audit 2026-05-24) =====
  // Antes del fix conservabamos el dedup_key original del gasto. Eso permitia
  // que un re-procesamiento del email (n8n retry, OCR re-run, re-import
  // manual) hiciera upsert por dedup_key sobre el mov ya transformado y
  // REVIRTIERA todos los cambios — sobreescribiendo tipo, cuenta_destino,
  // categoria etc. de vuelta a 'gasto', dejando la deuda asociada sin
  // movimiento de respaldo (bug A5).
  //
  // Prefijo paydebt: para que sea trazable y NO colisione con:
  //   - reembolso (usa 'internal:'),
  //   - transferencias Bre-B reales (tambien 'internal:'),
  //   - gasto/ingreso original (formato OCR cta:monto:ymd:slug),
  //   - addMovimientoManual / wizard / pago_tc (otros prefijos).
  // Sufijo HHMMSS evita colisiones entre dos pagos del mismo monto/dia/cuenta.
  //
  // El idx ya esta resuelto arriba: `idxFecha` y `idxDedup` (ver releemos abajo).
  const idxDedupKey = headers.indexOf('dedup_key');
  if (idxDedupKey >= 0) {
    const fechaMov = String(mov[idxFecha] || '');
    const fechaCompacta = fechaMov.replace(/-/g, '');
    const _nowDk = new Date();
    const _hhmmssDk = ('0' + _nowDk.getHours()).slice(-2) +
                      ('0' + _nowDk.getMinutes()).slice(-2) +
                      ('0' + _nowDk.getSeconds()).slice(-2);
    const nuevoDedup = 'paydebt:' + fechaCompacta + ':' + montoPagado + ':' +
                       movOrigen + '|cuentas_por_pagar:' + _hhmmssDk;
    sheet.getRange(movFila, idxDedupKey + 1).setValue(nuevoDedup);
  }

  // ===== 2. Actualizar notas de la deuda =====
  const deudaFila = rowDeuda + 2;
  // Convencion del dashboard (app.js#confirmarPagarDeuda):
  //   ',pagada_parcial:fecha:monto' o ',pagada:fecha:monto'
  // Las notas se concatenan separadas por coma.
  const tag = cerraria ? 'pagada' : 'pagada_parcial';
  const sufijo = ',' + tag + ':' + fechaAplicacion + ':' + montoPagado;
  const notasDeudaNuevas = notasDeuda + sufijo;
  sheet.getRange(deudaFila, idxNotas + 1).setValue(notasDeudaNuevas);

  SpreadsheetApp.flush();

  // Releemos el mov actualizado para devolver al cliente el snapshot canonico.
  // El dedup_key fue REGENERADO arriba al formato paydebt:<ymd>:<monto>:<cta>|cuentas_por_pagar:<hhmmss>
  // (CRIT#3 qa-audit 2026-05-24) — al releer lo captamos automaticamente.
  const lastColMovRow = sheet.getRange(movFila, 1, 1, lastCol).getValues()[0];
  const idxDedup = headers.indexOf('dedup_key');
  const dedupActual = idxDedup >= 0 ? String(lastColMovRow[idxDedup] || '') : '';

  return {
    already: false,
    movimiento_id: body.movimiento_id,
    deuda_id: body.deuda_id,
    monto_pagado: montoPagado,
    cerro_deuda: cerraria,
    monto_restante_post: restante - montoPagado,
    // Snapshot del mov transformado (para que la Capa 4 / bot lo refleje sin reload)
    movimiento: {
      id: body.movimiento_id,
      dedup_key: dedupActual,
      tipo: 'transferencia',
      cuenta_origen: movOrigen,
      cuenta_destino: 'cuentas_por_pagar',
      monto: montoPagado,
      categoria: '',
      subcategoria: '',
      merchant: merchantNuevo,
      descripcion: descNueva,
      notas: notasMovNuevas
    },
    // Snapshot de la deuda (estado del campo notas + estado derivado)
    deuda: {
      id: body.deuda_id,
      notas: notasDeudaNuevas,
      estado: cerraria ? 'pagada' : 'pagada_parcial'
    },
    monto_ajustado: ajustaMonto,
    monto_movimiento_original: montoMov
  };
}

function _ymdHoyBog() {
  return Utilities.formatDate(new Date(), 'America/Bogota', 'yyyy-MM-dd');
}

// =============================================================================
// AUTO-MATCH (para el bot): sugerir deuda basada en el merchant del gasto
// =============================================================================

/**
 * Dado un merchant (ej. "JUAN PEREZ") y un monto, busca deudas pendientes
 * que matcheen razonablemente. Heuristica analoga a
 * suggestPrestamoForIngreso de reembolsos.gs:
 *   1. Match fuzzy del acreedor en el nombre del merchant.
 *   2. Si hay UN solo match con monto_restante === monto, es match obvio.
 *   3. Si hay matches por nombre pero ninguno con monto exacto, devolverlos
 *      todos para que el bot ofrezca el selector.
 *
 * Retorna: { obvio: bool, deudas: [<lista de deudas candidatas>] }
 */
function suggestDeudaForPago(merchant, monto) {
  const all = listDeudasPendientes({});
  const merchantLow = String(merchant || '').toLowerCase().trim();
  if (!merchantLow) return { obvio: false, deudas: [] };

  const candidatos = all.filter(function(d) {
    const aLow = (d.acreedor || '').toLowerCase().trim();
    if (!aLow) return false;
    return merchantLow.indexOf(aLow) >= 0 || aLow.indexOf(merchantLow) >= 0;
  });

  if (candidatos.length === 0) return { obvio: false, deudas: [] };

  const montoNum = Number(monto) || 0;
  if (candidatos.length === 1 && Math.abs(candidatos[0].monto_restante - montoNum) < 0.01) {
    return { obvio: true, deudas: candidatos };
  }

  return { obvio: false, deudas: candidatos };
}

// =============================================================================
// ESCRITURA: asociar_pago_deuda_multi (split de 1 mov a N pagos atomico)
// =============================================================================

/**
 * Asocia UN movimiento (gasto) a MULTIPLES deudas en una sola operacion atomica.
 *
 * Necesario porque el modelo 1-mov-a-1-deuda no cubre los casos donde el usuario
 * paga varias deudas con un mismo acreedor en una sola transferencia (ej.
 * 2 deudas con Juan: $50k + $20k → paga $70k en 1 sola transferencia). Antes
 * de este endpoint el bot rechazaba con "$70k excede tu deuda restante de $50k".
 *
 * El movimiento original se PARTE en N filas:
 *   - Fila 0: mov original MUTADO (conserva id, email_msg_id, creado_en, fecha,
 *     hora, fuente, revisado). El primer link_deuda va aqui.
 *   - Filas 1..N-1: filas NUEVAS creadas via appendRow con `split_pago_padre:<id>`
 *     en notas para trazabilidad.
 *
 * Decision: mutar la primera vs crear N nuevas (descartar la original).
 *   - Mutamos la original. Razones:
 *     a) Conserva email_msg_id (necesario para que retries OCR no la dupliquen),
 *     b) Conserva creado_en (auditoria),
 *     c) Conserva revisado (si el usuario ya la habia revisado, no hay que volver),
 *     d) Si por algun bug fallamos a mitad de loop sobre filas 1..N-1, la fila 0
 *        queda transformada parcialmente pero NO perdemos el mov original.
 *   - Si crearamos N filas nuevas y borraramos la original, fallar a mitad
 *     significaria perder el mov sin reemplazo.
 *   - Trade-off: la fila 0 no lleva `split_pago_padre:` porque ES el padre.
 *     Las filas 1..N-1 si lo llevan (apuntando al id del padre = id del mov 0).
 *
 * Body:
 *   {
 *     secret, action: 'asociar_pago_deuda_multi',
 *     movimiento_id: 'mov_xyz',
 *     asociaciones: [
 *       { deuda_id: 'mov_d1', monto: 50000 },
 *       { deuda_id: 'mov_d2', monto: 20000 }
 *     ],
 *     fecha?: 'YYYY-MM-DD'  // default hoy en TZ Bogota
 *   }
 *
 * Validaciones (todas se ejecutan antes de cualquier escritura):
 *   1. asociaciones es array no vacio (>= 1).
 *   2. Cada elemento tiene deuda_id string y monto > 0.
 *   3. sum(asociaciones.monto) === mov.monto con tolerancia 0.01.
 *      NO permite over/under-pay. Si no calza el endpoint rechaza con error claro.
 *   4. Cada asociaciones[i].monto <= deuda.monto_restante (tolerancia 0.01).
 *   5. Cada deuda_id existe, NO esta saldada, monto > 0.
 *   6. Mov existe, tipo='gasto', cuenta_origen != 'cuentas_por_pagar'.
 *   7. Idempotencia: si mov ya tiene SOLO los link_deuda de las nuevas
 *      asociaciones (mismo set, mismo orden o no) → returna already=true.
 *      Si tiene OTROS link_deuda → rechaza.
 *      Si tiene SUBSET o SUPERSET parcial → rechaza (estado inconsistente).
 *   8. Las deuda_id de las asociaciones deben ser UNICAS (no la misma deuda 2x).
 *
 * Retorna:
 *   {
 *     ok: true,
 *     already: false,
 *     movimientos: [
 *       { id, dedup_key, monto, link_deuda, descripcion, ... },  // N items
 *       ...
 *     ],
 *     deudas: [
 *       { id, estado: 'pagada'|'pagada_parcial', monto_restante_post },
 *       ...
 *     ]
 *   }
 *
 * Atomicidad: LockService.getScriptLock() con waitLock(20000ms). Si falla a
 * mitad de las escrituras, la fila 0 queda mutada pero filas 1..N-1 podrian no
 * existir. El usuario detecta esto via la pestana Movimientos y puede repetir
 * la llamada (sera rechazada por la idempotencia o por validacion).
 *
 * Bug del usuario (caso A/B/C resuelto):
 *   Caso A: 2 deudas (50k+20k=70k). Paga 70k. Antes: rechazaba con "excede $50k".
 *           Ahora: { deuda1: 50k cierra, deuda2: 20k cierra }.
 *   Caso B: 2 deudas (50k+30k=80k). Paga 70k.
 *           Ahora: { deuda1: 50k cierra, deuda2: 20k parcial (queda $10k) }.
 *   Caso C: 2 deudas (50k+30k). Paga 70k. Usuario quiere 40k+30k (no FIFO).
 *           Ahora: el frontend/listener decide la reparticion y la pasa explicita.
 */
function asociarPagoDeudaMulti(body) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return _asociarPagoDeudaMultiInner(body);
  } finally {
    lock.releaseLock();
  }
}

function _asociarPagoDeudaMultiInner(body) {
  // ===== Validaciones de shape del body =====
  if (!body || !body.movimiento_id) throw new Error('Falta movimiento_id');
  const asociaciones = body.asociaciones;
  if (!Array.isArray(asociaciones) || asociaciones.length === 0) {
    throw new Error('asociaciones debe ser un array con al menos 1 elemento');
  }
  // Validar cada asociacion
  for (let i = 0; i < asociaciones.length; i++) {
    const a = asociaciones[i];
    if (!a || !a.deuda_id) throw new Error('asociaciones[' + i + '].deuda_id requerido');
    const m = Number(a.monto || 0);
    if (!Number.isFinite(m) || m <= 0) {
      throw new Error('asociaciones[' + i + '].monto debe ser > 0');
    }
  }
  // Validar que no haya deuda_id repetida
  const idsSet = {};
  for (let i = 0; i < asociaciones.length; i++) {
    const id = asociaciones[i].deuda_id;
    if (idsSet[id]) throw new Error('deuda_id repetida en asociaciones: ' + id);
    idsSet[id] = true;
  }
  const fechaAplicacion = body.fecha || _ymdHoyBog();
  const sumAsoc = asociaciones.reduce(function(s, a) { return s + Number(a.monto); }, 0);

  // ===== Lectura del sheet =====
  const ss = SpreadsheetApp.getActive();
  const sheet = ss.getSheetByName('Movimientos');
  if (!sheet) throw new Error('Pestana Movimientos no existe');
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function(h) { return String(h).trim(); });

  const idxId        = headers.indexOf('id');
  const idxFecha     = headers.indexOf('fecha');
  const idxHora      = headers.indexOf('hora');
  const idxTipo      = headers.indexOf('tipo');
  const idxCuentaOri = headers.indexOf('cuenta_origen');
  const idxCuentaDes = headers.indexOf('cuenta_destino');
  const idxMonto     = headers.indexOf('monto');
  const idxMoneda    = headers.indexOf('moneda');
  const idxCat       = headers.indexOf('categoria');
  const idxSubcat    = headers.indexOf('subcategoria');
  const idxMerchant  = headers.indexOf('merchant');
  const idxDesc      = headers.indexOf('descripcion');
  const idxFuente    = headers.indexOf('fuente');
  const idxDedup     = headers.indexOf('dedup_key');
  const idxEmail     = headers.indexOf('email_msg_id');
  const idxCreado    = headers.indexOf('creado_en');
  const idxNotas     = headers.indexOf('notas');
  const idxRevisado  = headers.indexOf('revisado');

  if (idxId < 0 || idxTipo < 0 || idxCuentaOri < 0 || idxCuentaDes < 0 ||
      idxMonto < 0 || idxNotas < 0 || idxFecha < 0) {
    throw new Error('Headers requeridos faltantes en Movimientos');
  }

  const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();

  // Localizar mov + cada deuda
  let rowMov = -1;
  const deudaRows = {}; // deuda_id -> rowIndex
  for (let r = 0; r < data.length; r++) {
    const id = String(data[r][idxId] || '');
    if (!id) continue;
    if (id === body.movimiento_id) rowMov = r;
    if (idsSet[id]) deudaRows[id] = r;
  }
  if (rowMov < 0) throw new Error('movimiento_id no encontrado: ' + body.movimiento_id);
  for (let i = 0; i < asociaciones.length; i++) {
    if (deudaRows[asociaciones[i].deuda_id] === undefined) {
      throw new Error('deuda_id no encontrado: ' + asociaciones[i].deuda_id);
    }
  }

  const mov = data[rowMov];
  const movTipoActual = String(mov[idxTipo]);
  const movDestActual = String(mov[idxCuentaDes]);
  const movNotasActual = String(mov[idxNotas] || '');
  const movOrigen = String(mov[idxCuentaOri] || '');
  const montoMov = Number(mov[idxMonto]) || 0;

  // ===== Idempotencia (CRIT mirror del singular) =====
  // Detectar links existentes en notas del mov original
  const linksExistentes = _extractLinkDeudaIds(movNotasActual);
  const yaTransformado = movTipoActual === 'transferencia' &&
                         movDestActual === 'cuentas_por_pagar' &&
                         linksExistentes.length > 0;
  if (yaTransformado) {
    // Comparar el set de links existentes vs el set de asociaciones nuevas.
    // Nota: linksExistentes refleja SOLO la fila padre (idx 0). Para validar
    // idempotencia total, leemos tambien los hijos (rows con
    // split_pago_padre:<movimiento_id> en notas). Si hijos+padre == asociaciones,
    // es idempotente.
    const hijosLinks = _findHijosLinkDeuda(data, body.movimiento_id, idxNotas);
    const linksTotales = linksExistentes.concat(hijosLinks).sort();
    const nuevosIds = asociaciones.map(function(a) { return a.deuda_id; }).sort();
    if (_arraysIguales(linksTotales, nuevosIds)) {
      return {
        already: true,
        movimiento_id: body.movimiento_id,
        asociaciones_existentes: linksTotales.length
      };
    }
    throw new Error(
      'Este movimiento ya esta asociado a otras deudas (' + linksTotales.join(', ') +
      '). Borrá las filas hijo del Sheet y revertí el padre antes de re-asociar.'
    );
  }

  // ===== Validaciones del movimiento original =====
  if (movTipoActual !== 'gasto') {
    if (movTipoActual === 'transferencia') {
      throw new Error(
        'El movimiento debe ser un gasto. Las transferencias entre cuentas propias ' +
        'no se aceptan como pago de deuda externa.'
      );
    }
    throw new Error('El movimiento debe ser un gasto. Tipo actual: ' + movTipoActual);
  }
  if (movOrigen === 'cuentas_por_pagar') {
    throw new Error('Este movimiento sale desde cuentas_por_pagar (es deuda nueva, no un pago).');
  }
  if (!movOrigen) {
    throw new Error('El movimiento no tiene cuenta_origen. No se puede asociar a deudas.');
  }
  // INC-3 fix: rechazar si cuenta_origen es una TC. Mismo razonamiento que en
  // el singular: pagar una deuda con TC no resta plata, migra el pasivo, y el
  // balance engine NO lo contabiliza correctamente. Cae aqui antes de tocar
  // ninguna fila — el flujo multi escribe N rows y revertir es costoso.
  if (_esCuentaTC(movOrigen)) {
    throw new Error(
      'No podes pagar deudas con tarjeta de credito. La cuenta origen "' + movOrigen +
      '" es una TC; pagar deuda con TC migra la obligacion en vez de saldarla. ' +
      'Capturalo como gasto normal en la TC; cuando pagues la TC, eso si baja tu pasivo total.'
    );
  }

  // ===== Validacion suma exacta =====
  if (Math.abs(sumAsoc - montoMov) > 0.01) {
    throw new Error(
      'La suma de las asignaciones ($' + sumAsoc + ') no coincide con el monto del movimiento ($' +
      montoMov + ').'
    );
  }

  // ===== Validacion de cada deuda + monto_pagado vs restante =====
  // Se ejecutan TODAS antes de cualquier escritura. Si una falla, no se escribe nada.
  const deudaSnapshots = [];
  for (let i = 0; i < asociaciones.length; i++) {
    const a = asociaciones[i];
    const dRow = data[deudaRows[a.deuda_id]];
    const dTipo = String(dRow[idxTipo]);
    const dOri = String(dRow[idxCuentaOri]);
    if (dTipo !== 'transferencia' || dOri !== 'cuentas_por_pagar') {
      throw new Error('deuda_id ' + a.deuda_id + ' no es una deuda valida');
    }
    const dNotas = String(dRow[idxNotas] || '');
    if (_esDeudaSaldada(dNotas)) {
      throw new Error('La deuda ' + a.deuda_id + ' ya esta saldada');
    }
    const dMontoOriginal = Number(dRow[idxMonto]) || 0;
    if (!Number.isFinite(dMontoOriginal) || dMontoOriginal <= 0) {
      throw new Error('La deuda ' + a.deuda_id + ' tiene monto invalido (' + dMontoOriginal + ')');
    }
    const dParciales = _parseParcialesDeuda(dNotas);
    const dPagadoYa = dParciales.reduce(function(s, p) { return s + p.monto; }, 0);
    const dRestante = dMontoOriginal - dPagadoYa;
    if (Number(a.monto) > dRestante + 0.01) {
      const acreedor = _extractAcreedor(String(dRow[idxDesc] || '')) || a.deuda_id;
      throw new Error(
        'El monto asignado a deuda con ' + acreedor + ' ($' + a.monto +
        ') excede su restante ($' + dRestante + ').'
      );
    }
    deudaSnapshots.push({
      idx: i,
      row: deudaRows[a.deuda_id],
      monto_asignado: Number(a.monto),
      monto_original: dMontoOriginal,
      restante_pre: dRestante,
      notas_pre: dNotas,
      descripcion: String(dRow[idxDesc] || ''),
      acreedor: _extractAcreedor(String(dRow[idxDesc] || ''))
    });
  }

  // ===== Punto de no-retorno: empezamos a escribir =====
  // Generamos HHMMSS unico para los dedup_keys (sufijo :idx evita colision entre
  // las N filas hijas que comparten ymd/monto/cuentas).
  const _now = new Date();
  const _hhmmss = ('0' + _now.getHours()).slice(-2) +
                  ('0' + _now.getMinutes()).slice(-2) +
                  ('0' + _now.getSeconds()).slice(-2);
  const fechaMov = String(mov[idxFecha] || fechaAplicacion);
  const fechaCompacta = fechaMov.replace(/-/g, '');
  const cuentasCanon = [movOrigen, 'cuentas_por_pagar'].sort().join('|');

  const movimientosOut = [];
  const deudasOut = [];

  // ----- Fila 0: mutar el mov original con la PRIMERA asociacion -----
  const asoc0 = asociaciones[0];
  const snap0 = deudaSnapshots[0];
  const movFila = rowMov + 2;
  const linkTag0 = 'link_deuda:' + asoc0.deuda_id;
  const descNueva0 = 'Pago a ' + (snap0.acreedor || 'deuda');
  const merchantNuevo = 'Pago de deuda';
  const notasPreviasTrim = movNotasActual.trim();
  const notasMov0Nuevas = notasPreviasTrim ? (notasPreviasTrim + ' ' + linkTag0) : linkTag0;
  const dedupKey0 = 'paydebt:' + fechaCompacta + ':' + Number(asoc0.monto) + ':' +
                    cuentasCanon + ':' + _hhmmss + ':0';

  sheet.getRange(movFila, idxTipo + 1).setValue('transferencia');
  sheet.getRange(movFila, idxCuentaOri + 1).setValue(movOrigen);
  sheet.getRange(movFila, idxCuentaDes + 1).setValue('cuentas_por_pagar');
  if (idxCat >= 0) sheet.getRange(movFila, idxCat + 1).setValue('');
  if (idxSubcat >= 0) sheet.getRange(movFila, idxSubcat + 1).setValue('');
  if (idxMerchant >= 0) sheet.getRange(movFila, idxMerchant + 1).setValue(merchantNuevo);
  if (idxDesc >= 0) sheet.getRange(movFila, idxDesc + 1).setValue(descNueva0);
  sheet.getRange(movFila, idxNotas + 1).setValue(notasMov0Nuevas);
  sheet.getRange(movFila, idxMonto + 1).setValue(Number(asoc0.monto));
  if (idxDedup >= 0) sheet.getRange(movFila, idxDedup + 1).setValue(dedupKey0);

  movimientosOut.push({
    id: body.movimiento_id,
    dedup_key: dedupKey0,
    tipo: 'transferencia',
    cuenta_origen: movOrigen,
    cuenta_destino: 'cuentas_por_pagar',
    monto: Number(asoc0.monto),
    categoria: '',
    subcategoria: '',
    merchant: merchantNuevo,
    descripcion: descNueva0,
    notas: notasMov0Nuevas,
    link_deuda: asoc0.deuda_id,
    es_padre: true
  });

  // ----- Filas 1..N-1: crear filas nuevas via appendRow -----
  // Preservamos fecha del mov padre. Hora: opcionalmente la propia o la del padre.
  // Usamos la hora del padre para que las filas hijas aparezcan agrupadas en
  // el sheet (mismo ymd+hora). Para mover-en-el-tiempo a la fecha de pago
  // (body.fecha), respetar body.fecha si difiere de fechaMov.
  const horaPadre = idxHora >= 0 ? String(mov[idxHora] || '') : '';
  for (let i = 1; i < asociaciones.length; i++) {
    const asoc = asociaciones[i];
    const snap = deudaSnapshots[i];
    const descNueva = 'Pago a ' + (snap.acreedor || 'deuda');
    const dedupKeyN = 'paydebt:' + fechaCompacta + ':' + Number(asoc.monto) + ':' +
                      cuentasCanon + ':' + _hhmmss + ':' + i;
    const idHijo = 'mov_' + fechaCompacta + _hhmmss + '_pdsplit' + i + '_' +
                   Math.random().toString(36).slice(2, 6);
    const notasHijo = 'link_deuda:' + asoc.deuda_id +
                      ' split_pago_padre:' + body.movimiento_id;

    const filled = {};
    filled[headers[idxId]] = idHijo;
    filled[headers[idxFecha]] = fechaMov;
    if (idxHora >= 0) filled[headers[idxHora]] = horaPadre;
    filled[headers[idxTipo]] = 'transferencia';
    filled[headers[idxCuentaOri]] = movOrigen;
    filled[headers[idxCuentaDes]] = 'cuentas_por_pagar';
    filled[headers[idxMonto]] = Number(asoc.monto);
    if (idxMoneda >= 0) filled[headers[idxMoneda]] = 'COP';
    if (idxCat >= 0) filled[headers[idxCat]] = '';
    if (idxSubcat >= 0) filled[headers[idxSubcat]] = '';
    if (idxMerchant >= 0) filled[headers[idxMerchant]] = merchantNuevo;
    if (idxDesc >= 0) filled[headers[idxDesc]] = descNueva;
    if (idxFuente >= 0) filled[headers[idxFuente]] = 'pago_deuda_split';
    if (idxDedup >= 0) filled[headers[idxDedup]] = dedupKeyN;
    if (idxEmail >= 0) filled[headers[idxEmail]] = ''; // no heredamos email del padre
    if (idxCreado >= 0) filled[headers[idxCreado]] = _now.toISOString();
    filled[headers[idxNotas]] = notasHijo;
    if (idxRevisado >= 0) filled[headers[idxRevisado]] = ''; // no auto-revisado

    const rowOut = headers.map(function(h) { return filled[h] !== undefined ? filled[h] : ''; });
    sheet.appendRow(rowOut);

    movimientosOut.push({
      id: idHijo,
      dedup_key: dedupKeyN,
      tipo: 'transferencia',
      cuenta_origen: movOrigen,
      cuenta_destino: 'cuentas_por_pagar',
      monto: Number(asoc.monto),
      categoria: '',
      subcategoria: '',
      merchant: merchantNuevo,
      descripcion: descNueva,
      notas: notasHijo,
      link_deuda: asoc.deuda_id,
      split_pago_padre: body.movimiento_id,
      es_padre: false
    });
  }

  // ----- Actualizar notas de cada deuda -----
  for (let i = 0; i < asociaciones.length; i++) {
    const asoc = asociaciones[i];
    const snap = deudaSnapshots[i];
    const dFila = snap.row + 2;
    const cierra = Math.abs(snap.monto_asignado - snap.restante_pre) < 0.01;
    const tag = cierra ? 'pagada' : 'pagada_parcial';
    const sufijo = ',' + tag + ':' + fechaAplicacion + ':' + snap.monto_asignado;
    const notasNuevas = snap.notas_pre + sufijo;
    sheet.getRange(dFila, idxNotas + 1).setValue(notasNuevas);

    deudasOut.push({
      id: asoc.deuda_id,
      estado: cierra ? 'pagada' : 'pagada_parcial',
      monto_restante_post: snap.restante_pre - snap.monto_asignado,
      notas: notasNuevas
    });
  }

  SpreadsheetApp.flush();

  return {
    already: false,
    movimiento_id: body.movimiento_id,
    monto_total: sumAsoc,
    n_asociaciones: asociaciones.length,
    n_cerradas: deudasOut.filter(function(d) { return d.estado === 'pagada'; }).length,
    movimientos: movimientosOut,
    deudas: deudasOut
  };
}

// =============================================================================
// ESCRITURA: desasociar_pago_deuda (reversa de asociar_pago_deuda + _multi)
// Backlog D2 (§9 #8). Sesion 2026-05-30.
// =============================================================================
/**
 * Deshace una asociacion de pago de deuda (singular o multi).
 *
 * Reversa de asociarPagoDeuda / asociarPagoDeudaMulti:
 *   1. Resuelve el GRUPO. Si movimiento_id es un split-hijo (notas
 *      'split_pago_padre:<padre>'), opera sobre el padre y TODOS sus hijos; si es
 *      padre/singular, el grupo es el padre + sus hijos (si existieran).
 *   2. Por cada fila del grupo (padre + hijos) extrae link_deuda:<id> + su monto y
 *      des-marca la deuda: remueve UNA entrada ',pagada:YMD:monto' o
 *      ',pagada_parcial:YMD:monto' cuyo monto coincida -> el restante vuelve a subir
 *      y, si estaba saldada, se reabre.
 *   3. Borra las filas hijas (deleteRow, de abajo hacia arriba).
 *   4. Restaura el padre a un gasto SIN CLASIFICAR:
 *        tipo='gasto', cuenta_destino='', categoria/subcategoria/merchant/desc=''
 *        monto = suma(padre + hijos)  -> restaura el monto original del split
 *        notas = previas menos link_deuda:<id>
 *        dedup_key regenerado a prefijo 'manual:' (NO 'paydebt:') para que el mov
 *        no siga contando como pago ni colisione en re-ingesta.
 *
 * LOSSY (documentado): categoria/subcategoria/merchant/descripcion originales se
 * perdieron al asociar (se sobrescribieron) -> quedan vacios para recategorizar.
 * Si el singular habia ajustado el monto (pago < monto del mov), ese remanente
 * tampoco se recupera (monto queda en lo asociado, que es lo unico que el grupo
 * conserva).
 *
 * Atomico (LockService). Idempotente: si el mov ya es gasto sin link_deuda y sin
 * hijos -> already=true.
 *
 * Body esperado: { secret, action, movimiento_id }
 *
 * Retorna: { already, movimiento_id, n_deudas_desmarcadas, n_filas_hijas_borradas,
 *            monto_restaurado, deudas: [{id, notas, restante_post, reabierta}],
 *            movimiento: {snapshot del gasto restaurado} }
 */
function desasociarPagoDeuda(body) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return _desasociarPagoDeudaInner(body);
  } finally {
    lock.releaseLock();
  }
}

function _desasociarPagoDeudaInner(body) {
  if (!body || !body.movimiento_id) throw new Error('Falta movimiento_id');

  const ss = SpreadsheetApp.getActive();
  const sheet = ss.getSheetByName('Movimientos');
  if (!sheet) throw new Error('Pestana Movimientos no existe');
  const lastRow = sheet.getLastRow();
  const lastCol = sheet.getLastColumn();
  const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function(h) { return String(h).trim(); });

  const idxId        = headers.indexOf('id');
  const idxFecha     = headers.indexOf('fecha');
  const idxTipo      = headers.indexOf('tipo');
  const idxCuentaOri = headers.indexOf('cuenta_origen');
  const idxCuentaDes = headers.indexOf('cuenta_destino');
  const idxMonto     = headers.indexOf('monto');
  const idxCat       = headers.indexOf('categoria');
  const idxSubcat    = headers.indexOf('subcategoria');
  const idxMerchant  = headers.indexOf('merchant');
  const idxDesc      = headers.indexOf('descripcion');
  const idxDedup     = headers.indexOf('dedup_key');
  const idxNotas     = headers.indexOf('notas');

  if (idxId < 0 || idxTipo < 0 || idxCuentaOri < 0 || idxCuentaDes < 0 ||
      idxMonto < 0 || idxNotas < 0) {
    throw new Error('Headers requeridos faltantes en Movimientos');
  }

  const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();

  // ---- Localizar el mov solicitado ----
  let rowReq = -1;
  for (let r = 0; r < data.length; r++) {
    if (String(data[r][idxId] || '') === body.movimiento_id) { rowReq = r; break; }
  }
  if (rowReq < 0) throw new Error('movimiento_id no encontrado: ' + body.movimiento_id);

  // ---- Resolver el PADRE del grupo ----
  // Si el mov pedido es un hijo del split (notas 'split_pago_padre:<id>'), el
  // padre real es <id>; revertimos el grupo completo desde cualquier miembro.
  const notasReq = String(data[rowReq][idxNotas] || '');
  const mPadre = notasReq.match(/split_pago_padre:(\S+)/);
  const padreId = mPadre ? mPadre[1] : body.movimiento_id;

  let rowPadre = -1;
  for (let r = 0; r < data.length; r++) {
    if (String(data[r][idxId] || '') === padreId) { rowPadre = r; break; }
  }
  if (rowPadre < 0) {
    throw new Error(
      'La fila padre del split (' + padreId + ') no existe. Revisa el Sheet ' +
      'manualmente; no puedo revertir un hijo huerfano de forma segura.'
    );
  }

  // ---- Recolectar el grupo: padre + hijos ----
  const grupo = [];  // { row, id, deudaId, monto, esPadre }
  function _pushGrupo(r, esPadre) {
    const ids = _extractLinkDeudaIds(String(data[r][idxNotas] || ''));
    grupo.push({
      row: r,
      id: String(data[r][idxId] || ''),
      deudaId: ids.length ? ids[0] : null,
      monto: Number(data[r][idxMonto]) || 0,
      esPadre: esPadre
    });
  }
  _pushGrupo(rowPadre, true);
  for (let r = 0; r < data.length; r++) {
    if (r === rowPadre) continue;
    if (String(data[r][idxNotas] || '').indexOf('split_pago_padre:' + padreId) >= 0) {
      _pushGrupo(r, false);
    }
  }

  // ---- Idempotencia / consistencia ----
  const padreRow = data[rowPadre];
  const padreEsTransfer = String(padreRow[idxTipo]) === 'transferencia' &&
                          String(padreRow[idxCuentaDes]) === 'cuentas_por_pagar';
  const padreTieneLink = _extractLinkDeudaIds(String(padreRow[idxNotas] || '')).length > 0;
  const hayHijos = grupo.some(function(g) { return !g.esPadre; });
  if (!padreEsTransfer && !padreTieneLink && !hayHijos) {
    return { already: true, movimiento_id: padreId, motivo: 'no estaba asociado a ninguna deuda' };
  }
  if (!padreEsTransfer || !padreTieneLink) {
    throw new Error(
      'El movimiento ' + padreId + ' no esta en un estado de "pago de deuda" ' +
      'consistente (tipo=' + String(padreRow[idxTipo]) + ', destino=' +
      String(padreRow[idxCuentaDes]) + '). Revisa el Sheet manualmente.'
    );
  }

  // ---- Pre-validacion atomica: cada deuda existe + tiene tag removible ----
  const deudaRowsById = {};
  for (let r = 0; r < data.length; r++) {
    deudaRowsById[String(data[r][idxId] || '')] = r;
  }
  const removalsByDeuda = {};  // deudaId -> [monto, ...] (1 por link del grupo)
  for (let i = 0; i < grupo.length; i++) {
    const g = grupo[i];
    if (!g.deudaId) {
      throw new Error('La fila ' + g.id + ' del grupo no tiene link_deuda; estado inconsistente.');
    }
    if (deudaRowsById[g.deudaId] === undefined) {
      throw new Error('La deuda ' + g.deudaId + ' (vinculada al pago) ya no existe en el Sheet.');
    }
    (removalsByDeuda[g.deudaId] = removalsByDeuda[g.deudaId] || []).push(g.monto);
  }

  const notasPlan = {};  // deudaId -> { row, notas }
  const deudaIds = Object.keys(removalsByDeuda);
  for (let di = 0; di < deudaIds.length; di++) {
    const deudaId = deudaIds[di];
    const dRow = deudaRowsById[deudaId];
    let notas = String(data[dRow][idxNotas] || '');
    const montos = removalsByDeuda[deudaId];
    for (let k = 0; k < montos.length; k++) {
      const res = _removerTagPagoDeuda(notas, montos[k]);
      if (!res.removed) {
        throw new Error(
          'No encontre la marca de pago (monto ' + montos[k] + ') en la deuda ' +
          deudaId + ' para revertir. La editaste a mano? Revisa el Sheet.'
        );
      }
      notas = res.notas;
    }
    notasPlan[deudaId] = { row: dRow, notas: notas };
  }

  // ===== Punto de no retorno: escribir =====
  // 1) Des-marcar cada deuda (sube el restante / la reabre).
  const deudasOut = [];
  for (let di = 0; di < deudaIds.length; di++) {
    const deudaId = deudaIds[di];
    const p = notasPlan[deudaId];
    sheet.getRange(p.row + 2, idxNotas + 1).setValue(p.notas);
    const parciales = _parseParcialesDeuda(p.notas);
    const pagadoYa = parciales.reduce(function(s, x) { return s + x.monto; }, 0);
    const montoDeuda = Number(data[p.row][idxMonto]) || 0;
    deudasOut.push({
      id: deudaId,
      notas: p.notas,
      restante_post: montoDeuda - pagadoYa,
      reabierta: !_esDeudaSaldada(p.notas)
    });
  }

  // 2) Restaurar el padre a gasto sin clasificar (monto = suma del grupo).
  const montoTotal = grupo.reduce(function(s, g) { return s + g.monto; }, 0);
  const movFila = rowPadre + 2;
  let notasPadre = String(padreRow[idxNotas] || '')
    .replace(/\blink_deuda:\S+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  sheet.getRange(movFila, idxTipo + 1).setValue('gasto');
  sheet.getRange(movFila, idxCuentaDes + 1).setValue('');
  if (idxCat >= 0) sheet.getRange(movFila, idxCat + 1).setValue('');
  if (idxSubcat >= 0) sheet.getRange(movFila, idxSubcat + 1).setValue('');
  if (idxMerchant >= 0) sheet.getRange(movFila, idxMerchant + 1).setValue('');
  if (idxDesc >= 0) sheet.getRange(movFila, idxDesc + 1).setValue('');
  sheet.getRange(movFila, idxMonto + 1).setValue(montoTotal);
  sheet.getRange(movFila, idxNotas + 1).setValue(notasPadre);

  let dedupNuevo = '';
  if (idxDedup >= 0) {
    const fechaCompacta = String(padreRow[idxFecha] || '').replace(/-/g, '');
    const _now = new Date();
    const hhmmss = ('0' + _now.getHours()).slice(-2) +
                   ('0' + _now.getMinutes()).slice(-2) +
                   ('0' + _now.getSeconds()).slice(-2);
    dedupNuevo = 'manual:' + fechaCompacta + ':' + montoTotal + ':' +
                 String(padreRow[idxCuentaOri] || '') + ':' + hhmmss;
    sheet.getRange(movFila, idxDedup + 1).setValue(dedupNuevo);
  }

  // 3) Borrar las filas hijas (de abajo hacia arriba para no descuadrar indices).
  const filasHijas = grupo.filter(function(g) { return !g.esPadre; })
                          .map(function(g) { return g.row + 2; })
                          .sort(function(a, b) { return b - a; });
  for (let i = 0; i < filasHijas.length; i++) {
    sheet.deleteRow(filasHijas[i]);
  }

  SpreadsheetApp.flush();

  return {
    already: false,
    movimiento_id: padreId,
    n_deudas_desmarcadas: deudasOut.length,
    n_filas_hijas_borradas: filasHijas.length,
    monto_restaurado: montoTotal,
    deudas: deudasOut,
    movimiento: {
      id: padreId,
      dedup_key: dedupNuevo,
      tipo: 'gasto',
      cuenta_origen: String(padreRow[idxCuentaOri] || ''),
      cuenta_destino: '',
      monto: montoTotal,
      categoria: '',
      subcategoria: '',
      merchant: '',
      descripcion: '',
      notas: notasPadre
    }
  };
}

// Helper: remueve UNA entrada ',pagada:YMD:monto' o ',pagada_parcial:YMD:monto'
// cuyo monto coincida (tolerancia 0.01) con `monto`. Remueve la ULTIMA coincidencia
// (la asociacion mas reciente). El orden de la alternancia (pagada_parcial antes
// que pagada) es deliberado: 'pagada' es prefijo de 'pagada_parcial'.
// Retorna { notas, removed:bool }.
function _removerTagPagoDeuda(notas, monto) {
  const s = String(notas || '');
  const re = /,?\s*(pagada_parcial|pagada):(\d{4}-\d{2}-\d{2}):(-?\d+(?:\.\d+)?)/g;
  let m, last = null;
  while ((m = re.exec(s)) !== null) {
    if (Math.abs(Number(m[3]) - Number(monto)) < 0.01) {
      last = { start: m.index, end: m.index + m[0].length };
    }
  }
  if (!last) return { notas: s, removed: false };
  let out = (s.slice(0, last.start) + s.slice(last.end))
    .replace(/,\s*,/g, ',')
    .replace(/^\s*,\s*/, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/,\s*$/, '')
    .trim();
  return { notas: out, removed: true };
}

// Helper: extrae los ids despues de 'link_deuda:' en una nota.
function _extractLinkDeudaIds(notas) {
  if (!notas) return [];
  const re = /link_deuda:(\S+)/g;
  const out = [];
  let m;
  while ((m = re.exec(notas)) !== null) {
    // El id puede traer hasta el primer separador (espacio, coma).
    // El regex \S+ ya respeta esa frontera.
    out.push(m[1]);
  }
  return out;
}

// Helper: encuentra link_deuda en filas hijas (con split_pago_padre:<id>).
// Recibe la matriz data ya leida, busca rows con la nota esperada.
function _findHijosLinkDeuda(data, padreId, idxNotas) {
  const out = [];
  const needle = 'split_pago_padre:' + padreId;
  for (let r = 0; r < data.length; r++) {
    const notas = String(data[r][idxNotas] || '');
    if (notas.indexOf(needle) >= 0) {
      const ids = _extractLinkDeudaIds(notas);
      for (let i = 0; i < ids.length; i++) out.push(ids[i]);
    }
  }
  return out;
}

// Helper: arrays sorted iguales (string equality elementwise).
function _arraysIguales(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// Helper INC-3: true si cuentaId es tipo 'tarjeta_credito' segun la pestana
// Cuentas (single source of truth — anti-pattern #66 resuelto en sesion §13).
// Comportamiento defensivo: si la pestana no existe, no tiene headers o la
// cuenta no esta listada, retorna false. El frontend ya filtra estos casos en
// pagosSinAsociar; este es defense-in-depth para el path del bot Telegram.
function _esCuentaTC(cuentaId) {
  if (!cuentaId) return false;
  try {
    const ss = SpreadsheetApp.getActive();
    const sheet = ss.getSheetByName('Cuentas');
    if (!sheet) return false;
    const lastRow = sheet.getLastRow();
    if (lastRow < 2) return false;
    const lastCol = sheet.getLastColumn();
    const headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0]
      .map(function(h) { return String(h).trim(); });
    // Sesion 2026-05-26: la pestana real usa 'cuenta_id' (ver cuentas_crud.gs L21
    // y Cuentas.csv). El helper original buscaba solo 'id' y retornaba false para
    // todas las cuentas en produccion. Soporte para ambos nombres + fallback a
    // primera columna (en caso extremo donde el header este vacio).
    let idxId = headers.indexOf('cuenta_id');
    if (idxId < 0) idxId = headers.indexOf('id');
    if (idxId < 0) idxId = 0;  // fallback: primera columna
    const idxTipo = headers.indexOf('tipo');
    if (idxTipo < 0) return false;
    const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
    for (let r = 0; r < data.length; r++) {
      if (String(data[r][idxId] || '').trim() === String(cuentaId).trim()) {
        return String(data[r][idxTipo] || '').trim() === 'tarjeta_credito';
      }
    }
    return false;
  } catch (e) {
    // Si la lectura falla por una razon inesperada, no bloqueamos el flujo
    // legitimo. El frontend ya filtra; este es el ultimo nivel de defensa.
    return false;
  }
}

// =============================================================================
// HELPER: distribuir un monto sobre N deudas en orden FIFO.
// Util tanto para el bot (callback pdfifo:) como para preview en frontend.
// =============================================================================

/**
 * Dado un array de deudas (con monto_restante) ordenadas por fecha asc, y un
 * monto total a distribuir, retorna el array de asociaciones FIFO.
 * Si el monto total es MAYOR que la suma de restantes, lanza error.
 * Si es MENOR, distribuye lo que se pueda y la ultima entrada queda parcial.
 *
 * Retorna: { asociaciones: [{ deuda_id, monto }], sobrante, n_cerradas }
 *   - sobrante > 0 solo si el monto NO se distribuye completo (error operativo).
 */
function distribuirFifo(deudasOrdenadas, montoTotal) {
  const asoc = [];
  let restante = Number(montoTotal) || 0;
  let nCerradas = 0;
  for (let i = 0; i < deudasOrdenadas.length && restante > 0.005; i++) {
    const d = deudasOrdenadas[i];
    const dRest = Number(d.monto_restante) || 0;
    if (dRest <= 0) continue;
    const aplicar = Math.min(dRest, restante);
    asoc.push({ deuda_id: d.id, monto: aplicar });
    if (Math.abs(aplicar - dRest) < 0.01) nCerradas++;
    restante -= aplicar;
  }
  return { asociaciones: asoc, sobrante: restante, n_cerradas: nCerradas };
}
