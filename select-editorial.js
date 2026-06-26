/**
 * select-editorial.js — Custom select dropdown para el tema "Editorial".
 * ---------------------------------------------------------------------
 * Los `<select>` nativos del browser renderizan opciones con tipografía
 * del sistema (no respeta la tipografía editorial Newsreader+Public Sans+
 * JetBrains Mono). Este componente reemplaza la apariencia del select
 * nativo y abre un popover propio en HTML/CSS estilizable.
 *
 * Mantiene el `<select>` nativo en el DOM (oculto via opacity:0) para que:
 *  - El `.value` siga siendo programable desde el resto del código.
 *  - Los eventos `change`/`input` se sigan emitiendo.
 *  - Formularios HTML válidos (submit, validación nativa).
 *  - Cero cambio en handlers existentes.
 *
 * Apariencia editorial:
 *  - Trigger: input fake con borde fino + chevron mono.
 *  - Popover: lista de opciones en serif+mono, hover con bg-tint,
 *    seleccionada con check dorado y border-left dorado interno.
 *
 * Auto-engancha a TODOS los `<select>` cuando `<html data-theme="editorial">`.
 * Excluye los multi-select y los con `data-no-editorial`.
 *
 * Idempotente. TZ-irrelevante.
 */
(function () {
  let openTrigger = null;
  let openPopover = null;

  function isEditorialActive() {
    return (document.documentElement.getAttribute('data-theme') || '').toLowerCase() === 'editorial';
  }

  function makeTrigger(selectEl) {
    if (selectEl.dataset.seEnhanced === '1') return;
    if (selectEl.multiple) return;
    if (selectEl.dataset.noEditorial === '1') return;
    selectEl.dataset.seEnhanced = '1';

    const wrap = document.createElement('span');
    wrap.className = 'se-wrap';
    selectEl.parentNode.insertBefore(wrap, selectEl);
    wrap.appendChild(selectEl);

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'se-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    if (selectEl.disabled) trigger.disabled = true;
    trigger.innerHTML = `
      <span class="se-trigger-label"></span>
      <svg class="se-trigger-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M6 9l6 6 6-6" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
      </svg>
    `;
    wrap.appendChild(trigger);
    refreshLabel(selectEl, trigger);

    trigger.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (selectEl.disabled) return;
      if (openTrigger === trigger) { closePopover(); return; }
      openPopoverFor(selectEl, trigger);
    });

    // Si el value cambia programáticamente desde otro JS, sincronizar label
    selectEl.addEventListener('change', () => refreshLabel(selectEl, trigger));
    // Re-sync periódicamente si las opciones se renderizan tarde.
    // 'disabled' incluido para que cambios programáticos (ej. modal Yo debo
    // togglea entre habilitado/deshabilitado según radio) actualicen el trigger.
    new MutationObserver(() => refreshLabel(selectEl, trigger))
      .observe(selectEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['value', 'selected', 'disabled'] });
  }

  function refreshLabel(selectEl, trigger) {
    const lblEl = trigger.querySelector('.se-trigger-label');
    if (!lblEl) return;
    const opt = selectEl.options[selectEl.selectedIndex];
    const txt = opt ? (opt.textContent || opt.value || '') : '';
    lblEl.textContent = txt.trim() || '—';
    lblEl.classList.toggle('se-trigger-label--placeholder', !opt || opt.value === '' || opt.value === '—');
    trigger.disabled = !!selectEl.disabled;
  }

  function openPopoverFor(selectEl, trigger) {
    closePopover();
    const pop = document.createElement('div');
    pop.className = 'se-popover';
    pop.setAttribute('role', 'listbox');

    // Render de opciones
    const opts = Array.from(selectEl.options);
    const html = opts.map((o, i) => {
      const sel = (i === selectEl.selectedIndex);
      const disabled = o.disabled;
      const label = o.textContent.trim() || o.value;
      return `<button type="button" class="se-option${sel ? ' se-option--selected' : ''}${disabled ? ' se-option--disabled' : ''}" role="option" data-idx="${i}"${disabled ? ' disabled' : ''} aria-selected="${sel}">
        <span class="se-option-check">${sel ? '✓' : ''}</span>
        <span class="se-option-text">${escapeHtml(label)}</span>
      </button>`;
    }).join('');
    pop.innerHTML = html || '<div class="se-empty">Sin opciones</div>';

    document.body.appendChild(pop);
    positionPopover(trigger, pop);
    requestAnimationFrame(() => pop.classList.add('se-popover--open'));

    pop.querySelectorAll('.se-option:not([disabled])').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.idx, 10);
        if (!Number.isNaN(idx)) {
          selectEl.selectedIndex = idx;
          selectEl.dispatchEvent(new Event('input', { bubbles: true }));
          selectEl.dispatchEvent(new Event('change', { bubbles: true }));
          refreshLabel(selectEl, trigger);
        }
        closePopover();
      });
    });

    openTrigger = trigger;
    openPopover = pop;
    trigger.setAttribute('aria-expanded', 'true');
  }

  function positionPopover(trigger, pop) {
    const rect = trigger.getBoundingClientRect();
    const popH = Math.min(pop.scrollHeight, 320);
    let top = rect.bottom + window.scrollY + 4;
    if (top + popH > window.scrollY + window.innerHeight - 8) {
      top = rect.top + window.scrollY - popH - 4;
    }
    let left = rect.left + window.scrollX;
    const popW = rect.width;
    pop.style.minWidth = popW + 'px';
    pop.style.top = top + 'px';
    pop.style.left = left + 'px';
  }

  function closePopover() {
    if (openPopover) {
      openPopover.classList.remove('se-popover--open');
      const p = openPopover;
      setTimeout(() => { try { p.remove(); } catch (e) {} }, 160);
      openPopover = null;
    }
    if (openTrigger) {
      openTrigger.setAttribute('aria-expanded', 'false');
      openTrigger = null;
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function enhanceAll() {
    if (!isEditorialActive()) return;
    document.querySelectorAll('select:not([data-se-enhanced])').forEach(makeTrigger);
  }

  function removeAll() {
    document.querySelectorAll('select[data-se-enhanced="1"]').forEach(sel => {
      const wrap = sel.closest('.se-wrap');
      if (wrap && wrap.parentNode) {
        wrap.parentNode.insertBefore(sel, wrap);
        wrap.remove();
      }
      delete sel.dataset.seEnhanced;
    });
  }

  // Listeners globales
  document.addEventListener('click', (e) => {
    if (!openPopover) return;
    if (openPopover.contains(e.target)) return;
    if (openTrigger && openTrigger.contains(e.target)) return;
    closePopover();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && openPopover) closePopover();
  });

  // Init + observar DOM para enganchar selects nuevos (modales dinámicos)
  function init() { enhanceAll(); }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
  const domObs = new MutationObserver((muts) => {
    if (!isEditorialActive()) return;
    let hasNew = false;
    for (const m of muts) {
      for (const node of m.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.matches?.('select') || node.querySelector?.('select')) {
          hasNew = true;
          break;
        }
      }
      if (hasNew) break;
    }
    if (hasNew) enhanceAll();
  });
  domObs.observe(document.body, { childList: true, subtree: true });

  // Reaccionar a cambios de tema
  new MutationObserver(() => {
    if (isEditorialActive()) enhanceAll();
    else { closePopover(); removeAll(); }
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
})();
