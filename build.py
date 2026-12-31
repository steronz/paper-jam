"""Pack src/ and the libraries into one self-contained paper-jam.html.

usage: python build.py <vendor folder>
The vendor folder holds the unpacked npm packages:
  cantoo/package   @cantoo/pdf-lib 2.11.1     deps/tslib/package   tslib 2.9.1
  pdfjs/package    pdfjs-dist 6.5.438         deps/fflate/package  fflate 0.8.4
  esbuild/package  @esbuild/<your system> 0.28.2
  liberation2/trimmed   made by trim_fonts.py from Liberation Fonts 2.1.5
"""
import html as markup, json, lzma, re, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

here = Path(__file__).parent
vendor = Path(sys.argv[1]).resolve()
src = here / 'src'
cantoo, pdfjs = vendor / 'cantoo/package', vendor / 'pdfjs/package'
esbuild = next(p for p in (vendor / 'esbuild/package').rglob('esbuild*') if p.name in ('esbuild', 'esbuild.exe'))

def minify(*args, text=None):
    return subprocess.run([str(esbuild), '--minify', '--target=es2022', '--log-level=warning', *args], input=text, stdout=subprocess.PIPE, check=True).stdout

SKIP = {0, 1, 4, 8, 10, 11, 12, 13, 26, 27, 60, 127}; CHARS = [c for c in range(128) if c not in SKIP]; assert len(CHARS) == 116
def to_text(b):
    b += bytes(-len(b) % 6); out = bytearray()
    for i in range(0, len(b), 6):
        v = int.from_bytes(b[i:i + 6], 'big'); seven = []
        for _ in range(7): v, d = divmod(v, 116); seven.append(CHARS[d])
        out += bytes(reversed(seven))
    return out.decode('ascii')

def pack(tag_id, files):
    """One <script> holding all the files, with whichever LZMA settings come out smallest."""
    data = b''.join(files.values())
    def attempt(setting):
        lc, pb = setting; f = [{'id': lzma.FILTER_LZMA1, 'dict_size': 1 << 24, 'lc': lc, 'lp': 0, 'pb': pb, 'nice_len': 273, 'mf': lzma.MF_BT4, 'depth': 1000}]
        return lzma.compress(data, lzma.FORMAT_RAW, filters=f), lc, pb
    with ThreadPoolExecutor(3) as pool: best = min(pool.map(attempt, ((0, 0), (2, 0), (3, 0), (4, 0), (3, 2))), key=lambda b: len(b[0]))
    z, lc, pb = best; text = to_text(z); print(f'{tag_id:10} {len(data):9,} -> {len(text):9,}')
    assert '<' not in text
    info = json.dumps({'lc': lc, 'pb': pb, 'files': {k: len(v) for k, v in files.items()}}, separators=(',', ':'))
    return f'<script type="text/plain" id="{tag_id}" data-info="{markup.escape(info)}">{text}</script>'

strip_map = lambda b: re.sub(rb'\n//# sourceMappingURL=.*\s*$', b'\n', b)

pdflib = minify('--bundle', '--format=esm', f'--alias:cantoo={cantoo.as_posix()}/es', *(f'--alias:{d}={(vendor / "deps" / d / "package").as_posix()}' for d in ('tslib', 'fflate')), str(src / 'pdflib.js'))
main = strip_map((pdfjs / 'legacy/build/pdf.min.mjs').read_bytes())
worker = strip_map((pdfjs / 'legacy/build/pdf.worker.min.mjs').read_bytes())
# Chrome will not start a module worker from a page opened off the disk, so turn it into a classic script.
worker, n = re.subn(rb'export\s*\{[^{}]*\};?\s*$', b'', worker); assert n == 1
# Pictures in XFA forms: hand them over as data, since the page may not open a worker's blob links.
worker, n = re.subn(rb'src:URL\.createObjectURL\((\w+)\)', rb'src:(typeof FileReaderSync=="function"?new FileReaderSync().readAsDataURL(\1):URL.createObjectURL(\1))', worker); assert n == 1
# Colour meshes with impossible sizes made it loop until memory ran out. Fixed in pdf.js after 6.5.438 (issue 22630); drop this once a release has it.
worker, n = re.subn(rb'(?=const \w+=\{bitsPerCoordinate:(\w+)\.get\("BitsPerCoordinate"\))', rb'if(![1,2,4,8,12,16,24,32].includes(\1.get("BitsPerCoordinate"))||![1,2,4,8,12,16].includes(\1.get("BitsPerComponent"))||5!==\1.get("ShadingType")&&![2,4,8].includes(\1.get("BitsPerFlag")))throw new Error("Invalid mesh");', worker); assert n == 1
# The page asks 'ping' to find out whether a worker is stuck on a difficult file.
worker = b'self.document||self.addEventListener("message",e=>{e.data==="ping"&&self.postMessage("pong")});(async()=>{' + worker.replace(b'import.meta.url', b'""') + b'\n})();\n'
assert b'import.meta' not in worker

group = lambda *files: {f.name: f.read_bytes() for f in files}
cmaps = group(*sorted((pdfjs / 'cmaps').glob('*.bcmap')))
liberation = sorted((vendor / 'liberation2/trimmed').glob('*.ttf')); assert {f.name for f in liberation} == {f.name for f in (pdfjs / 'standard_fonts').glob('*.ttf')}
fonts = group(*liberation, *sorted((pdfjs / 'standard_fonts').glob('*.pfb')))
wasm = group(*(pdfjs / 'wasm' / n for n in ('jbig2.wasm', 'openjpeg.wasm', 'qcms_bg.wasm')))
assets = {**cmaps, **fonts, **wasm}

CHANGES = '''Paper Jam's own code is under the MIT License, the first one here. It is packed together with the parts listed after it, each under its own licence.
Changes made to them: pdf.js was packed to run as a plain script, with pictures in XFA forms passed as data and invalid colour meshes refused. pdf-lib was reduced to the parts in use. Paper Jam Sans is Liberation Sans 2.1.5 with fewer characters and a new name.'''
licences = CHANGES + '\n\n' + '\n\n'.join(f'==== {n} ====\n' + re.sub(r'(?m)^%%Copyright: ?', '', p.read_text('utf-8', 'replace')).strip() for n, p in [
    ('Paper Jam', here / 'LICENSE'), ('pdf-lib (@cantoo/pdf-lib)', cantoo / 'LICENSE.md'), ('pdf-lib standard fonts', cantoo / 'src/packages/standard-fonts/LICENSE.md'), ('fflate', vendor / 'deps/fflate/package/LICENSE'), ('tslib', vendor / 'deps/tslib/package/LICENSE.txt'), ('pdf.js', pdfjs / 'LICENSE'), ('OpenJPEG', pdfjs / 'wasm/LICENSE_OPENJPEG'),
    ('OpenJPEG for pdf.js', pdfjs / 'wasm/LICENSE_PDFJS_OPENJPEG'), ('JBIG2', pdfjs / 'wasm/LICENSE_JBIG2'), ('JBIG2 for pdf.js', pdfjs / 'wasm/LICENSE_PDFJS_JBIG2'), ('qcms', pdfjs / 'wasm/LICENSE_QCMS'), ('qcms for pdf.js', pdfjs / 'wasm/LICENSE_PDFJS_QCMS'),
    ('Adobe character maps', pdfjs / 'cmaps/LICENSE'), ('Foxit fonts', pdfjs / 'standard_fonts/LICENSE_FOXIT'),
    ('Paper Jam Sans (from Liberation Sans)', vendor / 'liberation2/liberation-fonts-ttf-2.1.5/LICENSE')])
tag = lambda i, d: f'<script type="text/plain" id="{i}">{d}</script>'
libs = '\n'.join([tag('licences', licences.replace('</', '<\\/')), pack('lib-code', {'pdflib': pdflib, 'pdfjs': main, 'worker': worker}), pack('lib-cmaps', cmaps), pack('lib-fonts', fonts), pack('lib-wasm', wasm)])

css = (pdfjs / 'web/pdf_viewer.css').read_text('utf-8')
xfa = css[css.index('\n.xfaLayer {'):css.index('\n.toggle-button')]
xfa += '\n.xfaLayer *:required { outline: none; }\n.xfaTextfield, .xfaSelect { background: transparent !important; }\n.xfaSelect { appearance: none; }\n'
app = '\n'.join((src / n).read_text('utf-8') for n in ('unpack.js', 'reader.js', 'merge.js', 'engine.js', 'app.js'))
app = minify('--format=iife', text=app.encode()).decode()
assert '</script' not in app.lower() and '<!--' not in app
mincss = lambda t: minify('--loader=css', text=t.encode()).decode()

html = (src / 'index.html').read_text('utf-8')
for key, val in {'/*{{APP_CSS}}*/': mincss((src / 'app.css').read_text('utf-8')), '/*{{XFA_CSS}}*/': mincss(xfa), '<!--{{LIBS}}-->': libs, '/*{{APP_JS}}*/': app}.items():
    assert html.count(key) == 1, key
    html = html.replace(key, val)
out = here / 'paper-jam.html'
for f in (out, here / 'index.html'): f.write_text(html, 'utf-8', newline='\n')      # the same page twice: one to download, one for the website
print(out, f'{out.stat().st_size/1e6:.2f} MB, {len(assets)} assets')
