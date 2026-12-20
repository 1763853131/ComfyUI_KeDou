# -*- coding: utf-8 -*-
"""prompt_vault —— 蝌蚪提示词库（一条一 .md，直接读写磁盘，Obsidian 不是运行时依赖）。

数据格式
- 一个目录 = 一个库（vault），递归子目录，每条一个 .md。
- frontmatter 存稳定 id（文件名只是显示用，改标题不换 id）；正文按 `# Positive`
  `# Negative` `# Description` `# Use` `# Avoid` `# Related` 一级标题切段。
- 文件安全：原子写（tmp + os.replace）；每日整库 zip 备份留 BACKUP_KEEP 份；删除进 .trash。
- 去重：正文 SHA256 前 16 位。
- 无第三方依赖（有 PyYAML 就用，缺失时退手写解析）。

两套并存的数据（都放在库目录的 .kedou/ 里，不往 Obsidian 的笔记堆里塞）
- 语库 = 上面的 .md 条目，只放用户主动保存的长提示词。
- 历史 = .kedou/history.json，出图自动记录，按 hash 去重、HISTORY_CAP 条封顶。
  历史不再写 .md；旧版本留下的 type=历史 笔记会在首次访问时迁进 JSON 并移到 .trash。
- 词库 = .kedou/phrases.json，短词/标签，首次使用从 phrases_seed.json 播种。
  词库只有用户主动新建/编辑时才写盘。

库位置怎么定（resolve_vault，按优先级）
1. 环境变量 KEDOU_PROMPT_VAULT
2. user/default/kedou_prompt_vault.txt 的首行（词库面板上的"改路径"写的就是它）
3. ComfyUI 设置项 Kedou.PromptVault（存在 <ComfyUI>/user/default/comfy.settings.json，
   后端直接读那个文件，所以不需要前端先把值传过来；给手改配置的高级用户）
4. 兜底默认 <ComfyUI>/user/default/kedou_prompts

三条都刻意不写死任何个人路径：这个库会随插件分发给别人，装到谁的机器上都应该自己长出
一个能用的空库，而不是指着作者盘符报错。默认位置选在 user/default 下而不是插件目录，
是因为 custom_nodes 会被 Comfy-Manager 更新/卸载直接删掉 —— 用户攒下来的词库不能寄生在
一个能一键删除的目录里。

首次在新位置建库时（仅限"目录是我们刚建的"或"用的是默认位置"），从随包的 sample/ 投放
几条示例，让人一眼看懂格式；已经有内容的库绝不投放，也不会重复投放（靠 .kedou_seeded 标记）。
"""

import asyncio
import hashlib
import json
import os
import re
import shutil
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile

try:
    import yaml
except Exception:                                   # noqa: BLE001
    yaml = None

ENV_KEY = "KEDOU_PROMPT_VAULT"
SETTING_KEY = "Kedou.PromptVault"
DEFAULT_SUBDIR = "kedou_prompts"
CONFIG_NAME = "kedou_prompt_vault.txt"             # 非 ComfyUI 调用方（脚本/启动器）的备用配置
SEED_MARKER = ".kedou_seeded"
HISTORY_DIR = "00_History"                         # 旧版本历史笔记所在目录，仅用于迁移
HISTORY_CAP = 50
BACKUP_KEEP = 7
STORE_DIR = ".kedou"                               # 历史 / 词库的 JSON 都放这里（不污染笔记）
HISTORY_FILE = "history.json"
PHRASES_FILE = "phrases.json"
PHRASES_SEED = "phrases_seed.json"
CATEGORIES_FILE = "categories.json"                # 用户新建的空分类也留档（否则没条目就消失）
PHRASE_GROUP_FALLBACK = "我的词"
PHRASE_CAT_FALLBACK = "未分类"

_FM_RE = re.compile(r"^---\r?\n(.*?)\r?\n---\r?\n?", re.S)
_SECTION_RE = re.compile(r"^# ([A-Za-z_ ]+)\s*$", re.M)
_ID_RE = re.compile(r"^[0-9A-Za-z_.\-\u4e00-\u9fff]+$")
_BAD_FN = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_PLAIN_SCALAR_RE = re.compile(r"^[A-Za-z0-9_./\-\u4e00-\u9fff]+$")
_NUM_SCALAR_RE = re.compile(r"^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$")
# 自动历史兜底：整串都是数字（1.0, 0.978… / 8, 16, 32）就不算提示词
_HIST_NUM_LIST_RE = re.compile(
    r"^[\s,;]*(?:[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?[\s,;]+)+"
    r"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?[\s,;]*$")
_YAML_LOOKS_BOOL = {"true", "false", "yes", "no", "on", "off", "null", "~", "none"}


def _yaml_scalar(v) -> str:
    """把任意字符串写成安全的 YAML 标量。

    以前直接 `name: %s`，短名里有 ": "、"#"、"[" 或换行就会写出解析失败的
    frontmatter —— 文件在，词条却永远不显示。这里简单 token 原样写，其余一律
    用 JSON 双引号形式（JSON 字符串同时是合法的 YAML 双引号标量）。
    """
    s = "" if v is None else str(v)
    s = " ".join(s.splitlines()).strip()          # frontmatter 值只允许单行
    if (s and _PLAIN_SCALAR_RE.match(s)
            and s.lower() not in _YAML_LOOKS_BOOL
            and not _NUM_SCALAR_RE.match(s)):
        return s
    return json.dumps(s, ensure_ascii=False)


def _to_int(v, default=0) -> int:
    """手改文件里的 uses/priority 可能是 'many'，不能让它把整个接口打 500。"""
    try:
        return int(v)
    except (TypeError, ValueError):
        return default


def _safe_subdir(raw):
    """客户端传来的 dir -> 词库内相对子目录；不合法返回 None。"""
    s = str(raw or "").replace("\\", "/").strip().strip("/")
    if not s:
        return ""
    if len(s) > 200 or re.search(r"[\x00-\x1f]", s) or re.match(r"^[A-Za-z]:", s):
        return None
    parts = []
    for p in s.split("/"):
        if p in ("", "."):
            continue
        if p == "..":
            return None
        parts.append(p)
    return "/".join(parts)


def _inside(root, path) -> bool:
    try:
        r = os.path.normcase(os.path.realpath(root))
        p = os.path.normcase(os.path.realpath(path))
        return os.path.commonpath([r, p]) == r
    except (OSError, ValueError):
        return False


def _unique_path(directory, stem) -> str:
    path = os.path.join(directory, stem + ".md")
    n = 2
    while os.path.exists(path):
        path = os.path.join(directory, "%s_%d.md" % (stem, n))
        n += 1
    return path

# 解析缓存：{路径: (mtime_ns, size, entry)} —— 文件没变不重复解析
_cache = {}
# 库位置相关的进程内状态：一次解析出来就复用，出错也记住，免得每次请求都重跑一遍磁盘
_state = {"seed_checked": False, "backups": set(), "created": set(), "migrated": set()}
# 历史 / 词库是整文件读改写，多个请求同时保存会互相覆盖，改动必须串行
_store_lock = threading.RLock()
# Markdown 条目另用独立锁串行 save_prompt / delete_prompt / bump_use 的读改写。
# 历史/短词仍只走 _store_lock；调用历史/短词兜底前不持有本锁，避免嵌套锁顺序死锁。
_prompt_lock = threading.RLock()
_backup_lock = threading.Lock()

SAMPLE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sample")


# ─────────────────────────── 库位置 ───────────────────────────

def _user_default_dir():
    """ComfyUI 的 per-user 数据目录（user/default）；脱离 ComfyUI 单独跑时退回 ~/.kedou。"""
    try:
        from folder_paths import get_user_directory      # noqa: PLC0415
        ud = get_user_directory()
        if ud:
            dflt = os.path.join(ud, "default")
            return dflt if os.path.isdir(dflt) else ud
    except Exception:                                    # noqa: BLE001
        pass
    return os.path.join(os.path.expanduser("~"), ".kedou")


def _read_config_file(user_dir):
    """user/default/kedou_prompt_vault.txt：首行非注释即路径。给不走 ComfyUI 设置面板的场合。"""
    try:
        with open(os.path.join(user_dir, CONFIG_NAME), encoding="utf-8-sig") as f:
            for line in f:
                s = line.strip()
                if s and not s.startswith("#"):
                    return s
    except OSError:
        pass
    return ""


def _read_comfy_setting(user_dir):
    """从 ComfyUI 自己写的 comfy.settings.json 里取设置项，不依赖前端回传。"""
    try:
        with open(os.path.join(user_dir, "comfy.settings.json"), encoding="utf-8-sig") as f:
            data = json.load(f)
        v = data.get(SETTING_KEY) if isinstance(data, dict) else None
        return str(v).strip() if v else ""
    except (OSError, ValueError):
        return ""


def resolve_vault():
    """-> (path, source)；source ∈ env|config|setting|default。

    config（我们自己的面板写的那个文件）排在 ComfyUI 设置项前面，是为了让面板上"改路径"
    这件事一定生效 —— 否则用户在面板里填完，却可能被供应商手动塞进 comfy.settings.json 的
    旧值覆盖，现场根本没法解释。
    """
    env = str(os.environ.get(ENV_KEY) or "").strip()
    if env:
        return os.path.abspath(os.path.expanduser(env)), "env"
    user_dir = _user_default_dir()
    for reader, source in ((_read_config_file, "config"), (_read_comfy_setting, "setting")):
        raw = reader(user_dir)
        if raw:
            return os.path.abspath(os.path.expanduser(raw)), source
    return os.path.join(user_dir, DEFAULT_SUBDIR), "default"


def _seed_examples(vault, fresh, default_location):
    """往空库投放示例词条。只在"这个目录是我们刚建的"或"用的是默认位置"时做，
    并且只在库里一条 .md 都没有时做 —— 别人指到自己的 Obsidian 目录就不该往里塞东西。"""
    if _state["seed_checked"]:
        return
    _state["seed_checked"] = True
    if not (fresh or default_location):
        return
    if os.path.exists(os.path.join(vault, SEED_MARKER)):
        return
    for root, dirs, files in os.walk(vault):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        if any(fn.lower().endswith(".md") for fn in files):
            _touch_marker(vault)                        # 有内容：记下"不用再播种"，别再反复扫描
            return
    if not os.path.isdir(SAMPLE_DIR):
        return
    n = 0
    for fn in sorted(os.listdir(SAMPLE_DIR)):
        if not fn.lower().endswith(".md"):
            continue
        src = os.path.join(SAMPLE_DIR, fn)
        rel = os.path.join("99_未分类", fn)
        try:
            os.makedirs(os.path.dirname(os.path.join(vault, rel)), exist_ok=True)
            if not os.path.exists(os.path.join(vault, rel)):
                shutil.copyfile(src, os.path.join(vault, rel))
                n += 1
        except OSError as e:
            print("[kedou词库] 示例投放失败（不影响使用）：%s" % e)
            return
    _touch_marker(vault)
    if n:
        print("[kedou词库] 已在 %s 投放 %d 条示例" % (vault, n))


def _touch_marker(vault):
    try:
        with open(os.path.join(vault, SEED_MARKER), "w", encoding="utf-8") as f:
            f.write(time.strftime("seeded %Y-%m-%d\n"))
    except OSError:
        pass


def vault_dir():
    """可用的库目录，或 None（配了但建不起来）。失败原因记在 last_error()。"""
    path, source = resolve_vault()
    _state["path"], _state["source"] = path, source
    _state["error"] = None
    if not path:
        _state["error"] = "%s 没配上有效路径" % ENV_KEY
        return None
    if not os.path.isdir(path):
        if path in _state["created"] or os.path.exists(path):
            _state["error"] = "词库目录不存在：%s" % path
            return None
        try:
            os.makedirs(path, exist_ok=True)
            _state["created"].add(path)
        except OSError as e:
            _state["error"] = ("词库目录建不出来：%s（来自 %s）：%s"
                               % (path, {"env": ENV_KEY, "setting": SETTING_KEY,
                                         "config": CONFIG_NAME, "default": "默认位置"}[source], e))
            return None
    _seed_examples(path, path in _state["created"], source == "default")
    try:
        _migrate_history(path)
    except Exception as e:                              # noqa: BLE001
        # 迁移失败不能把整个词库卡成不可用；旧历史最多还是留在语库里
        print("[kedou词库] 旧历史迁移失败（不影响使用）：%s" % e)
    return path


def last_error():
    return _state.get("error")


def vault_info():
    """给界面/排查用：当前到底在读哪个目录、这个决定是谁做的。"""
    path, source = resolve_vault()
    return {"vault": path, "vault_source": source,
            "exists": os.path.isdir(path), "error": _state.get("error") or ""}


def _reset_state():
    """改了库位置之后必须忘掉旧的解析结果，否则还是读老目录。"""
    _state["seed_checked"] = False
    _state["created"] = set()
    _state["migrated"] = set()
    _cache.clear()


def set_vault_config(path):
    """把库位置写进 user/default/kedou_prompt_vault.txt；空串 = 删掉它（回到设置项/默认）。

    当场建一次目录：填错盘符、指到只读位置这类问题要在这一步就报出来，
    而不是等用户写完词条才发现存不下。
    """
    user_dir = _user_default_dir()
    cfg = os.path.join(user_dir, CONFIG_NAME)
    raw = str(path or "").strip().strip('"').strip("'")
    if not raw:
        try:
            if os.path.exists(cfg):
                os.remove(cfg)
        except OSError as e:
            return {"ok": False, "error": "配置文件清不掉：%s" % e}
        _reset_state()
        return dict({"ok": True, "cleared": True}, **vault_info())
    if len(raw) > 400 or re.search(r"[\x00-\x1f]", raw):
        return {"ok": False, "error": "路径不合法"}
    expanded = os.path.expanduser(raw)
    # 必须在 abspath 之前判：abspath 会拿当前目录把相对路径补成绝对，那样这条校验永远为真
    if not os.path.isabs(expanded):
        return {"ok": False, "error": "要写绝对路径，例如 D:\\MyDocs\\提示词库"}
    target = os.path.abspath(expanded)
    if os.path.exists(target) and not os.path.isdir(target):
        return {"ok": False, "error": "那儿已经有个同名文件，不是目录：%s" % target}
    try:
        if not os.path.isdir(target):
            os.makedirs(target, exist_ok=True)
    except OSError as e:
        return {"ok": False, "error": "这个目录建不出来：%s（%s）" % (target, e)}
    try:
        os.makedirs(user_dir, exist_ok=True)
        _atomic_write(cfg, "# kedou 词库目录（词库面板「改路径」写入；删掉本文件即回到默认）\n%s\n" % target)
    except OSError as e:
        return {"ok": False, "error": "配置文件写不进去：%s" % e}
    _reset_state()
    return dict({"ok": True}, **vault_info())


def _backup_dir(vault):
    return os.path.join(vault, ".backup")


def _trash_dir(vault):
    return os.path.join(vault, ".trash")


# ─────────────────────────── 词库内部 JSON 存储 ───────────────────────────
# 历史与短词都是「整份读、整份写」的小数据，单文件比几百个 .md 更适合：
# 不会在 Obsidian 里刷屏，也不会因为一次出图写 5 个文件而拖慢列表。

def _store_path(vault, name):
    return os.path.join(vault, STORE_DIR, name)


def _read_store(vault, name, default):
    """坏文件不能让接口 500：改名留档后按空数据继续。"""
    path = _store_path(vault, name)
    try:
        with open(path, encoding="utf-8-sig") as f:
            data = json.load(f)
        return data
    except FileNotFoundError:
        return default
    except (OSError, ValueError) as e:
        try:
            os.replace(path, path + ".bad-" + time.strftime("%Y%m%d-%H%M%S"))
            print("[kedou词库] %s 解析失败，已留档：%s" % (name, e))
        except OSError:
            pass
        return default


def _write_store(vault, name, data):
    _atomic_write(_store_path(vault, name), json.dumps(data, ensure_ascii=False, indent=1))


def _now():
    return time.strftime("%Y-%m-%d %H:%M:%S")


def _hash16(text):
    return hashlib.sha256(str(text or "").encode("utf-8")).hexdigest()[:16]


def _usage_list(usage):
    """usage 可能是单值、list 或 None（旧客户端两种都发过），统一成字符串列表。"""
    if isinstance(usage, (list, tuple)):
        return [str(x).strip() for x in usage if str(x).strip()]
    s = str(usage or "").strip()
    return [s] if s else []


def _history_items(vault):
    data = _read_store(vault, HISTORY_FILE, {"version": 1, "items": []})
    raw = data.get("items") if isinstance(data, dict) else data
    out = []
    for it in raw if isinstance(raw, list) else []:
        if not isinstance(it, dict):
            continue
        pos = str(it.get("positive") or "").strip()
        if len(pos) < 4:
            continue
        uses = _to_int(it.get("uses"))
        usage = it.get("use_for")
        if isinstance(usage, str):
            usage = [usage]
        out.append({
            "id": str(it.get("id") or ("h." + _hash16(pos)[:10])),
            "name": str(it.get("name") or pos[:20]),
            "type": "历史",
            "positive": pos,
            "negative": "",
            "use_for": [str(x) for x in (usage or []) if str(x)] or ["文生图"],
            "uses": uses,
            "created": str(it.get("created") or ""),
            "updated": str(it.get("updated") or ""),
            "hash": str(it.get("hash") or _hash16(pos)),
            "kind": "history",
        })
    out.sort(key=lambda e: e.get("updated") or "", reverse=True)
    return out


def _write_history(vault, items):
    _write_store(vault, HISTORY_FILE, {"version": 1, "items": items[:HISTORY_CAP]})


def _phrase_items(vault):
    """首次调用时从随包的 phrases_seed.json 播种（只在 phrases.json 不存在时做）。"""
    path = _store_path(vault, PHRASES_FILE)
    if not os.path.exists(path):
        with _store_lock:
            # 两个请求同时第一次打开词库：只让一个播种，另一个直接读结果
            if not os.path.exists(path):
                seed_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), PHRASES_SEED)
                seed = []
                try:
                    with open(seed_path, encoding="utf-8") as f:
                        seed = json.load(f)
                except (OSError, ValueError):
                    seed = []
                items = []
                seen = set()
                now = _now()
                for row in seed if isinstance(seed, list) else []:
                    if not isinstance(row, dict):
                        continue
                    pos = str(row.get("positive") or "").strip()
                    if not pos:
                        continue
                    name = str(row.get("name") or pos).strip() or pos
                    group = str(row.get("group") or PHRASE_GROUP_FALLBACK).strip() or PHRASE_GROUP_FALLBACK
                    cat = str(row.get("category") or "").strip() or PHRASE_CAT_FALLBACK
                    base = "p." + _hash16("%s|%s|%s" % (group, cat, pos))[:10]
                    pid, n = base, 2
                    while pid in seen:
                        pid = "%s_%d" % (base, n)
                        n += 1
                    seen.add(pid)
                    items.append({
                        "id": pid, "name": name, "positive": pos, "type": "词条",
                        "group": group, "category": cat, "pinned": False, "uses": 0,
                        "created": now, "updated": now, "hash": _hash16(pos),
                    })
                if items:
                    try:
                        _write_store(vault, PHRASES_FILE, {"version": 1, "items": items})
                    except OSError as e:
                        print("[kedou词库] 短词库初始化失败（不影响长语库）：%s" % e)
                return items

    data = _read_store(vault, PHRASES_FILE, {"version": 1, "items": []})
    raw = data.get("items") if isinstance(data, dict) else data
    out = []
    for it in raw if isinstance(raw, list) else []:
        if not isinstance(it, dict):
            continue
        pos = str(it.get("positive") or "").strip()
        if not pos:
            continue
        name = str(it.get("name") or pos).strip() or pos
        group = str(it.get("group") or "").strip() or PHRASE_GROUP_FALLBACK
        cat = str(it.get("category") or "").strip() or PHRASE_CAT_FALLBACK
        if cat == PHRASE_CAT_FALLBACK:
            group = PHRASE_GROUP_FALLBACK
        out.append({
            "id": str(it.get("id") or ("p." + _hash16(pos)[:10])),
            "name": name, "positive": pos, "type": "词条",
            "group": group,
            "category": cat,
            "pinned": bool(it.get("pinned")),
            "uses": _to_int(it.get("uses")),
            "created": str(it.get("created") or ""),
            "updated": str(it.get("updated") or ""),
            "hash": str(it.get("hash") or _hash16(pos)),
            "kind": "phrase",
        })
    return out


def _write_phrases(vault, items):
    _write_store(vault, PHRASES_FILE, {"version": 1, "items": items})


# ---------------------------------------------------------------- 分类（语库 / 词库共用）
# 分类不写进每一条正文里，而是单独记一份「用户手动建过的分类」：
# 这样即使分类下还没有条目，标签也会留在面板上，不会一刷新就消失。
def _cat_name(value):
    return " ".join(str(value or "").splitlines()).strip()[:60]


def _category_store(vault):
    data = _read_store(vault, CATEGORIES_FILE, {"version": 1, "prompts": [], "phrases": []})
    if not isinstance(data, dict):
        data = {}
    prompts, phrases = [], []
    raw_p = data.get("prompts")
    for x in raw_p if isinstance(raw_p, list) else []:
        name = _cat_name(x)
        if name and name not in prompts:
            prompts.append(name)
    raw_s = data.get("phrases")
    for x in raw_s if isinstance(raw_s, list) else []:
        if not isinstance(x, dict):
            continue
        name = _cat_name(x.get("name"))
        group = str(x.get("group") or "").strip() or PHRASE_GROUP_FALLBACK
        if name and not any(p["group"] == group and p["name"] == name for p in phrases):
            phrases.append({"group": group, "name": name})
    return {"version": 1, "prompts": prompts, "phrases": phrases}


def _write_categories(vault, cats):
    _write_store(vault, CATEGORIES_FILE, cats)


def list_categories(scope=""):
    vault = vault_dir()
    if not vault:
        return {"ok": False, "error": last_error() or "词库目录不可用", "categories": []}
    cats = _category_store(vault)
    if scope == "prompts":
        return {"ok": True, "scope": "prompts", "categories": cats["prompts"]}
    if scope == "phrases":
        return {"ok": True, "scope": "phrases", "categories": cats["phrases"]}
    return dict({"ok": True}, **cats)


def add_category(scope, name, group=""):
    """新建一个分类；只是标签，不会凭空生成条目。"""
    scope = "phrases" if str(scope or "") == "phrases" else "prompts"
    name = _cat_name(name)
    if not name:
        return {"ok": False, "error": "分类名不能为空"}
    vault = vault_dir()
    if not vault:
        return {"ok": False, "error": last_error() or "词库目录不可用"}
    with _store_lock:
        cats = _category_store(vault)
        if scope == "prompts":
            if name not in cats["prompts"]:
                cats["prompts"].append(name)
        else:
            group = str(group or "").strip() or PHRASE_GROUP_FALLBACK
            if not any(x["group"] == group and x["name"] == name for x in cats["phrases"]):
                cats["phrases"].append({"group": group, "name": name})
        _write_categories(vault, cats)
        return {"ok": True, "scope": scope, "group": group if scope == "phrases" else "",
                "categories": cats[scope]}


def _category_scope(value):
    return "phrases" if str(value or "") == "phrases" else "prompts"


def _rewrite_prompt_categories(vault, old, new):
    """把语库里 category==old 的条目改成 new，返回改了几条。

    分类只存在 frontmatter 的 category 字段里；不把条目一起改掉的话，
    旧名字会从条目里再长出来，面板上就会出现一个删不掉/改了名还回来的标签。
    """
    updates = []
    for e in _walk(vault):
        if (e.get("category") or "") != old:
            continue
        path = os.path.join(vault, *str(e["file"]).split("/"))
        entry = dict(e)
        entry["category"] = new
        updates.append((path, _serialize(entry)))
    return len(updates), updates


def _rewrite_phrase_categories(vault, group, old, new):
    """把某个大组下 category==old 的短词改成 new；改回「未分类」时大组也回「我的词」。"""
    group = str(group or "").strip() or PHRASE_GROUP_FALLBACK
    items = _phrase_items(vault)
    moved = 0
    for it in items:
        if it.get("group") != group or (it.get("category") or "") != old:
            continue
        it["category"] = new
        if new == PHRASE_CAT_FALLBACK:
            it["group"] = PHRASE_GROUP_FALLBACK
        moved += 1
    return moved, items


def _rewrite_prompt_category_store(vault, old, new, remove_old=False):
    """Markdown 条目与分类 JSON 一起更新；固定按 _prompt_lock -> _store_lock 获取。"""
    with _prompt_lock:
        with _store_lock:
            moved, updates = _rewrite_prompt_categories(vault, old, new)
            cats = _category_store(vault)
            if remove_old:
                cats["prompts"] = [c for c in cats["prompts"] if c != old]
            elif old in cats["prompts"]:
                cats["prompts"] = [new if c == old else c for c in cats["prompts"]]
            if new and new not in cats["prompts"]:
                cats["prompts"].append(new)
            updates.append((_store_path(vault, CATEGORIES_FILE),
                            json.dumps(cats, ensure_ascii=False, indent=1)))
            _write_files_transaction(updates)
            return moved, cats["prompts"]


def rename_category(scope, old, new, group=""):
    """重命名分类：标签和它下面的条目一起改，条目不会掉回未分类。"""
    scope = _category_scope(scope)
    old, new = _cat_name(old), _cat_name(new)
    if not old or not new:
        return {"ok": False, "error": "分类名不能为空"}
    vault = vault_dir()
    if not vault:
        return {"ok": False, "error": last_error() or "词库目录不可用"}
    group = str(group or "").strip() or PHRASE_GROUP_FALLBACK
    if scope == "phrases" and PHRASE_CAT_FALLBACK in (old, new):
        return {"ok": False, "error": "未分类是系统分类，不能重命名"}
    if old == new:
        cats = _category_store(vault)
        return {"ok": True, "scope": scope, "group": group if scope == "phrases" else "",
                "moved": 0, "categories": cats[scope]}
    if scope == "prompts":
        moved, categories = _rewrite_prompt_category_store(vault, old, new)
        return {"ok": True, "scope": scope, "group": "", "moved": moved,
                "categories": categories}
    with _store_lock:
        moved, items = _rewrite_phrase_categories(vault, group, old, new)
        cats = _category_store(vault)
        keep = []
        for x in cats["phrases"]:
            if x["group"] == group and x["name"] == old:
                x = {"group": group, "name": new}
            if not any(k["group"] == x["group"] and k["name"] == x["name"] for k in keep):
                keep.append(x)
        cats["phrases"] = keep
        updates = []
        if moved:
            updates.append((_store_path(vault, PHRASES_FILE),
                            json.dumps({"version": 1, "items": items}, ensure_ascii=False, indent=1)))
        updates.append((_store_path(vault, CATEGORIES_FILE),
                        json.dumps(cats, ensure_ascii=False, indent=1)))
        _write_files_transaction(updates)
        return {"ok": True, "scope": scope, "group": group, "moved": moved,
                "categories": cats[scope]}


def delete_category(scope, name, group=""):
    """删除分类：先把条目挪回未分类（语库为空分类，词库为「我的词 · 未分类」），再摘掉标签。

    不删条目本身 —— 用户删的是「分类」这个整理维度，正文还在，随时能重新归类。
    """
    scope = _category_scope(scope)
    name = _cat_name(name)
    if not name:
        return {"ok": False, "error": "分类名不能为空"}
    vault = vault_dir()
    if not vault:
        return {"ok": False, "error": last_error() or "词库目录不可用"}
    group = str(group or "").strip() or PHRASE_GROUP_FALLBACK
    if scope == "phrases" and name == PHRASE_CAT_FALLBACK:
        return {"ok": False, "error": "未分类是系统分类，不能删除"}
    if scope == "prompts":
        moved, categories = _rewrite_prompt_category_store(vault, name, "", remove_old=True)
        return {"ok": True, "scope": scope, "group": "", "moved": moved,
                "categories": categories}
    with _store_lock:
        moved, items = _rewrite_phrase_categories(vault, group, name, PHRASE_CAT_FALLBACK)
        cats = _category_store(vault)
        cats["phrases"] = [
            x for x in cats["phrases"]
            if not (x["group"] == group and x["name"] == name)
        ]
        updates = []
        if moved:
            updates.append((_store_path(vault, PHRASES_FILE),
                            json.dumps({"version": 1, "items": items}, ensure_ascii=False, indent=1)))
        updates.append((_store_path(vault, CATEGORIES_FILE),
                        json.dumps(cats, ensure_ascii=False, indent=1)))
        _write_files_transaction(updates)
        return {"ok": True, "scope": scope, "group": group, "moved": moved,
                "categories": cats[scope]}


def _history_to_trash(vault, files):
    """旧历史笔记迁走后放进 .trash（可找回），不留在 Obsidian 的笔记树里。"""
    tdir = _trash_dir(vault)
    try:
        os.makedirs(tdir, exist_ok=True)
    except OSError:
        return
    for full in files:
        try:
            stem = os.path.splitext(os.path.basename(full))[0]
            dest = os.path.join(tdir, os.path.basename(full))
            n = 2
            while os.path.exists(dest):
                dest = os.path.join(tdir, "%s_%d.md" % (stem, n))
                n += 1
            shutil.move(full, dest)
        except OSError as e:
            print("[kedou词库] 旧历史笔记移动失败：%s（%s）" % (full, e))
            return


def _migrate_history(vault):
    """把旧版本 `type=历史` 的 .md 迁进 history.json，再把笔记移到 .trash。

    迁移后语库里不会再出现历史条目；重复调用只做一次（进程内按库路径记）。
    """
    key = os.path.normcase(os.path.abspath(vault))
    if key in _state["migrated"]:
        return
    old = []
    for e in _walk(vault):
        rel = str(e.get("file") or "")
        first = rel.split("/")[0] if rel else ""
        if e.get("type") == "历史" or first == HISTORY_DIR:
            old.append(e)
    if not old:
        try:
            hd = os.path.join(vault, HISTORY_DIR)
            if os.path.isdir(hd) and not os.listdir(hd):
                os.rmdir(hd)
        except OSError:
            pass
        _state["migrated"].add(key)
        return
    with _store_lock:
        items = _history_items(vault)
        known = {it["hash"] for it in items}
        now = _now()
        for e in old:
            if e["hash"] not in known:
                known.add(e["hash"])
                items.append({
                    "id": "h." + e["hash"][:10],
                    "name": e.get("name") or (e.get("positive") or "")[:20],
                    "type": "历史",
                    "positive": e.get("positive") or "",
                    "negative": "",
                    "use_for": e.get("use_for") or ["文生图"],
                    "uses": _to_int(e.get("uses")),
                    "created": e.get("created") or now,
                    "updated": e.get("updated") or now,
                    "hash": e["hash"],
                })
        items.sort(key=lambda x: x.get("updated") or "", reverse=True)
        _write_history(vault, items)
    _state["migrated"].add(key)
    _history_to_trash(vault, [os.path.join(vault, *str(e["file"]).split("/")) for e in old])
    try:
        hd = os.path.join(vault, HISTORY_DIR)
        if os.path.isdir(hd) and not os.listdir(hd):
            os.rmdir(hd)                            # 空的旧历史目录也收走，Obsidian 里不再多一个空文件夹
    except OSError:
        pass
    print("[kedou词库] 已迁移 %d 条旧历史到 %s" % (len(old), HISTORY_FILE))


# ─────────────────────────── 解析 / 序列化 ───────────────────────────

def _split_fm(text):
    m = _FM_RE.match(text)
    if not m:
        return {}, text
    raw = m.group(1)
    body = text[m.end():]
    if yaml is not None:
        try:
            meta = yaml.safe_load(raw)
            return (meta if isinstance(meta, dict) else {}), body
        except Exception:                               # noqa: BLE001
            return None, body                           # None = yaml 解析失败
    # 手写兜底（仅 key: value / 单行列表）
    meta = {}
    key = None
    for line in raw.splitlines():
        if re.match(r"^\s*-\s+", line) and key:
            meta.setdefault(key, []).append(line.split("-", 1)[1].strip())
        elif ":" in line:
            key, val = line.split(":", 1)
            key, val = key.strip(), val.strip()
            if val.startswith("[") and val.endswith("]"):
                meta[key] = [x.strip() for x in val[1:-1].split(",") if x.strip()]
            elif val:
                meta[key] = val
            else:
                meta[key] = []
    return meta, body


def _sections(body):
    """按 '# Positive' 等一级标题切段（沿用 vault 既有约定）。"""
    marks = list(_SECTION_RE.finditer(body))
    res = {}
    if not marks:
        res["_pre"] = body.strip()
        return res
    head = body[: marks[0].start()].strip()
    if head:
        res["_pre"] = head
    for i, m in enumerate(marks):
        end = marks[i + 1].start() if i + 1 < len(marks) else len(body)
        res[m.group(1).strip().lower()] = body[m.end():end].strip()
    return res


def _parse_entry(path, rel):
    try:
        st = os.stat(path)
        hit = _cache.get(path)
        if hit and hit[0] == st.st_mtime_ns and hit[1] == st.st_size:
            return hit[2]
        # errors="replace"：GBK/UTF-16 手改文件也不能让整个 /ps/prompts 挂掉
        with open(path, encoding="utf-8-sig", errors="replace") as f:
            text = f.read()
        meta, body = _split_fm(text)
        if meta is None:
            # frontmatter 坏了也保留正文：至少能在列表里看到并删掉，而不是永久隐身
            print("[kedou词库] frontmatter 解析失败，按无 meta 处理：%s" % rel)
            meta = {}
        secs = _sections(body)
        positive = secs.get("positive") or (secs.get("_pre", "") if "negative" not in secs else "")

        def _strlist(v):
            if isinstance(v, list):
                return [str(x) for x in v]
            return [str(v)] if v else []

        entry = {
            "id": str(meta.get("id") or os.path.splitext(os.path.basename(path))[0]),
            "name": str(meta.get("name") or os.path.splitext(os.path.basename(path))[0]),
            "type": str(meta.get("type") or "精选"),
            "category": str(meta.get("category") or ""),
            "dir": rel.split("/")[0] if "/" in rel else "",
            "models": _strlist(meta.get("models")),
            "tags": _strlist(meta.get("tags")),
            "priority": _to_int(meta.get("priority")),
            "pinned": bool(meta.get("pinned")),
            "enabled": meta.get("enabled", True) is not False,
            "uses": _to_int(meta.get("uses")),
            "created": str(meta.get("created") or ""),
            "updated": str(meta.get("updated") or ""),
            "positive": positive,
            "negative": secs.get("negative", ""),
            "description": secs.get("description", ""),
            "note": secs.get("use", ""),
            "use_for": _strlist(meta.get("usage")) or ["文生图"],
            "avoid": secs.get("avoid", ""),
            "related": secs.get("related", ""),
            "file": rel,
            "hash": hashlib.sha256(positive.encode("utf-8")).hexdigest()[:16],
        }
        _cache[path] = (st.st_mtime_ns, st.st_size, entry)
        return entry
    except Exception as e:                              # noqa: BLE001
        # 单个坏文件不能拖垮整个列表：跳过并留下可排查的日志
        print("[kedou词库] 读取失败，跳过：%s（%s: %s）" % (rel, type(e).__name__, e))
        return None


def _serialize(entry):
    fm = ["id: %s" % _yaml_scalar(entry["id"]), "type: %s" % _yaml_scalar(entry["type"])]
    if entry.get("category"):
        fm.append("category: %s" % _yaml_scalar(entry["category"]))
    fm.append("name: %s" % _yaml_scalar(entry["name"]))
    for k in ("models", "tags"):
        v = entry.get(k) or []
        fm.append("%s:" % k)
        fm.extend("  - %s" % _yaml_scalar(x) for x in v)
    fm.append("priority: %d" % _to_int(entry.get("priority")))
    fm.append("pinned: %s" % ("true" if entry.get("pinned") else "false"))
    fm.append("enabled: %s" % ("true" if entry.get("enabled", True) else "false"))
    fm.append("uses: %d" % _to_int(entry.get("uses")))
    fm.append("usage:")
    fm.extend("  - %s" % _yaml_scalar(x) for x in (entry.get("use_for") or ["文生图"]))
    if entry.get("created"):
        fm.append("created: %s" % _yaml_scalar(entry["created"]))
    fm.append("updated: %s" % _yaml_scalar(entry.get("updated") or time.strftime("%Y-%m-%d")))
    body = "# Positive\n%s\n" % (entry.get("positive") or "").strip()
    for head, key in (("# Negative", "negative"), ("# Description", "description"),
                      ("# Use", "note"), ("# Avoid", "avoid"), ("# Related", "related")):
        seg = (entry.get(key) or "").strip()
        if seg:
            body += "\n%s\n%s\n" % (head, seg)
    return "---\n" + "\n".join(fm) + "\n---\n\n" + body


def _retry_locked(fn, *args, tries=6):
    """跑一个会动文件的函数，撞上 Windows 的"瞬时独占"就短退避重试。

    词库目录常在同步盘 / Obsidian 索引范围内（本机 D:\\知识库 里的 .md 全是
    ReparsePoint），同步客户端、杀毒实时扫描、编辑器保存都能在几百毫秒内独占那个
    文件，于是 os.replace / shutil.move 直接 WinError 5。这类锁重试就过去了 ——
    为一次「使用计数 +1」把 500 甩给面板不值得。最多累计等 0.84s。
    """
    for i in range(tries):
        try:
            return fn(*args)
        except PermissionError as e:
            if i == tries - 1:
                raise OSError("写词库失败：文件正被其它程序占用或只读（同步盘 / Obsidian / 杀毒），"
                              "请让它先同步完再试 —— %s" % (args[-1] if args else "")) from e
            time.sleep(0.04 * (i + 1))


def _atomic_write(path, content):
    d = os.path.dirname(path)
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(content)
        _retry_locked(os.replace, tmp, path)
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def _write_files_transaction(updates):
    originals = []
    for path, _content in updates:
        try:
            with open(path, "rb") as handle:
                originals.append((path, handle.read()))
        except FileNotFoundError:
            originals.append((path, None))
    written = []
    try:
        for path, content in updates:
            _atomic_write(path, content)
            written.append(path)
    except Exception:
        for path, original in reversed(originals):
            try:
                if original is None:
                    try:
                        os.remove(path)
                    except FileNotFoundError:
                        pass
                else:
                    _atomic_write(path, original.decode("utf-8"))
            except OSError as rollback_error:
                print("[kedou词库] 分类变更回滚失败：%s（%s）" % (path, rollback_error))
        raise
    else:
        for path, _content in updates:
            _cache.pop(path, None)


def _slug(name):
    s = _BAD_FN.sub("", str(name or "")).strip().strip(".")
    return s or "未命名"


def _walk(vault):
    out = []
    for root, dirs, files in os.walk(vault):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        for fn in files:
            if not fn.lower().endswith(".md"):
                continue
            full = os.path.join(root, fn)
            rel = os.path.relpath(full, vault).replace("\\", "/")
            e = _parse_entry(full, rel)
            if e:
                out.append(e)
    return out


def _backup_daily(vault):
    """首次访问时压一次整库 zip，保留最近 BACKUP_KEEP 份。备份落在库目录内部的 .backup，
    不再往上一级目录写 —— 用户可能把库存为自己的 Obsidian vault，那里不该多出兄弟目录。

    始终先写同目录临时 ZIP，testzip 通过后才原子 replace；失败不标记完成，下次会重试。
    """
    today = time.strftime("%Y-%m-%d")
    key = (vault, today)
    with _backup_lock:
        if key in _state["backups"]:
            return
        bdir = _backup_dir(vault)
        dest = os.path.join(bdir, "prompts_%s.zip" % today)
        tmp = None
        try:
            os.makedirs(bdir, exist_ok=True)
            sources = []
            for root, dirs, files in os.walk(vault):
                dirs[:] = [d for d in dirs if not d.startswith(".")]
                for fn in files:
                    if fn.lower().endswith(".md"):
                        full = os.path.join(root, fn)
                        sources.append((full, os.path.relpath(full, vault).replace("\\", "/")))
            # .kedou 是隐藏目录，上面的 walk 不会进去；词库/历史是用户数据，单独补进备份
            for extra in (PHRASES_FILE, HISTORY_FILE, CATEGORIES_FILE, "image_sets.json", "av_sets.json"):
                full = _store_path(vault, extra)
                if os.path.isfile(full):
                    sources.append((full, STORE_DIR + "/" + extra))

            needs_build = not os.path.isfile(dest)
            if not needs_build:
                # 兼容旧版本可能留下的空/缺条目 ZIP：CRC 正确还不够，源文件必须都在。
                try:
                    with zipfile.ZipFile(dest, "r") as z:
                        bad = z.testzip()
                        names = set(z.namelist())
                    needs_build = bad is not None or not {arc for _full, arc in sources}.issubset(names)
                except (OSError, zipfile.BadZipFile, RuntimeError):
                    needs_build = True
            if needs_build:
                fd, tmp = tempfile.mkstemp(dir=bdir, prefix=".prompts_%s-" % today, suffix=".tmp")
                os.close(fd)
                with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as z:
                    for full, arc in sources:
                        z.write(full, arc)
                with zipfile.ZipFile(tmp, "r") as z:
                    bad = z.testzip()
                    if bad is not None:
                        raise zipfile.BadZipFile("备份条目校验失败：%s" % bad)
                os.replace(tmp, dest)
                tmp = None
            _state["backups"].add(key)
        except Exception as e:                              # noqa: BLE001
            print("[kedou词库] 备份失败（不影响使用，下次会重试）：%s" % e)
        finally:
            if tmp:
                try:
                    os.remove(tmp)
                except OSError:
                    pass

        if key not in _state["backups"]:
            return
        try:
            olds = sorted(f for f in os.listdir(bdir)
                          if f.startswith("prompts_") and f.endswith(".zip"))
            for old in olds[:-BACKUP_KEEP]:
                os.remove(os.path.join(bdir, old))
        except OSError as e:
            print("[kedou词库] 旧备份清理失败（不影响使用）：%s" % e)


# ─────────────────────────── 对外操作 ───────────────────────────

def list_prompts(q_type="", q_dir="", tag="", model="", q="", use=""):
    vault = vault_dir()
    if not vault:
        return dict({"ok": False, "error": last_error() or "词库目录不可用", "items": [],
                     "dirs": [], "types": [], "categories": [], "count": 0}, **vault_info())
    # 兼容旧调用方：显式要 type=历史 时只返回历史（从 JSON 读），默认列表里永远没有历史
    if q_type == "历史":
        items = _history_items(vault)
        if use:
            items = [e for e in items if use in e["use_for"]]
        if q:
            ql = q.lower()
            items = [e for e in items if ql in e["name"].lower() or ql in e["positive"].lower()]
        return dict({"ok": True, "items": items, "dirs": [], "types": ["历史"],
                     "categories": [], "count": len(items)}, **vault_info())
    _backup_daily(vault)
    items = [e for e in _walk(vault) if e["type"] != "历史"]
    if use:
        items = [e for e in items if use in e["use_for"]]
    if q_dir:
        items = [e for e in items if e["dir"] == q_dir]
    if tag:
        items = [e for e in items if any(tag in t for t in e["tags"])]
    if model:
        items = [e for e in items if any(model.lower() in m.lower() for m in e["models"])]
    if q:
        ql = q.lower()
        items = [e for e in items if ql in e["name"].lower() or ql in e["positive"].lower()
                 or any(ql in t.lower() for t in e["tags"])]
    # pinned 优先 → priority 降 → updated 降：用连续稳定排序表达
    items.sort(key=lambda e: (not e["pinned"], -e["priority"], e["updated"] or "", e["name"]))
    items.sort(key=lambda e: e["updated"], reverse=True)
    items.sort(key=lambda e: e["priority"], reverse=True)
    items.sort(key=lambda e: (not e["pinned"],))
    dirs = sorted({e["dir"] for e in items if e["dir"]})
    types = sorted({e["type"] for e in items})
    # 分类 = 条目里已有的 + 用户手动建过但还没放东西的（空分类也要留在面板上）
    cats = {e["category"] for e in items if e.get("category")}
    cats.update(_category_store(vault)["prompts"])
    return dict({"ok": True, "items": items, "dirs": dirs, "types": types,
                 "categories": sorted(cats), "count": len(items)}, **vault_info())


def _find_path(vault, pid):
    if not pid or not _ID_RE.match(pid):
        return None, None
    for root, dirs, files in os.walk(vault):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        for fn in files:
            if not fn.lower().endswith(".md"):
                continue
            full = os.path.join(root, fn)
            rel = os.path.relpath(full, vault).replace("\\", "/")
            e = _parse_entry(full, rel)
            if e and e["id"] == pid:
                return full, e
    return None, None


def _save_prompt_md(body, vault):
    """save_prompt 的 Markdown 部分；调用方必须持有 _prompt_lock。"""
    pid = str(body.get("id") or "").strip()
    now = time.strftime("%Y-%m-%d")
    if pid:
        path, old = _find_path(vault, pid)
        if path is None:
            return {"ok": False, "error": "条目不存在"}
        entry = dict(old)
        for k in ("name", "type", "category", "positive", "negative", "description",
                  "note", "avoid", "related"):
            if k in body:
                entry[k] = str(body[k] or "")
        for k in ("tags", "models"):
            if k in body:
                entry[k] = [str(x) for x in (body[k] or [])]
        if "usage" in body:
            entry["use_for"] = [str(x) for x in (body["usage"] or [])] or ["文生图"]
        if "priority" in body:
            entry["priority"] = _to_int(body.get("priority"))
        if "pinned" in body:
            entry["pinned"] = bool(body["pinned"])
        if "enabled" in body:
            entry["enabled"] = bool(body["enabled"])
        entry["updated"] = now
        entry["hash"] = hashlib.sha256(entry["positive"].encode("utf-8")).hexdigest()[:16]
        # 改名 → 文件跟着显示名走（id 不变）
        new_stem = _slug(entry["name"])
        new_path = os.path.join(os.path.dirname(path), new_stem + ".md")
        if (os.path.abspath(new_path) != os.path.abspath(path)
                and os.path.exists(new_path)):
            # 同名文件属于另一条词条：另起 _2/_3，绝不能覆盖别人的内容
            new_path = _unique_path(os.path.dirname(path), new_stem)
        if not _inside(vault, new_path):
            return {"ok": False, "error": "目标路径越出词库目录"}
        content = _serialize(entry)
        _atomic_write(new_path, content)
        if os.path.abspath(new_path) != os.path.abspath(path):
            try:
                os.remove(path)
            except OSError as e:
                try:
                    os.remove(new_path)
                except OSError as rollback_error:
                    print("[kedou词库] 改名回滚失败：%s（%s）" % (new_path, rollback_error))
                return {"ok": False, "error": "改名失败，旧文件仍保留：%s" % e}
        _cache.pop(path, None)
        rel = os.path.relpath(new_path, vault).replace("\\", "/")
        return {"ok": True, "item": _parse_entry(new_path, rel)}
    # 新建
    name = " ".join(str(body.get("name") or "").splitlines()).strip()
    positive = str(body.get("positive") or "").strip()
    if not name or not positive:
        return {"ok": False, "error": "短名和提示词正文不能为空"}
    # 去重：正文 hash 撞了直接返回已有条目（同时把新用途并进去）
    h = hashlib.sha256(positive.encode("utf-8")).hexdigest()[:16]
    for e in _walk(vault):
        if e["type"] == "历史":
            continue
        if e["hash"] == h:
            if "usage" in body:
                add = [str(x) for x in (body.get("usage") or []) if str(x).strip()]
                merged = list(dict.fromkeys((e.get("use_for") or []) + add))
                if merged != (e.get("use_for") or []):
                    p, old = _find_path(vault, e["id"])
                    if old:
                        # 不直接改 _cache 里的对象：写盘失败时内存状态也必须保持原样。
                        updated = dict(old)
                        updated["use_for"] = merged
                        _atomic_write(p, _serialize(updated))
                        _cache.pop(p, None)
                        e = updated
            return {"ok": True, "item": e, "deduped": True}
    etype = str(body.get("type") or "精选")
    raw_dir = str(body.get("dir") or "").strip()
    base_dir = _safe_subdir(raw_dir) if raw_dir else "99_未分类"
    if base_dir is None:
        return {"ok": False, "error": "目录不合法（不能是绝对路径或包含 ..）"}
    stem = _slug(name)
    dir_path = os.path.join(vault, *base_dir.split("/")) if base_dir else vault
    path = _unique_path(dir_path, stem)
    if not _inside(vault, path):
        return {"ok": False, "error": "目标路径越出词库目录"}
    entry = {
        "id": "%s.%s" % (etype, h[:8]),
        "name": name, "type": etype, "category": str(body.get("category") or ""),
        "models": [str(x) for x in (body.get("models") or [])],
        "tags": [str(x) for x in (body.get("tags") or [])],
        "priority": _to_int(body.get("priority")), "pinned": bool(body.get("pinned")),
        "enabled": True, "uses": 0, "created": now, "updated": now,
        "positive": positive, "negative": str(body.get("negative") or ""),
        "description": str(body.get("description") or ""),
        "use_for": [str(x) for x in (body.get("usage") or [])] or ["文生图"],
    }
    _atomic_write(path, _serialize(entry))
    rel = os.path.relpath(path, vault).replace("\\", "/")
    return {"ok": True, "item": _parse_entry(path, rel)}


def save_prompt(body):
    vault = vault_dir()
    if not vault:
        return {"ok": False, "error": last_error() or "词库目录不可用"}
    # 历史只进 JSON，不再生成 .md。旧版 PS 面板仍按 type=历史 调这个接口，这里做一次转发。
    # 在获取 Markdown 锁前转发，避免 _prompt_lock -> _store_lock 的嵌套锁顺序。
    if str(body.get("type") or "") == "历史":
        return save_history(str(body.get("positive") or ""), _usage_list(body.get("usage")))
    with _prompt_lock:
        return _save_prompt_md(body, vault)


def _looks_like_history_text(text):
    """自动历史的兜底过滤：数字列表 / JSON 配置不是提示词，不写进历史。

    前端已经只收多行文本控件（web/promptlib.js 的 isMultilineTextWidget /
    looksLikePrompt）；这里再拦一道，旧前端标签页或直接调 /ps/prompts/history
    的调用方也不会把参数值存成历史。
    """
    s = (text or "").strip()
    if len(s) < 4:
        return False
    if _NUM_SCALAR_RE.match(s) or _HIST_NUM_LIST_RE.match(s):
        return False
    if s[:1] in "[{":
        try:
            if isinstance(json.loads(s), (dict, list)):
                return False
        except ValueError:
            pass
    return True


def save_history(positive, usage=None):
    """自动历史：只写 .kedou/history.json，绝不生成 .md。

    同一条提示词按正文 hash 去重（撞了 uses+1、并用途），HISTORY_CAP 条封顶。
    """
    vault = vault_dir()
    if not vault:
        return {"ok": False, "error": last_error() or "词库目录不可用"}
    positive = (positive or "").strip()
    if len(positive) < 4:
        return {"ok": False, "error": "太短，不存历史"}
    if not _looks_like_history_text(positive):
        return {"ok": False, "error": "不像提示词，不存历史"}
    usages = _usage_list(usage)
    h = _hash16(positive)
    now = _now()
    with _store_lock:
        items = _history_items(vault)
        for it in items:
            if it["hash"] == h:
                it["uses"] = _to_int(it.get("uses")) + 1
                it["updated"] = now
                if usages:
                    it["use_for"] = list(dict.fromkeys((it.get("use_for") or []) + usages))
                items.sort(key=lambda x: x.get("updated") or "", reverse=True)
                _write_history(vault, items)
                return {"ok": True, "item": it, "deduped": True}
        name = " ".join((positive[:20] + ("…" if len(positive) > 20 else "")).splitlines()).strip()
        it = {
            "id": "h." + h[:10], "name": name, "type": "历史", "positive": positive,
            "negative": "", "use_for": usages or ["文生图"],
            "uses": 1, "created": now, "updated": now, "hash": h,
        }
        items.insert(0, it)
        items.sort(key=lambda x: x.get("updated") or "", reverse=True)
        _write_history(vault, items)
        return {"ok": True, "item": it}


def list_history(use="", q=""):
    vault = vault_dir()
    if not vault:
        return {"ok": False, "error": last_error() or "词库目录不可用", "items": [], "count": 0}
    items = _history_items(vault)
    if use:
        items = [e for e in items if use in e["use_for"]]
    if q:
        ql = q.lower()
        items = [e for e in items if ql in e["name"].lower() or ql in e["positive"].lower()]
    return dict({"ok": True, "items": items, "count": len(items)}, **vault_info())


def delete_history(pid):
    vault = vault_dir()
    if not vault:
        return {"ok": False, "error": last_error() or "词库目录不可用"}
    with _store_lock:
        items = _history_items(vault)
        keep = [it for it in items if it["id"] != pid]
        if len(keep) == len(items):
            return {"ok": False, "error": "条目不存在"}
        _write_history(vault, keep)
    return {"ok": True}


def clear_history():
    vault = vault_dir()
    if not vault:
        return {"ok": False, "error": last_error() or "词库目录不可用"}
    with _store_lock:
        _write_history(vault, [])
    return {"ok": True, "cleared": True}


# ─────────────────────────── 词库（短词/标签） ───────────────────────────

def list_phrases(q="", category="", group=""):
    vault = vault_dir()
    if not vault:
        return {"ok": False, "error": last_error() or "词库目录不可用",
                "items": [], "categories": [], "groups": [], "count": 0}
    items = _phrase_items(vault)
    # 置顶优先、再按更新时间：新保存/移入的词（尤其「未分类」）总排在前面，
    # 不会因为「全部」只渲染前 400 条而找不到。
    items.sort(key=lambda x: (bool(x.get("pinned")), x.get("updated") or ""),
               reverse=True)
    cats, groups = [], []
    for it in items:
        if it["group"] not in groups:
            groups.append(it["group"])
        key = (it["group"], it["category"])
        if key not in cats:
            cats.append(key)
    # 手动新建但还没放词的分类也要出现，否则用户建完一刷新就看不见了
    for c in _category_store(vault)["phrases"]:
        if c["group"] not in groups:
            groups.append(c["group"])
        key = (c["group"], c["name"])
        if key not in cats:
            cats.append(key)
    # 新建/移入的词默认落在「我的词 · 未分类」，即使当前还是空的也要能选到
    if PHRASE_GROUP_FALLBACK not in groups:
        groups.append(PHRASE_GROUP_FALLBACK)
    if (PHRASE_GROUP_FALLBACK, PHRASE_CAT_FALLBACK) not in cats:
        cats.append((PHRASE_GROUP_FALLBACK, PHRASE_CAT_FALLBACK))
    if group:
        items = [e for e in items if e["group"] == group]
    if category:
        items = [e for e in items if e["category"] == category]
    if q:
        ql = q.lower()
        items = [e for e in items
                 if ql in e["name"].lower() or ql in e["positive"].lower()
                 or ql in e["category"].lower()]
    return dict({"ok": True, "items": items,
                 "categories": [{"group": g, "name": c} for g, c in cats],
                 "groups": groups, "count": len(items)}, **vault_info())


def save_phrase(body):
    vault = vault_dir()
    if not vault:
        return {"ok": False, "error": last_error() or "词库目录不可用"}
    pid = str(body.get("id") or "").strip()
    now = _now()
    with _store_lock:
        items = _phrase_items(vault)
        if pid:
            for it in items:
                if it["id"] != pid:
                    continue
                # 只改客户端真正带上来的字段：右键「置顶」只传 id + pinned
                if "positive" in body:
                    pos = " ".join(str(body.get("positive") or "").splitlines()).strip()
                    if not pos:
                        return {"ok": False, "error": "词的内容不能为空"}
                    it["positive"] = pos[:500]
                    it["hash"] = _hash16(it["positive"])
                if "name" in body:
                    it["name"] = " ".join(str(body.get("name") or "").splitlines()).strip() or it["positive"][:24]
                if "category" in body:
                    it["category"] = " ".join(str(body.get("category") or "").splitlines()).strip() or PHRASE_CAT_FALLBACK
                if "group" in body and str(body.get("group") or "").strip():
                    it["group"] = str(body["group"]).strip()
                if "pinned" in body:
                    it["pinned"] = bool(body["pinned"])
                # 「未分类」固定归属「我的词」，不跟着旧分组飘
                if it["category"] == PHRASE_CAT_FALLBACK:
                    it["group"] = PHRASE_GROUP_FALLBACK
                # 分类被改到一个已有分类时，沿用那个分类所属的大组，避免分裂
                if "category" in body and "group" not in body and it["category"] != PHRASE_CAT_FALLBACK:
                    moved = [x for x in items if x["id"] != pid and x["category"] == it["category"]]
                    if moved:
                        it["group"] = moved[0]["group"]
                it["updated"] = now
                _write_phrases(vault, items)
                return {"ok": True, "item": it}
            return {"ok": False, "error": "词条不存在"}
        # 新建
        name = " ".join(str(body.get("name") or "").splitlines()).strip()
        positive = " ".join(str(body.get("positive") or "").splitlines()).strip()
        cat_in = " ".join(str(body.get("category") or "").splitlines()).strip() or PHRASE_CAT_FALLBACK
        if not positive:
            return {"ok": False, "error": "词的内容不能为空"}
        positive = positive[:500]
        if not name:
            name = positive[:24]
        # 同组同分类下同一内容直接复用
        for it in items:
            if it["positive"] == positive and it["category"] == cat_in:
                return {"ok": True, "item": it, "deduped": True}
        group = str(body.get("group") or "").strip()
        if cat_in == PHRASE_CAT_FALLBACK:
            group = PHRASE_GROUP_FALLBACK
        if not group:
            same = [x for x in items if x["category"] == cat_in and cat_in]
            group = same[0]["group"] if same else PHRASE_GROUP_FALLBACK
        it = {
            "id": "p." + uuid.uuid4().hex[:10],
            "name": name, "positive": positive, "type": "词条",
            "group": group, "category": cat_in, "pinned": bool(body.get("pinned")),
            "uses": 0, "created": now, "updated": now, "hash": _hash16(positive),
        }
        items.append(it)
        _write_phrases(vault, items)
        return {"ok": True, "item": it}


def delete_phrase(pid):
    vault = vault_dir()
    if not vault:
        return {"ok": False, "error": last_error() or "词库目录不可用"}
    with _store_lock:
        items = _phrase_items(vault)
        gone = [it for it in items if it["id"] == pid]
        if not gone:
            return {"ok": False, "error": "词条不存在"}
        keep = [it for it in items if it["id"] != pid]
        _write_phrases(vault, keep)
        # 短词删了也留一份，删错了能翻回来
        try:
            tdir = _trash_dir(vault)
            os.makedirs(tdir, exist_ok=True)
            with open(os.path.join(tdir, "phrases_deleted.jsonl"), "a", encoding="utf-8") as f:
                f.write(json.dumps({"deleted": _now(), "item": gone[0]}, ensure_ascii=False) + "\n")
        except OSError:
            pass
    return {"ok": True}


def bump_phrase_use(pid):
    vault = vault_dir()
    if not vault:
        return {"ok": False, "error": last_error() or "词库目录不可用"}
    with _store_lock:
        items = _phrase_items(vault)
        for it in items:
            if it["id"] == pid:
                it["uses"] = _to_int(it.get("uses")) + 1
                it["updated"] = _now()
                _write_phrases(vault, items)
                return {"ok": True, "uses": it["uses"]}
    return {"ok": False, "error": "词条不存在"}


def delete_prompt(pid):
    vault = vault_dir()
    if not vault:
        return {"ok": False, "error": last_error() or "词库目录不可用"}
    with _prompt_lock:
        path, entry = _find_path(vault, pid)
        if path is not None:
            tdir = _trash_dir(vault)
            os.makedirs(tdir, exist_ok=True)
            stem = os.path.splitext(os.path.basename(path))[0]
            dest = os.path.join(tdir, os.path.basename(path))
            n = 2
            while os.path.exists(dest):
                dest = os.path.join(tdir, "%s_%d.md" % (stem, n))
                n += 1
            _retry_locked(shutil.move, path, dest)
            _cache.pop(path, None)
            return {"ok": True, "trashed": os.path.basename(dest)}
    # 旧客户端可能把历史 id 发到这里：历史现在是 JSON，走对应的删除。
    # 放到 _prompt_lock 外，历史仍只使用 _store_lock。
    if pid.startswith("h."):
        return delete_history(pid)
    return {"ok": False, "error": "条目不存在"}


def bump_use(pid):
    vault = vault_dir()
    if not vault:
        return {"ok": False, "error": last_error() or "词库目录不可用"}
    with _prompt_lock:
        path, entry = _find_path(vault, pid)
        if path is not None:
            updated = dict(entry)
            updated["uses"] = _to_int(updated.get("uses")) + 1
            _atomic_write(path, _serialize(updated))
            _cache.pop(path, None)
            return {"ok": True, "uses": updated["uses"]}
    # 历史/短词现在不在 .md 里：按 id 前缀兜底，旧前端不用改调用。
    # 不持有 _prompt_lock 调用它们，避免与 _store_lock 形成反向嵌套。
    if pid.startswith("h."):
        with _store_lock:
            items = _history_items(vault)
            for it in items:
                if it["id"] == pid:
                    it["uses"] = _to_int(it.get("uses")) + 1
                    it["updated"] = _now()
                    _write_history(vault, items)
                    return {"ok": True, "uses": it["uses"]}
    elif pid.startswith("p."):
        return bump_phrase_use(pid)
    return {"ok": False, "error": "条目不存在"}


# ─────────────────────────── 路由注册 ───────────────────────────

async def _run(fn, *args):
    """把同步的词库操作丢进线程池，顺手把磁盘异常变成 {ok:false,error}。

    词库函数本来就个个返回 {"ok":…, "error":…}，这里唯一要补的是：文件被占用 /
    没权限时别再往上抛 —— 抛出去就是 ComfyUI 控制台里一长串 traceback，
    面板只拿到一个 500，用户和我们都不知道发生了什么。
    """
    try:
        return await asyncio.to_thread(fn, *args)
    except OSError as e:
        return {"ok": False, "error": str(e) or e.__class__.__name__}


# ── 媒体库（8791）同源代理适配层（2026-12-19，词库接入 P0-4）────────────────
# ComfyUI 8188 不在 8791 的 CORS/可信 Origin 白名单里，前端只打同源 /ps/prompts*；
# 这里用 urllib 转发到 8791 的 /api/*，把响应搬回旧 promptlib.js 认识的字段形状。
# 旧磁盘 .kedou 的语库/历史不再读写（短词 phrases / 短词分类不在此层，仍留本地只读）。
MEDIALIB_ENV = "KEDOU_MEDIALIB_URL"
MEDIALIB_DEFAULT = "http://127.0.0.1:8791"


def medialib_base():
    return (os.environ.get(MEDIALIB_ENV) or MEDIALIB_DEFAULT).rstrip("/")


def _ml_request(method, path, body=None, params=None, timeout=5.0):
    """同步调用媒体库。永远返回 dict；连不上统一「媒体库未连接」。"""
    q = {k: v for k, v in (params or {}).items() if v not in (None, "")}
    url = medialib_base() + path + (("?" + urllib.parse.urlencode(q)) if q else "")
    data = None
    headers = {}
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            if not raw:
                return {"ok": True}
            out = json.loads(raw)
            return out if isinstance(out, dict) else {"ok": False, "error": "媒体库返回异常"}
    except urllib.error.HTTPError as e:
        raw = ""
        try:
            raw = e.read().decode("utf-8", "replace")
        except Exception:                           # noqa: BLE001
            pass
        try:
            d = json.loads(raw) if raw else None
            if isinstance(d, dict) and d.get("error"):
                return {"ok": False, "error": str(d["error"])}
        except Exception:                           # noqa: BLE001
            pass
        return {"ok": False, "error": "媒体库返回 HTTP %s" % e.code}
    except Exception:                               # noqa: BLE001
        return {"ok": False, "error": "媒体库未连接"}


def _ml_epoch(ts, full=False):
    try:
        t = float(ts or 0)
    except (TypeError, ValueError):
        return str(ts or "")
    if t <= 0:
        return ""
    return time.strftime("%Y-%m-%d %H:%M:%S" if full else "%Y-%m-%d", time.localtime(t))


def _ml_prompt_detail(pid):
    if pid in (None, ""):
        return None
    r = _ml_request("GET", "/api/prompts/%s" % urllib.parse.quote(str(pid), safe=""))
    if r.get("ok") and isinstance(r.get("prompt"), dict):
        return r["prompt"]
    return None


def _ml_old_prompt(it, detail=None):
    p = detail if isinstance(detail, dict) else {}
    purpose = str(p.get("purpose") or it.get("purpose") or "")
    positive = p.get("prompt") if isinstance(p.get("prompt"), str) else ""
    if positive == "":
        positive = str(it.get("excerpt") or "")
    models = p.get("models") if isinstance(p.get("models"), list) else it.get("models")
    tags = p.get("tags") if isinstance(p.get("tags"), list) else it.get("tags")
    return {
        "id": str(it.get("id") if it.get("id") is not None else p.get("id") or ""),
        "name": str(p.get("name") or it.get("name") or positive[:20]),
        "type": "精选",
        "category": "",
        "dir": "",
        "models": [str(x) for x in (models or [])],
        "tags": [str(x) for x in (tags or [])],
        "priority": 0,
        "pinned": bool(it.get("favorite") or p.get("favorite")),
        "enabled": True,
        "uses": _to_int(it.get("uses") if it.get("uses") is not None else p.get("uses")),
        "created": _ml_epoch(it.get("created_at") or p.get("created_at")),
        "updated": _ml_epoch(it.get("updated_at") or p.get("updated_at")),
        "positive": positive,
        "negative": str(p.get("negative") if isinstance(p.get("negative"), str) else it.get("negative") or ""),
        "description": str(p.get("notes") or it.get("notes") or ""),
        "note": str(p.get("notes") or it.get("notes") or ""),
        "use_for": [purpose] if purpose else ["文生图"],
        "avoid": "",
        "related": "",
        "file": "",
        "hash": "",
        "purpose": purpose,
        "prompt_id": _to_int(it.get("id") if it.get("id") is not None else p.get("id")),
        "version": _to_int(p.get("current_version")) or 1,
    }


def _ml_old_history(it, detail=None):
    p = detail if isinstance(detail, dict) else {}
    hid = str(it.get("id") if it.get("id") is not None else p.get("id") or "")
    text = str(p.get("text") if isinstance(p.get("text"), str) else it.get("excerpt") or "")
    purpose = str(p.get("purpose") or it.get("purpose") or "")
    name = str(it.get("prompt_name") or text[:20] or "历史").replace("\n", " ")[:40]
    return {
        "id": "h." + hid,
        "name": name,
        "type": "历史",
        "positive": text,
        "negative": str(p.get("negative") or ""),
        "use_for": [purpose] if purpose else ["文生图"],
        "uses": _to_int(it.get("uses")) or 1,
        "created": _ml_epoch(it.get("first_at") or p.get("first_at"), full=True),
        "updated": _ml_epoch(it.get("last_at") or p.get("last_at"), full=True),
        "hash": "",
        "kind": "history",
        "prompt_id": _to_int(p.get("prompt_id") or it.get("prompt_id")),
        "version": _to_int(p.get("prompt_version") or it.get("prompt_version")),
    }


def _ml_list_prompts(params=None):
    q = dict(params or {})
    mp = {}
    for k_src, k_dst in (("q", "q"), ("use", "purpose"), ("usage", "purpose"),
                         ("purpose", "purpose"), ("category", "category"),
                         ("model", "model"), ("tag", "tag"), ("project", "project")):
        v = str(q.get(k_src) or "").strip()
        if v:
            mp[k_dst] = v
    # 旧前端 `/ps/prompts` 不带 usage，取全量后按 use_for 客户端筛；显式带 use/usage 才在服务端筛
    r = _ml_request("GET", "/api/prompts", params=mp)
    if not r.get("ok"):
        err = r.get("error") or "媒体库未连接"
        return {"ok": False, "error": err, "items": [], "dirs": [], "types": [],
                "categories": [], "count": 0, "vault": "媒体库（%s）" % medialib_base(),
                "vault_source": "medialib"}
    items = []
    for it in (r.get("items") or []):
        if not isinstance(it, dict):
            continue
        # 列表只有 excerpt；旧 promptlib.js 点选要整段正文，逐条取详情补全
        detail = _ml_prompt_detail(it.get("id"))
        items.append(_ml_old_prompt(it, detail))
    return {"ok": True, "items": items, "dirs": [], "types": ["精选"], "categories": [],
            "count": len(items), "vault": "媒体库（%s）" % medialib_base(),
            "vault_source": "medialib"}


def _ml_list_history(use="", q=""):
    r = _ml_request("GET", "/api/prompt-history", params={"q": q, "sort": "new"})
    if not r.get("ok"):
        return {"ok": False, "error": r.get("error") or "媒体库未连接", "items": [],
                "count": 0, "vault": "媒体库（%s）" % medialib_base(), "vault_source": "medialib"}
    items = []
    for it in (r.get("items") or []):
        if not isinstance(it, dict):
            continue
        d = _ml_request("GET", "/api/prompt-history/%s" % urllib.parse.quote(str(it.get("id")), safe=""))
        detail = d.get("item") if d.get("ok") and isinstance(d.get("item"), dict) else None
        old = _ml_old_history(it, detail)
        if use and use not in old["use_for"]:
            continue
        items.append(old)
    return {"ok": True, "items": items, "count": len(items), "server_grouped": True,
            "vault": "媒体库（%s）" % medialib_base(), "vault_source": "medialib"}


def _ml_save_prompt(body):
    b = body if isinstance(body, dict) else {}
    old_id = str(b.get("id") or "").strip()
    us = _usage_list(b.get("usage"))
    if old_id:
        if old_id.startswith("h."):
            return {"ok": False, "error": "历史条目不能直接编辑"}
        patch = {}
        if "name" in b:
            patch["name"] = str(b.get("name") or "")
        if "positive" in b:
            patch["prompt"] = str(b.get("positive") or "")
        if "negative" in b:
            patch["negative"] = str(b.get("negative") or "")
        if us:
            patch["purpose"] = us[0]
        if "models" in b:
            patch["models"] = b.get("models") or []
        if "tags" in b:
            patch["tags"] = b.get("tags") or []
        if "pinned" in b:
            patch["favorite"] = bool(b.get("pinned"))
        if "note" in b or "description" in b:
            patch["notes"] = str(b.get("note") if "note" in b else b.get("description") or "")
        if not patch:
            return {"ok": False, "error": "没有可保存的字段"}
        r = _ml_request("PATCH", "/api/prompts/%s" % urllib.parse.quote(old_id, safe=""), patch)
        if not r.get("ok"):
            return {"ok": False, "error": r.get("error") or "保存失败"}
        detail = _ml_prompt_detail(old_id)
        return {"ok": True, "item": _ml_old_prompt({"id": old_id}, detail or patch)}
    name = str(b.get("name") or "").strip()
    positive = str(b.get("positive") or "").strip()
    if not name or not positive:
        return {"ok": False, "error": "短名和提示词正文不能为空"}
    payload = {
        "name": name,
        "prompt": str(b.get("positive") or ""),
        "negative": str(b.get("negative") or ""),
        "purpose": us[0] if us else "",
        "models": b.get("models") or [],
        "tags": b.get("tags") or [],
        "notes": str(b.get("note") or b.get("description") or ""),
    }
    r = _ml_request("POST", "/api/prompts", payload)
    if not r.get("ok"):
        return {"ok": False, "error": r.get("error") or "保存失败"}
    pid = r.get("id")
    detail = _ml_prompt_detail(pid) if pid is not None else None
    return {"ok": True, "item": _ml_old_prompt({"id": pid, "name": name, "purpose": payload["purpose"]}, detail), "deduped": False}


def _ml_use(old_id):
    pid = str(old_id or "").strip()
    if not pid:
        return {"ok": False, "error": "条目不存在"}
    if pid.startswith("h."):
        hid = pid[2:]
        d = _ml_request("GET", "/api/prompt-history/%s" % urllib.parse.quote(hid, safe=""))
        item = d.get("item") if d.get("ok") and isinstance(d.get("item"), dict) else None
        if item and item.get("prompt_id"):
            try:
                hid_num = int(hid)
            except ValueError:
                hid_num = 0
            _ml_request("POST", "/api/prompts/%s/use" % item["prompt_id"], {
                "source": "comfyui", "model": item.get("model") or "",
                "purpose": item.get("purpose") or "", "action": "use",
                "version": item.get("prompt_version") or 0, "history_id": hid_num,
            })
            return {"ok": True, "uses": _to_int(item.get("uses")) or 1}
        return {"ok": True, "uses": _to_int((item or {}).get("uses")) or 1}
    r = _ml_request("POST", "/api/prompts/%s/use" % urllib.parse.quote(pid, safe=""),
                    {"source": "comfyui", "action": "use"})
    if not r.get("ok"):
        return {"ok": False, "error": r.get("error") or "使用计数失败"}
    return {"ok": True, "uses": r.get("uses") or 0}


def _comfy_output_path(filename, subfolder):
    """把 ComfyUI 执行输出的 filename/subfolder 解析成 output 目录内绝对路径（越界/不存在返回空）。"""
    name = str(filename or "").strip().replace("\\", "/").split("/")[-1]
    sub = str(subfolder or "").replace("\\", "/").strip("/")
    if not name or name in (".", ".."):
        return ""
    parts = [p for p in sub.split("/") if p and p != "."]
    if any(p == ".." for p in parts):
        return ""
    root = ""
    try:
        import folder_paths  # noqa: PLC0415
        root = str(folder_paths.get_output_directory() or "")
    except Exception:                                   # noqa: BLE001
        root = ""
    if not root or not os.path.isdir(root):
        return ""
    root_r = os.path.realpath(root)
    full = os.path.realpath(os.path.join(root_r, *parts, name))
    if full != root_r and not full.startswith(root_r + os.sep):
        return ""
    return full if os.path.isfile(full) else ""


def _ml_save_prompt_run(body):
    """P2-2：ComfyUI 执行成功后，把 output 文件立即入库并建 prompt_run（prompt_id + version + media_ids）。"""
    b = body if isinstance(body, dict) else {}
    pid = _to_int(b.get("prompt_id"))
    if pid <= 0:
        return {"ok": False, "error": "prompt_id 必填"}
    outputs = b.get("outputs") if isinstance(b.get("outputs"), list) else []
    media_ids = []
    failed = []
    seen = set()
    for f in outputs:
        if not isinstance(f, dict):
            continue
        path = _comfy_output_path(f.get("filename"), f.get("subfolder"))
        if not path:
            failed.append(str(f.get("filename") or "?"))
            continue
        r = _ml_request("POST", "/api/media/index-path", {"path": path})
        mid = _to_int(r.get("id")) if isinstance(r, dict) else 0
        if r.get("ok") and mid > 0:
            if mid not in seen:
                seen.add(mid)
                media_ids.append(mid)
        else:
            failed.append(str(f.get("filename") or "?"))
    if not media_ids:
        return {"ok": False, "error": "没有可入库的产出文件" + (("：" + ", ".join(failed[:3])) if failed else "")}
    payload = {
        "prompt_id": pid,
        "source": "comfyui",
        "purpose": str(b.get("purpose") or ""),
        "model": str(b.get("model") or ""),
        "media_ids": media_ids,
    }
    ver = _to_int(b.get("version"))
    if ver > 0:
        payload["version"] = ver
    text = str(b.get("text") or "").strip()
    if text:
        payload["text"] = text
    meta = {}
    if b.get("node_id") not in (None, ""):
        meta["node_id"] = b.get("node_id")
    if failed:
        meta["missing_outputs"] = failed[:10]
    if meta:
        payload["meta"] = meta
    r = _ml_request("POST", "/api/prompt-runs", payload)
    if not r.get("ok"):
        return {"ok": False, "error": r.get("error") or "记录生成失败"}
    return {"ok": True, "id": r.get("id"), "media_ids": media_ids,
            "failed": failed[:10], "added_outputs": r.get("added_outputs")}


def _ml_save_history(body):
    b = body if isinstance(body, dict) else {}
    positive = str(b.get("positive") or b.get("text") or "").strip()
    if len(positive) < 4:
        return {"ok": False, "error": "太短，不存历史"}
    us = _usage_list(b.get("usage") or b.get("purpose"))
    node_id = b.get("node_id")
    draft_key = str(b.get("draft_key") or "").strip()
    if not draft_key and node_id not in (None, ""):
        draft_key = "comfyui:%s" % node_id
    payload = {
        "text": positive,
        "negative": str(b.get("negative") or ""),
        "model": str(b.get("model") or ""),
        "purpose": us[0] if us else "",
        "source": "comfyui",
    }
    if draft_key:
        payload["draft_key"] = draft_key
    if isinstance(b.get("meta"), dict) and b["meta"]:
        payload["meta"] = b["meta"]
    r = _ml_request("POST", "/api/prompt-history", payload)
    if not r.get("ok"):
        return {"ok": False, "error": r.get("error") or "记录历史失败"}
    return {"ok": True, "id": r.get("id"), "grouped_by": r.get("grouped_by")}


def _ml_delete_prompt(pid):
    pid = str(pid or "").strip()
    if not pid:
        return {"ok": False, "error": "条目不存在"}
    if pid.startswith("h."):
        return _ml_delete_history(pid[2:])
    r = _ml_request("DELETE", "/api/prompts/%s" % urllib.parse.quote(pid, safe=""))
    return {"ok": bool(r.get("ok")), "error": r.get("error") or ""} if not r.get("ok") else {"ok": True}


def _ml_delete_history(hid):
    hid = str(hid or "").strip()
    if hid.startswith("h."):
        hid = hid[2:]
    if not hid:
        return {"ok": False, "error": "条目不存在"}
    r = _ml_request("DELETE", "/api/prompt-history/%s" % urllib.parse.quote(hid, safe=""))
    return {"ok": bool(r.get("ok")), "error": r.get("error") or ""} if not r.get("ok") else {"ok": True}


def _ml_clear_history():
    r = _ml_request("GET", "/api/prompt-history", params={"source": "comfyui", "sort": "new"})
    if not r.get("ok"):
        return {"ok": False, "error": r.get("error") or "媒体库未连接"}
    removed = 0
    for it in (r.get("items") or []):
        if isinstance(it, dict) and it.get("id") is not None:
            d = _ml_request("DELETE", "/api/prompt-history/%s" % it["id"])
            if d.get("ok"):
                removed += 1
    return {"ok": True, "removed": removed}


def register_routes(routes):
    """把 HTTP 接口挂到任意 aiohttp RouteTableDef 上（不是 app.router，那上面没有 .get/.post）。

    ComfyUI 里传 PromptServer.instance.routes —— 启动器和 PS 面板走的就是这条路；
    要独立起服务就 `routes = web.RouteTableDef(); register_routes(routes); app.add_routes(routes)`。
    逻辑层没有 ComfyUI 依赖，所以换哪个宿主都不用改代码。
    """
    from aiohttp import web                             # 只有起服务时才要它，逻辑层不依赖

    async def _body(request):
        try:
            b = await request.json()
        except Exception:                               # noqa: BLE001
            return None
        return b if isinstance(b, dict) else None

    @routes.get("/ps/prompts")
    async def _list(request):
        # 2026-12-19：语库统一走媒体库（8791）同源代理；旧磁盘 .md 不再作为运行时数据源
        result = await _run(_ml_list_prompts, dict(request.query))
        return web.json_response(result, status=200 if result.get("ok") else 503)

    @routes.post("/ps/prompts/save")
    async def _save(request):
        body = await _body(request)
        if body is None:
            return web.json_response({"ok": False, "error": "bad json"}, status=400)
        return web.json_response(await _run(_ml_save_prompt, body))

    @routes.post("/ps/prompts/run")
    async def _run_record(request):
        body = await _body(request) or {}
        return web.json_response(await _run(_ml_save_prompt_run, body))

    @routes.post("/ps/prompts/history")
    async def _hist(request):
        body = await _body(request) or {}
        result = await _run(_ml_save_history, body)
        return web.json_response(result)

    @routes.get("/ps/prompts/history")
    async def _hist_list(request):
        q = request.query
        result = await _run(_ml_list_history, q.get("use", ""), q.get("q", ""))
        return web.json_response(result, status=200 if result.get("ok") else 503)

    @routes.post("/ps/prompts/history/delete")
    async def _hist_del(request):
        body = await _body(request) or {}
        return web.json_response(await _run(_ml_delete_history, str(body.get("id") or "")))

    @routes.post("/ps/prompts/history/clear")
    async def _hist_clear(request):
        return web.json_response(await _run(_ml_clear_history))

    # ── 词库（短词/标签） ──
    @routes.get("/ps/prompts/phrases")
    async def _phrases(request):
        q = request.query
        result = await _run(
            list_phrases, q.get("q", ""), q.get("category", ""), q.get("group", ""))
        return web.json_response(result)

    @routes.post("/ps/prompts/phrases/save")
    async def _phrase_save(request):
        body = await _body(request)
        if body is None:
            return web.json_response({"ok": False, "error": "bad json"}, status=400)
        return web.json_response(await _run(save_phrase, body))

    @routes.post("/ps/prompts/phrases/delete")
    async def _phrase_del(request):
        body = await _body(request) or {}
        return web.json_response(await _run(
            delete_phrase, str(body.get("id") or "")))

    @routes.post("/ps/prompts/phrases/use")
    async def _phrase_use(request):
        body = await _body(request) or {}
        return web.json_response(await _run(
            bump_phrase_use, str(body.get("id") or "")))

    @routes.get("/ps/prompts/categories")
    async def _cats_list(request):
        return web.json_response(await _run(
            list_categories, request.query.get("scope", "")))

    @routes.post("/ps/prompts/categories")
    async def _cats_add(request):
        body = await _body(request)
        if body is None:
            return web.json_response({"ok": False, "error": "bad json"}, status=400)
        return web.json_response(await _run(
            add_category, str(body.get("scope") or ""),
            str(body.get("name") or ""), str(body.get("group") or "")))

    @routes.post("/ps/prompts/categories/rename")
    async def _cats_rename(request):
        body = await _body(request)
        if body is None:
            return web.json_response({"ok": False, "error": "bad json"}, status=400)
        return web.json_response(await _run(
            rename_category, str(body.get("scope") or ""),
            str(body.get("old") or ""), str(body.get("new") or ""),
            str(body.get("group") or "")))

    @routes.post("/ps/prompts/categories/delete")
    async def _cats_delete(request):
        body = await _body(request) or {}
        return web.json_response(await _run(
            delete_category, str(body.get("scope") or ""),
            str(body.get("name") or ""), str(body.get("group") or "")))

    @routes.post("/ps/prompts/delete")
    async def _del(request):
        body = await _body(request) or {}
        return web.json_response(await _run(_ml_delete_prompt, str(body.get("id") or "")))

    @routes.post("/ps/prompts/use")
    async def _use(request):
        body = await _body(request) or {}
        return web.json_response(await _run(_ml_use, str(body.get("id") or "")))

    @routes.post("/ps/prompts/vault")
    async def _vault(request):
        # 词库已统一由媒体库管理：不再切换本地 .md 目录，避免又分叉出第二套事实源
        return web.json_response({
            "ok": False,
            "error": "提示词库已统一由媒体库管理，不能再切换本地目录",
            "vault": "媒体库（%s）" % medialib_base(),
            "vault_source": "medialib",
        })


__all__ = [
    "resolve_vault", "vault_dir", "vault_info", "last_error", "set_vault_config",
    "list_prompts", "save_prompt", "save_history", "delete_prompt", "bump_use",
    "list_history", "delete_history", "clear_history",
    "list_phrases", "save_phrase", "delete_phrase", "bump_phrase_use",
    "list_categories", "add_category", "rename_category", "delete_category",
    "register_routes",
    "ENV_KEY", "SETTING_KEY", "CONFIG_NAME",
]
