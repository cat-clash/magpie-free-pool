# -*- coding: utf-8 -*-
"""test_free_pool.py — 通过 magpie 网关验证合并后的 free-pool（一张卡）端到端可用。"""
import json
import os
import sys
import time
from pathlib import Path

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy",
          "all_proxy", "NO_PROXY", "no_proxy"):
    os.environ.pop(k, None)

import httpx

C = Path(r"C:\Users\c\.config\magpie")
ck = json.loads((C / "caller-keys.json").read_text(encoding="utf-8-sig"))
key = ck[0]["secret"] if isinstance(ck, list) else ""
gw = json.loads((C / "gateway.json").read_text(encoding="utf-8-sig"))
base = "http://" + gw["addr"]

print(f"gateway = {base}")
c = httpx.Client(trust_env=False, timeout=240)
H = {"Authorization": "Bearer " + key, "Content-Type": "application/json"}

models = [
    "free-pool/kilo-free/openrouter/free",
    "free-pool/kilo-free/kilo-auto/free",
    "free-pool/llm7-free/turbo",
    "free-pool/pollinations-free/openai-fast",
]

ok = 0
for m in models:
    t0 = time.time()
    try:
        r = c.post(f"{base}/v1/chat/completions", headers=H,
                   json={"model": m, "messages": [{"role": "user", "content": "reply: ok"}], "max_tokens": 12})
        dt = time.time() - t0
        body = r.text[:200].replace("\n", " ")
        mark = "OK " if r.status_code == 200 else "ERR"
        if r.status_code == 200:
            ok += 1
        print(f"  [{mark}] {r.status_code} {dt:5.1f}s  {m}")
        if r.status_code != 200:
            print(f"        {body}")
    except Exception as e:
        print(f"  [ERR] {type(e).__name__}: {str(e)[:120]}  {m}")

print(f"\n结果: {ok}/{len(models)} 成功")
c.close()
