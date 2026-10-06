#!/bin/bash
# Permanently remove 0007_GENEALOGY RESEARCH.pdf from the versioned Ancestry docs
# bucket. Ancestry Remove only wrote a delete marker; this deletes every
# version and delete marker so the original pages are actually gone.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${BACKEND_DIR}/.." && pwd)"
OUTPUTS="${REPO_ROOT}/pdf_search_outputs.json"
CONFIG_FILE="${BACKEND_DIR}/bin/config.ts"
PDF_NAME="0007_GENEALOGY RESEARCH.pdf"

if [ ! -f "$OUTPUTS" ]; then
  echo "  Run ./scripts/deploy.sh first."
  exit 1
fi

BUCKET=$(python3 -c "import json; print(json.load(open('$OUTPUTS'))['storage']['docs_bucket'])")
EXTRACTS=$(python3 -c "import json; print(json.load(open('$OUTPUTS'))['storage'].get('extracts_bucket',''))")
TABLE=$(python3 -c "import json; print(json.load(open('$OUTPUTS'))['storage']['index_table'])")
AWS_REGION=$(grep -E '^\s+awsRegion:' "$CONFIG_FILE" | head -1 | sed 's/.*"\(.*\)".*/\1/')

echo "  Purging $PDF_NAME from s3://$BUCKET (all versions)"
python3 - "$BUCKET" "$EXTRACTS" "$TABLE" "$AWS_REGION" "$PDF_NAME" << 'PY'
import json, subprocess, sys

bucket, extracts, table, region, name = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]


def aws_json(args):
    return json.loads(subprocess.check_output(args, text=True))


def list_entries(bucket_name, match):
    entries = []
    kwargs = {}
    while True:
        cmd = [
            "aws", "s3api", "list-object-versions",
            "--bucket", bucket_name, "--region", region, "--output", "json",
        ]
        if kwargs.get("key"):
            cmd += ["--key-marker", kwargs["key"]]
        if kwargs.get("version"):
            cmd += ["--version-id-marker", kwargs["version"]]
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
            "key": listed.get("NextKeyMarker") or "",
            "version": listed.get("NextVersionIdMarker") or "",
        }
    return entries


def basename(key):
    return (key or "").split("/")[-1]


def is_pdf(key):
    return basename(key) == name


def is_extract(key):
    stem = name.rsplit(".", 1)[0]
    file = basename(key)
    return file.startswith(f"{stem}-p") and file.lower().endswith((".jpg", ".jpeg", ".png", ".webp"))


def delete_entries(bucket_name, entries, label):
    if not entries:
        print(f"  No {label} to delete.")
        return
    keys = sorted({e["Key"] for e in entries})
    print(f"  {label}: {len(entries)} object(s) across {len(keys)} key(s)")
    for key in keys:
        print(f"    {key}")
        for e in entries:
            if e["Key"] == key:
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


def leftover_index():
    if not table:
        return []
    items = []
    start = None
    while True:
        cmd = [
            "aws", "dynamodb", "scan",
            "--table-name", table,
            "--region", region,
            "--projection-expression", "pk,sk,s3Key,filename",
            "--filter-expression", "contains(pk, :n) OR contains(s3Key, :n) OR filename = :fn",
            "--expression-attribute-values", json.dumps({
                ":n": {"S": name},
                ":fn": {"S": name},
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
    return items


docs = list_entries(bucket, is_pdf)
delete_entries(bucket, docs, "docs versions")
if extracts:
    pics = list_entries(extracts, is_extract)
    delete_entries(extracts, pics, "extract versions")
else:
    print("  No extracts bucket in outputs.")

left = leftover_index()
if left:
    print(f"  WARNING: {len(left)} index item(s) still mention this PDF.")
    for it in left[:20]:
        pk = (it.get("pk") or {}).get("S", "")
        sk = (it.get("sk") or {}).get("S", "")
        print(f"    {pk} {sk}")
else:
    print("  Index has no leftover DOC/PAGE rows for this PDF.")
PY
