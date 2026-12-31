"""Drive the page the way a person would (choose files, type passwords, click, drag, merge, download)
and inspect the downloaded PDF with pikepdf / MuPDF.

usage: python test_features.py [--browser chrome|msedge|firefox|webkit]
"""
import datetime, functools, http.server, io, sys, threading, time, traceback
from pathlib import Path
import pikepdf, pymupdf
from playwright.sync_api import sync_playwright

HERE = Path(__file__).parent; GEN = HERE / 'generated'; HTML = HERE.parent / 'paper-jam.html'
NAME = sys.argv[sys.argv.index('--browser') + 1] if '--browser' in sys.argv else 'chrome'
TESTS = []
class Quiet(http.server.SimpleHTTPRequestHandler): log_message = lambda *a: None
test = lambda f: TESTS.append(f) or f


PICKER = """window.saved = { calls: [], removed: 0, bytes: null, fail: false, answer: 'My report.pdf' };
window.showSaveFilePicker = async (o) => {
  saved.calls.push(o); if (!saved.answer) throw new DOMException('', 'AbortError');
  return { name: saved.answer, getFile: async () => ({ size: saved.bytes ? saved.bytes.length : 0 }), remove: async () => { saved.removed++; },
    createWritable: async () => { if (saved.fail) throw new DOMException('locked', 'NoModificationAllowedError'); let b; return { write: async (x) => { b = x; }, close: async () => { saved.bytes = b; } }; } };
};"""


class App:
    def __init__(self, browser, picker=False):
        self.ctx = browser.new_context(accept_downloads=True, viewport={'width': 1280, 'height': 850}); self.p = self.ctx.new_page()
        self.errors = []; self.requests = []
        self.p.on('pageerror', lambda e: self.errors.append(str(e))); self.p.on('request', lambda r: self.requests.append(r.url) if not r.url.startswith(('file:', 'blob:', 'data:')) else None)
        # Automated browsers cannot use the system save dialog: test downloads, or a stand-in that writes to memory.
        self.p.add_init_script(PICKER if picker else 'window.showSaveFilePicker = undefined')
        self.p.goto(HTML.as_uri())
    def add(self, *names, wait=True):
        self.p.set_input_files('#picker', [str(GEN / n) for n in names])
        if wait: self.settle()
    def until(self, js, limit=20):
        # the page's security policy blocks wait_for_function, so poll
        end = time.time() + limit
        while not self.p.evaluate(js):
            if time.time() > end: raise TimeoutError(js)
            self.p.wait_for_timeout(40)
    def settle(self): self.until("!document.querySelector('.file.busy') && __app.sources.every(s => !s.busy)")
    def merge(self, **opts):
        if opts:
            self.p.click('#options')
            for k, v in opts.items(): self.p.set_checked('#opt-' + k, v)
            self.p.keyboard.press('Escape')
        with self.p.expect_download() as d: self.p.click('#merge')
        self.p.wait_for_selector('#done[open]'); self.summary = self.p.inner_text('#done'); self.filename = d.value.suggested_filename
        data = Path(d.value.path()).read_bytes(); self.p.click('#dn-close'); self.data = data
        return pikepdf.open(io.BytesIO(data))
    def order(self): return self.p.evaluate("__app.items.map(i => i.src.name.replace('.pdf','') + ':' + (i.page + 1) + (i.rot ? '@' + i.rot : ''))")
    def card(self, n): return self.p.locator('.card').nth(n)
    def pick(self, n): self.card(n).hover(); self.card(n).locator('.tick').click()

def fields(pdf):
    out = {}
    def walk(f, pre=''):
        n = pre + str(f.get('/T', '')); kids = [k for k in f.get('/Kids', []) if '/T' in k]
        for k in kids: walk(k, n + '.')
        if not kids: out[n] = f
    for f in pdf.Root.AcroForm.Fields: walk(f)
    return out
text = lambda data, i: pymupdf.open(stream=data)[i].get_text()


@test
def forms_with_same_names_stay_separate(a):
    a.add('form-same-names-a.pdf', 'form-same-names-b.pdf'); pdf = a.merge(); f = fields(pdf)
    assert {'name', 'email', 'name_2', 'email_2'} <= set(f), sorted(f)
    assert str(f['name'].V) == 'A-name' and str(f['name_2'].V) == 'B-name', (f['name'].V, f['name_2'].V)
    assert 'renamed' in a.summary
    for w in pdf.pages[1].Annots: assert w.P.objgen == pdf.pages[1].obj.objgen
    for v in f.values():
        font = str(v.get('/DA', '')).split()
        if font: assert font[0] in pdf.Root.AcroForm.DR.Font, (font, list(pdf.Root.AcroForm.DR.Font.keys()))

@test
def encrypted_form_text_survives(a):
    a.add('enc-aes-256-r6-restricted.pdf', 'enc-rc4-128-restricted.pdf'); pdf = a.merge()
    assert not pdf.is_encrypted; f = fields(pdf); assert str(f['name'].V) == 'par(en)s \\ name', repr(str(f['name'].V)); assert str(f['name_2'].V) == 'par(en)s \\ name'

@test
def password_prompt(a):
    a.add('enc-aes-256-r6-locked.pdf', wait=False); a.p.wait_for_selector('#password[open]')
    a.p.fill('#pw', 'nope'); a.p.keyboard.press('Enter'); a.p.wait_for_selector('#pw-wrong:not([hidden])')
    a.p.fill('#pw', 'user'); a.p.click('#pw-ok'); a.settle(); assert len(a.order()) == 1
    a.add('enc-aes-128-locked.pdf', wait=False); a.p.wait_for_selector('#password[open]'); a.p.fill('#pw', 'owner'); a.p.keyboard.press('Enter'); a.settle(); assert len(a.order()) == 2, 'owner password'
    a.add('enc-rc4-40-locked.pdf', wait=False); a.p.wait_for_selector('#password[open]'); a.p.click('text=Skip this file'); a.settle(); assert len(a.order()) == 2
    a.add('enc-unicode-password.pdf', wait=False); a.p.wait_for_selector('#password[open]'); a.p.fill('#pw', 'pässwörd€'); a.p.keyboard.press('Enter'); a.settle(); assert len(a.order()) == 5
    assert len(a.merge().pages) == 5

@test
def nested_fields_and_removed_page(a):
    a.add('form-nested-fields.pdf', 'form-two-pages.pdf'); a.card(2).hover(); a.card(2).locator('[title="Remove page"]').click()
    pdf = a.merge(); f = fields(pdf); assert 'person.name' in f and 'second' not in f, sorted(f); assert len(pdf.pages) == 2

@test
def signature_becomes_picture(a):
    a.add('form-signed.pdf'); pdf = a.merge(); assert 'sig1' not in fields(pdf); st = [x for x in pdf.pages[0].Annots if x.Subtype == '/Stamp']; assert len(st) == 1
    assert '/Perms' not in pdf.Root and 'signature' in a.summary.lower()

@test
def static_xfa_dropped(a): a.add('form-static-xfa.pdf'); pdf = a.merge(); assert '/XFA' not in pdf.Root.AcroForm and 'name' in fields(pdf)

@test
def forms_can_be_flattened(a):
    a.add('form-same-names-a.pdf'); pdf = a.merge(forms=False); assert '/AcroForm' not in pdf.Root; assert all(x.Subtype == '/Stamp' for x in pdf.pages[0].Annots) and len(pdf.pages[0].Annots) >= 5

@test
def links_and_bookmarks(a):
    a.add('nav-links-bookmarks.pdf', 'struct-objstm.pdf'); pdf = a.merge(bookmarks=True); pg = pdf.pages
    assert pg[0].Annots[0].Dest[0].objgen == pg[1].obj.objgen and pg[2].Annots[1].A.D[0].objgen == pg[1].obj.objgen
    assert str(pg[0].Annots[2].A.URI) == 'https://example.com/a?b=c'
    toc = pymupdf.open(stream=a.data).get_toc(); assert toc == [[1, 'nav-links-bookmarks.pdf', 1], [2, 'Première', 1], [3, 'Child', 3], [2, 'Second', 2], [1, 'struct-objstm.pdf', 4]], toc

@test
def bookmarks_off_keeps_the_files_own(a):
    assert not a.p.is_checked('#opt-bookmarks'); a.add('nav-links-bookmarks.pdf', 'struct-objstm.pdf'); a.merge()
    toc = pymupdf.open(stream=a.data).get_toc(); assert toc == [[1, 'Première', 1], [2, 'Child', 3], [1, 'Second', 2]], toc

@test
def save_dialog(a):
    a.add('struct-objstm.pdf'); assert not a.p.is_visible('#outname') and a.p.inner_text('#merge') == 'Jam it!'
    a.p.click('#merge'); a.p.wait_for_selector('#done[open]'); assert 'My report.pdf is saved' in a.p.inner_text('#done')
    pdf = pikepdf.open(io.BytesIO(bytes(a.p.evaluate('[...saved.bytes]')))); assert len(pdf.pages) == 3 and str(pdf.docinfo['/Title']) == 'My report'
    assert a.p.evaluate('saved.calls[0].suggestedName') == f'struct-objstm_merged_{datetime.date.today()}.pdf'; assert a.p.evaluate('saved.calls[0].startIn') == 'desktop'; a.p.click('#dn-close'); a.p.click('#merge'); a.p.wait_for_selector('#done[open]'); assert a.p.evaluate('[saved.calls[1].suggestedName, saved.calls[1].startIn.name]') == ['My report.pdf'] * 2
save_dialog.picker = True

@test
def save_dialog_cancelled_or_file_locked(a):
    a.add('struct-objstm.pdf'); a.p.evaluate('saved.answer = null'); a.p.click('#merge'); a.p.wait_for_timeout(300)
    assert not a.p.locator('dialog[open]').count() and not a.p.locator('.toast').count()
    a.p.evaluate("saved.answer = 'x.pdf'; saved.fail = true"); a.p.click('#merge'); a.p.wait_for_selector('.toast.bad'); assert a.p.evaluate('saved.removed') == 1 and not a.p.locator('dialog[open]').count()
    a.p.evaluate('saved.fail = false'); a.p.click('text=Save somewhere else'); a.until('saved.bytes !== null')
save_dialog_cancelled_or_file_locked.picker = True

@test
def links_to_removed_pages_are_dropped(a):
    a.add('nav-links-bookmarks.pdf'); a.pick(1); a.p.keyboard.press('Delete'); pdf = a.merge(); an = pdf.pages[0].Annots
    assert '/Dest' not in an[0] and '/A' not in an[1] and '/A' in an[2]; assert len(pdf.pages) == 2 and sum(1 for o in pdf.objects if isinstance(o, pikepdf.Dictionary) and o.get('/Type') == '/Page') == 2

@test
def hidden_layers_stay_hidden(a):
    a.add('layers-hidden.pdf', 'layers-basestate-off.pdf'); pdf = a.merge(); oc = pdf.Root.OCProperties; assert len(oc.OCGs) == 4 and len(oc.D.OFF) == 2 and all(str(x.Name) == 'Hidden' for x in oc.D.OFF)

@test
def attachments_and_portfolio(a):
    a.add('attachments.pdf', 'portfolio.pdf'); a.p.click('text=Add them too'); a.until('__app.items.length === 5'); a.settle()
    pdf = a.merge(); assert len(pdf.attachments) == 4 and pdf.attachments['notes.txt'].get_file().read_bytes() == b'hello', list(pdf.attachments); assert 'Inner' in text(a.data, 4)

@test
def damaged_page_list_keeps_every_page(a):
    a.add('bad-kid-missing.pdf', 'bad-count-0.pdf', 'bad-count-99.pdf', 'odd-direct-pages.pdf', 'bad-page-tree-loop.pdf'); a.merge(); assert [text(a.data, i).split()[-1] for i in range(15)] == ['1', '2', '3'] * 5

@test
def incremental_update_uses_latest(a): a.add('struct-incremental.pdf'); a.merge(); d = [text(a.data, i) for i in range(2)]; assert 'Added later' in d[0] and 'Page 3' in d[1]

@test
def rotate_reorder_undo(a):
    a.add('page-rotations.pdf', 'page-a4-mix.pdf'); a.pick(0); a.p.click('[data-do=right]'); a.p.click('[data-do=end]')
    assert a.order() == ['page-rotations:2', 'page-rotations:3', 'page-a4-mix:1', 'page-a4-mix:2', 'page-rotations:1@90'] or a.order()[-1].endswith(':1@90'), a.order()
    pdf = a.merge(); assert pdf.pages[4].Rotate in (90, 180), pdf.pages[4].Rotate; n = len(a.order())
    a.p.keyboard.press('Control+z'); assert not a.order()[-1].endswith('@90'); a.p.keyboard.press('Control+z'); assert not any('@' in x for x in a.order()) and len(a.order()) == n

@test
def drag_with_mouse(a):
    a.add('struct-objstm.pdf'); s, t = a.card(0).bounding_box(), a.card(2).bounding_box()
    a.p.mouse.move(s['x'] + 60, s['y'] + 70); a.p.mouse.down(); a.p.mouse.move(s['x'] + 90, s['y'] + 80); a.p.mouse.move(t['x'] + t['width'] - 15, t['y'] + 70, steps=5); assert a.p.locator('#ghost').count() == 1; a.p.mouse.up()
    assert [x[-1] for x in a.order()] == ['2', '3', '1'], a.order(); a.merge(); assert [text(a.data, i).split()[-1] for i in range(3)] == ['2', '3', '1']

@test
def keyboard_only(a):
    a.add('struct-objstm.pdf'); a.card(0).focus(); a.p.keyboard.press('Alt+ArrowRight'); assert [x[-1] for x in a.order()] == ['2', '1', '3'], a.order()
    a.p.keyboard.press('ArrowRight'); a.p.keyboard.press('Delete'); assert [x[-1] for x in a.order()] == ['2', '1'], a.order(); a.p.keyboard.press('r'); assert '@90' in ''.join(a.order())

@test
def drop_files_and_bad_files(a):
    a.p.evaluate("""() => { const dt = new DataTransfer(); dt.items.add(new File(['%PDF-1.4 rubbish'], 'broken.pdf', {type:'application/pdf'})); dt.items.add(new File([''], 'none.pdf')); for (const t of ['dragenter','dragover','drop']) dispatchEvent(new DragEvent(t, {dataTransfer: dt, bubbles: true, cancelable: true})); }""")
    a.p.wait_for_selector('.toast.bad >> nth=1'); t = a.p.inner_text('#toasts'); assert 'broken.pdf' in t and 'empty' in t, t; assert a.p.is_visible('#empty')

@test
def long_document(a):
    a.add('struct-500-pages.pdf'); assert a.p.locator('.card').count() == 500; pdf = a.merge(check=False); assert len(pdf.pages) == 500 and 'Page 500' in text(a.data, 499)

@test
def file_name_and_title(a):
    same = lambda want: a.filename in (want, want.replace(' ', '_') if NAME == 'webkit' and sys.platform == 'linux' else want)      # that browser changes spaces itself
    a.add('Ünïcödé — 名前.pdf'); a.merge(); assert same(f'Ünïcödé — 名前_merged_{datetime.date.today()}.pdf'), a.filename; a.p.fill('#outname', 'My: report/2026.pdf'); pdf = a.merge(); assert same('My- report-2026.pdf'), a.filename; assert str(pdf.docinfo['/Title']) == 'My- report-2026'


SHOWN = "document.querySelector('#vw-page').textContent"
SHARP = "!document.querySelector('#viewer.loading') && !!document.querySelector('#vw-sheet canvas')"
WIDE = "document.querySelector('#vw-sheet').offsetWidth"

@test
def page_preview(a):
    a.add('struct-objstm.pdf'); a.add('page-a4-mix.pdf'); a.card(1).locator('.sheet').click(); a.p.wait_for_selector('#viewer[open]'); a.until(SHARP); assert a.p.evaluate(SHOWN) == 'p. 2 of 3' and not a.p.evaluate("document.querySelectorAll('[aria-selected=true]').length")
    assert a.p.evaluate("(() => { const c = document.querySelector('#vw-sheet canvas'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; return c.width >= c.clientWidth && d.some((v) => v < 128); })()"), 'sharp and not empty'
    fit = a.p.evaluate(WIDE); a.p.click('#vw-sheet'); assert abs(a.p.evaluate(WIDE) - 2 * fit) < 3; a.p.wait_for_timeout(300); a.until(SHARP); assert a.p.evaluate("document.querySelector('#vw-sheet canvas').width") >= 2 * fit - 3; a.p.keyboard.press('0'); assert a.p.evaluate(WIDE) == fit
    a.p.keyboard.press('ArrowRight'); assert a.p.evaluate(SHOWN) == 'p. 3 of 3'; a.p.click('#vw-next'); assert a.p.inner_text('#vw-name') == 'page-a4-mix.pdf'; a.p.click('#vw-prev'); a.p.keyboard.press('ArrowLeft'); a.p.keyboard.press('ArrowLeft'); assert a.p.evaluate(SHOWN) == 'p. 1 of 3' and a.p.is_disabled('#vw-prev')
    tall = "(() => { const s = document.querySelector('#vw-sheet'); return s.offsetHeight > s.offsetWidth; })()"; assert a.p.evaluate(tall); a.p.click('#vw-turn'); a.until(SHARP); assert not a.p.evaluate(tall) and a.order()[0].endswith('@90')
    n = len(a.order()); a.p.click('#vw-remove'); assert len(a.order()) == n - 1 and a.p.evaluate(SHOWN) == 'p. 2 of 3'; a.p.keyboard.press('Control+z'); assert len(a.order()) == n
    a.p.keyboard.press('Escape'); assert not a.p.locator('dialog[open]').count(); assert a.p.evaluate("document.activeElement.classList.contains('card')"); a.p.keyboard.press('Enter'); assert a.p.locator('#viewer[open]').count(); a.p.mouse.click(120, 400); assert not a.p.locator('dialog[open]').count(), 'click beside the page'

@test
def preview_of_the_last_page_and_a_form(a):
    a.add('form-same-names-a.pdf'); a.card(0).focus(); a.p.keyboard.press('Enter'); a.until(SHARP); assert a.p.is_disabled('#vw-prev') and a.p.is_disabled('#vw-next'); a.p.keyboard.press('Delete'); assert not a.p.locator('dialog[open]').count() and a.p.is_visible('#empty')

@test
def selecting_pages(a):
    a.add('page-a4-mix.pdf', 'struct-objstm.pdf'); assert a.p.locator('#files #add').is_visible() and a.p.locator('.file').count() == 2; a.pick(0); assert a.p.inner_text('#sel-count') == '1 page selected'; a.card(3).locator('.sheet').click(modifiers=['Shift']); assert a.p.inner_text('#sel-count') == '4 pages selected' and not a.p.locator('dialog[open]').count(); a.pick(0); assert a.p.inner_text('#sel-count') == '3 pages selected'
    a.card(0).focus(); a.p.keyboard.press(' '); assert a.p.inner_text('#sel-count') == '4 pages selected'

@test
def stuck_workers_do_not_hold_up_other_files(a):
    a.p.add_init_script("(() => { const all = [], Real = Worker; window.ended = 0; window.Worker = class extends Real { constructor(u) { super(u); all.push(this); } terminate() { ended++; super.terminate(); } }; window.jam = () => all.splice(0).forEach((w) => { w.postMessage = () => {}; }); })()")
    a.p.reload(); a.p.evaluate('__app.ready.then(() => 1)')
    for n in ('struct-objstm.pdf', 'page-a4-mix.pdf', 'form-same-names-a.pdf', 'nav-links-bookmarks.pdf'): a.add(n)
    n = len(a.order()); a.until("document.querySelectorAll('.card .ready').length === " + str(n)); a.p.evaluate('jam()'); began = time.time()
    a.add('form-same-names-b.pdf'); assert len(a.merge().pages) == n + 1; assert time.time() - began < 15, 'other files had to wait'
    a.p.keyboard.press('Control+a'); a.p.keyboard.press('Delete'); assert len(a.order()) == 0

@test
def about_box(a):
    assert not a.p.is_visible('#donate') and not a.p.is_visible('#add')
    assert not a.p.is_visible('.drop .offline'), 'already offline'; a.p.click('#about-open'); assert not a.p.is_visible('#about .offline'); a.p.click('#about summary'); t = a.p.inner_text('#licence-text')
    for part in ('Copyright (c) 2026 steronz', 'Adobe Systems Incorporated', 'SIL OPEN FONT LICENSE', 'Apache License', 'PDFium', 'OpenJPEG'): assert part in t, part
    assert 'GNU General Public' not in t; assert a.p.get_attribute('#about a[href$=issues]', 'href') == 'https://github.com/steronz/paper-jam/issues'; assert a.p.get_attribute('#donate', 'href') == 'https://ko-fi.com/steronz'; a.p.click('#about-close')

@test
def donate_only_on_the_website(a):
    shown = lambda: [a.p.is_visible('#donate'), a.p.evaluate("getComputedStyle(document.querySelector('.thanks')).display !== 'none'")]
    assert shown() == [False, False], 'downloaded copy'
    a.ctx.route('**/*', lambda r: r.fulfill(body=HTML.read_bytes(), content_type='text/html') if r.request.is_navigation_request() else r.fallback())
    for url, want in (('https://paperjam.steronz.com/', True), ('https://example.com/', False)):
        a.p.goto(url); assert shown() == [want, want], url
    a.requests = [r for r in a.requests if r not in ('https://paperjam.steronz.com/', 'https://example.com/')]

@test
def download_from_the_website(a):
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=str(HERE.parent))); threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        a.p.goto(f'http://127.0.0.1:{srv.server_port}/')
        with a.p.expect_download() as d: a.p.click('.drop .offline')
        assert d.value.suggested_filename == 'paper-jam.html' and Path(d.value.path()).read_bytes() == HTML.read_bytes()
        a.add('struct-objstm.pdf'); assert len(a.merge().pages) == 3
    finally: srv.shutdown()
    a.requests = [r for r in a.requests if not r.startswith(f'http://127.0.0.1:{srv.server_port}/')]


if __name__ == '__main__':
    failed = 0
    with sync_playwright() as p:
        b = p.chromium.launch(channel=NAME) if NAME in ('chrome', 'msedge') else getattr(p, NAME).launch()
        for t in TESTS:
            began = time.time(); a = App(b, getattr(t, 'picker', False)); a.p.set_default_timeout(20000)
            try:
                t(a); assert not a.errors, a.errors; assert not a.requests, ('network use', a.requests); print('ok  ', t.__name__, f'{time.time() - began:.1f}s', flush=True)
            except Exception as e: failed += 1; print('FAIL', t.__name__, '-', (str(e) or traceback.format_exc()[-300:])[:500])
            a.ctx.close()
        b.close()
    print(f'{len(TESTS) - failed} of {len(TESTS)} passed in {NAME}'); sys.exit(bool(failed))
