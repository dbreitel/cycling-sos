#!/usr/bin/env bash
# End-to-end test against a local AWS Emulator (https://github.com/aws/aws-emulator).
# Deploys a throwaway copy of the stack, exercises the Function URL, then destroys it.
set -euo pipefail

PORT=${EMULATOR_PORT:-9297}
EMU=$HOME/.aws/emulator/$PORT
SRC=$(cd "$(dirname "$0")" && pwd)

export AWS_ENDPOINT_URL=https://127.0.0.1:$PORT
export AWS_SHARED_CREDENTIALS_FILE=$EMU/emulator_credentials
export AWS_CONFIG_FILE=$EMU/config
export AWS_CA_BUNDLE=$EMU/ca.pem
export AWS_EC2_METADATA_DISABLED=true AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1 AWS_PAGER=""
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE AWS_DEFAULT_PROFILE \
  AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN AWS_ROLE_SESSION_NAME AWS_CONTAINER_CREDENTIALS_RELATIVE_URI \
  AWS_CONTAINER_CREDENTIALS_FULL_URI AWS_CONTAINER_AUTHORIZATION_TOKEN

curl -sf --cacert "$AWS_CA_BUNDLE" "$AWS_ENDPOINT_URL/__admin/health" >/dev/null 2>&1 \
  || { echo "AWS Emulator is not running on port $PORT. See README > End-to-end test."; exit 1; }

# Hard stop if anything would reach a real AWS account.
account=$(aws sts get-caller-identity --query Account --output text)
[ "$account" = "000000000000" ] || { echo "Refusing to run: account is $account, not the emulator"; exit 1; }

WORK=$(mktemp -d)
NAME="cycling-sos-e2e-$$"
cleanup() {
  (cd "$WORK/app" && terraform destroy -auto-approve -input=false -no-color >/dev/null 2>&1) || echo "warning: destroy failed"
  rm -rf "$WORK"
}
trap cleanup EXIT

rsync -a --exclude build --exclude qr --exclude '*.tfstate*' --exclude '*.tfvars' "$SRC/" "$WORK/app/"
cd "$WORK/app"
cat > terraform.tfvars <<EOF
name        = "$NAME"
rider_name  = "Test <Rider>"
alert_email = "partner@example.com"
owner_email = "owner@example.com"
stickers    = ["helmet", "bike"]
EOF

echo "Deploying $NAME to the emulator..."
terraform init -input=false -no-color >/dev/null
terraform apply -auto-approve -input=false -no-color >/dev/null

# The emulator serves Function URLs under its main endpoint.
url=$(terraform output -json sticker_urls | python3 -c 'import json,sys; print(json.load(sys.stdin)["helmet"])' \
  | sed "s#^https://[^/]*/#$AWS_ENDPOINT_URL/#")
base=${url%%\?*}

fails=0
check() { # name expected actual
  if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1: expected $2, got $3"; fails=$((fails + 1)); fi
}
code() { curl -s -o "$WORK/body" -D "$WORK/hdr" -w '%{http_code}' --cacert "$AWS_CA_BUNDLE" --max-time 60 "$@"; }
post() { code -X POST -H 'Content-Type: application/json' -d "$1" "$url"; }
has() { grep -qi "$1" "$2" && echo yes || echo no; }

check "GET wrong key -> 404" 404 "$(code "$base?k=wrong")"
check "GET no key -> 404" 404 "$(code "$base")"
check "GET valid key -> 200" 200 "$(code "$url")"
check "rider name is HTML-escaped" yes "$(has 'Test &lt;Rider&gt;' "$WORK/body")"
check "X-Robots-Tag noindex" yes "$(has '^x-robots-tag: noindex' "$WORK/hdr")"
check "Referrer-Policy no-referrer" yes "$(has '^referrer-policy: no-referrer' "$WORK/hdr")"
check "CSP script hash" yes "$(has "^content-security-policy: .*script-src 'sha256-" "$WORK/hdr")"
check "POST invalid lat -> 400" 400 "$(post '{"lat":200,"lon":0,"accuracy":5}')"
check "POST location -> 200" 200 "$(post '{"lat":32.0853,"lon":34.7818,"accuracy":8}')"
check "POST denied -> 200" 200 "$(post '{"denied":true}')"
check "POST 3rd alert -> 200" 200 "$(post '{"denied":true}')"
check "POST 4th alert -> 429 (rate limit)" 429 "$(post '{"denied":true}')"

logs=$(aws logs filter-log-events --log-group-name "/aws/lambda/$NAME" --query 'events[].message' --output text)
check "3 alerts sent by email" 3 "$(grep -o 'email=True' <<<"$logs" | wc -l | tr -d ' ')"
leaks=0
for k in $(terraform output -json sticker_urls | python3 -c 'import json,sys; [print(u.split("k=")[1]) for u in json.load(sys.stdin).values()]'); do
  grep -q "$k" <<<"$logs" && leaks=$((leaks + 1))
done
check "no sticker key in logs" 0 "$leaks"

[ "$fails" -eq 0 ] && echo "All e2e checks passed." || { echo "$fails e2e check(s) failed."; exit 1; }
