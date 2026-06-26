// Reembolsos: cierre del modulo "Me deben" (entrada #55 del DISENO_v2, sesion
// 2026-05-17). Implementa los endpoints que consumen el bot Telegram y el
// dashboard cuando un ingreso recibido es un reembolso de un prestamo previo.
//
// Estrategia: A3 + B2 + C2 + D1+.
//   - Auto-match fuzzy: el bot detecta nombre similar en prestamos pendientes.
//   - Boton manual siempre disponible en todos los ingresos.
//   - Edita el mov original (no crea uno nuevo) a tipo=transferencia.
//   - Soporta pago parcial con notas:parcial:X@fecha.
//   - Bot al momento + segunda oportunidad en dashboard.
//
// Para activar: pegar este archivo como archivo NUEVO en el proyecto Apps Script
// (nombre sugerido: reembolsos.gs). Despues agregar 2 case al switch del doPost
// en config_dashboard.gs (ver SETUP_REEMBOLSOS.md o las instrucciones en chat).
//
// Modelo de "Me deben":
//   - Prestamo dado: mov tipo=transferencia, cuenta_origen=<banco>,
//     cuenta_destino=cuentas_por_cobrar, descripcion="Prestamo a Jose".
//   - Notas del prestamo:
//     "" (vacio) => prestamo activo, no se ha pagado nada.
//     "parcial:8000@2026-05-17" => se pago $8k parcial. Mas parciales se
//       concatenan separados por espacio.
//     "saldado:2026-05-20" => prestamo cerrado. No vuelve a aparecer pendiente.
//   - El monto restante = monto_original - suma(parciales).

// =============================================================================
// LECTURA: list_prestamos_pendientes
// =============================================================================

/**
 * Lista todos los prestamos pendientes con monto_restante calculado.
 * Filtros opcionales:
 *   - deudor: substring a matchear contra descripcion (case-insensitive, fuzzy).
 *   - desdeYMD: solo prestamos creados desde esa fecha (YYYY-MM-DD).
 *
 * Retorna array de objetos:
 *   { id, fecha, monto_original, monto_restante, descripcion, deudor, notas, parciales: [{monto, fecha}] }
 *
 * Ordenado por fecha desc (mas reciente primero).
 */
function listPrestamosPendientes(opts) {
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

  if (idxId < 0 || idxTipo < 0 || idxCuentaDes < 0 || idxMonto < 0) {
    throw new Error('Headers requeridos faltantes en Movimientos');
  }

  const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  const out = [];
  const deudorFilter = opts.deudor ? String(opts.deudor).toLowerCase().trim() : null;
  const desdeYMD = opts.desdeYMD || null;

  for (let r = 0; r < data.length; r++) {
    const row = data[r];
    const tipo = String(row[idxTipo] || '');
    const cuentaDestino = String(row[idxCuentaDes] || '');
    if (tipo !== 'transferencia') continue;
    if (cuentaDestino !== 'cuentas_por_cobrar') continue;

    const notas = String(row[idxNotas] || '');
    // Filtro principal: saldados se descartan.
    if (notas.indexOf('saldado:') >= 0) continue;

    const fecha = String(row[idxFecha] || '');
    if (desdeYMD && fecha < desdeYMD) continue;

    const descripcion = String(row[idxDesc] || '');
    const deudor = _extractDeudor(descripcion);

    if (deudorFilter) {
      // Match fuzzy: el filtro debe aparecer en deudor o descripcion (case-insensitive).
      const haystack = (deudor + ' ' + descripcion).toLowerCase();
      if (haystack.indexOf(deudorFilter) < 0) continue;
    }

    const monto = Number(row[idxMonto]) || 0;
    const parciales = _parseParciales(notas);
    const pagado = parciales.reduce(function(s, p) { return s + p.monto; }, 0);
    const restante = monto - pagado;

    // Si restante <= 0 pero no marcado saldado, lo tratamos como pendiente con
    // monto_restante=0 (caso edge: parciales que sumaron mas o igual sin cierre
    // explicito). El consumidor debe ver que ya esta cubierto y marcarlo saldado.
    out.push({
      id: String(row[idxId] || ''),
      fecha: fecha,
      monto_original: monto,
      monto_restante: restante,
      pagado_parcial: pagado,
      descripcion: descripcion,
      deudor: deudor,
      notas: notas,
      parciales: parciales,
      cuenta_origen: String(row[idxCuentaOri] || '') // donde estaba el dinero antes del prestamo
    });
  }

  out.sort(function(a, b) { return (b.fecha < a.fecha ? -1 : (b.fecha > a.fecha ? 1 : 0)); });
  return out;
}

/**
 * Parsea notas de un prestamo y extrae los parciales pagados.
 * Formato esperado: "parcial:8000@2026-05-17 parcial:5000@2026-06-01"
 * Retorna [{ monto, fecha }] ordenado por fecha asc.
 */
function _parseParciales(notas) {
  if (!notas) return [];
  const re = /parcial:(\d+(?:\.\d+)?)@(\d{4}-\d{2}-\d{2})/g;
  const out = [];
  let m;
  while ((m = re.exec(notas)) !== null) {
    out.push({ monto: Number(m[1]), fecha: m[2] });
  }
  out.sort(function(a, b) { return a.fecha < b.fecha ? -1 : (a.fecha > b.fecha ? 1 : 0); });
  return out;
}

/**
 * Extrae el deudor de la descripcion del prestamo.
 * Convenciones soportadas:
 *   "Prestamo a Jose"           -> "Jose"
 *   "Prestamo a Jose Perez"     -> "Jose Perez"
 *   "Almuerzo prestado a Maria" -> "Maria"
 *   Cualquier otro              -> primera palabra significativa
 */
function _extractDeudor(descripcion) {
  if (!descripcion) return '';
  const d = String(descripcion).trim();
  // Pattern: "... a NOMBRE [APELLIDO]" (toma todo despues de " a ").
  // Permite letras latinas con acentos via escape unicode U+00C0 a U+017F
  // (cubre A-grave a Latin Extended-A: N-tilde, vocales acentuadas, etc).
  // Construido via new RegExp para evitar literales unicode en el source.
  const m1 = d.match(new RegExp(
    '\\ba\\s+([A-Za-z\\u00C0-\\u017F][\\w\\s\\u00C0-\\u017F]+?)(?:\\s*[,.;()]|$)'
  ));
  if (m1) return m1[1].trim();
  // Fallback: ultima palabra significativa
  const parts = d.split(/\s+/).filter(function(p) { return p.length > 2; });
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

// =============================================================================
// ESCRITURA: mark_reembolso (atomico con LockService)
// =============================================================================

/**
 * Marca un ingreso como reembolso de un prestamo:
 *   1. Edita el mov_ingreso para que sea tipo=transferencia,
 *      cuenta_origen=cuentas_por_cobrar, cuenta_destino=<cuenta original donde
 *      entro el dinero>, categoria='', subcategoria='', descripcion ajustada.
 *   2. Actualiza notas del prestamo: si modo='total' o el monto cierra el
 *      prestamo, agrega "saldado:YYYY-MM-DD". Si modo='parcial', agrega
 *      "parcial:X@YYYY-MM-DD" (acumula si ya hay otros).
 *   3. Regenera dedup_key del ingreso editado al formato canonico de
 *      transferencia.
 *
 * Body esperado:
 *   { ingreso_id, prestamo_id, modo: 'total' | 'parcial', monto_aplicado, fecha? }
 *
 * Idempotente: si el ingreso ya esta como transferencia, devuelve already=true
 * sin tocar nada. Atomico via LockService.
 *
 * Retorna: { ingreso_actualizado, prestamo_actualizado, monto_restante_post }
 */
function markReembolso(body) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    return _markReembolsoInner(body);
  } finally {
    lock.releaseLock();
  }
}

function _markReembolsoInner(body) {
  if (!body || !body.ingreso_id || !body.prestamo_id) {
    throw new Error('Faltan ingreso_id o prestamo_id');
  }
  const modo = body.modo === 'parcial' ? 'parcial' : 'total';
  const montoAplicado = Number(body.monto_aplicado || 0);
  if (montoAplicado <= 0) throw new Error('monto_aplicado debe ser > 0');
  const fechaAplicacion = body.fecha || _ymdHoy();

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
  const idxDesc      = headers.indexOf('descripcion');
  const idxNotas     = headers.indexOf('notas');
  const idxDedup     = headers.indexOf('dedup_key');
  const idxMerchant  = headers.indexOf('merchant');

  const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  let rowIngreso = -1, rowPrestamo = -1;
  for (let r = 0; r < data.length; r++) {
    const id = String(data[r][idxId] || '');
    if (id === body.ingreso_id) rowIngreso = r;
    if (id === body.prestamo_id) rowPrestamo = r;
  }
  if (rowIngreso < 0) throw new Error('ingreso_id no encontrado: ' + body.ingreso_id);
  if (rowPrestamo < 0) throw new Error('prestamo_id no encontrado: ' + body.prestamo_id);

  const ingreso = data[rowIngreso];
  const prestamo = data[rowPrestamo];

  // Idempotencia: si el ingreso ya es transferencia, no tocar nada.
  if (String(ingreso[idxTipo]) === 'transferencia' && String(ingreso[idxCuentaOri]) === 'cuentas_por_cobrar') {
    return {
      already: true,
      ingreso_id: body.ingreso_id,
      prestamo_id: body.prestamo_id
    };
  }

  // Validar prestamo
  if (String(prestamo[idxTipo]) !== 'transferencia') throw new Error('prestamo_id no es una transferencia');
  if (String(prestamo[idxCuentaDes]) !== 'cuentas_por_cobrar') throw new Error('prestamo_id no es a cuentas_por_cobrar');
  const notasPrestamo = String(prestamo[idxNotas] || '');
  if (notasPrestamo.indexOf('saldado:') >= 0) throw new Error('prestamo ya esta saldado');

  // Calcular monto restante del prestamo
  const montoOriginal = Number(prestamo[idxMonto]) || 0;
  const parciales = _parseParciales(notasPrestamo);
  const pagadoYa = parciales.reduce(function(s, p) { return s + p.monto; }, 0);
  const restante = montoOriginal - pagadoYa;

  if (montoAplicado > restante + 0.01) {
    throw new Error('monto_aplicado ($' + montoAplicado + ') excede el restante del prestamo ($' + restante + ')');
  }

  // Determinar si este pago cierra el prestamo
  const cerraria = (modo === 'total') || (Math.abs(montoAplicado - restante) < 0.01);

  // === 1. Editar el mov ingreso a transferencia ===
  const cuentaOriginal = String(ingreso[idxCuentaDes] || ''); // donde entro el dinero
  if (!cuentaOriginal) throw new Error('ingreso no tiene cuenta_destino');

  const ingresoFila = rowIngreso + 2; // +2 porque rowIngreso es 0-indexed y hay header
  const merchantOriginal = idxMerchant >= 0 ? String(ingreso[idxMerchant] || '') : '';
  const descOriginal = String(ingreso[idxDesc] || '');
  const descNueva = _buildReembolsoDescripcion(prestamo[idxDesc], merchantOriginal, descOriginal);

  // Si el monto aplicado es MENOR al monto del ingreso, el resto debe quedarse como ingreso normal.
  // Caso comun: Jose te paga $24k que cubren prestamo de $16k + $8k extra (regalo, cafe del dia, etc.).
  // Decision pragmatica: NO partir el mov. El monto del ingreso se ajusta a monto_aplicado.
  // El sobrante NO se preserva automaticamente - el usuario debe crearlo manualmente si quiere.
  // Esto es coherente con el caso comun (monto_aplicado === monto_ingreso) y deja el caso edge
  // a captura manual.
  const montoIngresoOriginal = Number(ingreso[idxMonto]) || 0;
  const ajustaMonto = Math.abs(montoIngresoOriginal - montoAplicado) > 0.01;

  // Editar campos
  sheet.getRange(ingresoFila, idxTipo + 1).setValue('transferencia');
  sheet.getRange(ingresoFila, idxCuentaOri + 1).setValue('cuentas_por_cobrar');
  sheet.getRange(ingresoFila, idxCuentaDes + 1).setValue(cuentaOriginal);
  sheet.getRange(ingresoFila, idxCat + 1).setValue('');
  sheet.getRange(ingresoFila, idxSubcat + 1).setValue('');
  sheet.getRange(ingresoFila, idxDesc + 1).setValue(descNueva);
  if (ajustaMonto) {
    sheet.getRange(ingresoFila, idxMonto + 1).setValue(montoAplicado);
  }

  // Regenerar dedup_key con formato canonico de transferencia + sufijo HHMMSS.
  // Formato: "internal:<fechaCompacta>:<monto>:<cuentas_canon>:<hhmmss>"
  // El sufijo HHMMSS va al FINAL (no desplaza los segmentos posicionales) y evita
  // la colision entre dos reembolsos del mismo monto, misma fecha y misma cuenta:
  // cada uno transforma un ingreso distinto, pero sin el sufijo ambas filas
  // quedarian con el mismo dedup_key, violando la unicidad.
  const fechaIngreso = String(ingreso[idxFecha] || '');
  const fechaCompacta = fechaIngreso.replace(/-/g, '');
  const cuentasCanon = ['cuentas_por_cobrar', cuentaOriginal].sort().join('|');
  const _now = new Date();
  const _hhmmss = ('0' + _now.getHours()).slice(-2) + ('0' + _now.getMinutes()).slice(-2) + ('0' + _now.getSeconds()).slice(-2);
  const nuevoDedup = 'internal:' + fechaCompacta + ':' + montoAplicado + ':' + cuentasCanon + ':' + _hhmmss;
  sheet.getRange(ingresoFila, idxDedup + 1).setValue(nuevoDedup);

  // === 2. Actualizar notas del prestamo ===
  const prestamoFila = rowPrestamo + 2;
  let notasNuevas = notasPrestamo.trim();
  if (cerraria) {
    // Cierre del prestamo: agrega parcial (si es el caso) + saldado:fecha
    if (modo === 'parcial' && montoAplicado < restante + 0.01) {
      // Es un parcial que cierra el resto
      notasNuevas = _appendNota(notasNuevas, 'parcial:' + montoAplicado + '@' + fechaAplicacion);
    }
    notasNuevas = _appendNota(notasNuevas, 'saldado:' + fechaAplicacion);
  } else {
    notasNuevas = _appendNota(notasNuevas, 'parcial:' + montoAplicado + '@' + fechaAplicacion);
  }
  sheet.getRange(prestamoFila, idxNotas + 1).setValue(notasNuevas);

  SpreadsheetApp.flush();

  return {
    already: false,
    ingreso_id: body.ingreso_id,
    prestamo_id: body.prestamo_id,
    monto_aplicado: montoAplicado,
    modo: modo,
    cerro_prestamo: cerraria,
    monto_restante_post: restante - montoAplicado,
    cuenta_destino_final: cuentaOriginal,
    nueva_descripcion: descNueva,
    nuevo_dedup_key: nuevoDedup,
    notas_prestamo_post: notasNuevas
  };
}

function _ymdHoy() {
  const parts = Utilities.formatDate(new Date(), 'America/Bogota', 'yyyy-MM-dd').split('-');
  return parts.join('-');
}

function _appendNota(notas, nueva) {
  notas = (notas || '').trim();
  if (!notas) return nueva;
  return notas + ' ' + nueva;
}

function _buildReembolsoDescripcion(prestamoDesc, merchantIngreso, descIngreso) {
  prestamoDesc = String(prestamoDesc || '').trim();
  merchantIngreso = String(merchantIngreso || '').trim();
  // Si el merchant del ingreso no calza con el nombre del prestamo (caso "Maria
  // paga por Jose"), indicarlo en la descripcion.
  const deudor = _extractDeudor(prestamoDesc);
  if (merchantIngreso && deudor && merchantIngreso.toLowerCase().indexOf(deudor.toLowerCase()) < 0) {
    return 'Reembolso de ' + deudor + ' (via ' + merchantIngreso + ')';
  }
  return 'Reembolso de ' + (deudor || merchantIngreso || descIngreso || 'prestamo');
}

// =============================================================================
// AUTO-MATCH (para el bot): sugerir prestamo basado en el merchant del ingreso
// =============================================================================

/**
 * Dado un merchant (ej. "JOSE PEREZ") y un monto, busca prestamos pendientes
 * que matcheen razonablemente. Heuristica:
 *   1. Match fuzzy del deudor en el nombre del merchant.
 *   2. Si hay UN solo match con monto_restante === monto, es match obvio.
 *   3. Si hay matches por nombre pero ninguno con monto exacto, devolverlos
 *      todos para que el bot ofrezca el selector.
 *
 * Retorna: { obvio: bool, prestamos: [<lista de prestamos candidatos>] }
 */
function suggestPrestamoForIngreso(merchant, monto) {
  const all = listPrestamosPendientes({});
  const merchantLow = String(merchant || '').toLowerCase().trim();
  if (!merchantLow) return { obvio: false, prestamos: [] };

  // 1. Matches por nombre
  const candidatos = all.filter(function(p) {
    const dLow = (p.deudor || '').toLowerCase().trim();
    if (!dLow) return false;
    // El deudor aparece en el merchant o viceversa
    return merchantLow.indexOf(dLow) >= 0 || dLow.indexOf(merchantLow) >= 0;
  });

  if (candidatos.length === 0) return { obvio: false, prestamos: [] };

  // 2. Match obvio? UN solo candidato, su monto_restante == monto del ingreso
  const montoNum = Number(monto) || 0;
  if (candidatos.length === 1 && Math.abs(candidatos[0].monto_restante - montoNum) < 0.01) {
    return { obvio: true, prestamos: candidatos };
  }

  // 3. Multiple candidatos o monto no calza: devolver para selector
  return { obvio: false, prestamos: candidatos };
}

// =============================================================================
// ESCRITURA: mark_reembolso_multi (split de 1 ingreso a N reembolsos atomico)
// =============================================================================

/**
 * Espejo simetrico de asociarPagoDeudaMulti pero para el ciclo "Me deben":
 * un solo ingreso recibido (ej. Jose paga $70k que cubre 2 prestamos: $50k+$20k)
 * se parte en N filas, cada una asociada a un prestamo distinto.
 *
 * Body:
 *   {
 *     secret, action: 'mark_reembolso_multi',
 *     ingreso_id: 'mov_xyz',
 *     asociaciones: [
 *       { prestamo_id: 'mov_p1', monto: 50000 },
 *       { prestamo_id: 'mov_p2', monto: 20000 }
 *     ],
 *     fecha?: 'YYYY-MM-DD'
 *   }
 *
 * Mismas reglas y decisiones que asociarPagoDeudaMulti:
 *   - sum(monto) === ingreso.monto (tolerancia 0.01).
 *   - cada monto <= prestamo.monto_restante.
 *   - fila 0 = ingreso original MUTADO (conserva id/email/creado/fecha/hora).
 *   - filas 1..N-1 = nuevas con notas 'split_reembolso_padre:<id>'.
 *   - dedup_keys con sufijo :idx para unicidad entre las N filas.
 *   - notas del prestamo agrega 'parcial:X@fecha' o cierra con 'saldado:fecha'.
 *   - Atomico via LockService.
 *   - Idempotencia: si ingreso ya transformado + hijos suman las mismas N
 *     asociaciones → already=true. Otro set → error.
 */
function markReembolsoMulti(body) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return _markReembolsoMultiInner(body);
  } finally {
    lock.releaseLock();
  }
}

function _markReembolsoMultiInner(body) {
  if (!body || !body.ingreso_id) throw new Error('Falta ingreso_id');
  const asociaciones = body.asociaciones;
  if (!Array.isArray(asociaciones) || asociaciones.length === 0) {
    throw new Error('asociaciones debe ser un array con al menos 1 elemento');
  }
  for (let i = 0; i < asociaciones.length; i++) {
    const a = asociaciones[i];
    if (!a || !a.prestamo_id) throw new Error('asociaciones[' + i + '].prestamo_id requerido');
    const m = Number(a.monto || 0);
    if (!Number.isFinite(m) || m <= 0) {
      throw new Error('asociaciones[' + i + '].monto debe ser > 0');
    }
  }
  const idsSet = {};
  for (let i = 0; i < asociaciones.length; i++) {
    const id = asociaciones[i].prestamo_id;
    if (idsSet[id]) throw new Error('prestamo_id repetido en asociaciones: ' + id);
    idsSet[id] = true;
  }
  const fechaAplicacion = body.fecha || _ymdHoy();
  const sumAsoc = asociaciones.reduce(function(s, a) { return s + Number(a.monto); }, 0);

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
      idxMonto < 0 || idxNotas < 0 || idxDedup < 0) {
    throw new Error('Headers requeridos faltantes en Movimientos');
  }

  const data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  let rowIngreso = -1;
  const prestamoRows = {};
  for (let r = 0; r < data.length; r++) {
    const id = String(data[r][idxId] || '');
    if (!id) continue;
    if (id === body.ingreso_id) rowIngreso = r;
    if (idsSet[id]) prestamoRows[id] = r;
  }
  if (rowIngreso < 0) throw new Error('ingreso_id no encontrado: ' + body.ingreso_id);
  for (let i = 0; i < asociaciones.length; i++) {
    if (prestamoRows[asociaciones[i].prestamo_id] === undefined) {
      throw new Error('prestamo_id no encontrado: ' + asociaciones[i].prestamo_id);
    }
  }

  const ingreso = data[rowIngreso];
  const ingresoTipoActual = String(ingreso[idxTipo]);
  const ingresoOriActual = String(ingreso[idxCuentaOri]);
  const ingresoNotasActual = String(ingreso[idxNotas] || '');
  const cuentaOriginal = String(ingreso[idxCuentaDes] || '');
  const montoIngreso = Number(ingreso[idxMonto]) || 0;

  // ===== Idempotencia =====
  // Si ingreso ya es transferencia desde cuentas_por_cobrar + tiene links a
  // prestamos (en notas) + hijos cubren el set completo → already=true.
  const yaTransformado = ingresoTipoActual === 'transferencia' &&
                         ingresoOriActual === 'cuentas_por_cobrar';
  if (yaTransformado) {
    // Buscamos los hijos via 'split_reembolso_padre:<id>' en notas
    const linksPadre = _extractLinkPrestamoIds(ingresoNotasActual);
    const linksHijos = [];
    const needle = 'split_reembolso_padre:' + body.ingreso_id;
    for (let r = 0; r < data.length; r++) {
      const n = String(data[r][idxNotas] || '');
      if (n.indexOf(needle) >= 0) {
        const ids = _extractLinkPrestamoIds(n);
        for (let i = 0; i < ids.length; i++) linksHijos.push(ids[i]);
      }
    }
    const linksTotales = linksPadre.concat(linksHijos).sort();
    const nuevosIds = asociaciones.map(function(a) { return a.prestamo_id; }).sort();
    if (linksTotales.length > 0 && _arraysIgualesReemb(linksTotales, nuevosIds)) {
      return {
        already: true,
        ingreso_id: body.ingreso_id,
        asociaciones_existentes: linksTotales.length
      };
    }
    // Si tipo=transferencia pero no es un split (singular legacy) o set distinto:
    throw new Error(
      'Este ingreso ya esta transformado a reembolso. Reverti manualmente antes de re-asociar.'
    );
  }

  // ===== Validaciones del ingreso =====
  if (ingresoTipoActual !== 'ingreso') {
    throw new Error('El movimiento debe ser un ingreso. Tipo actual: ' + ingresoTipoActual);
  }
  if (!cuentaOriginal) {
    throw new Error('El ingreso no tiene cuenta_destino. No se puede asociar.');
  }
  // La suma asignada a deudas NO puede exceder el ingreso, pero SÍ puede ser
  // menor: el sobrante (montoIngreso - sumAsoc) es el caso "me transfirieron de
  // más" y se registra como una fila aparte segun body.sobrante.modo
  // (§reemb-sobrante). Modos: 'ingreso' (extra mío), 'debo' (se lo debo a la
  // persona), 'sin_clasificar' (ingreso sin categoría, a aclarar despues).
  if (sumAsoc > montoIngreso + 0.01) {
    throw new Error(
      'La suma de las asignaciones ($' + sumAsoc + ') excede el monto del ingreso ($' +
      montoIngreso + ').'
    );
  }
  const sobrante = Math.round((montoIngreso - sumAsoc) * 100) / 100;
  let sobranteModo = '';
  if (sobrante > 0.01) {
    sobranteModo = (body.sobrante && body.sobrante.modo) ? String(body.sobrante.modo) : '';
    const SOBRANTE_MODOS = { ingreso: 1, debo: 1, sin_clasificar: 1 };
    if (!SOBRANTE_MODOS[sobranteModo]) {
      throw new Error(
        'Hay un sobrante de $' + sobrante + ' (te transfirieron mas que la suma de las deudas ' +
        'asignadas). Especifica body.sobrante.modo: "ingreso" (extra tuyo), "debo" (se lo ' +
        'debes a la persona) o "sin_clasificar".'
      );
    }
  }

  // ===== Validacion de cada prestamo =====
  const prestamoSnapshots = [];
  for (let i = 0; i < asociaciones.length; i++) {
    const a = asociaciones[i];
    const pRow = data[prestamoRows[a.prestamo_id]];
    const pTipo = String(pRow[idxTipo]);
    const pDes = String(pRow[idxCuentaDes]);
    if (pTipo !== 'transferencia' || pDes !== 'cuentas_por_cobrar') {
      throw new Error('prestamo_id ' + a.prestamo_id + ' no es un prestamo valido');
    }
    const pNotas = String(pRow[idxNotas] || '');
    if (pNotas.indexOf('saldado:') >= 0) {
      throw new Error('El prestamo ' + a.prestamo_id + ' ya esta saldado');
    }
    const pMontoOriginal = Number(pRow[idxMonto]) || 0;
    const pParciales = _parseParciales(pNotas);
    const pPagadoYa = pParciales.reduce(function(s, p) { return s + p.monto; }, 0);
    const pRestante = pMontoOriginal - pPagadoYa;
    if (Number(a.monto) > pRestante + 0.01) {
      const deudor = _extractDeudor(String(pRow[idxDesc] || '')) || a.prestamo_id;
      throw new Error(
        'El monto asignado al prestamo de ' + deudor + ' ($' + a.monto +
        ') excede su restante ($' + pRestante + ').'
      );
    }
    prestamoSnapshots.push({
      idx: i,
      row: prestamoRows[a.prestamo_id],
      monto_asignado: Number(a.monto),
      monto_original: pMontoOriginal,
      restante_pre: pRestante,
      notas_pre: pNotas,
      descripcion: String(pRow[idxDesc] || ''),
      deudor: _extractDeudor(String(pRow[idxDesc] || ''))
    });
  }

  // ===== Punto de no-retorno =====
  const _now = new Date();
  const _hhmmss = ('0' + _now.getHours()).slice(-2) +
                  ('0' + _now.getMinutes()).slice(-2) +
                  ('0' + _now.getSeconds()).slice(-2);
  // La celda fecha puede venir como objeto Date (Sheets autoconvierte) o como
  // string YMD. Normalizamos SIEMPRE a 'yyyy-MM-dd' en TZ Bogota: sin esto, un
  // Date object produce dedup_keys/ids con la fecha en formato largo
  // ("Sun Jun 14 2026 ...") tanto en las filas hijas como en la de sobrante.
  const _rawFechaIng = ingreso[idxFecha];
  const fechaIng = (_rawFechaIng instanceof Date)
    ? Utilities.formatDate(_rawFechaIng, 'America/Bogota', 'yyyy-MM-dd')
    : String(_rawFechaIng || fechaAplicacion).slice(0, 10);
  const fechaCompacta = fechaIng.replace(/-/g, '');
  const cuentasCanon = ['cuentas_por_cobrar', cuentaOriginal].sort().join('|');

  const movimientosOut = [];
  const prestamosOut = [];

  // ----- Fila 0: mutar el ingreso original con la PRIMERA asociacion -----
  const asoc0 = asociaciones[0];
  const snap0 = prestamoSnapshots[0];
  const ingresoFila = rowIngreso + 2;
  const linkTag0 = 'link_prestamo:' + asoc0.prestamo_id;
  const descNueva0 = 'Reembolso de ' + (snap0.deudor || 'prestamo');
  const notasPreviasTrim = ingresoNotasActual.trim();
  const notasIng0Nuevas = notasPreviasTrim ? (notasPreviasTrim + ' ' + linkTag0) : linkTag0;
  const dedupKey0 = 'internal:' + fechaCompacta + ':' + Number(asoc0.monto) + ':' +
                    cuentasCanon + ':' + _hhmmss + ':r0';

  sheet.getRange(ingresoFila, idxTipo + 1).setValue('transferencia');
  sheet.getRange(ingresoFila, idxCuentaOri + 1).setValue('cuentas_por_cobrar');
  sheet.getRange(ingresoFila, idxCuentaDes + 1).setValue(cuentaOriginal);
  if (idxCat >= 0) sheet.getRange(ingresoFila, idxCat + 1).setValue('');
  if (idxSubcat >= 0) sheet.getRange(ingresoFila, idxSubcat + 1).setValue('');
  if (idxDesc >= 0) sheet.getRange(ingresoFila, idxDesc + 1).setValue(descNueva0);
  sheet.getRange(ingresoFila, idxMonto + 1).setValue(Number(asoc0.monto));
  sheet.getRange(ingresoFila, idxNotas + 1).setValue(notasIng0Nuevas);
  sheet.getRange(ingresoFila, idxDedup + 1).setValue(dedupKey0);

  movimientosOut.push({
    id: body.ingreso_id,
    dedup_key: dedupKey0,
    tipo: 'transferencia',
    cuenta_origen: 'cuentas_por_cobrar',
    cuenta_destino: cuentaOriginal,
    monto: Number(asoc0.monto),
    descripcion: descNueva0,
    notas: notasIng0Nuevas,
    link_prestamo: asoc0.prestamo_id,
    es_padre: true
  });

  // ----- Filas 1..N-1 -----
  const horaPadre = idxHora >= 0 ? String(ingreso[idxHora] || '') : '';
  for (let i = 1; i < asociaciones.length; i++) {
    const asoc = asociaciones[i];
    const snap = prestamoSnapshots[i];
    const descNueva = 'Reembolso de ' + (snap.deudor || 'prestamo');
    const dedupKeyN = 'internal:' + fechaCompacta + ':' + Number(asoc.monto) + ':' +
                      cuentasCanon + ':' + _hhmmss + ':r' + i;
    const idHijo = 'mov_' + fechaCompacta + _hhmmss + '_reembsplit' + i + '_' +
                   Math.random().toString(36).slice(2, 6);
    const notasHijo = 'link_prestamo:' + asoc.prestamo_id +
                      ' split_reembolso_padre:' + body.ingreso_id;

    const filled = {};
    filled[headers[idxId]] = idHijo;
    filled[headers[idxFecha]] = fechaIng;
    if (idxHora >= 0) filled[headers[idxHora]] = horaPadre;
    filled[headers[idxTipo]] = 'transferencia';
    filled[headers[idxCuentaOri]] = 'cuentas_por_cobrar';
    filled[headers[idxCuentaDes]] = cuentaOriginal;
    filled[headers[idxMonto]] = Number(asoc.monto);
    if (idxMoneda >= 0) filled[headers[idxMoneda]] = 'COP';
    if (idxCat >= 0) filled[headers[idxCat]] = '';
    if (idxSubcat >= 0) filled[headers[idxSubcat]] = '';
    if (idxMerchant >= 0) filled[headers[idxMerchant]] = '';
    if (idxDesc >= 0) filled[headers[idxDesc]] = descNueva;
    if (idxFuente >= 0) filled[headers[idxFuente]] = 'reembolso_split';
    filled[headers[idxDedup]] = dedupKeyN;
    if (idxEmail >= 0) filled[headers[idxEmail]] = '';
    if (idxCreado >= 0) filled[headers[idxCreado]] = _now.toISOString();
    filled[headers[idxNotas]] = notasHijo;
    if (idxRevisado >= 0) filled[headers[idxRevisado]] = '';

    const rowOut = headers.map(function(h) { return filled[h] !== undefined ? filled[h] : ''; });
    sheet.appendRow(rowOut);

    movimientosOut.push({
      id: idHijo,
      dedup_key: dedupKeyN,
      tipo: 'transferencia',
      cuenta_origen: 'cuentas_por_cobrar',
      cuenta_destino: cuentaOriginal,
      monto: Number(asoc.monto),
      descripcion: descNueva,
      notas: notasHijo,
      link_prestamo: asoc.prestamo_id,
      split_reembolso_padre: body.ingreso_id,
      es_padre: false
    });
  }

  // ----- Fila de sobrante (te transfirieron mas que la suma de las deudas) -----
  // Las tres variantes depositan `sobrante` en la cuenta donde entro el dinero
  // (cuentaOriginal), igualando el deposito fisico. Difieren en clasificacion:
  //  - 'ingreso'        : ingreso real tuyo (categoria otros_ingresos).
  //  - 'sin_clasificar' : ingreso sin categoria, para aclarar despues.
  //  - 'debo'           : el dinero entro pero lo debes -> transferencia
  //                       cuentas_por_pagar -> banco (sube "Yo debo" en igual monto;
  //                       neto patrimonial 0).
  let sobranteOut = null;
  if (sobrante > 0.01) {
    const deudorRef = prestamoSnapshots[0] ? (prestamoSnapshots[0].deudor || '') : '';
    const idSob = 'mov_' + fechaCompacta + _hhmmss + '_reembsobr_' + Math.random().toString(36).slice(2, 6);
    const sobNotasBase = 'sobrante_reembolso_padre:' + body.ingreso_id;
    let sobTipo, sobOri, sobDes, sobCat, sobDesc, sobNotas, sobDedup, sobMerchant;
    const sobFuente = 'reembolso_sobrante';
    if (sobranteModo === 'debo') {
      sobTipo = 'transferencia'; sobOri = 'cuentas_por_pagar'; sobDes = cuentaOriginal;
      sobCat = ''; sobMerchant = '';
      sobDesc = 'Sobrante que debo a ' + (deudorRef || 'prestamo');
      const ordenSob = ['cuentas_por_pagar', cuentaOriginal].sort().join('|');
      sobDedup = 'internal:' + fechaCompacta + ':' + sobrante + ':' + ordenSob + ':' + _hhmmss + ':sobr';
      sobNotas = (deudorRef ? ('deudor:' + deudorRef + ' ') : '') + sobNotasBase;
    } else {
      sobTipo = 'ingreso'; sobOri = ''; sobDes = cuentaOriginal;
      sobCat = (sobranteModo === 'ingreso') ? 'otros_ingresos' : '';
      sobMerchant = 'Sobrante reembolso';
      sobDesc = 'Sobrante de pago de ' + (deudorRef || 'prestamo');
      sobDedup = cuentaOriginal + ':' + fechaCompacta + ':' + _hhmmss + ':' + sobrante +
                 ':sobrante-reemb:' + Math.random().toString(36).slice(2, 6);
      sobNotas = sobNotasBase;
    }
    const filledSob = {};
    filledSob[headers[idxId]] = idSob;
    filledSob[headers[idxFecha]] = fechaIng;
    if (idxHora >= 0) filledSob[headers[idxHora]] = horaPadre;
    filledSob[headers[idxTipo]] = sobTipo;
    filledSob[headers[idxCuentaOri]] = sobOri;
    filledSob[headers[idxCuentaDes]] = sobDes;
    filledSob[headers[idxMonto]] = sobrante;
    if (idxMoneda >= 0) filledSob[headers[idxMoneda]] = 'COP';
    if (idxCat >= 0) filledSob[headers[idxCat]] = sobCat;
    if (idxSubcat >= 0) filledSob[headers[idxSubcat]] = '';
    if (idxMerchant >= 0) filledSob[headers[idxMerchant]] = sobMerchant;
    if (idxDesc >= 0) filledSob[headers[idxDesc]] = sobDesc;
    if (idxFuente >= 0) filledSob[headers[idxFuente]] = sobFuente;
    filledSob[headers[idxDedup]] = sobDedup;
    if (idxEmail >= 0) filledSob[headers[idxEmail]] = '';
    if (idxCreado >= 0) filledSob[headers[idxCreado]] = _now.toISOString();
    filledSob[headers[idxNotas]] = sobNotas;
    if (idxRevisado >= 0) filledSob[headers[idxRevisado]] = '';
    const rowSob = headers.map(function(h) { return filledSob[h] !== undefined ? filledSob[h] : ''; });
    sheet.appendRow(rowSob);
    sobranteOut = { id: idSob, monto: sobrante, modo: sobranteModo, tipo: sobTipo, dedup_key: sobDedup };
    movimientosOut.push({
      id: idSob, dedup_key: sobDedup, tipo: sobTipo, cuenta_origen: sobOri,
      cuenta_destino: sobDes, monto: sobrante, descripcion: sobDesc, notas: sobNotas,
      es_sobrante: true, sobrante_modo: sobranteModo
    });
  }

  // ----- Actualizar notas de cada prestamo -----
  for (let i = 0; i < asociaciones.length; i++) {
    const asoc = asociaciones[i];
    const snap = prestamoSnapshots[i];
    const pFila = snap.row + 2;
    const cierra = Math.abs(snap.monto_asignado - snap.restante_pre) < 0.01;
    let notasNuevas = snap.notas_pre.trim();
    if (cierra) {
      // Si fue exactamente el restante, opcionalmente agregar parcial+saldado
      if (snap.restante_pre < snap.monto_original - 0.01) {
        // Hay parciales previos: este pago es el ultimo parcial y cierre
        notasNuevas = _appendNotaMulti(notasNuevas, 'parcial:' + snap.monto_asignado + '@' + fechaAplicacion);
      }
      notasNuevas = _appendNotaMulti(notasNuevas, 'saldado:' + fechaAplicacion);
    } else {
      notasNuevas = _appendNotaMulti(notasNuevas, 'parcial:' + snap.monto_asignado + '@' + fechaAplicacion);
    }
    sheet.getRange(pFila, idxNotas + 1).setValue(notasNuevas);

    prestamosOut.push({
      id: asoc.prestamo_id,
      estado: cierra ? 'saldado' : 'parcial',
      monto_restante_post: snap.restante_pre - snap.monto_asignado,
      notas: notasNuevas
    });
  }

  SpreadsheetApp.flush();

  return {
    already: false,
    ingreso_id: body.ingreso_id,
    monto_total: sumAsoc,
    monto_ingreso: montoIngreso,
    sobrante: sobranteOut,
    n_asociaciones: asociaciones.length,
    n_cerradas: prestamosOut.filter(function(p) { return p.estado === 'saldado'; }).length,
    movimientos: movimientosOut,
    prestamos: prestamosOut
  };
}

// Helpers locales (independientes de pago_deuda.gs para evitar coupling)
function _extractLinkPrestamoIds(notas) {
  if (!notas) return [];
  const re = /link_prestamo:(\S+)/g;
  const out = [];
  let m;
  while ((m = re.exec(notas)) !== null) out.push(m[1]);
  return out;
}
function _arraysIgualesReemb(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
function _appendNotaMulti(notas, nueva) {
  notas = (notas || '').trim();
  if (!notas) return nueva;
  return notas + ' ' + nueva;
}

// =============================================================================
// HELPER: distribuir un monto sobre N prestamos en orden FIFO.
// =============================================================================
function distribuirFifoPrestamos(prestamosOrdenados, montoTotal) {
  const asoc = [];
  let restante = Number(montoTotal) || 0;
  let nCerrados = 0;
  for (let i = 0; i < prestamosOrdenados.length && restante > 0.005; i++) {
    const p = prestamosOrdenados[i];
    const pRest = Number(p.monto_restante) || 0;
    if (pRest <= 0) continue;
    const aplicar = Math.min(pRest, restante);
    asoc.push({ prestamo_id: p.id, monto: aplicar });
    if (Math.abs(aplicar - pRest) < 0.01) nCerrados++;
    restante -= aplicar;
  }
  return { asociaciones: asoc, sobrante: restante, n_cerrados: nCerrados };
}
