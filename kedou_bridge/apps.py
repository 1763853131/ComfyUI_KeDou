# -*- coding: utf-8 -*-
"""应用：发现、参数规格、sidecar 回写、UI→API 转换与执行图构建。"""

import copy
import importlib.util
import json
import os

from . import compat, groups, paths, state
from .common import (DOM_HANDLE_KIND, KIND_CN, NOISE_INPUTS, _clean_label,
                     _kind_of, _panel_widget, _ref_parts, _widget_values)
from .registry import (build_object_info, widget_spec, _find_spec, _unknown_in_ui,
                       _unknown_types, _widget_index)
from .state import _load_app_state, _save_app_state


# ---------------------------------------------------------------- 应用解析
def is_app_workflow(data: dict, filename: str = "") -> bool:
    if filename.lower().endswith(".app.json"):
        return True
    extra = data.get("extra") or {}
    return bool(extra.get("linearMode"))


def find_app_files(root: str = None) -> list:
    """扫应用包：应用归档目录（新位置）+ 工作流目录（老包还在这儿）。

    两个根都必须扫：打包后 kapp 已经搬到 ``user/default/kedou_apps`` 了，
    只扫工作流目录会让「已打包的应用」列表整个空掉，而且不报错（最难查的那种）。
    显式传 root 时只扫那一个（给自检 / 测试用）。
    """
    roots = [root] if root else [paths.WORKFLOW_DIR, paths.APPS_DIR]
    out = []
    for base in roots:
        if not os.path.isdir(base):
            continue
        for r, _dirs, files in os.walk(base):
            for fn in files:
                if fn.startswith(".") or not fn.lower().endswith(".json"):
                    continue
                low = fn.lower()
                if low.endswith(".kapp.json") or low.endswith(".app.json"):
                    out.append(os.path.join(r, fn))

    def _rank(p: str):
        # 同一个 stem 有多份时：应用归档目录里的优先（新家），同目录内 kapp 优先
        # （自研格式遮蔽官方格式）。
        return (0 if paths._under(paths.APPS_DIR, p) else 1,
                0 if p.lower().endswith(".kapp.json") else 1)

    by_stem = {}
    for p in out:
        stem = paths._stem(os.path.basename(p)).lower()
        prev = by_stem.get(stem)
        if prev is None or _rank(p) < _rank(prev):
            by_stem[stem] = p
    return sorted(by_stem.values())


# ---------------------------------------------------------------- 自研应用包（kapp）
#
# 官方应用模式（linearMode）的三项额外成本：参数靠 linearData 勾选（勾到哪个控件就叫什么名）、
# widgets_values 按位置对位、每次运行都要 UI→API 翻译。kapp 把三样全部显式化：
#   * graph 直接存 API 格式（「导出 API 格式」同构）—— 没有翻译、没有位置对位；
#   * params 逐条声明 node + input + widget —— 插件不推断、不特判；
#   * outputs 显式列出 SaveImage 类节点 id。
# 打包：POST /ps/pack（source = 任意 UI 格式工作流，含 .app.json）。
# 插件仍是纯通道：声明是什么就是什么，不针对任何应用做特判。

_KAPP_WIDGETS = ("text", "number", "toggle", "combo", "image", "video", "audio",
                 "kedou_media", "kedou_av", "prompt", "bbox", "dynamic_group")
_KAPP_KIND = {"text": "text", "number": "number", "toggle": "bool",
              "combo": "combo", "image": "image", "kedou_media": "text",
              "kedou_av": "av",
              # video / audio 是「素材选择」控件（VHS_LoadVideo.video、LoadVideo.file、
              # VHS_LoadAudio.audio/audio_file、LoadAudio.audio 这类）。kind 报自己的名字，
              # 启动器渲染成「下拉 + 播放器预览 + 拖入 + 媒体库」；不认识它们的旧客户端按
              # widget 名兜底成 text，退化成普通输入框，不会崩 —— 与 prompt / bbox 同一套兼容约定。
              "video": "video", "audio": "audio",
              # prompt 是「提示词 + 用途」复合控件；kind 仍报 text，
              # 不认识新 widget 的旧客户端退回普通文本框，不会坏。
              "prompt": "text",
              # bbox 是「创建边界框」的框选数据，应用里渲染成能拖框的画布。
              # 同样：认不出 bbox 的旧客户端按 widget 名兜底成 text，不会崩。
              "bbox": "bbox",
              # dynamic_group 是动态分组控件（LoadLoraModel.loras 这类可增删的行列表）：
              # 整组一个参数，应用里渲染成可增删行的列表；API 图里按 group.<i>.<字段> 平铺。
              # 认不出的旧客户端按 widget 名兜底成 text，不会崩。
              "dynamic_group": "dynamic_group"}


def _is_kapp(path: str) -> bool:
    return os.path.basename(path).lower().endswith(".kapp.json")


def _load_kapp(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict) or int(data.get("kedou_app") or 0) != 1:
        raise ValueError("不是 kapp 应用包（缺少 kedou_app: 1）")
    if not isinstance(data.get("graph"), dict) or not data["graph"]:
        raise ValueError("kapp 缺少 graph（API 格式工作流）")
    groups.validate(data)
    return data


def _kapp_param_item(entry: dict, object_info: dict) -> dict:
    """声明条目 -> 面板参数（与官方格式同形，多带 widget 字段）。"""
    node_id = str(entry.get("node") or "")
    input_name = str(entry.get("input") or "")
    widget = str(entry.get("widget") or "text")
    if widget not in _KAPP_WIDGETS:
        raise ValueError("未知 widget 类型：%s" % widget)
    ctype = str(entry.get("node_type") or "")
    spec = widget_spec(object_info, ctype, input_name)
    item = {
        "node": node_id,
        "input": input_name,
        "label": str(entry.get("label") or input_name),
        "kind": _KAPP_KIND.get(widget, "text"),
        "widget": widget,
        "default": entry.get("default"),
        "spec": spec,
        "node_type": ctype,
        "node_title": str(entry.get("node_title") or ""),
    }
    if widget == "number":
        for k in ("min", "max", "step"):
            if entry.get(k) is not None:
                item[k] = entry[k]
                item["spec"][k] = entry[k]
        if not item["spec"].get("type"):
            item["spec"]["type"] = "INT"
    if widget == "combo" and isinstance(entry.get("options"), list) and entry["options"]:
        item["spec"]["options"] = entry["options"]
    if widget == "text" and entry.get("multiline"):
        item["multiline"] = True
        item["spec"]["multiline"] = True
    if widget == "image":
        item["source"] = "canvas"          # 与官方格式同语义：默认取 PS 当前画布
        item["spec"].pop("options", None)
        item["spec"].pop("options_truncated", None)
    if widget == "prompt":
        # 用途是复合控件的一部分。kapp 里声明了 usage_options 就以声明为准（打包器本来就会写）：
        # 图像应用不该被迫列出「文生视频」这类自己用不上的用途。只有旧 kapp 没写时才从节点声明现场取。
        usage = str(entry.get("usage_input") or "")
        if usage:
            item["usage_input"] = usage
            uopts = entry.get("usage_options")
            if not (isinstance(uopts, list) and uopts):
                uspec = widget_spec(object_info, ctype, usage)
                uopts = uspec.get("options") if isinstance(uspec, dict) else None
            if isinstance(uopts, list) and uopts:
                item["usage_options"] = [str(x) for x in uopts if str(x)]
            if entry.get("usage_default") is not None:
                item["usage_default"] = entry.get("usage_default")
    if widget == "bbox":
        # 画布尺寸随声明走：应用里按同比例画框，像素坐标才对得上节点。
        # 声明里没写就退回节点自己 width/height 的默认值（旧包 / 手写参数）。
        for fld, src in (("canvas_w", "width"), ("canvas_h", "height")):
            v = entry.get(fld)
            if not isinstance(v, (int, float)):
                _d, cfg2 = _find_spec(object_info or {}, ctype, src)
                v = cfg2.get("default") if isinstance(cfg2, dict) else None
            if isinstance(v, (int, float)):
                item[fld] = v
        # 默认值在 API 图里是 {"__value__": [...]}（执行器把裸 list 当连线，见 _inject_values）。
        # 面板层不需要知道这层包装，拆成裸数组再给前端。
        _dv = item.get("default")
        if isinstance(_dv, dict) and "__value__" in _dv:
            item["default"] = _dv["__value__"]
    if widget == "dynamic_group":
        # 动态分组（LoadLoraModel.loras 这类）：整组是一个列表参数。
        # template = 每行的字段声明，min/max = 行数限制，default = 默认行数组（[{字段: 值}]）。
        item["template"] = [f for f in (entry.get("template") or [])
                            if isinstance(f, dict) and f.get("id")]
        for k in ("min", "max"):
            if isinstance(entry.get(k), (int, float)) and not isinstance(entry.get(k), bool):
                item[k] = int(entry[k])
        _dv = item.get("default")
        if isinstance(_dv, dict) and "__value__" in _dv:
            item["default"] = _dv["__value__"]
        if not isinstance(item.get("default"), list):
            item["default"] = []
        item["spec"] = {"type": "DYNAMIC_GROUP"}
    if input_name in NOISE_INPUTS:
        item["hidden"] = True              # 管道参数，面板不显示
    return item


def build_kapp_spec(path: str, object_info: dict = None) -> dict:
    """kapp 的面板规格：参数完全按声明来，不推断。"""
    data = _load_kapp(path)
    graph = data["graph"]
    saved = _load_app_state(path)                    # sidecar 保存值覆盖声明里的 default
    if object_info is None and compat.NODE_MAP:
        object_info = build_object_info(sorted({str(v.get("class_type")) for v in graph.values()}))
    params = groups.spec_items(data, saved)
    for entry in (data.get("params") or []):
        if not isinstance(entry, dict):
            continue
        try:
            item = _kapp_param_item(entry, object_info)
        except ValueError as exc:
            raise ValueError("%s（参数 node=%s input=%s）"
                             % (exc, entry.get("node"), entry.get("input")))
        _sk = "%s:%s" % (entry.get("node"), entry.get("input"))
        if _sk in saved:
            item["default"] = saved[_sk]
        if item.get("usage_input"):
            _uk = "%s:%s" % (entry.get("node"), item["usage_input"])
            if _uk in saved:
                item["usage_default"] = saved[_uk]
        params.append(item)

    # 标签去重：与官方格式同一套兜底
    dup = {}
    for p in params:
        if not p.get("hidden"):
            dup[p["label"]] = dup.get(p["label"], 0) + 1
    seq = {}
    for p in params:
        if p.get("hidden"):
            continue
        if dup[p["label"]] > 1:
            seq[p["label"]] = seq.get(p["label"], 0) + 1
            p["label"] = "%s %d" % (p["label"], seq[p["label"]])

    tally = {}
    for p in params:
        if p.get("hidden"):
            continue
        tally[p["kind"]] = tally.get(p["kind"], 0) + 1
    desc = str(data.get("desc") or "").strip() or \
        " · ".join("%d 个%s" % (v, KIND_CN.get(k, k)) for k, v in tally.items()) or "无可调参数"

    stem = paths._stem(os.path.basename(path))
    return {
        "id": stem,
        "name": str(data.get("name") or stem),
        "desc": desc,
        "path": paths._rel(path),
        "params": params,
        "outputs": [str(x) for x in (data.get("outputs") or [])],
        "param_count": sum(1 for p in params if not p.get("hidden")),
        "node_count": len(graph),
        "has_image_input": any(p["kind"] == "image" for p in params),
        "has_subgraph": False,
        "linear_mode": False,
        "format": "kapp",
        "filename": os.path.basename(path),
        "unknown_types": _unknown_types([v.get("class_type") for v in graph.values()]),
    }


def _build_graph_kapp(path: str, values: dict, object_info: dict) -> dict:
    """kapp 取图：注入参数后按分组开关裁剪和重接 API 图。"""
    data = _load_kapp(path)
    graph = copy.deepcopy(data["graph"])
    ordinary, switches, failures = groups.split_values(data, values)
    applied, skipped, failed = _inject_values(graph, ordinary)
    failed.extend(failures)
    applied.extend(switches)
    disabled = groups.disabled_nodes(data, switches)
    if not failed and disabled:
        try:
            graph = groups.rewrite(graph, data["group_nodes"], disabled)
        except ValueError as error:
            return {"ok": False, "error": str(error)}
        if not graph:
            return {"ok": False, "error": "分组全部关闭后没有可执行节点，请至少打开一个分组"}
        for key in list(applied):
            if str(key).rpartition(":")[0] in disabled:
                applied.remove(key)
                skipped.append({"key": key, "why": "节点所在分组已关闭"})
    return {
        "ok": not failed,
        "disabled_nodes": list(disabled),
        "graph": graph,
        "node_count": len(graph),
        "applied": applied,
        "skipped": skipped,
        "failed": failed,
        "float_notes": [],
        "unknown_types": _unknown_types([v.get("class_type") for v in graph.values()]),
        "path": paths._rel(path),
    }


def _named_values(node: dict) -> dict:
    """真机 1.55+ 会把控件值同时写成 name->value（node["widgets_values_named"]）。

    有它就优先用：widgets_values 是按位置对位的，节点升级、动态控件、自绘 DOM 控件
    一错位，默认值就张冠李戴（官方应用里 TextGenerate 的 thinking 会读到采样模式的 "on"）。
    老工作流没有这个字段，就照旧按声明顺序取下标。
    """
    named = node.get("widgets_values_named")
    return named if isinstance(named, dict) and named else {}


def build_spec(path: str, object_info: dict = None) -> dict:
    """读一个应用文件，产出面板要用的规格。object_info 省略时自动从节点注册表取。"""
    if os.path.basename(path).lower().endswith(".kapp.json"):
        return build_kapp_spec(path, object_info)
    with open(path, "r", encoding="utf-8") as f:
        wf = json.load(f)
    saved = _load_app_state(path)                    # 面板保存值（sidecar）覆盖工作流默认值

    nodes = wf.get("nodes") or []
    by_id = {str(n.get("id")): n for n in nodes}
    meta = wf.get("extra") or {}
    ld = meta.get("linearData") or {}
    if object_info is None and compat.NODE_MAP:
        object_info = build_object_info(sorted({str(n.get("type")) for n in nodes}))

    # 应用名 = 文件名去掉 .app.json / .json 后缀（ComfyUI 的「应用」列表也是按文件名显示的）
    stem = paths._stem(os.path.basename(path))
    app_id = stem

    params = []
    for entry in (ld.get("inputs") or []):
        if not isinstance(entry, (list, tuple)) or len(entry) < 2:
            continue
        # 规范形里第二个元素是显示名，控件名在 ref 字符串里；旧式则在第二个元素
        node_id, ref_name, stored_label = _ref_parts(entry)
        node = by_id.get(str(node_id))
        if node is None:
            continue
        node_type = str(node.get("type") or "")
        widget = _panel_widget(node_type, ref_name)      # 把手 -> 真正的数据控件
        named = _named_values(node)
        if widget in named:
            default = named[widget]
        elif ref_name in named:
            default = named[ref_name]
        else:
            # 老工作流兜底：默认值必须按控件在 widgets_values 里的真实下标取；
            # wv[0] 会把 seed 当成 steps
            wv = _widget_values(node)
            _vi = _widget_index(object_info, node_type, widget) if object_info else None
            default = (wv[_vi] if (_vi is not None and _vi < len(wv))
                       else (wv[0] if len(wv) == 1 else None))
        _sk = "%s:%s" % (node_id, widget)
        if _sk in saved:
            default = saved[_sk]
        # 自绘把手先按种类定位（图像/提示词），其余按声明与默认值推断
        kind = DOM_HANDLE_KIND.get(ref_name) or _kind_of(node, widget, default)
        label = _clean_label(node, widget)
        # 存下来的是人写的显示名（本插件打包时写的、或 App Builder 里改的）就用它；
        # 和控件名/把手名相同说明只是默认值，不算信息，继续用节点自己的标题
        if stored_label and stored_label not in (widget, ref_name):
            label = stored_label
        item = {
            "node": str(node_id),
            "input": widget,                    # 面板回写用的真实控件名（不是 DOM 把手）
            "label": label,
            "kind": kind,
            "default": default,
            "spec": widget_spec(object_info, node_type, widget),
            "node_type": node_type,
            "node_title": (node.get("title") or "").strip(),
        }
        if len(entry) > 2 and isinstance(entry[2], dict):
            description = str(entry[2].get("description") or "").strip()
            if description:
                item["desc"] = description
            if "height" in entry[2]:
                item["height"] = entry[2]["height"]
        if ref_name != widget:
            # 写回官方 .app.json 时要用的把手名；面板不需要它，但别丢信息
            item["app_widget"] = ref_name
        if kind == "image":
            item["source"] = "canvas"          # 默认取 PS 当前画布（见设计文档）
            item["spec"].pop("options", None)  # 图像输入由 PS 供给，不需要候选文件名列表
            item["spec"].pop("options_truncated", None)
        if widget in NOISE_INPUTS:
            item["hidden"] = True              # 管道参数，面板不显示
        params.append(item)

    # 标签去重：多个字段同名时自动加序号，免得面板上出现一排一模一样的输入框。
    # （在 ComfyUI 中为节点起有意义的名称可从根本上避免；此处为兜底）
    dup = {}
    for p in params:
        if not p.get("hidden"):
            dup[p["label"]] = dup.get(p["label"], 0) + 1
    seq = {}
    for p in params:
        if p.get("hidden"):
            continue
        base_label = p["label"]
        if dup[base_label] > 1:
            seq[base_label] = seq.get(base_label, 0) + 1
            p["label"] = "%s %d" % (base_label, seq[base_label])

    # 面向人的一句话概述
    tally = {}
    for p in params:
        if p.get("hidden"):
            continue
        tally[p["kind"]] = tally.get(p["kind"], 0) + 1
    desc = " · ".join("%d 个%s" % (v, KIND_CN.get(k, k)) for k, v in tally.items()) \
        or "无可调参数"

    return {
        "id": app_id,
        "name": stem,
        "desc": desc,
        "path": paths._rel(path),
        "params": params,
        "outputs": [str(x) for x in (ld.get("outputs") or [])],
        "param_count": sum(1 for p in params if not p.get("hidden")),
        "node_count": len(nodes),
        "has_image_input": any(p["kind"] == "image" for p in params),
        "has_subgraph": bool((wf.get("definitions") or {}).get("subgraphs")),
        "linear_mode": bool(meta.get("linearMode")),
        "format": "official",                # 与 list_apps 的 fmt 保持一致（get_app 也带）
        "filename": os.path.basename(path),
        "unknown_types": _unknown_in_ui(wf),     # 本机没装的节点：面板载入时就提示，不等运行失败
    }


def list_apps() -> list:
    apps = []
    for p in find_app_files():
        fname = os.path.basename(p)
        fmt = "kapp" if fname.lower().endswith(".kapp.json") else "official"
        try:
            spec = build_spec(p)
        except Exception as e:                       # noqa: BLE001
            # 不静默吞掉：把错误带出去，方便排查
            apps.append({"id": fname, "name": fname, "desc": "", "param_count": 0,
                         "node_count": 0, "has_image_input": False,
                         "has_video_input": False, "has_audio_input": False,
                         "has_av_input": False,
                         "linear_mode": False, "filename": fname, "format": fmt,
                         "error": "%s: %s" % (type(e).__name__, e)})
            continue
        item = {k: spec[k] for k in
                ("id", "name", "desc", "param_count", "node_count",
                 "has_image_input", "linear_mode", "filename")}
        visible = [p for p in spec.get("params", []) if not p.get("hidden")]
        item["has_video_input"] = any(p.get("widget") == "video" or p.get("kind") == "video"
                                      for p in visible)
        item["has_audio_input"] = any(p.get("widget") == "audio" or p.get("kind") == "audio"
                                      for p in visible)
        item["has_av_input"] = any(p.get("widget") == "kedou_av" or p.get("kind") == "av"
                                   for p in visible)
        item["format"] = fmt
        apps.append(item)
    return apps


def _wf_rel(p: str) -> str:
    """打包面板的 target / source 口径 —— 统一走 paths.pack_rel。

    * 应用归档目录里的包 → ``kedou_apps/<名>.kapp.json``
    * 工作流目录里的老包 → ``修图/<名>.kapp.json``

    不能用 paths._rel()（那是相对 ComfyUI 根）：用户目录被 --user-directory 指到
    别处时两者对不上，前端拿它去回写或删除会落空。
    """
    return paths.pack_rel(p)


def list_kapps() -> list:
    """打包面板的「已打包的应用」列表：只读 kapp 头信息，不解析参数规格。"""
    out = []
    for p in find_app_files():
        if not p.lower().endswith(".kapp.json"):
            continue
        try:
            data = _load_kapp(p)
        except Exception as e:                       # noqa: BLE001
            out.append({"id": paths._stem(os.path.basename(p)), "name": os.path.basename(p),
                        "file": paths._rel(p), "target": _wf_rel(p), "desc": "",
                        "param_count": 0, "node_count": 0,
                        "error": "%s: %s" % (type(e).__name__, e)})
            continue
        stem = paths._stem(os.path.basename(p))
        out.append({
            "id": stem,
            "name": str(data.get("name") or stem),
            "file": paths._rel(p),                   # 展示用（相对 ComfyUI 根）
            "target": _wf_rel(p),                    # 回写 / 删除用（相对工作流目录）
            "desc": str(data.get("desc") or ""),
            "param_count": len(data.get("params") or []),
            "node_count": len(data.get("graph") or {}),
            # source 是打包时记下的源工作流（相对工作流目录）；老包没有，前端把按钮置灰。
            "source": str(data.get("source") or ""),
        })
    out.sort(key=lambda x: str(x.get("name") or "").lower())
    return out


def _find_app_path(app_id: str):
    """按 id（去后缀的文件名）或完整文件名找应用；先精确匹配，再大小写不敏感兜底。"""
    files = find_app_files()
    want = str(app_id or "")
    for p in files:
        base = os.path.basename(p)
        if paths._stem(base) == want or base == want:
            return p
    low = want.lower()
    if low:
        for p in files:
            base = os.path.basename(p)
            if paths._stem(base).lower() == low or base.lower() == low:
                return p
    return None


def get_app(app_id: str, object_info: dict = None):
    if not paths._safe_id(app_id):
        return None
    p = _find_app_path(app_id)
    if p is None:
        return None
    return build_spec(p, object_info)


def update_values(app_id: str, values: dict, object_info: dict = None) -> dict:
    with state._STATE_LOCK:
        return _update_values_locked(app_id, values, object_info)


def _update_values_locked(app_id: str, values: dict, object_info: dict = None) -> dict:
    """把 {"<节点id>:<控件名>": 值} 持久化到 sidecar 状态文件。

    工作流文件保持只读；这里仍会按 UI/kapp 结构校验节点、输入是否存在、是否连线，
    只把校验通过的值写入 user/default/kedou_app_state/<hash>.json。
    build_spec / build_graph 会自动叠加 sidecar 值，请求里显式传的值优先级更高。
    """
    path = _find_path(app_id)
    if path is None:
        return {"ok": False, "error": "app not found: %s" % app_id}
    try:
        with open(path, "rb") as f:
            original = f.read()
        wf = json.loads(original.decode("utf-8-sig"))
    except Exception as e:                           # noqa: BLE001
        return {"ok": False, "error": "读取工作流失败：%s: %s" % (type(e).__name__, e)}
    if not isinstance(wf, dict):
        return {"ok": False, "error": "工作流文件不是 JSON 对象"}

    changed, failed = [], []
    changed_values = {}
    graph = wf.get("graph")
    is_kapp = isinstance(graph, dict) and not isinstance(wf.get("nodes"), list)

    if is_kapp:
        try:
            groups.validate(wf)
        except ValueError as error:
            return {"ok": False, "error": str(error)}
        values, switches, group_failures = groups.split_values(wf, values)
        changed.extend(switches)
        changed_values.update(switches)
        failed.extend(group_failures)
        # kapp（首推格式）：参数值直接住在 API 图的 inputs 里。
        # 旧版只认 nodes，导致 kapp 的每一次回写都报 no such node。
        params_by_key = {}
        for p in (wf.get("params") or []):
            if isinstance(p, dict):
                params_by_key[(str(p.get("node")), str(p.get("input")))] = p
        for key, val in (values or {}).items():
            nid, _, widget = str(key).rpartition(":")
            node = graph.get(str(nid))
            if not isinstance(node, dict):
                failed.append({"key": key, "why": "no such node"})
                continue
            inputs = node.get("inputs")
            if not isinstance(inputs, dict):
                failed.append({"key": key, "why": "input 不存在"})
                continue
            p = params_by_key.get((str(nid), widget))
            if widget not in inputs and (p is None or p.get("widget") == "dynamic_group"
                                         or _dynamic_group_prefix_keys(inputs, widget)):
                # 动态分组：input 是组名，图里是平铺子键；按行数组重写
                if not _dynamic_group_prefix_keys(inputs, widget) and p is None:
                    failed.append({"key": key, "why": "input 不存在"})
                    continue
                ok, why = _dynamic_group_rewrite(inputs, widget, val)
                if not ok:
                    failed.append({"key": key, "why": why})
                    continue
                if p is not None:
                    p["default"] = val
                changed.append(key)
                changed_values[key] = val
                continue
            if widget not in inputs:
                failed.append({"key": key, "why": "input 不存在"})
                continue
            cur = inputs.get(widget)
            if (isinstance(cur, (list, tuple)) and len(cur) == 2
                    and isinstance(cur[0], (str, int)) and not isinstance(cur[0], bool)):
                failed.append({"key": key, "why": "该输入是连线，不能作为可调参数回写"})
                continue
            inputs[widget] = val
            p = params_by_key.get((str(nid), widget))
            if p is not None:
                p["default"] = val
            changed.append(key)
            changed_values[key] = val
    else:
        nodes = wf.get("nodes") or []
        by_id = {str(n.get("id")): n for n in nodes if isinstance(n, dict)}
        if object_info is None and compat.NODE_MAP:
            object_info = build_object_info(
                sorted({str(n.get("type")) for n in nodes if isinstance(n, dict)}))

        for key, val in (values or {}).items():
            nid, _, widget = str(key).rpartition(":")
            node = by_id.get(str(nid))
            if node is None:
                failed.append({"key": key, "why": "no such node"})
                continue
            ntype = str(node.get("type") or "")
            idx = _widget_index(object_info, ntype, widget) if object_info else None
            wv = node.get("widgets_values")
            named = node.get("widgets_values_named")
            wrote = False

            # 新版前端可能同时写 widgets_values_named；有就一起更新
            if isinstance(named, dict) and widget in named:
                named[widget] = val
                wrote = True

            if isinstance(wv, dict):
                # 关键：绝不能把整个 dict 替换成 [val]（会把其它控件全清空）
                if widget in wv or idx is not None:
                    wv[widget] = val
                    wrote = True
            elif isinstance(wv, list):
                if idx is None and len(wv) == 1:
                    idx = 0
                if idx is not None:
                    while len(wv) <= idx:
                        wv.append(None)
                    wv[idx] = val
                    wrote = True
            elif wv is None and idx is not None:
                arr = [None] * (idx + 1)
                arr[idx] = val
                node["widgets_values"] = arr
                wrote = True

            if wrote:
                changed.append(key)
                changed_values[key] = val
            else:
                failed.append({"key": key, "why": "cannot locate widget index"})

    state_file = ""
    if changed_values:
        try:
            # 方案 B：工作流文件保持只读，面板值存同名 sidecar。
            # 好处：不产生 .bak、不制造工作流 diff、不会和多端同步/编辑器互相覆盖。
            state_file = _save_app_state(path, changed_values)
        except Exception as e:                       # noqa: BLE001
            return {"ok": False, "error": "状态写入失败：%s: %s" % (type(e).__name__, e),
                    "changed": [], "failed": failed, "path": paths._rel(path)}

    return {"ok": not failed, "changed": changed, "failed": failed, "path": paths._rel(path),
            "persisted": "sidecar",
            "state": paths._rel(state_file) if state_file else ""}

def _find_path(app_id: str):
    return _find_app_path(app_id)

# ------------------------------------------------- 出图：应用 -> 可提交的 API 图
# 分工原则（保持桥接极薄）：
#   桥接只做需要 ComfyUI 内部知识的事 —— 应用发现、参数翻译、界面格式转 API 格式。
#   上传 / 提交 / 取结果全部走 ComfyUI 原生接口，桥接不重复实现：
#     POST /upload/image (multipart, subfolder=ps_upload, overwrite=true)
#     POST /prompt       API 图
#     GET  /history/{id} GET /view

_CONVERTER = None


def _load_converter():
    """按文件路径加载插件根目录的 ui_to_api.py（不依赖 sys.path，也不怕重名）。"""
    global _CONVERTER
    if _CONVERTER is not None:
        return _CONVERTER
    p = os.path.join(paths.PLUGIN_DIR, "ui_to_api.py")
    if not os.path.exists(p):
        return None
    try:
        import importlib.util                      # noqa: PLC0415
        spec = importlib.util.spec_from_file_location("ui_to_api", p)
        m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(m)
        _CONVERTER = m
        return m
    except Exception:                              # noqa: BLE001
        return None


def _dynamic_group_prefix_keys(inputs: dict, group: str) -> list:
    """节点 inputs 里属于动态分组 group 的平铺键（group.<i>.<字段>）。"""
    pre = group + "."
    out = []
    for k in inputs:
        if not isinstance(k, str) or not k.startswith(pre):
            continue
        idx, sep, fid = k[len(pre):].partition(".")
        if sep and idx.isdigit() and fid:
            out.append(k)
    return out


def _dynamic_group_rewrite(inputs: dict, group: str, rows) -> tuple:
    """把动态分组行数组重写成平铺输入：先删旧的 group.<i>.<字段>，再按新行写。

    返回 (ok, why)。字段值必须是标量（str/int/float/bool）—— 嵌套 list 会被执行器当连线。
    """
    if not isinstance(rows, list):
        return False, "动态分组的值必须是行数组"
    for i, row in enumerate(rows):
        if not isinstance(row, dict):
            return False, "动态分组第 %d 行不是对象" % (i + 1)
        for f, v in row.items():
            if not isinstance(f, str) or not f or "." in f:
                return False, "动态分组字段名非法：%r" % (f,)
            if v is not None and not isinstance(v, (str, int, float, bool)):
                return False, "动态分组字段 %s 的值不是标量" % f
    for k in _dynamic_group_prefix_keys(inputs, group):
        del inputs[k]
    for i, row in enumerate(rows):
        for f, v in row.items():
            inputs["%s.%d.%s" % (group, i, f)] = v
    return True, ""


def _inject_values(graph: dict, values: dict):
    """把面板值注入 API 图（官方格式与 kapp 共用）。

    连线保护：目标输入当前值是 [节点id, 槽号] 二元组 = 连线，跳过并报告；
    动态分组（input = 组名，图里是 group.<i>.<字段> 平铺键）按行数组重写；
    节点不在图 / 没有该输入名 = failed。绝不静默。
    """
    applied, skipped, failed = [], [], []
    for key, val in (values or {}).items():
        nid, _, widget = str(key).rpartition(":")
        node = graph.get(str(nid))
        if node is None:
            failed.append({"key": key, "why": "节点不在可执行图中（可能被静音/未安装）"})
            continue
        inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
        cur = inputs.get(widget, "__MISSING__")
        if cur == "__MISSING__":
            # 动态分组：input 是组名（如 loras），图里没有同名键，只有平铺的子键
            if _dynamic_group_prefix_keys(inputs, widget):
                ok, why = _dynamic_group_rewrite(inputs, widget, val)
                if ok:
                    applied.append(key)
                else:
                    failed.append({"key": key, "why": why})
                continue
            failed.append({"key": key, "why": "该节点没有这个输入名"})
            continue
        if (isinstance(cur, list) and len(cur) == 2 and isinstance(cur[0], str)):
            skipped.append({"key": key, "why": "该输入是连线，不能直接赋值"})
            continue
        # 列表值必须包一层 __value__：ComfyUI 执行器（execution.py 的输入校验）把
        # **任何 list 都当成节点连线** —— 期望 [节点id, 槽号]，长度不是 2 直接报
        # bad_linked_input，长度正好是 2 还会去 prompt[val[0]] 里查节点然后崩。
        # 前端 graphToPrompt() 对数组型控件包这一层就是这个原因，不是可选的格式糖。
        # 边界框（editor_state）的默认值就是这样存进 kapp 的。
        if isinstance(val, list):
            val = {"__value__": val}
        inputs[widget] = val
        applied.append(key)
    return applied, skipped, failed


_GRAPH_CACHE = {}
_GRAPH_CACHE_MAX = 64


def _registry_stamp():
    """节点注册表指纹：节点增删（含自定义节点加载）后使转换缓存失效。"""
    try:
        return (id(compat.NODE_MAP), len(compat.NODE_MAP))
    except Exception:                                  # noqa: BLE001
        return (0, 0)


def _cache_get_ui(path: str, object_info):
    """命中返回 (entry, stat)；未命中返回 (None, stat)。显式传 object_info 时不走缓存。"""
    try:
        st = os.stat(path)
    except OSError:
        return None, None
    if object_info is not None:
        return None, st
    key = (st.st_mtime_ns, st.st_size, _registry_stamp())
    hit = _GRAPH_CACHE.get(path)
    if hit is not None and hit[0] == key:
        return hit, st
    return None, st


def _cache_put_ui(path: str, st, graph: dict, notes: list, unknown: dict) -> None:
    key = (st.st_mtime_ns, st.st_size, _registry_stamp())
    if len(_GRAPH_CACHE) >= _GRAPH_CACHE_MAX:
        _GRAPH_CACHE.pop(next(iter(_GRAPH_CACHE)), None)     # 简单 FIFO，够用
    # 缓存不可变底图；每次请求深拷贝后再注值，避免上一次的值污染下一次
    _GRAPH_CACHE[path] = (key, copy.deepcopy(graph), notes, unknown)


def _build_graph_ui(path: str, values: dict, object_info: dict = None) -> dict:
    """UI 格式应用：转换结果按文件/注册表缓存，运行期只深拷贝 + 注值。"""
    conv = _load_converter()
    if conv is None:
        return {"ok": False, "error": "插件目录里缺少 ui_to_api.py"}
    hit, st = _cache_get_ui(path, object_info)
    cache_state = "off"
    if hit is not None:
        _, base_graph, notes, unknown = hit
        graph = copy.deepcopy(base_graph)
        cache_state = "hit"
    else:
        try:
            with open(path, "r", encoding="utf-8") as f:
                wf = json.load(f)
        except Exception as e:                         # noqa: BLE001
            return {"ok": False, "error": "读取工作流失败：%s: %s"
                                         % (type(e).__name__, e)}
        nodes = wf.get("nodes") or []
        oi = object_info
        if oi is None and compat.NODE_MAP:
            oi = build_object_info(sorted({str(n.get("type")) for n in nodes}))
        graph, notes = conv.convert_ex(wf, oi or {})
        unknown = _unknown_in_ui(wf)
        if object_info is None:
            cache_state = "miss"
            try:
                st2 = os.stat(path)
                if st is not None and (st2.st_mtime_ns, st2.st_size) == (st.st_mtime_ns, st.st_size):
                    _cache_put_ui(path, st2, graph, notes, unknown)
            except OSError:
                pass

    applied, skipped, failed = _inject_values(graph, values)
    return {
        "ok": not failed,
        "graph": graph,
        "node_count": len(graph),
        "applied": applied,
        "skipped": skipped,
        "failed": failed,
        "float_notes": notes,                       # 子图展开说明
        "unknown_types": unknown,                   # 疑似未安装的节点
        "path": paths._rel(path),
        "cache": cache_state,
    }


def build_graph(app_id: str, values: dict = None, object_info: dict = None) -> dict:
    """
    把应用转成可直接 POST /prompt 的 API 图，并注入面板值。
    values 形如 {"33:prompt": "文本", "119:value": 2, "114:image": "ps_upload/x.png"}。
    持久化值从 sidecar 读取，请求里的 values 优先。
    """
    path = _find_path(app_id)
    if path is None:
        return {"ok": False, "error": "app not found: %s" % app_id}
    merged = _load_app_state(path)
    if values:
        merged.update(values)
    if _is_kapp(path):
        return _build_graph_kapp(path, merged, object_info)
    return _build_graph_ui(path, merged, object_info)
