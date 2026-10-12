#!/bin/bash
# backend/scripts/deploy.sh
# Deploys the pdf-search-893 CDK stack and writes pdf_search_outputs.json.
#
# Idempotent:
#   - Cognito app client: checked by name, created only if missing
#   - API Gateway:        checked by name, imports real logical ID if found
#   - S3 docs bucket:     imported by name; CORS updated for multipart PUT
#   - S3 extracts bucket: created once and retained
#
# Usage:
#   cd backend && ./scripts/deploy.sh

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${BACKEND_DIR}/.." && pwd)"
CONFIG_FILE="${BACKEND_DIR}/bin/config.ts"

echo ""
echo "╔══════════════════════════════════════════════╗"
echo "║        pdf-search-893 — Backend Deploy       ║"
echo "╚══════════════════════════════════════════════╝"
echo ""

if [ ! -f "$CONFIG_FILE" ]; then
  echo "  ❌ backend/bin/config.ts not found."
  echo "     Run: cp backend/bin/config.example.ts backend/bin/config.ts"
  echo "     Then fill in your values and re-run."
  exit 1
fi

config_field() {
  grep -E "^[[:space:]]+$2:" "$1" | head -1 | sed 's/.*"\([^"]*\)".*/\1/'
}
BASE_CONFIG="${BASE_CONFIG_PATH:-${REPO_ROOT}/../cognito-s3-stack-893/base/bin/config.ts}"
LOCAL_ID=$(config_field "$CONFIG_FILE" id)
if [ -n "$LOCAL_ID" ] && [ "$LOCAL_ID" != "your-id-here" ]; then
  CONFIG_ID="$LOCAL_ID"
  ID_FROM="this config.ts"
else
  if [ ! -f "$BASE_CONFIG" ]; then
    echo "  ❌ id comes from cognito-s3-stack-893/base/bin/config.ts."
    echo "     Not found at: $BASE_CONFIG"
    echo "     Set BASE_CONFIG_PATH if that repo is not a sibling."
    exit 1
  fi
  CONFIG_ID=$(config_field "$BASE_CONFIG" id)
  ID_FROM="$BASE_CONFIG"
fi
AWS_REGION=$(config_field "$CONFIG_FILE" awsRegion)
if [ -z "$AWS_REGION" ] && [ -f "$BASE_CONFIG" ]; then
  AWS_REGION=$(config_field "$BASE_CONFIG" awsRegion)
fi
USER_POOL_ID=$(config_field "$CONFIG_FILE" userPoolId)
DOCS_BUCKET=$(config_field "$CONFIG_FILE" docsBucket)

if [ -z "$CONFIG_ID" ] || [ "$CONFIG_ID" = "your-id-here" ] || [ -z "$AWS_REGION" ] || [ -z "$USER_POOL_ID" ]; then
  echo "  ❌ Could not read id, region, and userPoolId."
  echo "     id is set in the base config.ts. userPoolId stays in this config.ts."
  exit 1
fi

STACK_NAME="PdfSearchStack-${CONFIG_ID}"
CLIENT_NAME="${CONFIG_ID}-pdf-search-client"
API_NAME="${CONFIG_ID}-pdf-search-api"

echo "  Stack:     $STACK_NAME"
echo "  Region:    $AWS_REGION"
echo "  ID prefix: $CONFIG_ID ($ID_FROM)"
echo "  User Pool: $USER_POOL_ID"
echo "  Bucket:    $DOCS_BUCKET"
echo ""

echo "  Checking Cognito app client '$CLIENT_NAME'..."

EXISTING_CLIENT_ID=$(aws cognito-idp list-user-pool-clients \
  --user-pool-id "$USER_POOL_ID" \
  --region "$AWS_REGION" \
  --query "UserPoolClients[?ClientName=='${CLIENT_NAME}'].ClientId" \
  --output text 2>/dev/null || true)

if [ -n "$EXISTING_CLIENT_ID" ] && [ "$EXISTING_CLIENT_ID" != "None" ]; then
  echo "  ✅ App client exists: $EXISTING_CLIENT_ID"
  PDF_SEARCH_CLIENT_ID="$EXISTING_CLIENT_ID"
else
  echo "  Creating app client '$CLIENT_NAME'..."
  PDF_SEARCH_CLIENT_ID=$(aws cognito-idp create-user-pool-client \
    --user-pool-id "$USER_POOL_ID" \
    --client-name "$CLIENT_NAME" \
    --no-generate-secret \
    --explicit-auth-flows \
      ALLOW_USER_PASSWORD_AUTH \
      ALLOW_USER_SRP_AUTH \
      ALLOW_REFRESH_TOKEN_AUTH \
    --prevent-user-existence-errors ENABLED \
    --region "$AWS_REGION" \
    --query "UserPoolClient.ClientId" \
    --output text)
  echo "  ✅ App client created: $PDF_SEARCH_CLIENT_ID"
fi

echo ""
echo "  Checking API Gateway '$API_NAME'..."

EXISTING_API_ID=$(aws apigateway get-rest-apis \
  --region "$AWS_REGION" \
  --query "items[?name=='${API_NAME}'].id" \
  --output text 2>/dev/null || true)

PDF_SEARCH_API_LOGICAL_ID=""

if [ -n "$EXISTING_API_ID" ] && [ "$EXISTING_API_ID" != "None" ]; then
  echo "  ✅ API Gateway exists: $EXISTING_API_ID"
  PDF_SEARCH_API_LOGICAL_ID=$(aws cloudformation describe-stack-resources \
    --stack-name "$STACK_NAME" \
    --region "$AWS_REGION" \
    --query "StackResources[?ResourceType=='AWS::ApiGateway::RestApi'].LogicalResourceId" \
    --output text 2>/dev/null || true)
  if [ -n "$PDF_SEARCH_API_LOGICAL_ID" ] && [ "$PDF_SEARCH_API_LOGICAL_ID" != "None" ]; then
    echo "  ✅ Logical ID: $PDF_SEARCH_API_LOGICAL_ID"
  else
    echo "  ⚠️  Could not fetch logical ID — CDK will manage normally."
    PDF_SEARCH_API_LOGICAL_ID=""
  fi
else
  echo "  ℹ️  API Gateway not found — CDK will create on first deploy."
  EXISTING_API_ID=""
fi

echo ""
echo "  Resources after this deploy:"
echo "    Cognito client:  $PDF_SEARCH_CLIENT_ID (preserved)"
if [ -n "$EXISTING_API_ID" ]; then
  echo "    API Gateway:     $EXISTING_API_ID (preserved)"
else
  echo "    API Gateway:     will be created by CDK"
fi
echo "    S3 docs bucket:  $DOCS_BUCKET (imported; CORS updated for upload)"
echo "    S3 extracts:     ${CONFIG_ID}-ancestry-extracts (created, retained; objects expire after 7 days)"
echo "    DynamoDB:        ${CONFIG_ID}-pdf-search-index"
echo ""
read -p "  Proceed? (y/n): " CONFIRM
if [[ "$CONFIRM" != "y" && "$CONFIRM" != "Y" ]]; then echo "  Cancelled."; exit 0; fi

cd "$BACKEND_DIR"
[ ! -d "node_modules" ] && npm install

for dir in lambda/startOcr lambda/indexOcr lambda/searchApi lambda/uploadApi lambda/unindex; do
  echo "  Installing $dir deps..."
  (cd "$dir" && npm install --omit=dev)
done

echo ""
echo "  Deploying CDK stack..."

PDF_SEARCH_CLIENT_ID="$PDF_SEARCH_CLIENT_ID" \
PDF_SEARCH_API_LOGICAL_ID="$PDF_SEARCH_API_LOGICAL_ID" \
  npx cdk deploy "$STACK_NAME" --require-approval never

if [ -z "$EXISTING_API_ID" ]; then
  echo ""
  echo "  Resolving new API Gateway ID..."
  EXISTING_API_ID=$(aws apigateway get-rest-apis \
    --region "$AWS_REGION" \
    --query "items[?name=='${API_NAME}'].id" \
    --output text)
  echo "  ✅ API Gateway created: $EXISTING_API_ID"
fi

get_output() {
  aws cloudformation describe-stacks \
    --stack-name "$STACK_NAME" \
    --region "$AWS_REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" \
    --output text
}

API_URL=$(get_output "PdfSearchApiUrl")
USER_POOL_ID_OUT=$(get_output "PdfSearchUserPoolId")
APP_CLIENT_ID=$(get_output "PdfSearchAppClientId")
TABLE=$(get_output "PdfSearchIndexTable")
START_FN=$(get_output "StartOcrFunctionName")
BUCKET_OUT=$(get_output "PdfSearchDocsBucket")
EXTRACTS_OUT=$(get_output "PdfSearchExtractsBucket")

cat > "${REPO_ROOT}/pdf_search_outputs.json" << OUTPUTS
{
  "version": "1",
  "aws_region": "${AWS_REGION}",
  "auth": {
    "user_pool_id":        "${USER_POOL_ID_OUT}",
    "user_pool_client_id": "${APP_CLIENT_ID}"
  },
  "api": {
    "base_url": "${API_URL}"
  },
  "storage": {
    "docs_bucket": "${BUCKET_OUT}",
    "extracts_bucket": "${EXTRACTS_OUT}",
    "index_table": "${TABLE}"
  },
  "ingest": {
    "start_ocr_function": "${START_FN}"
  }
}
OUTPUTS

echo ""
echo "  ✅ pdf_search_outputs.json written to repo root"
echo ""
echo "  ────────────────────────────────────────────────────"
echo "  API URL:        $API_URL"
echo "  API Gateway ID: $EXISTING_API_ID"
echo "  User Pool:      $USER_POOL_ID_OUT"
echo "  App Client:     $APP_CLIENT_ID"
echo "  Docs bucket:    $BUCKET_OUT"
echo "  Extracts:       $EXTRACTS_OUT"
echo "  Index table:    $TABLE"
echo "  ────────────────────────────────────────────────────"
echo ""
echo "  Next: upload PDFs, run ./scripts/ingest.sh, set PDF_SEARCH_API_URL on Amplify."
echo ""
