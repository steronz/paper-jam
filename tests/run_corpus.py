"""Feed folders of PDFs through paper-jam.html in a real browser and judge the results independently.

Each file is opened by the page, merged with a small companion form, and the output is then checked by
two engines the page does not use: qpdf (structure) and MuPDF (every page rendered and compared with
its source).

usage: python run_corpus.py OUT.jsonl FOLDER... [--jobs 4] [--every N] [--only TEXT] [--files LIST.txt] [--browser chrome|msedge|firefox|webkit]
"""
import argparse, asyncio, base64, collections, concurrent.futures as cf, json, os, sys, time
from pathlib import Path
from playwright.async_api import async_playwright

HERE = Path(__file__).parent
HTML = HERE.parent / 'paper-jam.html'
MAX_PAGES = 6

JS = r"""
async ({name, data, companion, passwords, maxPages}) => {
  const un = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const E = __app.engine(), t0 = performance.now(); let tries = 0, used = '';
  const ask = async () => { used = passwords[tries++]; return used === undefined ? null : used; };
  let src, comp;
  try { src = await E.open(name, un(data), ask); }
  catch (e) { return { state: 'rejected', reason: e.message, sniffed: !!e.skipped, ms: performance.now() - t0 }; }
  const r = { pages: src.numPages, notes: [...src.notes], password: used, xfa: !!src.xfa };
  try {
    comp = await E.open('companion.pdf', un(companion), ask);
    const step = Math.max(1, Math.floor(src.numPages / maxPages));
    const pick = Array.from({ length: Math.min(maxPages, src.numPages) }, (_, i) => i * step);
    const items = [{ src: comp, page: 0, rot: 0 }, ...pick.map((page) => ({ src, page, rot: 0 }))];
    const b = await E.build(items, { forms: true, bookmarks: true, attachments: true, check: true, title: 'Test' });
    r.state = 'merged'; r.pick = pick; r.stats = b.stats; r.mergeNotes = [...b.notes].map(([k, v]) => k);
    let s = ''; for (let i = 0; i < b.bytes.length; i += 32768) s += String.fromCharCode.apply(null, b.bytes.subarray(i, i + 32768));
    r.out = btoa(s);
  } catch (e) { r.state = 'failed'; r.reason = e.message + ' ' + (e.stack || '').split('\n').slice(1, 3).join(' '); }
  E.close(src); if (comp) E.close(comp);
  r.ms = performance.now() - t0; return r;
}
"""


def judge(path, password, pick, out):
    """Runs in its own process: qpdf structure check, then MuPDF page-by-page comparison."""
    import io, pikepdf, pymupdf
    from PIL import Image, ImageChops
    pymupdf.TOOLS.mupdf_display_errors(False); pymupdf.TOOLS.mupdf_display_warnings(False)
    v = {}
    try:
        with pikepdf.open(io.BytesIO(out)) as p:
            v['qpdf'] = [str(x)[:160] for x in p.check_pdf_syntax()][:4] if hasattr(p, 'check_pdf_syntax') else [str(x)[:160] for x in p.check()][:4]
            v['qpages'] = len(p.pages)
    except Exception as e:
        v['qpdf'] = ['OPEN: ' + str(e)[:200]]
    try:
        o = pymupdf.open(stream=out, filetype='pdf'); v['mupages'] = o.page_count
    except Exception as e:
        v['mupdf'] = 'OUTPUT: ' + str(e)[:200]; return v
    try:
        s = pymupdf.open(path, filetype='pdf')
        if s.needs_pass and not s.authenticate(password or ''): v['mupdf'] = 'source locked for MuPDF'; return v
        if s.page_count == 0: v['mupdf'] = 'source has no pages for MuPDF'; return v
    except Exception as e:
        v['mupdf'] = 'SOURCE: ' + str(e)[:120]; return v
    diffs = []
    for k, i in enumerate(pick):
        try:
            def shot(doc, n):
                pg = doc[n]; z = min(2, 300 / max(pg.rect.width, pg.rect.height, 1)); px = pg.get_pixmap(matrix=pymupdf.Matrix(z, z), alpha=False)
                return Image.frombytes('RGB', (px.width, px.height), px.samples)
            a = shot(s, i)
        except Exception as e:
            diffs.append(f'source p{i+1}: {str(e)[:60]}'); continue
        try: b = shot(o, k + 1)
        except Exception as e: diffs.append(f'OUT p{i+1}: {str(e)[:60]}'); continue
        if abs(a.width - b.width) > 2 or abs(a.height - b.height) > 2: diffs.append(f'size {a.size} {b.size}'); continue
        if a.size != b.size: b = b.resize(a.size)
        h = ImageChops.difference(a, b).convert('L').histogram(); diffs.append(round(sum(h[40:]) / (a.width * a.height), 4))
    v['diff'] = diffs
    return v


async def worker(n, args, browser, queue, pool, sink, companion, known):
    ctx = page = None
    async def fresh():
        nonlocal ctx, page
        if ctx: await ctx.close()
        ctx = await browser.new_context(); page = await ctx.new_page()
        await page.goto(HTML.as_uri()); await page.evaluate('__app.ready.then(() => 1)')
    await fresh(); done = 0
    while queue:
        f = queue.popleft(); rec = {'file': f.name, 'dir': f.parent.name, 'kb': f.stat().st_size // 1024}
        try:
            data = f.read_bytes()
            pw = [*known.get(f.name, []), 'user', 'owner', 'view', 'master', 'attachment', 'wwwww', 'password', 'test', '1234']
            r = await asyncio.wait_for(page.evaluate(JS, dict(name=f.name, data=base64.b64encode(data).decode(), companion=companion, passwords=pw, maxPages=MAX_PAGES)), args.timeout)
            out = r.pop('out', None); rec.update(r)
            if out is not None:
                out = base64.b64decode(out); rec['outkb'] = len(out) // 1024
                if args.keep: Path(args.keep, f.stem + '.out.pdf').write_bytes(out)
                try: rec['judge'] = await asyncio.wait_for(asyncio.wrap_future(pool.submit(judge, str(f), r.get('password'), r['pick'], out)), 60)
                except cf.process.BrokenProcessPool: rec['judge'] = {'mupdf': 'judge crashed'}; pool = args.pools[n] = cf.ProcessPoolExecutor(1)
                except asyncio.TimeoutError: rec['judge'] = {'mupdf': 'judge timed out'}; pool = args.pools[n] = cf.ProcessPoolExecutor(1)
        except asyncio.TimeoutError: rec.update(state='timeout'); await fresh()
        except Exception as e: rec.update(state='crash', reason=str(e)[:300]); await fresh()
        sink(rec); done += 1
        if done % 60 == 0: await fresh()
    await ctx.close()


async def main():
    ap = argparse.ArgumentParser(); ap.add_argument('out'); ap.add_argument('folders', nargs='*')
    ap.add_argument('--jobs', type=int, default=4); ap.add_argument('--every', type=int, default=1); ap.add_argument('--offset', type=int, default=0)
    ap.add_argument('--only'); ap.add_argument('--files'); ap.add_argument('--timeout', type=int, default=90); ap.add_argument('--keep'); ap.add_argument('--browser', default='chrome'); ap.add_argument('--passwords')
    args = ap.parse_args()
    files = [Path(x) for x in Path(args.files).read_text('utf-8').splitlines() if x] if args.files else sorted(p for d in args.folders for p in Path(d).glob('*.pdf'))
    if args.only: files = [f for f in files if args.only in f.name]
    files = files[args.offset::args.every]
    if args.keep: Path(args.keep).mkdir(parents=True, exist_ok=True)
    known = json.loads(Path(args.passwords).read_text()) if args.passwords else {}
    companion = base64.b64encode((HERE / 'companion.pdf').read_bytes()).decode()
    t = time.time(); count = 0; queue = collections.deque(files); args.jobs = min(args.jobs, len(files) or 1)
    with open(args.out, 'w', encoding='utf-8') as fh:
        def sink(rec):
            nonlocal count; count += 1; fh.write(json.dumps(rec) + '\n'); fh.flush()
        async with async_playwright() as p:
            launch = lambda: p.chromium.launch(channel=args.browser) if args.browser in ('chrome', 'msedge') else getattr(p, args.browser).launch()
            browsers = await asyncio.gather(*(launch() for _ in range(args.jobs)))
            args.pools = [cf.ProcessPoolExecutor(1) for _ in browsers]
            await asyncio.gather(*(worker(n, args, b, queue, args.pools[n], sink, companion, known) for n, b in enumerate(browsers)))
            for b in browsers: await b.close()
            for q in args.pools: q.shutdown(cancel_futures=True)
    print(f'{count} files in {time.time() - t:.0f}s')
    report(args.out)


def bad_diff(rec): return [d for d in rec.get('judge', {}).get('diff', []) if (isinstance(d, (int, float)) and d > 0.01) or (isinstance(d, str) and not d.startswith('source'))]

def report(path):
    recs = [json.loads(x) for x in open(path, encoding='utf-8')]
    c = collections.Counter(r['state'] for r in recs); print(dict(c))
    show = lambda title, rows: print(f'\n{title}: {len(rows)}', *rows[:45], sep='\n  ') if rows else None
    show('FAILED / TIMEOUT / CRASH', [f"{r['file']}: {r['state']} {r.get('reason', '')[:170]}" for r in recs if r['state'] not in ('merged', 'rejected')])
    show('REJECTED', [f"{r['file']}: {r['reason'][:90]}" for r in recs if r['state'] == 'rejected'])
    m = [r for r in recs if r['state'] == 'merged']
    show('PAGES ADDED AS IMAGES (not XFA)', [f"{r['file']}: {r['stats'].get('bad')}" for r in m if r['stats']['image'] and not r['xfa']])
    show('REBUILT BY PDF.JS', [f"{r['file']}: {r['stats'].get('bad')}" for r in m if r['stats']['alt']])
    show('QPDF COMPLAINTS', [f"{r['file']}: {r['judge']['qpdf'][:2]}" for r in m if r['judge'].get('qpdf')])
    show('LOOKS DIFFERENT IN MUPDF', [f"{r['file']}: {bad_diff(r)} {r['notes']}" for r in m if bad_diff(r) and not r['xfa'] and not r['stats']['image']])
    show('MUPDF COULD NOT JUDGE', [f"{r['file']}: {r['judge']['mupdf']}" for r in m if 'mupdf' in r['judge']])
    ok = [r for r in m if not r['judge'].get('qpdf') and not bad_diff(r) and 'diff' in r['judge']]
    print(f'\nclean: {len(ok)} of {len(m)} merged; pages compared {sum(len(r["judge"].get("diff", [])) for r in m)}; slowest', sorted(((round(r.get('ms', 0) / 1000, 1), r['file']) for r in recs), reverse=True)[:5])


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--report': report(sys.argv[2])
    else: asyncio.run(main())
