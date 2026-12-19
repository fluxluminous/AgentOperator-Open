#!/bin/bash
# Checks of upload-store.sh that need no build: it refuses without AO_STORE_BUILD=1, with AO_WATCH=1,
# with AO_STORE_UNSIGNED outside a dry run and in a dirty tree, and it holds nothing that could prompt.
#   ios/scripts/test-uploadstore.sh
set -uo pipefail
S="$(cd "$(dirname "$0")" && pwd)/upload-store.sh"
fails=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
out() { env -u AO_STORE_BUILD -u AO_WATCH -u AO_STORE_UNSIGNED "$@" "$S" --archive-only 2>&1; echo "rc=$?"; }

r="$(out)";                                         check "refuses without AO_STORE_BUILD" '[[ "$r" == *"set AO_STORE_BUILD=1"* && "$r" != *rc=0* ]]'
r="$(out AO_STORE_BUILD=0)";                        check "refuses with AO_STORE_BUILD=0" '[[ "$r" == *"set AO_STORE_BUILD=1"* ]]'
r="$(out AO_STORE_BUILD=1 AO_WATCH=1)";             check "refuses with the watch embedded" '[[ "$r" == *"AO_WATCH=1"* && "$r" != *rc=0* ]]'
r="$(env -u AO_WATCH AO_STORE_BUILD=1 AO_STORE_UNSIGNED=1 "$S" 2>&1; echo "rc=$?")"
                                                    check "unsigned only for --archive-only" '[[ "$r" == *"only for --archive-only"* ]]'
r="$(env AO_STORE_BUILD=1 "$S" --bogus 2>&1; echo "rc=$?")"
                                                    check "unknown option is usage, exit 2" '[[ "$r" == *usage* && "$r" == *rc=2* ]]'
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/voice/ios/scripts" && cp "$S" "$(dirname "$S")/noprompt.sh" "$TMP/voice/ios/scripts/"
( cd "$TMP" && git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm t && echo x > dirty.txt )
r="$(env -u AO_WATCH AO_STORE_BUILD=1 "$TMP/voice/ios/scripts/upload-store.sh" --archive-only 2>&1; echo "rc=$?")"
                                                    check "refuses a dirty tree" '[[ "$r" == *"not clean"* && "$r" != *rc=0* ]]'
code="$(grep -v '^ *#' "$S")"
check "no security command" '! grep -qE "(^|[ ;(|&])security " <<<"$code"'
check "no Keychain access" '! grep -qiE "keychain|find-generic-password" <<<"$code"'
check "export has no API key flags" '! grep -q -- "-authenticationKey" <<<"$code"'
check "never embeds the watch" '! grep -q -- "--embed" <<<"$code"'
check "sources noprompt.sh" 'grep -q "noprompt.sh" <<<"$code"'
check "archive runs at nice 19" 'grep -q "nice -n 19 xcodebuild" <<<"$code"'
check "build number yymmdd.HHMM" 'grep -q "date +%y%m%d%H%M" <<<"$code"'
check "waits for VALID" 'grep -q "\"VALID\"" <<<"$code"'
[ "$fails" = 0 ] && echo "test-uploadstore: all passed" || { echo "test-uploadstore: $fails failed"; exit 1; }
