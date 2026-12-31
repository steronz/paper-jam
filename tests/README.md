# Tests

GitHub runs all of these on every commit (see `.github/workflows/tests.yml` and the repository's **Actions** tab):
the page tests in Chrome, Firefox and WebKit, and 1,963 PDFs merged in Chrome, split over eight machines.

To run them yourself, set up once (Python 3): `pip install -r requirements.txt`. Chrome or Edge must be installed.

| Command | What it does |
| --- | --- |
| `python make_pdfs.py generated` | Writes 67 PDFs with specific problems, plus 10 files that must be refused |
| `python get_corpus.py corpus` | Downloads the two public collections: 1,136 PDFs from `mozilla/pdf.js` and 750 from `qpdf/qpdf` (190 MB) |
| `python test_features.py` | Uses the page like a person would, then inspects the downloads. `--browser firefox` and `webkit` work after `playwright install` |
| `python run_corpus.py out.jsonl FOLDER... --passwords passwords.json` | Merges every PDF in the folders and has qpdf and MuPDF judge the results |

`run_corpus.py` works on any folder, so you can point it at your own PDFs.

With `--expect expected.json` it fails if any file does worse than recorded there. Each line in that file is the number of pages,
then any problems already known, most of which come from the PDF itself. Files not listed must merge without problems.
After a change that is meant to alter results, `python run_corpus.py --learn expected.json out.jsonl...` records new ones.

The collections are downloaded from fixed upstream commits, not stored here, because the PDFs belong to other projects and people.

To rebuild `paper-jam.html` after editing `src`, run `python build.py VENDOR_FOLDER` (see the note at the top of that file).
The tests use the built page, so rebuild before you commit.
