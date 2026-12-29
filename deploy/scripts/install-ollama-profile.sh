#!/usr/bin/env bash
# Install the shared Ollama client profile at /etc/alazab/ollama.env.
# Same path on every Alazab server. The API key is read silently (never an argument,
# never in shell history, never printed).
#
#   sudo bash deploy/scripts/install-ollama-profile.sh
#
# Optional: PROFILE_FILE, OLLAMA_BASE_URL, MODE (default 0644: trusted team),
#           GROUP (default root), FORCE=1 to overwrite, SKIP_TEST=1.
set -Eeuo pipefail

PROFILE_FILE="${PROFILE_FILE:-/etc/alazab/ollama.env}"
BASE_URL="${OLLAMA_BASE_URL:-https://ollama.alazab.com}"
BASE_URL="${BASE_URL%/}"
MODE="${MODE:-0644}"
GROUP="${GROUP:-root}"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run as root: sudo bash $0" >&2
  exit 1
fi
if [[ -e "$PROFILE_FILE" && "${FORCE:-0}" != "1" ]]; then
  echo "$PROFILE_FILE already exists. Re-run with FORCE=1 to replace it." >&2
  exit 1
fi

read -rsp "OLLAMA_API_KEY: " KEY; echo
if [[ -z "$KEY" || "$KEY" =~ [[:space:]] ]]; then
  echo "Empty key or key contains whitespace." >&2
  exit 1
fi

if [[ "${SKIP_TEST:-0}" != "1" ]]; then
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 \
    -H "Authorization: Bearer $KEY" "$BASE_URL/api/tags" || true)"
  echo "bearer check: HTTP $code"
  if [[ "$code" != "200" ]]; then
    echo "The gateway did not accept this key. Nothing was written." >&2
    exit 1
  fi
fi

install -d -m 0755 "$(dirname "$PROFILE_FILE")"
tmp="$(mktemp "${PROFILE_FILE}.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
{
  printf 'OLLAMA_BASE_URL=%s\n' "$BASE_URL"
  printf 'OPENAI_BASE_URL=%s/v1\n' "$BASE_URL"
  printf 'OLLAMA_API_KEY=%s\n' "$KEY"
} > "$tmp"
chown "root:$GROUP" "$tmp"
chmod "$MODE" "$tmp"
mv -f "$tmp" "$PROFILE_FILE"
trap - EXIT
unset KEY
ls -l "$PROFILE_FILE"
echo "Done. Services load it through EnvironmentFile; shells: set -a; . $PROFILE_FILE; set +a"
