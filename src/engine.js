/* Ties the reader, the merger and pdf.js together:
 * open a file, draw previews, build the merged PDF, then check every page of it. */
async function createEngine() {
  /* ---- unpack the bundled libraries ---- */
  const jsUrl = (bytes) => URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }));
  const code = unpack('lib-code'), [L, P] = await Promise.all([import(jsUrl(code.pdflib)), import(jsUrl(code.pdfjs))]);
  const workerUrl = jsUrl(code.worker);

  /* Fonts, character maps and image decoders are unpacked the first time a file needs one of that kind. */
  const packs = {};
  class Assets {
    async fetch({ filename }) {
      const id = /\.bcmap$/.test(filename) ? 'lib-cmaps' : /\.wasm$/.test(filename) ? 'lib-wasm' : 'lib-fonts', f = (packs[id] ??= unpack(id))[filename];
      if (!f) throw new Error('No bundled asset ' + filename);
      return f.slice();
    }
  }

  const R = createReader(L), M = createMerger(L, R), { Source } = R;
  const workers = [], maxWorkers = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) >> 1));
  let turn = 0;
  const startWorker = () => new Promise((ok) => {
    try {
      const w = new Worker(workerUrl), t = setTimeout(() => ok(null), 15000);
      w.addEventListener('message', () => { clearTimeout(t); ok(w); }, { once: true });
      w.addEventListener('error', () => { clearTimeout(t); ok(null); }, { once: true });
    } catch { ok(null); }
  });
  const first = await startWorker();
  const addWorker = (w) => { const slot = { w, pdf: new P.PDFWorker(w ? { port: w, verbosity: 0 } : { verbosity: 0 }), docs: 0 }; workers.push(slot); return slot; };
  if (first) addWorker(first);
  else {                                     // no workers here: slower, but everything still works
    const s = document.createElement('script'); s.src = workerUrl;
    await new Promise((ok, no) => { s.onload = ok; s.onerror = no; document.head.append(s); });
    for (let i = 0; i < 100 && !globalThis.pdfjsWorker; i++) await new Promise((r) => setTimeout(r, 20));
    addWorker(null);
  }
  /* A difficult page can keep a worker busy for minutes, and every other file given to that worker would wait for it.
   * So ask who is free first, and add another worker when nobody answers. */
  const answers = (slot, ms) => new Promise((ok, no) => {
    const done = (yes) => { clearTimeout(t); slot.w.removeEventListener('message', hear); if (yes) ok(slot); else no(new Error('busy')); };
    const hear = (e) => { if (e.data === 'pong') done(true); }, t = setTimeout(done, ms, false);
    slot.w.addEventListener('message', hear); slot.w.postMessage('ping');
  });
  async function worker() {
    if (!first) return workers[0];
    if (workers.length < maxWorkers && turn >= workers.length) { turn++; return addWorker(new Worker(workerUrl)); }
    const at = turn++ % workers.length, order = [...workers.slice(at), ...workers.slice(0, at)], free = (ms) => Promise.any(order.map((s) => answers(s, ms))).catch(() => null);
    return await free(1000) || (workers.length < maxWorkers + 3 ? addWorker(new Worker(workerUrl)) : await free(20000) || order[0]);
  }
  /* Nothing left to do for this worker, but still busy: stop it. */
  async function stopIfStuck(slot) {
    if (!slot.w || slot.docs || await answers(slot, 3000).catch(() => null) || slot.docs || !workers.includes(slot)) return;
    if (workers.length === 1) addWorker(new Worker(workerUrl));
    workers.splice(workers.indexOf(slot), 1); slot.pdf.destroy(); slot.w.terminate();
  }
  const slotOf = new WeakMap();
  function drop(task) {
    const slot = slotOf.get(task); if (!slot) return;
    slotOf.delete(task); task.destroy().catch(() => {}); slot.docs--; stopIfStuck(slot);
  }

  /* Browsers stop animation frames in hidden tabs, which would freeze a merge when you switch away. */
  const realFrame = window.requestAnimationFrame.bind(window), chan = new MessageChannel(), late = new Map();
  let frameId = 1e9;
  chan.port1.onmessage = () => { const run = [...late.values()]; late.clear(); for (const f of run) f(performance.now()); };
  window.requestAnimationFrame = (cb) => {
    const id = ++frameId; late.set(id, cb);
    if (document.hidden) chan.port2.postMessage(0); else realFrame(() => { const f = late.get(id); if (f) { late.delete(id); f(performance.now()); } });
    return id;
  };
  window.cancelAnimationFrame = (id) => late.delete(id);
  document.addEventListener('visibilitychange', () => { if (document.hidden && late.size) chan.port2.postMessage(0); });

  const within = (p, ms, what) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(what + ' timed out')), ms); })]).finally(() => clearTimeout(t)); };

  async function openPreview(bytes, password) {
    const slot = await worker(); slot.docs++;
    const task = P.getDocument({
      data: bytes.slice(), password: password || undefined, worker: slot.pdf, BinaryDataFactory: Assets, useWorkerFetch: false, useSystemFonts: false,
      cMapUrl: 'x/', cMapPacked: true, standardFontDataUrl: 'x/', wasmUrl: 'x/', enableXfa: true, verbosity: 0, stopAtErrors: false, maxImageSize: 2 ** 28,
    });
    slotOf.set(task, slot);
    try { return await within(task.promise, 45000, 'Opening'); } catch (e) { drop(task); throw e; }
  }

  /* XFA forms are drawn through an SVG picture, which cannot see page fonts. Keep the data so it can be put inside. */
  const xfaFonts = new Map(), PageFontFace = window.FontFace;
  window.FontFace = class extends PageFontFace {
    constructor(family, data, css) {
      if (/PdfJS-XFA/.test(family) && typeof data !== 'string') { const d = new Uint8Array(data.buffer || data, data.byteOffset || 0, data.byteLength).slice(); xfaFonts.set([family, css?.weight, css?.style].join(), { family, css, d }); }
      super(family, data, css);
    }
  };
  const fontRules = (html) => [...xfaFonts.values()].filter((f) => html.includes(f.family.replace(/^"|"$/g, ''))).map((f) => {
    if (!f.url) { let s = ''; for (let i = 0; i < f.d.length; i += 32768) s += String.fromCharCode.apply(null, f.d.subarray(i, i + 32768)); f.url = 'data:font/opentype;base64,' + btoa(s); }
    return `@font-face{font-family:${f.family};src:url(${f.url});font-weight:${f.css?.weight || 'normal'};font-style:${f.css?.style || 'normal'}}`;
  }).join('');

  /* ---- opening ---- */
  function sniff(b) {
    const s = R.latin1(b, 0, Math.min(b.length, 1024)), t = s.trimStart().toLowerCase();
    if (!b.length) return 'is empty (0 bytes)';
    if (b.every((x) => x === 0)) return 'contains only zeros, so the download or copy probably failed';
    if (s.startsWith('PK\x03\x04')) return 'is a ZIP or Office file, not a PDF. If it is a document, export it as PDF first';
    if (s.startsWith('\xD0\xCF\x11\xE0')) return 'is an old Office file, not a PDF. Export it as PDF first';
    if (s.startsWith('\x89PNG') || s.startsWith('\xFF\xD8\xFF') || s.startsWith('GIF8') || /^(II\*\0|MM\0\*)/.test(s) || (s.startsWith('RIFF') && s.slice(8, 12) === 'WEBP')) return 'is an image, not a PDF';
    if (t.startsWith('<!doctype html') || t.startsWith('<html')) return 'is a web page saved with a .pdf name. Try downloading it again';
    if (t.startsWith('%!ps')) return 'is a PostScript file, not a PDF';
    if (t.startsWith('{\\rtf')) return 'is an RTF document, not a PDF';
    if (R.indexOf(b, '%PDF-', 0, Math.min(b.length, 65536)) < 0) return 'is not a PDF';
    return 'is too damaged to read. No pages could be recovered';
  }

  let nextId = 1;
  /** ask(name, wasWrong) resolves to a password, or null to skip the file. */
  async function open(name, bytes, ask) {
    const src = { id: nextId++, name, size: bytes.length, notes: new Set(), sigs: new Map(), reader: null, doc: null };
    let password = '', asked = false;
    while (true) {
      try { src.reader = Source.open(bytes, password); break; } catch (e) {
        if (e.name === 'NeedPassword') {
          password = await ask(name, asked); asked = true;
          if (password === null) throw Object.assign(new Error('was skipped because it needs a password'), { skipped: true });
          continue;
        }
        if (e.name === 'Unsupported') {
          throw new Error(e.message === 'certificate' ? 'is locked with a certificate, so only the certificate holder can open it. Print it to PDF from the app that opens it'
            : e.message === 'drm' ? 'is protected by third-party copy protection (DRM) and can only be opened in that vendor’s app' : 'uses a kind of encryption that is not supported');
        }
        break;
      }
    }
    try { src.doc = await openPreview(bytes, password); } catch (e) {
      src.previewError = e;
      if (!src.reader && e.name === 'PasswordException') throw new Error('needs a password, and its encryption is damaged');
    }
    if (!src.reader && !src.doc) throw new Error(sniff(bytes));
    const { reader } = src; let { doc } = src;
    if (doc && !doc.numPages) { drop(doc.loadingTask); doc = src.doc = null; if (!reader) throw new Error('has no pages'); }

    const readRefs = async (d) => {
      const refs = [];
      for (let i = 0; i < d.numPages; i += 64) refs.push(...await Promise.all(Array.from({ length: Math.min(64, d.numPages - i) }, (_, k) => d.getPage(i + k + 1).then((p) => p.ref?.num || 0, () => 0))));
      return refs;
    };
    if (doc) {
      src.xfa = doc.isPureXfa;
      if (reader && !src.xfa) {
        const refs = await readRefs(doc), own = reader.pages(), nums = new Set(own.map((p) => p.num));
        if (!own.length && !refs.some(Boolean)) throw new Error('is too damaged to read. No pages could be recovered');
        const same = own.length === refs.length && refs.every((n, i) => !n || own[i].num === n);
        // On damaged page lists pdf.js can lose pages that our reader finds. Then preview a cleaned-up copy instead.
        if (!same && own.length >= refs.filter(Boolean).length && refs.every((n) => !n || nums.has(n))) await previewCleanCopy(src);
        else reader.alignPages(refs);
      }
    } else if (await previewCleanCopy(src)) src.notes.add('repaired');
    if (src.doc) src.numPages = src.doc.numPages;
    else { src.numPages = reader.pages().length; src.notes.add('no-preview'); }
    if (!src.numPages) throw new Error('has no pages');

    if (reader) {
      if (reader.encrypted) src.notes.add(password ? 'password' : reader.permissions !== undefined && (reader.permissions & 0xF3C) !== 0xF3C ? 'restricted' : 'encrypted');
      if (reader.repaired) src.notes.add('repaired');
      const acro = reader.root && reader.dict(reader.root, 'AcroForm');
      if (src.xfa) src.notes.add('xfa');
      else if (acro && reader.get(acro, 'XFA')) src.notes.add('xfa-dropped');
      if (reader.root && reader.dict(reader.root, 'Collection')) { src.attached = attachedPdfs(reader); src.notes.add('portfolio'); }
    }
    src.restore = () => (src.alt ??= rebuildWithPdfjs(src));
    return src;
  }

  async function previewCleanCopy(src) {
    const n = src.reader.pages().length; if (!n) return false;
    try {
      const { bytes } = await M.merge(Array.from({ length: n }, (_, page) => ({ src, page, rot: 0 })), { forms: true });
      const doc = await openPreview(bytes);
      if (doc.numPages !== n) { drop(doc.loadingTask); return false; }
      if (src.doc) drop(src.doc.loadingTask); src.doc = doc; src.clean = true;
      return true;
    } catch { return false; }
  }

  function attachedPdfs(reader) {
    const out = [];
    for (const [k, v] of reader.names('EmbeddedFiles')) {
      try {
        const spec = reader.r(v), ef = reader.dict(spec, 'EF'), st = reader.get(ef, 'UF') || reader.get(ef, 'F');
        const name = R.textOf(reader.get(spec, 'UF') || reader.get(spec, 'F')) || R.textOf(k), data = reader.decode(st);
        if (R.indexOf(data, '%PDF-', 0, 1024) >= 0) out.push({ name, bytes: data.slice() });
      } catch { /* not a usable attachment */ }
    }
    return out;
  }

  /** Second opinion: have pdf.js write the file out again from what it understood. */
  async function rebuildWithPdfjs(src) {
    if (!src.doc || src.xfa || src.clean) return null;
    try {
      const out = await within(src.doc.extractPages([{ document: null }]), 60000, 'Rebuild');
      if (!out) return null;
      const reader = Source.open(new Uint8Array(out), '');
      return reader.pages().length === src.doc.numPages ? { id: src.id + '-alt', name: src.name, reader } : null;
    } catch { return null; }
  }

  /* ---- drawing ---- */
  const VIEW = 640;           // long side of a preview, in pixels
  const canvasFor = (w, h) => Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) });

  async function draw(doc, pageIndex, { long = VIEW, scale, unrotate = 0, timeout = 25000, area = Infinity } = {}) {
    const page = await within(doc.getPage(pageIndex + 1), timeout, 'Page');
    const rotation = (((page.rotate - unrotate) % 360) + 360) % 360, base = page.getViewport({ scale: 1, rotation });
    const s = Math.min(Math.sqrt(area / (base.width * base.height)), scale ?? Infinity, scale ? 6000 / Math.max(base.width, base.height) : long / Math.max(base.width, base.height));
    const vp = page.getViewport({ scale: s, rotation }), canvas = canvasFor(vp.width, vp.height);
    if (doc.isPureXfa) { await drawXfa(doc, page, canvas); return { canvas, width: base.width, height: base.height }; }
    const task = page.render({ canvas, viewport: vp, background: '#fff' });
    try { await within(task.promise, timeout, 'Drawing'); } catch (e) { task.cancel(); throw e; } finally { page.cleanup(); }
    return { canvas, width: base.width, height: base.height };
  }

  async function drawXfa(doc, page, canvas) {
    const vp = page.getViewport({ scale: 1 }), div = document.createElement('div'), xfaHtml = await page.getXfa();
    if (xfaHtml) P.XfaLayer.render({ viewport: vp.clone({ dontFlip: true }), div, xfaHtml, annotationStorage: doc.annotationStorage, linkService: { addLinkAttributes() {} }, intent: 'print' });
    div.style.transform = 'none'; div.className = 'xfaLayer';
    for (const img of div.querySelectorAll('img')) if (!img.src.startsWith('data:')) img.remove();
    for (const e of div.querySelectorAll('[style*="font-family"]')) e.style.fontFamily += ', Arial, sans-serif';
    const body = new XMLSerializer().serializeToString(div), css = fontRules(body) + document.getElementById('xfa-css').textContent;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${canvas.width}" height="${canvas.height}" viewBox="0 0 ${vp.width} ${vp.height}"><foreignObject width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml"><style>${css.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</style>${body}</div></foreignObject></svg>`;
    const img = new Image(); img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    await within(img.decode(), 20000, 'Form drawing');
    const g = canvas.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, canvas.width, canvas.height); g.drawImage(img, 0, 0, canvas.width, canvas.height);
  }

  /* a small grey copy of a page, used to tell whether two pages look alike */
  const GRID = 56;
  function signature(canvas) {
    const c = canvasFor(GRID, GRID), g = c.getContext('2d', { willReadFrequently: true });
    g.imageSmoothingQuality = 'high'; g.fillStyle = '#fff'; g.fillRect(0, 0, GRID, GRID); g.drawImage(canvas, 0, 0, GRID, GRID);
    const d = g.getImageData(0, 0, GRID, GRID).data, out = new Uint8Array(GRID * GRID * 3);
    for (let i = 0, o = 0; i < d.length; i += 4) { out[o++] = d[i]; out[o++] = d[i + 1]; out[o++] = d[i + 2]; }
    out.ratio = canvas.width / canvas.height;
    return out;
  }
  function difference(a, b) {
    if (Math.abs(a.ratio - b.ratio) > 0.02 * a.ratio + 0.01) return 1;
    let off = 0; for (let i = 0; i < a.length; i++) if (Math.abs(a[i] - b[i]) > 20) off++;
    return off / a.length;
  }
  const LIMIT = 0.004;

  async function preview(src, page) {
    if (!src.doc || page >= src.doc.numPages) throw new Error('No preview');
    if (src.sigs.get(page) === null) throw new Error('No preview');
    let r; try { r = await draw(src.doc, page); } catch (e) { src.sigs.set(page, null); throw e; }
    if (!src.sigs.has(page)) src.sigs.set(page, signature(r.canvas));
    return r;
  }

  /** One page at whatever size the viewer needs, within what every browser's canvas can hold. */
  function view(src, page, long) {
    if (!src.doc || page >= src.doc.numPages) return Promise.reject(new Error('No preview'));
    return draw(src.doc, page, { long: Math.min(long, 8000), area: 16e6 });
  }

  async function asImage(src, page) {
    const r = await draw(src.doc, page, { scale: 200 / 72, timeout: 60000 });
    const blob = await new Promise((ok, no) => r.canvas.toBlob((b) => (b ? ok(b) : no(new Error('Image export failed'))), 'image/jpeg', 0.92));
    const out = { jpeg: new Uint8Array(await blob.arrayBuffer()), width: r.canvas.width, height: r.canvas.height, w: r.width, h: r.height };
    r.canvas.width = 0;
    return out;
  }

  /* ---- merging ---- */
  /** items: [{src, page, rot}] */
  async function build(items, opts, progress = () => {}) {
    const mode = items.map((it) => (it.src.xfa ? 'image' : it.src.reader?.pages()[it.page] ? 'direct' : 'alt'));
    const notes = new Map();                           // code -> Set of source names
    const note = (code, src) => { if (!notes.has(code)) notes.set(code, new Set()); notes.get(code).add(src.name); };
    const byId = new Map(items.map((it) => [String(it.src.id), it.src]));
    const images = new Map(), stats = { alt: 0, image: 0, unchecked: 0, checked: 0 };

    const compose = async (list, idx) => {
      const out = [];
      for (const i of idx) {
        const it = list[i];
        if (mode[i] === 'alt') { const alt = await it.src.restore(); if (alt) { out.push({ ...it, src: alt }); continue; } mode[i] = 'image'; }
        if (mode[i] === 'image') {
          if (!images.has(i)) images.set(i, await asImage(it.src, it.page).catch(() => ({ blank: true, w: 612, h: 792 })));
          out.push({ ...it, image: images.get(i) }); progress('merge', 1); continue;
        }
        out.push(it);
      }
      return M.merge(out, opts, (n) => progress('merge', n));
    };
    const all = items.map((_, i) => i);
    const run = async () => {
      progress('start-merge');
      try { return await compose(items, all); } catch (e) {
        if (e instanceof RangeError && /alloc|length/i.test(e.message)) throw new Error('The merged file is too large for this browser’s memory. Try merging it in parts.');
        // find which file is at fault, and take the other route for that one
        let found = false;
        for (const id of new Set(items.map((it) => it.src.id))) {
          const idx = all.filter((i) => items[i].src.id === id);
          for (const next of ['alt', 'image']) {
            try { await compose(items, idx); break; } catch { found = true; for (const i of idx) mode[i] = items[i].src.doc ? next : mode[i]; }
          }
        }
        if (!found) throw e;
        return compose(items, all);
      }
    };

    let result = await run(), pending = opts.check === false ? [] : all;
    for (let round = 0; pending.length && round < 3; round++) {
      progress('start-check', pending.length);
      let doc; const bad = [];
      try { doc = await openPreview(result.bytes); } catch { doc = null; }
      if (!doc || doc.numPages !== items.length) throw new Error('The merged file did not open correctly, so it was not saved.');
      const queue = [...pending];
      await Promise.all(Array.from({ length: 3 }, async () => {
        while (queue.length) {
          const i = queue.shift(), it = items[i]; progress('check', 1);
          if (opts.cancelled?.()) { queue.length = 0; return; }
          if (mode[i] === 'image') { stats.checked++; continue; }
          let want;
          try { want = it.src.sigs.get(it.page); if (!want) { const r = await preview(it.src, it.page); r.canvas.width = 0; want = it.src.sigs.get(it.page); } } catch { stats.unchecked++; continue; }
          let diff = 1;
          try { const r = await draw(doc, i, { unrotate: it.rot || 0 }); diff = difference(want, signature(r.canvas)); r.canvas.width = 0; } catch (e) { if (/timed out/.test(e.message)) { stats.unchecked++; continue; } /* otherwise it counts as different */ }
          if (diff > LIMIT) bad.push([i, diff]); else stats.checked++;
        }
      }));
      drop(doc.loadingTask);
      if (!bad.length) break;
      for (const [i, d] of bad) { (stats.bad ??= []).push([items[i].src.name, items[i].page + 1, mode[i], +d.toFixed(4)]); mode[i] = mode[i] === 'direct' ? 'alt' : 'image'; }
      pending = bad.map((b) => b[0]);
      result = await run();
    }
    mode.forEach((m, i) => { if (m === 'alt') stats.alt++; if (m === 'image') { stats.image++; note(images.get(i)?.blank ? 'unreadable' : items[i].src.xfa ? 'xfa' : 'as-image', items[i].src); } });
    for (const n of result.notes) { const s = byId.get(String(n.src).replace('-alt', '')); if (s) note(n.code, s); }
    return { bytes: result.bytes, notes, stats };
  }

  function close(src) { if (src.doc) drop(src.doc.loadingTask); src.doc = src.reader = null; }
  return { open, preview, view, build, close, sniff };
}
