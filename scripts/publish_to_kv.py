"""
Publish NAICEWS data payloads to Cloudflare Workers KV via the REST API.

Required environment variables (set as GitHub Actions secrets):
  CF_ACCOUNT_ID      — Cloudflare account ID (found in dashboard right sidebar)
  CF_API_TOKEN       — API token with Workers KV Storage:Edit permission
  CF_KV_NAMESPACE_ID — KV namespace ID (from `wrangler kv namespace list`)
"""

import os
import sys
import json
from datetime import datetime, timezone
from pathlib import Path

try:
    import requests
except ImportError:
    print("ERROR: requests is not installed. Run: pip install requests")
    sys.exit(1)

# ── Paths ──────────────────────────────────────────────────────────────────────
PROJECT_ROOT = Path(__file__).parent.parent

PUBLISH_FILES = [
    {
        "local": PROJECT_ROOT / "web_app" / "public" / "airshed_data.json",
        "kv_key": "airshed_data",
        "label": "airshed_data.json",
    },
    {
        "local": PROJECT_ROOT / "web_app" / "public" / "drift_summary.json",
        "kv_key": "drift_summary",
        "label": "drift_summary.json",
    },
]

# KV REST API — write a single key
# PUT /accounts/{account_id}/storage/kv/namespaces/{namespace_id}/values/{key_name}
KV_WRITE_URL = (
    "https://api.cloudflare.com/client/v4"
    "/accounts/{account_id}"
    "/storage/kv/namespaces/{namespace_id}"
    "/values/{key}"
)


def get_env(name: str) -> str:
    val = os.environ.get(name, "").strip()
    if not val:
        print(f"ERROR: Required environment variable '{name}' is not set.")
        sys.exit(1)
    return val


def publish() -> None:
    account_id   = get_env("CF_ACCOUNT_ID")
    api_token    = get_env("CF_API_TOKEN")
    namespace_id = get_env("CF_KV_NAMESPACE_ID")

    headers = {
        "Authorization": f"Bearer {api_token}",
    }

    updated_at = datetime.now(tz=timezone.utc).isoformat()

    print(f"Publishing {len(PUBLISH_FILES)} file(s) to Cloudflare Workers KV...")
    print(f"  Account  : {account_id}")
    print(f"  Namespace: {namespace_id}")

    for item in PUBLISH_FILES:
        path: Path = item["local"]
        kv_key: str = item["kv_key"]
        label: str = item["label"]

        if not path.exists():
            print(f"  SKIP  {label} — file not found at {path}")
            continue

        size_kb = path.stat().st_size / 1024

        # Validate JSON before uploading
        try:
            with open(path, "r", encoding="utf-8") as f:
                raw = f.read()
            json.loads(raw)  # will raise if invalid
        except json.JSONDecodeError as exc:
            print(f"  ERROR {label} — invalid JSON, aborting: {exc}")
            sys.exit(1)

        # KV REST API accepts multipart/form-data:
        #   - 'value'    : the string value
        #   - 'metadata' : optional JSON metadata stored alongside the value
        metadata = json.dumps({"updated_at": updated_at, "size_bytes": path.stat().st_size})

        url = KV_WRITE_URL.format(
            account_id=account_id,
            namespace_id=namespace_id,
            key=kv_key,
        )

        resp = requests.put(
            url,
            headers=headers,
            files={
                "value":    (None, raw,      "application/json"),
                "metadata": (None, metadata, "application/json"),
            },
            timeout=30,
        )

        if resp.status_code == 200 and resp.json().get("success"):
            print(f"  OK    {label}  ({size_kb:.1f} KB)  →  key='{kv_key}'")
        else:
            errors = resp.json().get("errors", resp.text)
            print(f"  ERROR {label}  — KV write failed (HTTP {resp.status_code}): {errors}")
            sys.exit(1)

    print("All KV writes complete.")


if __name__ == "__main__":
    publish()
