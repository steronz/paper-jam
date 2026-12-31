"""Make the stand-in for Arial and Helvetica from Liberation Sans 2.1.5 (SIL Open Font License).

pdf.js ships version 1.07.4, which is under the GPL. This keeps the same characters from the newer
release, in the same glyph order, because pdf.js looks some glyphs up by number. The licence reserves
the name "Liberation" for unmodified fonts, so the result is renamed.

usage: python trim_fonts.py <vendor folder>     (needs fonttools)
"""
import copy, sys
from pathlib import Path
from fontTools import agl, subset
from fontTools.ttLib import TTFont
from fontTools.ttLib.reorderGlyphs import reorderGlyphs

vendor = Path(sys.argv[1]); old_dir = vendor / 'pdfjs/package/standard_fonts'; new_dir = vendor / 'liberation2/liberation-fonts-ttf-2.1.5'
out_dir = vendor / 'liberation2/trimmed'; out_dir.mkdir(exist_ok=True)
NAME = 'Paper Jam Sans'
SAME = {0x2011: 0x2D, 0xF001: 0xFB01, 0xF002: 0xFB02}      # non-breaking hyphen, and private codes for the fi and fl ligatures

for path in sorted(old_dir.glob('LiberationSans-*.ttf')):
    old, new = TTFont(path), TTFont(new_dir / path.name); style = path.stem.split('-')[1]
    old_order, new_cmap, new_names = old.getGlyphOrder(), new.getBestCmap(), set(new.getGlyphOrder())
    codes = {}
    for code, g in old.getBestCmap().items(): codes.setdefault(g, []).append(code)
    match, used = [], set()
    for g in old_order:                                   # the same glyph in the new release: by character, else by name
        found = next((new_cmap[c] for c in codes.get(g, []) if c in new_cmap and new_cmap[c] not in used), None) or (g if g in new_names and g not in used else None)
        match.append(found); used.add(found)
    missing = [g for g, m in zip(old_order, match) if m is None]
    keep = [m for m in match if m]
    opts = subset.Options(); opts.layout_features = []; opts.glyph_names = True; opts.notdef_outline = True; opts.recommended_glyphs = False; opts.name_IDs = ['*']; opts.hinting = True; opts.legacy_cmap = True; opts.symbol_cmap = True
    opts.drop_tables += ['GSUB', 'GPOS', 'GDEF', 'FFTM', 'DSIG', 'kern', 'meta']
    s = subset.Subsetter(opts); s.populate(glyphs=keep, unicodes=[c for c in old.getBestCmap() if c in new_cmap]); s.subset(new)
    for tag in new.keys(): new[tag]                       # read everything now: accented letters point at their parts by number until loaded
    for g in new.getGlyphOrder(): new['glyf'][g].expand(new['glyf'])
    left = set(new.getGlyphOrder()); extra = [g for g in new.getGlyphOrder() if g not in used]
    # a glyph that no longer exists leaves a hole; fill it with a copy, or a blank, so the numbers after it stay right
    order, blank = [], []
    for g, m in zip(old_order, match):
        if m is None:
            m = 'copy.' + g; like = next((new_cmap[c] for c in [SAME.get(c, c) for c in codes.get(g, []) or map(ord, agl.toUnicode(g))] if new_cmap.get(c) in left), None)
            new['glyf'].glyphs[m] = copy.deepcopy(new['glyf'][like]) if like else type(new['glyf']['.notdef'])(); new['hmtx'].metrics[m] = new['hmtx'][like] if like else (old['hmtx'][g][0], 0); new['glyf'].glyphOrder.append(m)
            for table in new['cmap'].tables:
                for c in codes.get(g, []):
                    if like and c not in new_cmap and table.isUnicode() and table.format != 14: table.cmap[c] = m
            if not like: blank.append(g)
            new.setGlyphOrder(list(new['glyf'].glyphOrder))
        order.append(m)
    for table in new['cmap'].tables:
        for c, twin in SAME.items():
            if c in old.getBestCmap() and c not in table.cmap and twin in table.cmap and table.isUnicode(): table.cmap[c] = table.cmap[twin]
    reorderGlyphs(new, order + extra)
    for rec in new['name'].names:
        if rec.nameID in (1, 3, 4, 16, 18): rec.string = NAME if rec.nameID in (1, 16) else f'{NAME} {style}'
        if rec.nameID == 6: rec.string = f'{NAME.replace(" ", "")}-{style}'
    new.save(out_dir / path.name)

    check = TTFont(out_dir / path.name); names = check.getGlyphOrder(); a, b = old['hmtx'], check['hmtx']
    scale = check['head'].unitsPerEm / old['head'].unitsPerEm
    wide = [(g, a[g][0], b[n][0]) for g, n in zip(old_order, names) if abs(a[g][0] * scale - b[n][0]) > 2]
    lost = [hex(c) for c in old.getBestCmap() if c not in check.getBestCmap()]
    moved = [hex(c) for c, g in old.getBestCmap().items() if c in check.getBestCmap() and check.getGlyphID(check.getBestCmap()[c]) != old.getGlyphID(g)]
    print(f'{path.name}: {path.stat().st_size:,} -> {(out_dir / path.name).stat().st_size:,}; filled {len(missing)}, blank {blank}; characters lost {lost}; at another number {moved}; {len(extra)} extra; widths changed {wide[:12]} ({len(wide)})')
