/* Tolerant PDF reader.
 *
 * Reads objects lazily through the file's own cross-reference index, falls back
 * to scanning the whole file when that index is wrong, and decrypts on the way.
 * Values are pdf-lib objects, so its writer can serialise them again.
 */
function createReader(L) {
  const { PDFName, PDFNumber, PDFBool, PDFNull, PDFString, PDFHexString, PDFArray, PDFDict, PDFRef, PDFRawStream, PDFContext } = L;
  const N = (s) => PDFName.of(s);

  class NeedPassword extends Error { constructor(wrong) { super(wrong ? 'Wrong password' : 'Password needed'); this.name = 'NeedPassword'; this.wrong = wrong; } }
  class Unsupported extends Error { constructor(m) { super(m); this.name = 'Unsupported'; } }

  const WS = new Uint8Array(256); for (const c of [0, 9, 10, 12, 13, 32]) WS[c] = 1;
  const DELIM = new Uint8Array(256); for (const c of '()<>[]{}/%') DELIM[c.charCodeAt(0)] = 1;
  const isDigit = (c) => c >= 48 && c <= 57;
  const hexVal = (c) => (c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1);

  class Keyword { constructor(s) { this.s = s; } }
  const EOF = new Keyword('<EOF>');
  const MAX_DEPTH = 400;

  function latin1(bytes, a = 0, b = bytes.length) {
    let s = '';
    for (let i = a; i < b; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(b, i + 8192)));
    return s;
  }
  function indexOf(buf, text, from, to = buf.length) {
    const first = text.charCodeAt(0), n = text.length;
    let i = from;
    while (true) {
      i = buf.indexOf(first, i);
      if (i < 0 || i + n > to) return -1;
      let k = 1;
      while (k < n && buf[i + k] === text.charCodeAt(k)) k++;
      if (k === n) return i;
      i++;
    }
  }
  function lastIndexOf(buf, text, from = buf.length) {
    const first = text.charCodeAt(0), n = text.length;
    let i = Math.min(from, buf.length - n);
    while (i >= 0) {
      i = buf.lastIndexOf(first, i);
      if (i < 0) return -1;
      let k = 1;
      while (k < n && buf[i + k] === text.charCodeAt(k)) k++;
      if (k === n) return i;
      i--;
    }
    return -1;
  }
  const matchAt = (buf, pos, text) => { for (let k = 0; k < text.length; k++) if (buf[pos + k] !== text.charCodeAt(k)) return false; return true; };

  class Lexer {
    constructor(buf, pos, ctx, crypt) { this.buf = buf; this.pos = pos; this.ctx = ctx; this.crypt = crypt || null; }

    skip() {
      const b = this.buf;
      while (this.pos < b.length) {
        const c = b[this.pos];
        if (WS[c]) this.pos++;
        else if (c === 37) { while (this.pos < b.length && b[this.pos] !== 10 && b[this.pos] !== 13) this.pos++; }
        else break;
      }
    }

    word() {
      const b = this.buf, a = this.pos;
      while (this.pos < b.length && !WS[b[this.pos]] && !DELIM[b[this.pos]]) this.pos++;
      if (this.pos === a) this.pos++;
      return latin1(b, a, Math.min(this.pos, a + 64));
    }

    /** Next non-negative integer, or null (position unchanged). */
    int() {
      this.skip();
      const b = this.buf, a = this.pos; let v = 0;
      while (isDigit(b[this.pos])) v = v * 10 + b[this.pos++] - 48;
      return this.pos === a ? null : v;
    }

    number() {
      const b = this.buf; let sign = 1, v = 0, div = 0, c = b[this.pos];
      while (c === 43 || c === 45) { if (c === 45) sign = -1; c = b[++this.pos]; }
      let digits = 0;
      for (;; c = b[++this.pos]) {
        if (isDigit(c)) { digits++; if (div) { v += (c - 48) / div; div *= 10; } else v = v * 10 + c - 48; }
        else if (c === 46 && !div) div = 10;
        else if (c === 45) continue;                    // stray minus inside a number
        else break;
      }
      if (c === 46) while (b[this.pos] === 46 || isDigit(b[this.pos])) this.pos++;   // "1.2.3"
      v = sign * v;
      if (div > 10) v = Number(v.toFixed(Math.min(12, Math.round(Math.log10(div)) - 1 || 1)));
      if (!Number.isFinite(v) || Math.abs(v) > 3.4e38) v = sign * 2147483647;
      return digits ? v : 0;
    }

    string() {
      const b = this.buf, a = ++this.pos; let depth = 1;
      while (this.pos < b.length) {
        const c = b[this.pos++];
        if (c === 92) this.pos++;
        else if (c === 40) depth++;
        else if (c === 41 && --depth === 0) return this.finishString(PDFString.of(latin1(b, a, this.pos - 1)));
      }
      this.pos = b.length;
      return PDFHexString.fromBytes(b.slice(a, Math.min(b.length, a + 4096)));
    }

    hex() {
      const b = this.buf; let s = '';
      this.pos++;
      while (this.pos < b.length) {
        const c = b[this.pos++];
        if (c === 62) break;
        if (hexVal(c) >= 0) s += String.fromCharCode(c);
      }
      return this.finishString(PDFHexString.of(s.length % 2 ? s + '0' : s));
    }

    finishString(str) {
      if (!this.crypt) return str;
      try { return PDFHexString.fromBytes(this.crypt.StringCipherConstructor().decryptBlock(str.asBytes(), true)); }
      catch { return str; }
    }

    name() {
      const b = this.buf; let s = ''; this.pos++;
      while (this.pos < b.length) {
        const c = b[this.pos];
        if (WS[c] || DELIM[c]) break;
        if (c === 35) {
          const h = hexVal(b[this.pos + 1]), l = hexVal(b[this.pos + 2]);
          if (h >= 0 && l >= 0) {
            const v = h * 16 + l; s += v === 35 ? '#23' : String.fromCharCode(v); this.pos += 3; continue;
          }
          s += '#23'; this.pos++; continue;
        }
        s += String.fromCharCode(c); this.pos++;
      }
      return N(s);
    }

    /** One value; a Keyword for anything that is not a value. */
    value(depth = 0) {
      this.skip();
      const b = this.buf;
      if (this.pos >= b.length) return EOF;
      const c = b[this.pos];
      if (isDigit(c) || c === 43 || c === 45 || c === 46) {
        const intStart = isDigit(c), v = this.number();
        if (intStart && Number.isInteger(v)) {           // maybe "12 0 R"
          const save = this.pos;
          if (WS[b[save]] || b[save] === 37) {
            const g = this.int();
            if (g !== null) { this.skip(); const p = this.pos; if (b[p] === 82 && (p + 1 >= b.length || WS[b[p + 1]] || DELIM[b[p + 1]])) { this.pos++; return v > 0 ? PDFRef.of(v, g) : PDFNull; } }
          }
          this.pos = save;
        }
        return PDFNumber.of(v);
      }
      if (c === 47) return this.name();
      if (c === 40) return this.string();
      if (c === 60) return b[this.pos + 1] === 60 ? this.dict(depth) : this.hex();
      if (c === 91) return this.array(depth);
      if (c === 93) { this.pos++; return new Keyword(']'); }
      if (c === 62) { this.pos += b[this.pos + 1] === 62 ? 2 : 1; return new Keyword('>>'); }
      if (c === 123 || c === 125 || c === 41) { this.pos++; return new Keyword(String.fromCharCode(c)); }
      const w = this.word();
      if (w === 'true') return PDFBool.True;
      if (w === 'false') return PDFBool.False;
      if (w === 'null') return PDFNull;
      return new Keyword(w);
    }

    static closes(k) { return k === EOF || k.s === 'endobj' || k.s === 'stream' || k.s === 'endstream' || k.s === 'obj' || k.s === 'xref' || k.s === 'trailer'; }

    array(depth) {
      this.pos++;
      const out = PDFArray.withContext(this.ctx);
      while (true) {
        const save = this.pos, v = this.value(depth + 1);
        if (v instanceof Keyword) {
          if (v.s === ']') break;
          if (v.s === '>>' || Lexer.closes(v)) { this.pos = save; break; }
          continue;
        }
        out.push(depth > MAX_DEPTH ? PDFNull : v);
      }
      return out;
    }

    dict(depth) {
      this.pos += 2;
      const map = new Map();
      while (true) {
        this.skip();
        const save = this.pos;
        if (this.buf[this.pos] !== 47) {
          const v = this.value(depth + 1);
          if (v instanceof Keyword) {
            if (v.s === '>>') break;
            if (Lexer.closes(v)) { this.pos = save; break; }
          }
          continue;                                       // junk between entries
        }
        const key = this.name(), vs = this.pos, v = this.value(depth + 1);
        if (v instanceof Keyword) {
          if (v.s === '>>') break;
          if (Lexer.closes(v)) { this.pos = vs; break; }
          continue;
        }
        if (depth <= MAX_DEPTH) map.set(key, v);
      }
      return PDFDict.fromMapWithContext(map, this.ctx);
    }
  }

  /* ---- stream decoding (only what the reader itself needs) ---- */
  const FILTERS = { Fl: 'FlateDecode', LZW: 'LZWDecode', A85: 'ASCII85Decode', AHx: 'ASCIIHexDecode', RL: 'RunLengthDecode' };

  function unpredict(data, parms) {
    const num = (k, d) => { const v = parms.lookup(N(k)); return v instanceof PDFNumber ? v.asNumber() : d; };
    const pred = num('Predictor', 1);
    if (pred <= 1) return data;
    const colors = num('Colors', 1), bpc = num('BitsPerComponent', 8), cols = num('Columns', 1);
    const bpp = Math.max(1, (colors * bpc + 7) >> 3), row = (colors * bpc * cols + 7) >> 3;
    if (pred === 2) {
      if (bpc === 8) for (let r = 0; r < data.length; r += row) for (let i = bpp; i < row && r + i < data.length; i++) data[r + i] += data[r + i - bpp];
      return data;
    }
    const rows = Math.ceil(data.length / (row + 1)), out = new Uint8Array(rows * row);
    let prev = new Uint8Array(row), o = 0, end = 0;
    for (let p = 0; p < data.length; p += row + 1, o += row) {
      const t = data[p], cur = out.subarray(o, o + row), n = Math.min(row, data.length - p - 1);
      for (let i = 0; i < n; i++) {
        const x = data[p + 1 + i], a = i >= bpp ? cur[i - bpp] : 0, up = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
        let add = 0;
        if (t === 1) add = a; else if (t === 2) add = up; else if (t === 3) add = (a + up) >> 1;
        else if (t === 4) { const q = a + up - c, pa = Math.abs(q - a), pb = Math.abs(q - up), pc = Math.abs(q - c); add = pa <= pb && pa <= pc ? a : pb <= pc ? up : c; }
        cur[i] = x + add;
      }
      end = o + n; prev = cur;
    }
    return out.subarray(0, end);
  }

  function decodeStream(src, stream) {
    let data = stream.contents;
    const asList = (v) => { v = src.r(v); return v === undefined ? [] : v instanceof PDFArray ? v.asArray().map((x) => src.r(x)) : [v]; };
    const filters = asList(stream.dict.get(N('Filter')) ?? stream.dict.get(N('F')));
    const parms = asList(stream.dict.get(N('DecodeParms')) ?? stream.dict.get(N('DP')));
    filters.forEach((f, i) => {
      if (!(f instanceof PDFName)) return;
      let name = f.decodeText(); name = FILTERS[name] || name;
      if (name === 'Crypt') return;
      const d = PDFDict.withContext(src.ctx), p = parms[i];
      d.set(N('Filter'), N(name));
      if (p instanceof PDFDict) d.set(N('DecodeParms'), p);
      data = L.decodePDFRawStream(PDFRawStream.of(d, data)).decode();
      if (p instanceof PDFDict && (name === 'FlateDecode' || name === 'LZWDecode')) data = unpredict(data, p);
    });
    return data;
  }

  /* ---- document ---- */
  class Source {
    /** Throws NeedPassword, Unsupported, or Error('…') when nothing usable is found. */
    static open(bytes, password) { const s = new Source(bytes); s.load(password); return s; }

    constructor(bytes) {
      this.buf = bytes;
      this.entries = new Map();        // objnum -> {t:1,off,gen} | {t:2,stm,idx} | {t:0}
      this.cache = new Map();
      this.objStms = new Map();
      this.scan = null;
      this.repaired = false;
      this.factory = null;
      this.encryptNum = 0;
      this.ctx = PDFContext.create();
      this.ctx.lookup = (v, ...types) => {
        const o = v instanceof PDFRef ? this.r(v) : v;
        if (types.length && !types.some((t) => (t === PDFNull ? o === PDFNull : o instanceof t))) throw new Error('Unexpected object type');
        return o;
      };
      this.ctx.lookupMaybe = (v, ...types) => { const o = this.r(v); return o !== undefined && types.some((t) => t !== PDFNull && o instanceof t) ? o : undefined; };
    }

    /* resolve references; null and missing both become undefined */
    r(v) {
      for (let i = 0; v instanceof PDFRef; i++) { if (i > 20) return undefined; v = this.fetch(v.objectNumber); }
      return v === PDFNull || v === null ? undefined : v;
    }
    get(d, key) { return this.r(d.get(N(key))); }
    dict(d, key) { const v = this.get(d, key); return v instanceof PDFDict ? v : v instanceof PDFRawStream ? v.dict : undefined; }
    array(d, key) { const v = this.get(d, key); return v instanceof PDFArray ? v.asArray() : undefined; }
    num(d, key) { const v = this.get(d, key); return v instanceof PDFNumber ? v.asNumber() : undefined; }
    nameOf(d, key) { const v = this.get(d, key); return v instanceof PDFName ? v.decodeText() : undefined; }

    load(password) {
      const b = this.buf;
      const h = indexOf(b, '%PDF-', 0, Math.min(b.length, 65536));
      this.head = Math.max(0, h);
      this.hasHeader = h >= 0;
      let ok = false;
      try { ok = this.readIndex(); } catch { ok = false; }
      if (ok) { try { this.setupCrypto(password); ok = !!this.findRoot(); } catch (e) { if (e.name !== 'Error' && e.name !== 'TypeError') throw e; ok = false; } }
      if (!ok) {
        this.repair(password);
        if (!this.findRoot()) { this.root = undefined; if (!this.pagesByScan().length) throw new Error('No pages found'); }
      }
    }

    findRoot() {
      const root = this.trailer && this.dict(this.trailer, 'Root');
      if (root && this.dict(root, 'Pages')) return (this.root = root);
      return undefined;
    }

    /* -- cross-reference reading -- */
    readIndex() {
      const b = this.buf, at = lastIndexOf(b, 'startxref');
      if (at < 0) return false;
      const start = new Lexer(b, at + 9, this.ctx).int();
      if (start === null) return false;
      const seen = new Set(), queue = [start];
      while (queue.length) {
        const off = queue.shift();
        if (seen.has(off)) continue;
        seen.add(off);
        const t = this.readSection(off, seen);
        if (!t) { if (!this.trailer) return false; this.partial = true; continue; }
        if (!this.trailer) this.trailer = t;
        const prev = t.get(N('Prev')), p = prev instanceof PDFRef ? prev.objectNumber : prev instanceof PDFNumber ? prev.asNumber() : null;
        if (p !== null && p > 0) queue.push(p);
      }
      return !!this.trailer;
    }

    readSection(off, seen) {
      const b = this.buf;
      for (const pos of this.head ? [off + this.head, off] : [off]) {
        if (pos >= b.length) continue;
        const lx = new Lexer(b, pos, this.ctx); lx.skip();
        if (matchAt(b, lx.pos, 'xref')) { lx.pos += 4; const t = this.readTable(lx, seen); if (t) return t; }
        else if (isDigit(b[lx.pos])) { const t = this.readXRefStream(lx.pos); if (t) return t; }
      }
      return null;
    }

    readTable(lx, seen) {
      const free = [], add = (n, e) => { if (!this.entries.has(n)) this.entries.set(n, e); };
      while (true) {
        lx.skip();
        if (matchAt(lx.buf, lx.pos, 'trailer')) { lx.pos += 7; break; }
        let first = lx.int(); const count = lx.int();
        if (first === null || count === null) return null;
        for (let i = 0; i < count; i++) {
          lx.skip();
          if (!isDigit(lx.buf[lx.pos])) break;            // fewer entries than promised
          const off = lx.int(), gen = lx.int(); lx.skip();
          const k = lx.buf[lx.pos++];
          if (i === 0 && first === 1 && k === 102 && gen === 65535) first = 0;   // off-by-one tables
          if (k === 110) add(first + i, { t: 1, off, gen });
          else if (k === 102) free.push(first + i);
          else return null;
        }
      }
      const t = lx.value();
      if (!(t instanceof PDFDict)) return null;
      const hybrid = t.get(N('XRefStm'));
      if (hybrid instanceof PDFNumber && !seen.has(hybrid.asNumber())) { seen.add(hybrid.asNumber()); try { this.readSection(hybrid.asNumber(), seen); } catch { /* optional part */ } }
      for (const n of free) add(n, { t: 0 });
      return t;
    }

    readXRefStream(pos) {
      const o = this.parseAt(pos, null, null);
      if (!o || !(o.obj instanceof PDFRawStream)) return null;
      const d = o.obj.dict, W = this.array(d, 'W');
      if (!W || W.length < 3) return null;
      const w = W.map((x) => (this.r(x) instanceof PDFNumber ? this.r(x).asNumber() : 0));
      const data = decodeStream(this, o.obj), index = this.array(d, 'Index');
      const idx = index ? index.map((x) => this.r(x)?.asNumber?.() ?? 0) : [0, this.num(d, 'Size') || 0];
      let p = 0;
      const field = (n, dflt) => { if (!n) return dflt; let v = 0; for (let i = 0; i < n; i++) v = v * 256 + data[p++]; return v; };
      const rec = w[0] + w[1] + w[2];
      if (!rec) return null;
      for (let k = 0; k + 1 < idx.length; k += 2) {
        for (let i = 0; i < idx[k + 1] && p + rec <= data.length; i++) {
          const t = field(w[0], 1), a = field(w[1], 0), c = field(w[2], 0), n = idx[k] + i;
          if (this.entries.has(n)) continue;
          this.entries.set(n, t === 1 ? { t: 1, off: a, gen: c } : t === 2 ? { t: 2, stm: a, idx: c } : { t: 0 });
        }
      }
      return d;
    }

    /* -- objects -- */
    /** Parse "num gen obj …" at pos. Returns null when it is not there or num differs. */
    parseAt(pos, wantNum, crypt, scanning) {
      const lx = new Lexer(this.buf, pos, this.ctx), num = lx.int(), gen = num === null ? null : lx.int();
      if (gen === null) return null;
      lx.skip();
      if (!matchAt(this.buf, lx.pos, 'obj')) return null;
      if (wantNum !== null && num !== wantNum) return null;
      lx.pos += 3;
      if (crypt && num !== this.encryptNum) { lx.crypt = this.cipher(num, gen); lx.id = [num, gen]; }
      let obj = lx.value();
      if (obj instanceof Keyword) obj = PDFNull;
      if (obj instanceof PDFDict) {
        const save = lx.pos; lx.skip();
        if (matchAt(this.buf, lx.pos, 'stream')) { lx.pos += 6; obj = this.readStream(lx, obj, scanning); }
        else lx.pos = save;
      }
      return { num, gen, obj, end: lx.pos };
    }

    readStream(lx, dict, scanning) {
      const b = this.buf;
      while (b[lx.pos] === 32) lx.pos++;
      if (b[lx.pos] === 13) { lx.pos++; if (b[lx.pos] === 10) lx.pos++; } else if (b[lx.pos] === 10) lx.pos++;
      const start = lx.pos;
      let len = dict.get(N('Length'));
      if (len instanceof PDFRef) len = scanning ? null : this.r(len);
      let end = -1;
      if (len instanceof PDFNumber && len.asNumber() >= 0 && start + len.asNumber() <= b.length) {
        const e = start + len.asNumber(); let p = e;
        while (p < b.length && p < e + 8 && WS[b[p]]) p++;
        if (matchAt(b, p, 'endstream') || matchAt(b, p, 'endobj')) { end = e; lx.pos = p; }
      }
      if (end < 0) {
        let e = indexOf(b, 'endstream', start);
        if (e < 0) e = indexOf(b, 'endstrea', start);
        const eo = e < 0 ? indexOf(b, 'endobj', start) : -1;
        end = e >= 0 ? e : eo >= 0 ? eo : b.length;
        lx.pos = end;
        if (end > start && b[end - 1] === 10) end--;
        if (end > start && b[end - 1] === 13) end--;
      }
      let data = b.subarray(start, end);
      if (lx.crypt && !this.isPlain(dict)) {
        try { data = this.streamCipher(lx, dict).decryptBlock(data.slice(), true); } catch { /* leave as is */ }
      }
      return PDFRawStream.of(dict, data);
    }

    /** A stream can name its own encryption method, and attachments can have a separate one. */
    streamCipher(lx, dict) {
      const F = this.factory;
      if (F.algorithm >= 4) {
        const own = this.cryptName(dict), name = own || (dict.get(N('Type')) === N('EmbeddedFile') && F.dict.has(N('EFF')) ? F.eff : null);
        if (name) return name === N('Identity') ? { decryptBlock: (d) => d } : F.buildCipherConstructor(F.cf, name, ...lx.id, F.encryptionKey)();
      }
      return lx.crypt.StreamCipherConstructor();
    }
    cryptName(dict) {
      let f = this.r(dict.get(N('Filter'))), p = this.r(dict.get(N('DecodeParms')));
      if (f instanceof PDFArray) { f = this.r(f.asArray()[0]); p = p instanceof PDFArray ? this.r(p.asArray()[0]) : p; }
      if (f !== N('Crypt')) return null;
      return (p instanceof PDFDict && this.r(p.get(N('Name')))) || N('Identity');
    }

    /** Streams that an encrypted file stores unencrypted. */
    isPlain(dict) {
      const type = dict.get(N('Type'));
      if (type === N('XRef')) return true;
      if (type === N('Metadata') && this.factory.algorithm >= 4 && this.factory.encryptMetadata === false) return true;
      return false;
    }

    fetch(num) {
      if (this.cache.has(num)) return this.cache.get(num);
      this.cache.set(num, undefined);                     // breaks reference loops
      let e = this.entries.get(num), obj;
      if (e && e.t) {
        obj = this.read(num, e);
        if (obj === undefined && !this.repaired) { e = this.scanFile().entries.get(num); if (e) obj = this.read(num, e); this.damaged = true; }
      } else if (!e && (this.partial || this.damaged) && !this.repaired) {
        e = this.scanFile().entries.get(num); if (e) obj = this.read(num, e);
      }
      this.cache.set(num, obj);
      return obj;
    }

    read(num, e) {
      try {
        if (e.t === 2) return this.fromObjStm(e.stm, num, e.idx);
        for (const pos of this.head && !e.abs ? [e.off + this.head, e.off] : [e.off]) {
          const o = this.parseAt(pos, num, this.factory);
          if (o) return o.obj;
        }
      } catch { /* treated as missing */ }
      return undefined;
    }

    fromObjStm(stmNum, num, idx) {
      let s = this.objStms.get(stmNum);
      if (s === undefined) {
        s = null;
        const st = this.r(PDFRef.of(stmNum));
        if (st instanceof PDFRawStream) {
          const data = decodeStream(this, st), n = this.num(st.dict, 'N') || 0, first = this.num(st.dict, 'First') || 0;
          const lx = new Lexer(data, 0, this.ctx), list = [];
          for (let i = 0; i < n; i++) { const a = lx.int(), o = lx.int(); if (a === null || o === null) break; list.push([a, first + o]); }
          s = { data, list };
        }
        this.objStms.set(stmNum, s);
      }
      if (!s) return undefined;
      const hit = s.list[idx]?.[0] === num ? s.list[idx] : s.list.find((x) => x[0] === num);
      if (!hit) return undefined;
      const v = new Lexer(s.data, hit[1], this.ctx).value();
      return v instanceof Keyword ? PDFNull : v;
    }

    /* -- repair: find every object by reading the file end to end -- */
    scanFile() {
      if (this.scan) return this.scan;
      const b = this.buf, entries = new Map(), trailers = [], stms = [];
      let i = this.hasHeader ? this.head : 0;
      while (i < b.length) {
        const c = b[i];
        if (c === 116 && matchAt(b, i, 'trailer')) {
          const v = new Lexer(b, i + 7, this.ctx); const d = v.value();
          if (d instanceof PDFDict) { trailers.push(d); i = Math.max(v.pos, i + 7); } else i += 7;
          continue;
        }
        if (c === 111 && b[i + 1] === 98 && b[i + 2] === 106) {        // "obj"
          let p = i - 1;
          while (p >= 0 && WS[b[p]]) p--;
          const g1 = p; while (p >= 0 && isDigit(b[p])) p--;
          if (p < g1 && WS[b[p]]) {
            while (p >= 0 && WS[b[p]]) p--;
            const n1 = p; while (p >= 0 && isDigit(b[p])) p--;
            if (p < n1) {
              let o = null;
              try { o = this.parseAt(p + 1, null, null, true); } catch { /* keep scanning */ }
              if (o && o.num > 0) {
                const had = entries.get(o.num);
                // a damaged tail must not replace a good earlier copy with nothing
                if (!had || o.obj !== PDFNull) entries.set(o.num, { t: 1, off: p + 1, gen: o.gen, abs: true });
                if (o.obj instanceof PDFRawStream) {
                  const ty = o.obj.dict.get(N('Type'));
                  if (ty === N('XRef')) trailers.push(o.obj.dict);
                  else if (ty === N('ObjStm')) stms.push([o.num, p + 1]);
                  i = Math.max(o.end, i + 3); continue;
                }
              }
            }
          }
          i += 3; continue;
        }
        i++;
      }
      return (this.scan = { entries, trailers, stms });
    }

    repair(password) {
      const s = this.scanFile();
      this.repaired = true; this.cache.clear(); this.objStms.clear();
      this.entries = new Map(s.entries);
      this.trailer = undefined; this.factory = null; this.encryptNum = 0;
      const enc = [...s.trailers].reverse().find((t) => t.has(N('Encrypt')));
      if (enc) { this.trailer = enc; this.setupCrypto(password); }
      for (const [num, off] of s.stms) {
        let stm; try { this.fromObjStm(num, -1, 0); stm = this.objStms.get(num); } catch { stm = null; }
        if (!stm) continue;
        stm.list.forEach(([n], idx) => {
          const had = this.entries.get(n), at = had ? (had.t === 1 ? had.off : had.at) : -1;
          if (n > 0 && at < off) this.entries.set(n, { t: 2, stm: num, idx, at: off });
        });
      }
      this.cache.clear();
      this.trailer = [...s.trailers].reverse().find((t) => { const r = this.dict(t, 'Root'); return r && this.dict(r, 'Pages'); });
      if (!this.trailer) {
        let best = null;
        for (const n of this.entries.keys()) { const o = this.fetch(n); if (o instanceof PDFDict && o.get(N('Type')) === N('Catalog') && this.dict(o, 'Pages')) best = n; }
        this.trailer = PDFDict.withContext(this.ctx);
        if (best) this.trailer.set(N('Root'), PDFRef.of(best));
      }
    }

    /* -- encryption -- */
    setupCrypto(password) {
      const ref = this.trailer.get(N('Encrypt'));
      if (!ref || ref === PDFNull) return;
      if (ref instanceof PDFRef) this.encryptNum = ref.objectNumber;
      const enc = this.r(ref);
      if (!(enc instanceof PDFDict)) return;
      const plain = PDFDict.withContext(this.ctx);         // the handler wants direct values
      for (const [k, v] of enc.entries()) { const x = this.r(v); if (x !== undefined) plain.set(k, x); }
      const handler = this.nameOf(plain, 'Filter');
      if (handler !== 'Standard') throw new Unsupported(handler === 'Adobe.PubSec' ? 'certificate' : 'drm');
      const id = this.array(this.trailer, 'ID'), id0 = id && this.r(id[0]);
      const idBytes = id0 && id0.asBytes ? id0.asBytes() : new Uint8Array(0);
      const tries = password ? [password] : [''];
      if (password) { const u = latin1(new TextEncoder().encode(password)); if (u !== password) tries.push(u); }
      let err;
      for (const pw of tries) {
        try { this.factory = new L.CipherTransformFactory(plain, idBytes, pw); this.password = pw; break; } catch (e) { err = e; }
      }
      if (!this.factory) {
        if (/password/i.test(err.message)) throw new NeedPassword(!!password);
        if (password && /character|range|code/i.test(err.message)) throw new NeedPassword(true);
        throw new Unsupported('encryption');
      }
      this.encrypted = true;
      this.permissions = this.num(plain, 'P');
      this.ciphers = new Map();
      this.cache.clear(); this.objStms.clear();
    }
    cipher(num, gen) { return this.factory.createCipherTransform(num, gen); }

    /* -- pages -- */
    static INHERIT = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];

    pages() {
      if (this._pages) return this._pages;
      const out = [], root = this.root && this.root.get(N('Pages'));
      if (root) {
        const open = new Set();
        const stack = [{ v: root, inh: {} }];
        while (stack.length) {
          const it = stack.pop();
          if (it.leave) { open.delete(it.leave); continue; }
          const d = this.r(it.v), num = it.v instanceof PDFRef ? it.v.objectNumber : 0;
          if (!(d instanceof PDFDict)) continue;
          const inh = { ...it.inh };
          for (const k of Source.INHERIT) { const v = d.get(N(k)); if (this.r(v) !== undefined) inh[k] = v; }
          const kids = this.array(d, 'Kids');
          if (kids && this.nameOf(d, 'Type') !== 'Page') {
            if (num) { if (open.has(num)) continue; open.add(num); stack.push({ leave: num }); }
            for (let i = kids.length - 1; i >= 0; i--) stack.push({ v: kids[i], inh });
          } else if (it.v !== root || d.has(N('Contents')) || this.nameOf(d, 'Type') === 'Page') out.push({ num, dict: d, inh });
        }
      }
      return (this._pages = out.length ? out : this.pagesByScan());
    }

    pagesByScan() {
      const out = [];
      if (!this.repaired) return out;
      for (const n of [...this.entries.keys()].sort((a, b) => a - b)) {
        const o = this.fetch(n);
        if (o instanceof PDFDict && o.get(N('Type')) === N('Page')) out.push(this.pageAt(n, o));
      }
      return out;
    }

    pageAt(num, dict) {
      const inh = {}; let d = dict;
      for (let i = 0; d && i < 60; i++) {
        for (const k of Source.INHERIT) if (!(k in inh) && this.get(d, k) !== undefined) inh[k] = d.get(N(k));
        d = this.dict(d, 'Parent');
      }
      return { num, dict, inh };
    }

    /** Line our page list up with the one the previews use, so what you see is what you get. */
    alignPages(refs) {
      const own = this.pages();
      if (own.length === refs.length && refs.every((n, i) => !n || own[i].num === n)) return;
      const byNum = new Map(own.map((p) => [p.num, p]));
      this._pages = refs.map((n, i) => {
        if (n && byNum.has(n)) return byNum.get(n);
        const o = n ? this.r(PDFRef.of(n)) : undefined;
        if (o instanceof PDFDict) return this.pageAt(n, o);
        if (own.length === refs.length) return own[i];
        return null;                                      // cannot be copied directly
      });
    }

    decode(stream) { return decodeStream(this, stream); }

    /* -- name trees -- */
    nameTree(node) {
      const out = [], stack = [node], seen = new Set();
      while (stack.length) {
        const v = stack.pop(), d = this.r(v);
        if (!(d instanceof PDFDict) || seen.has(d)) continue;
        seen.add(d);
        const names = this.array(d, 'Names'), kids = this.array(d, 'Kids');
        if (names) for (let i = 0; i + 1 < names.length; i += 2) { const k = this.r(names[i]); if (k && k.asBytes) out.push([k, names[i + 1]]); }
        if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      }
      return out;
    }
    names(kind) { const n = this.root && this.dict(this.root, 'Names'); return n ? this.nameTree(n.get(N(kind))) : []; }

    namedDest(key) {
      if (!this._dests) {
        this._dests = new Map();
        for (const [k, v] of this.names('Dests')) this._dests.set(latin1(k.asBytes()), v);
        const old = this.root && this.dict(this.root, 'Dests');
        if (old) for (const [k, v] of old.entries()) { const s = k.decodeText(); if (!this._dests.has(s)) this._dests.set(s, v); }
      }
      return this.r(this._dests.get(key instanceof PDFName ? key.decodeText() : latin1(key.asBytes())));
    }
  }

  function textOf(v) { try { return v && v.decodeText ? v.decodeText() : ''; } catch { try { return latin1(v.asBytes()); } catch { return ''; } } }

  return { Source, NeedPassword, Unsupported, latin1, textOf, indexOf };
}
