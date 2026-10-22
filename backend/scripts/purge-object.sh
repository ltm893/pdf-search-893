#!/bin/bash
# Permanently remove one PDF key from the versioned docs bucket.
# Ancestry Remove only writes a delete marker; this deletes every version and
# delete marker for this key only. Other boxes keep a file with the same name.
# Usage: ./scripts/purge-object.sh BOX001/file.pdf

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${BACKEND_DIR}/.." && pwd)"
OUTPUTS="${REPO_ROOT}/pdf_search_outputs.json"
CONFIG_FILE="${BACKEND_DIR}/bin/config.ts"
PDF_KEY="${1:-}"

if [[ ! "$PDF_KEY" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*\/[^/]+\.pdf$ ]]; then
  echo "  Usage: ./scripts/purge-object.sh BOX001/file.pdf"
  exit 1
fi

if [ ! -f "$OUTPUTS" ]; then
  echo "  Run ./scripts/deploy.sh first."
  exit 1
fi

BUCKET=$(python3 -c "import json; print(json.load(open('$OUTPUTS'))['storage']['docs_bucket'])")
EXTRACTS=$(python3 -c "import json; print(json.load(open('$OUTPUTS'))['storage'].get('extracts_bucket',''))")
TABLE=$(python3 -c "import json; print(json.load(open('$OUTPUTS'))['storage']['index_table'])")
AWS_REGION=$(grep -E '^\s+awsRegion:' "$CONFIG_FILE" | head -1 | sed 's/.*"\(.*\)".*/\1/')

echo "  Purging $PDF_KEY from s3://$BUCKET (all versions)"
python3 - "$BUCKET" "$EXTRACTS" "$TABLE" "$AWS_REGION" "$PDF_KEY" << 'PY'
import json, subprocess, sys

bucket, extracts, table, region, key = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
stem = key.rsplit("/", 1)[-1].rsplit(".", 1)[0]
folder = key.split("/", 1)[0]


def aws_json(args):
    return json.loads(subprocess.check_output(args, text=True))


def list_entries(bucket_name, match):
    entries = []
    kwargs = {}
    while True:
        cmd = [
            "aws", "s3api", "list-object-versions",
            "--bucket", bucket_name, "--region", region, "--output", "json",
            "--prefix", key if bucket_name == bucket else f"{folder}/{stem}-p",
        ]
        if kwargs.get("k"):
            cmd += ["--key-marker", kwargs["k"]]
        if kwargs.get("v"):
            cmd += ["--version-id-marker", kwargs["v"]]
        listed = aws_json(cmd)
        for obj in listed.get("Versions") or []:
            if match(obj.get("Key") or ""):
                entries.append({"Key": obj["Key"], "VersionId": obj["VersionId"], "kind": "version"})
        for obj in listed.get("DeleteMarkers") or []:
            if match(obj.get("Key") or ""):
                entries.append({"Key": obj["Key"], "VersionId": obj["VersionId"], "kind": "delete-marker"})
        if not listed.get("IsTruncated"):
            break
        kwargs = {
            "k": listed.get("NextKeyMarker") or "",
            "v": listed.get("NextVersionIdMarker") or "",
        }
    return entries


def is_pdf(obj_key):
    return obj_key == key


def is_extract(obj_key):
    file = (obj_key or "").split("/")[-1]
    return (obj_key or "").startswith(f"{folder}/") and file.startswith(f"{stem}-p") and file.lower().endswith((".jpg", ".jpeg", ".png", ".webp"))


def delete_entries(bucket_name, entries, label):
    if not entries:
        print(f"  No {label} to delete.")
        return
    keys = sorted({e["Key"] for e in entries})
    print(f"  {label}: {len(entries)} object(s) across {len(keys)} key(s)")
    for k in keys:
        print(f"    {k}")
        for e in entries:
            if e["Key"] == k:
                print(f"      {e['kind']} {e['VersionId']}")
    for i in range(0, len(entries), 1000):
        chunk = entries[i:i + 1000]
        payload = {
            "Objects": [{"Key": e["Key"], "VersionId": e["VersionId"]} for e in chunk],
            "Quiet": True,
        }
        subprocess.check_call([
            "aws", "s3api", "delete-objects",
            "--bucket", bucket_name,
            "--region", region,
            "--delete", json.dumps(payload),
        ])
    print(f"  Deleted {len(entries)} {label}.")


docs = list_entries(bucket, is_pdf)
delete_entries(bucket, docs, "docs versions")
if extracts:
    pics = list_entries(extracts, is_extract)
    delete_entries(extracts, pics, "extract versions")
else:
    print("  No extracts bucket in outputs.")

items = []
start = None
while True:
    cmd = [
        "aws", "dynamodb", "query",
        "--table-name", table,
        "--region", region,
        "--key-condition-expression", "pk = :pk",
        "--expression-attribute-values", json.dumps({":pk": {"S": f"DOC#{key}"}}),
        "--output", "json",
    ]
    if start:
        cmd += ["--exclusive-start-key", json.dumps(start)]
    scanned = aws_json(cmd)
    items.extend(scanned.get("Items") or [])
    start = scanned.get("LastEvaluatedKey")
    if not start:
        break
if items:
    print(f"  WARNING: {len(items)} index item(s) still mention this PDF.")
else:
    print("  Index has no leftover DOC/PAGE rows for this PDF.")
PY
