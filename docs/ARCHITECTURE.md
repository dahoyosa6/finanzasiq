# Arquitectura — FinanzasIQ

Documento técnico del diseño del sistema. Todos los ejemplos de datos son
sintéticos (`Banco A/B/C`); no representan información real.

## 1. Vista general

FinanzasIQ es una **SPA estática** que lee y escribe sobre una **Google Sheet**,
con dos capas de seguridad delante (Cloudflare Access + un proxy en Pages
Functions) para que ni el secreto del backend ni los datos queden expuestos.

```
┌───────────┐   OTP email   ┌──────────────────┐   estático   ┌──────────────┐
│ Navegador │ ───────────▶  │ Cloudflare Access │ ───────────▶ │  CF Pages    │
└───────────┘               └──────────────────┘              │ index + app  │
                                                              └──────┬───────┘
                                          fetch /api/read|write      │
                                                              ┌──────▼───────┐
                                                              │ Pages Funcs  │
                                                              │ (Workers)    │
                                                              │ · valida JWT │
                                                              │ · whitelist  │
                                                              │ · inyecta    │
                                                              │   secret     │
                                                              └──────┬───────┘
                                                                     │ POST/GET
                                                              ┌──────▼───────┐
                                                              │ Apps Script  │
                                                              │  Web App     │
                                                              └──────┬───────┘
                                                                     │
                                                              ┌──────▼───────┐
                                                              │ Google Sheet │
                                                              └──────────────┘

  Captura automática (fuera de este repo, privada):
    correos bancarios / OCR  →  n8n  →  Apps Script  →  Sheet
    bot de Telegram / atajos iOS  →  n8n  →  Sheet
```

### Por qué dos modos (dev vs. prod)

`app.js` decide en runtime contra quién habla:

- **Dev local**: si existe `window.__DEV_CONFIG__` (definido por `dev-config.js`,
  ignorado por git), pega **directo** al Web App de Apps Script. Rápido para iterar.
- **Producción**: en Cloudflare Pages ese archivo no existe → `__DEV_CONFIG__`
  queda `undefined` → `app.js` usa el proxy `/api/read` y `/api/write` con la
  cookie de Cloudflare Access. El secreto solo vive en el servidor.

El mismo código fuente sirve para ambos sin ramas condicionales en el build.

## 2. Capas

### 2.1 Frontend (`index.html`, `app.js`, CSS)

- SPA vanilla, sin framework: un único `STATE` en memoria, funciones de render por
  sección y un sistema de modales para edición.
- **Catálogos embebidos como fallback** (`CUENTAS_FALLBACK`, `CATEGORIAS_FALLBACK`):
  si el Web App no responde, la UI sigue funcionando con un catálogo mínimo. En
  runtime, `loadCuentas()`/`loadCategorias()` reemplazan esos catálogos con los
  datos vivos del Sheet.
- **Componentes propios** (`select-editorial.js`, `date-picker-editorial.js`,
  `timeline-rio.js`): controles de UI hechos a mano para no depender de librerías.
- Temas claro/oscuro/editorial vía `data-theme` y variables CSS.

### 2.2 Proxy de seguridad (`functions/`)

Cloudflare Pages Functions actúan como **backend-for-frontend**:

- `functions/api/read.js` — proxy de **lectura** (GET). Valida JWT, aplica una
  whitelist de `action`, reenvía al Web App, nunca cachea.
- `functions/api/write.js` — proxy de **escritura** (POST). Valida JWT, valida
  `Origin` (CSRF), whitelist de `action`, **rechaza** si el cliente intenta mandar
  `secret` (anti-tampering), inyecta `env.WEB_APP_SECRET` server-side, rate-limit
  por IP, y reenvía.
- `functions/_utils/jwt.js` — validación del JWT de Cloudflare Access con la Web
  Crypto API nativa (RS256, JWKS cacheado 1h). Verifica firma, `exp`, `nbf`,
  `iss`, `aud` y `email`. Sin dependencias externas.

### 2.3 Backend de datos (`backend/apps-script/`)

Google Apps Script expone un Web App (`doGet`/`doPost`) sobre la Sheet:

- `config_dashboard.gs` — dispatcher principal. `doGet` (lectura: config, cuentas,
  categorías, movimientos) y `doPost` (escritura autenticada con `WEB_APP_SECRET`).
  Cada `update_movimiento` aplica una **whitelist de columnas** editables.
- `cuentas_crud.gs` — alta/edición/baja de cuentas.
- `pago_deuda.gs` — asociar un pago a una deuda (singular y multi).
- `reembolsos.gs` — marcar reembolsos sobre las cuentas virtuales "me deben"/"yo debo".
- `setup_estructura_v2.gs` — script **idempotente** que crea/actualiza todas las
  pestañas con sus headers y datos semilla (de ejemplo). Se corre una vez.

## 3. Modelo de datos (pestañas del Sheet)

| Pestaña | Rol |
|---------|-----|
| `Cuentas` | Catálogo de cuentas: tipo, naturaleza (activo/pasivo), saldo inicial, fecha de corte, tasa de interés, capitalización. |
| `Categorias` | Taxonomía de gastos/ingresos (categoría + subcategoría). |
| `Movimientos` | Hechos: cada gasto/ingreso/transferencia/pago de TC. Fuente de verdad del flujo. |
| `Reglas` | Reglas de auto-clasificación (regex de comercio, llaves QR) con prioridad. |
| `Llaves` | Llaves de pago → cuenta, para detectar transferencias internas. |
| `config_dashboard` | Parámetros: presupuestos, meta de ahorro, ingreso fijo, tema. |
| `pendientes_clasificacion` | Cola de preguntas que el bot hace cuando no puede auto-clasificar. |

### Tipos de movimiento (clave del modelo "honesto")

- `gasto` → suma a *Total Gastos*.
- `ingreso` → suma a *Total Ingresos*.
- `transferencia` → **no** suma a gastos ni ingresos; solo mueve saldo entre
  cuentas propias.
- `pago_tc` → **no** suma a gastos ni ingresos; reduce la deuda de la tarjeta.

Esta distinción evita el error clásico de los registros caseros: contar un pago de
tarjeta como "gasto" (cuando el gasto ya ocurrió al comprar) y un traspaso entre
cuentas como ingreso+gasto.

### Cálculo de saldo

Para cada cuenta: `saldo = saldo_inicial + Σ(movimientos con fecha ≥ fecha_corte)`.
Las cajitas/CDT con `tasa_anual > 0` capitalizan según `tipo_capitalizacion`
(`diaria` usa `saldo·(1+tasa)^(días/365)`). Las cuentas con `activo = FALSE`
(p. ej. un CDT ya liquidado) se ignoran en el cálculo pero se conservan para
trazabilidad histórica.

### Cuentas virtuales

- **Me deben** (activo): dinero que el usuario pagó por otros y le deben.
- **Yo debo** (pasivo): dinero que el usuario debe y no ha pagado.

Modelan préstamos entre personas como saldos, sin contaminar el flujo de
gastos/ingresos.

## 4. Motor de proyección

`app.js` construye un **calendario de eventos esperados** a partir de los
recurrentes (nóminas, arriendo, suscripciones) y de los ciclos de corte/pago de
cada tarjeta, y proyecta el flujo de caja de los próximos meses. Esto alimenta:

- el plan de pago de tarjetas (de qué cuenta líquida sale cada pago, por preferencia);
- las **compras planeadas** (apartar dinero y que el motor lo consuma en el próximo
  `pago_tc` sin doble conteo);
- alertas de faltante de liquidez antes de que ocurran.

## 5. Seguridad (resumen de decisiones)

| Riesgo | Mitigación |
|--------|-----------|
| Acceso no autorizado al dashboard | Cloudflare Access con OTP por email + allowlist. |
| Alguien llama al proxy salteándose Access | El Worker valida el JWT (firma + claims) antes de actuar. |
| Fuga del secreto del backend | El secret vive en `env` del servidor; el navegador nunca lo ve; el cliente no puede enviarlo. |
| CSRF | Validación de `Origin`/`Referer` en POST. |
| Edición de campos sensibles desde el cliente | Whitelist de columnas editables en Apps Script. |
| Abuso / fuerza bruta | Rate limiting por IP en las Functions. |
| Clickjacking / inyección | CSP, HSTS, X-Frame-Options en `_headers`. |

## 6. Trade-offs y deuda técnica conocida

- **Google Sheets como base de datos**: excelente para arrancar (el dato ya estaba
  ahí, costo cero, edición manual fácil) pero no escala a multiusuario ni a grandes
  volúmenes, y la latencia del Apps Script es mayor que una API dedicada. El
  frontend está desacoplado de la fuente, así que migrar a Postgres (p. ej.
  Supabase) sería un cambio de la capa de datos, no de la UI.
- **`app.js` monolítico**: toda la lógica del dashboard vive en un archivo grande.
  Funciona y es fácil de razonar de corrido, pero un siguiente paso natural sería
  modularizarlo.
- **Captura automática fuera del repo**: el pipeline de n8n + bot de Telegram +
  OCR no se incluye aquí porque contiene credenciales; se documenta su rol pero no
  su implementación.
