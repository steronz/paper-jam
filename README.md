<img src="logo.svg" width="72" alt="">

# Paper Jam

[![Tests](https://github.com/steronz/paper-jam/actions/workflows/tests.yml/badge.svg)](https://github.com/steronz/paper-jam/actions/workflows/tests.yml)

**The good kind of paper jam.** One HTML file that merges PDFs in your browser. Use it at **[paperjam.steronz.com](https://paperjam.steronz.com/)**, or download `paper-jam.html` and open it. It works offline, and a security policy inside the page blocks all network access, so files never leave your computer.

- Drop files or folders, or browse for them. Every page shows as a thumbnail, with a coloured tab for the file it came from.
- Click a page to see it large. Zoom in, flip through the pages, rotate or remove them there.
- Drag pages to reorder them. Rotate, remove, undo, select several at once, or do it all from the keyboard.
- Press **Jam it!** and choose where to save. Chrome and Edge show a save dialog that remembers the last folder; other browsers download the file.
- After merging, every page is drawn again and compared with its original.

## What happens to the awkward parts

| In the original | In the merged file |
| --- | --- |
| Restrictions on editing, copying or printing | Ignored and removed |
| Password to open | Asked for, then removed |
| Fillable forms (AcroForm) | Still fillable. Fields that share a name with another file's are renamed |
| XFA forms with standard fields too | The standard fields are kept |
| XFA-only forms | Added as images with their filled-in data |
| Digital signatures | Their look is kept, but they no longer verify |
| Links, bookmarks, layers, attachments | Kept. A bookmark for each file can be added in the options. Links to pages you removed are dropped |
| Damaged files | Repaired where possible |
| Accessibility tags, page labels | Not kept |

Files locked with a certificate or third-party copy protection cannot be opened.

## Building

`src/` holds the source and `build.py` packs it with its libraries: [@cantoo/pdf-lib](https://www.npmjs.com/package/@cantoo/pdf-lib) 2.11.1 (MIT) and [pdfjs-dist](https://www.npmjs.com/package/pdfjs-dist) 6.5.438 (Apache 2.0). The top of `build.py` lists the packages it needs. `trim_fonts.py` makes the stand-in for Arial from [Liberation Fonts](https://github.com/liberationfonts/liberation-fonts) 2.1.5 (SIL Open Font License). `index.html` is a copy of `paper-jam.html`, for hosting. Paper Jam is under the MIT License; the licences of the parts it uses are under About in the page. See `tests/README.md` for the tests.

The libraries, fonts and character maps are stored as LZMA in plain ASCII characters, and `src/unpack.js` unpacks them in the browser.
