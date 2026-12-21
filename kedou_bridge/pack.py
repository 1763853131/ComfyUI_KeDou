# -*- coding: utf-8 -*-
"""应用打包：候选清单、UI→API 打包、kapp 校验与落盘。"""

import hashlib
import json
import os
import re
import shutil
import tempfile
import threading
import time
import urllib.parse
import uuid

from . import apps, compat, groups, paths, state
from .common import (DOM_HANDLES, _clean_label, _dom_handle, _panel_widget, _ref_parts,
                     _widget_values)
from .registry import (build_object_info, widget_spec, _ctl_after_gen,
                       _declared_widgets, _find_spec, _widget_index,
                       dynamic_group_spec, dynamic_group_rows)
from .state import _load_app_state, _state_path


_PACK_WRITE_LOCK = threading.Lock()


def _archive_workflow_path(out_path):
    stem = paths._stem(os.path.basename(out_path))
    if paths._under(paths.APPS_DIR, out_path):
        filename = stem + ".json"
    else:
        rel = os.path.relpath(out_path, paths.WORKFLOW_DIR).replace("\\", "/")
        digest = hashlib.sha1(rel.encode("utf-8")).hexdigest()[:8]
        filename = "%s__%s.json" % (stem, digest)
    return os.path.join(paths.APPS_DIR, filename)


def _write_kapp_files(out_path, kapp, workflow=None, workflow_path=None):
    if not (paths._under(paths.APPS_DIR, out_path)
            or paths._under(paths.WORKFLOW_DIR, out_path)):
        raise ValueError("应用包路径越出允许目录")
    wf_path = None
    if workflow is not None:
        wf_path = workflow_path or _archive_workflow_path(out_path)
        if not paths._under(paths.APPS_DIR, wf_path):
            raise ValueError("工作流副本路径越出应用归档目录")

    with _PACK_WRITE_LOCK:
        staged = []
        backup = None
        workflow_written = False
        try:
            entries = [(wf_path, workflow, 2)] if wf_path else []
            entries.append((out_path, kapp, 1))
            for target, data, indent in entries:
                directory = os.path.dirname(target)
                os.makedirs(directory, exist_ok=True)
                fd, tmp = tempfile.mkstemp(dir=directory, prefix=".kedou-pack-", suffix=".tmp")
                staged.append((tmp, target))
                with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
                    json.dump(data, f, ensure_ascii=False, indent=indent)
                    f.write("\n")
            if wf_path and os.path.exists(wf_path):
                fd, backup = tempfile.mkstemp(
                    dir=os.path.dirname(wf_path), prefix=".kedou-pack-", suffix=".bak")
                os.close(fd)
                shutil.copy2(wf_path, backup)
            # 包最后替换；失败时用预先备好的原文件回滚，不依赖再次分配磁盘空间。
            for tmp, target in staged:
                os.replace(tmp, target)
                if target == wf_path:
                    workflow_written = True
        except Exception as error:
            if workflow_written:
                try:
                    if backup is not None:
                        os.replace(backup, wf_path)
                    else:
                        os.remove(wf_path)
                except OSError as rollback_error:
                    recovery = backup or wf_path
                    backup = None
                    raise OSError("%s；工作流回滚失败：%s；恢复文件保留在：%s"
                                  % (error, rollback_error, recovery)) from error
            raise
        finally:
            for leftover in [tmp for tmp, _target in staged] + ([backup] if backup else []):
                try:
                    os.remove(leftover)
                except FileNotFoundError:
                    pass
                except OSError as error:
                    print("[KeDou] 打包临时文件清理失败：%s（%s）" % (leftover, error))


def _find_workflow_file(name: str):
    """按文件名或 stem 找工作流（打包的 source）。

    两个根都找：工作流目录 + 应用归档目录（打包后副本就存在那儿，从面板「切回工作流」
    打开的正是它，再打包时还得能按名字找回它）。
    """
    raw = str(name or "").strip().replace("\\", "/")
    if raw and not raw.startswith("/") and not re.match(r"^[A-Za-z]:", raw):
        if raw.startswith(paths.APPS_PREFIX):
            base, rest = paths.APPS_DIR, raw[len(paths.APPS_PREFIX):]
        else:
            base, rest = paths.WORKFLOW_DIR, raw
        parts = [part for part in rest.split("/") if part and part != "."]
        if parts and not any(part == ".." for part in parts):
            exact = os.path.join(base, *parts)
            if (paths._under(base, exact) and os.path.isfile(exact)
                    and not exact.lower().endswith((".kapp.json", ".app.json"))):
                return exact
    want = os.path.basename(raw)
    if not want or not paths._safe_id(want):
        return None
    roots = [r for r in (paths.WORKFLOW_DIR, paths.APPS_DIR) if os.path.isdir(r)]
    # 先按完整文件名精确命中。应用归档里 `x.json` 与 `x.kapp.json` 的 stem 都是 x，
    # 靠 stem 猜会随机拿到 kapp —— 那就是「拿应用包当工作流」的死循环。
    for root in roots:
        for r, _dirs, files in os.walk(root):
            if want in files:
                return os.path.join(r, want)
    stem = paths._stem(want).lower()
    for root in roots:
        for r, _dirs, files in os.walk(root):
            for fn in files:
                if fn.lower().endswith(".kapp.json"):
                    continue
                if paths._stem(fn).lower() == stem:
                    return os.path.join(r, fn)
    return None


def _src_rel(p: str) -> str:
    """kapp 的 source 一律存「能反解回来的相对路径」。

    * 应用归档目录里的副本 → ``kedou_apps/<名>.json``
    * 工作流目录里的文件   → ``修图/x.json``（老口径）

    不存相对 ComfyUI 根（会变成 ../ComfyUI_xxx/...，换盘符/换机器就废），也不存绝对路径。
    """
    return paths.pack_rel(p)


def _resolve_workflow_rel(rel: str):
    """把 kapp 里的 source 解析成绝对路径。

    先认 ``kedou_apps/`` 前缀（应用归档），再按相对工作流目录精确命中（子目录里同名文件
    不会认错），老包 / 打包后改过名的最后退回按文件名扫一遍。
    """
    s = str(rel or "").strip().replace("\\", "/")
    if not s:
        return None
    if s.startswith(paths.APPS_PREFIX):
        p = os.path.normpath(os.path.join(paths.APPS_DIR, s[len(paths.APPS_PREFIX):]))
        if not paths._under(paths.APPS_DIR, p) or not os.path.isfile(p):
            return None
        # 应用包不是工作流：拿 .kapp.json 当源会把「切回工作流」变成一个死循环
        return None if p.lower().endswith(".kapp.json") else p
    p = os.path.normpath(os.path.join(paths.WORKFLOW_DIR, s))
    if paths._under(paths.WORKFLOW_DIR, p) and os.path.isfile(p):
        if not p.lower().endswith(".kapp.json"):
            return p
    hit = _find_workflow_file(s)
    if hit and hit.lower().endswith(".kapp.json"):
        return None
    return hit


def load_workflow_file(rel: str) -> dict:
    """GET /ps/pack/workflow —— 读工作流文件原文，给前端「切回对应工作流」用。

    只认工作流目录内的真实文件；返回的是 **UI 格式**（nodes + links），
    前端拿去直接喂 app.loadGraphData，不要在这里做任何转换。
    """
    p = _resolve_workflow_rel(rel)
    if p is None:
        return {"ok": False, "error": "找不到工作流文件：%s" % rel}
    try:
        with open(p, "r", encoding="utf-8") as f:
            wf = json.load(f)
    except Exception as e:                           # noqa: BLE001
        return {"ok": False, "error": "读取失败：%s" % e}
    if not isinstance(wf, dict) or not isinstance(wf.get("nodes"), list):
        return {"ok": False, "error": "不是 UI 格式工作流（缺 nodes）：%s" % rel}
    return {"ok": True, "file": paths._rel(p), "workflow": wf}


def _prompt_usage_of(class_type: str, name: str) -> str:
    """提示词主体输入 -> 同节点里承载「用途」的输入名（不是提示词主体则返回空串）。

    这是「提示词框」复合控件的唯一约定：打包时它俩合成一条参数，
    类别单独列出来没有意义（用途只用于词库筛选）。只认本家节点，
    与上面 KedouImageLoader / LoadImage 两处品牌特判同性质。
    """
    if class_type == "KedouPromptBox" and name == "prompt_state":
        return "usage"
    return ""


def _ui_widget_names(node: dict) -> list:
    """UI 工作流里声明为控件的输入名（含 frontend-only 节点）；socket 输入没有 widget 键。"""
    out = []
    for inp in (node.get("inputs") if isinstance(node, dict) else None) or []:
        if not isinstance(inp, dict):
            continue
        w = inp.get("widget") if isinstance(inp.get("widget"), dict) else None
        name = str((w or {}).get("name") or "")
        if name and name not in out:
            out.append(name)
    return out


# 「创建边界框」框选控件的内部标题：这些名字对人没有信息量，打包时换成「边界框」
_BBOX_INTERNAL_LABELS = ("编辑器状态", "边界框状态", "editor_state", "last_incoming", "editor state")

# 视频 / 音频素材控件的后缀表（打包时按 COMBO 的选项猜 widget，见 _media_kind_of_choices）
_VIDEO_EXTS = (".mp4", ".webm", ".mkv", ".mov", ".m4v", ".avi", ".ogv")
_AUDIO_EXTS = (".flac", ".wav", ".mp3", ".ogg", ".m4a", ".opus", ".aac")


def _media_kind_of_choices(cfg) -> str:
    """COMBO 的选项**全部**是视频/音频文件名时，返回 "video" / "audio"，否则空串。

    为什么要猜：视频/音频加载节点的控件在 object_info 里就是普通 COMBO，光看类型分不出来；
    但它的选项就是 input 目录里的文件名 —— 后缀是最硬的信号，比记住节点名靠谱
    （VHS 升版、原生改 schema、别人 fork 一个新加载节点，后缀都不会变）。
    ⚠️ 混着图片/视频的选项一律返回空串（宁可退化成普通下拉框，也不乱判）。
    """
    if not isinstance(cfg, dict):
        return ""
    ch = cfg.get("choices") or cfg.get("options")
    if not isinstance(ch, (list, tuple)) or not ch:
        return ""
    names = [str(x).lower() for x in ch if isinstance(x, str) and x]
    if not names:
        return ""
    if all(n.endswith(_VIDEO_EXTS) for n in names):
        return "video"
    if all(n.endswith(_AUDIO_EXTS) for n in names):
        return "audio"
    return ""


def _suggest_widget(object_info: dict, class_type: str, name: str, node: dict = None) -> str:
    """打包候选的建议 widget（按节点声明推断，仅几处品牌特判：本家节点）。
    自定义类型名不按名称推断：声明 cfg 里带 choices/options 选项列表的即为下拉 ——
    判为 text 会使应用中的下拉退化为输入框（ResolutionSelector 的 aspect_ratio 即如此）。"""
    if class_type == "KedouImageLoader" and name == "media_state":
        return "kedou_media"
    if class_type == "KedouAVLoader" and name == "media_state":
        return "kedou_av"
    if class_type == "LoadImage" and name == "image":
        return "image"
    # 视频 / 音频素材：品牌特判只列「名字和后缀对不上」的几处（VHS 的控件叫 video、
    # 原生的叫 file/audio），其余靠下面的后缀表兜底。
    if class_type == "VHS_LoadVideo" and name == "video":
        return "video"
    if class_type == "LoadVideo" and name == "file":
        return "video"
    # VHS_LoadAudio 升版后控件名叫 audio_file（旧版 audio）；两个都认。
    if class_type == "VHS_LoadAudio" and name in ("audio", "audio_file"):
        return "audio"
    if class_type == "LoadAudio" and name == "audio":
        return "audio"
    if _prompt_usage_of(class_type, name):
        return "prompt"
    decl, cfg = _find_spec(object_info, class_type, name)
    if isinstance(decl, str) and decl.startswith("COMFY_DYNAMICGROUP"):
        return "dynamic_group"
    if decl in ("INT", "FLOAT"):
        return "number"
    if decl == "BOOLEAN":
        return "toggle"
    if decl == "COMBO":
        # 选项全是 .mp4 / .flac 这类文件名的 → 素材控件（视频/音频），不是普通下拉
        return _media_kind_of_choices(cfg) or "combo"
    # ⚠️ 老式 INPUT_TYPES 的下拉声明是 `(选项列表, {})` —— `_find_spec` 取 spec[0] 拿到的是
    #    **列表本身**，不是字符串 "COMBO"。只认 `decl == "COMBO"` 的话这条分支在真机上永远进不去
    #    （视频/音频后缀推断等于没写），普通下拉也只能靠下面「退回 UI 工作流声明」兜底。
    if isinstance(decl, (list, tuple)):
        return _media_kind_of_choices({"choices": list(decl)}) or "combo"
    # 「创建边界框」那套框选控件（comfy_api 的 BOUNDING_BOX / BOUNDING_BOXES）。
    # 值是 [{x,y,width,height,metadata}]，既不是数字也不是文本：给独立类型 bbox，
    # 应用里渲染成能拖框的画布；认不出这个类型的老客户端会退回文本框，不会坏。
    if decl in ("BOUNDING_BOX", "BOUNDING_BOXES"):
        return "bbox"
    if isinstance(cfg, dict):
        ch = cfg.get("choices") or cfg.get("options")
        if isinstance(ch, (list, tuple)) and ch:
            return "combo"
    # 注册表里查不到（前端节点/子图）时，退回 UI 工作流里的输入声明
    for inp in (node.get("inputs") if isinstance(node, dict) else None) or []:
        if not isinstance(inp, dict) or str(inp.get("name") or "") != name:
            continue
        t = str(inp.get("type") or "").upper()
        if t in ("INT", "FLOAT"):
            return "number"
        if t == "BOOLEAN":
            return "toggle"
        if t == "COMBO":
            return "combo"
        if t in ("BOUNDING_BOX", "BOUNDING_BOXES"):
            return "bbox"
        if t == "STRING":
            return "text"
        break
    return "text"


def pack_candidates(source: str) -> dict:
    """GET /ps/pack/candidates —— 列出 UI 工作流里全部可暴露的控件候选。"""
    path = _find_workflow_file(source)
    if path is None:
        return {"ok": False, "error": "找不到工作流文件：%s" % source}
    with open(path, "r", encoding="utf-8") as f:
        wf = json.load(f)
    saved = _load_app_state(path)
    nodes = [n for n in (wf.get("nodes") or []) if int(n.get("mode", 0)) == 0]
    if not nodes:
        return {"ok": False, "error": "该文件不是 UI 格式工作流（没有 nodes）"}
    object_info = build_object_info(sorted({str(n.get("type")) for n in nodes})) if compat.NODE_MAP else {}
    out = []
    for node in nodes:
        ctype = str(node.get("type") or "")
        wv = _widget_values(node)
        names = _declared_widgets(object_info, ctype) or _ui_widget_names(node)
        # 动态分组（COMFY_DYNAMICGROUP_V3，如 LoadLoraModel.loras）：整组作为一个候选，
        # 不再把 loras.0.lora_name 这类行内字段逐个列出来。
        dgroups = {}
        info = (object_info or {}).get(ctype) or {}
        decl_in = info.get("input") or {}
        for sec in ("required", "optional"):
            for nm in (decl_in.get(sec) or {}):
                dg = dynamic_group_spec(object_info, ctype, nm)
                if dg:
                    dgroups[nm] = dg
        if dgroups:
            names = [nm for nm in names
                     if nm not in dgroups and not any(nm.startswith(g + ".") for g in dgroups)]
        # 被「提示词框」吸收的输入不再单独列为候选（否则应用里会出现两个用途下拉）
        absorbed = set()
        for nm in names:
            u = _prompt_usage_of(ctype, nm)
            if u:
                absorbed.add(u)
        vi = 0
        for name in names:
            default = wv[vi] if vi < len(wv) else None
            _sk = "%s:%s" % (node.get("id"), name)
            if _sk in saved:
                default = saved[_sk]
            vi += 1
            if _ctl_after_gen(object_info, ctype, name):
                vi += 1                     # control_after_generate 隐藏格
            if name in absorbed:
                continue
            # 「创建边界框」画布的内部状态：只是「上次从上游吃到什么」，露出来纯噪音
            if name == "last_incoming":
                continue
            widget = _suggest_widget(object_info, ctype, name, node)
            label = _clean_label(node, name)
            # 「创建边界框」的框选控件标题是内部名字（真机是「编辑器状态」），
            # 应用面板上换成类型名，否则用户看不出这个参数是让他画框的
            if widget == "bbox" and label.strip().lower() in _BBOX_INTERNAL_LABELS:
                label = "边界框"
            item = {
                "node": str(node.get("id")),
                "input": name,
                "label": label,
                "node_type": ctype,
                "widget": widget,
                "default": default,
            }
            if widget == "bbox":
                # 画布比例要跟节点一致：框是像素坐标，比例不同画出来的框到节点里就歪了
                for k in ("width", "height"):
                    if k not in names:
                        continue
                    v2 = _param_value(node, object_info, ctype, k, saved, str(node.get("id")))
                    if isinstance(v2, (int, float)):
                        item["canvas_w" if k == "width" else "canvas_h"] = v2
            usage = _prompt_usage_of(ctype, name)
            if usage:
                item["usage_input"] = usage
                uspec = widget_spec(object_info, ctype, usage)
                if isinstance(uspec.get("options"), list) and uspec["options"]:
                    item["usage_options"] = uspec["options"]
                uvi = _widget_index(object_info, ctype, usage)
                udef = wv[uvi] if (uvi is not None and uvi < len(wv)) else None
                _usk = "%s:%s" % (node.get("id"), usage)
                if _usk in saved:
                    udef = saved[_usk]
                item["usage_default"] = udef
            out.append(item)
        nid = str(node.get("id"))
        for gname, dg in dgroups.items():
            template = dg["template"]
            rows = dynamic_group_rows(node, gname, template)
            if not rows:
                rows = [{f["id"]: f.get("default") for f in template}
                        for _ in range(max(1, dg["min"]))]
            _sk = "%s:%s" % (nid, gname)
            if _sk in saved and isinstance(saved[_sk], list):
                rows = saved[_sk]
            out.append({
                "node": nid,
                "input": gname,
                "label": dg["group_name"] or gname,
                "node_type": ctype,
                "widget": "dynamic_group",
                "default": rows,
                "template": template,
                "min": dg["min"],
                "max": dg["max"],
            })
    return {"ok": True, "source": _src_rel(path), "candidates": out}


def _param_value(node, object_info, ctype, name, saved=None, nid=""):
    """控件当前值：优先 widgets_values_named（位置对位会错），退回按声明下标。"""
    named = node.get("widgets_values_named") if isinstance(node, dict) else None
    if isinstance(named, dict) and name in named:
        val = named[name]
    else:
        wv = _widget_values(node) if isinstance(node, dict) else []
        vi = _widget_index(object_info, ctype, name) if object_info else None
        val = wv[vi] if (vi is not None and vi < len(wv)) else None
    _sk = "%s:%s" % (nid, name)
    if saved and _sk in saved:
        val = saved[_sk]
    return val


def _build_kapp(wf, decls, name, desc, saved, object_info=None, source=""):
    """UI 工作流 + 参数声明 -> kapp 内容（不落盘）。

    pack_app（按文件打包）与 kapp_from_linear（按 App Builder 勾选打包）共用一套：
    同一张图、同一批声明，出来的包必须一模一样。

    source 记「这张包是从哪个工作流文件打出来的」（相对工作流目录）。
    它只服务于一件事：编辑已有应用时，面板能一键把画布切回那张工作流，
    让参数重新映射到真实的节点行。没有它就只能靠文件名猜。
    """
    conv = apps._load_converter()
    if conv is None:
        return {"ok": False, "error": "插件目录里缺少 ui_to_api.py"}
    nodes = wf.get("nodes") or []
    by_id = {str(n.get("id")): n for n in nodes}
    if object_info is None:
        object_info = (build_object_info(sorted({str(n.get("type")) for n in nodes}))
                       if compat.NODE_MAP else {})
    try:
        graph, _notes = conv.convert_ex(wf, object_info or {})
    except Exception as e:                       # noqa: BLE001
        return {"ok": False, "error": "UI→API 转换失败：%s: %s" % (type(e).__name__, e)}
    # 完整性校验（与 save_kapp 同一标准）：转换后的图 + 勾选参数一起验，坏包不落盘
    warns = []
    vinfo = object_info or build_object_info(sorted({str(v.get("class_type")) for v in graph.values()}))
    if vinfo:
        errs, warns = _kapp_validate(graph, decls, vinfo)
        if errs:
            head = errs[:8]
            more = "" if len(errs) <= 8 else "（另有 %d 个问题）" % (len(errs) - 8)
            return {"ok": False,
                    "error": "打包图完整性校验未通过，共 %d 个问题：%s%s"
                             % (len(errs), "；".join(head), more)}

    kparams = []
    for p in decls:
        node_id = str(p.get("node"))
        input_name = str(p.get("input"))
        widget = str(p.get("widget") or "text")
        node = by_id.get(node_id)
        ctype = str((node or {}).get("type") or "")
        dg_spec = dynamic_group_spec(object_info, ctype, input_name) if widget == "dynamic_group" else None
        dg_template = None
        if widget == "dynamic_group":
            dg_template = (dg_spec["template"] if dg_spec and dg_spec.get("template")
                           else (p.get("template") if isinstance(p.get("template"), list) else []))
            default = dynamic_group_rows(node, input_name, dg_template) if node else []
            _sk = "%s:%s" % (node_id, input_name)
            if _sk in saved and isinstance(saved[_sk], list):
                default = saved[_sk]
            elif not default and isinstance(p.get("default"), list):
                default = p["default"]
        else:
            default = _param_value(node, object_info, ctype, input_name, saved, node_id)
        if node:
            label = str(p.get("label") or (dg_spec["group_name"] if dg_spec else "")
                        or _clean_label(node, input_name))
        else:
            label = str(p.get("label") or (dg_spec["group_name"] if dg_spec else "") or input_name)
        if widget == "bbox" and label.strip().lower() in _BBOX_INTERNAL_LABELS:
            label = "边界框"
        spec = {"type": "DYNAMIC_GROUP"} if widget == "dynamic_group" else widget_spec(object_info, ctype, input_name)
        item = {
            "node": node_id,
            "input": input_name,
            "label": label,
            "widget": widget,
            "default": default,
            "node_type": ctype,
            "node_title": ((node.get("title") or "").strip() if node else ""),
        }
        description = str(p.get("desc") or p.get("description") or "").strip()
        if description:
            item["desc"] = description
        if "height" in p:
            item["height"] = p["height"]
        if widget == "number":
            item["min"] = spec.get("min")
            item["max"] = spec.get("max")
            item["step"] = spec.get("step")
        if widget == "combo":
            item["options"] = spec.get("options") or []
        if widget == "text" and spec.get("multiline"):
            item["multiline"] = True
        if widget == "bbox":
            # 画布尺寸：应用里画框按同比例，坐标才对得上节点。前端打包时已带上，
            # 这里只兜底（手写参数 / 旧面板没传时从节点上补）。
            for k, fld in (("width", "canvas_w"), ("height", "canvas_h")):
                v = p.get(fld)
                if not isinstance(v, (int, float)) and node:
                    v = _param_value(node, object_info, ctype, k, saved, node_id)
                if isinstance(v, (int, float)):
                    item[fld] = v
            # API 图里数组型控件值是 {"__value__": [...]}（执行器把裸 list 当连线）。
            # kapp 的 default 存裸数组，读的一方不用猜这层包装。
            _dv = item.get("default")
            if isinstance(_dv, dict) and "__value__" in _dv:
                item["default"] = _dv["__value__"]
        if widget == "prompt":
            usage = str(p.get("usage_input") or "")
            if not usage and node:
                # 手写参数的兜底：同节点声明了 usage 就吸收进来
                names = _declared_widgets(object_info, ctype)
                if "usage" in names:
                    usage = "usage"
            if usage and node:
                item["usage_input"] = usage
                item["usage_default"] = _param_value(node, object_info, ctype, usage, saved, node_id)
                uspec = widget_spec(object_info, ctype, usage)
                if isinstance(uspec.get("options"), list) and uspec["options"]:
                    item["usage_options"] = uspec["options"]
        if widget == "dynamic_group":
            item["template"] = dg_template or []
            for k in ("min", "max"):
                v = p.get(k)
                if not isinstance(v, (int, float)) or isinstance(v, bool):
                    v = dg_spec.get(k) if dg_spec else None
                if isinstance(v, (int, float)) and not isinstance(v, bool):
                    item[k] = int(v)
            if not isinstance(item.get("default"), list):
                item["default"] = []
        kparams.append(item)

    outputs = [nid for nid, node in graph.items()
               if "save" in str(node.get("class_type", "")).lower()]
    kapp = {
        "kedou_app": 1,
        "name": str(name),
        "desc": str(desc or ""),
        "graph": graph,
        "params": kparams,
        "outputs": outputs,
    }
    # source 只在知道时写：老包没有这个字段，前端会退回按文件名推断。
    if source:
        kapp["source"] = str(source)
    return {"ok": True, "kapp": kapp, "graph": graph, "params": kparams,
            "outputs": outputs, "warnings": warns}


def pack_app(source: str, params: list, name: str = None, desc: str = "") -> dict:
    """POST /ps/pack —— UI 工作流 + 勾选参数 -> 生成 <stem>.kapp.json（与 source 同目录）。"""
    path = _find_workflow_file(source)
    if path is None:
        return {"ok": False, "error": "找不到工作流文件：%s" % source}
    decls = []
    for p in (params or []):
        if not isinstance(p, dict):
            continue
        widget = str(p.get("widget") or "text")
        if widget not in apps._KAPP_WIDGETS:
            return {"ok": False, "error": "未知 widget 类型：%s" % widget}
        if not str(p.get("node") or "") or not str(p.get("input") or ""):
            return {"ok": False, "error": "参数缺少 node 或 input"}
        decls.append(p)
    if not decls:
        return {"ok": False, "error": "没有勾选任何参数"}
    with open(path, "r", encoding="utf-8") as f:
        wf = json.load(f)
    saved = _load_app_state(path)                    # 打包时也带上面板保存值
    # 应用名即文件名（用户 2026-10-26 要求：工作流副本和应用同名）。
    raw = str(name or "").strip()
    stem = paths._stem(raw) if raw else paths._stem(os.path.basename(path))
    if not stem or not paths._safe_id(stem):
        return {"ok": False, "error": "应用名含非法字符（不能含 / \\ .. 或 :）"}
    wf_path = os.path.join(paths.APPS_DIR, stem + ".json")
    built = _build_kapp(wf, decls, raw or stem, desc, saved,
                        source=_src_rel(wf_path))
    if not built["ok"]:
        return built
    out_path = os.path.join(paths.APPS_DIR, stem + ".kapp.json")
    try:
        _write_kapp_files(out_path, built["kapp"], wf, workflow_path=wf_path)
    except Exception as e:
        return {"ok": False, "error": "写入失败：%s" % e}
    return {"ok": True, "file": paths._rel(out_path), "param_count": len(built["params"]),
            "node_count": len(built["graph"]), "outputs": built["outputs"],
            "warnings": built["warnings"]}


def kapp_from_linear(name, workflow, desc: str = "", target: str = None,
                     object_info: dict = None, source: str = "") -> dict:
    """App Builder 的勾选结果 -> kapp（POST /ps/pack/linear）。

    官方构建器已经把「哪些参数、什么顺序、什么显示名」全定好了，kapp 不缺任何信息，
    所以这里不需要人再勾一遍：linearData.inputs 逐条换成 kapp 的 params，
    outputs 用 linearData.outputs，图用同一张 UI 图转 API。
    """
    if not isinstance(workflow, dict) or not isinstance(workflow.get("nodes"), list):
        return {"ok": False, "error": "workflow 必须是 UI 格式工作流（画布序列化结果）"}
    linear = ((workflow.get("extra") or {}).get("linearData")) or {}
    entries = [e for e in (linear.get("inputs") or []) if isinstance(e, (list, tuple)) and len(e) >= 2]
    if not entries:
        return {"ok": False, "error": "App Builder 里还没有勾选输入：先在画布上点要暴露的参数"}
    nid_order = [str(x) for x in (linear.get("outputs") or []) if str(x)]
    if not nid_order:
        return {"ok": False, "error": "App Builder 里还没有勾选输出节点"}
    nodes = workflow["nodes"]
    by_id = {str(n.get("id")): n for n in nodes if isinstance(n, dict)}
    if object_info is None:
        object_info = (build_object_info(sorted({str(n.get("type")) for n in nodes}))
                       if compat.NODE_MAP else {})
    decls, errs = [], []
    for entry in entries:
        node_id, ref_name, stored = _ref_parts(entry)
        node = by_id.get(str(node_id))
        if node is None:
            errs.append("输入指向的节点 %s 不在工作流里" % node_id)
            continue
        ctype = str(node.get("type") or "")
        widget_name = _panel_widget(ctype, ref_name)      # DOM 把手 -> 真实控件
        label = _clean_label(node, widget_name)
        if stored and stored not in (widget_name, ref_name):
            label = stored                                # 构建器里改过的名字
        descr = ""
        height = None
        if len(entry) > 2 and isinstance(entry[2], dict):
            descr = str(entry[2].get("description") or "").strip()
            height = entry[2].get("height")
        decl = {"node": str(node_id), "input": widget_name, "label": label,
                "widget": _suggest_widget(object_info, ctype, widget_name, node)}
        if descr:
            decl["desc"] = descr
        if height is not None:
            decl["height"] = height
        decls.append(decl)
    if errs:
        return {"ok": False, "error": "；".join(errs[:8])}

    raw = str(name or "").strip()
    if target:
        out_path = _resolve_pack_target(target)
        if out_path is None:
            return {"ok": False, "error": "目标路径不合法（必须是 .kapp.json）：%s" % target}
        stem = paths._stem(os.path.basename(out_path))
        out_dir = os.path.dirname(out_path)
    else:
        if not raw:
            return {"ok": False, "error": "应用名不能为空"}
        if not paths._safe_id(raw):
            return {"ok": False, "error": "应用名含非法字符（不能含 / \\ .. 或 :）"}
        stem = paths._stem(raw)
        if stem.lower().endswith(".kapp"):
            stem = stem[: -len(".kapp")]
        if not stem:
            return {"ok": False, "error": "应用名清洗后为空（请换个名字）"}
        out_dir = paths.APPS_DIR
        out_path = os.path.join(out_dir, stem + ".kapp.json")

    wf_path = _archive_workflow_path(out_path)
    source = _src_rel(wf_path)

    built = _build_kapp(workflow, decls, raw or stem, desc, {}, object_info,
                        source=source)
    if not built["ok"]:
        return built
    kapp = built["kapp"]
    # 输出节点以构建器勾的为准（kapp 里就是这些节点 id），不在图里的直接拦下
    missing = [x for x in nid_order if x not in built["graph"]]
    if missing:
        return {"ok": False, "error": "输出节点 %s 不在可执行图里（可能没装或画布上删了）"
                                      % "、".join(missing)}
    kapp["outputs"] = nid_order

    if not paths._under(out_dir, out_path):
        return {"ok": False, "error": "应用名解析后落在允许目录之外，已拒绝写入：%s" % name}
    try:
        _write_kapp_files(out_path, kapp, workflow, workflow_path=wf_path)
    except Exception as e:
        return {"ok": False, "error": "写入失败：%s" % e}
    return {"ok": True, "id": stem, "file": paths._rel(out_path),
            "target": _pack_target(out_path), "param_count": len(built["params"]),
            "node_count": len(built["graph"]), "outputs": nid_order,
            "warnings": built["warnings"], "edited": bool(target)}

# ---------------------------------------------------------------- kapp 打包面板专用（只校验 + 落盘）
#
# 与 pack_app（按文件名读取 UI 工作流、服务端做 UI→API 转换）不同，这个入口给
# 「打包成应用」前端面板用：面板已经用 app.graphToPrompt() 拿到 API 格式图，
# 直接把成品 kapp 发过来。所以这里只做校验 + 落盘，不再翻译、不再碰工作流文件。
# 桥接仍是纯通道：声明是什么就是什么，不针对任何应用做特判。

def _kapp_validate(graph: dict, params: list, object_info: dict):
    """kapp 落盘前的完整性校验（打包面板 / 服务端打包共用）。返回 (errs, warns)。

    errs = 确定性的坏包，落盘前拦截；warns = 只是可能有问题，允许打包。
    拦截的（与 ComfyUI 自己的 prompt 校验同标准，运行时必挂）：
      1. 节点类型未注册；
      2. 连线指向不存在的节点 / 槽号越界；
      3. 参数勾在了悬空连线上（运行时注值必失败）。
    降级为提醒的（2026-09-28，用户实测 TextEncodeQwenImageEdit21 的 images 不连也能跑）：
      「缺必需输入」——很多节点对缺失输入有默认值或容错，打包时静态判断不了运行时行为，
      一刀切会误伤（ComfyUI 运行时自己会给出权威报错，到时再连也不迟）。
    """
    errs = []
    warns = []
    # 1) 节点类型必须已注册
    for nid, node in graph.items():
        ct = str(node.get("class_type") or "")
        if ct not in object_info:
            errs.append("节点 %s（%s）的类型未注册（插件没装或没重启生效）" % (nid, ct or "?"))
    # 2) 逐节点：连线目标存在、槽号合法；缺必需输入降级为提醒
    for nid, node in graph.items():
        ct = str(node.get("class_type") or "")
        info = object_info.get(ct)
        if not info:
            continue
        inputs = node.get("inputs") or {}
        for k, v in inputs.items():
            if (isinstance(v, (list, tuple)) and len(v) == 2
                    and isinstance(v[0], (str, int)) and not isinstance(v[0], bool)
                    and not isinstance(v[1], bool)):
                up = graph.get(str(v[0]))
                if up is None:
                    errs.append("节点 %s 的输入 %s 连到不在图里的节点 %s（画布上删了上游？）" % (nid, k, v[0]))
                    continue
                upct = str(up.get("class_type") or "")
                outs = object_info.get(upct, {}).get("output") or []
                slot = v[1]
                if outs and (not isinstance(slot, int) or slot < 0 or slot >= len(outs)):
                    errs.append("节点 %s 的输入 %s 连到 %s 的槽 %s，但该类型只有 %d 个输出"
                                % (nid, k, v[0], slot, len(outs)))
        req = (info.get("input") or {}).get("required") or {}
        for wname, spec in req.items():
            if wname in inputs:
                continue
            # 动态分组：图里是 group.<行>.<字段> 平铺键，有子键就算有
            if (isinstance(spec, (list, tuple)) and spec and isinstance(spec[0], str)
                    and spec[0].startswith("COMFY_DYNAMICGROUP")
                    and apps._dynamic_group_prefix_keys(inputs, wname)):
                continue
            if not (isinstance(spec, (list, tuple)) and spec):
                continue        # 声明解析不了的不强求，避免自造误报
            warns.append("节点 %s（%s）缺输入 %s —— 多数节点能容错；若运行时报缺这个输入，"
                         "回画布连上再重新打包一次" % (nid, ct, wname))
    # 3) 参数必须指向图中真实存在的「普通输入」（不能是连线）
    for p in (params or []):
        if not isinstance(p, dict):
            continue
        nid = str(p.get("node") or "")
        wname = str(p.get("input") or "")
        shown = str(p.get("label") or wname)
        node = graph.get(nid)
        if node is None:
            errs.append("参数「%s」指向的节点 %s 不在打包图里" % (shown, nid))
            continue
        node_inputs = node.get("inputs") or {}
        if str(p.get("widget") or "") == "dynamic_group" and wname not in node_inputs:
            # 动态分组：图里是 group.<行>.<字段> 平铺键，没有同名输入
            if not apps._dynamic_group_prefix_keys(node_inputs, wname):
                errs.append("参数「%s」（%s:%s）在打包图里找不到动态分组的行（%s.<行>.<字段>）"
                            % (shown, nid, wname, wname))
            continue
        val = node_inputs.get(wname)
        if wname not in node_inputs:
            errs.append("参数「%s」（%s:%s）不在打包图里 —— 画布上该输入是悬空连线，回画布修复后重新打包"
                        % (shown, nid, wname))
        elif isinstance(val, (list, tuple)) and len(val) == 2:
            errs.append("参数「%s」（%s:%s）在画布上是连线（来自节点 %s），不能作为可调参数；"
                        "要暴露它请在画布上把该输入转回普通输入（右键节点 → 转换为输入的反向操作）后重新打包"
                        % (shown, nid, wname, val[0]))
        # 提示词框的用途子输入：缺了或本身是连线，应用里选用途不会生效（不拦打包，只提醒）
        if str(p.get("widget") or "") == "prompt":
            usage = str(p.get("usage_input") or "")
            if usage:
                uval = node_inputs.get(usage)
                if usage not in node_inputs:
                    warns.append("参数「%s」（%s）声明的用途输入 %s 不在图里 —— "
                                 "应用里仍可输入提示词，但用途选择不会生效" % (shown, nid, usage))
                elif isinstance(uval, (list, tuple)) and len(uval) == 2:
                    warns.append("参数「%s」（%s）的用途输入 %s 在画布上是连线 —— "
                                 "应用里改用途会覆盖这条连线" % (shown, nid, usage))
    return errs, warns


def _pack_target(path: str) -> str:
    """打包面板回写用的 target：应用归档 → ``kedou_apps/<名>``，工作流目录 → 相对工作流目录。

    不能直接用 paths._rel()：那是相对 ComfyUI 根的路径，用户目录被 --user-directory
    指到别处时两者对不上，回写会落到错误的目录。
    """
    return paths.pack_rel(path)


def _resolve_pack_target(target: str):
    """打包面板回写目标：只认两个根里的 .kapp.json。

    ``kedou_apps/<名>.kapp.json`` → 应用归档目录（新包都在这儿）；
    ``修图/<名>.kapp.json``       → 工作流目录（老包还在那儿，不能让它失联）。
    """
    t = str(target or "").strip().replace("\\", "/")
    if not t or "\x00" in t or t.startswith("/") or re.match(r"^[A-Za-z]:", t):
        return None
    if t.startswith(paths.APPS_PREFIX):
        base, rest = paths.APPS_DIR, t[len(paths.APPS_PREFIX):]
    else:
        base, rest = paths.WORKFLOW_DIR, t
    parts = [p for p in rest.split("/") if p and p != "."]
    if not parts or any(p == ".." for p in parts):
        return None
    path = os.path.join(base, *parts)
    if not paths._under(base, path) or not path.lower().endswith(".kapp.json"):
        return None
    return path


def save_kapp(name: str, desc, kapp, target: str = None, workflow=None) -> dict:
    """kapp 打包面板专用（POST /ps/pack/save）。

    校验 + 落盘：
      * kapp 必须是 dict，且 kedou_app = 1；
      * graph 必须是非空 dict（API 格式工作流）；
      * params 必须是 list，且每一条 widget 在 apps._KAPP_WIDGETS 内；
      * name 经 _safe_id 防穿越 + _stem 去 .kapp.json/.app.json/.json 后缀清洗；
      * 写前用 _under（realpath + commonpath）复核最终路径仍落在允许的目录内；
      * 新建：<应用归档目录>/<stem>.kapp.json，并把画布工作流另存一份 <stem>.json；
        编辑：target 指定已有 .kapp.json，原文件回写。
    不合法如实返回中文错误，绝不静默。
    """
    if not isinstance(kapp, dict):
        return {"ok": False, "error": "kapp 必须是对象（需含 kedou_app / graph / params）"}
    try:
        _ver = int(kapp.get("kedou_app") or 0)
    except (TypeError, ValueError):
        _ver = 0
    if _ver != 1:
        return {"ok": False, "error": "kedou_app 必须为 1（不是合法的 kapp 包）"}
    graph = kapp.get("graph")
    if not isinstance(graph, dict) or not graph:
        return {"ok": False, "error": "graph 必须是非空的 API 格式工作流"}
    try:
        groups.validate(kapp)
    except ValueError as error:
        return {"ok": False, "error": str(error)}
    params = kapp.get("params")
    if not isinstance(params, list):
        return {"ok": False, "error": "params 必须是列表"}
    for i, p in enumerate(params):
        if not isinstance(p, dict):
            return {"ok": False, "error": "第 %d 个参数不是对象" % (i + 1)}
        widget = str(p.get("widget") or "text")
        if widget not in apps._KAPP_WIDGETS:
            return {"ok": False, "error": "第 %d 个参数 widget 非法：%s（允许：%s）"
                    % (i + 1, widget, "、".join(apps._KAPP_WIDGETS))}
        if widget == "prompt":
            usage = p.get("usage_input")
            if usage is not None and not isinstance(usage, str):
                return {"ok": False, "error": "第 %d 个参数的 usage_input 必须是字符串" % (i + 1)}
        if widget == "dynamic_group":
            if p.get("template") is not None and not isinstance(p.get("template"), list):
                return {"ok": False, "error": "第 %d 个参数（dynamic_group）的 template 必须是列表" % (i + 1)}
            if p.get("default") is not None and not isinstance(p.get("default"), list):
                return {"ok": False, "error": "第 %d 个参数（dynamic_group）的 default 必须是行数组" % (i + 1)}
    raw = str(name or "").strip()
    if not raw:
        return {"ok": False, "error": "应用名不能为空"}
    if not paths._safe_id(raw):
        return {"ok": False, "error": "应用名含非法字符（不能含 / \\ .. 或 :）"}
    stem = paths._stem(raw)
    if stem.lower().endswith(".kapp"):           # 兜底：用户误带 .kapp 后缀
        stem = stem[: -len(".kapp")]
    if not stem:
        return {"ok": False, "error": "应用名清洗后为空（请换个名字）"}
    warns = []
    # 目标：新包一律进应用归档目录（工作流目录之外，ComfyUI 扫不到）；
    # 编辑已有包时原地回写 —— 老包还在工作流目录里，就地改不搬家，
    # 免得前端手里的 target 突然失效。
    if target:
        out_path = _resolve_pack_target(target)
        if out_path is None:
            return {"ok": False, "error": "目标应用路径不合法（必须是 .kapp.json）：%s"
                                          % target}
        out_dir = os.path.dirname(out_path)
    else:
        out_dir = paths.APPS_DIR
        out_path = os.path.join(out_dir, stem + ".kapp.json")

    # 工作流副本：把打包这一刻的画布另存成 <应用名>.json，和应用包并排放。
    # 有它，source 就一定有值 —— 不再依赖「工作流已经存过盘」这个前提。
    # （原来是读 ComfyUI 的 activeWorkflow.path，新建/未保存的画布拿到空串，
    #   包就永远不记得自己从哪来，用户 2026-10-26 就是被这个坑的。）
    ui_wf = workflow if isinstance(workflow, dict) else None
    wf_path = None
    if ui_wf is not None and not isinstance(ui_wf.get("nodes"), list):
        return {"ok": False, "error": "workflow 必须是画布序列化结果（需含 nodes 列表）"}
    if ui_wf is not None:
        # 副本名跟随 kapp 文件名的 stem，不跟 name —— 编辑时改了应用名也不至于
        # 让副本和应用包变成两个名字。
        wf_path = _archive_workflow_path(out_path)
        kapp = dict(kapp, source=_src_rel(wf_path))
    else:
        # source：前端记下的「这包是从哪个工作流打的」，只用于「切回工作流」。
        # 不能拿它当路径直接用 —— 必须能解析到真实文件，
        # 解析不到就丢掉这个字段（宁可让前端退回按文件名猜，也不存一个永远点不动的指针）。
        src = str(kapp.get("source") or "").strip()
        if src:
            ap = _resolve_workflow_rel(src)
            if ap is None:
                kapp = {k: v for k, v in kapp.items() if k != "source"}
            else:
                kapp = dict(kapp, source=_src_rel(ap))
    # 完整性校验：坏图坚决不落盘，把问题在人能看懂的地方说清楚
    vinfo = build_object_info(sorted({str(v.get("class_type")) for v in graph.values()})) if compat.NODE_MAP else {}
    if vinfo:
        errs, warns = _kapp_validate(graph, params, vinfo)
        if errs:
            head = errs[:8]
            more = "" if len(errs) <= 8 else "（另有 %d 个问题）" % (len(errs) - 8)
            return {"ok": False,
                    "error": "打包图完整性校验未通过，共 %d 个问题：%s%s"
                             % (len(errs), "；".join(head), more)}
    if not paths._under(out_dir, out_path):
        return {"ok": False, "error": "应用名解析后落在允许目录之外，已拒绝写入：%s" % name}
    try:
        _write_kapp_files(out_path, kapp, ui_wf, workflow_path=wf_path)
    except Exception as e:
        return {"ok": False, "error": "写入失败：%s" % e}
    return {"ok": True, "file": paths._rel(out_path), "target": _pack_target(out_path),
            "param_count": len(params) + len(kapp.get("groups", [])),
            "node_count": len(graph), "warnings": warns, "edited": bool(target)}


def delete_kapp(target: str) -> dict:
    with _PACK_WRITE_LOCK, state._STATE_LOCK:
        return _delete_kapp_locked(target)


def _delete_kapp_locked(target: str) -> dict:
    """POST /ps/pack/delete —— 把打包面板列表里的一个应用包移到回收站。

    不直接 os.remove：手滑点错就再也回不来了。改成移到 user/default/kedou_trash/，
    文件名带时间戳，同一个包删几次都不会互相覆盖。
    回收站不在工作流目录里，所以 /ps/apps、ComfyUI 工作流列表、启动器都扫不到它。

    只认两个根里的 .kapp.json（应用归档目录 / 工作流目录，与 save_kapp 的回写口径一致）：
    官方 .app.json 不在打包面板的管辖范围，别让一个误传的路径删掉工作流。

    同名工作流副本一并进回收站：它是打包时自动生成的归档件，包没了留着也没人认领。
    只是移到回收站，捞得回来。
    """
    p = _resolve_pack_target(target)
    if p is None:
        return {"ok": False,
                "error": "目标不合法（必须是 .kapp.json）：%s" % target}
    if not os.path.isfile(p):
        return {"ok": False, "error": "文件不存在：%s" % target}
    base = os.path.basename(p)
    wf_src = None
    try:
        with open(p, "r", encoding="utf-8-sig") as handle:
            stored = json.load(handle)
        source = str(stored.get("source") or "").strip() if isinstance(stored, dict) else ""
        candidate = _resolve_workflow_rel(source) if source else None
        if candidate and paths._under(paths.APPS_DIR, candidate) and os.path.isfile(candidate):
            wf_src = candidate
    except (OSError, ValueError, TypeError):
        pass
    if wf_src is None and paths._under(paths.APPS_DIR, p):
        candidate = os.path.join(paths.APPS_DIR, paths._stem(base) + ".json")
        if os.path.isfile(candidate):
            wf_src = candidate
    stamp = time.strftime("%Y%m%d-%H%M%S")
    try:
        os.makedirs(paths.TRASH_DIR, exist_ok=True)
    except Exception as e:                           # noqa: BLE001
        return {"ok": False, "error": "回收站目录不可写：%s" % e}

    def _trash_name(name: str) -> str:
        dst = os.path.join(paths.TRASH_DIR, "%s.%s" % (name, stamp))
        n = 1
        while os.path.exists(dst):                   # 同一秒删两个同名包
            dst = os.path.join(paths.TRASH_DIR, "%s.%s-%d" % (name, stamp, n))
            n += 1
        return dst

    dst = _trash_name(base)
    try:
        shutil.move(p, dst)
    except Exception as e:                           # noqa: BLE001
        return {"ok": False, "error": "移到回收站失败：%s" % e}
    # 工作流副本按包内 source 精确定位；旧目录包没有 source 时绝不猜全局同名文件。
    wf_moved = ""
    try:
        if wf_src and os.path.isfile(wf_src):
            shutil.move(wf_src, _trash_name(os.path.basename(wf_src)))
            wf_moved = paths._rel(wf_src)
    except Exception:                                # noqa: BLE001
        pass                                         # 副本挪不动不影响删包
    # sidecar 里存着这个应用在面板上改过的值，按相对路径 hash 存 —— 包没了还留着，
    # 下次同名重新打包会莫名其妙继承旧值。一起挪进回收站。
    try:
        st = _state_path(p)
        if os.path.isfile(st):
            shutil.move(st, dst + ".state.json")
    except Exception:                                # noqa: BLE001
        pass                                         # 状态文件挪不动不影响删包
    return {"ok": True, "file": paths._rel(p), "trash": paths._rel(dst), "name": base,
            "workflow": wf_moved}


# ---------------------------------------------------------------- 官方应用（.app.json）
#
# 官方 App Mode 的「应用」就是 UI 工作流本身 + extra 里的两个字段（前端 1.55 的 appMode store）：
#   extra.linearMode = true
#   extra.linearData = {"inputs": [["<图id>:<节点id>:<控件名>", "<显示名>", {...}?]],
#                       "outputs": ["<节点id>"]}
# 第一段就是工作流顶层的 "id"（uuid），三段都走 encodeURIComponent；
# 可选的第三段是 {description, height}，由 App Builder 自己写，这里不碰。
#
# 与 kapp 的根本差别：官方应用保留整张 **UI 图**（位置、连线、控件值都在里面），
# 所以只能从画布序列化结果生成 —— API 图反推不回 UI 图，kapp 也就无法直接转官方包。
# 好处是同一个文件既能被本插件读，也能被 ComfyUI 自己的 Apps 侧栏打开。

# encodeURIComponent 不转义的那批字符
_ENCODE_SAFE = "-_.!~*'()"


def _app_widget_id(graph_id, node_id, name) -> str:
    """与前端 widgetId(graphId, nodeId, name) 同构：三段分别编码后 join(':')。"""
    return ":".join([urllib.parse.quote(str(graph_id), safe=_ENCODE_SAFE),
                     urllib.parse.quote(str(node_id), safe=_ENCODE_SAFE),
                     urllib.parse.quote(str(name), safe=_ENCODE_SAFE)])


def _app_node_widgets(node: dict) -> list:
    """画布上该节点真实存在的控件名（含自绘 DOM 控件；socket 输入不算）。

    serialize:false 的 DOM 控件可能只出现在 widgets_values_named 的真实数据控件里，
    因此命名映射表中的把手也必须合法，不能要求它真的序列化成独立 widget。
    """
    named = node.get("widgets_values_named")
    names = list(named.keys()) if isinstance(named, dict) and named else _ui_widget_names(node)
    for real, handle in (DOM_HANDLES.get(str(node.get("type") or "")) or {}).items():
        if real in names and handle not in names:
            names.append(handle)
    return names


def _resolve_app_target(target: str):
    """官方应用回写目标：工作流目录内的相对 .app.json 路径。"""
    t = str(target or "").strip().replace("\\", "/")
    if not t or "\x00" in t or t.startswith("/") or re.match(r"^[A-Za-z]:", t):
        return None
    parts = [p for p in t.split("/") if p and p != "."]
    if not parts or any(p == ".." for p in parts):
        return None
    path = os.path.join(paths.WORKFLOW_DIR, *parts)
    if not paths._under(paths.WORKFLOW_DIR, path) or not path.lower().endswith(".app.json"):
        return None
    return path


def save_official_app(name, workflow, params, outputs, target: str = None) -> dict:
    """按官方 App Mode 的格式写 <stem>.app.json（POST /ps/pack/app）。

    workflow = 画布上那份 **UI 格式**工作流（app.graph.serialize()），原样落盘，只改 extra：
      * 顶层 id 缺失时补一个 uuid（官方 ref 的第一段就是它，前端自己也会认回来）；
      * 每个参数按「节点 + 控件」换成 "<图id>:<节点id>:<控件名>"，自绘控件换成 DOM 把手
        （media_state -> kedou_media/kedou_av，prompt_state -> kedou_promptbox）；
      * outputs 列节点 id。
    校验不过就不落盘（画布上没有的控件、不存在的节点/输出都如实报错，绝不静默丢弃）。
    """
    if not isinstance(workflow, dict):
        return {"ok": False, "error": "workflow 必须是 UI 格式工作流对象（画布序列化结果）"}
    nodes = [n for n in (workflow.get("nodes") or []) if isinstance(n, dict)]
    if not nodes:
        return {"ok": False, "error": "workflow 里没有 nodes —— 这不是 UI 格式工作流"
                                      "（API 图无法还原成官方应用，请改用 kapp）"}
    if not isinstance(params, list):
        return {"ok": False, "error": "params 必须是列表"}
    by_id = {str(n.get("id")): n for n in nodes}

    gid = str(workflow.get("id") or "").strip()
    if not gid:
        gid = str(uuid.uuid4())
        workflow = dict(workflow)
        workflow["id"] = gid

    errs = []
    inputs = []
    for i, p in enumerate(params):
        if not isinstance(p, dict):
            errs.append("第 %d 个参数不是对象" % (i + 1))
            continue
        nid = str(p.get("node") or "")
        widget = str(p.get("input") or "")
        node = by_id.get(nid)
        if node is None:
            errs.append("第 %d 个参数指向的节点 %s 不在工作流里" % (i + 1, nid))
            continue
        ntype = str(node.get("type") or "")
        handle = _dom_handle(ntype, widget)
        if handle not in _app_node_widgets(node):
            errs.append("节点 %s（%s）没有控件 %s —— 画布上不存在这个控件，不能暴露到应用"
                        % (nid, ntype, handle))
            continue
        label = str(p.get("label") or "").strip() or handle
        meta = {}
        description = str(p.get("desc") or p.get("description") or "").strip()
        if description:
            meta["description"] = description
        if "height" in p:
            meta["height"] = p["height"]
        inputs.append([_app_widget_id(gid, nid, handle), label, meta] if meta
                      else [_app_widget_id(gid, nid, handle), label])

    outs = []
    for o in (outputs or []):
        nid = str(o)
        if nid not in by_id:
            errs.append("输出节点 %s 不在工作流里" % nid)
            continue
        outs.append(nid)
    if not outs:
        errs.append("至少要有一个输出节点（官方应用打开后没有图可看）")
    if errs:
        head = errs[:8]
        more = "" if len(errs) <= 8 else "（另有 %d 个问题）" % (len(errs) - 8)
        return {"ok": False, "error": "官方应用校验未通过，共 %d 个问题：%s%s"
                                      % (len(errs), "；".join(head), more)}

    if target:
        out_path = _resolve_app_target(target)
        if out_path is None:
            return {"ok": False, "error": "目标应用路径不合法（必须是工作流目录内的 .app.json）：%s"
                                          % target}
        out_dir = os.path.dirname(out_path)
        stem = paths._stem(os.path.basename(out_path))
    else:
        raw = str(name or "").strip()
        if not raw:
            return {"ok": False, "error": "应用名不能为空"}
        if not paths._safe_id(raw):
            return {"ok": False, "error": "应用名含非法字符（不能含 / \\ .. 或 :）"}
        stem = paths._stem(raw)
        if stem.lower().endswith(".app"):        # 兜底：用户误带 .app 后缀
            stem = stem[: -len(".app")]
        if not stem:
            return {"ok": False, "error": "应用名清洗后为空（请换个名字）"}
        out_dir = paths.WORKFLOW_DIR
        out_path = os.path.join(out_dir, stem + ".app.json")
    try:
        os.makedirs(out_dir, exist_ok=True)
    except Exception as e:                        # noqa: BLE001
        return {"ok": False, "error": "工作流目录不可写：%s" % e}
    if not paths._under(out_dir, out_path):
        return {"ok": False, "error": "应用名解析后落在工作流目录之外，已拒绝写入：%s" % name}

    # 官方只有这两个键；不动图上任何其它内容（位置、连线、控件值全部原样保留）
    extra = workflow.get("extra")
    if not isinstance(extra, dict):
        extra = {}
        workflow["extra"] = extra
    extra["linearMode"] = True
    extra["linearData"] = {"inputs": inputs, "outputs": outs}

    try:
        paths._dump_json_atomic(out_path, workflow, indent=1)
    except Exception as e:                        # noqa: BLE001
        return {"ok": False, "error": "写入失败：%s" % e}
    return {"ok": True, "id": stem, "file": paths._rel(out_path),
            "target": _pack_target(out_path), "graph_id": gid,
            "input_count": len(inputs), "output_count": len(outs),
            "outputs": outs, "edited": bool(target)}
