"""Where the keeper speaks: the ops channel (Slack-style webhook and/or a Telegram chat), buyer reminders (Telegram or
email through Resend), and Upstash Redis for reminder opt-ins and de-duplication."""
from __future__ import annotations

import json
import logging
import re

import requests

log = logging.getLogger(__name__)


def redact(text: str) -> str:
    """Strips URLs, request paths and 32-byte hex (keys, signatures) from error text before it is logged or posted:
    RPC and webhook URLs can carry API keys."""
    text = re.sub(r"https?://\S+", "<url>", text)
    text = re.sub(r"url: \S+", "url: <url>", text)
    text = re.sub(r"host='[^']*'", "host=<host>", text)
    return re.sub(r"0x[0-9a-fA-F]{64}", "<hex>", text)[:300]


class Ops:
    """Ops alerts and the daily report. Always logged; also posted to every configured channel."""

    def __init__(self, webhook: str | None, telegram_token: str | None, chat_id: str | None):
        self.webhook = webhook
        self.telegram_token = telegram_token
        self.chat_id = chat_id
        self._sent: set[str] = set()

    @property
    def configured(self) -> bool:
        return bool(self.webhook or (self.telegram_token and self.chat_id))

    def post(self, text: str) -> None:
        log.info("ops: %s", text)
        if self.webhook:
            try:
                requests.post(self.webhook, json={"text": text}, timeout=10).raise_for_status()
            except requests.RequestException as e:
                log.error("ops webhook failed: %s", e)
        if self.telegram_token and self.chat_id:
            telegram(self.telegram_token, self.chat_id, text)

    def once(self, key: str, text: str) -> None:
        """Posts an alert the first time `key` is seen in this process."""
        if key not in self._sent:
            self._sent.add(key)
            self.post(text)


def telegram(token: str, chat_id: str, text: str) -> bool:
    try:
        r = requests.post(f"https://api.telegram.org/bot{token}/sendMessage", json={"chat_id": chat_id, "text": text, "disable_web_page_preview": True}, timeout=10)
        r.raise_for_status()
        return True
    except requests.RequestException as e:
        log.error("telegram send failed: %s", type(e).__name__)
        return False


def email(api_key: str, sender: str, to: str, subject: str, text: str) -> bool:
    try:
        r = requests.post("https://api.resend.com/emails", headers={"authorization": f"Bearer {api_key}"},
                          json={"from": sender, "to": [to], "subject": subject, "text": text}, timeout=10)
        r.raise_for_status()
        return True
    except requests.RequestException as e:
        log.error("email send failed: %s", type(e).__name__)
        return False


class Store:
    """Upstash Redis over REST. Reminder opt-ins live at remind:<wallet> (written by the app, T6):
    {"telegram": "<chat id>", "email": "<address>"}; either may be absent."""

    def __init__(self, url: str, token: str):
        self.url = url
        self.token = token

    def _cmd(self, *args):
        r = requests.post(self.url, headers={"authorization": f"Bearer {self.token}"}, json=list(args), timeout=10)
        r.raise_for_status()
        body = r.json()
        if body.get("error"):
            raise RuntimeError(body["error"])
        return body.get("result")

    def subscription(self, wallet: str) -> dict | None:
        raw = self._cmd("GET", f"remind:{wallet.lower()}")
        if not raw:
            return None
        try:
            sub = json.loads(raw)
        except ValueError:
            return None
        return sub if isinstance(sub, dict) else None

    def sent(self, key: str) -> bool:
        return bool(self._cmd("EXISTS", key))

    def mark(self, key: str, ttl_seconds: int) -> None:
        self._cmd("SET", key, "1", "EX", str(ttl_seconds))
