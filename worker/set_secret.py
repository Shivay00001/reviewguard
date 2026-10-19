#!/usr/bin/env python3
"""Set or delete a secret on a Cloudflare Worker via API (surrogate auth).
Secrets are write-only and never printed.
Usage:
  set_worker_secret.py <script> set <NAME>     # reads value from stdin (no echo in pipe)
  set_worker_secret.py <script> delete <NAME>
"""
import sys, json, urllib.request, urllib.error

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

ALLOWED = ["api.cloudflare.com"]
BASE = "https://api.cloudflare.com/client/v4"
ACCOUNT = "9c9e695e7a085964a4e3ac2ed72fdc34"

def api(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
        headers={"Accept": "application/json", "Content-Type": "application/json"})
    add_surrogate_to_request(req, "custom.cloudflare", entry_name="access_token",
                             allowed_hosts=ALLOWED)
    try:
        return read_json_response(urllib.request.urlopen(req, timeout=30))
    except urllib.error.HTTPError as e:
        print(f"HTTP {e.code}: {e.read()[:400]}", file=sys.stderr)
        raise SystemExit(1)

script, action, name = sys.argv[1], sys.argv[2], sys.argv[3]
if action == "set":
    value = sys.stdin.read().strip()
    if not value:
        print("empty value — aborting", file=sys.stderr); raise SystemExit(2)
    r = api("PUT", f"/accounts/{ACCOUNT}/workers/scripts/{script}/secrets",
            {"name": name, "text": value, "type": "secret_text"})
    print("set ok:", r["body"]["success"] if "body" in r else r.get("success"))
elif action == "delete":
    r = api("DELETE", f"/accounts/{ACCOUNT}/workers/scripts/{script}/secrets/{name}")
    print("delete ok:", r["body"]["success"] if "body" in r else r.get("success"))
