/* The libraries are stored as LZMA, written in 116 plain ASCII characters: about half the size of gzip in base64. */
const PACK_SKIP = [0, 1, 4, 8, 10, 11, 12, 13, 26, 27, 60, 127];   // characters HTML would change or trip over

/** Seven characters hold six bytes. */
function fromText(s) {
  const val = new Uint8Array(128); let n = 0; for (let c = 0; c < 128; c++) if (!PACK_SKIP.includes(c)) val[c] = n++;
  const out = new Uint8Array(s.length / 7 * 6);
  for (let i = 0, o = 0; i < s.length; o += 6) {
    let v = 0; for (let k = 0; k < 7; k++) v = v * 116 + val[s.charCodeAt(i++)];
    const hi = Math.floor(v / 16777216), lo = v % 16777216;
    out[o] = hi >> 16; out[o + 1] = hi >> 8; out[o + 2] = hi; out[o + 3] = lo >> 16; out[o + 4] = lo >> 8; out[o + 5] = lo;
  }
  return out;
}

/** Raw LZMA with no literal position bits. */
function unlzma(src, size, lc, pb) {
  const out = new Uint8Array(size), P = (n) => new Uint16Array(n).fill(1024);
  let range = 0xffffffff, code = 0, at = 1; while (at < 5) code = ((code << 8) | src[at++]) >>> 0;
  const bit = (a, i) => {
    const p = a[i], b = (range >>> 11) * p; let r;
    if (code < b) { range = b; a[i] = p + ((2048 - p) >> 5); r = 0; } else { range -= b; code -= b; a[i] = p - (p >> 5); r = 1; }
    if (range < 16777216) { range = (range << 8) >>> 0; code = ((code << 8) | src[at++]) >>> 0; }
    return r;
  };
  const tree = (a, base, n) => { let m = 1; for (let i = 0; i < n; i++) m = (m << 1) | bit(a, base + m); return m - (1 << n); };
  const back = (a, base, n) => { let m = 1, r = 0; for (let i = 0; i < n; i++) { const b = bit(a, base + m); m = (m << 1) | b; r |= b << i; } return r; };
  const lengths = () => ({ pick: P(2), low: P(128), mid: P(128), high: P(256) });
  const length = (l, ps) => (!bit(l.pick, 0) ? tree(l.low, ps * 8, 3) : !bit(l.pick, 1) ? 8 + tree(l.mid, ps * 8, 3) : 16 + tree(l.high, 0, 8));
  const lit = P(768 << lc), isMatch = P(192), isRep = P(12), isRep0 = P(12), isRep1 = P(12), isRep2 = P(12), isLong = P(192), slots = P(256), spec = P(128), align = P(16), fresh = lengths(), again = lengths();
  const mask = (1 << pb) - 1; let state = 0, r0 = 0, r1 = 0, r2 = 0, r3 = 0, o = 0;
  while (o < size) {
    const ps = o & mask;
    if (!bit(isMatch, state * 16 + ps)) {
      const base = 768 * ((o ? out[o - 1] : 0) >> (8 - lc)); let sym = 1;
      if (state >= 7) { let m = out[o - r0 - 1]; do { const mb = (m >> 7) & 1; m <<= 1; const b = bit(lit, base + ((1 + mb) << 8) + sym); sym = (sym << 1) | b; if (mb !== b) break; } while (sym < 256); }
      while (sym < 256) sym = (sym << 1) | bit(lit, base + sym);
      out[o++] = sym; state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6; continue;
    }
    let len;
    if (bit(isRep, state)) {
      if (!bit(isRep0, state)) {
        if (!bit(isLong, state * 16 + ps)) { state = state < 7 ? 9 : 11; out[o] = out[o - r0 - 1]; o++; continue; }
      } else {
        let d; if (!bit(isRep1, state)) d = r1; else { if (!bit(isRep2, state)) d = r2; else { d = r3; r3 = r2; } r2 = r1; }
        r1 = r0; r0 = d;
      }
      len = length(again, ps); state = state < 7 ? 8 : 11;
    } else {
      r3 = r2; r2 = r1; r1 = r0; len = length(fresh, ps); state = state < 7 ? 7 : 10;
      const slot = tree(slots, Math.min(len, 3) * 64, 6);
      if (slot < 4) r0 = slot; else {
        const n = (slot >> 1) - 1; r0 = (2 | (slot & 1)) * 2 ** n;
        if (slot < 14) r0 += back(spec, r0 - slot, n); else {
          let v = 0; for (let i = n - 4; i; i--) { range >>>= 1; v *= 2; if (code >= range) { code -= range; v++; } if (range < 16777216) { range = (range << 8) >>> 0; code = ((code << 8) | src[at++]) >>> 0; } }
          r0 += v * 16 + back(align, 0, 4);
        }
      }
    }
    for (len += 2; len && o < size; len--, o++) out[o] = out[o - r0 - 1];
  }
  return out;
}

/** Take a bundle out of the page: its files by name. */
function unpack(id) {
  const el = document.getElementById(id), { lc, pb, files } = JSON.parse(el.dataset.info), names = Object.keys(files);
  const all = unlzma(fromText(el.textContent), names.reduce((n, k) => n + files[k], 0), lc, pb), out = {}; el.remove();
  let at = 0; for (const k of names) out[k] = all.subarray(at, at += files[k]);
  return out;
}
