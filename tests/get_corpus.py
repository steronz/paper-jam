"""Fetch the public PDF collections used by run_corpus.py, always from the same upstream commits.

usage: python get_corpus.py OUTPUT_FOLDER      (writes OUTPUT_FOLDER/pdfjs and OUTPUT_FOLDER/qpdf, about 190 MB)
The PDFs belong to their own projects and authors, so they are downloaded when needed, not kept in this repository.
"""
import collections, shutil, sys, tempfile, urllib.request, zipfile
from pathlib import Path

SOURCES = [  # folder, repository, commit, only paths starting with, number of PDFs
    ('pdfjs', 'mozilla/pdf.js', 'ba31bdb1438e9a2a6e502bca744ab32a88872dd4', 'test/pdfs/', 1136),
    ('qpdf', 'qpdf/qpdf', 'f09fc6833a3863f4f1a10b572b1930c527a75b00', '', 750),
]


def unpack(archive, out, start, count):
    out.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(archive) as z:
        paths = {n.split('/', 1)[1]: n for n in z.namelist() if n.lower().endswith('.pdf')}
        paths = {p: n for p, n in sorted(paths.items()) if p.startswith(start)}
        seen = collections.Counter(p.rsplit('/', 1)[-1].lower() for p in paths); names = set()
        for p, n in paths.items():
            base = p.rsplit('/', 1)[-1]
            name = (base if seen[base.lower()] == 1 else p.replace('/', '_'))[:-4] + '.pdf'      # same name in two folders: use the whole path
            assert name.lower() not in names, name
            names.add(name.lower()); (out / name).write_bytes(z.read(n))
    assert len(names) == count, f'{out.name}: expected {count} PDFs, found {len(names)}'
    print(f'{out.name}: {count} PDFs')


if __name__ == '__main__':
    for folder, repo, commit, start, count in SOURCES:
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp, 'a.zip')
            with urllib.request.urlopen(f'https://codeload.github.com/{repo}/zip/{commit}', timeout=120) as r, open(archive, 'wb') as f: shutil.copyfileobj(r, f)
            unpack(archive, Path(sys.argv[1], folder), start, count)
