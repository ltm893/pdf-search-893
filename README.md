# pdf-search-893

CDK add-on that intakes PDFs with a multipart upload into an existing **S3 bucket**, OCRs them with Amazon Textract, and serves a **Cognito-protected search API**. Intended to sit beside **`cognito-s3-stack-893`**, same pattern as **`dropbox-893`** and **`calendar-893`**.

Amplify is **not** used for this backend — run **`deploy.sh`**. The website (web-app-893 / dliv-web) is a consumer.

## Features

- **`GET /search`** — list indexed documents (Cognito JWT)
- **`GET /search?q=`** — full-text search with page snippets
- **`GET /suggest?q=`** — 10 most common matching terms (autocomplete)
- **`GET /documents?key=`** — presigned PDF download URL (1 hour)
- **`POST /uploads`** — start multipart PDF upload into the docs bucket
- **`POST /uploads/parts`** — presigned UploadPart URLs
- **`POST /uploads/complete`** / **`POST /uploads/abort`**
- **`POST /extracts`** — presigned PUT for a JPEG/PNG page extract (dedicated extracts bucket) plus a 7-day GET URL
- **`GET /extracts?key=`** — re-issue a 7-day presigned GET for an existing extract
- **`DELETE /uploads?key=`** — delete a PDF from the docs bucket (Ancestry Remove); Object Deleted then unindexes it
- After OCR, Haiku writes a short `description` onto each document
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
  IndexOcr->>DDB: pages, Haiku description, READY
  Browser->>SearchApi: GET /search
  SearchApi-->>Browser: READY
  Note over Browser: catalog refreshes; search can find the PDF
```

Statuses on the document META row: missing (not in the index yet) → `OCR_STARTED` → `READY` (or `OCR_FAILED`). Textract does not report percent complete.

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

This does **not** subtract terms from the `VOCAB` rollup (suggest can still mention words from a removed PDF until a corpus rebuild). Page extracts in the extracts bucket are left in place.

## Prerequisites

- AWS account, CLI configured
- Node.js 18+
- An existing **Cognito User Pool**
- An existing **S3 bucket** of PDFs

## Quick start

```bash
cd pdf-search-893/backend
cp bin/config.example.ts bin/config.ts
# set id, awsRegion, userPoolId, docsBucket

./scripts/deploy.sh
./scripts/ingest.sh /path/to/local-pdf-folders   # optional upload + OCR
./scripts/index-status.sh                        # S3 vs DynamoDB READY count
./scripts/backfill-describe.sh                   # Haiku descriptions + vocab for READY docs
./scripts/verify.sh --email you@example.com --password 'yourpassword'
```

`deploy.sh` writes **`pdf_search_outputs.json`** at the repo root (gitignored).

## Testing

Unit and handler tests run locally with no AWS account. The deployed status checks in `verify.sh` are separate.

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
