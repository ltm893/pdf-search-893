#!/bin/bash
# Show whether Textract indexing is complete: S3 PDF count vs DynamoDB DOC META.
# Repeats until Ctrl-C.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${BACKEND_DIR}/.." && pwd)"
OUTPUTS="${REPO_ROOT}/pdf_search_outputs.json"
CONFIG_FILE="${BACKEND_DIR}/bin/config.ts"

if [ ! -f "$OUTPUTS" ]; then
  echo "  Run ./scripts/deploy.sh first."
  exit 1
fi

BUCKET=$(python3 -c "import json; print(json.load(open('$OUTPUTS'))['storage']['docs_bucket'])")
TABLE=$(python3 -c "import json; print(json.load(open('$OUTPUTS'))['storage']['index_table'])")
AWS_REGION=$(grep -E '^\s+awsRegion:' "$CONFIG_FILE" | head -1 | sed 's/.*"\(.*\)".*/\1/')

python3 - "$BUCKET" "$TABLE" "$AWS_REGION" << 'PY'
import json, subprocess, sys, time
from collections import Counter
from datetime import datetime

bucket, table, region = sys.argv[1], sys.argv[2], sys.argv[3]
INTERVAL = 5


def aws_json(args):
    return json.loads(subprocess.check_output(args, text=True))


def list_pdf_keys():
    keys = []
    token = None
    while True:
        cmd = [
            "aws", "s3api", "list-objects-v2",
            "--bucket", bucket, "--region", region, "--output", "json",
        ]
        if token:
            cmd += ["--continuation-token", token]
        listed = aws_json(cmd)
        keys += [
            obj["Key"]
            for obj in listed.get("Contents") or []
            if obj["Key"].lower().endswith(".pdf")
        ]
        token = listed.get("NextContinuationToken")
        if not token:
            break
    return keys


def list_index_meta():
    items = []
    start = None
    while True:
        cmd = [
            "aws", "dynamodb", "scan",
            "--table-name", table,
            "--region", region,
            "--projection-expression", "pk, sk, #s, s3Key, filename",
            "--expression-attribute-names", json.dumps({"#s": "status"}),
            "--filter-expression", "sk = :meta AND begins_with(pk, :doc)",
            "--expression-attribute-values", json.dumps({
                ":meta": {"S": "META"},
                ":doc": {"S": "DOC#"},
            }),
            "--output", "json",
        ]
        if start:
            cmd += ["--exclusive-start-key", json.dumps(start)]
        scanned = aws_json(cmd)
        items.extend(scanned.get("Items") or [])
        start = scanned.get("LastEvaluatedKey")
        if not start:
            break
    indexed = {}
    for it in items:
        key = it.get("s3Key", {}).get("S") or (it.get("pk", {}).get("S") or "")[4:]
        indexed[key] = it.get("status", {}).get("S") or "(none)"
    return indexed


def report():
    keys = list_pdf_keys()
    indexed = list_index_meta()
    status = Counter(indexed.values())
    s3_set = set(keys)
    missing = [k for k in keys if k not in indexed]
    not_ready = [(k, s) for k, s in sorted(indexed.items()) if s != "READY"]
    extra = [k for k in sorted(indexed) if k not in s3_set]
    complete = not missing and not not_ready and len(keys) == len(indexed)

    print(f"  S3 PDFs:    {len(keys)}")
    print(f"  Index docs: {len(indexed)}")
    print(f"  Status:     {dict(status) if status else '{}'}")
    print()

    if missing:
        print(f"  On S3 but not in index ({len(missing)}):")
        for k in missing:
            print(f"    {k}")
        print()

    if not_ready:
        print(f"  In index but not READY ({len(not_ready)}):")
        for k, s in not_ready:
            print(f"    {s:12} {k}")
        print()

    if extra:
        print(f"  In index but not on S3 ({len(extra)}):")
        for k in extra:
            print(f"    {k}")
        print()

    print("  Indexing is complete." if complete else "  Indexing is NOT complete.")


print(f"  Bucket:  s3://{bucket}")
print(f"  Table:   {table}")
print(f"  Region:  {region}")
print("  Ctrl-C to stop.")
print()
try:
    while True:
        print(f"  --- {datetime.now().astimezone().strftime('%H:%M:%S')} ---")
        report()
        print()
        time.sleep(INTERVAL)
except KeyboardInterrupt:
    print("\n  Stopped.")
    sys.exit(0)
PY
