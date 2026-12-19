# -*- coding: utf-8 -*-
"""ComfyUI 词库同源代理（prompt_vault → 媒体库 8791）映射回归。"""

import importlib.util
from pathlib import Path
import sys
import unittest
from unittest.mock import patch
import urllib.error

ROOT = Path(__file__).resolve().parents[1]


def load_prompt_vault():
    name = "_kedou_prompt_vault_proxy_tests"
    package_dir = ROOT / "prompt_vault"
    spec = importlib.util.spec_from_file_location(
        name, package_dir / "__init__.py", submodule_search_locations=[str(package_dir)])
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class PromptMedialibProxyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.pv = load_prompt_vault()

    def test_list_prompts_enriches_full_text_and_old_shape(self):
        calls = []

        def fake(method, path, body=None, params=None, timeout=5.0):
            calls.append((method, path, body, params))
            if path == "/api/prompts":
                return {"ok": True, "items": [
                    {"id": 7, "name": "词条A", "excerpt": "摘要", "purpose": "文生视频",
                     "models": ["Seedance"], "tags": ["电影"], "uses": 3, "favorite": True,
                     "created_at": 1797600000, "updated_at": 1797650000},
                ]}
            if path == "/api/prompts/7":
                return {"ok": True, "prompt": {"id": 7, "name": "词条A", "purpose": "文生视频",
                                               "prompt": "这是完整的正文内容", "negative": "模糊",
                                               "models": ["Seedance"], "tags": ["电影"], "notes": "备注"}}
            raise AssertionError("unexpected call %s" % (path,))

        with patch.object(self.pv, "_ml_request", side_effect=fake):
            r = self.pv._ml_list_prompts({})
        self.assertTrue(r["ok"])
        self.assertEqual(r["vault_source"], "medialib")
        it = r["items"][0]
        self.assertEqual(it["id"], "7")
        self.assertEqual(it["positive"], "这是完整的正文内容")
        self.assertEqual(it["negative"], "模糊")
        self.assertEqual(it["use_for"], ["文生视频"])
        self.assertTrue(it["pinned"])
        self.assertEqual(it["uses"], 3)
        self.assertEqual(r["categories"], [])

    def test_list_history_maps_h_prefix_and_full_text(self):
        def fake(method, path, body=None, params=None, timeout=5.0):
            if path == "/api/prompt-history":
                return {"ok": True, "items": [
                    {"id": 42, "excerpt": "摘要", "purpose": "图像编辑", "uses": 2,
                     "first_at": 1797600000, "last_at": 1797650000},
                    {"id": 43, "excerpt": "另一条", "purpose": "文生视频", "uses": 1,
                     "first_at": 1797600000, "last_at": 1797650000},
                ]}
            if path == "/api/prompt-history/42":
                return {"ok": True, "item": {"id": 42, "text": "第一轮生成的完整历史正文",
                                             "negative": "", "purpose": "图像编辑"}}
            if path == "/api/prompt-history/43":
                return {"ok": True, "item": {"id": 43, "text": "视频历史正文", "purpose": "文生视频"}}
            raise AssertionError(path)

        with patch.object(self.pv, "_ml_request", side_effect=fake):
            r = self.pv._ml_list_history("图像编辑", "")
        self.assertTrue(r["ok"])
        self.assertTrue(r["server_grouped"])
        self.assertEqual(r["count"], 1)
        it = r["items"][0]
        self.assertEqual(it["id"], "h.42")
        self.assertEqual(it["positive"], "第一轮生成的完整历史正文")
        self.assertEqual(it["use_for"], ["图像编辑"])

    def test_save_prompt_new_and_patch_pin(self):
        calls = []

        def fake(method, path, body=None, params=None, timeout=5.0):
            calls.append((method, path, body))
            if method == "POST" and path == "/api/prompts":
                return {"ok": True, "id": 9, "current_version": 1}
            if method == "GET" and path == "/api/prompts/9":
                return {"ok": True, "prompt": {"id": 9, "name": "新词条", "purpose": "文生图",
                                               "prompt": "正文", "negative": ""}}
            if method == "PATCH" and path == "/api/prompts/9":
                return {"ok": True, "current_version": 1, "versioned": False}
            raise AssertionError((method, path))

        with patch.object(self.pv, "_ml_request", side_effect=fake):
            r = self.pv._ml_save_prompt({"name": "新词条", "positive": "正文", "usage": ["文生图"]})
            self.assertTrue(r["ok"], r)
            self.assertEqual(r["item"]["id"], "9")
            api_post = [c for c in calls if c[0] == "POST"][0]
            self.assertEqual(api_post[2]["prompt"], "正文")
            self.assertEqual(api_post[2]["purpose"], "文生图")

            r2 = self.pv._ml_save_prompt({"id": "9", "pinned": True})
            self.assertTrue(r2["ok"], r2)
            api_patch = [c for c in calls if c[0] == "PATCH"][0]
            self.assertEqual(api_patch[2], {"favorite": True})

    def test_save_history_maps_source_draft_key_model_purpose(self):
        seen = {}

        def fake(method, path, body=None, params=None, timeout=5.0):
            seen.update({"method": method, "path": path, "body": body})
            return {"ok": True, "id": 101, "grouped_by": "draft"}

        with patch.object(self.pv, "_ml_request", side_effect=fake):
            r = self.pv._ml_save_history({"positive": "一段足够长的提示词正文",
                                          "usage": "文生视频", "node_id": 7,
                                          "model": "seedance.safetensors"})
        self.assertTrue(r["ok"])
        self.assertEqual(seen["method"], "POST")
        self.assertEqual(seen["path"], "/api/prompt-history")
        b = seen["body"]
        self.assertEqual(b["text"], "一段足够长的提示词正文")
        self.assertEqual(b["source"], "comfyui")
        self.assertEqual(b["purpose"], "文生视频")
        self.assertEqual(b["draft_key"], "comfyui:7")
        self.assertEqual(b["model"], "seedance.safetensors")

    def test_use_routes_prompt_and_history(self):
        calls = []

        def fake(method, path, body=None, params=None, timeout=5.0):
            calls.append((method, path, body))
            if path == "/api/prompts/3/use":
                return {"ok": True, "uses": 4}
            if path == "/api/prompt-history/42":
                return {"ok": True, "item": {"id": 42, "prompt_id": 3, "prompt_version": 2,
                                             "model": "m", "purpose": "修图", "uses": 2}}
            if path == "/api/prompts/3/use" and body and body.get("history_id"):
                return {"ok": True, "uses": 5}
            raise AssertionError(path)

        # 注意：同一路径按调用顺序会被上面分支先命中，这里拆两个独立 mock 更清楚
        with patch.object(self.pv, "_ml_request", side_effect=fake):
            r = self.pv._ml_use("3")
        self.assertEqual(r, {"ok": True, "uses": 4})
        self.assertEqual(calls[-1][2]["source"], "comfyui")
        self.assertEqual(calls[-1][2]["action"], "use")

        calls.clear()

        def fake2(method, path, body=None, params=None, timeout=5.0):
            calls.append((method, path, body))
            if path == "/api/prompt-history/42":
                return {"ok": True, "item": {"id": 42, "prompt_id": 3, "prompt_version": 2,
                                             "model": "m", "purpose": "修图", "uses": 2}}
            if path == "/api/prompts/3/use":
                return {"ok": True, "uses": 5}
            raise AssertionError(path)

        with patch.object(self.pv, "_ml_request", side_effect=fake2):
            r2 = self.pv._ml_use("h.42")
        self.assertTrue(r2["ok"])
        use_call = [c for c in calls if c[1].endswith("/use")][0][2]
        self.assertEqual(use_call["history_id"], 42)
        self.assertEqual(use_call["version"], 2)
        self.assertEqual(use_call["source"], "comfyui")

    def test_delete_history_prefix_and_clear_only_comfyui(self):
        calls = []

        def fake(method, path, body=None, params=None, timeout=5.0):
            calls.append((method, path, params, body))
            if method == "GET" and path == "/api/prompt-history":
                return {"ok": True, "items": [{"id": 5}, {"id": 6}]}
            if method == "DELETE":
                return {"ok": True}
            raise AssertionError((method, path))

        with patch.object(self.pv, "_ml_request", side_effect=fake):
            self.assertTrue(self.pv._ml_delete_prompt("h.9")["ok"])
            self.assertEqual(calls[-1][1], "/api/prompt-history/9")
            calls.clear()
            r = self.pv._ml_clear_history()
        self.assertEqual(r, {"ok": True, "removed": 2})
        get_call = [c for c in calls if c[0] == "GET"][0]
        self.assertEqual(get_call[2], {"source": "comfyui", "sort": "new"})

    def test_unreachable_medialib_returns_clear_error(self):
        def boom(*args, **kwargs):
            raise urllib.error.URLError("refused")

        with patch.object(self.pv.urllib.request, "urlopen", side_effect=boom):
            r = self.pv._ml_request("GET", "/api/prompts")
        self.assertFalse(r["ok"])
        self.assertEqual(r["error"], "媒体库未连接")


if __name__ == "__main__":
    unittest.main()