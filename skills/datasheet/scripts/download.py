#!/usr/bin/env python3
"""按型号下载元器件技术手册（调用 EProject 主进程的下载管线）。

EProject 的立创/厂商双通道要隐藏 Chromium 渲染（lib/lcscFetch.js），引擎侧没有
Electron，所以这里通过本机工作台桥 POST /datasheet 交给主进程下载。
只用 Python 标准库。
"""

import argparse
import json
import os
import sys
import urllib.parse
import urllib.request
from pathlib import Path


def bridge_info():
    home = Path(os.environ.get("USERPROFILE") or Path.home())
    f = Path(os.environ.get("EPROJECT_BRIDGE_FILE") or home / ".eproject-vscodium" / "eproject-bridge.json")
    data = json.loads(f.read_text(encoding="utf-8"))
    port = data.get("port")
    token = data.get("token")
    if not port or not token:
        raise RuntimeError("bridge file has no port/token")
    return port, token


def main():
    ap = argparse.ArgumentParser(description="下载元器件技术手册到 EProject 硬件工程目录")
    ap.add_argument("part", nargs="?", default="", help="型号，例如 ESP32-P4")
    ap.add_argument("--part", dest="part_opt", default="", help="型号（与位置参数等价）")
    ap.add_argument("--ref", default="", help="位号（可选，用于命名）")
    ap.add_argument("--url", default="", help="已知 PDF 直链（可选，跳过检索）")
    ap.add_argument("--query", default="", help="自定义检索词（可选）")
    ap.add_argument("--hw-root", default="", help="硬件工程根目录（可选，默认用上次项目）")
    a = ap.parse_args()
    part = a.part_opt or a.part

    if not part and not a.url:
        print(json.dumps({"ok": False, "reason": "need --part or --url"}, ensure_ascii=False))
        return 2

    try:
        port, token = bridge_info()
    except Exception as e:  # noqa: BLE001 - 给模型可读的错误
        print(json.dumps({"ok": False, "reason": "EProject bridge not found: %s" % e}, ensure_ascii=False))
        return 2

    body = {
        "ref": a.ref,
        "part": part,
        "url": a.url,
        "query": a.query,
        "hwRoot": a.hw_root,
    }
    q = urllib.parse.urlencode({"t": token})
    req = urllib.request.Request(
        "http://127.0.0.1:%s/datasheet?%s" % (port, q),
        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=240) as r:
            out = r.read().decode("utf-8", "replace")
    except Exception as e:  # noqa: BLE001
        print(json.dumps({"ok": False, "reason": str(e)}, ensure_ascii=False))
        return 1
    print(out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
