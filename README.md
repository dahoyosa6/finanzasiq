# FinanzasIQ

**Dashboard de finanzas personales que centraliza 16 cuentas y da visibilidad
inmediata de su estado.** Un pipeline de captura (correos bancarios + OCR → n8n →
Google Sheets → dashboard) registra automáticamente la mayoría de los movimientos
y **reduce el registro de una transacción a segundos**. Lo que no llega por correo
se captura en segundos por un bot de Telegram o atajos de iOS.

> **Nota sobre este repositorio.** Es una versión **pública y sanitizada** del
> proyecto, pensada para portafolio. Todos los datos visibles (cuentas, saldos,
> bancos, presupuestos, llaves de pago) son **sintéticos / de demostración**: no
> corresponden a ninguna persona, cuenta ni movimiento real. Los secretos y la
> infraestructura privada (workflows de n8n, tokens, IDs de hojas, dominios) se
> excluyeron del repo. Ver [Seguridad y privacidad](#seguridad-y-privacidad).

---

## Qué resuelve

Llevar las finanzas personales a mano es tedioso y se abandona rápido. Quien tiene
varias cuentas (ahorros, tarjetas, cajitas con interés, efectivo, préstamos entre
amigos) pierde de vista su patrimonio neto real y cuánto puede gastar.

FinanzasIQ ataca eso con tres ideas:

1. **Captura casi sin fricción.** La mayoría de los movimientos entran solos desde
   los correos/notificaciones de los bancos (con OCR cuando hace falta). El usuario
   no teclea cada compra; cuando sí debe intervenir, lo hace en segundos.
   *(Reduce el registro manual; no lo elimina del todo.)*
2. **Un solo tablero.** 16 cuentas de distinto tipo en una sola vista: patrimonio
   neto, gastos por categoría, deudas de tarjeta, cajitas que capitalizan interés,
   compras planeadas y un motor de proyección de flujo de caja.
3. **Modelo de datos honesto.** Transferencias internas y pagos de tarjeta **no**
   cuentan como gasto/ingreso (evita el doble conteo). Las cuentas virtuales
   "Me deben" / "Yo debo" modelan préstamos entre personas sin ensuciar el flujo.

## Funcionalidades destacadas

- **Patrimonio neto en vivo** = activos − pasivos, recalculado desde el primer
  saldo conocido (`saldo_inicial`) + todos los movimientos posteriores.
- **Cajitas / bolsillos con interés compuesto** (capitalización diaria/mensual).
- **Motor de proyección**: arma un calendario de eventos esperados (nóminas,
  recurrentes, pagos de TC) y proyecta el flujo de caja de los próximos meses.
- **Compras planeadas / amortizaciones**: apartar dinero para una compra y que el
  motor lo consuma en el próximo pago de TC sin contarlo doble.
- **Auto-clasificación** de movimientos por reglas (regex de comercio, llaves QR).
- **Edición desde el dashboard** (modal → POST autenticado al backend).

## Stack

| Capa | Tecnología |
|------|-----------|
| Frontend | JavaScript vanilla + Chart.js (SPA estática, sin framework) |
| Estilos | CSS propio (temas claro / oscuro / editorial), componentes a mano |
| Backend de datos | Google Apps Script (Web App) sobre Google Sheets |
| Proxy / seguridad | Cloudflare Pages Functions (Workers) |
| Autenticación | Cloudflare Access (OTP por email) + validación JWT en el Worker |
| Captura automática | n8n (correo + OCR), bot de Telegram, atajos de iOS *(privado)* |
| Hosting | Cloudflare Pages |

> El estudio suele trabajar con Next.js + Supabase + Vercel; este proyecto nació
> sobre Google Sheets porque el dato ya vivía ahí y permitía iterar rápido sin
> migrar. El frontend está desacoplado de la fuente de datos, así que mover la
> persistencia a Postgres más adelante no toca la UI.

## Arquitectura (resumen)

```
Navegador
  → Cloudflare Access (gate OTP por email)
  → Cloudflare Pages (sitio estático: index.html + app.js)
  → Pages Functions  /api/read  · /api/write   (validan JWT + inyectan el secret)
  → Apps Script Web App
  → Google Sheet  (Cuentas, Categorias, Movimientos, Reglas, config_dashboard…)
```

El secreto del Web App **nunca** llega al navegador: vive como variable de entorno
del lado del servidor y la Pages Function lo inyecta al reenviar la petición.

Detalle completo (capas, esquema de datos, decisiones y trade-offs) en
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Estructura del repositorio

```
/
├── index.html                  # SPA: las ~10 secciones del dashboard
├── app.js                      # Lógica del dashboard (estado, render, motor de proyección)
├── styles.css, styles-editorial.css
├── date-picker-editorial.js, select-editorial.js, timeline-rio.js
├── favicon.svg
├── _headers, _redirects        # Headers de seguridad (CSP/HSTS) y routing de CF Pages
├── package.json
├── functions/                  # Cloudflare Pages Functions (el backend del proxy)
│   ├── _utils/jwt.js           #   Validación de JWT de CF Access (Web Crypto, sin deps)
│   └── api/
│       ├── read.js             #   GET  proxy (lectura)
│       └── write.js            #   POST proxy (escritura; inyecta el secret server-side)
├── backend/apps-script/        # Google Apps Script (el Web App sobre el Sheet)
│   ├── setup_estructura_v2.gs  #   Creación idempotente de las pestañas + datos de ejemplo
│   ├── config_dashboard.gs     #   doGet/doPost, acciones, whitelist de columnas
│   ├── cuentas_crud.gs         #   CRUD de cuentas
│   ├── pago_deuda.gs           #   Asociación de pagos a deudas
│   └── reembolsos.gs           #   Reembolsos "me deben" / "yo debo"
├── docs/ARCHITECTURE.md
├── dev-config.example.js       # Plantilla de configuración local (sin secretos)
├── .env.example                # Nombres de las variables de entorno (sin valores)
└── LICENSE
```

## Desarrollo local

```bash
# 1. Copia la plantilla de config y rellénala con TU instancia (no se versiona)
cp dev-config.example.js dev-config.js

# 2. Sirve la carpeta como sitio estático
npx serve .        # o cualquier http server; o `npx wrangler pages dev .`
```

`app.js` detecta `window.__DEV_CONFIG__` (definido por `dev-config.js`). Si existe,
pega directo al Web App de Apps Script (modo dev). Si no existe —como en producción
en Cloudflare Pages— usa el proxy `/api/*` con la cookie de Cloudflare Access.

## Seguridad y privacidad

Este proyecto maneja datos financieros, así que la seguridad fue de primera clase:

- **Acceso con OTP por email** (Cloudflare Access). Nadie sin email en la allowlist
  entra al dashboard.
- **Validación de JWT en el servidor** (`functions/_utils/jwt.js`): el Worker
  verifica firma, expiración, issuer, audience y email antes de hacer nada
  (defense in depth sobre Cloudflare Access).
- **Secreto del lado del servidor**: el secret del Web App vive como variable de
  entorno y se inyecta en el proxy; jamás se expone al navegador. El cliente tiene
  prohibido enviarlo (anti-tampering en `/api/write`).
- **Whitelist de acciones** en lectura y escritura; **whitelist de columnas**
  editables (no se pueden tocar `id`, `monto`, `fecha`, etc. desde el dashboard).
- **Origin/CSRF check** en POST y **rate limiting** por IP.
- **Headers de seguridad** (CSP, HSTS, X-Frame-Options, etc.) en `_headers`.

### Cómo se sanitizó para hacerlo público

- Se reescribieron desde cero `README.md` y `docs/ARCHITECTURE.md` (sin datos reales).
- Los catálogos embebidos en el código (cuentas, llaves de pago, presupuestos,
  reglas, recurrentes) se reemplazaron por **datos sintéticos** (`Banco A/B/C`).
- Se **excluyeron** del repo: los workflows de n8n (contienen el token del bot y la
  URL con secret), cualquier CSV/export con movimientos reales, las bitácoras
  internas de desarrollo, los IDs de hojas/deployments, el email personal y la
  configuración local (`dev-config.js`, `.env`).
- El `.gitignore` está endurecido para que nada de lo anterior pueda volver a entrar.

## Licencia

MIT — ver [`LICENSE`](LICENSE).
