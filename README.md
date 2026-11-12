# pdf-search-893

## General

Ancestry uploads a PDF in 8 MB parts into the docs bucket. OCR starts only after the multipart upload completes. Amazon Textract then reads the pages and returns the text. `indexOcr` stores that text, then asks Amazon Bedrock for a one- or two-sentence summary of the document. The deployed function sets `BEDROCK_MODEL_ID` to Amazon Nova Lite, so those summaries come from Nova Lite. If that variable is missing or empty, the call uses Claude 3 Haiku. The summary is saved as `description` and shown under the PDF in Browse Archives. Search matches the Textract text, not the summary. If Textract cannot read the file, the upload is deleted and the PDF is not added to a box.

This is a CDK add-on beside **`cognito-s3-stack-893`**, same pattern as **`dropbox-893`** and **`calendar-893`**. It serves a Cognito-protected search API. Amplify is **not** used for this backend — run **`deploy.sh`**. The website (web-app-893 / dliv-web) is a consumer.

## Features

- **`GET /search`** — list indexed documents (Cognito JWT)
- **`GET /search?q=`** — full-text search with page snippets
- **`GET /suggest?q=`** — 10 most common matching terms (autocomplete)
- **`GET /documents?key=`** — presigned PDF download URL (1 hour)
- **`POST /uploads`** — start multipart PDF upload into the docs bucket
- **`POST /uploads/parts`** — presigned UploadPart URLs
- **`POST /uploads/complete`** / **`POST /uploads/abort`**
- **`POST /extracts`** — presigned PUT for one JPEG/PNG page extract, plus a 7-day GET URL
- **`GET /extracts`** — list saved extract pages (box, PDF, page, date)
- **`GET /extracts?key=`** — presigned GET for the time an extract has left. A request after 7 days deletes the object and returns 404
- **`DELETE /extracts?key=`** — delete one extract page
- **`DELETE /uploads?key=`** — delete a PDF from the docs bucket (Ancestry Remove); Object Deleted then unindexes it
- After OCR, Amazon Nova Lite writes a short `description` onto each document. Claude 3 Haiku is used only when `BEDROCK_MODEL_ID` is unset
- New PDFs in the docs bucket start OCR automatically (S3 → EventBridge)
- `ingest.sh` starts OCR for files already in the bucket
- `backfill-describe.sh` adds descriptions + vocab for PDFs already READY

The **docs** bucket is referenced only (never created or deleted). This stack **does** create a retained **extracts** bucket (`{id}-ancestry-extracts`).

## What happens after a PDF is uploaded

Ancestry (dliv-web) sends the file in 8 MB parts. OCR does not start until multipart **complete**. The website then polls `GET /search` until the document is `READY`.

```mermaid
sequenceDiagram
  actor User
  participant Browser as Ancestry browser
  participant UploadApi as uploadApi
  participant Docs as S3 docs bucket
  participant StartOcr as startOcr
  participant Textract
  participant IndexOcr as indexOcr
  participant DDB as DynamoDB
  participant SearchApi as searchApi

  User->>Browser: Add a Box and choose PDFs
  Browser->>UploadApi: POST /uploads
  UploadApi->>Docs: CreateMultipartUpload
  UploadApi-->>Browser: uploadId
  loop each 8 MB part
    Browser->>UploadApi: POST /uploads/parts
    UploadApi-->>Browser: presigned PUT URL
    Browser->>Docs: PUT part
  end
  Browser->>UploadApi: POST /uploads/complete
  UploadApi->>Docs: CompleteMultipartUpload
  Note over Browser: Waiting for OCR
  Docs->>StartOcr: Object Created (EventBridge)
  StartOcr->>Textract: StartDocumentTextDetection
  StartOcr->>DDB: META status OCR_STARTED
  loop poll every 4s
    Browser->>SearchApi: GET /search
    SearchApi->>DDB: list META
    SearchApi-->>Browser: OCR_STARTED
  end
  Textract->>IndexOcr: job succeeded (SNS)
  IndexOcr->>DDB: pages, Nova Lite description, READY
  Browser->>SearchApi: GET /search
  SearchApi-->>Browser: READY
  Note over Browser: catalog refreshes and search can find the PDF
```

Statuses on the document META row: missing (not in the index yet) → `OCR_STARTED` → `READY`. If Textract cannot read the PDF, the upload is deleted and no index row is kept, so the file does not appear in a box. Textract does not report percent complete.

## Summaries

When Textract succeeds, `indexOcr` stores each page’s line text, then asks Amazon Bedrock for a short description. That string is the only field the model updates: `description` on the document META row. Page text, the Textract job row, and the suggestion word list come from Textract and the word counter.

1. Page text is joined in page order. Each page is already clipped at 350,000 characters.
2. The model sees only the first **8,000** characters of that text.
3. The prompt asks for 1–2 sentences for a family archive, including names, places, dates, and churches, with no preamble.
4. The deployed `indexOcr` function sets `BEDROCK_MODEL_ID` and `BEDROCK_FALLBACK_MODEL_ID` to Amazon Nova Lite (`amazon.nova-lite-v1:0`), so current runs store a Nova Lite summary. If `BEDROCK_MODEL_ID` is missing or empty, the call uses Claude 3 Haiku (`anthropic.claude-3-haiku-20240307-v1:0`). If Bedrock blocks Haiku, the call retries on `BEDROCK_FALLBACK_MODEL_ID`, which defaults to Amazon Nova Lite. The reply is limited to **120 tokens**.
5. The saved description is cut at **600** characters. If the model returns nothing, or the call fails, the first **180** characters of the OCR text are stored instead. Fewer than **40** characters of OCR stores `Scanned images; little readable text.`

`GET /search` with no query returns this `description`. In Ancestry **Browse Archives**, the paragraph under the selected PDF is that whole stored string. There is no longer copy behind a click.

`GET /search?q=` does not return the summary. Each hit is a page snippet of about 180 characters around the match (up to 3 pages). Clicking that line opens the PDF on that page.

`backfill-describe.sh` writes descriptions for READY documents that do not have one yet. Unless `BEDROCK_MODEL_ID` is already set, that script calls Claude 3 Haiku. `backfill-describe.sh --force` replaces descriptions that are already stored. Changing the limits above does not rewrite existing PDFs until that script runs.

## Extracts

An extract is a JPEG of one PDF page, stored in the extracts bucket (`{id}-ancestry-extracts`). Ancestry creates one only from the open PDF. The range starts on the page being viewed. **Extract** opens that range on the viewer bar (**Pages** with a from–to range, or **Entire PDF**). **Save Extract** writes the pages. The button then returns to **Extract**, and **Clipboard** on the bar copies the shareable link. Each page is rendered in the browser and uploaded on its own. A range or a whole PDF is several objects, not one file.

The object key is `{folder}/{filename}-p{page}-{stamp}.jpg`. `folder` is the first path segment of the source PDF, and `filename` is the PDF name without `.pdf`. `stamp` is the upload time (`YYYYMMDDTHHMMSSZ`). Nested PDF paths keep only that filename. Pages saved in one **Save Extract** share that stamp. **Show all extracts** lists that range as one row: box, PDF, page range, and date, newest first. A later save of a different page stays on its own row. `GET /extracts` returns one item per page. The website groups those items. Keys that do not match this pattern are skipped. There is no extract table in DynamoDB.

**Clipboard** copies an `extract.html` link. The hash is a base64url JSON list of `{url, key}` items for every page in the range. Anyone with that link can view and print the images. The link does not require a sign-in. Creating, listing, refreshing, and deleting still require a Cognito JWT. **Clipboard** on a **Show all extracts** row copies that same link for the whole range. If the browser refuses the clipboard, the link is shown in a text box instead. A link made before keys were stored can still be opened, but **Remove** on that page cannot tell which object to delete. Remove it from **Show all extracts**.

An extract lasts 7 days from upload (`EXTRACT_TTL_SECONDS`). `POST /extracts` signs the first GET URL for that full window. A later `GET /extracts?key=` signs only the seconds still left. At 7 days that GET deletes the object and returns 404. The bucket lifecycle rule is the same 7 days. Lifecycle runs about once a day, so an object nobody requests can remain until that run. **Remove** in **Show all extracts** deletes the checked rows. Checking a range deletes every page in it. **All** selects every row. **Remove** on the print page deletes that link's pages. Both call `DELETE /extracts?key=` immediately. The print page asks for an Ancestry sign-in before it deletes, so a person who only has the link can view and print but not remove the pages.

Deleting the source PDF does not delete its extracts. They stay until **Remove** or the 7-day lifetime.

## What happens when a PDF is deleted

Deleting a PDF from the docs bucket (Ancestry **Remove**, CLI, console, or any other S3 delete) fires **Object Deleted**. `unindex` removes that document from DynamoDB so Ancestry search/browse no longer lists it.

```mermaid
sequenceDiagram
  actor Anyone
  participant Docs as S3 docs bucket
  participant Unindex as unindex
  participant DDB as DynamoDB
  participant IndexOcr as indexOcr

  Anyone->>Docs: DeleteObject (Ancestry Remove, CLI, console, or SDK)
  Docs->>Unindex: Object Deleted (EventBridge)
  Unindex->>Docs: HeadObject
  alt object still exists (versioned / delete marker only)
    Unindex-->>Unindex: skip
  else object is gone
    Unindex->>DDB: delete DOC# key META and PAGE# rows
    Unindex->>DDB: delete JOB# row if present
  end
  opt Textract finishes after the delete
    IndexOcr->>Docs: HeadObject
    IndexOcr-->>IndexOcr: skip rewrite
  end
```

This does **not** subtract terms from the `VOCAB` rollup (suggest can still mention words from a removed PDF until a corpus rebuild). Deleting a PDF leaves its page extracts in place until **Remove** or the 7-day lifetime.

## Prerequisites

- AWS account, CLI configured
- Node.js 18+
- An existing **Cognito User Pool**
- An archive **S3 bucket**. `docsBucket` defaults to `{id}-pdf-docs`. `deploy.sh` creates that bucket when it is missing, then the stack imports it. Point `docsBucket` at an existing archive bucket to use that bucket. Dropbox lists `{id}-private`.

## Quick start

```bash
cd pdf-search-893/backend
cp bin/config.example.ts bin/config.ts
# set userPoolId. docsBucket defaults to {id}-pdf-docs.
# id comes from cognito-s3-stack-893/base/bin/config.ts

./scripts/deploy.sh
./scripts/ingest.sh /path/to/local-pdf-folders   # optional upload + OCR
./scripts/index-status.sh                        # S3 vs DynamoDB READY count
./scripts/backfill-describe.sh                   # descriptions + vocab for READY docs
./scripts/verify.sh --email you@example.com --password 'yourpassword'
```

`deploy.sh` writes **`pdf_search_outputs.json`** at the repo root (gitignored).

## Testing

Unit and handler tests run locally with no AWS account. The deployed status checks in `verify.sh` are separate.

`.github/workflows/test.yml` runs `npm test` on pull requests. GitHub does not require that check before a merge. `git push` runs the same `npm test` first, using Node 20. A new clone needs `bash scripts/install-git-hooks.sh` once. `SKIP_TESTS=1 git push` skips the check.

```bash
cd pdf-search-893/backend
npm test
```

See **[TESTING.md](TESTING.md)** for what `npm test` covers, what it skips, and what `verify.sh` proves.

## Integrating with the website

Set Amplify env var **`PDF_SEARCH_API_URL`** to `api.base_url` from the outputs file. dliv-web shows this as the **Ancestry** panel; web-app-893 shows **PDF Search**.

## Security

- Never commit **`backend/bin/config.ts`** or **`pdf_search_outputs.json`**
- Documents stay in a private bucket; the API returns short-lived presigned URLs
