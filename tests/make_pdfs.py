"""Generate PDFs for situations the public collections do not cover well, plus files that must be refused.

usage: python make_pdfs.py OUTPUT_FOLDER      (also writes companion.pdf next to this script)
"""
import io, os, re, sys, zlib
from pathlib import Path
import pikepdf, pymupdf
from pikepdf import Array, Dictionary, Name, Pdf, Stream, String
from reportlab.lib.pagesizes import A4, letter
from reportlab.pdfgen import canvas

OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)
HERE = Path(__file__).parent


def doc(label, pages=3, size=letter, **kw):
    b = io.BytesIO(); c = canvas.Canvas(b, pagesize=size, invariant=1, **kw)
    for i in range(pages):
        c.setFont('Helvetica-Bold', 40); c.drawString(60, size[1] - 110, f'{label}')
        c.setFont('Times-Roman', 90); c.drawString(60, size[1] / 2, f'Page {i + 1}')
        c.setFillColorRGB((i * .37) % 1, .4, .7); c.rect(60, 80, 200 + 40 * i, 90, fill=1); c.setFillColorRGB(0, 0, 0); c.showPage()
    c.save(); return b.getvalue()


def form(label, fields, value='', page2=False, font='Helvetica'):
    b = io.BytesIO(); c = canvas.Canvas(b, pagesize=letter, invariant=1)
    c.setFont('Helvetica', 24); c.drawString(60, 700, label); f = c.acroForm
    for i, n in enumerate(fields): f.textfield(name=n, value=f'{value}{n}', x=60, y=640 - 45 * i, width=300, height=28, fontName=font)
    f.checkbox(name='agree', x=60, y=300, checked=True)
    for v in ('a', 'b', 'c'): f.radio(name='pick', value=v, selected=v == 'b', x=60 + 50 * ord(v) - 50 * 97, y=250)
    f.choice(name='colour', value='Red', options=['Red', 'Green', 'Blue'], x=60, y=190, width=120, height=24)
    if page2: c.showPage(); c.setFont('Helvetica', 24); c.drawString(60, 700, label + ' second page'); f.textfield(name='second', value='on page two', x=60, y=640, width=300, height=28)
    c.save(); return b.getvalue()


def put(name, data): (OUT / name).write_bytes(data)
def edit(data, fn, **save):
    with Pdf.open(io.BytesIO(data)) as p:
        fn(p); b = io.BytesIO(); p.save(b, **save); return b.getvalue()

base = doc('Plain')
(HERE / 'companion.pdf').write_bytes(form('Companion', ['name', 'email'], 'c-'))

# ---- encryption: every method, with and without an opening password ----
for tag, kw in {'rc4-40': dict(R=2), 'rc4-128': dict(R=3, aes=False, metadata=False), 'aes-128': dict(R=4, aes=True), 'aes-128-plainmeta': dict(R=4, aes=True, metadata=False), 'aes-256-r5': dict(R=5), 'aes-256-r6': dict(R=6)}.items():
    if kw['R'] == 2: kw = dict(R=2, aes=False, metadata=False)
    if kw['R'] == 3: kw = dict(R=3, aes=False, metadata=False)
    for who, user in (('restricted', ''), ('locked', 'user')):
        allow = pikepdf.Permissions(extract=False, modify_other=False, modify_assembly=False, modify_annotation=False, modify_form=False, print_highres=False, print_lowres=False)
        try: put(f'enc-{tag}-{who}.pdf', edit(form(f'{tag} {who}', ['name', 'x'], 'par(en)s \\ '), lambda p: None, encryption=pikepdf.Encryption(user=user, owner='owner', allow=allow, **kw)))
        except Exception as e: print('skip', tag, who, e)
put('enc-aes-256-objstm.pdf', edit(form('objstm', ['name']), lambda p: None, encryption=pikepdf.Encryption(user='', owner='owner', R=6), object_stream_mode=pikepdf.ObjectStreamMode.generate))
put('enc-unicode-password.pdf', edit(base, lambda p: None, encryption=pikepdf.Encryption(user='pässwörd€', owner='x', R=6)))

# ---- forms ----
put('form-same-names-a.pdf', form('Form A', ['name', 'email'], 'A-')); put('form-same-names-b.pdf', form('Form B', ['name', 'email'], 'B-', font='Times-Roman'))
put('form-two-pages.pdf', form('Two pages', ['name'], page2=True))
def static_xfa(p): p.Root.AcroForm.XFA = Array([String('template'), Stream(p, b'<template xmlns="http://www.xfa.org/schema/xfa-template/3.0/"/>'), String('datasets'), Stream(p, b'<xfa:datasets xmlns:xfa="http://www.xfa.org/schema/xfa-data/1.0/"/>')])
put('form-static-xfa.pdf', edit(form('Static XFA', ['name']), static_xfa))
def no_ap(p):
    for a in p.pages[0].Annots:
        if '/AP' in a and a.get('/FT') == '/Tx': del a.AP
    p.Root.AcroForm.NeedAppearances = True
put('form-need-appearances.pdf', edit(form('Need appearances', ['name', 'email']), no_ap))
def nested(p):
    top = p.make_indirect(Dictionary(T=String('person'), Kids=Array()))
    for a in list(p.Root.AcroForm.Fields):
        if a.get('/FT') == '/Tx': a.Parent = top; top.Kids.append(a)
    p.Root.AcroForm.Fields = Array([top] + [a for a in p.Root.AcroForm.Fields if a.get('/FT') != '/Tx'])
put('form-nested-fields.pdf', edit(form('Nested', ['name', 'email']), nested))
def orphan(p): p.Root.AcroForm.Fields = Array()
put('form-orphan-widgets.pdf', edit(form('Orphans', ['name']), orphan))
def loop(p): a = p.Root.AcroForm.Fields[0]; a.Parent = a; a.Kids = Array([a])
put('form-parent-loop.pdf', edit(form('Loop', ['name', 'z']), loop))
def signed(p):
    ap = Stream(p, b'0 0 .8 rg 0 0 200 50 re f 1 g BT /F1 18 Tf 10 18 Td (Signed by Test) Tj ET', Type=Name.XObject, Subtype=Name.Form, BBox=[0, 0, 200, 50], Resources=Dictionary(Font=Dictionary(F1=Dictionary(Type=Name.Font, Subtype=Name.Type1, BaseFont=Name.Helvetica))))
    w = p.make_indirect(Dictionary(Type=Name.Annot, Subtype=Name.Widget, FT=Name.Sig, T=String('sig1'), Rect=[300, 500, 500, 550], F=132, AP=Dictionary(N=ap), P=p.pages[0].obj, V=p.make_indirect(Dictionary(Type=Name.Sig, Filter=Name('/Adobe.PPKLite'), SubFilter=Name('/adbe.pkcs7.detached'), Contents=b'\0' * 64, ByteRange=[0, 1, 2, 3]))))
    p.pages[0].Annots.append(w); p.Root.AcroForm.Fields.append(w); p.Root.AcroForm.SigFlags = 3; p.Root.Perms = Dictionary(DocMDP=w.V)
put('form-signed.pdf', edit(form('Signed', ['name']), signed))

# ---- damage ----
put('bad-no-xref.pdf', base[:base.rindex(b'xref\n0')] + b'%%EOF')
put('bad-truncated-70.pdf', base[:int(len(base) * .7)])
put('bad-startxref.pdf', re.sub(rb'startxref\s+\d+', b'startxref\n999999999', base))
put('bad-shifted-xref.pdf', base.replace(b'%PDF-1.3', b'%PDF-1.3\n% inserted by a broken mail gateway', 1))
put('bad-junk-before.pdf', b'HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\n\r\n' + base)
put('bad-junk-after.pdf', base + b'\n<html>trailing ad</html>' * 200)
put('bad-no-header.pdf', base[base.index(b'\n') + 1:])
put('bad-stream-lengths.pdf', re.sub(rb'/Length \d+', b'/Length 7', base))
crlf = base.replace(b'\n', b'\r\n'); put('bad-crlf-converted.pdf', crlf)
put('bad-no-endobj.pdf', base.replace(b'endobj', b''))
put('bad-null-bytes-end.pdf', base + b'\0' * 5000)
put('bad-objstm-no-xref.pdf', (lambda d: d[:d.rindex(b'startxref')])(edit(base, lambda p: None, object_stream_mode=pikepdf.ObjectStreamMode.generate)))
def wrong_count(p): p.Root.Pages.Count = 99
def zero_count(p): p.Root.Pages.Count = 0
def neg_count(p): p.Root.Pages.Count = -1
for n, f in (('99', wrong_count), ('0', zero_count), ('neg', neg_count)): put(f'bad-count-{n}.pdf', edit(base, f))
def null_kid(p): p.Root.Pages.Kids.insert(1, None) if False else p.Root.Pages.Kids.append(p.make_indirect(Dictionary()))
put('bad-empty-kid.pdf', edit(base, null_kid))
put('bad-kid-missing.pdf', re.sub(rb'/Kids \[ (\d+ 0 R)', rb'/Kids [ 777 0 R \1', base))
def cyc(p): p.Root.Pages.Kids.append(p.Root.Pages)
put('bad-page-tree-loop.pdf', edit(base, cyc))
def direct(p):
    p.Root.Pages.Kids = Array([Dictionary({k: v for k, v in pg.obj.items() if k != '/Parent'}) for pg in p.pages])
put('odd-direct-pages.pdf', edit(base, direct))

# ---- page attributes ----
def inherit(p):
    r = p.Root.Pages
    r.MediaBox = Array([0, 0, 612, 792]); r.Rotate = 90; r.CropBox = Array([30, 30, 580, 760]); r.Resources = p.pages[0].Resources
    for pg in p.pages:
        for k in ('/MediaBox', '/Rotate', '/Resources'):
            if k in pg.obj: del pg.obj[k]
put('page-inherited-attributes.pdf', edit(base, inherit))
def rots(p):
    for i, r in enumerate((90, 180, 270)): p.pages[i].Rotate = r
put('page-rotations.pdf', edit(base, rots))
def oddrot(p): p.pages[0].Rotate = 450; p.pages[1].Rotate = -90; p.pages[2].Rotate = 45
put('page-odd-rotations.pdf', edit(base, oddrot))
def boxes(p):
    p.pages[0].MediaBox = Array([612, 792, 0, 0]); p.pages[1].MediaBox = Array([-100, -50, 512, 742]); p.pages[2].CropBox = Array([5000, 5000, 6000, 6000])
put('page-odd-boxes.pdf', edit(base, boxes))
def nobox(p):
    for pg in p.pages: del pg.obj['/MediaBox']
put('page-no-mediabox.pdf', edit(base, nobox))
def uu(p): p.pages[0].UserUnit = 2.5
put('page-userunit.pdf', edit(base, uu))
def nocontent(p): del p.pages[1].obj['/Contents']; p.pages[2].Contents = Array()
put('page-blank.pdf', edit(base, nocontent))
def split(p):
    pg = p.pages[0]; raw = pg.Contents.read_bytes(); cut = raw.index(b'BT') + 1
    pg.Contents = Array([Stream(p, raw[:raw.index(b'BT')]), Stream(p, raw[raw.index(b'BT'):])])
put('page-split-contents.pdf', edit(base, split))
put('page-huge.pdf', doc('Huge', 1, (14400, 14400))); put('page-tiny.pdf', doc('T', 1, (20, 20))); put('page-a4-mix.pdf', doc('A4', 2, A4))
def dup(p): p.Root.Pages.Kids.append(p.pages[0].obj); p.Root.Pages.Count = 4
put('page-same-page-twice.pdf', edit(base, dup))

# ---- links, bookmarks, layers, attachments ----
def links(p):
    for i, pg in enumerate(p.pages):
        t = p.pages[(i + 1) % 3].obj
        pg.obj.Annots = Array([p.make_indirect(Dictionary(Type=Name.Annot, Subtype=Name.Link, Rect=[60, 80, 260, 170], Border=[0, 0, 0], Dest=Array([t, Name.XYZ, 0, 700, 0]))),
                               p.make_indirect(Dictionary(Type=Name.Annot, Subtype=Name.Link, Rect=[60, 400, 260, 480], Border=[0, 0, 0], A=Dictionary(S=Name.GoTo, D=String('chap')))),
                               p.make_indirect(Dictionary(Type=Name.Annot, Subtype=Name.Link, Rect=[60, 600, 260, 680], Border=[0, 0, 0], A=Dictionary(S=Name.URI, URI=String('https://example.com/a?b=c'))))])
    p.Root.Names = Dictionary(Dests=Dictionary(Names=Array([String('chap'), Array([p.pages[1].obj, Name.Fit])])))
    with p.open_outline() as o:
        a = pikepdf.OutlineItem('Première', 0); a.children.append(pikepdf.OutlineItem('Child', 2)); o.root.extend([a, pikepdf.OutlineItem('Second', 1)])
put('nav-links-bookmarks.pdf', edit(base, links))
def layers(p):
    on, off = (p.make_indirect(Dictionary(Type=Name.OCG, Name=String(n))) for n in ('Shown', 'Hidden'))
    pg = p.pages[0]; pg.Resources.Properties = Dictionary(L1=on, L2=off)
    pg.contents_add(Stream(p, b'/OC /L1 BDC 0 .6 0 rg 300 300 120 120 re f EMC /OC /L2 BDC 1 0 0 rg 0 0 612 792 re f EMC'))
    p.Root.OCProperties = Dictionary(OCGs=Array([on, off]), D=Dictionary(Order=Array([on, off]), OFF=Array([off])))
put('layers-hidden.pdf', edit(base, layers))
def layers2(p): layers(p); d = p.Root.OCProperties.D; del d['/OFF']; d.BaseState = Name.OFF; d.ON = Array([p.Root.OCProperties.OCGs[0]])
put('layers-basestate-off.pdf', edit(base, layers2))
def attach(p): p.attachments['notes.txt'] = b'hello'; p.attachments['inner.pdf'] = doc('Inner', 1)
put('attachments.pdf', edit(base, attach))
def portfolio(p): attach(p); p.Root.Collection = Dictionary(Type=Name.Collection, View=Name.T)
put('portfolio.pdf', edit(doc('Cover', 1), portfolio))
def tagged(p): p.Root.StructTreeRoot = p.make_indirect(Dictionary(Type=Name.StructTreeRoot)); p.Root.MarkInfo = Dictionary(Marked=True); p.pages[0].obj.StructParents = 0
put('tagged.pdf', edit(base, tagged))

# ---- structure ----
put('struct-linearized.pdf', edit(doc('Linear', 6), lambda p: None, linearize=True))
put('struct-objstm.pdf', edit(base, lambda p: None, object_stream_mode=pikepdf.ObjectStreamMode.generate))
d = pymupdf.open(stream=base); d[0].insert_text((60, 200), 'Added later', fontsize=30, color=(1, 0, 0)); (OUT / 'struct-incremental.pdf').write_bytes(base); d2 = pymupdf.open(OUT / 'struct-incremental.pdf'); d2[0].insert_text((60, 200), 'Added later', fontsize=30, color=(1, 0, 0)); d2.delete_page(1); d2.saveIncr(); d2.close()
put('struct-embedded-uncompressed-pdf.pdf', edit(doc('Outer', 2), lambda p: p.attachments.__setitem__('x.pdf', doc('INNER WRONG', 3)), compress_streams=False, stream_decode_level=pikepdf.StreamDecodeLevel.generalized))
put('struct-500-pages.pdf', doc('Long', 500))
put('struct-crypt-names.pdf', base.replace(b'/F1', b'/F#31').replace(b'/Font', b'/F#6fnt'))
put('Ünïcödé — 名前.pdf', doc('Unicode name', 1))

# ---- must be refused, politely ----
NOT = OUT / 'refuse'; NOT.mkdir(exist_ok=True)
for n, b in {'empty.pdf': b'', 'zeros.pdf': b'\0' * 4096, 'word.pdf': b'PK\x03\x04' + b'x' * 500, 'oldword.pdf': b'\xd0\xcf\x11\xe0' + b'x' * 500, 'html.pdf': b'<!DOCTYPE html><html>404</html>', 'text.pdf': b'just text', 'png.pdf': b'\x89PNG\r\n\x1a\n' + b'x' * 99, 'header-only.pdf': b'%PDF-1.7\n', 'header-noise.pdf': b'%PDF-1.7\n' + os.urandom(20000)}.items(): (NOT / n).write_bytes(b)
def certificate(data): return re.sub(rb'/Filter\s*/Standard', b'/Filter /Adobe.PubSec', data)
(NOT / 'certificate.pdf').write_bytes(certificate((OUT / 'enc-aes-256-r6-restricted.pdf').read_bytes()))
print(len(list(OUT.glob('*.pdf'))), 'files,', len(list(NOT.glob('*.pdf'))), 'to refuse')
