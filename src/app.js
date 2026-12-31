/* The page itself: file list, page grid, dragging, dialogs. */
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const icon = (d) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 16 16'); const p = document.createElementNS(s.namespaceURI, 'path'); p.setAttribute('d', d); s.append(p); return s; };
  const ICON = { x: 'm4 4 8 8M12 4l-8 8', turn: 'M13 3v4H9M12.6 7a5 5 0 1 0 .2 2.6', info: 'M8 7.3v3.6M8 5v.1M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0Z', tick: 'm3.5 8.5 3 3 6-7' };
  const plural = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? '' : 's'}`;
  const COLORS = ['205 72% 46%', '28 88% 50%', '155 58% 36%', '338 66% 52%', '262 50% 58%', '48 92% 42%', '185 72% 34%', '4 68% 52%', '88 50% 38%', '225 30% 50%'].map((c) => `hsl(${c})`);

  const NOTES = {
    restricted: 'Had restrictions on editing or copying. They don’t stop you merging, and the merged file won’t have them.',
    password: 'Unlocked with your password. The merged file will not be password-protected.',
    encrypted: 'Was encrypted without a password. The merged file won’t be encrypted.',
    repaired: 'The file is damaged. Its pages were recovered, so look them over.',
    xfa: 'This is an XFA form, which most apps can’t show. Its pages are added as images, so the fields can’t be filled in and text can’t be selected.',
    'xfa-dropped': 'Has both standard and XFA form fields. The standard ones are kept.',
    portfolio: 'This is a PDF portfolio: a cover page with other files inside it.',
    'no-preview': 'Pages can be merged but not previewed or checked.',
    signature: 'Digital signatures can’t survive merging. How they look is kept, but they no longer verify.',
    'renamed-fields': 'Some form fields shared a name with another file’s fields, so they were renamed to keep their values separate.',
    unreadable: 'Some pages are too damaged to read. Blank pages stand in for them.',
    'as-image': 'Some pages could not be copied faithfully, so they were added as images. Text on them can’t be selected.',
  };

  let engine = null, items = [], sources = [], nextItem = 1, colorAt = 0;
  const cards = new Map(), selected = new Set(), history = [];
  let anchor = null, focusId = null;

  const ready = createEngine().then((e) => (engine = e));
  ready.catch((e) => { console.error(e); toast('This browser is too old to run the page. Use a current version of Chrome, Edge, Firefox or Safari.', { bad: true, sticky: true }); });

  /* ---- messages ---- */
  function toast(text, { bad, sticky, action, run } = {}) {
    const t = el('div', 'toast' + (bad ? ' bad' : '')), body = el('div', '', text), x = el('button'); x.append(icon(ICON.x)); x.ariaLabel = 'Dismiss'; x.onclick = () => t.remove();
    if (action) { const b = el('button', 'btn', action); b.onclick = () => { t.remove(); run(); }; body.append(el('br'), b); }
    t.append(body, x); $('toasts').append(t);
    while ($('toasts').children.length > 5) $('toasts').firstChild.remove();
    if (!sticky) setTimeout(() => t.remove(), bad || action ? 14000 : 5000);
  }

  /* one password question at a time */
  let asking = Promise.resolve();
  function askPassword(name, wrong) {
    const mine = asking.then(() => new Promise((done) => {
      const d = $('password');
      $('pw-text').textContent = `“${name}” is locked. Enter its password to add its pages.`;
      $('pw-wrong').hidden = !wrong; $('pw').value = ''; d.returnValue = 'skip';
      d.onclose = () => done(d.returnValue === 'ok' ? $('pw').value : null);
      d.showModal(); $('pw').focus();
    }));
    asking = mine.catch(() => {});
    return mine;
  }
  $('pw').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('pw-ok').click(); } });

  /* ---- adding files ---- */
  let adding = Promise.resolve();
  function addFiles(list, at = null) {
    const files = [...list]; if (!files.length) return adding;
    const chips = files.map((f) => ({ id: 'busy-' + Math.random(), name: f.name, busy: true, color: COLORS[colorAt++ % COLORS.length] }));
    sources.push(...chips); refresh();
    adding = adding.then(async () => {
      await ready;
      const before = at === null ? null : items[at]?.id ?? null; let saved = false;
      for (let i = 0; i < files.length; i++) {
        const chip = chips[i], drop = () => { sources = sources.filter((s) => s !== chip); };
        try {
          let bytes;
          try { bytes = files[i].bytes instanceof Uint8Array ? files[i].bytes : new Uint8Array(await files[i].arrayBuffer()); } catch { throw new Error(files[i].size > 2 ** 31 ? 'is too large for the browser to read' : 'could not be read. It may be a folder, or open in another program'); }
          const src = await engine.open(files[i].name, bytes, askPassword);
          src.color = chip.color;
          if (!saved) { remember(); saved = true; }
          const at2 = sources.indexOf(chip); if (at2 < 0) { engine.close(src); continue; }
          sources[at2] = src;
          const pages = Array.from({ length: src.numPages }, (_, p) => ({ id: nextItem++, src, page: p, rot: 0 }));
          const pos = before === null ? items.length : items.findIndex((x) => x.id === before);
          items = [...items.slice(0, pos < 0 ? items.length : pos), ...pages, ...items.slice(pos < 0 ? items.length : pos)];
          if (src.attached?.length) toast(`“${src.name}” is a portfolio with ${plural(src.attached.length, 'PDF')} inside.`, { sticky: true, action: 'Add them too', run: () => addFiles(src.attached) });
        } catch (e) {
          drop(); if (!e.skipped) console.warn(files[i].name, e);
          toast(`“${files[i].name}” ${e.message}.`, { bad: !e.skipped });
        }
        refresh();
      }
    });
    return adding;
  }
  const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;
  async function filesFrom(dt) {
    const entries = [...dt.items].filter((i) => i.kind === 'file').map((i) => i.webkitGetAsEntry?.());
    if (!entries.length || entries.some((e) => !e) || !entries.some((e) => e.isDirectory)) return [...dt.files].sort((a, b) => byName(a.name, b.name));
    const out = [];
    const walk = async (e) => {
      if (e.isFile) { const f = await new Promise((ok, no) => e.file(ok, no)).catch(() => null); if (f && (/\.pdf$/i.test(f.name) || f.type === 'application/pdf')) out.push(f); return; }
      const rd = e.createReader(); const all = [];
      for (;;) { const part = await new Promise((ok) => rd.readEntries(ok, () => ok([]))); if (!part.length) break; all.push(...part); }
      for (const c of all.sort((a, b) => byName(a.name, b.name))) await walk(c);
    };
    for (const e of entries.sort((a, b) => byName(a.name, b.name))) await walk(e);
    if (!out.length) toast('No PDFs were found in that folder.');
    return out;
  }
  const browse = () => { $('picker').value = ''; $('picker').click(); };
  $('browse').onclick = $('add').onclick = browse;
  $('picker').onchange = () => addFiles([...$('picker').files].sort((a, b) => byName(a.name, b.name)));

  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; document.body.classList.add('over'); $('overlay').hidden = !items.length; });
  addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; if (items.length) mark(e.clientX, e.clientY); });
  const leave = () => { depth = 0; document.body.classList.remove('over'); $('overlay').hidden = true; unmark(); };
  addEventListener('dragleave', (e) => { if (hasFiles(e) && --depth <= 0) leave(); });
  addEventListener('drop', async (e) => { if (!hasFiles(e)) return; e.preventDefault(); const at = marked ? markIndex() : null; leave(); if (document.querySelector('dialog[open]')) return; addFiles(await filesFrom(e.dataTransfer), at); });

  /* ---- drawing the grid ---- */
  const nearby = new IntersectionObserver((es) => { for (const e of es) { const c = e.target._c; c.near = e.isIntersecting; if (c.near && !c.drawn) { wanted.add(c); pump(); } else if (!c.near) { wanted.delete(c); } } }, { root: $('main'), rootMargin: '600px 0px' });
  const wanted = new Set(), drawnCards = new Set(); let running = 0;
  function pump() {
    while (running < 3 && wanted.size) {
      const c = wanted.values().next().value; wanted.delete(c); running++;
      drawCard(c).finally(() => { running--; pump(); });
    }
  }
  async function drawCard(c) {
    c.drawn = true;
    try {
      const { canvas, width, height } = await engine.preview(c.item.src, c.item.page);
      const shown = $('zoom').value * 1.15 * Math.min(2, devicePixelRatio || 1), k = Math.min(1, shown / Math.max(canvas.width, canvas.height));
      let small = canvas;
      if (k < 1) {
        small = document.createElement('canvas'); small.width = Math.max(1, Math.round(canvas.width * k)); small.height = Math.max(1, Math.round(canvas.height * k));
        const g = small.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(canvas, 0, 0, small.width, small.height); canvas.width = 0;
      }
      small.ariaHidden = 'true';
      c.sheet.style.setProperty('--r', width / height); c.sheet.querySelector('canvas')?.remove(); c.sheet.prepend(small); c.sheet.classList.add('ready'); c.canvas = small;
      drawnCards.add(c);
      if (drawnCards.size > 500) for (const o of drawnCards) { if (drawnCards.size <= 400) break; if (!o.near) { o.canvas.remove(); o.canvas.width = 0; o.canvas = null; o.drawn = false; o.sheet.classList.remove('ready'); drawnCards.delete(o); } }
    } catch { c.sheet.classList.add('failed'); }
  }

  function makeCard(item) {
    const root = el('div', 'card'), view = el('div', 'view'), sheet = el('div', 'sheet'), tab = el('i', 'tab'), cap = el('div', 'cap'), acts = el('div', 'acts');
    root.setAttribute('role', 'option'); root.dataset.id = item.id; root.style.setProperty('--c', item.src.color); root.tabIndex = -1;
    const pos = el('b'), from = el('span', 'from', item.src.name.replace(/\.pdf$/i, '')); from.title = item.src.name;
    cap.append(pos, from, el('span', 'pg', `p. ${item.page + 1}`));
    const turn = el('button'), rm = el('button'); turn.append(icon(ICON.turn)); rm.append(icon(ICON.x));
    turn.title = turn.ariaLabel = 'Rotate right'; rm.title = rm.ariaLabel = 'Remove page'; turn.tabIndex = rm.tabIndex = -1;
    turn.onclick = (e) => { e.stopPropagation(); rotate([item.id], 90); }; rm.onclick = (e) => { e.stopPropagation(); remove([item.id]); };
    const tick = el('span', 'tick'); tick.append(icon(ICON.tick)); tick.title = 'Select';
    acts.append(turn, rm); sheet.append(tab); view.append(sheet); root.append(view, cap, tick, acts);
    const c = { item, root, sheet, pos }; root._c = c; nearby.observe(root);
    return c;
  }

  function refresh() {
    const have = items.length > 0;
    $('empty').hidden = have; $('grid').hidden = !have; $('add').hidden = !have; $('tools').hidden = !have;
    const live = new Set(items.map((i) => i.id));
    for (const id of selected) if (!live.has(id)) selected.delete(id);
    for (const [id, c] of cards) if (!live.has(id)) { nearby.unobserve(c.root); c.root.remove(); wanted.delete(c); drawnCards.delete(c); cards.delete(id); }
    let prev = null;
    items.forEach((it, i) => {
      let c = cards.get(it.id); if (!c) cards.set(it.id, (c = makeCard(it)));
      c.item = it; c.pos.textContent = i + 1;
      const next = prev ? prev.nextSibling : $('grid').firstChild; if (next !== c.root) $('grid').insertBefore(c.root, next);
      prev = c.root;
      c.sheet.style.rotate = it.rot ? it.rot + 'deg' : ''; c.sheet.classList.toggle('side', it.rot % 180 !== 0);
      c.root.setAttribute('aria-selected', selected.has(it.id));
      c.root.setAttribute('aria-label', `Position ${i + 1}: page ${it.page + 1} of ${it.src.name}${it.rot % 360 ? ', rotated' : ''}`);
      c.root.tabIndex = it.id === focusId ? 0 : -1;
    });
    if (have && !live.has(focusId)) { focusId = items[0].id; cards.get(focusId).root.tabIndex = 0; }
    $('merge').disabled = sources.some((s) => s.busy); $('undo').disabled = !history.length;
    $('grid').classList.toggle('picking', selected.size > 0);
    $('selection').hidden = !selected.size; $('sel-count').textContent = `${plural(selected.size, 'page')} selected`;
    if (!renamed) $('outname').value = have ? autoName() : '';
    drawFiles();
  }

  function drawFiles() {
    const count = new Map(); for (const it of items) count.set(it.src, (count.get(it.src) || 0) + 1);
    const shown = sources.filter((s) => s.busy || count.get(s));
    $('files').hidden = !shown.length;
    $('file-list').replaceChildren(...shown.map((s) => {
      const f = el('div', 'file' + (s.busy ? ' busy' : '')), pick = el('button', 'pick'); f.style.setProperty('--c', s.color);
      pick.append(el('span', '', s.name)); f.append(pick);
      if (s.busy) { pick.disabled = true; return f; }
      const n = count.get(s); pick.append(el('small', '', n === s.numPages ? n : `${n} of ${s.numPages}`)); pick.title = `Select all pages from ${s.name}`;
      pick.onclick = () => { selected.clear(); for (const it of items) if (it.src === s) selected.add(it.id); refresh(); cards.get([...selected][0])?.root.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); };
      if (s.notes.size) {
        const b = el('button', 'info'); b.append(icon(ICON.info)); b.title = b.ariaLabel = `About ${s.name}`;
        b.onclick = () => { const p = $('note-panel'), ul = el('ul'); for (const c of s.notes) ul.append(el('li', '', NOTES[c])); p.replaceChildren(el('b', '', s.name), ul); p.showPopover(); place(p, b); };
        f.append(b);
      }
      const x = el('button', 'drop-it'); x.append(icon(ICON.x)); x.title = x.ariaLabel = `Remove ${s.name}`; x.onclick = () => remove(items.filter((i) => i.src === s).map((i) => i.id));
      f.append(x); return f;
    }));
  }
  function place(panel, by) { const r = by.getBoundingClientRect(), w = panel.offsetWidth; panel.style.left = Math.max(8, Math.min(r.right - w, innerWidth - w - 8)) + 'px'; if (r.left < innerWidth / 2) panel.style.left = Math.min(r.left, innerWidth - w - 8) + 'px'; panel.style.top = r.bottom + 6 + 'px'; }
  $('options-panel').addEventListener('toggle', (e) => { if (e.newState === 'open') place($('options-panel'), $('options')); });

  /* ---- changing the order ---- */
  function remember() { history.push({ items: items.map((i) => ({ ...i })) }); if (history.length > 60) history.shift(); }
  function undo() { const h = history.pop(); if (!h) return; items = h.items; for (const it of items) if (!sources.includes(it.src)) sources.push(it.src); selected.clear(); refresh(); }
  function remove(ids) {
    if (!ids.length) return; remember(); const s = new Set(ids), i = items.findIndex((x) => s.has(x.id));
    items = items.filter((x) => !s.has(x.id)); focusId = items[Math.min(i, items.length - 1)]?.id ?? null; refresh();
    if (ids.length > 1) toast(`${plural(ids.length, 'page')} removed.`, { action: 'Undo', run: undo });
  }
  function rotate(ids, by) { remember(); const s = new Set(ids); items = items.map((x) => (s.has(x.id) ? { ...x, rot: x.rot + by } : x)); refresh(); }
  function moveTo(ids, index) {
    const s = new Set(ids), moved = items.filter((x) => s.has(x.id)), left = items.slice(0, index).filter((x) => !s.has(x.id)), right = items.slice(index).filter((x) => !s.has(x.id));
    const next = [...left, ...moved, ...right]; if (next.every((x, i) => x === items[i])) return;
    remember(); items = next; refresh();
  }
  const chosen = () => items.filter((i) => selected.has(i.id)).map((i) => i.id);
  $('selection').onclick = (e) => {
    const a = e.target.closest('[data-do]')?.dataset.do; if (!a) return; const ids = chosen();
    if (a === 'left') rotate(ids, -90); if (a === 'right') rotate(ids, 90); if (a === 'start') moveTo(ids, 0); if (a === 'end') moveTo(ids, items.length); if (a === 'remove') remove(ids); if (a === 'clear') { selected.clear(); refresh(); }
  };
  $('undo').onclick = undo;
  let zoomTimer;
  $('zoom').oninput = () => {
    document.documentElement.style.setProperty('--cell', $('zoom').value + 'px'); clearTimeout(zoomTimer);
    zoomTimer = setTimeout(() => { for (const c of drawnCards) { c.drawn = false; if (c.near) wanted.add(c); } pump(); }, 250);   // redraw sharp at the new size
  };

  function pickCard(id, e) {
    if (e.shiftKey && anchor !== null) {
      const a = items.findIndex((i) => i.id === anchor), b = items.findIndex((i) => i.id === id); if (!e.ctrlKey && !e.metaKey) selected.clear();
      if (a >= 0) for (let i = Math.min(a, b); i <= Math.max(a, b); i++) selected.add(items[i].id);
    } else { selected.has(id) ? selected.delete(id) : selected.add(id); anchor = id; }
    focusId = id; refresh();
  }

  /* ---- dragging pages (mouse, pen and long-press touch) ---- */
  let marked = null, drag = null;
  function unmark() { marked?.card.classList.remove('before', 'after'); marked = null; }
  function mark(x, y) {
    let c = document.elementFromPoint(x, y)?.closest?.('.card');
    if (!c) {
      const last = $('grid').lastElementChild, r = last?.getBoundingClientRect();
      if (r && (y > r.bottom || (y > r.top && x > r.right))) { unmark(); marked = { card: last, side: 'after' }; last.classList.add('after'); }
      return;
    }
    const r = c.getBoundingClientRect(), side = x < r.left + r.width / 2 ? 'before' : 'after';
    if (marked?.card === c && marked.side === side) return;
    unmark(); marked = { card: c, side }; c.classList.add(side);
  }
  const markIndex = () => items.findIndex((i) => i.id === +marked.card.dataset.id) + (marked.side === 'after' ? 1 : 0);

  $('grid').addEventListener('pointerdown', (e) => {
    const c = e.target.closest('.card'); if (!c || e.button || e.target.closest('.acts') || drag) return;
    drag = { id: +c.dataset.id, x: e.clientX, y: e.clientY, pid: e.pointerId, touch: e.pointerType === 'touch', on: false, page: !!e.target.closest('.sheet') };
    if (drag.touch) drag.timer = setTimeout(() => drag && startDrag(), 320);
  });
  function startDrag() {
    drag.on = true; clearTimeout(drag.timer);
    drag.ids = selected.has(drag.id) ? chosen() : [drag.id];
    const g = el('div'); g.id = 'ghost'; const src = cards.get(drag.id).canvas;
    if (src) { const k = document.createElement('canvas'); k.width = src.width; k.height = src.height; k.getContext('2d').drawImage(src, 0, 0); g.append(k); } else g.append(el('div'));
    if (drag.ids.length > 1) g.append(el('b', '', drag.ids.length));
    document.body.append(g); document.body.classList.add('dragging'); drag.ghost = g; for (const id of drag.ids) cards.get(id).root.classList.add('moving');
    moveGhost(); if (drag.touch) navigator.vibrate?.(12);
    const step = () => { if (!drag?.on) return; const r = $('main').getBoundingClientRect(), z = 70, v = drag.y < r.top + z ? drag.y - r.top - z : drag.y > r.bottom - z ? drag.y - r.bottom + z : 0; if (v) { $('main').scrollTop += Math.max(-26, Math.min(26, v / 3)); mark(drag.x, drag.y); } requestAnimationFrame(step); };
    requestAnimationFrame(step);
  }
  const moveGhost = () => { drag.ghost.style.transform = `translate(${drag.x + 10}px, ${drag.y + 8}px)`; };
  addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pid) return; const far = Math.hypot(e.clientX - drag.x, e.clientY - drag.y);
    if (!drag.on) { if (drag.touch) { if (far > 10) endDrag(); return; } if (far < 6) return; drag.x = e.clientX; drag.y = e.clientY; startDrag(); }
    drag.x = e.clientX; drag.y = e.clientY; moveGhost(); mark(drag.x, drag.y);
  });
  function endDrag() { if (!drag) return; clearTimeout(drag.timer); drag.ghost?.remove(); document.body.classList.remove('dragging'); for (const id of drag.ids || []) cards.get(id)?.root.classList.remove('moving'); drag = null; unmark(); }
  addEventListener('pointerup', (e) => {
    if (!drag || e.pointerId !== drag.pid) return; const d = drag, at = d.on && marked ? markIndex() : null; endDrag();
    if (d.on) { if (at !== null) moveTo(d.ids, at); } else if (d.page && !e.shiftKey && !e.ctrlKey && !e.metaKey) view.open(d.id); else pickCard(d.id, e);
  });
  addEventListener('pointercancel', endDrag);
  document.addEventListener('touchmove', (e) => { if (drag?.on) e.preventDefault(); }, { passive: false });
  $('grid').addEventListener('contextmenu', (e) => { if (drag?.touch) e.preventDefault(); });
  $('main').addEventListener('click', (e) => { if ((e.target === $('grid') || e.target === $('main')) && selected.size) { selected.clear(); refresh(); } });

  /* ---- keyboard ---- */
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && drag?.on) { endDrag(); return; }
    if (e.target.matches('input[type=text], input[type=password]') || document.querySelector('dialog[open]') || !items.length) return;
    const ctrl = e.ctrlKey || e.metaKey, key = e.key.toLowerCase();
    if (ctrl && key === 'z') { e.preventDefault(); undo(); return; }
    if (ctrl && key === 'a') { e.preventDefault(); for (const i of items) selected.add(i.id); refresh(); return; }
    if (e.key === 'Escape' && selected.size) { selected.clear(); refresh(); return; }
    const onCard = e.target.closest?.('.card'); const ids = selected.size ? chosen() : onCard ? [focusId] : [];
    if ((e.key === 'Delete' || e.key === 'Backspace') && ids.length && !e.target.matches('input')) { e.preventDefault(); remove(ids); cards.get(focusId)?.root.focus(); return; }
    if (!onCard) return;
    if (key === 'r' && !ctrl) { rotate(ids, e.shiftKey ? -90 : 90); return; }
    if (e.key === 'Enter') { e.preventDefault(); view.open(focusId); return; }
    if (e.key === ' ') { e.preventDefault(); pickCard(focusId, e); return; }
    const cols = getComputedStyle($('grid')).gridTemplateColumns.split(' ').length, i = items.findIndex((x) => x.id === focusId);
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols, Home: -i, End: items.length - 1 - i }[e.key];
    if (step === undefined) return; e.preventDefault();
    if (e.altKey) {
      const s = new Set(ids), first = items.findIndex((x) => s.has(x.id)), rest = items.filter((x) => !s.has(x.id)), before = items.slice(0, first).length;
      const to = Math.max(0, Math.min(rest.length, before + step)), next = [...rest.slice(0, to), ...items.filter((x) => s.has(x.id)), ...rest.slice(to)];
      remember(); items = next; refresh();
    } else { focusId = items[Math.max(0, Math.min(items.length - 1, i + step))].id; refresh(); }
    const r = cards.get(focusId).root; r.focus({ preventScroll: true }); r.scrollIntoView({ block: 'nearest' });
  });
  $('grid').addEventListener('focusin', (e) => { const c = e.target.closest('.card'); if (c && +c.dataset.id !== focusId) { const o = cards.get(focusId); if (o) o.root.tabIndex = -1; focusId = +c.dataset.id; c.tabIndex = 0; } });

  /* ---- one page, large ---- */
  const view = (() => {
    const box = $('viewer'), scroll = $('vw-scroll'), sheet = $('vw-sheet');
    let id = null, zoom = 1, shape = 1, turnNo = 0, timer = null, pan = null;       // zoom 1 fits the window
    const at = () => items.findIndex((i) => i.id === id);
    /** The page as it will be merged, rotation included. */
    function turned(canvas, rot) {
      const r = ((rot % 360) + 360) % 360, side = r % 180 !== 0, c = document.createElement('canvas'); c.width = side ? canvas.height : canvas.width; c.height = side ? canvas.width : canvas.height;
      const g = c.getContext('2d'); g.translate(c.width / 2, c.height / 2); g.rotate(r * Math.PI / 180); g.drawImage(canvas, -canvas.width / 2, -canvas.height / 2); return c;
    }
    function put(canvas, rot) { const c = turned(canvas, rot); shape = c.width / c.height; sheet.replaceChildren(c); fit(); }
    /** Size the page, keeping the middle of the window where it was. */
    function fit() {
      const pad = innerWidth < 760 ? 20 : 56, w = scroll.clientWidth - pad, h = scroll.clientHeight - 32, wide = Math.max(40, Math.min(w, h * shape)) * zoom;
      const x = (scroll.scrollLeft + scroll.clientWidth / 2) / scroll.scrollWidth, y = (scroll.scrollTop + scroll.clientHeight / 2) / scroll.scrollHeight;
      sheet.style.width = wide + 'px'; sheet.style.height = wide / shape + 'px';
      scroll.scrollLeft = x * scroll.scrollWidth - scroll.clientWidth / 2; scroll.scrollTop = y * scroll.scrollHeight - scroll.clientHeight / 2;
      box.classList.toggle('zoomed', zoom > 1); $('vw-out').disabled = zoom <= 1; $('vw-in').disabled = zoom >= 6; $('vw-fit').textContent = zoom === 1 ? 'Fit' : `${Math.round(zoom * 100)}%`;
      return Math.max(wide, wide / shape) * Math.min(3, devicePixelRatio || 1);
    }
    async function sharpen() {
      const mine = ++turnNo, it = items[at()]; if (!it) return;
      try {
        const { canvas } = await engine.view(it.src, it.page, fit());
        if (mine === turnNo && box.open) { put(canvas, it.rot); box.classList.remove('loading'); } canvas.width = 0;
      } catch (e) { if (mine !== turnNo) return; console.warn(e); box.classList.remove('loading'); if (!sheet.querySelector('canvas')) { shape = .7727; sheet.replaceChildren(el('p', '', 'This page can’t be previewed. It can still be merged.')); fit(); } }
    }
    function show() {
      const i = at(), it = items[i]; if (!it) { box.close(); return; }
      $('vw-tab').style.background = it.src.color; $('vw-name').textContent = it.src.name; $('vw-name').title = it.src.name;
      $('vw-page').textContent = `p. ${(it.page + 1).toLocaleString()} of ${it.src.numPages.toLocaleString()}`; box.setAttribute('aria-label', `Page preview, position ${i + 1} of ${items.length}`);
      $('vw-prev').disabled = i === 0; $('vw-next').disabled = i === items.length - 1;
      zoom = 1; sheet.replaceChildren(); box.classList.add('loading');
      const small = cards.get(id)?.canvas; if (small) put(small, it.rot); else { shape = .7727; fit(); }     // the thumbnail stands in until the sharp page is ready
      sharpen();
    }
    function go(step) { const it = items[at() + step]; if (it) { id = it.id; show(); } }
    function zoomTo(z) { zoom = Math.max(1, Math.min(6, z)); fit(); clearTimeout(timer); timer = setTimeout(sharpen, 200); }
    function drop() { const i = at(), next = items[i + 1] || items[i - 1]; remove([id]); id = next?.id ?? null; show(); }
    function open(which) { if (!items.some((i) => i.id === which)) return; id = which; focusId = which; refresh(); box.showModal(); scroll.focus(); show(); }

    $('vw-prev').onclick = () => go(-1); $('vw-next').onclick = () => go(1); $('vw-close').onclick = () => box.close();
    $('vw-in').onclick = () => zoomTo(zoom * 1.5); $('vw-out').onclick = () => zoomTo(zoom / 1.5); $('vw-fit').onclick = () => zoomTo(1);
    $('vw-turn').onclick = () => { rotate([id], 90); show(); }; $('vw-remove').onclick = drop;
    box.addEventListener('keydown', (e) => {
      const k = e.key.toLowerCase(), ctrl = e.ctrlKey || e.metaKey;
      const act = ctrl ? { z: () => { undo(); if (at() < 0) id = items[0]?.id; show(); } }[k] : { arrowleft: () => go(-1), arrowright: () => go(1), pageup: () => go(-1), pagedown: () => go(1), '+': () => zoomTo(zoom * 1.5), '=': () => zoomTo(zoom * 1.5), '-': () => zoomTo(zoom / 1.5), 0: () => zoomTo(1), r: () => $('vw-turn').click(), delete: drop, backspace: drop }[k];
      if (act) { e.preventDefault(); act(); }
    });
    scroll.addEventListener('wheel', (e) => { if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoomTo(zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15)); } }, { passive: false });
    /* click the page to zoom, drag it to move around, click beside it to close */
    scroll.addEventListener('pointerdown', (e) => { if (e.button || e.offsetX > scroll.clientWidth && e.target === scroll) return; pan = { x: e.clientX, y: e.clientY, left: scroll.scrollLeft, top: scroll.scrollTop, page: sheet.contains(e.target), mouse: e.pointerType === 'mouse', far: false }; });
    addEventListener('pointermove', (e) => { if (!pan) return; const dx = e.clientX - pan.x, dy = e.clientY - pan.y; if (Math.hypot(dx, dy) > 5) pan.far = true; if (pan.far && pan.mouse) { scroll.scrollLeft = pan.left - dx; scroll.scrollTop = pan.top - dy; } });
    addEventListener('pointercancel', () => { pan = null; });
    addEventListener('pointerup', () => {
      const p = pan; pan = null; if (!p || !box.open) return;
      if (!p.far) { if (p.page) zoomTo(zoom > 1 ? 1 : 2); else box.close(); }
    });
    let touch = null;
    scroll.addEventListener('touchstart', (e) => { touch = e.touches.length === 1 && zoom === 1 ? e.touches[0].clientX : null; }, { passive: true });
    scroll.addEventListener('touchend', (e) => { if (touch === null) return; const d = e.changedTouches[0].clientX - touch; touch = null; if (Math.abs(d) > 50) go(d < 0 ? 1 : -1); });
    addEventListener('resize', () => { if (box.open) { fit(); clearTimeout(timer); timer = setTimeout(sharpen, 200); } });
    box.addEventListener('close', () => { turnNo++; clearTimeout(timer); sheet.replaceChildren(); if (id !== null) { focusId = id; refresh(); const r = cards.get(id)?.root; r?.scrollIntoView({ block: 'nearest' }); r?.focus({ preventScroll: true }); } });
    return { open };
  })();

  /* ---- about ---- */
  $('about-open').onclick = () => { if (!$('licence-text').textContent) $('licence-text').textContent = $('licences').textContent; $('about').showModal(); };
  $('about-close').onclick = () => $('about').close();
  if (location.hostname === 'paperjam.steronz.com') for (const a of document.querySelectorAll('#donate, .thanks')) a.hidden = false; // only on the website, never in a downloaded copy
  if (/^https?:$/.test(location.protocol)) for (const a of document.querySelectorAll('a.offline')) { a.href = location.pathname; a.hidden = false; a.closest('.offline-row')?.removeAttribute('hidden'); }

  /* ---- merging ---- */
  const size = (n) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0)} MB`);
  const options = () => ({ forms: $('opt-forms').checked, bookmarks: $('opt-bookmarks').checked, attachments: $('opt-attachments').checked, check: $('opt-check').checked });
  let last = null, jamming = false;
  function download() { const a = el('a'); a.href = URL.createObjectURL(new Blob([last.bytes], { type: 'application/octet-stream' })); a.download = last.name; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); }

  /* Chrome and Edge can show a real save dialog. Other browsers get a name box and a download. */
  /* Suggest “Invoice_merged_2026-12-30”, after the first page's file. */
  const clean = (s) => s.trim().replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '-');
  function autoName() { const d = new Date(), two = (n) => String(n).padStart(2, '0'); return `${clean(items[0]?.src.name || 'PDF').slice(0, 100).trim()}_merged_${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; }
  let renamed = false; $('outname').oninput = () => { renamed = !!$('outname').value.trim(); };

  const canPick = typeof window.showSaveFilePicker === 'function'; $('name-box').hidden = canPick;
  const CANCELLED = Symbol('cancelled');
  /* Browsers forget the dialog's folder for a page opened from disk, so keep the last saved file ourselves: the dialog can start next to it. */
  const store = (mode, act) => new Promise((ok, no) => {
    const r = indexedDB.open('paper-jam', 1); r.onupgradeneeded = () => r.result.createObjectStore('saved'); r.onerror = () => no(r.error);
    r.onsuccess = () => { try { const t = r.result.transaction('saved', mode), q = act(t.objectStore('saved')); t.oncomplete = () => { r.result.close(); ok(q.result); }; t.onerror = t.onabort = () => no(t.error); } catch (e) { r.result.close(); no(e); } };
  });
  let lastPlace = null;
  if (canPick) store('readonly', (s) => s.get('place')).then((p) => { lastPlace ??= p || null; }).catch(() => {});
  function rememberPlace(place) { lastPlace = place; store('readwrite', (s) => s.put(place, 'place')).catch(() => {}); }
  async function pickPlace(name, startIn = lastPlace || 'desktop') {
    try { return await showSaveFilePicker({ startIn, suggestedName: name, types: [{ description: 'PDF', accept: { 'application/pdf': ['.pdf'] } }] }); } catch (e) { if (e.name === 'AbortError') return CANCELLED; console.warn(e); return startIn === 'desktop' ? null : pickPlace(name, 'desktop'); }
  }
  /** The dialog leaves an empty file behind; take it away again if nothing was written. */
  async function tidy(place) { try { if ((await place.getFile()).size === 0) await place.remove(); } catch { /* nothing to tidy */ } }
  async function writeTo(place) {
    if (!place) { download(); return true; }
    try { const out = await place.createWritable(); await out.write(last.bytes); await out.close(); last.name = place.name; rememberPlace(place); return true; } catch (e) {
      console.error(e); await tidy(place);
      toast(`“${place.name}” could not be saved. It may be open in another program.`, { bad: true, sticky: true, action: 'Save somewhere else', run: saveCopy }); return false;
    }
  }
  async function saveCopy() {
    const place = canPick ? await pickPlace(last.name) : null; if (place === CANCELLED) return;
    if (await writeTo(place) && place) toast(`Saved ${last.name}.`);
  }

  $('merge').onclick = async () => {
    if (jamming) return; jamming = true;
    try { await jam(); } finally { jamming = false; }
  };
  async function jam() {
    const list = items.map((i) => ({ ...i })), n = list.length; let cancelled = false, did = 0, total = n;
    const auto = autoName(), typed = clean($('outname').value) || auto;
    // Ask first: browsers only allow the dialog straight after a click.
    const place = canPick ? await pickPlace(last?.auto === auto ? last.name : auto + '.pdf') : null; if (place === CANCELLED) return;
    const name = place ? place.name.replace(/\.pdf$/i, '') : typed;
    const show = (title, verb) => { $('pg-title').textContent = title; $('pg-bar').value = did / total; $('pg-text').textContent = `${verb} ${Math.min(did + 1, total).toLocaleString()} of ${plural(total, 'page')}`; };
    let title = 'Jamming your pages together', verb = 'Adding';
    $('pg-skip').hidden = true; show(title, verb); $('progress').showModal();
    $('pg-skip').onclick = () => { cancelled = true; $('pg-skip').hidden = true; };
    try {
      const r = await engine.build(list, { ...options(), title: name, cancelled: () => cancelled }, (what, k) => {
        if (what === 'start-merge') { did = 0; total = n; title = 'Jamming your pages together'; verb = 'Adding'; $('pg-skip').hidden = true; } else if (what === 'start-check') { did = 0; total = k; title = 'Checking the result'; verb = 'Comparing'; $('pg-skip').hidden = cancelled; } else did += k;
        show(title, verb);
      });
      last = { bytes: r.bytes, name: name + '.pdf', auto };
      if (!await writeTo(place)) { $('progress').close(); return; }
      $('dn-title').textContent = `${last.name} is ${place ? 'saved' : 'ready'}`; $('dn-again').textContent = place ? 'Save another copy' : 'Download again';
      const all = r.stats.checked >= n && !cancelled && options().check;
      $('dn-text').textContent = `${plural(n, 'page')}, ${size(r.bytes.length)}. ${all ? 'Every page was checked against its original.' : r.stats.checked ? `${r.stats.checked.toLocaleString()} of ${plural(n, 'page')} could be checked against the original.` : ''}`;
      const notes = new Map(r.notes); for (const s of new Set(list.map((i) => i.src))) if (s.notes.has('repaired')) { if (!notes.has('repaired')) notes.set('repaired', new Set()); notes.get('repaired').add(s.name); }
      $('dn-notes').replaceChildren(...[...notes].map(([c, names]) => el('li', '', `${[...names].slice(0, 3).join(', ')}${names.size > 3 ? ` and ${names.size - 3} more` : ''}: ${NOTES[c]}`)));
      $('progress').close(); $('done').showModal();
    } catch (e) { console.error(e); if (place) await tidy(place); $('progress').close(); toast(`Merging failed. ${e.message}`, { bad: true, sticky: true }); }
  }
  $('progress').addEventListener('cancel', (e) => e.preventDefault());
  $('dn-again').onclick = saveCopy; $('dn-close').onclick = () => $('done').close();
  addEventListener('beforeunload', (e) => { if (items.length && !last) e.preventDefault(); });

  /* used by the test suite */
  window.__app = { ready, addFiles, get items() { return items; }, get sources() { return sources; }, engine: () => engine };
  refresh();
})();
