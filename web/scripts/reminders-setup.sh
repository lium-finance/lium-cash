#!/usr/bin/env bash
# Switches payment reminders on for one site and its keeper. You run this yourself: it reads your keys from a
# local file and sends them straight to Vercel, Railway and Telegram. It never prints a key.
#
#   VERCEL_DIR=<folder linked to the site's Vercel project> \
#   STORE_DIR=<folder linked to a Vercel project whose development settings hold the store> \
#   RAILWAY_PROJECT_ID=<id> SITE_URL=https://<site> \
#   [SITE_FALLBACK_URL=https://<another address of the same site>] \
#   web/scripts/reminders-setup.sh <keys file>
#
# SITE_URL is the address buyers use. If it does not answer yet (a new domain whose DNS record is still
# pending), the script uses SITE_FALLBACK_URL for now; run it again once SITE_URL answers.
#
# The keys file holds three lines:
#   RESEND_API_KEY=...          a Resend key with sending access
#   REMINDER_FROM_EMAIL=...     a sender on a domain verified in Resend, e.g. "LIUM Own <reminders@example.com>"
#   TELEGRAM_BOT_TOKEN=...      from BotFather
#
# What it does:
#   1. Vercel (production): RESEND_API_KEY, REMINDER_FROM_EMAIL, TELEGRAM_BOT_TOKEN, TELEGRAM_BOT_NAME and a new
#      TELEGRAM_WEBHOOK_SECRET. They apply from the site's next deployment.
#   2. Railway (the keeper): the store, RESEND_API_KEY, REMINDER_FROM_EMAIL, TELEGRAM_BOT_TOKEN and APP_URL, set
#      without a restart. They apply from the keeper's next deployment.
#   3. Telegram: points the bot at <site>/api/telegram.
# Safe to run again: every value is overwritten.
set -euo pipefail

keys_file="${1:?Give the keys file as the first argument}"
[ -r "$keys_file" ] || { echo "Cannot read $keys_file" >&2; exit 1; }
: "${VERCEL_DIR:?Set VERCEL_DIR}" "${STORE_DIR:?Set STORE_DIR}" "${RAILWAY_PROJECT_ID:?Set RAILWAY_PROJECT_ID}" "${SITE_URL:?Set SITE_URL}"
RAILWAY_ENVIRONMENT="${RAILWAY_ENVIRONMENT:-production}"
RAILWAY_SERVICE="${RAILWAY_SERVICE:-keeper}"
SITE_URL="${SITE_URL%/}"

for tool in vercel railway curl jq openssl; do
  command -v "$tool" >/dev/null || { echo "Missing tool: $tool" >&2; exit 1; }
done

# Telegram refuses a webhook on an address that does not resolve, and reminder links to it would be dead.
if ! curl -sS -o /dev/null --max-time 15 "$SITE_URL/" 2>/dev/null; then
  [ -n "${SITE_FALLBACK_URL:-}" ] || { echo "$SITE_URL does not answer. Fix it or set SITE_FALLBACK_URL." >&2; exit 1; }
  echo "$SITE_URL does not answer yet: using ${SITE_FALLBACK_URL%/} for now. Run this again once it does."
  SITE_URL="${SITE_FALLBACK_URL%/}"
fi

# Reads NAME=value from a file without running it; quotes around the value are optional.
value_of() { { grep -E "^$2=" "$1" || true; } | head -1 | cut -d= -f2- | sed -e 's/^["'"'"']//' -e 's/["'"'"']$//'; }
RESEND_API_KEY="$(value_of "$keys_file" RESEND_API_KEY)"
REMINDER_FROM_EMAIL="$(value_of "$keys_file" REMINDER_FROM_EMAIL)"
TELEGRAM_BOT_TOKEN="$(value_of "$keys_file" TELEGRAM_BOT_TOKEN)"
for name in RESEND_API_KEY REMINDER_FROM_EMAIL TELEGRAM_BOT_TOKEN; do
  [ -n "${!name}" ] || { echo "$name is empty in $keys_file" >&2; exit 1; }
done

tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT

# The bot's username, asked from Telegram, so it cannot be mistyped.
# Calls one Telegram bot method. The token and every value reach curl on its standard input, as curl config
# lines, so they never show in the process list. Each extra argument is one config line.
telegram() {
  local method="$1"; shift
  { printf 'url = "https://api.telegram.org/bot%s/%s"\n' "$TELEGRAM_BOT_TOKEN" "$method"; [ $# -eq 0 ] || printf '%s\n' "$@"; } \
    | curl -sS --fail --config -
}
TELEGRAM_BOT_NAME="$(telegram getMe | jq -r '.result.username // empty')"
[ -n "$TELEGRAM_BOT_NAME" ] || { echo "Telegram did not accept the bot token" >&2; exit 1; }
TELEGRAM_WEBHOOK_SECRET="$(openssl rand -hex 32)"

# The store the site already uses (the Vercel integration's names; the keeper reads them too).
vercel env pull "$tmp" --environment development --yes --cwd "$STORE_DIR" >/dev/null 2>&1
KV_REST_API_URL="$(value_of "$tmp" KV_REST_API_URL)"
KV_REST_API_TOKEN="$(value_of "$tmp" KV_REST_API_TOKEN)"
[ -n "$KV_REST_API_URL" ] && [ -n "$KV_REST_API_TOKEN" ] || { echo "No store settings found through $STORE_DIR" >&2; exit 1; }

echo "1 of 3: Vercel"
for name in RESEND_API_KEY REMINDER_FROM_EMAIL TELEGRAM_BOT_TOKEN TELEGRAM_BOT_NAME TELEGRAM_WEBHOOK_SECRET; do
  printf '%s' "${!name}" | vercel env add "$name" production --sensitive --force --yes --cwd "$VERCEL_DIR" >/dev/null 2>&1 \
    || { echo "Vercel refused $name" >&2; exit 1; }
  echo "  set $name"
done

echo "2 of 3: Railway ($RAILWAY_SERVICE)"
APP_URL="$SITE_URL"
for name in KV_REST_API_URL KV_REST_API_TOKEN RESEND_API_KEY REMINDER_FROM_EMAIL TELEGRAM_BOT_TOKEN APP_URL; do
  printf '%s' "${!name}" | railway variable set "$name" --stdin --skip-deploys \
    --project "$RAILWAY_PROJECT_ID" --environment "$RAILWAY_ENVIRONMENT" --service "$RAILWAY_SERVICE" >/dev/null 2>&1 \
    || { echo "Railway refused $name" >&2; exit 1; }
  echo "  set $name"
done

echo "3 of 3: Telegram"
telegram setWebhook \
  "form-string = \"url=${SITE_URL}/api/telegram\"" \
  "form-string = \"secret_token=${TELEGRAM_WEBHOOK_SECRET}\"" \
  'form-string = "allowed_updates=[\"message\"]"' | jq -r '"  " + (.description // "no answer")'

echo "Done for ${SITE_URL}. Bot: @${TELEGRAM_BOT_NAME}."
echo "Deploy the site next: Telegram already sends the new webhook secret, so the bot answers only after that"
echo "deployment. Reminders start once the keeper is deployed too."
