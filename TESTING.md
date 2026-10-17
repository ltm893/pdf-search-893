# pdf-search-893 — testing guide

Last updated: 2026-10-08

## Running tests

From `backend/`:

```bash
npm test
```

That runs Node's built-in test runner (`node --test`) on every `backend/lambda/**/*.test.mjs` file. No AWS account, network, or deployed stack is required. The command exits non-zero if any test fails.

`npm test` installs nothing by itself. The AWS SDK clients and `aws-sdk-client-mock` are devDependencies of `backend/package.json`. Run `npm install` in `backend/` once before the first test run.

## Two kinds of tests

| Kind | What it calls | AWS |
|---|---|---|
| Unit | Pure functions in `keys.mjs`, `query.mjs`, `vocab.mjs`, and `events.mjs` | Never constructs a client |
| Handler | The Lambda `handler` with clients stubbed by `aws-sdk-client-mock` | DynamoDB, S3 `send`, Textract, and Bedrock return canned responses |

Handler tests that build a presigned URL (`GET /documents`, `POST /uploads/parts`) still run `getSignedUrl`. Signing happens locally with a fake access key. The suite does not download or upload an object.

`backend/scripts/verify.sh` is separate. It signs in to the deployed API and checks a handful of HTTP status codes. It is not part of `npm test`. See [What verify.sh checks](#what-verifysh-checks).

## What npm test covers

### Unit tests

| File | Tests |
|---|---|
| `lambda/searchApi/keys.test.mjs` | `safeDocsKey`: folder plus name, PDF-only mode, empty, oversized, and unsafe keys |
| `lambda/searchApi/query.test.mjs` | Box filter parsing, snippet windows, suggestion ranking |
| `lambda/uploadApi/keys.test.mjs` | Upload keys, extract image names and content types, 7-day extract lifetime, multipart part numbers and ETags |
| `lambda/indexOcr/vocab.test.mjs` | Token cleanup, term counts, corpus merge |
| `lambda/indexOcr/events.test.mjs` | Textract SNS and body messages, folder and filename from a key |
| `lambda/startOcr/events.test.mjs` | S3 and EventBridge keys, PDF and prefix filters, Textract job tags |
| `lambda/unindex/events.test.mjs` | Delete-event keys, and which keys unindex ignores |

### Handler tests

| File | Tests |
|---|---|
| `lambda/startOcr/handler.test.mjs` | A new PDF calls `StartDocumentTextDetection` and writes `OCR_STARTED`. A start error deletes the upload and writes no index row. A PDF already in OCR is not sent again. |
| `lambda/indexOcr/handler.test.mjs` | A succeeded job stores the page, Bedrock description, and vocab row. A failed job deletes the PDF and its index rows. A PDF that is already gone is not rewritten. |
| `lambda/searchApi/handler.test.mjs` | `GET /suggest` reads the `VOCAB` / `CORPUS` row and filters by prefix. `GET /documents` returns a presigned GET URL (1 hour) for the PDF key. `GET /search` lists documents across scan pages. `GET /search?q=` returns up to three snippets and skips other boxes. |
| `lambda/unindex/handler.test.mjs` | A delete skips non-PDFs and internal prefixes. A PDF that is still in the bucket stays indexed. A missing PDF deletes its `DOC#`, `PAGE#`, and `JOB#` rows, including a second query page and a second 25-item batch. An unexpected bucket error is rethrown. |
| `lambda/uploadApi/handler.test.mjs` | Multipart create, a presigned part URL (15 minutes), and complete with a quoted ETag. Extract list, a refreshed GET URL, delete-on-expiry, delete, and a 7-day first GET URL. |

## What is not covered

These functions have no test, or only the path named above:

- **Upload routes other than create, sign one part, complete, and extracts.** `DELETE /uploads` and `POST /uploads/abort` are untested. Extract list, GET, DELETE, and the 7-day POST URL are tested.
- **`summarizeText` edge paths.** The index success test calls it once and uses the stubbed model text. Text shorter than 40 characters, an empty model reply, and the Nova fallback when Haiku is blocked are untested.
- **Other index branches.** An SNS message with no S3 key, Textract `NextToken` pagination, a failed corpus read, and more than one 25-item DynamoDB batch.
- **`startOcr` cleanup error.** A Textract start error is tested, including the S3 delete. Skipping `OCR_STARTED` and `READY` is tested. A failed discard after that error is not.
- **`backend/lambda/indexOcr/backfill-describe.mjs`.** The one-shot vocab and description script.

`.github/workflows/test.yml` runs `npm ci` and `npm test` on every pull request. Requiring that **test** check before a merge to `main` is pending GitHub Pro. These private repos cannot save a ruleset until then.

## What verify.sh checks

```bash
./scripts/verify.sh --email you@example.com --password 'yourpassword'
```

Requires `pdf_search_outputs.json` from `deploy.sh`. It proves the deployed stack is reachable:

| Call | Required status |
|---|---|
| Cognito `USER_PASSWORD_AUTH` | 200, and an ID token |
| `GET /search` | 200 |
| `GET /search?q=test` | 200 |
| `GET /documents` with no key | 400 |
| `POST /extracts` with `{}` | 400 |
| `GET /extracts` with no key | 200 |
| `DELETE /extracts` with no key | 400 |
| `POST /uploads` with `{}` | 400 |

Response bodies are discarded. A 200 does not show that a PDF was listed, that `test` matched a page, or that a presigned URL downloads a file. OCR, Textract, indexing, suggest, a completed multipart upload, and a real document download stay on `npm test` with stubs, not on this script.

## Adding a test

Put `*.test.mjs` next to the module it exercises. `npm test` already picks up those files under `backend/lambda/`.

Unit tests import the function and assert. Handler tests set fake AWS env vars, call `mockClient` on the SDK client, then `import()` the handler:

```js
process.env.AWS_REGION = "us-east-1";
process.env.INDEX_TABLE = "IndexTable";
delete process.env.AWS_PROFILE;

const ddbMock = mockClient(DynamoDBDocumentClient);
const { handler } = await import("./handler.mjs");
```

`mockClient` has to run before the handler module loads, because each handler constructs its clients at import time.
