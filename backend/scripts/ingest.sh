#!/bin/bash
# Upload PDFs to the imported docs bucket (optional) and start Textract OCR.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${BACKEND_DIR}/.." && pwd)"
OUTPUTS="${REPO_ROOT}/pdf_search_outputs.json"
CONFIG_FILE="${BACKEND_DIR}/bin/config.ts"
SRC="${1:-}"

if [ ! -f "$OUTPUTS" ]; then
  echo "  Run ./scripts/deploy.sh first."
  exit 1
fi

BUCKET=$(python3 -c "import json; print(json.load(open('$OUTPUTS'))['storage']['docs_bucket'])")
START_FN=$(python3 -c "import json; print(json.load(open('$OUTPUTS'))['ingest']['start_ocr_function'])")
AWS_REGION=$(grep -E '^\s+awsRegion:' "$CONFIG_FILE" | head -1 | sed 's/.*"\(.*\)".*/\1/')

if [ -n "$SRC" ] && [ -d "$SRC" ]; then
  echo "  Syncing $SRC -> s3://$BUCKET/"
  aws s3 sync "$SRC" "s3://$BUCKET" --exclude ".DS_Store" --exclude "*.DS_Store" --region "$AWS_REGION"
elif [ -n "$SRC" ]; then
  echo "  Local folder not found: $SRC"
  exit 1
else
  echo "  No local folder given — starting OCR on PDFs already in s3://$BUCKET"
fi

echo "  Listing PDFs..."
python3 - "$BUCKET" "$START_FN" "$AWS_REGION" << 'PY'
import json, subprocess, sys, tempfile, os

bucket, fn, region = sys.argv[1], sys.argv[2], sys.argv[3]
listed = subprocess.check_output([
    "aws", "s3api", "list-objects-v2",
    "--bucket", bucket,
    "--region", region,
    "--output", "json",
], text=True)
keys = [
    obj["Key"]
    for obj in json.loads(listed).get("Contents") or []
    if obj["Key"].lower().endswith(".pdf")
]
print(f"  {len(keys)} PDFs")
ok = fail = 0
for key in keys:
    print(f"  OCR start: {key}")
    payload_path = out_path = None
    try:
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as payload_file:
            json.dump({"s3Key": key}, payload_file)
            payload_path = payload_file.name
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as out:
            out_path = out.name
        meta = subprocess.check_output([
            "aws", "lambda", "invoke",
            "--function-name", fn,
            "--payload", f"fileb://{payload_path}",
            "--cli-binary-format", "raw-in-base64-out",
            "--region", region,
            out_path,
        ], text=True)
        invoke_info = json.loads(meta) if meta.strip().startswith("{") else {}
        body = json.load(open(out_path))
        if invoke_info.get("FunctionError") or body.get("errorType") or body.get("errorMessage"):
            print(f"    FAIL {body.get('errorMessage') or body.get('errorType') or body}")
            fail += 1
            continue
        started = body.get("started") or []
        skipped = body.get("skipped") or []
        failed_keys = body.get("failed") or []
        print(f"    started={len(started)} skipped={len(skipped)} failed={len(failed_keys)}")
        if failed_keys:
            print(f"    FAIL {failed_keys}")
            fail += 1
        else:
            ok += 1
    except subprocess.CalledProcessError as e:
        print(f"    FAIL invoke {e}")
        fail += 1
    finally:
        for path in (payload_path, out_path):
            if path:
                os.unlink(path)
print(f"\n  Done. invokes_ok={ok} invokes_fail={fail}")
print("  Textract jobs can take several minutes per large scan.")
PY
