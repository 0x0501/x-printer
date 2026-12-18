#!/bin/sh
set -eu

request() {
    curl -sS --max-time 3 --output /dev/null --write-out '%{http_code}' \
        --aws-sigv4 "aws:amz:${S3_REGION}:s3" \
        --variable %S3_ACCESS_KEY_ID --variable %S3_SECRET_ACCESS_KEY \
        --expand-user '{{S3_ACCESS_KEY_ID}}:{{S3_SECRET_ACCESS_KEY}}' \
        "$@" "http://127.0.0.1:9000/${S3_BUCKET}"
}

status=$(request --head)
if [ "$status" = 404 ] && [ "${1:-}" = init ]; then
    request --fail --request PUT --data '' > /dev/null
    status=$(request --head)
fi
if [ "$status" != 200 ]; then
    echo "RustFS bucket check failed (HTTP $status)" >&2
    exit 1
fi
