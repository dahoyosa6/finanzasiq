/**
 * timeline-rio.js — Módulo "Cauce del mes" para el tema editorial.
 * ----------------------------------------------------------------
 * Renderiza el timeline-río (ingresos arriba, gastos abajo stack por categoría,
 * saldo líquido como río de fondo) dentro de #timeline-rio-viz.
 *
 * Vanilla JS, sin dependencias. Lee de window.STATE.movimientos.
 *
 * Uso:
 *   <link rel="stylesheet" href="styles-editorial.css">
 *   <div class="card timeline-rio-card">
 *     <div class="card-header"><h3>Cauce del mes</h3></div>
 *     <div class="card-body">
 *       <div class="timeline-rio-viz" id="timeline-rio-viz"></div>
 *       <div class="timeline-rio-legend" id="timeline-rio-legend"></div>
 *     </div>
 *   </div>
 *   <script src="timeline-rio.js"></script>
 *
 * Después, desde tu app.js dentro de renderOverview() agregás:
 *   window.renderTimelineRio();
 */
(function () {
  // Paleta de categorías — fallback consistente con tu Categorias sheet
  const CAT_COLOR = {
    'mercado':         '#9fcf9a',
    'comida de ocio':  '#f5b659',
    'transporte':      '#7ba8ff',
    'entretenimiento': '#cc8dd0',
    'servicios':       '#9a9a9a',
    'salud':           '#e88a8a',
    'educación':       '#5fb0b0',
    'gimnasio':        '#e87a3e',
    'caprichos':       '#c89668',
    'otros':           '#aaaaaa',
  };

  // Lee STATE global de tu app
  function getMovs() {
    return (window.STATE && Array.isArray(window.STATE.movimientos)) ? window.STATE.movimientos : [];
  }
  function getLiquidoActual() {
    // Si tu app expone balanceByCuenta(), lo usamos para tener saldo "hoy"
    if (typeof window.balanceByCuenta === 'function' && Array.isArray(window.CUENTAS)) {
      const bal = window.balanceByCuenta();
      return window.CUENTAS
        .filter(c => c.naturaleza === 'activo' && c.tipo !== 'cuenta_virtual' && c.activo !== false)
        .reduce((s, c) => s + (bal[c.id] || 0), 0);
    }
    return 0;
  }

  function fmtMoney(n, compact) {
    const abs = Math.abs(n);
    if (compact && abs >= 1000000) return '$' + (abs / 1000000).toFixed(abs >= 10e6 ? 1 : 2) + 'M';
    if (compact && abs >= 1000) return '$' + Math.round(abs / 1000) + 'k';
    return '$' + abs.toLocaleString('es-CO');
  }

  function getYMKey(ymd) {
    return String(ymd || '').slice(0, 7);
  }

  // STATE.movimientos[].fecha es un Date object; .fechaStr es el YMD string del
  // Sheet (CLAUDE.md §6.2: usar fechaStr para comparar, NO el Date). Sin esto el
  // filtro de mes hacía String(Date).slice(0,7) → "Fri May" ≠ "2026-05" → 0 movs.
  function ymdOf(m) {
    if (m && m.fechaStr) return String(m.fechaStr);
    if (m && m.fecha instanceof Date) {
      const p2 = (n) => String(n).padStart(2, '0');
      // TZ-local, NUNCA toISOString (retorna UTC, rompe TZ Bogotá post-19h).
      return `${m.fecha.getFullYear()}-${p2(m.fecha.getMonth() + 1)}-${p2(m.fecha.getDate())}`;
    }
    return String((m && m.fecha) || '');
  }

  function escapeHTML(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  /**
   * Renderiza el timeline en el contenedor #timeline-rio-viz.
   * No hay parámetros — lee todo del DOM y de STATE.
   * Idempotente: se puede llamar múltiples veces.
   */
  function renderTimelineRio() {
    const container = document.getElementById('timeline-rio-viz');
    if (!container) return;
    const legendEl = document.getElementById('timeline-rio-legend');

    const hoy = new Date();
    // TZ-safe: construir YYYY-MM manualmente (NO toISOString — viola CLAUDE.md §6.2, retorna UTC y rompe TZ Bogotá post-19h)
    const _pad2 = (n) => String(n).padStart(2, '0');
    const mesActual = `${hoy.getFullYear()}-${_pad2(hoy.getMonth() + 1)}`;
    const ultimoDelMes = new Date(hoy.getFullYear(), hoy.getMonth() + 1, 0).getDate();
    const hoyDia = hoy.getDate();

    const movs = getMovs().filter((m) => getYMKey(ymdOf(m)) === mesActual);

    // Acumular por día
    const ingresoPorDia = {};
    const gastoPorDia = {};
    const stackPorDia = {};
    for (let d = 1; d <= ultimoDelMes; d++) {
      ingresoPorDia[d] = 0;
      gastoPorDia[d] = 0;
      stackPorDia[d] = [];
    }
    movs.forEach((m) => {
      const dia = parseInt(ymdOf(m).slice(-2), 10);
      if (!dia) return;
      const monto = Number(m.monto) || 0;
      if (m.tipo === 'ingreso') {
        ingresoPorDia[dia] += monto;
      } else if (m.tipo === 'gasto') {
        gastoPorDia[dia] += monto;
        stackPorDia[dia].push({ cat: String(m.categoria || '').toLowerCase(), monto });
      }
    });
    const maxIng = Math.max(1, ...Object.values(ingresoPorDia));
    const maxGas = Math.max(1, ...Object.values(gastoPorDia));

    // Saldo acumulado (río)
    const ingTotal = Object.values(ingresoPorDia).reduce((s, x) => s + x, 0);
    const gasTotal = Object.values(gastoPorDia).reduce((s, x) => s + x, 0);
    const cashflowMes = ingTotal - gasTotal;
    const liquidoHoy = getLiquidoActual();
    let saldoInicial = liquidoHoy - cashflowMes;

    const saldos = [saldoInicial];
    for (let d = 1; d <= ultimoDelMes; d++) {
      saldoInicial += (ingresoPorDia[d] || 0) - (gastoPorDia[d] || 0);
      saldos.push(saldoInicial);
    }
    const minS = Math.min(...saldos), maxS = Math.max(...saldos);
    const rangeS = (maxS - minS) || 1;

    // Geometría — usamos viewBox responsivo
    const W = 1200, H = 220;
    const padY = 30;
    const midY = H / 2;
    const maxBar = (H / 2) - padY;
    const dayW = W / ultimoDelMes;
    const escSup = maxBar / maxIng;
    const escInf = maxBar / maxGas;

    // Path del río
    function yFor(s) { return H - 20 - ((s - minS) / rangeS) * (H - 40); }
    let riverPath = 'M0,' + yFor(saldos[0]).toFixed(1);
    saldos.forEach((s, i) => { riverPath += ' L' + (i * dayW).toFixed(1) + ',' + yFor(s).toFixed(1); });
    const riverArea = riverPath + ' L' + W + ',' + H + ' L0,' + H + ' Z';

    // Build SVG
    const days = [];
    for (let d = 1; d <= ultimoDelMes; d++) {
      const x = (d - 0.5) * dayW;
      const ing = ingresoPorDia[d];
      const gastos = stackPorDia[d];
      const isHoy = d === hoyDia;
      const isFut = d > hoyDia;
      const ingH = ing * escSup;
      let yCur = midY + 1;

      let bars = '';
      if (ingH > 0) {
        bars += `<rect x="${x - dayW * 0.35}" y="${midY - ingH}" width="${dayW * 0.7}" height="${ingH}" fill="#7bc88f" opacity="${isFut ? 0.2 : 0.9}"></rect>`;
      }
      gastos.forEach((g) => {
        const h = g.monto * escInf;
        const col = CAT_COLOR[g.cat] || '#aaa';
        bars += `<rect x="${x - dayW * 0.35}" y="${yCur}" width="${dayW * 0.7}" height="${h}" fill="${col}" opacity="${isFut ? 0.15 : 0.85}"></rect>`;
        yCur += h + 0.5;
      });

      const dayLabel = (d === 1 || d % 5 === 0 || isHoy)
        ? `<text x="${x}" y="${H - 4}" text-anchor="middle" font-family="JetBrains Mono, ui-monospace, monospace" font-size="9" fill="${isHoy ? '#e9e5db' : '#6e6e6e'}" font-weight="${isHoy ? 600 : 400}">${d}</text>`
        : '';
      const hoyLine = isHoy
        ? `<line x1="${x}" y1="0" x2="${x}" y2="${H - 16}" stroke="#d4a857" stroke-width="1" stroke-dasharray="2,3" opacity="0.7"></line>`
        : '';
      days.push(`<g data-day="${d}" data-ing="${ing}" data-total="${gastos.reduce((s,g)=>s+g.monto,0)}" data-gastos='${escapeHTML(JSON.stringify(gastos))}'>
        <rect x="${(d - 1) * dayW}" y="0" width="${dayW}" height="${H}" fill="transparent"></rect>
        ${bars}
        ${dayLabel}
        ${hoyLine}
      </g>`);
    }

    const hoyLabel = `<text x="${(hoyDia - 0.5) * dayW}" y="14" text-anchor="middle" font-family="JetBrains Mono, ui-monospace, monospace" font-size="9" fill="#d4a857" letter-spacing="1">HOY</text>`;

    container.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="display:block;width:100%;height:220px">
        <defs>
          <linearGradient id="rio-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#d4a857" stop-opacity="0.15"></stop>
            <stop offset="100%" stop-color="#d4a857" stop-opacity="0.02"></stop>
          </linearGradient>
        </defs>
        <path d="${riverArea}" fill="url(#rio-grad)"></path>
        <path d="${riverPath}" stroke="#d4a857" stroke-width="1.2" fill="none" stroke-dasharray="3,3" opacity="0.55"></path>
        <line x1="0" y1="${midY}" x2="${W}" y2="${midY}" stroke="rgba(255,255,255,0.07)" stroke-width="0.5"></line>
        ${days.join('')}
        ${hoyLabel}
      </svg>
      <div class="timeline-rio-tooltip" id="timeline-rio-tooltip" hidden></div>
    `;

    // Hover
    const tip = container.querySelector('#timeline-rio-tooltip');
    container.querySelectorAll('[data-day]').forEach((g) => {
      g.addEventListener('mouseenter', () => {
        const d = g.getAttribute('data-day');
        const ing = Number(g.getAttribute('data-ing')) || 0;
        const gastos = JSON.parse(g.getAttribute('data-gastos') || '[]');
        const meses = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];
        let html = `<div class="timeline-rio-tooltip-day">DÍA ${d} ${meses[hoy.getMonth()]}</div>`;
        if (ing > 0) html += `<div class="timeline-rio-tooltip-row income">+ ${fmtMoney(ing)} ingreso</div>`;
        gastos.forEach((gg) => {
          html += `<div class="timeline-rio-tooltip-row"><span>${escapeHTML(gg.cat || '—')}</span><span class="expense">−${fmtMoney(gg.monto, true)}</span></div>`;
        });
        if (!ing && gastos.length === 0) html += `<div class="timeline-rio-tooltip-row">sin movimientos</div>`;
        tip.innerHTML = html;
        tip.hidden = false;
      });
      g.addEventListener('mouseleave', () => { tip.hidden = true; });
    });

    // Leyenda
    if (legendEl) {
      const cats = Object.keys(CAT_COLOR);
      legendEl.innerHTML = cats.map((c) =>
        `<span class="timeline-rio-legend-item"><span class="timeline-rio-legend-swatch" style="background:${CAT_COLOR[c]}"></span>${c}</span>`
      ).join('') + `<span class="timeline-rio-legend-saldo"><span class="line"></span>saldo líquido (río)</span>`;
    }
  }

  // Auto-render al cargar si los datos ya están listos
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      if (getMovs().length > 0) renderTimelineRio();
    });
  } else if (getMovs().length > 0) {
    setTimeout(renderTimelineRio, 0);
  }

  window.renderTimelineRio = renderTimelineRio;
})();
