/**
 * Setup completo de la estructura del Sheet finanzas_visual (v2).
 *
 * Crea/actualiza estas pestañas:
 *   - Cuentas              (catálogo + last_4)
 *   - Categorias           (taxonomía completa)
 *   - Reglas               (regex de auto-clasificación)
 *   - pendientes_clasificacion (cola de preguntas a Telegram)
 *   - logs_n8n             (eventos/errores del workflow)
 *
 * Cómo usar:
 *   1. Apps Script de tu Sheet finanzas_visual.
 *   2. Crea un nuevo archivo (o reemplaza) y pega este código.
 *   3. Selecciona la función "setupEstructuraV2" y dale Run.
 *   4. Te pedirá permisos la primera vez. Acepta.
 *   5. Verás un alert con el resumen.
 *
 * Es IDEMPOTENTE: si una pestaña ya existe con datos, no la borra.
 * Solo añade filas nuevas en Cuentas/Categorias/Reglas (match por primera columna).
 * pendientes_clasificacion y logs_n8n solo crean los headers si no existen.
 */

const TABLAS = {
  Cuentas: {
    headers: ['cuenta_id', 'banco', 'tipo', 'naturaleza', 'last_4', 'activo', 'saldo_inicial', 'fecha_corte_saldo', 'dia_corte', 'dia_pago', 'tasa_anual', 'tipo_capitalizacion', 'notas'],
    keyCol: 0, // cuenta_id es la PK para dedup
    // saldo_inicial: balance que tenía la cuenta al día `fecha_corte_saldo`.
    //   El comando /saldo calcula:  saldo_inicial + Σ movimientos cuyo `fecha >= fecha_corte_saldo`.
    //   Si fecha_corte_saldo está vacía, considera todos los movimientos del histórico.
    //   Para tarjetas de crédito (naturaleza=pasivo) representa la DEUDA al día de corte.
    // dia_corte / dia_pago: solo para TCs. Días del mes (1-31) en que cierra el ciclo y vence el pago.
    //   Si dia_pago < dia_corte, el motor asume que el pago cae en el mes siguiente al corte.
    //   Ej: una TC con corte 29, pago 18 → 18 del mes siguiente.
    // tasa_anual: tasa de interés EA (decimal, ej. 0.0925 = 9.25% efectivo anual).
    //   Si > 0, las cajitas / CDT capitalizan según tipo_capitalizacion.
    // tipo_capitalizacion: 'diaria' | 'mensual' | 'simple'.
    //   - diaria: saldo(t) = saldo(0) × (1+tasa_anual)^(días/365)  ← Nu usa esto
    //   - mensual: saldo(t) = saldo(0) × (1+tasa_mensual)^(meses)
    //   - simple: intereses no compuestos
    // NOTA (repo público): filas SINTÉTICAS de demostración. No corresponden a
    // ninguna cuenta, saldo ni persona real. Solo ilustran la forma del catálogo
    // de cuentas (tipos, naturaleza activo/pasivo, cajitas con interés, virtuales).
    rows: [
      ['banco_a_ahorros',         'Banco A',     'cuenta_ahorros', 'activo', '0001', 'TRUE', 0,        '2026-01-01', '',  '', 0,      '',       ''],
      ['banco_a_debito',          'Banco A',     'tarjeta_debito', 'activo', '0010', 'TRUE', 0,        '',           '',  '', 0,      '',       'Asociada a banco_a_ahorros (no acumula saldo propio)'],
      ['banco_b_ahorros',         'Banco B',     'cuenta_ahorros', 'activo', '0002', 'TRUE', 0,        '2026-01-01', '',  '', 0,      '',       'Saldo principal disponible (NO incluye cajitas ni CDT — esos van en cuentas separadas)'],
      ['banco_b_debito',          'Banco B',     'tarjeta_debito', 'activo', '0020', 'TRUE', 0,        '',           '',  '', 0,      '',       'Asociada a banco_b_ahorros (no acumula saldo propio)'],
      ['banco_b_tc',              'Banco B',     'tarjeta_credito','pasivo', '0003', 'TRUE', 0,        '2026-01-01', 29,  18, 0,      '',       'Saldo positivo = deuda con la TC. limite_credito:1000000'],
      ['banco_c_tc',              'Banco C',     'tarjeta_credito','pasivo', '0004', 'TRUE', 0,        '2026-01-01', 11,  20, 0,      '',       'Saldo positivo = deuda con la TC. limite_credito:3000000'],
      ['efectivo',                '—',           'efectivo',       'activo', '',     'TRUE', 0,        '',           '',  '', 0,      '',       'Cuenta virtual para retiros y gastos en efectivo'],
      ['ahorro_general',          '—',           'ahorro',         'activo', '',     'FALSE',0,        '',           '',  '', 0,      '',       'Cuenta virtual de ahorro general — desactivada (reemplazada por banco_b_cajita_ahorro)'],
      ['compras_proyectadas',     '—',           'ahorro',         'activo', '',     'TRUE', 0,        '',           '',  '', 0,      '',       'Apartado para compras planeadas'],
      ['cuentas_por_cobrar',      '—',           'cuenta_virtual', 'activo', '',     'TRUE', 0,        '',           '',  '', 0,      '',       'Cuenta virtual "me deben". Saldo = dinero que pagué por otros y aún no me han reembolsado. Transferencias entrantes cuando pagué la cuenta de alguien; salientes cuando me pagan.'],
      ['cuentas_por_pagar',       '—',           'cuenta_virtual', 'pasivo', '',     'TRUE', 0,        '',           '',  '', 0,      '',       'Cuenta virtual "yo debo" (pasiva, simétrica a cuentas_por_cobrar). Saldo = dinero que debo a otros y aún no he pagado. Transferencias salientes saldan; entrantes representan nuevo préstamo recibido.'],
      ['banco_b_cajita_salidas',  'Banco B',     'cajita',         'activo', '',     'TRUE', 0,        '2026-01-01', '',  '', 0.0925, 'diaria', 'Cajita earmarked para pagar la TC. Capitaliza 9.25% EA diario.'],
      ['banco_b_cajita_ahorro',   'Banco B',     'cajita',         'activo', '',     'TRUE', 0,        '2026-01-01', '',  '', 0.0925, 'diaria', 'Cajita de ahorro general. Capitaliza 9.25% EA diario.'],
      ['banco_a_cajita_1',        'Banco A',     'cajita',         'activo', '',     'TRUE', 0,        '',           '',  '', 0,      '',       'Bolsillo para acumular un fondo con propósito. Sub-cuenta dentro de banco_a_ahorros (no afecta saldo principal). Sin tasa de interés. fecha_corte vacío porque empieza en $0 sin historial.'],
      ['banco_a_cajita_2',        'Banco A',     'cajita',         'activo', '',     'TRUE', 0,        '',           '',  '', 0,      '',       'Bolsillo como fondo de emergencia. Sub-cuenta dentro de banco_a_ahorros. Sin tasa de interés. fecha_corte vacío porque empieza en $0 sin historial.'],
      ['banco_b_cdt',             'Banco B',     'cdt',            'activo', '',     'FALSE',0,        '',           '',  '', 0,      '',       'CDT liquidado (ejemplo). Se mantiene en catálogo solo para histórico; activo=FALSE → no afecta saldos.'],
    ]
  },

  Categorias: {
    headers: ['categoria', 'subcategoria', 'aplica_a', 'activa', 'notas'],
    keyCol: -1, // PK compuesta categoria+subcategoria
    keyFn: r => `${r[0]}|${r[1]}`,
    rows: [
      ['mercado','supermercado','gasto','TRUE','Cadenas grandes y supermercados (Éxito, Carulla, Jumbo, D1, Ara, Supermu)'],
      ['mercado','tienda_barrio','gasto','TRUE','Tiendas pequeñas / esquina'],
      ['mercado','mercado_online','gasto','TRUE','Domicilios de supermercado (Rappi mercado, Merqueo)'],
      ['comida de ocio','restaurante','gasto','TRUE','Comer fuera de casa'],
      ['comida de ocio','domicilio','gasto','TRUE','Pedidos a domicilio (Rappi, Domicilios.com, Domino\'s)'],
      ['comida de ocio','cafe','gasto','TRUE','Cafeterías y panaderías'],
      ['comida de ocio','bar','gasto','TRUE','Bares y discotecas'],
      ['comida de ocio','snack','gasto','TRUE','Máquinas expendedoras y snacks pequeños'],
      ['transporte','gasolina_moto','gasto','TRUE','Gasolina para tu moto (EDS, Terpel, Esso, Primax)'],
      ['transporte','mantenimiento_moto','gasto','TRUE','Talleres, repuestos, lubricantes'],
      ['transporte','soat_impuestos_moto','gasto','TRUE','SOAT, impuesto vehicular, tecnomecánica'],
      ['transporte','parqueadero','gasto','TRUE','Parqueaderos públicos y privados'],
      ['transporte','app_movilidad','gasto','TRUE','Uber, DiDi, Cabify, Picap, InDriver'],
      ['transporte','transporte_publico','gasto','TRUE','Metro, bus, MIO, TransMilenio'],
      ['entretenimiento','streaming','gasto','TRUE','Netflix, Spotify, YouTube Premium, HBO, Disney+'],
      ['entretenimiento','cine_eventos','gasto','TRUE','Cine, conciertos, teatro, eventos pagos'],
      ['entretenimiento','videojuegos','gasto','TRUE','Compras de juegos, suscripciones gaming'],
      ['entretenimiento','salidas','gasto','TRUE','Planes de ocio que no caen en otra categoría'],
      ['entretenimiento','viajes','gasto','TRUE','Tiquetes, hospedaje, gastos de viaje'],
      ['servicios','internet_telefonia','gasto','TRUE','Internet hogar, plan celular'],
      ['servicios','servicios_publicos','gasto','TRUE','EPM, agua, luz, gas'],
      ['servicios','arriendo_admin','gasto','TRUE','Arriendo, administración'],
      ['servicios','suscripciones_software','gasto','TRUE','Adobe, Notion, ChatGPT, GitHub, etc.'],
      ['servicios','comisiones_bancarias','gasto','TRUE','4×1000, comisiones, cuotas de manejo'],
      ['salud','medicina','gasto','TRUE','Medicamentos'],
      ['salud','eps_seguro','gasto','TRUE','EPS, seguros de salud, plan complementario'],
      ['salud','farmacia','gasto','TRUE','Compras en droguería no medicinales'],
      ['salud','consulta','gasto','TRUE','Citas médicas, especialistas, odontología'],
      ['educación','cursos_online','gasto','TRUE','Coursera, Udemy, plataformas de cursos'],
      ['educación','libros','gasto','TRUE','Libros físicos y digitales'],
      ['educación','matriculas','gasto','TRUE','Matrículas universitarias o de posgrados'],
      ['gimnasio','mensualidad_gym','gasto','TRUE','Cuota mensual del gimnasio'],
      ['gimnasio','suplementos','gasto','TRUE','Proteína, creatina, vitaminas'],
      ['gimnasio','equipamiento','gasto','TRUE','Ropa deportiva, accesorios'],
      ['caprichos','ropa','gasto','TRUE','Prendas de vestir y calzado'],
      ['caprichos','accesorios','gasto','TRUE','Relojes, joyas, complementos'],
      ['caprichos','tecnologia','gasto','TRUE','Gadgets, audio, periféricos no esenciales'],
      ['caprichos','hogar','gasto','TRUE','Decoración, mejoras de gusto para el hogar'],
      ['caprichos','otros','gasto','TRUE','Caprichos sueltos que no caen en las otras subcategorías'],
      ['otros','regalos','gasto','TRUE','Regalos a otras personas'],
      ['otros','donaciones','gasto','TRUE','Donaciones a causas'],
      ['otros','imprevistos','gasto','TRUE','Gastos no planeados'],
      ['otros','compras_online','gasto','TRUE','Mercado Libre, Amazon — dispara consulta Telegram para subcategorizar'],
      ['otros','sin_clasificar','gasto','TRUE','Pendiente de clasificar manualmente'],
      ['nomina','salario','ingreso','TRUE','Nómina quincenal del empleador'],
      ['nomina','bono','ingreso','TRUE','Bonos extraordinarios sobre la nómina (no recurrentes)'],
      ['sostenimiento','apoyo_familiar','ingreso','TRUE','Mesada / apoyo de familiares'],
      ['rendimientos','intereses_cuenta','ingreso','TRUE','Intereses de cuentas de ahorro'],
      ['rendimientos','dividendos','ingreso','TRUE','Dividendos de inversiones'],
      ['rendimientos','inversiones','ingreso','TRUE','Rentabilidad de fondos / acciones / cripto'],
      ['otros_ingresos','reembolso','ingreso','TRUE','Reintegros entre amigos / reembolsos de compras'],
      ['otros_ingresos','regalo_recibido','ingreso','TRUE','Regalos en dinero'],
      ['otros_ingresos','venta','ingreso','TRUE','Ventas de objetos / activos'],
      ['otros_ingresos','freelance','ingreso','TRUE','Trabajos independientes esporádicos'],
    ]
  },

  Llaves: {
    headers: ['llave', 'cuenta_id', 'tipo', 'activo', 'notas'],
    keyCol: 0, // llave es la PK (case-insensitive en el código n8n; aquí guardamos como vino)
    // tipo: alias | celular | cedula | correo
    // El detector de transferencias internas en n8n busca cualquiera de estas llaves
    // (case-insensitive) en el cuerpo del email. Si encuentra una, marca el movimiento
    // como tipo=transferencia y resuelve cuenta_origen/cuenta_destino.
    // NOTA (repo público): llaves SINTÉTICAS de ejemplo. No son llaves de pago
    // reales (Bre-B u otras) ni teléfonos reales.
    rows: [
      ['@alias_demo_b', 'banco_b_ahorros', 'alias',   'TRUE', 'Llave alfanumérica de pago (ejemplo) — Banco B'],
      ['3000000000',    'banco_b_ahorros', 'celular', 'TRUE', 'Llave por celular (ejemplo) — Banco B'],
      ['@alias_demo_a', 'banco_a_ahorros', 'alias',   'TRUE', 'Llave alfanumérica de pago (ejemplo) — Banco A'],
    ]
  },

  Reglas: {
    headers: ['prioridad', 'match_tipo', 'patron', 'categoria', 'subcategoria', 'accion', 'umbral', 'notas'],
    keyCol: -1,
    keyFn: r => `${r[1]}|${r[2]}`,
    // accion: auto | confirmar | preguntar_si_pequeño | preguntar_siempre
    // umbral: monto en COP (solo aplica con preguntar_si_pequeño)
    // NOTA (repo público): reglas de EJEMPLO. Los códigos QR son sintéticos; el
    // patrón de nómina usa un placeholder genérico (no un empleador real). Las
    // regex de comercios públicos (cadenas, apps, streaming) se conservan como
    // demostración del motor de clasificación.
    rows: [
      [999, 'llave_qr',      '0000000001',                                     'gimnasio',     'mensualidad_gym',     'auto', '',     'Pago QR del gimnasio (código de ejemplo)'],
      [999, 'llave_qr',      '0000000002',                                     'mercado',      'tienda_barrio',       'auto', '',     'Pago QR tienda del barrio (código de ejemplo)'],
      [200, 'merchant_regex','(?i)CORRESPONSAL|CAJERO',                        'transferencia','efectivo',            'auto', '',     'Retiro en cajero/corresponsal → transferencia a efectivo'],
      [100, 'merchant_regex','(?i)nomina|payroll',                             'nomina',       'salario',             'auto', '',     'Nómina por remitente (patrón de ejemplo)'],
      [90,  'merchant_regex','(?i)supermu',                                    'mercado',      'supermercado',        'preguntar_si_pequeño', 25000, 'SuperMu — auto si monto > $25k, sino pregunta'],
      [90,  'merchant_regex','(?i)tiendas\\s*ara|^ara$',                       'mercado',      'supermercado',        'preguntar_si_pequeño', 25000, 'Tiendas Ara — auto si > $25k, sino pregunta'],
      [90,  'merchant_regex','(?i)\\bd1\\b|justo\\s*y\\s*bueno',               'mercado',      'supermercado',        'preguntar_si_pequeño', 25000, 'D1 / Justo y Bueno — auto si > $25k'],
      [90,  'merchant_regex','(?i)exito|carulla|jumbo',                        'mercado',      'supermercado',        'preguntar_si_pequeño', 25000, 'Cadenas tradicionales — auto si > $25k'],
      [90,  'merchant_regex','(?i)\\beds\\b|terpel|esso|primax|mobil|texaco',  'transporte',   'gasolina_moto',       'auto', '',     'Estaciones de servicio'],
      [90,  'merchant_regex','(?i)uber|didi|cabify|picap|indriver',            'transporte',   'app_movilidad',       'auto', '',     'Apps de movilidad'],
      [85,  'merchant_regex','(?i)dominos|mcdonalds|burger\\s*king|kfc|subway','comida de ocio','domicilio',          'auto', '',     'Cadenas de comida rápida'],
      [80,  'merchant_regex','(?i)secretar.*movilidad|alcaldia',              'transporte','soat_impuestos_moto','auto','','Impuesto vehicular'],
      [80,  'merchant_regex','(?i)rappi(?!card)',                              'comida de ocio','domicilio',          'auto', '',     'Rappi (comida) - excluir RappiCard'],
      [70,  'merchant_regex','(?i)mercado\\s*libre|mercadolibre|mercadopago',  'otros',        'compras_online',      'preguntar_siempre', '', 'Mercado Libre - subcategorizar siempre'],
      [70,  'merchant_regex','(?i)amazon',                                     'otros',        'compras_online',      'preguntar_siempre', '', 'Amazon - subcategorizar siempre'],
      [70,  'merchant_regex','(?i)netflix|spotify|hbo|disney|prime\\s*video',  'entretenimiento','streaming',         'auto', '',     'Servicios de streaming'],
      [70,  'merchant_regex','(?i)claro|movistar|tigo|epm',                    'servicios',    'internet_telefonia',  'auto', '',     'Operadores y servicios públicos'],
      [60,  'merchant_regex','(?i)oxxo|tienda',                                'mercado',      'tienda_barrio',       'preguntar_si_pequeño', 25000, 'Tienda barrio genérico — auto si > $25k'],
    ]
  },

  pendientes_clasificacion: {
    headers: [
      'correlation_id',     // ID único de la pregunta (pend_xxx)
      'created_at',         // ISO timestamp
      'movimiento_id',      // FK a Movimientos.id
      'dedup_key',          // copia de la dedup_key del movimiento (para joins rápidos)
      'tipo_pregunta',      // categoria | subcategoria | tipo_movimiento | confirmar_transferencia | dividir_bono
      'pregunta_texto',     // texto enviado al usuario
      'opciones',           // |-separated, ej "supermercado|tienda_barrio|mercado_online"
      'estado',             // pendiente | respondido | descartado | timeout
      'telegram_chat_id',
      'telegram_message_id',
      'respondido_en',
      'respuesta',          // valor crudo de lo que respondió el usuario
      'aplicado',           // TRUE/FALSE — si ya se actualizó Movimientos
      'notas'
    ],
    keyCol: 0,
    rows: []
  },

  logs_n8n: {
    headers: [
      'timestamp',
      'workflow_id',
      'execution_id',
      'nivel',              // info | warn | error
      'nodo',
      'mensaje',
      'payload_json'        // contexto serializado
    ],
    keyCol: -1,
    rows: []
  },

  // -------------------------------------------------------------------------
  // compras_planeadas — wishlist + ledger de earmarks contra `compras_proyectadas`.
  //
  // Una fila puede representar 3 escenarios distintos (campo `modo`):
  //
  //   modo='wishlist_pre'      → compra futura. Usuario ahorra (transferencia
  //                              interna a `compras_proyectadas`) y luego
  //                              ejecuta. Es el flujo original. Default si
  //                              `modo` está vacío (retrocompat).
  //   modo='wishlist_externa'  → wishlist que terminó pagándose por fuera
  //                              (TC/débito/efectivo). Se vincula al mov real
  //                              vía `movimiento_id_ref` y `link_compra:` en
  //                              `mov.notas`. Resuelve el doble conteo
  //                              §9.10 del DISENO_v2 (sesión 2026-05-26).
  //   modo='amortizacion_tc'   → compra TC ya hecha; usuario aparta en
  //                              `compras_proyectadas` para amortizar la
  //                              deuda TC. `cuenta_tc_destino` es la TC.
  //                              El motor consume el ahorrado durante el
  //                              `pago_tc` proyectado SIN doble conteo
  //                              (invariante: `compras_proyectadas` NO está
  //                              en CUENTAS_LIQUIDAS).
  //
  // Estados (matriz (modo, estado) validada en backend):
  //   planeada           — wishlist_pre. Agregada, sin ahorrar todavía.
  //   ahorrando          — wishlist_pre. Acumulando contra compras_proyectadas.
  //   lista              — wishlist_pre. `ahorrado >= monto_estimado`.
  //   ejecutada          — wishlist_pre. Comprada vía execute_compra (botón).
  //   ejecutada_externa  — wishlist_externa. Vinculada a mov OCR pre-existente.
  //   amortizando        — amortizacion_tc. Apartando para pagar la TC.
  //   amortizada         — amortizacion_tc. Pago_tc real liquidado el earmark.
  //   cancelada          — cualquiera. Descartada; `ahorrado` queda en CP.
  // -------------------------------------------------------------------------
  compras_planeadas: {
    headers: [
      'id',                       // cp_xxxxxxxx
      'nombre',                   // ej. "iPhone 15 Pro"
      'monto_estimado',           // costo esperado de la compra
      'prioridad',                // alta | media | baja
      'fecha_objetivo',           // YYYY-MM-DD (opcional)
      'estado',                   // ver matriz arriba
      'ahorrado',                 // dinero acumulado para esta compra (manual)
      'categoria_sugerida',       // ej. caprichos
      'subcategoria_sugerida',    // ej. tecnologia
      'notas',
      'creado_en',                // ISO timestamp
      'ejecutado_en',             // ISO timestamp (estado terminal)
      'movimiento_id_ejecucion',  // mov GENERADO por execute_compra (wishlist_pre)
      'modo',                     // wishlist_pre | wishlist_externa | amortizacion_tc
      'movimiento_id_ref',        // mov pre-existente vinculado (externa/amortizacion)
      'cuenta_tc_destino'         // id de TC (solo modo='amortizacion_tc')
    ],
    keyCol: 0,
    rows: []
  },

  // -------------------------------------------------------------------------
  // recurrentes — eventos predecibles que se repiten cada mes (ingresos
  // periódicos, gastos fijos, suscripciones). Alimentan el motor de proyección
  // del módulo "Plan financiero" para construir el calendario de eventos
  // futuros y simular el saldo de cada cuenta a 30/60/90 días.
  //
  // Nota sobre `dia_mes`: número 1-31. Si el mes no tiene ese día (ej.
  // día 31 en febrero), el motor lo trunca al último día disponible.
  // -------------------------------------------------------------------------
  // -------------------------------------------------------------------------
  // obligaciones_pagos — tracking de pagos pendientes con estados.
  //
  // El motor del Plan financiero deriva "obligaciones virtuales" del
  // calendario de eventos (pagos TC, ejecuciones de fondos, compras planeadas,
  // gastos recurrentes grandes). Esta pestaña SOLO contiene las que el usuario
  // ha modificado (marcado como pagado/parcial/aplazado/cancelado).
  //
  // Las que no están aquí se asumen como `pendiente`.
  //
  // ID determinístico: `obl_<tipo>_<source_id>_<YYYYMMDD>` para que el
  // matching con el evento original sea estable entre refrescos.
  // -------------------------------------------------------------------------
  obligaciones_pagos: {
    headers: [
      'id',                  // obl_<tipo>_<source_id>_<YYYYMMDD>
      'tipo',                // pago_tc | ejecucion_fondo | compra_planeada | recurrente | personalizado
      'descripcion',         // ej. "Pago TC", "Aporte a fondo"
      'monto_total',         // monto esperado
      'monto_pagado',        // acumulado de pagos parciales (default 0)
      'fecha_limite',        // YYYY-MM-DD
      'cuenta_destino',      // a dónde va el pago (TC, cuenta de gasto, etc.)
      'estado',              // pendiente | parcial | pagado | aplazado | cancelado
      'source_id',           // id del evento original (cuenta_id de TC, fondo_id, compra_id)
      'notas',
      'creado_en',           // ISO timestamp
      'ejecutado_en'         // ISO timestamp (cuando estado=pagado)
    ],
    keyCol: 0,
    rows: []
  },

  // -------------------------------------------------------------------------
  // fondos — sinking funds para gastos no-mensuales (SOAT, tecnomecánica,
  // mantenimiento moto, etc.). Cada fondo aporta $X/mes a una cajita virtual
  // hasta acumular el monto objetivo. Cuando llega la fecha de uso, el fondo
  // se ejecuta atómicamente: crea Movimientos tipo=gasto desde la cajita.
  //
  // Diferencia con compras_planeadas:
  //   - compras_planeadas: gasto único futuro discrecional (caprichos)
  //   - fondos: obligación periódica que requiere acumulación previa
  //
  // El motor de proyección agrega un evento `aporte_fondo` mensual por cada
  // fondo activo. Como las cajitas de fondos NO están en CUENTAS_LIQUIDAS,
  // los aportes mensuales reducen la liquidez visible (refleja correctamente
  // que el dinero está comprometido).
  // -------------------------------------------------------------------------
  fondos: {
    headers: [
      'id',                     // fnd_xxxxxxxx
      'nombre',                 // ej. "SOAT 2027"
      'monto_objetivo',         // costo total esperado del gasto futuro
      'fecha_uso_prevista',     // YYYY-MM-DD (cuándo se va a gastar)
      'periodicidad',           // unica | anual | semestral | irregular (informativo)
      'aporte_mensual',         // cuánto se aporta cada mes
      'dia_aporte',             // 1-31, día del mes en que se hace el aporte
      'ahorrado_actual',        // cuánto ya tienes acumulado en la cajita (manual)
      'cuenta_origen_aporte',   // cuenta de donde sale el aporte (ej. banco_a_ahorros)
      'cuenta_fondo',           // cuenta donde se acumula (ej. banco_a_cajita_1)
      'categoria_gasto',        // categoría del gasto al ejecutar (ej. transporte)
      'subcategoria_gasto',     // ej. soat_impuestos_moto
      'estado',                 // activo | pausado | completado | ejecutado | cancelado
      'notas',
      'creado_en',              // ISO timestamp
      'ejecutado_en',           // ISO timestamp (cuando estado=ejecutada)
      'movimiento_id_ejecucion' // referencia al Movimientos creado al ejecutar
    ],
    keyCol: 0,
    rows: []
  },

  // -------------------------------------------------------------------------
  // METAS — objetivos de saldo/patrimonio/deuda en el tiempo.
  // Diferente de fondos (que apuntan a un GASTO futuro específico) y de
  // compras_planeadas (item único discrecional). Las metas miden ESTADO
  // de cuentas/deuda/patrimonio total a una fecha objetivo.
  //
  // Tipos:
  //   - ahorro:     objetivo = saldo a alcanzar en una o más cuentas
  //   - deuda:      objetivo = bajar saldo de una cuenta pasiva (típico 0 en una TC)
  //   - patrimonio: objetivo = neto total (activos − pasivos)
  //
  // El progreso se calcula dinámicamente en el frontend usando los saldos
  // actuales — la pestaña solo guarda la CONFIGURACIÓN de la meta.
  // -------------------------------------------------------------------------
  metas: {
    headers: [
      'id',                       // meta_xxxxxxxx
      'nombre',                   // ej. "Fondo de emergencia 6 meses"
      'tipo',                     // ahorro | deuda | patrimonio
      'monto_objetivo',           // COP
      'fecha_limite',             // YYYY-MM-DD
      'cuentas_tracked',          // coma-separated cuenta_ids (vacío si tipo=patrimonio)
      'valor_inicial',            // saldo de referencia al crear la meta (para % progreso)
      'aporte_mensual_sugerido',  // calc del frontend, persistido si el usuario lo edita
      'estado',                   // activa | cumplida | pausada | cancelada
      'prioridad',                // alta | media | baja
      'notas',
      'creado_en',                // ISO timestamp
      'cumplido_en'               // ISO timestamp (cuando estado=cumplida)
    ],
    keyCol: 0,
    rows: []
  },

  recurrentes: {
    headers: [
      'id',              // rec_xxxxxxxx (los semilla son slugs estables: rec_arriendo)
      'tipo',            // gasto | ingreso
      'categoria',
      'subcategoria',
      'monto',
      'dia_mes',         // 1-31 (base; puede ajustarse por regla_dia)
      'cuenta',          // cuenta_id de origen (gasto) o destino (ingreso)
      'descripcion',
      'activo',          // TRUE / FALSE
      'notas',
      'regla_dia',       // vacío | 'dia_habil_anterior' | 'nomina_q2_habil'
                         //  - vacío: usar dia_mes literal
                         //  - dia_habil_anterior: si cae fin de semana o festivo, retroceder
                         //  - nomina_q2_habil: ignora dia_mes; usa 30 (mes 31d) / 29 (mes 30d) / 27 (feb), luego ajuste hábil
      'patron_match'     // substring (case-insensitive) que identifica al
                         //  movimiento real correspondiente a este recurrente.
                         //  Se busca en merchant/descripcion/notas del movimiento.
                         //  Ej: un nombre de remitente identifica la nómina.
                         //  Si está vacío, el match cae a categoría/subcategoría.
    ],
    keyCol: 0,
    // NOTA (repo público): recurrentes SINTÉTICOS de demostración. Montos, días y
    // descripciones son de ejemplo; no reflejan los ingresos ni gastos de ninguna
    // persona real.
    rows: [
      // ingresos
      // Nómina: q1 día 14 con ajuste a día hábil anterior si cae no-hábil.
      // q2 con regla nomina_q2_habil (30/29/27 según mes + ajuste hábil).
      // patron_match identifica el ingreso real por remitente, sin importar que el
      // monto exacto varíe mes a mes.
      ['rec_nomina_q1',      'ingreso', 'nomina',          'salario',              1500000, 14, 'banco_a_ahorros', 'Nómina 1ª quincena',              'TRUE', 'Día 14 con ajuste a día hábil anterior', 'dia_habil_anterior', 'nomina'],
      ['rec_nomina_q2',      'ingreso', 'nomina',          'salario',              1500000, 30, 'banco_a_ahorros', 'Nómina 2ª quincena',              'TRUE', '30/29/27 según mes + ajuste hábil', 'nomina_q2_habil', 'nomina'],
      // gastos fijos (regla_dia y patron_match vacíos = comportamiento estándar)
      ['rec_arriendo_q1',    'gasto',   'servicios',       'arriendo_admin',       500000, 15, 'banco_a_ahorros', 'Arriendo + administración (1ª quincena)', 'TRUE', 'Split en 2 quincenas', '', ''],
      ['rec_arriendo_q2',    'gasto',   'servicios',       'arriendo_admin',       500000, 30, 'banco_a_ahorros', 'Arriendo + administración (2ª quincena)', 'TRUE', 'Split en 2 quincenas', '', ''],
      ['rec_gimnasio',       'gasto',   'gimnasio',        'mensualidad_gym',       80000,  1, 'efectivo',        'Mensualidad gimnasio',            'TRUE', '', '', ''],
      ['rec_streaming',      'gasto',   'entretenimiento', 'streaming',             20000, 12, 'banco_b_tc',      'Suscripción de streaming',        'TRUE', '', '', ''],
      ['rec_parqueadero',    'gasto',   'transporte',      'parqueadero',           40000,  1, 'efectivo',        'Parqueadero mensual',             'TRUE', '', '', ''],
      ['rec_almacenamiento', 'gasto',   'servicios',       'suscripciones_software', 5000,  5, 'banco_b_tc',      'Almacenamiento en la nube',       'TRUE', '', '', ''],
      ['rec_seguro',         'gasto',   'transporte',      'soat_impuestos_moto',   30000,  1, 'efectivo',        'Seguro (prorrateado mensual)',    'TRUE', 'Pago anual dividido en 12', '', ''],
      ['rec_combustible_q1', 'gasto',   'transporte',      'gasolina_moto',         35000, 15, 'efectivo',        'Combustible (1ª quincena)',       'TRUE', 'Split quincenal', '', ''],
      ['rec_combustible_q2', 'gasto',   'transporte',      'gasolina_moto',         35000, 30, 'efectivo',        'Combustible (2ª quincena)',       'TRUE', 'Split quincenal', '', '']
    ]
  }
};

function setupEstructuraV2() {
  const ss = SpreadsheetApp.getActive();
  const resumen = [];

  for (const [tabName, def] of Object.entries(TABLAS)) {
    const r = upsertTab(ss, tabName, def);
    resumen.push(`• ${tabName}: ${r}`);
  }

  const msg = '✅ Setup completo:\n\n' + resumen.join('\n');
  Logger.log(msg);
  SpreadsheetApp.getUi().alert(msg);
}

function upsertTab(ss, tabName, def) {
  let sheet = ss.getSheetByName(tabName);
  let creada = false;

  if (!sheet) {
    sheet = ss.insertSheet(tabName);
    creada = true;
  }

  // Asegurar headers en fila 1 (no destructivo si ya están bien)
  const lastCol = Math.max(sheet.getLastColumn(), def.headers.length);
  const actuales = sheet.getRange(1, 1, 1, lastCol).getValues()[0]
    .slice(0, def.headers.length)
    .map(h => String(h).trim());

  let headersDifieren = false;
  for (let i = 0; i < def.headers.length; i++) {
    if (actuales[i] !== def.headers[i]) { headersDifieren = true; break; }
  }

  if (creada || headersDifieren) {
    sheet.getRange(1, 1, 1, def.headers.length).setValues([def.headers]);
    sheet.getRange(1, 1, 1, def.headers.length)
      .setFontWeight('bold')
      .setBackground('#f3f3f3');
    sheet.setFrozenRows(1);
  }

  // Si la tabla no tiene rows definidas, terminamos (solo headers)
  if (!def.rows || def.rows.length === 0) {
    return creada ? 'creada (solo headers)' : 'OK (solo headers)';
  }

  // Cargar keys existentes para evitar duplicados
  const lastRow = sheet.getLastRow();
  const existingKeys = new Set();
  if (lastRow >= 2) {
    const data = sheet.getRange(2, 1, lastRow - 1, def.headers.length).getValues();
    data.forEach(r => existingKeys.add(keyOf(r, def)));
  }

  // Filtrar filas nuevas
  const nuevas = def.rows.filter(r => !existingKeys.has(keyOf(r, def)));
  if (nuevas.length === 0) {
    return `OK (${lastRow - 1} filas existentes, 0 nuevas)`;
  }

  const startRow = sheet.getLastRow() + 1;
  sheet.getRange(startRow, 1, nuevas.length, def.headers.length).setValues(nuevas);

  return creada
    ? `creada con ${nuevas.length} filas`
    : `+${nuevas.length} filas nuevas (total ${sheet.getLastRow() - 1})`;
}

function keyOf(row, def) {
  if (def.keyFn) return def.keyFn(row);
  if (def.keyCol >= 0) return String(row[def.keyCol] || '').trim();
  return JSON.stringify(row);
}

/**
 * Reemplaza completamente una pestaña (preserva headers, borra y reescribe filas).
 * Útil cuando cambias el SCHEMA o quieres normalizar un catálogo.
 *
 * Funciones de uso directo (selecciona y Run):
 *   - replaceReglas
 *   - replaceCategorias
 *   - replaceCuentas
 */
function replaceReglas()           { replaceTab('Reglas'); }
function replaceCategorias()       { replaceTab('Categorias'); }
function replaceCuentas()          { replaceTab('Cuentas'); }
function replaceLlaves()           { replaceTab('Llaves'); }
function replaceRecurrentes()      { replaceTab('recurrentes'); }
function replaceComprasPlaneadas() { replaceTab('compras_planeadas'); }
function replaceFondos()           { replaceTab('fondos'); }
function replaceObligaciones()     { replaceTab('obligaciones_pagos'); }

function replaceTab(tabName) {
  const def = TABLAS[tabName];
  if (!def) throw new Error(`No hay definición para la pestaña "${tabName}".`);

  const ss = SpreadsheetApp.getActive();
  let sheet = ss.getSheetByName(tabName);
  if (!sheet) {
    sheet = ss.insertSheet(tabName);
  }

  // Limpiar TODO (incluye headers viejos en caso de cambio de schema)
  sheet.clear();

  // Reescribir headers
  sheet.getRange(1, 1, 1, def.headers.length).setValues([def.headers]);
  sheet.getRange(1, 1, 1, def.headers.length)
    .setFontWeight('bold')
    .setBackground('#f3f3f3');
  sheet.setFrozenRows(1);

  // Reescribir filas
  if (def.rows && def.rows.length > 0) {
    sheet.getRange(2, 1, def.rows.length, def.headers.length).setValues(def.rows);
  }

  const msg = `✅ Pestaña "${tabName}" reemplazada: ${def.rows.length} filas + headers.`;
  Logger.log(msg);
  SpreadsheetApp.getUi().alert(msg);
}
