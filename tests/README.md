# Tests

Set up once (Python 3): `pip install pikepdf pymupdf reportlab playwright pillow`. Chrome or Edge must be installed.

| Command | What it does |
| --- | --- |
| `python make_pdfs.py generated` | Writes 67 PDFs with specific problems, plus 10 files that must be refused |
| `python test_features.py` | Uses the page like a person would, then inspects the downloads. `--browser firefox` and `webkit` work after `playwright install` |
| `python run_corpus.py out.jsonl FOLDER --passwords passwords.json` | Merges every PDF in a folder and has qpdf and MuPDF judge the result |

`run_corpus.py` works on any folder, so you can point it at your own PDFs.
The public collections used were the PDFs in `mozilla/pdf.js` (`test/pdfs`) and in `qpdf/qpdf`.

To rebuild `paper-jam.html` after editing `src`, run `python build.py VENDOR_FOLDER` (see the note at the top of that file).
