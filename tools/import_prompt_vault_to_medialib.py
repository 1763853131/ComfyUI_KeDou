# -*- coding: utf-8 -*-
"""一次性把旧 ComfyUI 长词语库（.md）+ 历史（history.json）导入媒体库 8791。

- 不导入 .kedou/phrases.json（旧 SD 短词，1514 条），不建表、不动旧文件。
- 幂等：按正文全文去重，已存在的跳过。
- 旧目录保留为只读备份；本脚本不写、不删旧目录。
用法：
  python tools/import_prompt_vault_to_medialib.py [--vault PATH] [--medialib URL] [--dry-run]
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]


def load_pv():
    name = "_kedou_prompt_vault_import"
    pkg = ROOT / "prompt_vault"
    spec = importlib.util.spec_from_file_location(
        name, pkg / "__init__.py", submodule_search_locations=[str(pkg)])
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--vault", default="", help="旧词库目录（默认按 KEDOU_PROMPT_VAULT / 配置 / ComfyUI 默认路径解析）")
    ap.add_argument("--medialib", default="", help="媒体库地址（默认 http://127.0.0.1:8791）")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    pv = load_pv()
    if args.medialib:
        os.environ[pv.MEDIALIB_ENV] = args.medialib
    vault = args.vault or pv.resolve_vault()[0]
    if not vault or not os.path.isdir(vault):
        print(json.dumps({"ok": False, "error": "词库目录不存在：%s" % vault}, ensure_ascii=False))
        return 1
    base = pv.medialib_base()
    probe = pv._ml_request("GET", "/api/prompts", params={"sort": "new"})
    if not probe.get("ok"):
        print(json.dumps({"ok": False, "error": probe.get("error") or "媒体库未连接", "medialib": base}, ensure_ascii=False))
        return 1

    # 现有媒体库词条正文（去重用）
    existing_prompts = set()
    for it in probe.get("items") or []:
        d = pv._ml_prompt_detail(it.get("id"))
        if d and isinstance(d.get("prompt"), str):
            existing_prompts.add(d["prompt"].strip())

    entries = []
    for e in pv._walk(vault):
        if e.get("type") == "历史":
            continue
        positive = str(e.get("positive") or "").strip()
        if not positive:
            continue
        entries.append(e)

    prompts_added = 0
    prompts_skipped = 0
    if not args.dry_run:
        for e in entries:
            positive = str(e.get("positive") or "").strip()
            if positive in existing_prompts:
                prompts_skipped += 1
                continue
            usages = e.get("use_for") or ["文生图"]
            payload = {
                "name": str(e.get("name") or positive[:20])[:120],
                "prompt": str(e.get("positive") or ""),
                "negative": str(e.get("negative") or ""),
                "purpose": str(usages[0] or "文生图"),
                "models": e.get("models") or [],
                "tags": e.get("tags") or [],
                "notes": str(e.get("note") or e.get("description") or ""),
                "favorite": bool(e.get("pinned")),
            }
            r = pv._ml_request("POST", "/api/prompts", payload)
            if r.get("ok"):
                prompts_added += 1
                existing_prompts.add(positive)
            else:
                print("[import] 词条导入失败：%s -> %s" % (payload["name"], r.get("error")), file=sys.stderr)
    else:
        for e in entries:
            if str(e.get("positive") or "").strip() in existing_prompts:
                prompts_skipped += 1

    # 旧历史（.kedou/history.json）→ prompt_history（source=comfyui）
    hist_items = pv._history_items(vault)
    existing_hist = set()
    hr = pv._ml_request("GET", "/api/prompt-history", params={"sort": "new"})
    if hr.get("ok"):
        for it in hr.get("items") or []:
            d = pv._ml_request("GET", "/api/prompt-history/%s" % it.get("id"))
            item = d.get("item") if d.get("ok") else None
            if item and isinstance(item.get("text"), str):
                existing_hist.add(item["text"].strip())

    hist_added = 0
    hist_skipped = 0
    if not args.dry_run:
        for it in hist_items:
            text = str(it.get("positive") or "").strip()
            if len(text) < 4 or text in existing_hist:
                hist_skipped += 1
                continue
            usage = (it.get("use_for") or ["文生图"])[0]
            payload = {
                "text": text,
                "negative": str(it.get("negative") or ""),
                "purpose": str(usage or "文生图"),
                "source": "comfyui",
                "draft_key": "comfyui:legacy:%s" % str(it.get("id") or ""),
                "meta": {
                    "imported_from": "prompt_vault/history.json",
                    "old_id": str(it.get("id") or ""),
                    "old_uses": int(it.get("uses") or 0),
                    "old_created": str(it.get("created") or ""),
                    "old_updated": str(it.get("updated") or ""),
                },
            }
            r = pv._ml_request("POST", "/api/prompt-history", payload)
            if r.get("ok"):
                hist_added += 1
                existing_hist.add(text)
            else:
                print("[import] 历史导入失败：%s -> %s" % (text[:20], r.get("error")), file=sys.stderr)
    else:
        for it in hist_items:
            text = str(it.get("positive") or "").strip()
            if len(text) < 4 or text in existing_hist:
                hist_skipped += 1

    out = {
        "ok": True, "dry_run": bool(args.dry_run), "vault": vault, "medialib": base,
        "prompts_found": len(entries), "prompts_added": prompts_added, "prompts_skipped": prompts_skipped,
        "history_found": len(hist_items), "history_added": hist_added, "history_skipped": hist_skipped,
        "phrases_untouched": True,
    }
    print(json.dumps(out, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())