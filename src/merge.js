/* Merge pages from several Sources into one new PDF.
 *
 * Page content is copied byte for byte. Everything that ties pages together
 * (forms, links, layers, bookmarks, attachments) is rebuilt for the new file.
 */
function createMerger(L, R) {
  const { PDFName, PDFNumber, PDFBool, PDFNull, PDFString, PDFHexString, PDFArray, PDFDict, PDFRef, PDFRawStream, PDFContext } = L;
  const N = (s) => PDFName.of(s);
  const text = (s) => PDFHexString.fromText(s);
  const isStr = (v) => v instanceof PDFString || v instanceof PDFHexString;
  const tick = () => new Promise((r) => setTimeout(r));
  const SKIP_TYPES = new Set(['Catalog', 'Pages', 'Page', 'StructTreeRoot', 'StructElem'].map(N));
  const K = Object.fromEntries(['Type', 'Parent', 'Kids', 'S', 'D', 'SD', 'Dest', 'GoTo', 'Length', 'Filter', 'DecodeParms', 'Crypt', 'StructParent', 'StructParents', 'DA', 'T', 'Subtype', 'URI'].map((k) => [k, N(k)]));

  /** items: [{src, page, rot, image?}]  src: {id, name, reader}  opts: {bookmarks (one per file; those already in the files are always kept), forms, attachments, title} */
  async function merge(items, opts, onProgress = () => {}) {
    const D = PDFContext.create();
    const notes = [];
    const arr = (list) => { const a = PDFArray.withContext(D); for (const x of list) a.push(x); return a; };
    const obj = (o) => { const d = PDFDict.withContext(D); for (const k in o) if (o[k] !== undefined && o[k] !== null) d.set(N(k), typeof o[k] === 'number' ? PDFNumber.of(o[k]) : typeof o[k] === 'string' ? N(o[k]) : o[k]); return d; };

    const outPages = items.map(() => D.nextRef());
    const groups = new Map();
    items.forEach((it, i) => {
      let g = groups.get(it.src.id);
      if (!g) groups.set(it.src.id, (g = { src: it.src, uses: [], first: outPages[i] }));
      if (!it.image) g.uses.push({ page: it.page, out: outPages[i], rot: it.rot || 0 });
      else g.image = true;
    });

    const form = { roots: [], names: new Set(), fonts: new Map(), dr: new Map(), co: [], needAp: false };
    const layers = { all: [], off: [], order: [], locked: [], rb: [], as: [] };
    const scripts = [], files = [], outline = [];
    let done = 0;

    for (const g of groups.values()) {
      if (g.uses.length) await copyGroup(g);
      else if (opts.bookmarks) outline.push({ title: g.src.name, dest: arr([g.first, N('Fit')]), kids: [] });
    }

    items.forEach((it, i) => { if (it.image) D.assign(outPages[i], imagePage(it)); });

    /* ---------------------------------------------------------------- */
    async function copyGroup(g) {
      const S = g.src.reader, map = new Map(), queue = [], pageNums = new Map();
      for (const p of S.pages()) if (p && p.num) pageNums.set(p.num, PDFNull);
      for (const u of g.uses) { const p = S.pages()[u.page]; if (p.num && pageNums.get(p.num) === PDFNull) pageNums.set(p.num, u.out); }
      const F = planForm();

      function mapRef(ref) {
        const num = ref.objectNumber;
        if (pageNums.has(num)) return pageNums.get(num);
        if (map.has(num)) return map.get(num);
        const o = S.fetch(num);
        if (o === undefined || o === PDFNull) { map.set(num, PDFNull); return PDFNull; }
        if (o instanceof PDFRef) { map.set(num, PDFNull); const t = mapRef(o); map.set(num, t); return t; }
        if (o instanceof PDFDict && SKIP_TYPES.has(S.r(o.get(K.Type)))) { map.set(num, PDFNull); return PDFNull; }
        const nr = D.nextRef(); map.set(num, nr); queue.push([num, nr, o]);
        return nr;
      }
      function copy(v, depth = 0) {
        if (v instanceof PDFRef) return mapRef(v);
        if (depth > 500) return PDFNull;
        if (v instanceof PDFDict) return copyDict(v, 0, depth);
        if (v instanceof PDFArray) { const a = PDFArray.withContext(D); for (const x of v.asArray()) a.push(copy(x, depth + 1)); return a; }
        if (v instanceof PDFRawStream) return D.register(copyStream(v));
        return v;
      }
      function copyDict(d, num, depth = 0) {
        const goTo = S.r(d.get(K.S)) === K.GoTo && d.has(K.D);
        let dest;
        if (goTo) { dest = destination(d.get(K.D)); if (!dest) return PDFNull; }
        const out = PDFDict.withContext(D), field = num ? F.keep.get(num) : undefined;
        if (S.r(d.get(K.Type)) !== undefined && SKIP_TYPES.has(S.r(d.get(K.Type)))) return PDFNull;
        for (const [k, v] of d.entries()) {
          if (k === K.StructParent || k === K.StructParents) continue;
          if (goTo && (k === K.D || k === K.SD)) continue;
          if (k === K.Dest && !(S.r(v) instanceof PDFRawStream)) { const t = destination(v); if (t) out.set(k, t); continue; }
          if (field && (k === K.Kids || k === K.Parent)) continue;
          if (k === K.URI && S.uriBase && isStr(S.r(v))) { out.set(k, absoluteUri(S.r(v))); continue; }
          if (k === K.DA && F.renamed.size && isStr(S.r(v))) { out.set(k, F.da(S.r(v))); continue; }
          const c = copy(v, depth + 1);
          if (c !== PDFNull) out.set(k, c);
        }
        if (dest) out.set(K.D, dest);
        if (field) {
          if (field.parent) out.set(K.Parent, mapRef(PDFRef.of(field.parent)));
          if (field.kids.length) out.set(K.Kids, arr(field.kids.map((n) => mapRef(PDFRef.of(n)))));
          if (!field.parent) F.finishRoot(out, d);
        }
        return out;
      }
      function copyStream(st) {
        const out = PDFDict.withContext(D);
        let skipCrypt = false;
        const f = S.r(st.dict.get(K.Filter));
        if (f === K.Crypt || (f instanceof PDFArray && f.asArray().some((x) => S.r(x) === K.Crypt))) skipCrypt = true;
        for (const [k, v] of st.dict.entries()) {
          if (k === K.Length || k === K.StructParent || k === K.StructParents) continue;
          if (skipCrypt && (k === K.Filter || k === K.DecodeParms)) continue;
          const c = copy(v, 1);
          if (c !== PDFNull) out.set(k, c);
        }
        if (skipCrypt && f instanceof PDFArray) {
          const p = S.r(st.dict.get(K.DecodeParms)), keepIdx = f.asArray().map((x, i) => i).filter((i) => S.r(f.asArray()[i]) !== K.Crypt);
          out.set(K.Filter, arr(keepIdx.map((i) => copy(f.asArray()[i]))));
          if (p instanceof PDFArray) out.set(K.DecodeParms, arr(keepIdx.map((i) => (p.asArray()[i] ? copy(p.asArray()[i]) : PDFNull))));
        }
        return PDFRawStream.of(out, st.contents);
      }
      async function drain() {
        while (queue.length) {
          const [num, nr, o] = queue.pop();
          let c; try { c = o instanceof PDFRawStream ? copyStream(o) : o instanceof PDFDict ? copyDict(o, num) : copy(o); } catch (e) { console.warn('object', num, e); c = PDFNull; }
          D.assign(nr, c);
          if (++done % 3000 === 0) await tick();
        }
      }

      /** An explicit destination on a page that is in the output, or null. */
      function destination(v) {
        v = S.r(v);
        for (let i = 0; i < 5; i++) {
          if (isStr(v) || v instanceof PDFName) v = S.namedDest(v);
          else if (v instanceof PDFDict) v = S.get(v, 'D');
          else break;
        }
        if (!(v instanceof PDFArray) || !v.size()) return null;
        const list = v.asArray(); let target;
        if (list[0] instanceof PDFRef) target = pageNums.get(list[0].objectNumber);
        else if (list[0] instanceof PDFNumber) { const p = S.pages()[list[0].asNumber()]; target = p && pageNums.get(p.num); }
        if (!target || target === PDFNull) return null;
        const rest = list.slice(1).map((x) => { const y = S.r(x); return y instanceof PDFNumber || y instanceof PDFName ? y : PDFNull; });
        return arr([target, ...(rest.length ? rest : [N('Fit')])]);
      }
      function absoluteUri(v) {
        const s = R.latin1(v.asBytes());
        try { return PDFHexString.fromBytes(new TextEncoder().encode(/^[a-z][\w+.-]*:/i.test(s) ? s : new URL(s, S.uriBase).href)); } catch { return v; }
      }

      /* forms: which fields survive, given the pages that were chosen */
      function planForm() {
        const acro = S.root && S.dict(S.root, 'AcroForm');
        const P = { keep: new Map(), roots: [], renamed: new Map(), acro, signed: new Set(), da: (v) => v, finishRoot() {} };
        if (!S.uriBase && S.root) { const u = S.dict(S.root, 'URI'), base = u && S.get(u, 'Base'); if (isStr(base)) S.uriBase = R.latin1(base.asBytes()); }
        const parentOf = new Map(), rootOrder = [];
        if (acro) {
          const stack = (S.array(acro, 'Fields') || []).filter((x) => x instanceof PDFRef).map((x) => [x.objectNumber, 0]).reverse(), seen = new Set();
          while (stack.length) {
            const [n, par] = stack.pop();
            if (seen.has(n)) continue;
            seen.add(n); if (par) parentOf.set(n, par); else rootOrder.push(n);
            const d = S.r(PDFRef.of(n)); if (!(d instanceof PDFDict)) continue;
            for (const k of (S.array(d, 'Kids') || []).slice().reverse()) if (k instanceof PDFRef) stack.push([k.objectNumber, n]);
          }
        }
        P.parent = (n, d) => { const p = d.get(K.Parent); return p instanceof PDFRef && S.r(p) instanceof PDFDict ? p.objectNumber : parentOf.get(n) || 0; };
        /** FT and V may sit on an ancestor */
        P.inherited = (n, d, key) => {
          for (let i = 0; d && i < 40; i++) {
            const v = S.get(d, key); if (v !== undefined) return v;
            const p = P.parent(n, d); if (!p) return undefined;
            n = p; d = S.r(PDFRef.of(p));
          }
          return undefined;
        };
        P.isSigned = (n, d) => P.inherited(n, d, 'FT') === N('Sig') && P.inherited(n, d, 'V') instanceof PDFDict;
        P.add = (n) => {
          let child = 0;
          for (let i = 0; n && i < 40; i++) {
            let e = P.keep.get(n); const isNew = !e;
            const d = S.r(PDFRef.of(n)); if (!(d instanceof PDFDict)) break;
            if (isNew) P.keep.set(n, (e = { kids: [], parent: 0, order: S.array(d, 'Kids') }));
            if (child) { if (!e.kids.includes(child)) e.kids.push(child); P.keep.get(child).parent = n; }
            if (!isNew) break;
            const p = P.parent(n, d);
            if (!p || p === n || (P.keep.has(p) && ancestor(p, n))) { P.roots.push(n); break; }
            child = n; n = p;
          }
        };
        const ancestor = (n, of) => { for (let i = 0; n && i < 40; i++) { if (n === of) return true; n = P.keep.get(n)?.parent; } return false; };

        if (opts.forms) {
          for (const u of g.uses) {
            for (const a of S.array(S.pages()[u.page].dict, 'Annots') || []) {
              const d = S.r(a);
              if (!(a instanceof PDFRef) || !(d instanceof PDFDict) || S.nameOf(d, 'Subtype') !== 'Widget') continue;
              const n = a.objectNumber;
              if (P.isSigned(n, d)) { P.signed.add(n); continue; }
              if (P.inherited(n, d, 'FT') !== undefined) P.add(n);
            }
          }
          for (const e of P.keep.values()) if (e.order) { const pos = new Map(e.order.map((x, i) => [x instanceof PDFRef ? x.objectNumber : -1, i])); e.kids.sort((x, y) => (pos.get(x) ?? 1e9) - (pos.get(y) ?? 1e9)); }
          const at = new Map(rootOrder.map((n, i) => [n, i]));
          P.roots.sort((x, y) => (at.get(x) ?? 1e9) - (at.get(y) ?? 1e9));
        }
        return P;
      }

      function mergeForm() {
        if (!F.roots.length) return;
        const { acro } = F, da = acro && S.get(acro, 'DA'), q = acro && S.get(acro, 'Q');
        const dr = acro && S.dict(acro, 'DR');
        const describe = (v) => { const d = S.r(v); return d instanceof PDFDict ? [S.nameOf(d, 'BaseFont'), S.nameOf(d, 'Subtype'), S.nameOf(d, 'Encoding') || (S.get(d, 'Encoding') ? 'dict' : ''), S.dict(d, 'FontDescriptor') ? 1 : 0].join('|') : '?'; };
        if (dr) for (const [cat, val] of dr.entries()) {
          const dd = S.r(val), c = cat.decodeText();
          if (!(dd instanceof PDFDict)) continue;
          if (!form.dr.has(c)) form.dr.set(c, new Map());
          const have = form.dr.get(c);
          for (const [k, v] of dd.entries()) {
            const name = k.decodeText();
            if (!have.has(name)) { have.set(name, copy(v)); if (c === 'Font') form.fonts.set(name, describe(v)); continue; }
            if (c !== 'Font' || form.fonts.get(name) === describe(v)) continue;
            let i = 2; while (have.has(`${name}_${i}`) && form.fonts.get(`${name}_${i}`) !== describe(v)) i++;
            const nn = `${name}_${i}`;
            if (!have.has(nn)) { have.set(nn, copy(v)); form.fonts.set(nn, describe(v)); }
            F.renamed.set(name, nn);
          }
        }
        F.da = (v) => PDFHexString.fromBytes(Uint8Array.from(R.latin1(v.asBytes()).replace(/\/([^\s/<>[\](){}%]+)/g, (m, n) => (F.renamed.has(n) ? '/' + F.renamed.get(n) : m)), (c) => c.charCodeAt(0)));
        F.finishRoot = (out, d) => {
          if (isStr(da) && !out.has(K.DA)) out.set(K.DA, F.renamed.size ? F.da(da) : da);
          if (q instanceof PDFNumber && !out.has(N('Q'))) out.set(N('Q'), q);
          const t = R.textOf(S.get(d, 'T')); let name = t;
          for (let i = 2; t && form.names.has(name); i++) name = `${t}_${i}`;
          if (t) mine.push(name);
          if (name !== t) { out.set(K.T, text(name)); F.clash = true; }
        };
        const mine = [];
        for (const n of F.roots) form.roots.push(mapRef(PDFRef.of(n)));
        if (acro) {
          for (const c of S.array(acro, 'CO') || []) if (c instanceof PDFRef && F.keep.has(c.objectNumber)) form.co.push(mapRef(c));
          if (S.get(acro, 'NeedAppearances') === PDFBool.True) form.needAp = true;
        }
        F.close = () => {
          for (const n of mine) form.names.add(n);
          if (F.clash) notes.push({ src: g.src.id, code: 'renamed-fields' });
        };
        for (const [k, v] of S.names('JavaScript')) scripts.push([`${String(groups.size)}-${String(scripts.length).padStart(5, '0')}-${R.textOf(k)}`, copy(v)]);
      }

      /** A signature cannot stay valid in a new file, so keep only what it looks like. */
      function signatureStamp(d, pageRef) {
        const ap = S.dict(d, 'AP'), n = ap && ap.get(N('N')), rect = S.array(d, 'Rect');
        if (!n || !(S.r(n) instanceof PDFRawStream) || !rect) return null;
        const [a, b, c, e] = rect.map((x) => S.r(x)?.asNumber?.() ?? 0);
        if (Math.abs(c - a) < 0.5 || Math.abs(e - b) < 0.5) return null;
        return obj({ Type: 'Annot', Subtype: 'Stamp', Rect: arr([a, b, c, e].map((x) => PDFNumber.of(x))), F: 196, P: pageRef, AP: obj({ N: copy(n) }), Contents: text('Signature (no longer verifiable after merging)') });
      }

      mergeForm();
      for (const u of g.uses) {
        D.assign(u.out, copyPage(S.pages()[u.page], u));
        await drain();
        onProgress(1);
      }
      F.close?.();
      if (F.signed.size) notes.push({ src: g.src.id, code: 'signature' });

      function box(v) {
        v = S.r(v); if (!(v instanceof PDFArray) || v.size() < 4) return null;
        const n = v.asArray().slice(0, 4).map((x) => { x = S.r(x); return x instanceof PDFNumber ? x.asNumber() : NaN; });
        if (n.some((x) => !Number.isFinite(x)) || n[0] === n[2] || n[1] === n[3]) return null;
        return [Math.min(n[0], n[2]), Math.min(n[1], n[3]), Math.max(n[0], n[2]), Math.max(n[1], n[3])];
      }
      function copyPage(p, u) {
        const out = obj({ Type: 'Page' }), src = p.dict;
        const own = new Set(['Type', 'Parent', 'B', 'StructParents', 'Annots', 'Resources', 'MediaBox', 'CropBox', 'Rotate', 'Contents', 'Kids', 'Count'].map(N));
        for (const [k, v] of src.entries()) { if (own.has(k)) continue; const c = copy(v); if (c !== PDFNull) out.set(k, c); }
        const nums = (b) => arr(b.map((x) => PDFNumber.of(x)));
        const media = box(p.inh.MediaBox) || [0, 0, 612, 792], crop = box(p.inh.CropBox);
        out.set(N('MediaBox'), nums(media));
        if (crop && Math.min(crop[2], media[2]) > Math.max(crop[0], media[0]) && Math.min(crop[3], media[3]) > Math.max(crop[1], media[1])) out.set(N('CropBox'), nums(crop));
        const r0 = S.r(p.inh.Rotate), rot = (((Math.round((r0 instanceof PDFNumber && r0.asNumber() % 90 === 0 ? r0.asNumber() : 0) / 90) * 90 + u.rot) % 360) + 360) % 360;
        if (rot) out.set(N('Rotate'), PDFNumber.of(rot));
        const res = S.r(p.inh.Resources);
        out.set(N('Resources'), res instanceof PDFDict ? copy(p.inh.Resources) : PDFDict.withContext(D));
        const c = src.get(N('Contents')), cr = S.r(c);
        if (cr instanceof PDFRawStream) out.set(N('Contents'), copy(c));
        else if (cr instanceof PDFArray) out.set(N('Contents'), arr(cr.asArray().filter((x) => S.r(x) instanceof PDFRawStream).map((x) => copy(x))));

        const annots = [];
        for (const a of S.array(src, 'Annots') || []) {
          const d = S.r(a); if (!(d instanceof PDFDict)) continue;
          const isWidget = S.nameOf(d, 'Subtype') === 'Widget', num = a instanceof PDFRef ? a.objectNumber : 0;
          if (isWidget) {
            if (F.signed.has(num) || (opts.forms && F.isSigned(num, d))) { const s = signatureStamp(d, u.out); F.signed.add(num); if (s) annots.push(D.register(s)); continue; }
            if (!opts.forms) { const s = flatWidget(d, u.out); if (s) annots.push(D.register(s)); continue; }
          }
          const c2 = num ? mapRef(a) : copyDict(d, 0);
          if (c2 === PDFNull) continue;
          annots.push(c2 instanceof PDFRef ? c2 : D.register(c2));
        }
        if (annots.length) out.set(N('Annots'), arr(annots));
        return out;
      }
      /** Forms switched off: keep the look of a field as a fixed stamp. */
      function flatWidget(d, pageRef) {
        const ap = S.dict(d, 'AP'); let n = ap && ap.get(N('N')); let v = S.r(n);
        if (v instanceof PDFDict) { n = v.get(N(S.nameOf(d, 'AS') || 'Off')); v = S.r(n); }
        const rect = S.array(d, 'Rect');
        if (!(v instanceof PDFRawStream) || !rect) return null;
        return obj({ Type: 'Annot', Subtype: 'Stamp', Rect: copy(S.get(d, 'Rect')), F: PDFNumber.of(((S.num(d, 'F') ?? 4) & ~0) | 192), P: pageRef, AP: obj({ N: copy(n) }), OC: d.has(N('OC')) ? copy(d.get(N('OC'))) : undefined });
      }

      mergeLayers(); mergeOutline(); if (opts.attachments) mergeFiles();
      await drain();

      function mergeLayers() {
        const oc = S.root && S.dict(S.root, 'OCProperties'); if (!oc) return;
        const cfg = S.dict(oc, 'D') || PDFDict.withContext(S.ctx);
        const used = (x) => { if (!(x instanceof PDFRef)) return null; const m = map.get(x.objectNumber); return m && m !== PDFNull ? m : null; };
        const all = (S.array(oc, 'OCGs') || []).map(used).filter(Boolean);
        if (!all.length) return;
        layers.all.push(...all);
        const list = (key) => (S.array(cfg, key) || []).map(used).filter(Boolean);
        const on = new Set(list('ON'));
        layers.off.push(...(S.nameOf(cfg, 'BaseState') === 'OFF' ? all.filter((x) => !on.has(x)) : list('OFF')));
        layers.locked.push(...list('Locked'));
        const tree = (a, depth) => {
          const out = [];
          for (const x of a) {
            const m = used(x); if (m) { out.push(m); continue; }
            const v = S.r(x);
            if (v instanceof PDFArray && depth < 20) { const t = tree(v.asArray(), depth + 1); if (t.some((y) => !isStr(y))) out.push(arr(t)); }
            else if (isStr(v)) out.push(v);
          }
          return out;
        };
        const order = S.array(cfg, 'Order'), t = order ? tree(order, 0) : [];
        if (t.length) layers.order.push(groups.size > 1 ? arr([text(g.src.name), ...t]) : null, ...(groups.size > 1 ? [] : t));
        for (const x of S.array(cfg, 'RBGroups') || []) { const v = S.r(x); if (v instanceof PDFArray) { const m = v.asArray().map(used).filter(Boolean); if (m.length > 1) layers.rb.push(arr(m)); } }
        for (const x of S.array(cfg, 'AS') || []) {
          const v = S.r(x); if (!(v instanceof PDFDict)) continue;
          const m = (S.array(v, 'OCGs') || []).map(used).filter(Boolean);
          if (m.length) layers.as.push(obj({ Event: S.get(v, 'Event'), Category: S.get(v, 'Category') ? copy(S.get(v, 'Category')) : undefined, OCGs: arr(m) }));
        }
      }

      function mergeOutline() {
        const root = S.root && S.dict(S.root, 'Outlines'), seen = new Set();
        const level = (first, depth) => {
          const out = [];
          for (let v = first; v !== undefined;) {
            const d = S.r(v); if (!(d instanceof PDFDict) || seen.has(d) || depth > 60) break;
            seen.add(d);
            const n = { title: R.textOf(S.get(d, 'Title')) || '(untitled)', flags: S.num(d, 'F'), color: S.array(d, 'C'), open: (S.num(d, 'Count') ?? 0) > 0 };
            const a = S.dict(d, 'A');
            n.dest = destination(d.get(K.Dest)) || (a && S.nameOf(a, 'S') === 'GoTo' ? destination(a.get(K.D)) : null);
            if (!n.dest && a && S.nameOf(a, 'S') === 'URI') n.action = copy(d.get(N('A')));
            n.kids = level(d.get(N('First')), depth + 1);
            if (n.dest || n.action || n.kids.length) out.push(n);
            v = d.get(N('Next'));
          }
          return out;
        };
        const kids = root ? level(root.get(N('First')), 0) : [];
        if (opts.bookmarks && groups.size > 1) outline.push({ title: g.src.name, dest: arr([g.first, N('Fit')]), kids });
        else outline.push(...kids);
      }

      function mergeFiles() {
        for (const [k, v] of S.names('EmbeddedFiles')) { const c = copy(v); if (c !== PDFNull) files.push([R.textOf(k) || 'attachment', c]); }
      }
    }
    /* ---------------------------------------------------------------- */

    function imagePage(it) {
      const { jpeg, width, height, w, h } = it.image;
      if (it.image.blank) return obj({ Type: 'Page', MediaBox: arr([0, 0, w, h].map((n) => PDFNumber.of(n))), Resources: obj({}) });
      const x = D.register(PDFRawStream.of(obj({ Type: 'XObject', Subtype: 'Image', Width: width, Height: height, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode' }), jpeg));
      const content = `q ${+w.toFixed(3)} 0 0 ${+h.toFixed(3)} 0 0 cm /Im0 Do Q`;
      const c = D.register(PDFRawStream.of(PDFDict.withContext(D), Uint8Array.from(content, (ch) => ch.charCodeAt(0))));
      const page = obj({ Type: 'Page', MediaBox: arr([0, 0, w, h].map((n) => PDFNumber.of(+n.toFixed(3)))), Resources: obj({ XObject: obj({ Im0: x }) }), Contents: c });
      if (it.rot) page.set(N('Rotate'), PDFNumber.of(((it.rot % 360) + 360) % 360));
      return page;
    }

    /* page tree, two levels deep for long documents */
    const pagesRef = D.nextRef();
    const attach = (refs, parent) => refs.forEach((r) => D.lookup(r).set(K.Parent, parent));
    let top = outPages;
    if (outPages.length > 200) {
      top = [];
      for (let i = 0; i < outPages.length; i += 100) {
        const part = outPages.slice(i, i + 100), node = D.nextRef();
        D.assign(node, obj({ Type: 'Pages', Parent: pagesRef, Kids: arr(part), Count: part.length })); attach(part, node); top.push(node);
      }
    } else attach(outPages, pagesRef);
    D.assign(pagesRef, obj({ Type: 'Pages', Kids: arr(top), Count: outPages.length }));

    const root = obj({ Type: 'Catalog', Pages: pagesRef });
    if (form.roots.length) {
      const dr = PDFDict.withContext(D);
      for (const [cat, m] of form.dr) { const d = PDFDict.withContext(D); for (const [k, v] of m) if (v !== PDFNull) d.set(N(k.replace(/#/g, '#23')), v); dr.set(N(cat), d); }
      root.set(N('AcroForm'), D.register(obj({ Fields: arr(form.roots), DR: dr, DA: PDFString.of('/Helv 0 Tf 0 g'), NeedAppearances: form.needAp ? PDFBool.True : undefined, CO: form.co.length ? arr(form.co) : undefined })));
    }
    if (layers.all.length) {
      const uniq = (a) => arr([...new Set(a)].filter(Boolean));
      const d = obj({ Order: uniq(layers.order) });
      if (layers.off.length) d.set(N('OFF'), uniq(layers.off));
      if (layers.locked.length) d.set(N('Locked'), uniq(layers.locked));
      if (layers.rb.length) d.set(N('RBGroups'), arr(layers.rb));
      if (layers.as.length) d.set(N('AS'), arr(layers.as));
      root.set(N('OCProperties'), obj({ OCGs: uniq(layers.all), D: d }));
    }
    const names = PDFDict.withContext(D);
    const nameTree = (list) => D.register(obj({ Names: arr(list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).flatMap(([k, v]) => [text(k), v])) }));
    if (scripts.length) names.set(N('JavaScript'), nameTree(scripts));
    if (files.length) {
      const used = new Set();
      names.set(N('EmbeddedFiles'), nameTree(files.map(([k, v]) => { let n = k; for (let i = 2; used.has(n); i++) n = `${k} (${i})`; used.add(n); return [n, v]; })));
    }
    if (names.entries().length) root.set(N('Names'), names);
    if (outline.length) {
      const rootRef = D.nextRef();
      const build = (list, parent) => {
        const refs = list.map(() => D.nextRef()); let shown = 0;
        list.forEach((n, i) => {
          const d = obj({ Title: text(n.title), Parent: parent, Prev: refs[i - 1], Next: refs[i + 1], Dest: n.dest, A: n.action });
          if (n.flags) d.set(N('F'), PDFNumber.of(n.flags));
          if (n.color && n.color.length === 3 && n.color.every((x) => x instanceof PDFNumber)) d.set(N('C'), arr(n.color));
          shown++;
          if (n.kids.length) { const k = build(n.kids, refs[i]); d.set(N('First'), k.first); d.set(N('Last'), k.last); d.set(N('Count'), PDFNumber.of(n.open ? k.shown : -k.shown)); if (n.open) shown += k.shown; }
          D.assign(refs[i], d);
        });
        return { first: refs[0], last: refs[refs.length - 1], shown };
      };
      const b = build(outline, rootRef);
      D.assign(rootRef, obj({ Type: 'Outlines', First: b.first, Last: b.last, Count: b.shown }));
      root.set(N('Outlines'), rootRef);
    }
    root.set(N('ViewerPreferences'), obj({ DisplayDocTitle: PDFBool.True }));

    const now = new Date(), p2 = (n) => String(n).padStart(2, '0');
    const date = PDFString.of(`D:${now.getUTCFullYear()}${p2(now.getUTCMonth() + 1)}${p2(now.getUTCDate())}${p2(now.getUTCHours())}${p2(now.getUTCMinutes())}${p2(now.getUTCSeconds())}Z`);
    D.trailerInfo.Root = D.register(root);
    D.trailerInfo.Info = D.register(obj({ Title: text(opts.title || 'Merged'), Producer: text('Paper Jam (pdf-lib)'), CreationDate: date, ModDate: date }));
    const id = PDFHexString.fromBytes(crypto.getRandomValues(new Uint8Array(16)));
    D.trailerInfo.ID = arr([id, id]);
    await tick();
    const bytes = await L.PDFStreamWriter.forContext(D, 500).serializeToBuffer();
    return { bytes, notes };
  }
  return { merge };
}
