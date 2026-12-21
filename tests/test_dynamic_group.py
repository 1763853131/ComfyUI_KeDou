# -*- coding: utf-8 -*-
"""动态分组（COMFY_DYNAMICGROUP_V3 / kapp widget=dynamic_group）最小回归。

不依赖 ComfyUI 进程与真机工作流。覆盖：
  1. registry.dynamic_group_spec：object_info 声明 -> 字段模板 / min / max / 组名
  2. apps._inject_values：行数组展开成 group.<i>.<字段>，增行/删行都清旧键，普通输入不受影响
  3. pack._kapp_validate：dynamic_group 参数认平铺子键（不误报「不在打包图里」/「缺输入」）
  4. apps._kapp_param_item：dynamic_group 参数透传 template / min / max / default
  5. ui_to_api.Converter：LoadLoraModel 节点（widgets_values_named 与纯位置两种）转出平铺子键
  6. pack.pack_candidates：动态分组整组只出一个候选，行内字段不逐个列
"""

import importlib.util
import json
import os
import sys
import tempfile

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load_bridge():
    pkg_dir = os.path.join(REPO, "kedou_bridge")
    spec = importlib.util.spec_from_file_location(
        "kedou_bridge", os.path.join(pkg_dir, "__init__.py"),
        submodule_search_locations=[pkg_dir])
    mod = importlib.util.module_from_spec(spec)
    sys.modules["kedou_bridge"] = mod
    spec.loader.exec_module(mod)
    return mod


def load_converter():
    spec = importlib.util.spec_from_file_location("ui_to_api_dg", os.path.join(REPO, "ui_to_api.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


LORA_OPTIONS = ["a.safetensors", "b.safetensors", "c.safetensors"]

OBJECT_INFO = {
    "LoadLoraModel": {
        "input": {"required": {
            "model": ["MODEL", {}],
            "loras": ["COMFY_DYNAMICGROUP_V3", {
                "min": 1, "max": 20, "group_name": "LoRA",
                "template": {"required": {
                    "lora_name": ["COMBO", {"options": LORA_OPTIONS}],
                    "strength": ["FLOAT", {"default": 1.0, "min": -100.0, "max": 100.0, "step": 0.01}],
                    "enabled": ["BOOLEAN", {"default": True}],
                }},
            }],
        }},
        "output": ["MODEL"], "output_name": ["MODEL"],
    },
}


def main():
    bridge = load_bridge()
    registry, apps, pack, compat, paths = bridge.registry, bridge.apps, bridge.pack, bridge.compat, bridge.paths
    conv = load_converter()
    fails = []

    def check(label, cond, extra=""):
        print(("  ok   " if cond else "  FAIL ") + label + ("" if cond else "  <- " + str(extra)))
        if not cond:
            fails.append(label)

    # 1) 规格
    dg = registry.dynamic_group_spec(OBJECT_INFO, "LoadLoraModel", "loras")
    check("spec min/max/group_name", dg and dg["min"] == 1 and dg["max"] == 20 and dg["group_name"] == "LoRA", dg)
    check("spec 字段顺序", [f["id"] for f in dg["template"]] == ["lora_name", "strength", "enabled"], dg)
    check("spec combo 选项不截断",
          dg["template"][0]["widget"] == "combo" and dg["template"][0]["options"] == LORA_OPTIONS, dg["template"][0])
    check("spec number 范围", dg["template"][1]["min"] == -100.0 and dg["template"][1]["max"] == 100.0
          and dg["template"][1]["step"] == 0.01, dg["template"][1])
    check("非动态分组返回 None", registry.dynamic_group_spec(OBJECT_INFO, "LoadLoraModel", "model") is None)

    # 2) 注入
    graph = {"14": {"class_type": "LoadLoraModel", "inputs": {
        "model": ["1", 0],
        "loras.0.lora_name": "a.safetensors", "loras.0.strength": 1, "loras.0.enabled": True,
        "loras.1.lora_name": "b.safetensors", "loras.1.strength": 0.5, "loras.1.enabled": True,
    }}}
    rows = [
        {"lora_name": "b.safetensors", "strength": 0.8, "enabled": True},
        {"lora_name": "a.safetensors", "strength": 1, "enabled": False},
        {"lora_name": "c.safetensors", "strength": 0.2, "enabled": True},
    ]
    applied, skipped, failed = apps._inject_values(graph, {"14:loras": rows})
    inp = graph["14"]["inputs"]
    check("注入 applied", applied == ["14:loras"] and not failed, (applied, failed))
    check("注入 增行展开", inp.get("loras.2.lora_name") == "c.safetensors" and inp.get("loras.2.enabled") is True, inp)
    check("注入 保留连线", inp.get("model") == ["1", 0], inp)
    applied, _, failed = apps._inject_values(graph, {"14:loras": [rows[0]]})
    inp = graph["14"]["inputs"]
    check("注入 删行清旧键", applied == ["14:loras"] and not failed
          and sorted(k for k in inp if k.startswith("loras."))
          == ["loras.0.enabled", "loras.0.lora_name", "loras.0.strength"], inp)
    bad = {"14": {"class_type": "LoadLoraModel", "inputs": {"loras.0.lora_name": "a", "loras.0.strength": 1}}}
    applied, _, failed = apps._inject_values(bad, {"14:loras": [{"lora_name": ["1", 0]}]})
    check("注入 非标量字段报失败", not applied and failed and "标量" in failed[0]["why"], failed)

    # 3) 校验
    graph2 = {"1": {"class_type": "CheckpointLoaderSimple", "inputs": {"ckpt_name": "m.safetensors"}},
              "14": {"class_type": "LoadLoraModel", "inputs": {
                  "model": ["1", 0], "loras.0.lora_name": "a.safetensors",
                  "loras.0.strength": 1, "loras.0.enabled": True}}}
    oi2 = dict(OBJECT_INFO, CheckpointLoaderSimple={
        "input": {"required": {"ckpt_name": ["COMBO", {"options": ["m.safetensors"]}]}},
        "output": ["MODEL"], "output_name": ["MODEL"]})
    p_ok = [{"node": "14", "input": "loras", "label": "LoRA", "widget": "dynamic_group"}]
    errs, warns = pack._kapp_validate(graph2, p_ok, oi2)
    check("校验 通过且不误报缺 loras", not errs and not [w for w in warns if "loras" in w], (errs, warns))
    graph3 = json.loads(json.dumps(graph2))
    for k in list(graph3["14"]["inputs"]):
        if k.startswith("loras."):
            del graph3["14"]["inputs"][k]
    errs, _ = pack._kapp_validate(graph3, p_ok, oi2)
    check("校验 无分组子键时报错", any("dynamic" in e or "loras" in e for e in errs), errs)

    # 4) 参数条目
    item = apps._kapp_param_item({
        "node": "14", "input": "loras", "label": "LoRA", "widget": "dynamic_group",
        "template": dg["template"], "min": 1, "max": 20, "default": rows, "node_type": "LoadLoraModel",
    }, OBJECT_INFO)
    check("param item kind/widget", item["kind"] == "dynamic_group" and item["widget"] == "dynamic_group", item)
    check("param item 透传 template/min/max/default",
          item["template"][0]["id"] == "lora_name" and item["min"] == 1 and item["max"] == 20
          and item["default"] == rows, item)

    # 5) UI -> API
    base_node = {
        "id": 14, "type": "LoadLoraModel", "mode": 0,
        "inputs": [
            {"name": "model", "type": "MODEL", "link": 21},
            {"name": "loras.0.lora_name", "type": "COMBO", "widget": {"name": "loras.0.lora_name"}, "link": None},
            {"name": "loras.0.strength", "type": "FLOAT", "widget": {"name": "loras.0.strength"}, "link": None},
            {"name": "loras.0.enabled", "type": "BOOLEAN", "widget": {"name": "loras.0.enabled"}, "link": None},
        ],
        "outputs": [{"name": "MODEL", "type": "MODEL", "links": []}],
        "widgets_values": [1, "a.safetensors", 1, True],
        "widgets_values_named": {"loras": 1, "loras.0.lora_name": "a.safetensors",
                                 "loras.0.strength": 1, "loras.0.enabled": True},
    }
    wf = {"nodes": [base_node], "links": []}
    g = conv.Converter(OBJECT_INFO).convert(wf)
    got = g["14"]["inputs"]
    check("ui_to_api named", got.get("loras.0.lora_name") == "a.safetensors"
          and got.get("loras.0.strength") == 1 and got.get("loras.0.enabled") is True, got)
    node2 = json.loads(json.dumps(base_node))
    node2.pop("widgets_values_named")
    node2["widgets_values"] = [2, "a.safetensors", 0.9, True, "b.safetensors", 1.1, False]
    g2 = conv.Converter(OBJECT_INFO).convert({"nodes": [node2], "links": []})
    got2 = g2["14"]["inputs"]
    check("ui_to_api 纯位置", got2.get("loras.1.lora_name") == "b.safetensors"
          and got2.get("loras.1.strength") == 1.1 and got2.get("loras.1.enabled") is False, got2)

    # 6) 候选
    tmp = tempfile.mkdtemp(prefix="kedou_dg_")
    old_dir = paths.WORKFLOW_DIR
    old_bi = pack.build_object_info
    old_map = compat.NODE_MAP
    paths.WORKFLOW_DIR = tmp
    pack.build_object_info = lambda _types: OBJECT_INFO
    compat.NODE_MAP = {"LoadLoraModel": True}
    try:
        wf_path = os.path.join(tmp, "dg.json")
        with open(wf_path, "w", encoding="utf-8") as f:
            json.dump({"nodes": [base_node], "links": []}, f, ensure_ascii=False)
        cands = pack.pack_candidates("dg.json")
        lst = cands.get("candidates") or []
        check("候选 仅一个 dynamic_group", len(lst) == 1 and lst[0]["widget"] == "dynamic_group", lst)
        if lst:
            c0 = lst[0]
            check("候选 input/label/min/max", c0["input"] == "loras" and c0["label"] == "LoRA"
                  and c0["min"] == 1 and c0["max"] == 20, c0)
            check("候选 默认行来自 named", c0["default"] == [{
                "lora_name": "a.safetensors", "strength": 1, "enabled": True}], c0["default"])
            check("候选 template 字段", [f["id"] for f in c0["template"]] == ["lora_name", "strength", "enabled"],
                  c0["template"])
    finally:
        paths.WORKFLOW_DIR = old_dir
        pack.build_object_info = old_bi
        compat.NODE_MAP = old_map

    print("FAILED %d" % len(fails) if fails else "ALL OK")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())