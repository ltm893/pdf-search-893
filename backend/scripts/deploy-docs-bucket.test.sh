#!/bin/bash
# Refuses a docs bucket that Dropbox lists. Does not call AWS.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="${ROOT}/backend/scripts/deploy.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

FAKE_BIN="${TMP}/bin"
mkdir -p "$FAKE_BIN"
cat > "${FAKE_BIN}/aws" <<'EOF'
#!/bin/bash
echo "aws should not run: $*" >&2
exit 99
EOF
chmod +x "${FAKE_BIN}/aws"

write_config() {
  local bucket="$1"
  cat > "${TMP}/config.ts" <<EOF
export const config = {
  id: "abc-site",
  awsRegion: "us-east-1",
  userPoolId: "us-east-1_TESTPOOL",
  docsBucket: "${bucket}",
};
EOF
}

run_deploy() {
  PDF_CONFIG_FILE="${TMP}/config.ts" PATH="${FAKE_BIN}:$PATH" "$SCRIPT" </dev/null
}

write_config "abc-site-private"
set +e
run_deploy >"${TMP}/private.out" 2>"${TMP}/private.err"
code=$?
set -e
if [ "$code" -eq 99 ]; then
  fail "private docs bucket called AWS"
fi
if [ "$code" -eq 0 ]; then
  fail "private docs bucket was accepted"
fi
grep -q 'abc-site-pdf-docs' "${TMP}/private.out" || fail "private refusal did not name the archive bucket"

write_config "your-id-here-pdf-docs"
set +e
run_deploy >"${TMP}/placeholder.out" 2>"${TMP}/placeholder.err"
code=$?
set -e
if [ "$code" -eq 99 ]; then
  fail "placeholder docs bucket called AWS"
fi
if [ "$code" -eq 0 ]; then
  fail "placeholder docs bucket was accepted"
fi
grep -q 'abc-site-pdf-docs' "${TMP}/placeholder.out" || fail "placeholder refusal did not name the archive bucket"

echo "deploy.sh archive bucket checks passed"
