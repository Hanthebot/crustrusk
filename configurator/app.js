'use strict';

const STORAGE_KEY = 'crustrusk-config-v2';
const MAX_MATRIX_ROWS = CONFIG.board.matrixRows;
const ROW_COLORS = ['#3fb950', '#d29922', '#f0883e', '#f85149', '#a371f7', '#58a6ff', '#39c5cf'];
const STATE_FILL = {
  used: '#3fb950',
  reserved: '#6e7681',
  free: '#30363d',
  conflict: '#f85149',
  power: '#58a6ff',
};
const KEYCODES = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890'.split('').map((c) => 'KC_' + c);

let state = defaultState();
let filterText = '';
let toastTimer = null;
let suppressClick = false;
let paletteFilter = 'all';
const collapsedSections = new Set();

function defaultState() {
  return { columns: {}, peripheral: null, mirror: false, preset: null };
}

function $(selector, root = document) {
  return root.querySelector(selector);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function moduleById(id) {
  return MODULES.find((m) => m.id === id) || null;
}

function moduleKeys(m) {
  return m && m.keys ? m.keys.length : 0;
}

function moduleRows(m) {
  if (!m || !m.keys || !m.keys.length) return 0;
  return Math.max(...m.keys.map((k) => k.row)) + 1;
}

function moduleBounds(m) {
  const keys = m.keys || [];
  const xs = keys.map((k) => k.x);
  const ys = keys.map((k) => k.y);
  return {
    minX: Math.min(...xs, 0),
    maxX: Math.max(...xs, 0),
    minY: Math.min(...ys, 0),
    maxY: Math.max(...ys, 0),
  };
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function clampOffset(value) {
  const number = Number(value);
  return Math.min(3, Math.max(-3, Number.isFinite(number) ? number : 0));
}

/* ------------------------------------------------------------------------- */
/* State                                                                      */
/* ------------------------------------------------------------------------- */

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (e) {
    /* localStorage can be unavailable on file:// or in private mode */
  }
}

function sanitizeState(raw) {
  const next = defaultState();
  if (!raw || typeof raw !== 'object') return next;
  next.mirror = !!raw.mirror;
  next.preset = typeof raw.preset === 'string' ? raw.preset : null;

  const columns = raw.columns && typeof raw.columns === 'object' ? raw.columns : {};
  for (const c of CONFIG.board.columns) {
    const placed = columns[c.id];
    if (!placed || typeof placed !== 'object') continue;
    const v = moduleById(placed.v);
    if (!v || v.type === 'peripheral') continue;
    const conn = c.connectorOptions.includes(placed.conn) ? placed.conn : v.connector;
    if (!c.connectorOptions.includes(conn)) continue;
    next.columns[c.id] = {
      v: v.id,
      conn,
      mirror: placed.mirror === true,
      dx: clampOffset(placed.dx),
      dy: clampOffset(placed.dy),
    };
  }

  const per = raw.peripheral;
  if (per && typeof per === 'object') {
    const v = moduleById(per.v);
    if (v && v.type === 'peripheral') {
      const conn = CONFIG.board.peripheral.connectorOptions.includes(per.conn)
        ? per.conn
        : v.connector || CONFIG.board.peripheral.defaultConnector;
      next.peripheral = {
        v: v.id,
        conn,
        dx: clampOffset(per.dx),
        dy: clampOffset(per.dy),
      };
    }
  }

  if (next.preset && !PRESETS.some((p) => p.id === next.preset)) next.preset = null;
  return next;
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    state = sanitizeState(raw ? JSON.parse(raw) : null);
  } catch (e) {
    state = defaultState();
  }
}

/* ------------------------------------------------------------------------- */
/* Placement / pin checks                                                     */
/* ------------------------------------------------------------------------- */

function computePlacement() {
  const pinUse = {};
  const initPin = (pin) => {
    pinUse[pin.name] = {
      state: pin.kind === 'power' ? 'power' : 'free',
      role: '',
      note: '',
    };
  };
  CONFIG.controllerPins.left.forEach(initPin);
  CONFIG.controllerPins.right.forEach(initPin);
  CONFIG.controllerPins.bottom.forEach(initPin);

  const setPin = (name, pinState, role, note) => {
    if (!pinUse[name]) return;
    pinUse[name].state = pinState;
    pinUse[name].role = role;
    pinUse[name].note = note;
  };

  setPin(CONFIG.board.split.serialPin, 'reserved', 'SERIAL', 'TRRS split link');
  setPin(CONFIG.board.split.sidePin, 'reserved', 'SIDE', 'Side detect (JP1/JP2)');

  const conflicts = [];
  const warnings = [];
  const usedCols = [];
  let maxRowsUsed = 0;
  let maxColIdx = -1;

  for (const c of CONFIG.board.columns) {
    const placed = state.columns[c.id];
    if (!placed) continue;
    const v = moduleById(placed.v);
    if (!v) continue;
    const conn = CONFIG.connectors[placed.conn] || CONFIG.connectors[c.defaultConnector];
    const rows = moduleRows(v);
    const idx = parseInt(c.id.replace('col', ''), 10);
    maxColIdx = Math.max(maxColIdx, idx);
    maxRowsUsed = Math.max(maxRowsUsed, rows);

    const used = { c, v, conn, placed, rows, errors: [], warnings: [] };
    usedCols.push(used);

    if (rows > conn.rows) {
      const msg = `${c.label}: ${v.name} uses ${rows} matrix rows, but ${conn.label} carries ${conn.rows}.`;
      used.errors.push(msg);
      conflicts.push({ level: 'error', msg });
    }
    if (rows > MAX_MATRIX_ROWS) {
      const msg = `${c.label}: ${v.name} needs row ${rows - 1}, but the main board routes only ${MAX_MATRIX_ROWS} rows.`;
      used.errors.push(msg);
      conflicts.push({ level: 'error', msg });
    }
    if (v.connector !== placed.conn) {
      const msg = `${c.label}: ${v.name} uses an ${CONFIG.connectors[v.connector].short} connector; the slot is set to ${conn.short}.`;
      used.warnings.push(msg);
      warnings.push({ level: 'warn', msg });
    }
    if (v.connector === 'mc8' && !c.connectorOptions.includes('mc8')) {
      const msg = `${c.label}: ${v.name} needs MCEX0 (8-pin), which is only available on COL0.`;
      used.errors.push(msg);
      conflicts.push({ level: 'error', msg });
    }
    if (v.type === 'thumb' && c.id !== 'col0') {
      const msg = `${c.label}: ${v.name} is a thumb cluster; standard builds use COL0 for the thumb.`;
      used.warnings.push(msg);
      warnings.push({ level: 'warn', msg });
    }
    if (v.type !== 'thumb' && c.id === 'col0') {
      const msg = `${c.label}: this is the thumb connector; ${v.name} is a finger column.`;
      used.warnings.push(msg);
      warnings.push({ level: 'warn', msg });
    }

    setPin(c.pin, 'used', c.label, `${v.name} · ${conn.short}`);
  }

  for (let r = 0; r < maxRowsUsed; r++) {
    const row = CONFIG.board.rows[r];
    if (!row) break;
    setPin(row.pin, 'used', row.id, `matrix row ${r} in use`);
  }

  let peripheral = null;
  if (state.peripheral) {
    const v = moduleById(state.peripheral.v);
    if (v && v.type === 'peripheral') {
      const conn = CONFIG.connectors[state.peripheral.conn] || CONFIG.connectors[v.connector];
      peripheral = { v, conn, placed: state.peripheral };
      for (const busName of v.bus || []) {
        const bus = CONFIG.board.peripheral.bus.find((b) => b.name === busName);
        if (bus) setPin(bus.pin, 'used', bus.name, `${v.name} peripheral`);
      }
      if (conn.id === 'mpex8') {
        for (const extra of CONFIG.board.peripheral.extra) {
          setPin(extra.pin, 'used', extra.name, `MPEX8 extra (${extra.row})`);
        }
        if (maxRowsUsed > 5) {
          const msg = `MPEX8 exposes matrix rows 5/6 on the peripheral connector, but this build uses ${maxRowsUsed} rows. Use the 6-pin MP connector or a module with 5 rows or fewer.`;
          conflicts.push({ level: 'error', msg });
          for (const extra of CONFIG.board.peripheral.extra) {
            if (pinUse[extra.pin]) pinUse[extra.pin].state = 'conflict';
          }
        }
      }
      if (v.connector !== conn.id) {
        warnings.push({
          level: 'warn',
          msg: `${v.name} uses an ${CONFIG.connectors[v.connector].short} connector; the peripheral slot is set to ${conn.short}.`,
        });
      }
    }
  }

  const periphNeedsSCK = peripheral && (peripheral.v.bus || []).includes('SCK');
  if (state.columns.col7 && periphNeedsSCK) {
    conflicts.push({
      level: 'error',
      msg: `COL7 shares the SCK pin (GP2), and ${peripheral.v.name} needs SCK. Drop COL7 or use a peripheral that does not need SCK.`,
    });
    if (pinUse[CONFIG.board.columns[7].pin]) {
      pinUse[CONFIG.board.columns[7].pin].state = 'conflict';
    }
  }

  return { pinUse, conflicts, warnings, maxRowsUsed, maxColIdx, peripheral, usedCols };
}

/* ------------------------------------------------------------------------- */
/* Rendering helpers                                                          */
/* ------------------------------------------------------------------------- */

function renderKeys(container, m, opts = {}) {
  const unit = opts.unit || 22;
  const keySize = opts.keySize || Math.max(8, unit - 2);
  const pad = opts.pad !== undefined ? opts.pad : Math.round(unit / 2);
  container.innerHTML = '';
  container.classList.add('keymap');

  if (m.type === 'peripheral') {
    container.classList.add('periphmap');
    const knob = el('div', 'knob');
    knob.appendChild(el('span', '', 'EC11'));
    container.appendChild(knob);
    container.style.width = opts.mini ? '70px' : '88px';
    container.style.height = opts.mini ? '50px' : '64px';
    return;
  }

  const b = moduleBounds(m);
  const width = (b.maxX - b.minX + 1) * unit + pad * 2;
  const height = (b.maxY - b.minY + 1) * unit + pad * 2;
  container.style.width = width + 'px';
  container.style.height = height + 'px';

  for (const key of m.keys) {
    const x = opts.mirror ? b.maxX - key.x : key.x;
    const kc = el('div', 'kc');
    kc.style.width = kc.style.height = keySize + 'px';
    kc.style.left = ((x - b.minX) * unit + pad + unit / 2) + 'px';
    kc.style.top = ((key.y - b.minY) * unit + pad + unit / 2) + 'px';
    kc.style.setProperty('--row-color', ROW_COLORS[key.row % ROW_COLORS.length]);
    kc.dataset.row = key.row;
    if (opts.labels) kc.textContent = key.row;
    kc.title = `${m.name} · matrix row ${key.row}`;
    container.appendChild(kc);
  }
}

function renderModuleCard(m) {
  const card = el('div', 'module-card');
  card.draggable = true;
  card.dataset.vid = m.id;
  card.dataset.pcb = m.pcb || '';
  card.tabIndex = 0;
  card.setAttribute('role', 'button');
  card.setAttribute('aria-label', `${m.name}. Click to auto-place or drag to a connector.`);

  const top = el('div', 'module-top');
  top.appendChild(el('div', 'module-name', m.name));
  top.appendChild(el('span', 'badge', m.type === 'peripheral' ? 'peripheral' : `${moduleKeys(m)} keys`));

  const meta = el(
    'div',
    'module-meta',
    m.type === 'peripheral'
      ? `${CONFIG.connectors[m.connector].short} · ${(m.bus || []).join(' + ')}`
      : `${CONFIG.connectors[m.connector].short} · ${moduleRows(m)} matrix rows`
  );

  const preview = el('div', 'module-preview');
  renderKeys(preview, m, { unit: 11, keySize: 9, pad: 4, mini: true });

  const note = el('div', 'module-note', m.note || '');

  card.append(top, meta, preview, note);
  card.title = `${m.pcb || m.name}\nClick to auto-place, or drag onto a connector`;

  card.addEventListener('dragstart', (e) => {
    card.classList.add('dragging');
    e.dataTransfer.setData('text/plain', m.id);
    e.dataTransfer.setData('application/x-crustrusk-module', m.id);
    e.dataTransfer.effectAllowed = 'copy';
  });
  card.addEventListener('dragend', () => card.classList.remove('dragging'));
  card.addEventListener('click', () => {
    if (suppressClick) {
      suppressClick = false;
      return;
    }
    autoPlace(m);
  });
  card.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      autoPlace(m);
    }
  });
  return card;
}

function renderPalette() {
  const palette = $('#palette');
  const scrollTop = palette ? palette.scrollTop : 0;
  const root = $('#paletteSections');
  root.innerHTML = '';
  const sections = [
    {
      key: 'column',
      title: 'Columns',
      note: 'Vertical finger columns',
      match: (m) => m.type === 'column' && !m.id.startsWith('asym-'),
    },
    {
      key: 'asym',
      title: 'Asym columns',
      note: 'Asymmetric pinky / inner columns',
      match: (m) => m.type === 'column' && m.id.startsWith('asym-'),
    },
    {
      key: 'thumb',
      title: 'Thumbs',
      note: 'Thumb clusters — left-hand orientation by default',
      match: (m) => m.type === 'thumb',
    },
    {
      key: 'peripheral',
      title: 'Peripherals',
      note: 'Knobs and add-ons',
      match: (m) => m.type === 'peripheral',
    },
  ];
  const needle = filterText.toLowerCase();
  const activeFilter = needle ? 'all' : paletteFilter;
  let shown = 0;

  for (const section of sections) {
    if (activeFilter !== 'all' && section.key !== activeFilter) continue;
    const modules = MODULES.filter((m) => {
      if (!section.match(m)) return false;
      if (!needle) return true;
      return `${m.id} ${m.name} ${m.note || ''}`.toLowerCase().includes(needle);
    });
    if (!modules.length) continue;
    shown += modules.length;

    const collapsed = collapsedSections.has(section.key);
    const wrap = el('section', 'palette-section' + (collapsed ? ' collapsed' : ''));

    const head = el('button', 'section-head');
    head.type = 'button';
    head.setAttribute('aria-expanded', String(!collapsed));
    head.innerHTML = `<span class="chevron">${collapsed ? '▸' : '▾'}</span><span class="section-title">${escapeHtml(section.title)}</span><span class="section-count">${modules.length}</span>`;
    head.addEventListener('click', () => {
      if (collapsedSections.has(section.key)) collapsedSections.delete(section.key);
      else collapsedSections.add(section.key);
      renderPalette();
    });
    wrap.appendChild(head);

    if (!collapsed) {
      wrap.appendChild(el('p', 'section-note', section.note));
      const grid = el('div', 'module-grid');
      modules.forEach((m) => grid.appendChild(renderModuleCard(m)));
      wrap.appendChild(grid);
    }
    root.appendChild(wrap);
  }

  document.querySelectorAll('#paletteTabs .palette-tab').forEach((tab) => {
    const on = tab.dataset.filter === paletteFilter;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', String(on));
  });

  $('#paletteCount').textContent = `${shown} shown`;
  if (!shown) {
    root.innerHTML = needle
      ? `<p class="empty-note">No modules match “${escapeHtml(filterText)}”.</p>`
      : '<p class="empty-note">No modules in this category.</p>';
  }
  if (palette) palette.scrollTop = scrollTop;
}

function refreshVialPreview() {
  const placement = computePlacement();
  renderVialLayout(placement);
  renderExport(placement);
}

function setModuleOffset(target, key, value) {
  const next = clampOffset(value);
  target[key] = next;
  state.preset = null;
  const presetSelect = $('#presetSelect');
  if (presetSelect) presetSelect.value = 'custom';
  persist();
  refreshVialPreview();
  return next;
}

function createOffsetControls(target, moduleName) {
  const wrap = el('div', 'offset-row');
  wrap.title = 'Preview displacement in key units';
  wrap.setAttribute('role', 'group');
  wrap.setAttribute('aria-label', `Preview offset for ${moduleName}`);

  const makeRow = (axis, key) => {
    const row = el('div', 'offset-control');
    row.appendChild(el('span', 'offset-axis', axis));

    const minus = el('button', 'offset-step', '−');
    minus.type = 'button';
    minus.title = `Decrease ${axis} offset`;
    minus.setAttribute('aria-label', `Decrease ${axis} preview offset for ${moduleName}`);

    const input = document.createElement('input');
    input.type = 'number';
    input.className = 'offset-input';
    input.step = '0.25';
    input.min = '-3';
    input.max = '3';
    input.value = String(Number(target[key] || 0));
    input.title = `${axis} preview offset for ${moduleName}`;
    input.setAttribute('aria-label', `${axis} preview offset for ${moduleName}`);

    const plus = el('button', 'offset-step', '+');
    plus.type = 'button';
    plus.title = `Increase ${axis} offset`;
    plus.setAttribute('aria-label', `Increase ${axis} preview offset for ${moduleName}`);

    minus.addEventListener('click', (e) => {
      e.stopPropagation();
      input.value = String(setModuleOffset(target, key, (target[key] || 0) - 0.25));
    });
    plus.addEventListener('click', (e) => {
      e.stopPropagation();
      input.value = String(setModuleOffset(target, key, (target[key] || 0) + 0.25));
    });
    input.addEventListener('change', () => {
      input.value = String(setModuleOffset(target, key, input.value));
    });

    row.append(minus, input, plus);
    return row;
  };

  wrap.append(makeRow('X', 'dx'), makeRow('Y', 'dy'));
  return wrap;
}

function renderSlotColumn(c, opts) {
  const { mirror, placement } = opts;
  const used = placement.usedCols.find((u) => u.c.id === c.id);
  const placed = state.columns[c.id];
  const v = placed ? moduleById(placed.v) : null;

  const wrap = el('div', 'slot-wrap');
  const slot = el('div', 'slot');
  slot.dataset.slot = c.id;
  slot.dataset.kind = 'column';
  if (used && used.errors.length) slot.classList.add('has-error');
  if (used && used.warnings.length) slot.classList.add('has-warning');

  const head = el('div', 'slot-head');
  head.appendChild(el('span', 'slot-ref', c.label));
  if (c.role) head.appendChild(el('span', 'slot-role', c.role));
  head.appendChild(el('span', 'slot-pin', c.pin));
  slot.appendChild(head);

  if (placed && v) {
    const conn = CONFIG.connectors[placed.conn] || CONFIG.connectors[c.defaultConnector];
    slot.classList.add('filled');
    if (placed.mirror) slot.classList.add('mirrored');
    if (c.role === 'thumb') slot.classList.add('thumb-slot');
    slot.dataset.module = v.id;

    const body = el('div', 'slot-body');
    body.appendChild(el('div', 'slot-module-name', v.name));
    body.appendChild(
      el(
        'div',
        'slot-module-meta',
        `${moduleKeys(v)} keys · ${moduleRows(v)} rows · ${conn.short}${placed.mirror ? ' · mirrored' : ''}`
      )
    );

    const keyWrap = el('div', 'slot-keymap');
    renderKeys(keyWrap, v, {
      unit: 22,
      keySize: 20,
      pad: 8,
      labels: true,
      mirror: !!placed.mirror,
    });
    body.appendChild(keyWrap);

    body.appendChild(createOffsetControls(placed, v.name));

    if (used && (used.errors.length || used.warnings.length)) {
      const issue = el('div', 'slot-issue', used.errors[0] || used.warnings[0]);
      issue.title = [...used.errors, ...used.warnings].join('\n');
      body.appendChild(issue);
    }

    const actions = el('div', 'slot-actions');
    if (c.connectorOptions.length > 1) {
      const select = el('div', 'connector-select');
      c.connectorOptions.forEach((opt) => {
        const connector = CONFIG.connectors[opt];
        const btn = el('button', 'connector-btn', connector.short);
        btn.type = 'button';
        btn.classList.toggle('on', placed.conn === opt);
        btn.disabled = moduleRows(v) > connector.rows;
        btn.title = `${connector.label} · up to ${connector.rows} rows`;
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          state.columns[c.id].conn = opt;
          state.preset = null;
          persist();
          renderAll();
        });
        select.appendChild(btn);
      });
      actions.appendChild(select);
    } else {
      actions.appendChild(el('div', 'connector-static', conn.short));
    }

    const canMirror = v.type === 'thumb' || v.id.startsWith('asym-');
    if (canMirror) {
      const mirrorBtn = el('button', 'mirror-btn' + (placed.mirror ? ' on' : ''), '⇋');
      mirrorBtn.type = 'button';
      mirrorBtn.title = placed.mirror
        ? 'Mirrored orientation — click for left-hand orientation'
        : 'Left-hand orientation — click to mirror';
      mirrorBtn.setAttribute('aria-pressed', String(!!placed.mirror));
      mirrorBtn.setAttribute(
        'aria-label',
        placed.mirror ? `Unmirror ${v.name}` : `Mirror ${v.name}`
      );
      mirrorBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.columns[c.id].mirror = !state.columns[c.id].mirror;
        state.preset = null;
        persist();
        renderAll();
      });
      actions.appendChild(mirrorBtn);
    }

    const remove = el('button', 'remove', '×');
    remove.type = 'button';
    remove.title = `Remove ${v.name} from ${c.label}`;
    remove.setAttribute('aria-label', `Remove ${v.name} from ${c.label}`);
    remove.addEventListener('click', (e) => {
      e.stopPropagation();
      delete state.columns[c.id];
      state.preset = null;
      persist();
      renderAll();
    });
    actions.appendChild(remove);
    body.appendChild(actions);
    slot.appendChild(body);
  } else {
    slot.classList.add('empty');
    const empty = el('div', 'slot-empty');
    empty.appendChild(el('span', 'plus', '+'));
    empty.appendChild(el('span', 'slot-empty-label', 'Drop module'));
    empty.appendChild(
      el(
        'span',
        'slot-empty-options',
        c.connectorOptions.map((id) => CONFIG.connectors[id].short).join(' / ')
      )
    );
    slot.appendChild(empty);
  }

  slot.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    slot.classList.add('drag-over');
  });
  slot.addEventListener('dragleave', () => slot.classList.remove('drag-over'));
  slot.addEventListener('drop', (e) => {
    e.preventDefault();
    slot.classList.remove('drag-over');
    const vid = e.dataTransfer.getData('application/x-crustrusk-module') || e.dataTransfer.getData('text/plain');
    if (vid) placeColumn(c.id, vid);
  });

  wrap.appendChild(slot);
  return wrap;
}

function renderHalf(label, columns, mirror, placement) {
  const block = el('div', 'half-block' + (mirror ? ' mirrored' : ''));
  const head = el('div', 'half-head');
  head.appendChild(el('span', 'half-label', label));
  head.appendChild(el('span', 'half-note', mirror ? 'same modules, opposite hand' : 'configure this side'));
  const row = el('div', 'slot-row');
  columns.forEach((c) => row.appendChild(renderSlotColumn(c, { mirror, placement })));
  block.append(head, row);
  return block;
}

function renderMirrorPreview() {
  const block = el('div', 'mirror-preview');
  const head = el('div', 'half-head');
  head.appendChild(el('span', 'half-label', 'Right half'));
  head.appendChild(el('span', 'half-note', 'mirror preview · same modules, opposite hand'));
  block.appendChild(head);

  const row = el('div', 'mirror-row');
  // Right half reads thumb (COL0) -> inner (COL1) -> outer (COL7).
  CONFIG.board.columns.forEach((c) => {
    const placed = state.columns[c.id];
    const v = placed ? moduleById(placed.v) : null;
    const card = el('div', 'mirror-card' + (v ? ' filled' : ' empty'));
    card.appendChild(el('div', 'mirror-ref', c.label));
    if (v) {
      const keyWrap = el('div', 'mirror-keymap');
      renderKeys(keyWrap, v, { unit: 14, keySize: 12, pad: 4, mirror: !placed.mirror });
      card.appendChild(keyWrap);
      card.appendChild(el('div', 'mirror-name', v.name));
    } else {
      card.appendChild(el('div', 'mirror-empty', 'empty'));
    }
    row.appendChild(card);
  });
  block.appendChild(row);
  return block;
}

function renderPeripheralZone(placement) {
  const block = el('div', 'peripheral-block');
  const head = el('div', 'peripheral-head');
  const title = el('div', '');
  title.appendChild(el('span', 'half-label', 'Peripheral'));
  title.appendChild(
    el('span', 'half-note', 'MP1 / MPEX1 · SDA GP0 · SCL GP1 · SCK GP2 · MOSI GP3')
  );
  head.appendChild(title);
  block.appendChild(head);

  const slot = el('div', 'slot peripheral-slot');
  slot.dataset.slot = 'peripheral';
  slot.dataset.kind = 'peripheral';
  const placed = state.peripheral;
  const v = placed ? moduleById(placed.v) : null;

  if (placed && v) {
    const conn = CONFIG.connectors[placed.conn] || CONFIG.connectors[v.connector];
    slot.classList.add('filled');
    slot.dataset.module = v.id;
    const body = el('div', 'peripheral-body');

    const keyWrap = el('div', 'peripheral-keymap');
    renderKeys(keyWrap, v, { unit: 22, keySize: 20, pad: 8 });
    body.appendChild(keyWrap);

    const info = el('div', 'peripheral-info');
    info.appendChild(el('div', 'slot-module-name', v.name));
    info.appendChild(el('div', 'slot-module-meta', `${conn.short} · ${(v.bus || []).join(' + ')}`));
    const buses = el('div', 'bus-row');
    (v.bus || []).forEach((name) => buses.appendChild(el('span', 'bus-chip', name)));
    info.appendChild(buses);

    if (placement.peripheral && placement.peripheral.conn.id === 'mpex8' && placement.maxRowsUsed > 5) {
      info.appendChild(el('div', 'slot-issue', 'MPEX8 rows 5/6 conflict with this build.'));
    }

    const actions = el('div', 'peripheral-actions');
    const select = el('div', 'connector-select');
    CONFIG.board.peripheral.connectorOptions.forEach((opt) => {
      const connector = CONFIG.connectors[opt];
      const btn = el('button', 'connector-btn', connector.short);
      btn.type = 'button';
      btn.classList.toggle('on', placed.conn === opt);
      btn.title = `${connector.label}`;
      btn.addEventListener('click', () => {
        state.peripheral.conn = opt;
        state.preset = null;
        persist();
        renderAll();
      });
      select.appendChild(btn);
    });
    actions.appendChild(select);

    const remove = el('button', 'remove', '×');
    remove.type = 'button';
    remove.title = `Remove ${v.name}`;
    remove.setAttribute('aria-label', `Remove ${v.name}`);
    remove.addEventListener('click', () => {
      state.peripheral = null;
      state.preset = null;
      persist();
      renderAll();
    });
    actions.appendChild(remove);
    info.appendChild(actions);

    info.appendChild(createOffsetControls(state.peripheral, v.name));

    body.appendChild(info);
    slot.appendChild(body);
  } else {
    slot.classList.add('empty');
    const empty = el('div', 'peripheral-empty');
    empty.appendChild(el('span', 'plus', '+'));
    empty.appendChild(el('span', 'slot-empty-label', 'Drop a peripheral'));
    empty.appendChild(el('span', 'slot-empty-options', 'MP6 / MPEX8 · EC11 encoder'));
    slot.appendChild(empty);
  }

  slot.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    slot.classList.add('drag-over');
  });
  slot.addEventListener('dragleave', () => slot.classList.remove('drag-over'));
  slot.addEventListener('drop', (e) => {
    e.preventDefault();
    slot.classList.remove('drag-over');
    const vid = e.dataTransfer.getData('application/x-crustrusk-module') || e.dataTransfer.getData('text/plain');
    const m = moduleById(vid);
    if (!m) return;
    if (m.type !== 'peripheral') {
      flashToast('The peripheral connector takes peripherals (for example the EC11 knob).', 'error');
      return;
    }
    placePeripheral(vid);
  });

  block.appendChild(slot);
  return block;
}

function renderBoard(placement) {
  const canvas = $('#boardCanvas');
  canvas.innerHTML = '';

  const halves = el('div', 'halves');
  // Left half reads outer column (COL7) -> inner column (COL1) -> thumb (COL0).
  halves.appendChild(renderHalf('Left half', [...CONFIG.board.columns].reverse(), false, placement));
  canvas.appendChild(halves);
  if (state.mirror) canvas.appendChild(renderMirrorPreview());
  canvas.appendChild(renderPeripheralZone(placement));

  const tips = el('div', 'board-tips');
  tips.innerHTML = `
    <div><strong>Connectors</strong> Each module uses one COLx connector. Thumb clusters can share any free COLx.</div>
    <div><strong>Split</strong> Configure one side — the other half mirrors it. Enable “Mirror preview” to check the pair.</div>
    <div><strong>Firmware</strong> Open the Export tab for QMK <code>config.h</code>, <code>info.json</code>, Vial and a starter keymap.</div>`;
  canvas.appendChild(tips);

  const nKeys = placement.usedCols.reduce((sum, u) => sum + moduleKeys(u.v), 0);
  const chips = [
    `${placement.usedCols.length} / ${CONFIG.board.columns.length} connectors`,
    `${nKeys} keys/side`,
    placement.maxRowsUsed ? `${placement.maxRowsUsed} matrix rows` : 'no rows',
  ];
  if (placement.peripheral) chips.push('EC11 knob');
  $('#boardSummary').innerHTML = chips.map((chip) => `<span class="chip">${escapeHtml(chip)}</span>`).join('');
}

/* ------------------------------------------------------------------------- */
/* Pin diagram                                                               */
/* ------------------------------------------------------------------------- */

function pinFill(pin) {
  return STATE_FILL[pin.state] || STATE_FILL.free;
}

function pinTextColor(pinState) {
  if (pinState === 'conflict') return '#ffb3ad';
  if (pinState === 'reserved') return '#c9d1d9';
  return '#c9d1d9';
}

function buildPinSvg(pinUse) {
  const parts = [];
  const L = CONFIG.controllerPins.left;
  const R = CONFIG.controllerPins.right;
  const B = CONFIG.controllerPins.bottom;
  const bodyX = 60;
  const bodyY = 30;
  const bodyW = 140;
  const bodyH = 240;

  parts.push('<svg id="pinSvg" viewBox="0 0 260 344" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="RP2040-Zero pin map">');
  parts.push(`<rect x="${bodyX}" y="${bodyY}" width="${bodyW}" height="${bodyH}" rx="12" fill="#0d1117" stroke="#30363d" stroke-width="2"/>`);
  parts.push('<text x="130" y="18" text-anchor="middle" fill="#8b98ab" font-size="9" font-family="ui-monospace, monospace" letter-spacing="1">RP2040-ZERO</text>');
  parts.push('<rect x="105" y="316" width="50" height="14" rx="4" fill="#1c2230" stroke="#30363d" stroke-width="2"/>');
  parts.push('<rect x="113" y="321" width="34" height="4" rx="2" fill="#3a465c"/>');
  parts.push('<text x="130" y="340" text-anchor="middle" fill="#8b98ab" font-size="8" font-family="ui-monospace, monospace">USB-C</text>');

  const drawPin = (pin, cx, cy, nameX, nameAnchor, roleX, roleAnchor, nameY, roleY) => {
    const pu = pinUse[pin.name] || { state: 'free', role: '', note: '' };
    const dashed = pu.state === 'reserved' ? ' stroke-dasharray="3 2"' : '';
    const cls = pu.state === 'conflict' ? 'pin conflict' : 'pin';
    parts.push(`<circle class="${cls}" cx="${cx}" cy="${cy}" r="8" fill="${pinFill(pu)}" stroke="#0d1117" stroke-width="1.5"${dashed}><title>${escapeHtml(pin.name)} — ${escapeHtml(pu.role || pu.state)}${pu.note ? ' — ' + escapeHtml(pu.note) : ''}</title></circle>`);
    parts.push(`<text x="${nameX}" y="${nameY}" text-anchor="${nameAnchor}" fill="${pinTextColor(pu.state)}" font-size="8" font-family="ui-monospace, monospace">${escapeHtml(pin.name)}</text>`);
    if (pu.role) {
      parts.push(`<text x="${roleX}" y="${roleY}" text-anchor="${roleAnchor}" fill="#8b98ab" font-size="7" font-family="ui-monospace, monospace">${escapeHtml(pu.role)}</text>`);
    }
  };

  L.forEach((pin, i) => {
    const y = 46 + i * 23;
    drawPin(pin, bodyX, y, bodyX - 12, 'end', bodyX + 12, 'start', y + 3, y + 3);
  });
  R.forEach((pin, i) => {
    const y = 46 + i * 23;
    drawPin(pin, bodyX + bodyW, y, bodyX + bodyW + 12, 'start', bodyX + bodyW - 12, 'end', y + 3, y + 3);
  });
  B.forEach((pin, i) => {
    const x = 80 + i * 22;
    drawPin(pin, x, 286, x, 'middle', x, 'middle', 304, 276);
  });

  parts.push('</svg>');
  return parts.join('');
}

function buildPinLegend() {
  return `<div id="pinLegend">
    <span class="legend-chip"><i style="background:#3fb950"></i> used</span>
    <span class="legend-chip"><i style="background:#6e7681"></i> reserved</span>
    <span class="legend-chip"><i style="background:#30363d"></i> free</span>
    <span class="legend-chip"><i style="background:#f85149"></i> conflict</span>
    <span class="legend-chip"><i style="background:#58a6ff"></i> power</span>
  </div>`;
}

function buildPinUseList(pinUse) {
  const entries = Object.entries(pinUse);
  const active = entries.filter(([, pu]) => pu.state !== 'free');
  const free = entries.filter(([, pu]) => pu.state === 'free');
  const rows = active
    .map(
      ([name, pu]) => `<div class="pin-row"><span class="pin-dot ${pu.state}"></span><span class="pinname">${escapeHtml(name)}</span><span class="pinrole">${escapeHtml(pu.role || pu.state)}</span><span class="pinnote">${escapeHtml(pu.note || '')}</span></div>`
    )
    .join('');

  const freeList = free.map(([name]) => `<span class="free-pin">${escapeHtml(name)}</span>`).join('');
  return `<div class="pin-use-list">
    <div class="pin-use-head"><span>${active.length} pins in use</span><span>${free.length} free</span></div>
    ${rows || '<div class="pin-empty">No pins assigned yet.</div>'}
    <details class="free-details">
      <summary>Free pins (${free.length})</summary>
      <div class="free-pins">${freeList}</div>
    </details>
  </div>`;
}

function renderPinMap(placement) {
  $('#panel-pins').innerHTML = buildPinSvg(placement.pinUse) + buildPinLegend() + buildPinUseList(placement.pinUse);
}

/* ------------------------------------------------------------------------- */
/* Status                                                                    */
/* ------------------------------------------------------------------------- */

function renderStatus(placement) {
  const root = $('#panel-status');
  root.innerHTML = '';
  const nKeys = placement.usedCols.reduce((sum, u) => sum + moduleKeys(u.v), 0);

  const summary = el('div', 'status-summary');
  const summaryRows = [
    ['Connectors', `${placement.usedCols.length} / ${CONFIG.board.columns.length}`],
    ['Keys per side', String(nKeys)],
    ['Matrix rows', placement.maxRowsUsed ? `0–${placement.maxRowsUsed - 1}` : 'none'],
    ['Peripheral', placement.peripheral ? placement.peripheral.v.name : 'none'],
    ['Controller', CONFIG.board.controller],
  ];
  summaryRows.forEach(([label, value]) => {
    const row = el('div', 'summary-row');
    row.appendChild(el('span', '', label));
    row.appendChild(el('strong', '', value));
    summary.appendChild(row);
  });
  root.appendChild(summary);

  const list = el('div', 'status-list');
  const checks = [];
  if (!placement.usedCols.length && !placement.peripheral) {
    checks.push({ level: 'info', msg: 'Nothing placed yet. Drag modules from the palette onto the connectors.' });
  } else {
    checks.push({
      level: 'ok',
      msg: `${placement.usedCols.length} connector${placement.usedCols.length === 1 ? '' : 's'}, ${nKeys} keys per side, ${placement.maxRowsUsed} matrix row${placement.maxRowsUsed === 1 ? '' : 's'}.`,
    });
    if (placement.peripheral) {
      checks.push({
        level: 'ok',
        msg: `Peripheral: ${placement.peripheral.v.name} on ${placement.peripheral.conn.short}.`,
      });
    }
    if (!placement.conflicts.length) {
      checks.push({ level: 'ok', msg: 'No pin conflicts detected.' });
    }
  }

  placement.warnings.forEach((w) => checks.push(w));
  placement.conflicts.forEach((c) => checks.push(c));

  if (placement.maxRowsUsed && placement.maxRowsUsed < MAX_MATRIX_ROWS) {
    checks.push({
      level: 'info',
      msg: `Matrix rows ${placement.maxRowsUsed}–${MAX_MATRIX_ROWS - 1} are free.`,
    });
  }
  if (placement.peripheral && placement.peripheral.conn.id === 'mpex8' && placement.maxRowsUsed <= 5) {
    checks.push({ level: 'info', msg: 'MPEX8 exposes ROW5/ROW6; both are free in this build.' });
  }
  if (state.columns.col7 && !placement.peripheral) {
    checks.push({ level: 'info', msg: 'COL7 shares SCK (GP2); no SCK peripheral is configured.' });
  }

  const usedIdx = placement.usedCols
    .map((u) => parseInt(u.c.id.replace('col', ''), 10))
    .sort((a, b) => a - b);
  if (usedIdx.length) {
    const gaps = [];
    for (let i = usedIdx[0]; i <= usedIdx[usedIdx.length - 1]; i++) {
      if (!usedIdx.includes(i)) gaps.push(i);
    }
    if (gaps.length) {
      checks.push({
        level: 'warn',
        msg: `Firmware still reserves matrix columns for unused connector${gaps.length === 1 ? '' : 's'} COL${gaps.join(', COL')}.`,
      });
    }
  }

  checks.forEach((check) => {
    const item = el('div', 'status-item ' + check.level);
    item.appendChild(el('span', 'status-icon', check.level === 'ok' ? '✓' : check.level === 'warn' ? '!' : check.level === 'error' ? '×' : 'i'));
    item.appendChild(el('span', '', check.msg));
    list.appendChild(item);
  });
  root.appendChild(list);
}

/* ------------------------------------------------------------------------- */
/* Vial layout preview                                                       */
/* ------------------------------------------------------------------------- */

function renderVialPreviewInto(container, p) {
  container.innerHTML = '';
  const keymap = buildVialKeymap(p);

  if (!keymap.length) {
    const empty = el('div', 'export-empty');
    empty.appendChild(el('h3', '', 'No layout yet'));
    empty.appendChild(el('p', '', 'Place a module to preview the Vial layout.'));
    container.appendChild(empty);
    return;
  }

  const xs = keymap.map((k) => k[2]);
  const ys = keymap.map((k) => k[3]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const unit = 32;
  const keySize = unit - 1;
  const pad = 18;
  const width = (maxX - minX) * unit + unit + pad * 2;
  const height = (maxY - minY) * unit + unit + pad * 2;

  const parts = [];
  parts.push(`<svg class="vial-svg" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Vial layout preview">`);
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" rx="10" fill="#090d14"/>`);
  if (p.peripheral) {
    const dx = (p.peripheral.placed.dx || 0) * unit;
    const dy = (p.peripheral.placed.dy || 0) * unit;
    const knobX = Math.max(12, Math.min(width - 12, width - pad - 8 + dx));
    const knobY = Math.max(12, Math.min(height - 12, 10 + dy));
    parts.push(
      `<g><circle cx="${knobX}" cy="${knobY}" r="8" fill="#0f1722" stroke="#39c5cf" stroke-width="2"/>` +
        `<text x="${knobX}" y="${knobY + 2.5}" text-anchor="middle" fill="#39c5cf" font-size="6.5" font-family="ui-monospace, monospace">ENC</text></g>`
    );
  }
  keymap.forEach(([row, col, x, y]) => {
    const cx = pad + (x - minX) * unit + unit / 2;
    const cy = pad + (y - minY) * unit + unit / 2;
    const color = ROW_COLORS[row % ROW_COLORS.length];
    parts.push(
      `<g><rect x="${cx - keySize / 2}" y="${cy - keySize / 2}" width="${keySize}" height="${keySize}" rx="5" fill="#1a2332" stroke="${color}" stroke-width="1.5"/>` +
        `<text x="${cx}" y="${cy + 3}" text-anchor="middle" fill="${color}" font-size="9" font-family="ui-monospace, monospace">${row},${col}</text></g>`
    );
  });
  parts.push('</svg>');

  const summary = el('div', 'vial-summary');
  summary.innerHTML = [
    `<span class="chip">${keymap.length} keys</span>`,
    `<span class="chip">${new Set(keymap.map((k) => k[1])).size} matrix cols</span>`,
    `<span class="chip">${Math.max(...keymap.map((k) => k[0])) + 1} matrix rows</span>`,
  ].join('');
  container.appendChild(summary);

  const preview = el('div', 'vial-preview');
  preview.innerHTML = parts.join('');
  container.appendChild(preview);

  const legend = el('div', 'vial-legend');
  legend.innerHTML =
    '<span>Each key is labelled <code>row,col</code>.</span>' +
    '<span>Preview shows the left half; exported <code>vial.json</code> includes both halves.</span>' +
    '<span>Mirrored modules are flipped in this preview.</span>' +
    (p.peripheral ? '<span><code>ENC</code> is the rotary encoder; it is not a matrix key.</span>' : '');
  container.appendChild(legend);
}

function renderVialLayout(p) {
  const root = $('#panel-layout');
  if (!root) return;
  root.innerHTML = '';

  const note = el(
    'p',
    'layout-note',
    'Use the X/Y boxes on each board slot to nudge that module in this preview. Values are in key units and are saved with the build.'
  );
  root.appendChild(note);

  const area = el('div', 'vial-preview-area');
  root.appendChild(area);
  renderVialPreviewInto(area, p);
}

/* ------------------------------------------------------------------------- */
/* Firmware export                                                           */
/* ------------------------------------------------------------------------- */

function generatedColumnCount(p) {
  return Math.max(p.maxColIdx + 1, 1);
}

function genRootConfigH() {
  return `// Crustrusk — keyboard-level overrides.
// Matrix, split, USB and layout data live in keyboard.json.
#pragma once
`;
}

function genRootRulesMk() {
  return `BOOTMAGIC_ENABLE = no
MOUSEKEY_ENABLE = yes
EXTRAKEY_ENABLE = yes
CONSOLE_ENABLE = no
COMMAND_ENABLE = no
NKRO_ENABLE = yes
BACKLIGHT_ENABLE = no
RGBLIGHT_ENABLE = no
WERROR = no
LTO_ENABLE = yes
`;
}

function genVialConfigH() {
  return `#pragma once

#define VIAL_KEYBOARD_UID {0x53, 0x48, 0x4B, 0x33, 0x52, 0x32, 0x00, 0x00}
#define VIAL_UNLOCK_COMBO_ROWS { 0, 1 }
#define VIAL_UNLOCK_COMBO_COLS { 0, 1 }

#define DYNAMIC_KEYMAP_LAYER_COUNT 8
`;
}

function genVialRulesMk() {
  return `VIA_ENABLE = yes
VIAL_ENABLE = yes
VIAL_INSECURE = yes
`;
}

function buildVialKeymap(p) {
  const n = generatedColumnCount(p);
  const columns = CONFIG.board.columns.slice(0, n);
  const alpha = [];
  const thumbs = [];

  columns.forEach((c, ci) => {
    const placed = state.columns[c.id];
    const v = placed ? moduleById(placed.v) : null;
    if (!v || v.type === 'peripheral') return;
    const entry = { c, ci, v, placed };
    if (v.type === 'thumb') thumbs.push(entry);
    else alpha.push(entry);
  });

  const keymap = [];
  const seen = new Set();
  let xOffset = 0;
  let alphaMinX = Infinity;
  let alphaMaxX = -Infinity;
  let alphaBottomY = 0;

  // Alpha columns read outer -> inner (COL7 -> COL1) on a left half.
  [...alpha]
    .sort((a, b) => b.ci - a.ci)
    .forEach(({ ci, v, placed }) => {
      const bounds = moduleBounds(v);
      const width = Math.max(1, bounds.maxX - bounds.minX + 1);
      v.keys.forEach((key) => {
        const id = `${key.row}:${ci}`;
        if (seen.has(id)) return;
        seen.add(id);
        const keyX = placed.mirror ? bounds.maxX - key.x : key.x;
        const x = round2(xOffset + (keyX - bounds.minX) + (placed.dx || 0));
        const y = round2(key.y - bounds.minY + (placed.dy || 0));
        keymap.push([key.row, ci, x, y]);
        alphaMinX = Math.min(alphaMinX, x);
        alphaMaxX = Math.max(alphaMaxX, x);
        alphaBottomY = Math.max(alphaBottomY, y);
      });
      xOffset += width;
    });

  // Default rule: the second thumb key sits on the innermost alpha column.
  // For a 3-key thumb that is the middle key; for a 2-key thumb it is the
  // inner key. The layout sliders can then displace the whole cluster.
  const alphaInnermostX = alpha.length ? alphaMaxX : null;
  const thumbTopY = alpha.length ? alphaBottomY + 1 : 0;
  let extraThumbShift = 0;

  thumbs.forEach(({ ci, v, placed }) => {
    const bounds = moduleBounds(v);
    const spanX = Math.max(1, bounds.maxX - bounds.minX + 1);
    const visualKeys = v.keys
      .map((key) => ({
        key,
        vx: placed.mirror ? bounds.maxX - key.x : key.x,
      }))
      .sort((a, b) => a.vx - b.vx);
    const anchor = visualKeys[1] || visualKeys[0];
    const anchorX = anchor ? anchor.vx : 0;
    const offset =
      (alphaInnermostX === null ? 0 : alphaInnermostX - anchorX) +
      (placed.dx || 0) +
      extraThumbShift;

    v.keys.forEach((key) => {
      const id = `${key.row}:${ci}`;
      if (seen.has(id)) return;
      seen.add(id);
      const keyX = placed.mirror ? bounds.maxX - key.x : key.x;
      keymap.push([
        key.row,
        ci,
        round2(offset + (keyX - bounds.minX)),
        round2(thumbTopY + (placed.dy || 0) + (key.y - bounds.minY)),
      ]);
    });

    extraThumbShift -= spanX;
  });

  keymap.sort((a, b) => a[3] - b[3] || a[2] - b[2] || a[0] - b[0] || a[1] - b[1]);
  return keymap;
}

function buildFullVialKeys(p) {
  const rawLeft = buildVialKeymap(p);
  if (!rawLeft.length) return [];

  // keyboard.json rejects negative layout coordinates, so normalise the
  // left half to start at (0, 0) before mirroring it for the right half.
  const minX = Math.min(...rawLeft.map((key) => key[2]));
  const minY = Math.min(...rawLeft.map((key) => key[3]));
  const left = rawLeft.map(([row, col, x, y]) => [
    row,
    col,
    round2(x - minX),
    round2(y - minY),
  ]);

  const maxX = Math.max(...left.map((key) => key[2]));
  const gap = 2;
  const center = maxX + gap / 2;
  const keys = left.map(([row, col, x, y]) => ({ row, col, x, y }));

  left.forEach(([row, col, x, y]) => {
    keys.push({
      row: row + MAX_MATRIX_ROWS,
      col,
      x: round2(2 * center - x),
      y,
    });
  });

  keys.sort((a, b) => a.y - b.y || a.x - b.x || a.row - b.row || a.col - b.col);
  return keys;
}

function buildKleKeymap(keys) {
  const rows = new Map();
  keys.forEach((key) => {
    const y = round2(key.y);
    if (!rows.has(y)) rows.set(y, []);
    rows.get(y).push(key);
  });

  const sortedY = [...rows.keys()].sort((a, b) => a - b);
  const kle = [];
  let previousY = 0;

  sortedY.forEach((y, index) => {
    const row = [];
    const expectedY = index === 0 ? 0 : previousY + 1;
    const yOffset = round2(y - expectedY);
    if (yOffset !== 0) row.push({ y: yOffset });

    let cursorX = 0;
    rows
      .get(y)
      .slice()
      .sort((a, b) => a.x - b.x || a.row - b.row || a.col - b.col)
      .forEach((key) => {
        const xOffset = round2(key.x - cursorX);
        if (xOffset !== 0) row.push({ x: xOffset });
        row.push(`${key.row},${key.col}`);
        cursorX = key.x + 1;
      });

    kle.push(row);
    previousY = y;
  });

  return kle;
}

function genKeyboardJson(p) {
  const n = generatedColumnCount(p);
  const layout = buildFullVialKeys(p).map((key) => ({
    matrix: [key.row, key.col],
    x: key.x,
    y: key.y,
  }));

  const data = {
    keyboard_name: CONFIG.board.name,
    manufacturer: CONFIG.board.manufacturer,
    url: CONFIG.board.url,
    maintainer: CONFIG.board.maintainer,
    processor: 'RP2040',
    bootloader: 'rp2040',
    board: CONFIG.board.board,
    usb: {
      vid: CONFIG.board.usb.vid,
      pid: CONFIG.board.usb.pid,
      device_version: CONFIG.board.usb.device_version,
    },
    diode_direction: CONFIG.board.diodeDirection,
    matrix_pins: {
      rows: CONFIG.board.rows.map((row) => row.pin),
      cols: CONFIG.board.columns.slice(0, n).map((column) => column.pin),
    },
    split: {
      enabled: true,
      handedness: { pin: CONFIG.board.split.sidePin },
      serial: {
        driver: 'vendor',
        pin: CONFIG.board.split.serialPin,
      },
      transport: {
        sync: { matrix_state: true },
      },
    },
    features: { via: true },
    layouts: {
      LAYOUT: { layout },
    },
  };

  return JSON.stringify(data, null, 2);
}

function genVialJson(p) {
  const keys = buildFullVialKeys(p);
  const data = {
    name: CONFIG.board.name,
    vendorId: CONFIG.board.usb.vid,
    productId: CONFIG.board.usb.pid,
    lighting: 'none',
    matrix: { rows: MAX_MATRIX_ROWS * 2, cols: generatedColumnCount(p) },
    layouts: {
      labels: [],
      keymap: buildKleKeymap(keys),
    },
  };
  return JSON.stringify(data, null, 2);
}

function genKeymapC(p) {
  const n = generatedColumnCount(p);
  const fullRows = MAX_MATRIX_ROWS * 2;
  const cells = Array.from({ length: fullRows }, () => Array(n).fill('KC_NO'));
  const seen = new Set();
  let keycodeIndex = 0;

  CONFIG.board.columns.slice(0, n).forEach((column, ci) => {
    const placed = state.columns[column.id];
    if (!placed) return;
    const v = moduleById(placed.v);
    if (!v || v.type === 'peripheral') return;
    v.keys.forEach((key) => {
      const id = `${key.row}:${ci}`;
      if (seen.has(id)) return;
      seen.add(id);
      const keycode = KEYCODES[keycodeIndex] || 'KC_NO';
      cells[key.row][ci] = keycode;
      cells[key.row + MAX_MATRIX_ROWS][ci] = keycode;
      keycodeIndex += 1;
    });
  });

  const rows = cells.map((row) => '        { ' + row.join(', ') + ' }').join(',\n');
  return `// Crustrusk — generated keymap.c
// Placeholder keycodes: the first ${Math.min(keycodeIndex, KEYCODES.length)} keys get A–Z then 1–0.
// Split builds have ${fullRows} matrix rows: left half rows 0-${MAX_MATRIX_ROWS - 1},
// right half rows ${MAX_MATRIX_ROWS}-${fullRows - 1}. Edit this file to taste.
#include QMK_KEYBOARD_H

const uint16_t PROGMEM keymaps[][MATRIX_ROWS][MATRIX_COLS] = {
    [0] = {
${rows}
    }
};
`;
}

function genInstallPy() {
  return `#!/usr/bin/env python3
"""Move the Crustrusk export files into a vial-qmk keyboard folder.

Download every export file directly into the keyboard folder, for example:

    vial-qmk/keyboards/crustrusk/

Then run this script from that same folder:

    python3 install.py

keyboard.json stays where it is. The prefixed download files are moved to
their QMK/Vial locations (config.h, rules.mk and keymaps/vial/*).
"""

from pathlib import Path
import shutil

FILES = {
    "keyboard.config.h": "config.h",
    "keyboard.rules.mk": "rules.mk",
    "vial.config.h": "keymaps/vial/config.h",
    "vial.rules.mk": "keymaps/vial/rules.mk",
    "vial.keymap.c": "keymaps/vial/keymap.c",
    "vial.json": "keymaps/vial/vial.json",
}


def main() -> int:
    keyboard_dir = Path(__file__).resolve().parent

    if not (keyboard_dir / "keyboard.json").exists():
        print("WARNING: keyboard.json was not found in this folder.")
        print("         Download it into the same folder before building.")

    legacy = keyboard_dir / "info.json"
    if legacy.exists():
        print("WARNING: info.json exists in this folder.")
        print("         Remove or rename it; keyboard.json should be the only source of truth.")

    missing = False
    for source_name, relative_target in FILES.items():
        source = keyboard_dir / source_name
        if not source.exists():
            print(f"missing: {source_name}")
            missing = True
            continue

        target = keyboard_dir / relative_target
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists():
            target.unlink()
        shutil.move(str(source), str(target))
        print(f"moved: {source_name} -> {relative_target}")

    print()
    print("keyboard.json stays in:", keyboard_dir)
    if missing:
        print("Some files were missing; the install is incomplete.")
        return 1

    print("Done. Build with:")
    print("  qmk compile -kb crustrusk -km vial")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
`;
}

function genInstallReadme() {
  return `# Crustrusk QMK/Vial firmware

This export is a modern split-keyboard package for \`vial-qmk\`.
It uses \`keyboard.json\` instead of \`info.json\`.

## Install

1. Download every file directly into the keyboard folder:

   \`vial-qmk/keyboards/crustrusk/\`

2. From that same folder, run the installer:

   \`\`\`bash
   python3 install.py
   \`\`\`

   \`install.py\` leaves \`keyboard.json\` in place and moves the prefixed
   download files into \`config.h\`, \`rules.mk\`, and \`keymaps/vial/*\`.

3. Build from the vial-qmk root:

   \`\`\`bash
   cd /path/to/vial-qmk
   qmk compile -kb crustrusk -km vial
   \`\`\`

The output is typically:

\`\`\`text
.build/crustrusk_vial.uf2
\`\`\`

## File placement

| Downloaded file | Action |
| --- | --- |
| \`keyboard.json\` | stays in the keyboard folder |
| \`keyboard.config.h\` | moved to \`config.h\` |
| \`keyboard.rules.mk\` | moved to \`rules.mk\` |
| \`vial.config.h\` | moved to \`keymaps/vial/config.h\` |
| \`vial.rules.mk\` | moved to \`keymaps/vial/rules.mk\` |
| \`vial.keymap.c\` | moved to \`keymaps/vial/keymap.c\` |
| \`vial.json\` | moved to \`keymaps/vial/vial.json\` |

Do not keep both \`keyboard.json\` and \`info.json\` in the keyboard folder.
\`keyboard.json\` is the source of truth.

## Notes

- The keymap is a placeholder; edit \`keymaps/vial/keymap.c\` to taste.
- Vial UID and unlock combos belong in \`keymaps/vial/config.h\`, not the keyboard-level \`config.h\`.
- The Vial layer count is 8 (\`DYNAMIC_KEYMAP_LAYER_COUNT 8\`).
- The USB VID/PID and Vial VID/PID are both \`${CONFIG.board.usb.vid}\` / \`${CONFIG.board.usb.pid}\`.
- For split builds, \`keyboard.json\` defines 7 row pins per half, and QMK doubles the matrix rows to 14. The keymap and \`vial.json\` include both halves.
- Layout coordinates are normalised to non-negative values in \`keyboard.json\`.
- Flash both halves with the same \`.uf2\`; handedness is detected by \`${CONFIG.board.split.sidePin}\`.
- If you use the EC11 encoder, add encoder pin definitions and \`ENCODER_MAP_ENABLE\`; the current files do not configure the encoder.
`;
}

function copyText(text, button) {
  const done = () => {
    button.textContent = 'Copied';
    setTimeout(() => {
      button.textContent = 'Copy';
    }, 1200);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
  } else {
    fallbackCopy(text, done);
  }
}

function fallbackCopy(text, done) {
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try {
    document.execCommand('copy');
    done();
  } catch (e) {
    flashToast('Could not copy to the clipboard.', 'error');
  }
  area.remove();
}

function downloadText(filename, text) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function buildConfigData() {
  return {
    format: 'crustrusk-config',
    version: 1,
    board: CONFIG.board.id,
    savedAt: new Date().toISOString(),
    state: {
      columns: state.columns,
      peripheral: state.peripheral,
      mirror: state.mirror,
      preset: state.preset,
    },
  };
}

function exportBuild() {
  downloadText('crustrusk-build.json', JSON.stringify(buildConfigData(), null, 2));
  flashToast('Build exported as JSON.', 'ok');
}

function importBuildText(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    flashToast('That file is not valid JSON.', 'error');
    return;
  }
  const payload = raw && typeof raw === 'object' && raw.state ? raw.state : raw;
  if (!payload || typeof payload !== 'object') {
    flashToast('No build data found in that file.', 'error');
    return;
  }
  state = sanitizeState(payload);
  persist();
  renderAll();
  flashToast('Build imported from JSON.', 'ok');
}

function importBuildFile(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => importBuildText(String(reader.result || ''));
  reader.onerror = () => flashToast('Could not read that file.', 'error');
  reader.readAsText(file);
}

function renderExport(p) {
  const root = $('#panel-export');
  root.innerHTML = '';

  if (p.maxColIdx < 0) {
    const empty = el('div', 'export-empty');
    empty.appendChild(el('h3', '', 'Nothing to export yet'));
    empty.appendChild(el('p', '', 'Place at least one column or thumb module to generate firmware files.'));
    root.appendChild(empty);
    return;
  }

  const head = el('div', 'export-head');
  const title = el('div', '');
  title.appendChild(el('h3', '', 'Firmware files'));
  title.appendChild(el('p', '', 'Generated from the current module placement.'));
  head.appendChild(title);

  const files = [
    {
      name: 'keyboard.json',
      target: 'keyboard.json',
      note: 'Keyboard metadata, matrix, split and layouts',
      gen: () => genKeyboardJson(p),
    },
    {
      name: 'keyboard.config.h',
      target: 'config.h',
      note: 'Keyboard-level overrides only',
      gen: () => genRootConfigH(),
    },
    {
      name: 'keyboard.rules.mk',
      target: 'rules.mk',
      note: 'Keyboard feature flags',
      gen: () => genRootRulesMk(),
    },
    {
      name: 'vial.config.h',
      target: 'keymaps/vial/config.h',
      note: 'Vial UID and unlock combo',
      gen: () => genVialConfigH(),
    },
    {
      name: 'vial.rules.mk',
      target: 'keymaps/vial/rules.mk',
      note: 'Enable VIA/Vial',
      gen: () => genVialRulesMk(),
    },
    {
      name: 'vial.keymap.c',
      target: 'keymaps/vial/keymap.c',
      note: 'Placeholder keymap for both halves',
      gen: () => genKeymapC(p),
    },
    {
      name: 'vial.json',
      target: 'keymaps/vial/vial.json',
      note: 'Vial KLE layout for both halves',
      gen: () => genVialJson(p),
    },
    {
      name: 'install.py',
      target: 'install.py',
      note: 'Copies the download into a vial-qmk keyboard folder',
      gen: () => genInstallPy(),
    },
    {
      name: 'README-install.md',
      target: 'README-install.md',
      note: 'Install and build instructions',
      gen: () => genInstallReadme(),
    },
  ];
  const generated = files.map((f) => ({ ...f, text: f.gen() }));

  const allBtn = el('button', 'btn small', 'Download all');
  allBtn.type = 'button';
  allBtn.addEventListener('click', () => {
    generated.forEach((file, index) => {
      setTimeout(() => downloadText(file.name, file.text), index * 180);
    });
  });
  head.appendChild(allBtn);
  root.appendChild(head);

  const hint = el('div', 'export-hint');
  hint.innerHTML =
    'Download all files directly into <code>vial-qmk/keyboards/crustrusk/</code>, then run <code>python3 install.py</code> from that folder. <code>keyboard.json</code> stays in place; the prefixed files are moved into <code>config.h</code>, <code>rules.mk</code> and <code>keymaps/vial/</code>.';
  root.appendChild(hint);

  const dataBar = el('div', 'export-data');
  const dataText = el('div', 'export-data-text');
  dataText.appendChild(el('strong', '', 'Build data'));
  dataText.appendChild(el('span', '', 'Save or restore the whole configuration as JSON.'));
  dataBar.appendChild(dataText);
  const saveBuild = el('button', 'btn small ghost', 'Save');
  saveBuild.type = 'button';
  saveBuild.addEventListener('click', exportBuild);
  const loadBuild = el('button', 'btn small ghost', 'Import');
  loadBuild.type = 'button';
  loadBuild.addEventListener('click', () => $('#importFile').click());
  dataBar.append(saveBuild, loadBuild);
  root.appendChild(dataBar);

  if (p.conflicts.length) {
    const banner = el('div', 'export-banner');
    banner.appendChild(el('strong', '', 'Resolve conflicts first'));
    banner.appendChild(el('span', '', 'The files below are generated, but the pin map has errors.'));
    root.appendChild(banner);
  }

  generated.forEach((file) => {
    const block = el('div', 'export-block');
    const blockHead = el('div', 'export-block-head');
    const blockTitle = el('div', 'export-block-title');
    blockTitle.appendChild(el('h4', '', file.name));
    blockTitle.appendChild(el('span', 'export-target', `→ ${file.target}`));
    blockHead.appendChild(blockTitle);
    blockHead.appendChild(el('span', 'export-note', file.note));
    block.appendChild(blockHead);

    const pre = el('pre', '', file.text);
    block.appendChild(pre);

    const actions = el('div', 'export-actions');
    const dl = el('button', 'btn small', 'Download');
    dl.type = 'button';
    dl.addEventListener('click', () => downloadText(file.name, file.text));
    const cp = el('button', 'btn small ghost', 'Copy');
    cp.type = 'button';
    cp.addEventListener('click', () => copyText(file.text, cp));
    actions.append(dl, cp);
    block.appendChild(actions);
    root.appendChild(block);
  });
}

/* ------------------------------------------------------------------------- */
/* Actions                                                                   */
/* ------------------------------------------------------------------------- */

function placeColumn(slotId, vid) {
  const v = moduleById(vid);
  if (!v) {
    flashToast('Unknown module.', 'error');
    return;
  }
  if (v.type === 'peripheral') {
    flashToast('Peripherals connect to the MP1 / MPEX1 connector below the board.', 'error');
    return;
  }
  const c = CONFIG.board.columns.find((x) => x.id === slotId);
  if (!c) return;

  if (!c.connectorOptions.includes(v.connector)) {
    flashToast(
      `${v.name} needs ${CONFIG.connectors[v.connector].label}; ${c.label} only has ${c.connectorOptions
        .map((id) => CONFIG.connectors[id].short)
        .join(' / ')}.`,
      'error'
    );
    return;
  }

  const rows = moduleRows(v);
  if (rows > CONFIG.connectors[v.connector].rows) {
    flashToast(`${v.name} needs ${rows} rows, which does not fit ${CONFIG.connectors[v.connector].label}.`, 'error');
    return;
  }

  state.columns[slotId] = { v: vid, conn: v.connector, mirror: false, dx: 0, dy: 0 };
  state.preset = null;
  persist();
  renderAll();
  flashToast(`${v.name} placed on ${c.label}.`, 'ok');
}

function placePeripheral(vid) {
  const v = moduleById(vid);
  if (!v || v.type !== 'peripheral') {
    flashToast('The peripheral slot takes peripherals only.', 'error');
    return;
  }
  state.peripheral = {
    v: vid,
    conn: v.connector || CONFIG.board.peripheral.defaultConnector,
    dx: 0,
    dy: 0,
  };
  state.preset = null;
  persist();
  renderAll();
  flashToast(`${v.name} placed on the peripheral connector.`, 'ok');
}

function autoPlace(v) {
  if (v.type === 'peripheral') {
    placePeripheral(v.id);
    return;
  }

  if (v.type === 'thumb') {
    const thumbSlot = CONFIG.board.columns.find((c) => c.id === 'col0');
    if (!state.columns.col0 && thumbSlot.connectorOptions.includes(v.connector)) {
      placeColumn('col0', v.id);
      return;
    }
    flashToast('COL0 is the thumb connector. Remove the existing thumb first, or drag this module to another connector.', 'error');
    return;
  }

  // Finger columns fill from the innermost column (COL1) outward.
  const empty = CONFIG.board.columns.filter(
    (c) => c.id !== 'col0' && !state.columns[c.id] && c.connectorOptions.includes(v.connector)
  );
  if (!empty.length) {
    flashToast('No empty finger connector supports this module.', 'error');
    return;
  }
  placeColumn(empty[0].id, v.id);
}

function applyPreset(id) {
  const preset = PRESETS.find((p) => p.id === id);
  if (!preset) return;
  const next = defaultState();
  next.mirror = state.mirror;
  next.preset = id;

  Object.entries(preset.columns).forEach(([colId, vid]) => {
    const c = CONFIG.board.columns.find((x) => x.id === colId);
    const v = moduleById(vid);
    if (c && v && v.type !== 'peripheral' && c.connectorOptions.includes(v.connector)) {
      next.columns[colId] = {
        v: vid,
        conn: v.connector,
        mirror: !!(preset.mirror && preset.mirror[colId]),
        dx: 0,
        dy: 0,
      };
    }
  });

  if (preset.peripheral) {
    const v = moduleById(preset.peripheral);
    if (v && v.type === 'peripheral') {
      next.peripheral = {
        v: v.id,
        conn: v.connector || CONFIG.board.peripheral.defaultConnector,
        dx: 0,
        dy: 0,
      };
    }
  }

  state = next;
  persist();
  renderAll();
  flashToast(`Loaded preset: ${preset.name}`, 'ok');
}

function flashToast(message, type = 'error') {
  const toast = $('#toast');
  toast.textContent = message;
  toast.className = `show ${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.className = '';
  }, 2800);
}

/* ------------------------------------------------------------------------- */
/* Wiring                                                                    */
/* ------------------------------------------------------------------------- */

function renderAll() {
  const board = $('#board');
  const side = $('#side');
  const boardScroll = board ? board.scrollTop : 0;
  const sideScroll = side ? side.scrollTop : 0;

  const placement = computePlacement();
  renderPalette();
  renderBoard(placement);
  renderPinMap(placement);
  renderVialLayout(placement);
  renderStatus(placement);
  renderExport(placement);
  $('#mirrorToggle').checked = state.mirror;
  const presetSelect = $('#presetSelect');
  if (presetSelect) presetSelect.value = state.preset || 'custom';

  if (board) board.scrollTop = boardScroll;
  if (side) side.scrollTop = sideScroll;
}

function initPresets() {
  const select = $('#presetSelect');
  select.appendChild(new Option('Custom build', 'custom'));
  PRESETS.forEach((preset) => select.appendChild(new Option(preset.name, preset.id)));
  select.addEventListener('change', () => {
    if (select.value === 'custom') {
      state.preset = null;
      persist();
      return;
    }
    applyPreset(select.value);
  });
}

function initTabs() {
  document.querySelectorAll('#tabs .tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('#tabs .tab').forEach((t) => {
        t.classList.remove('active');
        t.setAttribute('aria-selected', 'false');
      });
      document.querySelectorAll('.panel').forEach((panel) => panel.classList.remove('active'));
      tab.classList.add('active');
      tab.setAttribute('aria-selected', 'true');
      $('#panel-' + tab.dataset.tab).classList.add('active');
    });
  });
}

function initControls() {
  $('#mirrorToggle').addEventListener('change', (e) => {
    state.mirror = e.target.checked;
    persist();
    renderAll();
  });

  $('#resetOffsetsBtn').addEventListener('click', () => {
    Object.values(state.columns).forEach((placed) => {
      placed.dx = 0;
      placed.dy = 0;
    });
    if (state.peripheral) {
      state.peripheral.dx = 0;
      state.peripheral.dy = 0;
    }
    persist();
    renderAll();
    flashToast('Preview offsets reset.', 'ok');
  });

  $('#exportBtn').addEventListener('click', exportBuild);
  $('#importBtn').addEventListener('click', () => $('#importFile').click());
  $('#importFile').addEventListener('change', (e) => {
    importBuildFile(e.target.files && e.target.files[0]);
    e.target.value = '';
  });

  $('#resetBtn').addEventListener('click', () => {
    const hasContent = Object.keys(state.columns).length || state.peripheral;
    if (hasContent && !window.confirm('Clear every module and start over?')) return;
    state = defaultState();
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch (e) {
      /* ignore */
    }
    renderAll();
    flashToast('Cleared the build.', 'ok');
  });

  $('#search').addEventListener('input', (e) => {
    filterText = e.target.value.trim();
    renderPalette();
  });

  document.querySelectorAll('#paletteTabs .palette-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      paletteFilter = tab.dataset.filter;
      renderPalette();
    });
  });
}

document.addEventListener('DOMContentLoaded', () => {
  loadState();
  initTabs();
  initPresets();
  initControls();
  renderAll();
});
