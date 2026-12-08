# Multi-format file import (txt/md/csv): change record for OpenMuse

## Status (2026-12-05 — shipped)

Branch `copilotkit-decoupling`, base commit `9c04e82`. **Committed as `da64925`** ("Multi-format import: TXT/MD/CSV alongside PDFs, across API, computer and mobile"); the browser-worker LRU edit went separately in `4b599e1`. Branch since merged to `main` with the decoupling finish (2026-12-04).

Before this change, import was PDF-only end to end: the mobile picker filtered `type: "application/pdf"`, `Files.import` hard-coded `mimeType: "application/pdf"` + stored every file as `{id}.pdf`, and the content route served `application/pdf` regardless. The **cheap tier** adds txt/md/csv; docx (needs a conversion dependency, e.g. mammoth) and images (needs an image viewer + model image parts) were explicitly deferred.

**Gate at time of writing:** `npx tsx --import ./tests/setup.ts --test tests/api.test.ts tests/computer-api.test.ts` → 17/17 pass (15 in api incl. 1 new, 2 in computer-api incl. 1 new). `npx tsc --noEmit` and `pnpm --dir apps/mobile typecheck` clean. Node 24 required: `export PATH="$HOME/.nvm/versions/node/v24.21.0/bin:$PATH"`.

## 0. How to reproduce in a fresh copy of openmuse

Apply the four edits below (server, mobile ×2, test), then run the gate. No migration — files are JSON documents in the `records` table; on-disk files move from `{id}.pdf` to `{id}.{ext}` for new imports only (existing PDF rows keep working because `bytes()` derives the extension from `file.name`, which still ends in `.pdf`).

## 1. `apps/server/src/files.ts` — the whole policy lives here

**Module scope, above `sanitizeFileName`:**

```ts
const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
};

function extOf(name: string): string {
  return name.includes(".") ? (name.split(".").at(-1) ?? "").toLowerCase() : "pdf";
}
```

**`import()`:** before the size check, resolve `ext` + `mimeType`; unknown extension → `AppError("Only PDF, TXT, MD and CSV files can be imported", 415)`. Size error reworded to "Files must be 10 MB or smaller" (413, limit unchanged at 10 MB). `inspectPdf` runs **only for `ext === "pdf"`** — `metadata` is `Artifact`-typed nullable, so `pageCount: metadata?.pageCount ?? 0` and `fields` spread in only when present (`...(metadata ? { fields: metadata.fields } : {})`), keeping the optional `fields` field of `Artifact` clean for text files. The keyed-import EEXIST recovery path (`bytes = await readFile(path); metadata = …`) re-inspects only when `ext === "pdf"`. Disk path becomes `this.pathFor(id, ext)`.

**`pathFor(id, ext)`** takes the extension (`${id}.${ext}`); **`bytes()`** derives it from the stored record: `const file = await this.get(owner, id); return readFile(this.pathFor(file.id, extOf(file.name)))` — this is what keeps old `{id}.pdf` rows readable.

**`fill()` untouched:** it only ever runs on PDFs (text files have no `fields`, so the UI never offers the form), and its output name `… — filled.pdf` still normalizes through the allowlist.

## 2. `apps/server/src/app.ts` — serve the real type

- Upload route error: `"Choose a PDF file"` → `"Choose a file to import"`.
- Content route: `c.header("Content-Type", "application/pdf")` → `c.header("Content-Type", file.mimeType)`. Content-Disposition still `inline` with the original filename.

## 3. `apps/mobile/src/screens.tsx` — picker + copy

- `DocumentPicker.getDocumentAsync` type is now the list `["application/pdf", "text/plain", "text/markdown", "text/csv", "public.plain-text", "public.comma-separated-values-text"]` (the `public.*` UTIs are what iOS actually matches for txt/csv; Android matches the MIME strings).
- Native upload branch: `mimeType: file.mimeType ?? "application/octet-stream"` (was hard-coded pdf); error copy "Could not import this PDF." → "…this file."
- Button label "Import PDF" → "Import files"; empty-state detail → "Import a PDF, TXT, MD or CSV file to read and share a copy. PDFs also support form filling."

## 4. `apps/mobile/src/details.tsx` — viewer + share

- New `TextPreview` component (placed just above `FileDetail`): fetches the content URL with the bearer token, renders in a monospace `Text` (`Platform.select({ios: "Menlo", default: "monospace"})`, 13px) inside a `ScrollView` with a `colors.line` 1px border, maxHeight 420. `ErrorNotice` on failure. `ScrollView` was added to the react-native import.
- `FileDetail`: `PdfReader` renders only when `f.mimeType === "application/pdf"`, otherwise `TextPreview`. Subtitle hides "N pages" for non-PDFs. Share path now derives the extension from `f.name` (`… || "pdf"` fallback) and passes `f.mimeType || "application/octet-stream"` to `Sharing.shareAsync` (the old `UTI: "com.adobe.pdf"` is dropped — a wrong UTI breaks sharing of non-PDFs on iOS).
- "Attach to email" and the form-fill card are unchanged (form card can't appear for text files — no `fields`).

## 5. Computer import — the agent path (added after live testing)

Live testing found the agent still failed on a .txt: it called `import_computer_pdf`, whose `writePdf` magic-checks `%PDF-`. Fix (this is what the chat tool and the `/api/computer/files/import` route both call now):

- **`apps/server/src/computer.ts`** — new `importFile(owner, path, file, bytes)` right after `writePdf`: PDFs → `writePdf`, anything else → `write` (UTF-8 text). `ponytail:` comment marks the ceiling — text over 256 KB hits `write()`'s `fileLimit` ("Text files must be 256 KB or smaller"); chunked writes if that bites.
- **`apps/server/src/computer-tools.ts`** — tool renamed `import_computer_pdf` → `import_computer_file`, description "Copy an owned app file (PDF, TXT, MD or CSV) into the computer workspace" (docker variant appends "without network access"); both instruction strings (`dockerInstructions`, `desktopInstructions`) updated to match — these are what the model reads, so they must name the tool exactly.
- **`apps/server/src/computer-routes.ts`** — `/files/import` route calls `computer.importFile(...)` instead of `writePdf`.
- **`tests/computer-api.test.ts`** — new test `computer file import accepts text files, not just PDFs`: imports a .txt through `agent.files.import`, POSTs the route, asserts the docker fixture recorded an exec with `"operation":"write"` and the text. Gotcha: the fixture must be built with `owner: "local-user"` (the session owner) or the computer's ownership check 409s.

`export_computer_pdf` / `/files/export` stay PDF-only for now — text results can come back through chat.

## 6. `tests/api.test.ts` — the gate

New test `plain text files import without PDF inspection and serve their real type`: imports `notes.md` (`# Hello`), asserts `mimeType === "text/markdown"`, `pageCount === 0`, content route returns 200 with `content-type: text/markdown` and the exact body; then asserts a `.png` import rejects with `/Only PDF, TXT, MD and CSV/`. **Gotcha: run it under `owner = "local-user"`** — the session token maps to that owner, so another owner string 404s on the content route.

## What stays PDF-only (known ceilings, by design)

- **Mail attachments** (`packages/integrations/src/google.ts` attachment gate, `Invalid attachment MIME type`) — a Gmail .txt attachment won't import.
- **Worker/browser downloads** (`apps/worker/src/downloads.ts` hard-codes `application/pdf` + `{id}.pdf`) — browser downloads land as PDFs only.
- **Computer export** (`export_computer_pdf`, `/files/export` via `pdfBytes`) — text results come back through chat instead.
- **Text files over 256 KB** hit `write()`'s fileLimit when imported into the computer (marked with a `ponytail:` comment in `computer.ts`).
- **docx / images** — the deferred medium tiers (docx needs a conversion dep; images need a viewer + model image parts).
