# File preview

How a file gets shown, on every surface that shows one: a chat bubble, a conversation's session
files, the file browser, and the picker in the composer. The goal is one rule, so the same bytes
open the same way wherever the owner taps them.

## The hole this closes

Two tables answered "what is this file", in two repos. The server knew ~30 extensions and mapped
them to `image` / `audio` / `video` / `file` (`channels/my-claw-app/files.ts`); the app had its own
list and decided in `viewerFor` (`src/core/utils.ts`). The result: a `.json`, a `.py`, a `.yaml` or
a `.csv` was a nameless card with a Download button in a chat bubble, and a coloured editor in the
file browser -- same machine, same bytes. And nothing anywhere rendered a PDF, an SVG, an HTML page,
an Office document, or an image the phone does not natively decode (bmp, tiff, avif, ico).

## Decisions (owner, 2026-09-23)

- **PDF**: pdf.js inside the app's WebView. Self-contained, offline, the same machinery the
  CodeMirror editor already uses. No server dependency.
- **SVG and HTML**: a sandboxed preview with JavaScript disabled, both. `react-native-svg` renders
  the SVG natively; a strict-CSP WebView renders the HTML. The coloured source stays one tap away.
  **Superseded 2026-12-14 for the drawing**: a plotting library writes its colours into a `<style>`
  block and its shading into filters, and the native SVG view only ever covered a subset of that,
  so a generated SVG came out blank or half-drawn. A drawing is a web document, so it now opens in
  the same WebView as a page -- and `SvgViewer` is gone. One engine, one rule.
- **HTML rendered, not fenced** (owner, 2026-12-14): a generated page is an artifact -- it renders
  as itself, scripts and all, the way a Claude or a Codex canvas does. The preview asks the server
  for `?view=render`, a response whose CSP allows the whole internet and refuses `'self'` on every
  directive: the page's code can fetch a chart from a CDN and can never call this origin's APIs,
  so it is never code running as the owner. The frame is sandboxed (an opaque origin: no cookie,
  no parent DOM), and the credential in the URL is the read-only media ticket, not the device
  token. A raw open of the same URL keeps the `default-src 'none'` page: the fence for every
  reader that is not the app's own preview. The coloured source stays one tap away in the viewer
  (Preview / Source).
- **Office (docx, xlsx, pptx)**: the server extracts the text, the app reads it. Download keeps the
  original formatting.
- **Scope**: all of it.

## One classification

`src/utils/file-kind.ts` owns the vocabulary. A file is one of `image`, `audio`, `video`, `pdf`,
`markdown`, `html`, `svg`, `csv`, `json`, `code`, `text`, `archive`, `office`, `binary`. The coarse
`image` / `audio` / `video` / `file` the protocol already carries is derived from it
(`mediaTypeForKind`), so nothing existing breaks.

Three rules, in this order, because each covers what the previous cannot:

1. **Magic bytes.** A screenshot pasted under a name with no extension is still a picture, and a
   text file named `.png` is not one. This is the only rule that reads the file, so it wins.
2. **The extension.** Cheap, right for everything ordinary, and the only thing a listing can answer
   without opening anything (`kindByName`).
3. **The content again, for the leftovers.** No name, or one nobody knows: the absence of NUL bytes
   says text, and `text` is what can always be shown.

`sniffKind(sample, filename)` returns the verdict when the first bytes are in hand.
`kindByName(filename)` returns what the name alone says, or `undefined` -- "the name settles
nothing", which is the one case a reader must open the file.

Two facts worth writing down, because both are counter-intuitive and both are tested:

- Readable bytes outrank a name that claims a picture. A text file called `notes.png` is text.
- A ZIP is an Office file when the name says so, and an archive otherwise. The bytes cannot tell
  them apart for free; the name can.

## Where the verdict is taken

- **A write and a listing** (`save`, `saveFromPath`, `saveStream`, `listInThread`): `kindByName`, which
  costs nothing. A name nobody knows is the only case that reads the first bytes. Reading every
  write instead would reclassify a text file named `.png`, and would cost a read per attachment for
  a case that does not happen.
- The verdict rides the attachment metadata as a new additive `kind` field, never rewritten, like
  `mediaIds`, and the session file carries it too (`SessionFile.kind`).
- **Serving** (`serveMedia`): the `Content-Type` comes from the verdict, not the extension alone;
  what renders travels `inline` and answers Range, what is saved stays an `attachment`.

## What the server owes the app

- `serveMedia` sends `Content-Disposition: inline` for what the app renders, and keeps
  `attachment` for what it downloads. The rendered families are pictures, media, text and PDFs;
  the PDF joined them when the web viewer was checked in a real browser (2026-10-15): as an
  attachment, the pane's iframe downloaded the file and drew an empty stage instead.
- **Range** requests. `new Response(Bun.file(path))` ignores them, so nothing can seek in a PDF or
  a video, and a download cannot resume. This is a prerequisite for pdf.js.
- Conversions the app cannot do: an exotic image (bmp, tiff, avif, ico) to png, an Office document
  to text, a ZIP to its entry list. Server-side, cached by content, and only ever a fallback
  behind the app's own renderer.

## The app router

`viewerFor` becomes the single `kind -> viewer` table, and all four surfaces call it:

| kind | viewer | brick |
|---|---|---|
| image | image viewer | RN `Image` |
| markdown | document reader | `DocumentMarkdown` (exists) |
| code, text, json | CodeMirror, read-only | the editor page (exists) |
| csv | table | `core/delimited.ts` + `CsvTable` |
| pdf | pdf.js | `react-native-webview` + `assets/pdfviewer` |
| html, htm, xhtml, svg | sandboxed WebView, scripts on, `?view=render` | `react-native-webview`, the server's render CSP |
| archive | entry list | server (`utils/archive.ts`) |
| office | extracted text | server (`utils/office-text.ts`) |
| audio, video | the existing players | exists |
| binary | download card, with the reason | exists |

A picture the phone cannot decode (bmp, tiff, ico) is converted to PNG on the way out, by the
ffmpeg already here for the video thumbnails. The store keeps the original. Nothing here needed a
new dependency: a ZIP is a central directory plus the runtime's inflate, and the rest is ffmpeg.

The file browser already proves the CodeMirror path: it opens any text file, coloured by extension
(`LANGUAGE_BY_EXTENSION`, ~40 languages). Reusing that page in read-only mode is what closes most of
the gap, and it adds no new technology.

## Rules that keep it standing

1. **Never a blank screen.** The cascade is: detect, render, and on any failure the download card
   that says why.
2. **Content first, never the extension alone** -- but the extension carries the ordinary cases, so
   no listing pays for a read it does not need.
3. **Announced thresholds.** A text file is truncated past a size and says so; no WebView opens
   above its limit; a large image gets a thumbnail.
4. **Sandbox.** A web preview runs the page but cannot be a way to run something *as* the owner:
   the render view's CSP refuses `'self'` everywhere, the frame is an opaque origin, and a raw open
   of the same URL still runs nothing. The `isDangerousHtml` path stays out of the preview: what
   the engine runs is the file the owner asked to see, in a stage of its own.
5. **The download card is not a failure, it is the floor.** Every kind has a way out.

## Where this stands

- **Done**:
  - The classification (`src/utils/file-kind.ts`), and the server carries `kind` on every session
    file and every attachment. `serveMedia` answers inline/attachment from it, with Range, a
    `default-src 'none'` CSP on a page or a drawing, and CORS on the read (a page loaded from the
    app's assets has the origin `null`, and its own fetch is cross-origin).
  - The app routes on it (`viewerFor`), and every viewer exists: markdown rendered, plain text as
    it is, every code language coloured in a read-only CodeMirror, a PDF through a bundled pdf.js
    page, and every web document -- page, old `.htm`, XHTML, drawing -- as a sandboxed WebView over
    the render view, scripts on, source one toggle away.
  - The conversions the app cannot do, all server-side and all without a new dependency: an
    exotic image to PNG (ffmpeg), a document to its text, an archive to its entry list
    (`utils/archive.ts` reads a ZIP's own directory, `utils/office-text.ts` walks its XML parts).
  - A CSV opens as a table.
- **Left to do**: nothing this document promised. The HTML preview renders (2026-12-14), with the
  source one toggle away. What a future pass could add: a text selection in the PDF, an
  AudioViewer where a voice note is not one.
