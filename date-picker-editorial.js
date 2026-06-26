/**
 * date-picker-editorial.js — Date picker custom para tema "Editorial".
 * ---------------------------------------------------------------------
 * Reemplaza el calendario nativo del browser (que se ve antiguo y simple)
 * por un popover editorial: header serif con mes/año, grid 7×6 con días en
 * mono tabular, día actual con borde dorado, día seleccionado con fondo
 * dorado, navegación con ← →, chips de presets (Hoy / +7d / +15d / fin de
 * mes).
 *
 * Se auto-engancha a cualquier `input[type="date"]` del documento cuando el
 * tema activo es `editorial` (lee `<html data-theme>`). NO toca el `.value`
 * del input nativo — solo lo abre/escribe; el resto del código que lee
 * `input.value` sigue funcionando. Idempotente.
 *
 * TZ-safe: usa getFullYear/getMonth/getDate, NO toISOString (CLAUDE.md §6.2).
 */
(function () {
  const MESES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
  const DOW = ['D','L','M','M','J','V','S']; // dom..sab en mono uppercase
  const pad2 = (n) => String(n).padStart(2, '0');
  const ymdFromDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const dateFromYMD = (ymd) => {
    if (!ymd || !/^\d{4}-\d{2}-\d{2}/.test(ymd)) return null;
    const [y, m, d] = ymd.slice(0, 10).split('-').map(Number);
    return new Date(y, m - 1, d);
  };
  const isSameDay = (a, b) => a && b && a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

  let popoverEl = null;
  let activeInput = null;
  let viewYear = 0;
  let viewMonth = 0;

  function isEditorialActive() {
    return (document.documentElement.getAttribute('data-theme') || '').toLowerCase() === 'editorial';
  }

  // Bloqueamos el picker nativo del browser. En desktop alcanzaba con
  // `readOnly=true`, pero en iOS Safari los inputs type=date abren su
  // calendario nativo IGUAL (ignora readonly). Solución cross-platform:
  // cambiar type a 'text' mientras editorial está activo. El .value sigue
  // siendo YMD (lo que setea nuestro popover) — el consumer no se entera.
  // Al cambiar de tema restauramos type='date'.
  function lockNativePicker(input) {
    if (!input || input.dataset.dpeLocked === '1') return;
    if (input.readOnly) {
      input.dataset.dpePrevReadonly = '1';
    } else {
      input.dataset.dpePrevReadonly = '0';
      input.readOnly = true;
    }
    // Guardar type original (siempre será 'date' aquí porque el selector así
    // lo filtra, pero por defensividad).
    if (!input.dataset.dpePrevType) input.dataset.dpePrevType = input.type || 'date';
    try { input.type = 'text'; } catch (_) { /* algunos navegadores rechazan, ignorar */ }
    if (!input.dataset.dpePrevInputmode) input.dataset.dpePrevInputmode = input.getAttribute('inputmode') || '';
    input.setAttribute('inputmode', 'none');
    input.setAttribute('autocomplete', 'off');
    input.dataset.dpeLocked = '1';
  }
  function unlockNativePicker(input) {
    if (!input || input.dataset.dpeLocked !== '1') return;
    if (input.dataset.dpePrevReadonly !== '1') input.readOnly = false;
    if (input.dataset.dpePrevType) {
      try { input.type = input.dataset.dpePrevType; } catch (_) {}
      delete input.dataset.dpePrevType;
    }
    if (input.dataset.dpePrevInputmode) {
      input.setAttribute('inputmode', input.dataset.dpePrevInputmode);
    } else {
      input.removeAttribute('inputmode');
    }
    delete input.dataset.dpePrevInputmode;
    delete input.dataset.dpeLocked;
    delete input.dataset.dpePrevReadonly;
  }
  function lockAllNativeDates() {
    if (!isEditorialActive()) return;
    // Capturamos tanto inputs ya marcados como originalmente type=date,
    // como inputs text que dejamos con data-dpe-prev-type='date' (post-lock).
    const sel = 'input[type="date"], input[data-dpe-prev-type="date"]';
    document.querySelectorAll(sel).forEach(lockNativePicker);
  }
  function unlockAllNativeDates() {
    document.querySelectorAll('input[data-dpe-locked="1"]').forEach(unlockNativePicker);
  }

  function buildPopover() {
    const el = document.createElement('div');
    el.className = 'dp-editorial';
    el.setAttribute('role', 'dialog');
    el.innerHTML = `
      <div class="dp-editorial-header">
        <button type="button" class="dp-editorial-nav" data-nav="-1" aria-label="Mes anterior">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M15 6l-6 6 6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <div class="dp-editorial-month" aria-live="polite"></div>
        <button type="button" class="dp-editorial-nav" data-nav="+1" aria-label="Mes siguiente">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M9 6l6 6-6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      </div>
      <div class="dp-editorial-dow"></div>
      <div class="dp-editorial-grid"></div>
      <div class="dp-editorial-presets">
        <button type="button" class="dp-editorial-chip" data-preset="hoy">Hoy</button>
        <button type="button" class="dp-editorial-chip" data-preset="+7">+7d</button>
        <button type="button" class="dp-editorial-chip" data-preset="+15">+15d</button>
        <button type="button" class="dp-editorial-chip" data-preset="fin-mes">Fin de mes</button>
      </div>
    `;
    // Encabezado días de la semana
    const dowEl = el.querySelector('.dp-editorial-dow');
    dowEl.innerHTML = DOW.map((d, i) =>
      `<span class="dp-editorial-dow-cell${i === 0 || i === 6 ? ' dp-editorial-dow-cell--weekend' : ''}">${d}</span>`
    ).join('');
    // Navegación
    el.querySelectorAll('.dp-editorial-nav').forEach(btn => {
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        const delta = parseInt(btn.dataset.nav, 10);
        viewMonth += delta;
        if (viewMonth > 11) { viewMonth = 0; viewYear++; }
        else if (viewMonth < 0) { viewMonth = 11; viewYear--; }
        renderGrid();
      });
    });
    // Presets
    el.querySelectorAll('.dp-editorial-chip').forEach(chip => {
      chip.addEventListener('mousedown', (e) => {
        e.preventDefault();
        const p = chip.dataset.preset;
        const today = new Date();
        let target;
        if (p === 'hoy') target = today;
        else if (p === '+7') { target = new Date(today); target.setDate(today.getDate() + 7); }
        else if (p === '+15') { target = new Date(today); target.setDate(today.getDate() + 15); }
        else if (p === 'fin-mes') target = new Date(today.getFullYear(), today.getMonth() + 1, 0);
        if (target) commitDate(target);
      });
    });
    document.body.appendChild(el);
    return el;
  }

  function commitDate(date) {
    if (!activeInput || !date) return;
    activeInput.value = ymdFromDate(date);
    activeInput.dispatchEvent(new Event('input', { bubbles: true }));
    activeInput.dispatchEvent(new Event('change', { bubbles: true }));
    closePopover();
  }

  function renderGrid() {
    if (!popoverEl) return;
    const monthEl = popoverEl.querySelector('.dp-editorial-month');
    const gridEl = popoverEl.querySelector('.dp-editorial-grid');
    monthEl.textContent = `${MESES[viewMonth]} de ${viewYear}`;
    const firstDay = new Date(viewYear, viewMonth, 1);
    const startDow = firstDay.getDay(); // 0=dom
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const daysInPrev = new Date(viewYear, viewMonth, 0).getDate();
    const today = new Date();
    const selected = activeInput && activeInput.value ? dateFromYMD(activeInput.value) : null;
    const minDate = activeInput && activeInput.min ? dateFromYMD(activeInput.min) : null;
    const maxDate = activeInput && activeInput.max ? dateFromYMD(activeInput.max) : null;

    const cells = [];
    // 42 celdas (6 semanas × 7 días)
    for (let i = 0; i < 42; i++) {
      let day, isOff, dateObj;
      if (i < startDow) {
        day = daysInPrev - startDow + 1 + i;
        dateObj = new Date(viewYear, viewMonth - 1, day);
        isOff = true;
      } else if (i >= startDow + daysInMonth) {
        day = i - startDow - daysInMonth + 1;
        dateObj = new Date(viewYear, viewMonth + 1, day);
        isOff = true;
      } else {
        day = i - startDow + 1;
        dateObj = new Date(viewYear, viewMonth, day);
        isOff = false;
      }
      const dow = i % 7;
      const isWeekend = dow === 0 || dow === 6;
      const isToday = isSameDay(dateObj, today);
      const isSelected = selected && isSameDay(dateObj, selected);
      const disabled = (minDate && dateObj < minDate) || (maxDate && dateObj > maxDate);
      const cls = [
        'dp-editorial-day',
        isOff ? 'dp-editorial-day--off' : '',
        isWeekend && !isOff ? 'dp-editorial-day--weekend' : '',
        isToday ? 'dp-editorial-day--today' : '',
        isSelected ? 'dp-editorial-day--selected' : '',
        disabled ? 'dp-editorial-day--disabled' : ''
      ].filter(Boolean).join(' ');
      cells.push(`<button type="button" class="${cls}" data-ymd="${ymdFromDate(dateObj)}"${disabled ? ' disabled' : ''}>${day}</button>`);
    }
    gridEl.innerHTML = cells.join('');
    gridEl.querySelectorAll('.dp-editorial-day:not([disabled])').forEach(btn => {
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        const d = dateFromYMD(btn.dataset.ymd);
        if (d) commitDate(d);
      });
    });
  }

  function openPopover(input) {
    if (!popoverEl) popoverEl = buildPopover();
    activeInput = input;
    // Set view to selected value or today
    const sel = input.value ? dateFromYMD(input.value) : new Date();
    if (sel) {
      viewYear = sel.getFullYear();
      viewMonth = sel.getMonth();
    } else {
      const t = new Date();
      viewYear = t.getFullYear();
      viewMonth = t.getMonth();
    }
    renderGrid();
    positionPopover(input);
    popoverEl.classList.add('dp-editorial--open');
  }

  function positionPopover(input) {
    const rect = input.getBoundingClientRect();
    const popH = 340; // estimación; el real puede variar
    const popW = 280;
    // Preferir abajo del input; si no cabe, arriba
    let top = rect.bottom + window.scrollY + 6;
    let left = rect.left + window.scrollX;
    if (top + popH > window.scrollY + window.innerHeight) {
      top = rect.top + window.scrollY - popH - 6;
    }
    if (left + popW > window.scrollX + window.innerWidth - 16) {
      left = window.scrollX + window.innerWidth - popW - 16;
    }
    popoverEl.style.top = top + 'px';
    popoverEl.style.left = Math.max(16, left) + 'px';
  }

  function closePopover() {
    if (!popoverEl) return;
    popoverEl.classList.remove('dp-editorial--open');
    activeInput = null;
  }

  // Helper: identifica inputs que originalmente fueron type=date (locked)
  function isDateInput(el) {
    if (!el || el.tagName !== 'INPUT' || el.disabled) return false;
    return el.dataset.dpeLocked === '1' || el.type === 'date';
  }

  // Listeners globales (delegación)
  document.addEventListener('mousedown', (e) => {
    if (!isEditorialActive()) return;
    const target = e.target;
    if (isDateInput(target)) {
      e.preventDefault();
      target.focus();
      openPopover(target);
      return;
    }
    if (popoverEl && popoverEl.classList.contains('dp-editorial--open')) {
      if (popoverEl.contains(target)) return;
      if (target === activeInput) return;
      closePopover();
    }
  });
  // iOS Safari: touchstart dispara antes que mousedown para tap. Si lo dejamos
  // pasar, el browser intenta abrir su propio comportamiento. Bloqueamos.
  document.addEventListener('touchstart', (e) => {
    if (!isEditorialActive()) return;
    const target = e.target;
    if (isDateInput(target)) {
      e.preventDefault();
      target.focus();
      openPopover(target);
    }
  }, { passive: false });
  document.addEventListener('focusin', (e) => {
    if (!isEditorialActive()) return;
    if (isDateInput(e.target)) {
      setTimeout(() => openPopover(e.target), 0);
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && popoverEl && popoverEl.classList.contains('dp-editorial--open')) {
      closePopover();
    }
  });
  // Cerrar y desbloquear al cambiar de tema
  const themeObs = new MutationObserver(() => {
    if (!isEditorialActive()) {
      closePopover();
      unlockAllNativeDates();
    } else {
      lockAllNativeDates();
    }
  });
  themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  // Lock inicial + observar inputs nuevos (modales que se abren dinámicamente)
  function init() { lockAllNativeDates(); }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
  const domObs = new MutationObserver((muts) => {
    if (!isEditorialActive()) return;
    let hasNewInputs = false;
    for (const m of muts) {
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.matches?.('input[type="date"]') || node.querySelector?.('input[type="date"]')) {
          hasNewInputs = true;
          break;
        }
      }
      if (hasNewInputs) break;
    }
    if (hasNewInputs) lockAllNativeDates();
  });
  domObs.observe(document.body, { childList: true, subtree: true });
})();
