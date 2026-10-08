#!/bin/bash
# backend/scripts/verify.sh
# Usage:
#   ./scripts/verify.sh --email your@email.com --password yourpassword

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
OUTPUTS_FILE="${REPO_ROOT}/pdf_search_outputs.json"

EMAIL=""
PASSWORD=""
while [[ $# -gt 0 ]]; do
  case $1 in
    --email)    EMAIL="$2";    shift 2 ;;
    --password) PASSWORD="$2"; shift 2 ;;
    *) echo "Unknown argument: $1"; exit 1 ;;
  esac
done

if [ -z "$EMAIL" ] || [ -z "$PASSWORD" ]; then
  echo "Usage: ./scripts/verify.sh --email your@email.com --password yourpassword"
  exit 1
fi

if [ ! -f "$OUTPUTS_FILE" ]; then
  echo "  ❌ pdf_search_outputs.json not found. Run deploy.sh first."
  exit 1
fi

API_URL=$(python3 -c "import json; print(json.load(open('$OUTPUTS_FILE'))['api']['base_url'])")
CLIENT_ID=$(python3 -c "import json; print(json.load(open('$OUTPUTS_FILE'))['auth']['user_pool_client_id'])")
REGION=$(python3 -c "import json; print(json.load(open('$OUTPUTS_FILE'))['aws_region'])")

PASS=0; FAIL=0
pass() { echo "  ✅ $1"; PASS=$((PASS + 1)); }
fail() { echo "  ❌ $1"; FAIL=$((FAIL + 1)); }
check() { [ "$3" = "$2" ] && pass "$1 (HTTP $3)" || fail "$1 (expected HTTP $2, got HTTP $3)"; }

echo ""
echo "╔══════════════════════════════════════════════╗"
echo "║       pdf-search-893 — Verify Deployment     ║"
echo "╚══════════════════════════════════════════════╝"
echo ""
echo "  API URL:   $API_URL"
echo "  Client ID: $CLIENT_ID"
echo "  Region:    $REGION"
echo ""

COGNITO_URL="https://cognito-idp.${REGION}.amazonaws.com/"
AUTH_RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$COGNITO_URL" \
  -H "Content-Type: application/x-amz-json-1.1" \
  -H "X-Amz-Target: AWSCognitoIdentityProviderService.InitiateAuth" \
  -d "{\"AuthFlow\":\"USER_PASSWORD_AUTH\",\"AuthParameters\":{\"USERNAME\":\"${EMAIL}\",\"PASSWORD\":\"${PASSWORD}\"},\"ClientId\":\"${CLIENT_ID}\"}")

HTTP_CODE=$(echo "$AUTH_RESPONSE" | tail -1)
AUTH_BODY=$(echo "$AUTH_RESPONSE" | head -1)

if [ "$HTTP_CODE" = "200" ]; then
  pass "Sign in (HTTP 200)"
  ID_TOKEN=$(echo "$AUTH_BODY" | python3 -c "import sys,json; print(json.load(sys.stdin)['AuthenticationResult']['IdToken'])" 2>/dev/null)
  [ -n "$ID_TOKEN" ] && pass "ID token received" || fail "ID token missing"
else
  fail "Sign in (HTTP $HTTP_CODE)"
  ID_TOKEN=""
fi

if [ -n "$ID_TOKEN" ]; then
  STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
    -H "Authorization: ${ID_TOKEN}" "${API_URL}search")
  check "GET /search" "200" "$STATUS"

  STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
    -H "Authorization: ${ID_TOKEN}" "${API_URL}search?q=test")
  check "GET /search?q=test" "200" "$STATUS"

  STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
    -H "Authorization: ${ID_TOKEN}" "${API_URL}documents")
  check "GET /documents without key (expect 400)" "400" "$STATUS"

  STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
    -H "Authorization: ${ID_TOKEN}" \
    -H "Content-Type: application/json" \
    -d '{}' \
    -X POST "${API_URL}extracts")
  check "POST /extracts without sourceKey (expect 400)" "400" "$STATUS"

  STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
    -H "Authorization: ${ID_TOKEN}" \
    -X GET "${API_URL}extracts")
  check "GET /extracts without key (expect 200)" "200" "$STATUS"

  STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
    -H "Authorization: ${ID_TOKEN}" \
    -X DELETE "${API_URL}extracts")
  check "DELETE /extracts without key (expect 400)" "400" "$STATUS"

  STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
    -H "Authorization: ${ID_TOKEN}" \
    -H "Content-Type: application/json" \
    -d '{}' \
    -X POST "${API_URL}uploads")
  check "POST /uploads without key (expect 400)" "400" "$STATUS"
else
  echo "  ⚠️  Skipping API checks — no token"
fi

echo ""
echo "  ────────────────────────────────────────────────────"
TOTAL=$((PASS + FAIL))
echo "  Results: ${PASS}/${TOTAL} passed"
if [ "$FAIL" -eq 0 ]; then
  echo "  ✅ pdf-search-893 is working"
else
  echo "  ❌ ${FAIL} check(s) failed"
fi
echo "  ────────────────────────────────────────────────────"
echo ""
[ "$FAIL" -eq 0 ]
