# -*- coding: utf-8 -*-
"""媒体库清单、媒体选取（复制到 input）、真缩略图与视频时长裁剪缓存。"""

import asyncio
import concurrent.futures
import hashlib
import math
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from fractions import Fraction

from . import av_state, paths


# ---------------------------------------------------------------- 媒体库（共享协议）
# 目的：让「媒体选择器」在启动器 / PS 插件 / ComfyUI 内的节点上共用同一份数据与协议。
# 清单与预览走桥接；上传由 /ps/media/upload 统一处理，ComfyUI 原生 /upload/image 只用于旧图片流程。
MEDIA_EXTS = {
    "image": (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"),
    "video": (".mp4", ".mov", ".webm", ".avi", ".mkv", ".m4v", ".ogv"),
    "audio": (".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac", ".opus"),
}
MEDIA_UPLOAD_LIMITS = {"image": 32 * 1024 ** 2, "video": 2 * 1024 ** 3,
                       "audio": 2 * 1024 ** 3}
UPLOAD_CONCURRENCY = 4
_upload_slots = threading.BoundedSemaphore(UPLOAD_CONCURRENCY)


def _parse_memory_size(raw):
    """把 "8G" / "512M" / "1073741824" 解析成字节数；无法识别返回 None。"""
    text = str(raw or "").strip().lower().replace("_", "").replace(" ", "")
    if not text:
        return None
    units = {"k": 1024, "m": 1024 ** 2, "g": 1024 ** 3, "t": 1024 ** 4,
             "kb": 1024, "mb": 1024 ** 2, "gb": 1024 ** 3, "tb": 1024 ** 4}
    factor = 1
    for suffix in ("tb", "gb", "mb", "kb", "t", "g", "m", "k"):
        if text.endswith(suffix):
            factor = units[suffix]
            text = text[:-len(suffix)]
            break
    try:
        value = float(text)
    except ValueError:
        return None
    if not math.isfinite(value) or value <= 0:
        return None
    return int(value * factor)


def _available_memory():
    """当前可用物理内存（字节）；没有 psutil 时返回 None。"""
    try:
        import psutil
    except ImportError:
        return None
    try:
        return int(psutil.virtual_memory().available)
    except Exception:                                   # noqa: BLE001
        return None


def _default_av_memory_limit():
    """音视频解码的峰值预算。

    2026-12-10 改：原来硬编码 2GB（2026-11-27 只按 512px 缩略图量级定的），
    原尺寸 2518×1080 一帧 float32 就 32.6MB，3 秒 90 帧在数学上就放不进 2GB。
    现在按当前可用内存的 50% 算，下限保留 2GB（小内存机器不比原来更差）。
    KEDOU_AV_MEMORY 可显式覆盖，写 "8G" / "512M" / 字节数都行。
    """
    override = _parse_memory_size(os.environ.get("KEDOU_AV_MEMORY"))
    if override:
        return override
    available = _available_memory()
    if not available:
        return 2 * 1024 ** 3
    return max(2 * 1024 ** 3, available // 2)


AV_MEMORY_LIMIT = _default_av_memory_limit()
MEDIA_CAP = 400          # 单次最多返回多少条（上千条对选择器没意义还占带宽）
# 遍历时的收集上限，防目录爆炸；**排序完成后**再按 MEDIA_CAP 截断。
# 2026-09-28 修：以前是用 MEDIA_CAP 在循环里就 break，等于「先收满 400 再排序」，
# 排序只在碰巧遍历到的那 400 个里生效 —— 「最新在前」是假的（实测返回里混着去年的图）。
MEDIA_SCAN_CAP = 5000


def _media_dirs():
    """输入/输出目录：优先 ComfyUI 的 folder_paths（尊重它的路径配置），取不到再按根目录兜底。"""
    try:
        from folder_paths import get_input_directory, get_output_directory  # noqa: PLC0415
        return get_input_directory(), get_output_directory()
    except Exception:                                   # noqa: BLE001
        return os.path.join(paths.COMFY_ROOT, "input"), os.path.join(paths.COMFY_ROOT, "output")


def list_media(mtype="image", tab="all", q="", cap=MEDIA_CAP):
    """媒体清单：{name,subfolder,kind,tab,size,mtime,url}；tab = all|input|output。"""
    import urllib.parse as _up
    in_dir, out_dir = _media_dirs()
    exts = MEDIA_EXTS.get(str(mtype or "image"), MEDIA_EXTS["image"])
    items = []
    for tab_name, base in (("input", in_dir), ("output", out_dir)):
        if tab not in ("all", tab_name):
            continue
        if not os.path.isdir(base):
            continue
        for r, _dirs, files in os.walk(base):
            for fn in files:
                if fn.startswith(".") or not fn.lower().endswith(exts):
                    continue
                if q and str(q).lower() not in fn.lower():
                    continue
                try:
                    st = os.stat(os.path.join(r, fn))
                except Exception:                       # noqa: BLE001
                    continue
                sub = os.path.relpath(r, base).replace("\\", "/")
                if sub == ".":
                    sub = ""
                items.append({
                    "name": fn, "subfolder": sub, "kind": str(mtype or "image"), "tab": tab_name,
                    "size": st.st_size, "mtime": int(st.st_mtime),
                    "url": "/view?filename=%s&subfolder=%s&type=%s" % (
                        _up.quote(fn), _up.quote(sub), tab_name),
                })
                if len(items) >= MEDIA_SCAN_CAP:
                    break
            if len(items) >= MEDIA_SCAN_CAP:
                break
    items.sort(key=lambda x: x["mtime"], reverse=True)
    return items[:cap]


def pick_media(name, sub="", tab="input", copy_output=True) -> dict:
    """选取媒体。copy_output=False 时 output 原样引用，不复制（AV 加载器自行回退定位）。"""
    src = _media_file(name, sub, "output" if tab == "output" else "input")
    if src is None:
        return {"ok": False, "error": "文件不存在，或不在输入/输出目录内"}
    in_dir, _out_dir = _media_dirs()
    if tab != "output":
        rel = os.path.relpath(src, in_dir).replace("\\", "/")
        return {"ok": True, "filename": rel, "subfolder": os.path.dirname(rel),
                "copied": False}
    if not copy_output:
        rel = os.path.relpath(src, _out_dir).replace("\\", "/")
        return {"ok": True, "filename": rel, "subfolder": os.path.dirname(rel),
                "copied": False}
    import errno                                           # noqa: PLC0415
    import filecmp                                          # noqa: PLC0415
    import shutil                                           # noqa: PLC0415
    os.makedirs(in_dir, exist_ok=True)
    stem, ext = os.path.splitext(os.path.basename(src))
    original = os.path.join(in_dir, stem + ext)
    # 保留原有的“内容相同直接复用”行为；真正发布新文件时则绝不覆盖已有目标。
    if os.path.isfile(original):
        try:
            if filecmp.cmp(src, original, shallow=False):
                return {"ok": True, "filename": stem + ext, "copied": False}
        except OSError:
            pass                                            # 并发删掉/换走时继续选新名字
    fd, tmp = tempfile.mkstemp(dir=in_dir, prefix=".kedou-media-", suffix=".tmp")
    os.close(fd)
    try:
        # 先在同目录写完整副本，再用 hardlink 原子发布；不支持时明确失败，不回退覆盖写。
        # 只复制内容，不把源文件的只读属性带到临时文件；否则 Windows 发布后可能删不掉 tmp。
        shutil.copyfile(src, tmp)
        i = 0
        while True:
            dst = original if i == 0 else os.path.join(in_dir, "%s_库%d%s" % (stem, i, ext))
            i += 1
            if not paths._under(in_dir, dst):
                return {"ok": False, "error": "目标路径越界"}
            if os.path.lexists(dst):
                continue                                    # 含检查后刚被并发创建的目标
            try:
                os.link(tmp, dst)
            except FileExistsError:
                continue                                    # os.link 不会覆盖，竞争目标继续改名
            except OSError as e:
                unsupported = (e.errno in (errno.EPERM, errno.EXDEV,
                                           getattr(errno, "EOPNOTSUPP", errno.ENOTSUP),
                                           errno.ENOSYS) or getattr(e, "winerror", None) == 1)
                if unsupported:
                    return {"ok": False, "error": "当前平台/文件系统不支持硬链接，无法安全发布到输入目录：%s" % e}
                return {"ok": False, "error": "硬链接发布到输入目录失败（未覆盖目标）：%s" % e}
            return {"ok": True, "filename": os.path.basename(dst), "copied": True}
    except OSError as e:
        return {"ok": False, "error": "复制到输入目录失败：%s" % e}
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


def delete_media(name, sub="", tab="input") -> dict:
    """POST /ps/media/delete —— 媒体库右键删除：移到回收站，不真删。

    与 pack.delete_kapp 一个口径：落到 user/default/kedou_trash/media/<tab>/<sub>/，
    文件名带时间戳（保留扩展名，捞回来不用猜格式），同一秒删两个同名也不互相覆盖。
    回收站不在 input/output 里，媒体清单、ComfyUI 自己的列表都扫不到它。

    只认媒体目录内的文件：_media_file 已做 basename + 越界检查；目录不删；
    扩展名不在媒体清单口径里的也不删（别拿一个误传的路径动到别的东西）。
    """
    import shutil                                           # noqa: PLC0415
    used = "input" if tab is None else str(tab)
    if used not in ("input", "output"):
        return {"ok": False, "error": "tab 必须是 input 或 output"}
    src = _media_file(name, sub, used)
    if src is None:
        return {"ok": False, "error": "文件不存在，或不在输入/输出目录内"}
    if not os.path.isfile(src):
        return {"ok": False, "error": "不是文件：%s" % name}
    ext = os.path.splitext(src)[1].lower()
    if ext not in set(sum(MEDIA_EXTS.values(), ())):
        return {"ok": False, "error": "不是媒体库认得的类型：%s" % ext}
    stem = os.path.splitext(os.path.basename(src))[0]
    stamp = time.strftime("%Y%m%d-%H%M%S")
    dst_dir = os.path.join(paths.TRASH_DIR, "media", used, str(sub or ""))
    try:
        os.makedirs(dst_dir, exist_ok=True)
    except Exception as e:                                  # noqa: BLE001
        return {"ok": False, "error": "回收站目录不可写：%s" % e}
    dst = os.path.join(dst_dir, "%s.%s%s" % (stem, stamp, ext))
    n = 1
    while os.path.exists(dst):                              # 同一秒删两个同名
        dst = os.path.join(dst_dir, "%s.%s-%d%s" % (stem, stamp, n, ext))
        n += 1
    if not paths._under(paths.TRASH_DIR, dst):
        return {"ok": False, "error": "目标路径越界"}
    try:
        shutil.move(src, dst)
    except Exception as e:                                  # noqa: BLE001
        return {"ok": False, "error": "移到回收站失败：%s" % e}
    return {"ok": True, "name": os.path.basename(src), "tab": used,
            "trashed": paths._rel(dst)}


# ---------------------------------------------------------------- 上传与元数据
_INFO_CACHE = {}
_INFO_CACHE_MAX = 512


def _av_metadata(path):
    """PyAV 流信息；不解码完整媒体。"""
    import av
    with av.open(path, mode="r") as container:
        video = next((s for s in container.streams if s.type == "video"), None)
        audio = next((s for s in container.streams if s.type == "audio"), None)
        if video is None and audio is None:
            raise ValueError("文件没有可识别的视频或音频流")
        info = {"duration": None, "width": None, "height": None, "fps": None,
                "frame_count": None, "sample_rate": None, "channels": None,
                "video_codec": None, "audio_codec": None, "has_audio": audio is not None}
        stream = video or audio
        if stream.duration is not None and stream.time_base:
            info["duration"] = float(stream.duration * stream.time_base)
        elif container.duration is not None and av.time_base:
            info["duration"] = float(container.duration / av.time_base)
        if video is not None:
            width, height = int(video.width), int(video.height)
            rotation = int(getattr(video, "rotation", 0) or 0) % 360
            if rotation in (90, 270):
                width, height = height, width
            info.update(width=width, height=height,
                        video_codec=video.codec_context.name)
            rate = video.average_rate
            if rate:
                info["fps"] = float(rate)
            if video.frames and video.frames > 0:
                info["frame_count"] = int(video.frames)
        if audio is not None:
            info.update(sample_rate=int(audio.codec_context.sample_rate),
                        channels=int(audio.channels), audio_codec=audio.codec_context.name)
        return info


# ---------------------------------------------------------------- 视频时长裁剪缓存
# 只做容器级 stream copy：不重编码，seek 落到起点之前的关键帧，保留该预卷及
# [trim_start, trim_end) 内的 packet，并按 DTS 多留少量解码后卷。预卷/后卷保证片段可解码，
# 但边界是近似的。
# 视频与音频流都保留；失败时返回中文错误且绝不发布半截缓存。
TRIM_DIR = os.path.join(os.path.dirname(paths.WORKFLOW_DIR), "kedou_trim")
TRIM_CACHE_TTL = 7 * 24 * 60 * 60
TRIM_CACHE_MAX_BYTES = 16 * 1024 ** 3
TRIM_CACHE_MIN_AGE = 60 * 60
TRIM_CANCEL_CHECK_PACKETS = 256
# 逐帧精度路径按帧检查取消，比 stream copy 更频繁。
TRIM_PRECISE_CANCEL_CHECK_FRAMES = 64
# 重编码的默认目标码率系数：按源视频码率估算，避免默认 CRF 把高码率源压糊。
TRIM_PRECISE_CRF = 18
# 输出流时间基分母：足够细才能保留窗口内偏移，不被取整到整帧。
TRIM_PRECISE_TIME_BASE = 15360
_trim_locks = tuple(threading.Lock() for _ in range(16))
_trim_cleanup_lock = threading.Lock()


def media_time_origin(container, video_stream, av):
    """把用户相对秒数换算到视频流绝对时间轴；流起点缺失时才回退容器起点。"""
    start = getattr(video_stream, "start_time", None)
    time_base = getattr(video_stream, "time_base", None)
    if start is not None and time_base:
        return float(start * time_base)
    if getattr(container, "start_time", None) is not None and av.time_base:
        return float(container.start_time / av.time_base)
    return 0.0


def _trim_cache_key(path, trim_start, trim_end, stat, precise=False):
    """源绝对路径 + mtime_ns + size + 起止秒数 -> 稳定缓存文件名摘要。

    逐帧精度路径与 stream copy 的产物不可互换，键里必须带上模式。
    """
    source = os.path.normcase(os.path.abspath(os.fspath(path)))
    digest = hashlib.sha256()
    end = "null" if trim_end is None else format(trim_end, ".17g")
    for value in ("trim-v3", source, str(stat.st_mtime_ns), str(stat.st_size),
                  format(trim_start, ".17g"), end, "precise" if precise else "copy"):
        raw = value.encode("utf-8")
        digest.update(len(raw).to_bytes(8, "big"))
        digest.update(raw)
    return digest.hexdigest()[:32]


def _prune_trim_cache(protect=None):
    """清理过期裁剪缓存；容量不足时只删至少一小时未动的文件，避开活跃任务。"""
    with _trim_cleanup_lock:
        try:
            names = os.listdir(TRIM_DIR)
        except OSError:
            return
        now = time.time()
        entries = []
        for name in names:
            if not name.startswith("kedou-"):
                continue
            path = os.path.join(TRIM_DIR, name)
            try:
                st = os.stat(path)
            except OSError:
                continue
            if not os.path.isfile(path) or os.path.abspath(path) == os.path.abspath(protect or ""):
                continue
            entries.append((st.st_mtime, st.st_size, path))
        total = sum(size for _mtime, size, _path in entries)
        for mtime, size, path in sorted(entries):
            if now - mtime < TRIM_CACHE_TTL:
                continue
            try:
                os.remove(path)
            except OSError:
                continue
            total -= size
        if total <= TRIM_CACHE_MAX_BYTES:
            return
        for mtime, size, path in sorted(entries):
            if total <= TRIM_CACHE_MAX_BYTES:
                break
            if now - mtime < TRIM_CACHE_MIN_AGE:
                continue
            try:
                os.remove(path)
            except OSError:
                continue
            total -= size


def _probe_trim_window(source, path):
    """读导出文件的视频包首末时间，换算成相对源起点的秒数；读不到返回 None。

    裁剪缓存命中时没有复制循环可用，只能回读文件；导出文件沿用源时间戳，
    所以要减去源视频流起点才和请求的秒数同一坐标系。
    """
    import av

    try:
        with av.open(source, mode="r") as src_container:
            src_stream = next((s for s in src_container.streams if s.type == "video"), None)
            if src_stream is None:
                return None
            origin = media_time_origin(src_container, src_stream, av)
        with av.open(path, mode="r") as container:
            stream = next((s for s in container.streams if s.type == "video"), None)
            time_base = getattr(stream, "time_base", None) if stream is not None else None
            if not time_base:
                return None
            first = last = None
            for packet in container.demux(stream):
                if packet.pts is None:
                    continue
                start = float(packet.pts * time_base)
                duration = getattr(packet, "duration", None)
                end = start + (float(duration * time_base) if duration else 0.0)
                if first is None or start < first:
                    first = start
                if last is None or end > last:
                    last = end
            if first is None:
                return None
        return max(0.0, first - origin), max(0.0, last - origin)
    except Exception:                                   # noqa: BLE001
        return None


def _as_fraction(time_base):
    """把 PyAV 的 time_base 统一成 Fraction。

    PyAV 的 time_base 可能是 Fraction、AVRational，也可能是 int（av.time_base 是 1000000），
    直接 float() 会得到「每单位秒数」而不是「每 tick 多少秒」，换算方向会反。AVRational
    优先用 numerator/denominator，它不依赖该类是否被当前解释器完整加载。
    """
    if time_base is None:
        return None
    if isinstance(time_base, Fraction):
        return time_base
    numerator = getattr(time_base, "numerator", None)
    denominator = getattr(time_base, "denominator", None)
    if isinstance(numerator, int) and isinstance(denominator, int) and denominator:
        return Fraction(numerator, denominator)
    if isinstance(time_base, int):
        return Fraction(1, time_base) if time_base else None
    try:
        return Fraction(time_base)
    except (TypeError, ValueError, ZeroDivisionError):
        return None


def _encode_precise(source, tmp, trim_start, trim_end, should_cancel):
    """解码窗口内每一帧并重新编码，边界与请求值逐帧一致。

    音视频分别解码（解码后的 frame 没有 stream 属性，无法在一次 decode 里区分），
    各自按自己的时间基逐帧判断是否落在 [trim_start, trim_end)，并按输出流时间基
    从 0 重建时间戳。慢于 stream copy，但边界精确到帧。
    返回 (视频帧数, 音频帧数)；被取消时返回 None。
    """
    import av

    written_video = 0
    written_audio = 0
    with av.open(source, mode="r") as container:
        video_stream = next((s for s in container.streams if s.type == "video"), None)
        if video_stream is None:
            raise ValueError("文件没有视频流，无法裁剪")
        audio_stream = next((s for s in container.streams if s.type == "audio"), None)
        origin = media_time_origin(container, video_stream, av)
        source_start = origin + trim_start
        source_end = origin + trim_end if trim_end is not None else None
        time_base = _as_fraction(getattr(video_stream, "time_base", None))
        if not time_base:
            raise ValueError("视频流缺少时间基，无法定位裁剪起点")
        if source_start > 0:
            container.seek(math.floor(source_start / float(time_base) + 1e-9),
                           stream=video_stream, backward=True, any_frame=False)

        with av.open(tmp, mode="w") as output:
            rate = getattr(video_stream, "average_rate", None) or getattr(video_stream, "guessed_rate", None)
            out_video = output.add_stream("libx264", rate=rate or 24)
            out_video.width = int(video_stream.codec_context.width)
            out_video.height = int(video_stream.codec_context.height)
            out_video.pix_fmt = "yuv420p"
            out_video.codec_context.options = {"crf": str(TRIM_PRECISE_CRF)}
            # 输出时间基默认等于帧率（1/6、1/24…），低帧率下会把窗口内偏移取整到整帧，
            # 逐帧精度就白做了。固定成细粒度，偏移才能原样保留。
            out_video.codec_context.time_base = Fraction(1, TRIM_PRECISE_TIME_BASE)
            # 编码器打开后才有真实时间基；输出 pts 必须按它换算，且要同时设置
            # frame.time_base，否则编码器会按源时间基解释 pts 全部落回 0。
            out_video.codec_context.open()
            out_video_tb = _as_fraction(out_video.codec_context.time_base)
            if not out_video_tb:
                raise ValueError("输出视频流缺少时间基，无法重建时间戳")

            frames_seen = 0
            for frame in container.decode(video_stream):
                frames_seen += 1
                if (should_cancel is not None
                        and frames_seen % TRIM_PRECISE_CANCEL_CHECK_FRAMES == 0
                        and should_cancel()):
                    return None
                pts = getattr(frame, "pts", None)
                if pts is None:
                    continue
                frame_time = float(pts * _as_fraction(time_base))
                if frame_time < source_start:
                    continue
                if source_end is not None and frame_time >= source_end:
                    break
                # 时间戳按输出时间基从 0 重建，导出文件自身从 0 开始。
                frame.time_base = out_video_tb
                frame.pts = int(round((frame_time - source_start) / float(out_video_tb)))
                for packet in out_video.encode(frame):
                    output.mux(packet)
                written_video += 1
            for packet in out_video.encode():
                output.mux(packet)

            if audio_stream is not None:
                audio_tb = _as_fraction(getattr(audio_stream, "time_base", None))
                if not audio_tb:
                    raise ValueError("音频流缺少时间基，无法逐帧裁剪")
                out_audio = output.add_stream("aac", rate=int(audio_stream.codec_context.sample_rate))
                out_audio.codec_context.layout = "stereo"
                out_audio.codec_context.open()
                out_audio_tb = _as_fraction(out_audio.codec_context.time_base)
                if not out_audio_tb:
                    raise ValueError("输出音频流缺少时间基，无法重建时间戳")
                for frame in container.decode(audio_stream):
                    pts = getattr(frame, "pts", None)
                    if pts is None:
                        continue
                    frame_time = float(pts * audio_tb)
                    if frame_time < source_start:
                        continue
                    if source_end is not None and frame_time >= source_end:
                        break
                    frame.time_base = out_audio_tb
                    frame.pts = int(round((frame_time - source_start) / float(out_audio_tb)))
                    for packet in out_audio.encode(frame):
                        output.mux(packet)
                    written_audio += 1
                for packet in out_audio.encode():
                    output.mux(packet)
    if not written_video:
        raise ValueError("裁剪窗口内没有可编码的视频帧")
    return written_video, written_audio


def trimmed_video(path, trim_start=0, trim_end=None, should_cancel=None, precise=False) -> dict:
    """返回 {ok,path,copied,cache_key?,actual_start,actual_end,requested_start,requested_end}；无裁剪时原样返回源路径。

    默认（precise=False）仅复制视频/音频流到 user/default/kedou_trim，不重编码；seek 使用向前
    关键帧，保留预卷及终点前的 packet，并按 DTS 保留少量解码后卷，所以边界为关键帧近似。
    precise=True 时解码窗口内每一帧并重新编码，边界与请求值逐帧一致，但更慢。
    同目录临时文件写完并关闭后才原子 replace；进程内并发由锁串行化。无法裁剪时返回中文错误，
    不发布缓存文件。
    actual_* 是导出文件真实覆盖的源时间窗口（相对源起点秒数）；stream copy 下与请求值可能差出
    一个关键帧间隔，逐帧精度下等于请求值。
    should_cancel 返回真时立即停止并回 {ok:False,cancelled:True}，不发布缓存文件。
    """
    try:
        trim_start, trim_end = av_state._trim_seconds(trim_start, trim_end)
    except ValueError as exc:
        return {"ok": False, "error": av_state.public_error(str(exc))}
    if trim_start == 0 and trim_end is None:
        return {"ok": True, "path": path, "copied": False, "actual_start": 0.0,
                "actual_end": None, "requested_start": trim_start, "requested_end": trim_end}

    tmp = None
    try:
        source = os.path.abspath(os.fspath(path))
        stat = os.stat(source)
        cache_key = _trim_cache_key(source, trim_start, trim_end, stat, precise)
        ext = os.path.splitext(source)[1]
        cache_ext = ext or ".video"
        cache_path = os.path.join(TRIM_DIR, "kedou-%s%s" % (cache_key, cache_ext))
        with _trim_locks[int(cache_key[:2], 16) % len(_trim_locks)]:
            if os.path.isfile(cache_path):
                _prune_trim_cache(cache_path)
                if precise:
                    # 逐帧精度的边界就是请求值，没有回读必要。
                    actual_start, actual_end = trim_start, trim_end
                else:
                    window = _probe_trim_window(source, cache_path)
                    if window is None:
                        print("[KeDou] 裁剪缓存边界回读失败，回退为请求值：%s" % cache_path)
                    actual_start, actual_end = window if window else (trim_start, trim_end)
                return {"ok": True, "path": cache_path, "copied": False,
                        "cache_key": cache_key, "actual_start": actual_start,
                        "actual_end": actual_end, "requested_start": trim_start,
                        "requested_end": trim_end}
            os.makedirs(TRIM_DIR, exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=TRIM_DIR, prefix=".kedou-trim-", suffix=cache_ext)
            os.close(fd)
            if precise:
                encoded = _encode_precise(source, tmp, trim_start, trim_end, should_cancel)
                if encoded is None:
                    return {"ok": False, "cancelled": True, "error": "已取消"}
                os.replace(tmp, cache_path)
                tmp = None
                _prune_trim_cache(cache_path)
                return {"ok": True, "path": cache_path, "copied": True, "precise": True,
                        "cache_key": cache_key, "actual_start": trim_start,
                        "actual_end": trim_end, "requested_start": trim_start,
                        "requested_end": trim_end}
            import av

            copied_packets = 0
            copied_window = 0
            copied_audio = 0
            has_audio = False
            first_video = None
            last_video = None
            with av.open(source, mode="r") as container:
                video_stream = next((s for s in container.streams if s.type == "video"), None)
                if video_stream is None:
                    raise ValueError("文件没有视频流，无法裁剪")
                streams = [s for s in container.streams if s.type in ("video", "audio")]
                has_audio = any(s.type == "audio" for s in streams)
                time_base = getattr(video_stream, "time_base", None)
                origin = media_time_origin(container, video_stream, av)
                source_start = origin + trim_start
                source_end = origin + trim_end if trim_end is not None else None
                if source_start > 0:
                    if not time_base:
                        raise ValueError("视频流缺少时间基，无法定位裁剪起点")
                    container.seek(math.floor(source_start / float(time_base) + 1e-9),
                                   stream=video_stream, backward=True, any_frame=False)
                format_name = getattr(getattr(container, "format", None), "name", None)
                if not format_name:
                    raise ValueError("无法识别源视频格式，无法同格式裁剪")
                # PyAV 的 format.name 可能是 "mov,mp4,m4a,..." 组合名，不能直接回传给
                # av.open；有源扩展名时让 PyAV 按同扩展名推断，无扩展名才取首个格式别名。
                output_options = {} if ext else {"format": format_name.split(",", 1)[0]}
                with av.open(tmp, mode="w", **output_options) as output:
                    if not hasattr(output, "add_stream_from_template"):
                        raise ValueError("当前 PyAV 不支持复制媒体流模板，无法裁剪")
                    output_streams = {s.index: output.add_stream_from_template(s) for s in streams}
                    reorder_margin = {}
                    for s in streams:
                        rate = float(getattr(s, "average_rate", 0) or 0)
                        has_b = int(getattr(getattr(s, "codec_context", None), "has_b_frames", 0) or 0)
                        reorder_margin[s.index] = max(0.05, (has_b * 2 + 1) / rate) if rate > 0 else 1.0
                    ended = set()
                    packets_seen = 0
                    # 必须单次 demux：逐流 demux 共用输入游标，第二次调用会从 EOF 开始。
                    for packet in container.demux():
                        packets_seen += 1
                        if (should_cancel is not None and packets_seen % TRIM_CANCEL_CHECK_PACKETS == 0
                                and should_cancel()):
                            return {"ok": False, "cancelled": True, "error": "已取消"}
                        source_stream = getattr(packet, "stream", None)
                        output_stream = output_streams.get(getattr(source_stream, "index", None))
                        if output_stream is None or packet.pts is None:
                            continue
                        stream_index = source_stream.index
                        if stream_index in ended:
                            continue
                        packet_time_base = getattr(packet, "time_base", None) or getattr(source_stream, "time_base", None)
                        if not packet_time_base:
                            raise ValueError("媒体包缺少时间基，无法按秒裁剪")
                        if source_end is not None and packet.dts is not None:
                            dts_time = float(packet.dts * packet_time_base)
                            if dts_time >= source_end + reorder_margin[stream_index]:
                                ended.add(stream_index)
                                continue
                            if len(ended) == len(streams):
                                break
                        timestamp = float(packet.pts * packet_time_base)
                        # 保留起点前预卷及 DTS 截止点内的解码后卷；B 帧可能引用 pts 超过终点的包，
                        # 提前按 pts 丢弃会导致短片段封包成功却解不出帧。
                        packet.stream = output_stream
                        output.mux(packet)
                        if source_stream.type == "video":
                            duration = getattr(packet, "duration", None)
                            packet_end = timestamp + (float(duration * packet_time_base) if duration else 0.0)
                            if first_video is None or timestamp < first_video:
                                first_video = timestamp
                            if last_video is None or packet_end > last_video:
                                last_video = packet_end
                        if timestamp >= source_start and (source_end is None or timestamp < source_end):
                            if source_stream.type == "video":
                                copied_window += 1
                            elif source_stream.type == "audio":
                                copied_audio += 1
            if not copied_window:
                raise ValueError("裁剪窗口内没有可复制的视频包（边界按关键帧近似）")
            if has_audio and not copied_audio:
                raise ValueError("裁剪窗口内没有可复制的音频包")
            os.replace(tmp, cache_path)
            tmp = None
            _prune_trim_cache(cache_path)
            return {"ok": True, "path": cache_path, "copied": True,
                    "cache_key": cache_key,
                    "actual_start": max(0.0, first_video - origin),
                    "actual_end": max(0.0, last_video - origin),
                    "requested_start": trim_start, "requested_end": trim_end}
    except Exception as exc:                           # noqa: BLE001
        return {"ok": False, "error": ("无法裁剪视频（逐帧精度重编码）：%s" if precise
                                       else "无法裁剪视频（不重编码，边界按关键帧近似）：%s") % exc}
    finally:
        if tmp is not None:
            try:
                os.remove(tmp)
            except OSError:
                pass


def media_info(name, sub="", tab="input") -> dict:
    """图片/视频/音频元数据，按源文件指纹缓存。"""
    src, used = _resolve_media_file(name, sub, tab)
    if not src:
        return {"ok": False, "error": "文件不存在，或不在输入/输出目录内"}
    ext = os.path.splitext(src)[1].lower()
    kind = next((k for k, exts in MEDIA_EXTS.items() if ext in exts), None)
    if not kind:
        return {"ok": False, "error": "不是支持的媒体文件"}
    try:
        st = os.stat(src)
    except OSError:
        return {"ok": False, "error": "文件读不到"}
    key = (st.st_mtime_ns, st.st_size)
    cached = _INFO_CACHE.get(src)
    if cached and cached[0] == key:
        info = cached[1]
    else:
        try:
            if kind == "image":
                in_dir, out_dir = _media_dirs()
                root = in_dir if used == "input" else out_dir
                rel = os.path.relpath(src, root).replace("\\", "/")
                info = image_size(os.path.basename(rel), os.path.dirname(rel), used)
                if info.get("ok") is False:
                    return dict(info, kind=kind, tab=used, filename=os.path.basename(src))
            else:
                info = _av_metadata(src)
        except Exception as exc:                           # noqa: BLE001
            return {"ok": False, "error": "媒体信息读取失败：%s" % exc}
        if len(_INFO_CACHE) >= _INFO_CACHE_MAX:
            _INFO_CACHE.pop(next(iter(_INFO_CACHE)), None)
        _INFO_CACHE[src] = (key, info)
    return dict(info, ok=True, kind=kind, tab=used, bytes=st.st_size,
                filename=os.path.basename(src))


def _validate_upload(path, kind):
    if kind == "image":
        from PIL import Image
        with Image.open(path) as im:
            im.verify()
        return
    import av
    with av.open(path, mode="r") as container:
        wanted = "video" if kind == "video" else "audio"
        if not any(s.type == wanted for s in container.streams):
            raise ValueError("文件内容与上传的媒体类型不符")


async def upload_media(request, kind="image", subfolder="") -> dict:
    """流式 multipart 上传：同目录临时文件、内容探测、硬链接原子发布，绝不覆盖。"""
    import errno
    from aiohttp import MultipartReader

    kind = str(kind or "image")
    if kind not in MEDIA_UPLOAD_LIMITS:
        return {"ok": False, "error": "媒体类型必须是 image/video/audio"}
    try:
        sub = _safe_subfolder(subfolder)
    except ValueError as exc:
        return {"ok": False, "error": str(exc)}
    try:
        length = int(request.content_length or 0)
    except (TypeError, ValueError):
        length = 0
    limit = MEDIA_UPLOAD_LIMITS[kind]
    request_limit = limit + 1024 ** 2
    if length > request_limit:
        return {"ok": False, "error": "上传请求超过大小限制"}
    if not _upload_slots.acquire(blocking=False):
        return {"ok": False, "status": 429, "error": "上传并发已满，请稍后重试"}
    tmp = None
    try:
        in_dir, _out_dir = _media_dirs()
        directory = os.path.join(in_dir, *sub.split("/")) if sub else in_dir
        # realpath 复核必须早于 makedirs：符号链接可能在创建目录时把写入引到媒体目录外。
        if not paths._under(in_dir, directory):
            raise ValueError("上传目录越界")
        os.makedirs(directory, exist_ok=True)
        if not paths._under(in_dir, directory):
            raise ValueError("上传目录越界")
        reader = MultipartReader(request.headers, request.content)
        filename = None
        total = 0
        request_total = 0
        while True:
            entry = await reader.next()
            if entry is None:
                break
            if entry.name == "file":
                if filename is not None:
                    raise ValueError("multipart 只能包含一个 file 字段")
                filename = _safe_upload_name(entry.filename, kind)
                fd, tmp = tempfile.mkstemp(dir=directory, prefix=".kedou-upload-", suffix=".tmp")
                with os.fdopen(fd, "wb") as out:
                    while True:
                        chunk = await entry.read_chunk()
                        if not chunk:
                            break
                        request_total += len(chunk)
                        if request_total > request_limit:
                            raise ValueError("上传请求超过大小限制")
                        total += len(chunk)
                        if total > limit:
                            raise ValueError("上传文件超过大小限制")
                        out.write(chunk)
                    out.flush()
                    os.fsync(out.fileno())
            else:
                # 其它字段也必须消费并计入请求总量，MultipartReader 才能推进到下一个 boundary。
                while True:
                    chunk = await entry.read_chunk()
                    if not chunk:
                        break
                    request_total += len(chunk)
                    if request_total > request_limit:
                        raise ValueError("上传请求超过大小限制")
        if filename is None:
            return {"ok": False, "error": "multipart 中缺少 file 字段"}
        if not total:
            raise ValueError("上传文件为空")
        try:
            await asyncio.to_thread(_validate_upload, tmp, kind)
        except asyncio.CancelledError:
            raise
        except Exception as exc:                       # noqa: BLE001
            # 探测库可能抛 DecodeError/RuntimeError 等非 ValueError；坏文件统一按 400 返回。
            raise ValueError("上传文件校验失败：%s" % exc) from exc
        stem, ext = os.path.splitext(filename)
        i = 0
        while True:
            target_name = filename if i == 0 else "%s_%d%s" % (stem, i, ext)
            target = os.path.join(directory, target_name)
            i += 1
            if not paths._under(in_dir, target):
                raise ValueError("上传目标越界")
            if os.path.lexists(target):
                continue
            try:
                os.link(tmp, target)
                break
            except FileExistsError:
                continue
            except OSError as exc:
                unsupported = (exc.errno in (errno.EPERM, errno.EXDEV,
                                             getattr(errno, "EOPNOTSUPP", errno.ENOTSUP),
                                             errno.ENOSYS) or getattr(exc, "winerror", None) == 1)
                if unsupported:
                    raise ValueError("当前文件系统不支持原子发布上传文件") from exc
                raise
        return {"ok": True, "name": filename, "filename": target_name,
                "subfolder": sub, "tab": "input", "kind": kind, "size": total,
                "copied": False}
    except (ValueError, OSError, AssertionError, ImportError) as exc:
        return {"ok": False, "error": str(exc)}
    finally:
        if tmp:
            try:
                os.remove(tmp)
            except OSError:
                pass
        _upload_slots.release()


# ---------------------------------------------------------------- 真缩略图
# ComfyUI 自带的 /view?preview= 只重编码、不缩尺寸（server.py 里那句 preview 分支没有
# 任何 resize），5120x8192 的图照样回 8.7MB，而且全图解码同步跑在 async 处理函数里，
# 一屏 80 格能把事件循环堵死。这里出真正的缩略图，并按 源文件指纹 落盘缓存：
# 一张图一辈子只解一次码，之后纯静态发文件。
THUMB_MAX_SIDE = 512
THUMB_QUALITY = 82
THUMB_KEEP_DAYS = 30
THUMB_DIR = os.path.join(os.path.dirname(paths.WORKFLOW_DIR), "kedou_thumbs")
# PS 面板的 <img> 不走 Chromium 的解码器，走 Adobe 自己那套 —— 官方 known-issues 里连
# 「灰度图不渲染」都单独列一条，webp 这种浏览器全认的格式它一样画不出来（一片空白，
# 而且不报错，只在 DOM 里占个位）。所以缩略图只出面板一定认的格式：不透明走 JPEG，
# 带透明通道的走 PNG（128px 量级也就几十 KB，不值得为省这点字节赌解码器）。
THUMB_EXTS = (".jpg", ".png")
# 面板的缩略图格子是「盒子比例 = 位图比例 + 写死像素」的画法：UXP 会把 max-width 和
# max-height 各自钳位、不锁宽高比，只给 max-* 就一定被拽成格子的比例（2026-10-20 实测：
# 1.80 和 0.66 的两张图在 90×64 的格子里变成 1.56 和 1.13）。
# 所以这里按面板给的 fit=<宽x高> 出图：整图缩进盒子（contain，不裁边 —— 修图的人要靠
# 缩略图判断构图，把头或脚切掉等于把信息弄没），再用格子底色补边补成精确比例。
THUMB_PAD_RGB = (26, 26, 26)               # = styles.css 里缩略盒的 #1a1a1a
_thumb_pruned = False


def _thumb_box(fit, w):
    """fit="3x4" 这种比例串 -> (box_w, box_h)，长边不超过 w；比例不合法返回 None。"""
    m = re.fullmatch(r"([1-9]\d?)x([1-9]\d?)", str(fit or ""))
    if not m:
        return None
    fw, fh = int(m.group(1)), int(m.group(2))
    return (w, max(1, int(round(w * fh / float(fw))))) if fw >= fh \
        else (max(1, int(round(w * fw / float(fh)))), w)


def _safe_subfolder(value) -> str:
    """上传子目录只接受规范相对路径；拒绝绝对路径、..、NUL 与盘符。"""
    name = str(value or "").strip().replace("\\", "/")
    if (name.startswith("/") or "\x00" in name
            or (len(name) >= 2 and name[1] == ":")):
        raise ValueError("子目录必须是相对路径")
    parts = [p for p in name.split("/") if p and p != "."]
    if any(p == ".." for p in parts):
        raise ValueError("子目录不能包含 ..")
    return "/".join(parts)


def _safe_upload_name(value, kind: str) -> str:
    """上传文件名只保留安全基名；扩展名决定媒体类型并做白名单校验。"""
    import urllib.parse
    # aiohttp 会把 filename 里的 / 编码成 %2F；先解码再取 basename，绝不把编码串当文件名。
    name = os.path.basename(urllib.parse.unquote(str(value or "")).replace("\\", "/")).strip()
    if (not name or name.startswith(".") or name in (".", "..")
            or name.endswith((" ", ".")) or any(ord(c) < 32 for c in name)
            or any(c in name for c in '<>"|?*') or ":" in name):
        raise ValueError("不安全的文件名")
    stem, ext = os.path.splitext(name)
    reserved = {"CON", "PRN", "AUX", "NUL", *(("COM%d" % i) for i in range(1, 10)),
                *(("LPT%d" % i) for i in range(1, 10))}
    if not stem or stem.rstrip(" .").upper() in reserved or ext.lower() not in MEDIA_EXTS[kind]:
        raise ValueError("不支持的文件扩展名：%s" % (ext or "(none)"))
    return stem + ext.lower()


def _resolve_media_file(name, sub, tab):
    """按 tab 精确查找再回退另一目录，供缩略图/元数据接口共用。"""
    first, second = (("output", "input") if str(tab) == "output" else ("input", "output"))
    for candidate in (first, second):
        found = _media_file(name, sub, candidate)
        if found:
            return found, candidate
    return None, None


def _media_file(name, sub, tab):
    """(tab, subfolder, filename) -> 真实文件路径；落在媒体目录之外或不存在都返回 None。"""
    in_dir, out_dir = _media_dirs()
    root = in_dir if tab == "input" else out_dir
    base = os.path.basename(str(name or ""))
    if not base or not paths._safe_id(base):
        return None
    path = os.path.join(root, str(sub or ""), base)
    if not paths._under(root, path) or not os.path.isfile(path):
        return None
    return path


# ---------------------------------------------------------------- 图像裁剪
# 裁剪框按「用户看到的图」算：EXIF 转过 90/270 度的图，存的是横向像素但显示是竖的，
# 面板上量出来的框必须落在可见坐标系里，否则竖拍图裁出来位置全错。
CROP_MAX_PIXELS = 64 * 1024 * 1024
CROP_JPEG_QUALITY = 95


def _oriented_image(src):
    """打开图片并按 EXIF 方向摆正，返回 (Image, 原始格式)。失败抛异常。"""
    from PIL import Image, ImageOps                    # noqa: PLC0415

    with Image.open(src) as im:
        fmt = str(im.format or "")
        im.load()
        try:
            im = ImageOps.exif_transpose(im)
        except Exception:                               # noqa: BLE001
            pass                                        # EXIF 缺失或损坏：按存的宽高算
    return im, fmt


def crop_image(name, sub="", tab="input", x=0, y=0, width=0, height=0,
               target_name="", target_sub="") -> dict:
    """按可见坐标系裁剪图片并写入 input 目录。

    x/y/width/height 是像素整数，落在 EXIF 摆正后的图上；越界部分会被夹到图内，
    夹完宽度或高度为 0 则报错。输出文件名默认 `<原名>_crop.<ext>`，同名已存在时
    自动加序号，绝不覆盖已有文件。
    返回 {ok,name,subfolder,tab,width,height,path}。
    """
    try:
        x = int(x)
        y = int(y)
        width = int(width)
        height = int(height)
    except (TypeError, ValueError):
        return {"ok": False, "error": "裁剪框必须是整数像素"}
    if width <= 0 or height <= 0:
        return {"ok": False, "error": "裁剪宽高必须大于 0"}
    if x < 0 or y < 0:
        return {"ok": False, "error": "裁剪起点不能为负"}

    src, used = _resolve_media_file(name, sub, tab)
    if not src:
        return {"ok": False, "error": "文件不存在，或不在输入/输出目录内"}
    if not src.lower().endswith(MEDIA_EXTS["image"]):
        return {"ok": False, "error": "不是图片文件"}

    try:
        im, fmt = _oriented_image(src)
    except Exception as exc:                            # noqa: BLE001
        return {"ok": False, "error": "图片读不出来：%s" % exc}

    try:
        full_w, full_h = im.size
        if full_w * full_h > CROP_MAX_PIXELS:
            return {"ok": False, "error": "图片超过裁剪尺寸上限（%d 像素）" % CROP_MAX_PIXELS}
        left = min(x, full_w)
        top = min(y, full_h)
        right = min(x + width, full_w)
        bottom = min(y + height, full_h)
        if right <= left or bottom <= top:
            return {"ok": False, "error": "裁剪框完全落在图片之外"}
        out_w, out_h = right - left, bottom - top
        cropped = im.crop((left, top, right, bottom))

        in_dir, _out_dir = _media_dirs()
        try:
            safe_sub = _safe_subfolder(target_sub)
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
        directory = os.path.join(in_dir, safe_sub.replace("/", os.sep)) if safe_sub else in_dir
        if not paths._under(in_dir, directory):
            return {"ok": False, "error": "输出目录越界"}

        stem, ext = os.path.splitext(os.path.basename(src))
        ext = ext.lower() or ".png"
        if target_name:
            # 带路径分隔符的目标名一律拒绝：静默取 basename 虽然不会越界，但用户以为
            # 写到了别处，语义上必须报错而不是悄悄改掉。
            if "/" in str(target_name) or "\\" in str(target_name):
                return {"ok": False, "error": "输出文件名不能包含路径分隔符"}
            try:
                safe_name = _safe_upload_name(target_name, "image")
            except ValueError as exc:
                return {"ok": False, "error": str(exc)}
            base_stem, base_ext = os.path.splitext(safe_name)
            ext = base_ext or ext
        else:
            base_stem = stem + "_crop"
        os.makedirs(directory, exist_ok=True)
        if not paths._under(in_dir, directory):
            return {"ok": False, "error": "输出目录越界"}
        # 绝不覆盖已有文件：重名时加序号。
        filename = base_stem + ext
        counter = 1
        while os.path.exists(os.path.join(directory, filename)):
            filename = "%s_%d%s" % (base_stem, counter, ext)
            counter += 1
        destination = os.path.join(directory, filename)
        fd, tmp = tempfile.mkstemp(dir=directory, prefix=".kedou-crop-", suffix=ext)
        os.close(fd)
        try:
            save_kwargs = {}
            if ext in (".jpg", ".jpeg"):
                save_kwargs["quality"] = CROP_JPEG_QUALITY
                cropped = cropped.convert("RGB")
            cropped.save(tmp, **save_kwargs)
            os.replace(tmp, destination)
            tmp = None
        finally:
            if tmp is not None:
                try:
                    os.remove(tmp)
                except OSError:
                    pass
    finally:
        try:
            im.close()
        except Exception:                               # noqa: BLE001
            pass

    relative = os.path.relpath(destination, in_dir).replace("\\", "/")
    return {"ok": True, "name": filename, "subfolder": safe_sub, "tab": "input",
            "filename": relative, "width": out_w, "height": out_h, "path": destination}


# ---------------------------------------------------------------- 原图尺寸
# 悬浮预览要回答「这张图多大」，但缩略图是缩过的、媒体清单里的 size 是字节数，
# 两处都拿不到像素宽高；让前端去读原图又意味着为看一个数字下载几 MB。
# 这里只读文件头（Pillow 的 Image.open 不解码像素），一次不到一毫秒，
# 再按源文件指纹在内存里缓存，鼠标反复扫过同一张图不会重复读盘。
_SIZE_CACHE = {}            # 路径 -> (mtime_ns, 字节数, (宽, 高), 格式)
_SIZE_CACHE_MAX = 512       # 满了丢最早写进来的那条（不是 LRU，够用且不用额外维护顺序）


def image_size(name, sub="", tab="input") -> dict:
    """原图像素尺寸：{ok,width,height,bytes,tab,format}；给的目录里找不到会自动试另一个。

    宽高按 EXIF 方向换算过（手机竖拍存的是横向像素 + 一个方向标记），与缩略图、
    与节点 _load_image 出来的张量一致 —— 否则面板写着 4032×3024、实际出图 3024×4032。
    自动试另一个目录是必要的：面板格子先按 input 取图、失败才退 output，
    鼠标可能在回退发生前就扫过去了，这时按 input 找必然扑空。
    不是图片 / 读不出来 / 越界，一律 ok=False（路由回 404）。
    """
    src = used = None
    for cand in (("output", "input") if str(tab) == "output" else ("input", "output")):
        src = _media_file(name, sub, cand)
        if src:
            used = cand
            break
    if not src:
        return {"ok": False, "error": "文件不存在，或不在输入/输出目录内"}
    if not src.lower().endswith(MEDIA_EXTS["image"]):
        return {"ok": False, "error": "不是图片文件"}
    try:
        st = os.stat(src)
    except OSError:
        return {"ok": False, "error": "文件读不到"}
    hit = _SIZE_CACHE.get(src)
    if hit and hit[0] == st.st_mtime_ns and hit[1] == st.st_size:
        size, fmt = hit[2], hit[3]
    else:
        try:
            from PIL import Image                               # noqa: PLC0415
            with Image.open(src) as im:
                size, fmt = im.size, str(im.format or "")
                try:
                    orient = int(im.getexif().get(274, 1) or 1)   # 274 = Orientation
                except Exception:                               # noqa: BLE001
                    orient = 1                                  # 没有 EXIF：按存的宽高算
            if orient in (5, 6, 7, 8):                          # 转了 90/270 度：宽高互换
                size = (size[1], size[0])
        except Exception as e:                                  # noqa: BLE001
            return {"ok": False, "error": "图片尺寸读不出来：%s" % e}
        if len(_SIZE_CACHE) >= _SIZE_CACHE_MAX:
            _SIZE_CACHE.pop(next(iter(_SIZE_CACHE)), None)
        _SIZE_CACHE[src] = (st.st_mtime_ns, st.st_size, size, fmt)
    return {"ok": True, "width": int(size[0]), "height": int(size[1]),
            "bytes": st.st_size, "tab": used, "format": fmt}


def _make_thumb(src, base, w, fit="", mode=""):
    """缩到 w 以内并落盘，返回真实写出的路径（base + .jpg/.png）。

    base 不带扩展名：扩展名要看完图才知道有没有 alpha，调用方拿返回值发文件即可。
    fit="3x4" 时整图缩进这个比例的盒子里、再用底色补边补成精确比例（不裁边）。
    mode="raw" 时保持原比例、**不补边**（ComfyUI 面板要这个：格子里的 cover 裁切和
    悬浮层的 contain 完整都由前端 CSS 决定，后端把图补成方图反而会让 cover 失效）。
    跑在 asyncio.to_thread 里，不碰事件循环。
    """
    from PIL import Image, ImageOps                        # noqa: PLC0415
    os.makedirs(THUMB_DIR, exist_ok=True)
    with Image.open(src) as im:
        try:
            # JPEG 支持按 1/2、1/4、1/8 直接解，先把解码量砍掉一个数量级再谈缩放
            im.draft("RGB", (w * 2, w * 2))
        except Exception:                                   # noqa: BLE001
            pass                                            # 非 JPEG（PNG/webp）不支持，照常全解
        im = ImageOps.exif_transpose(im)                    # 手机图的 EXIF 方向，不转就躺倒
        # 先把模式收拾干净再缩：UXP 的解码器只认 Adobe 那套（官方 known-issues：灰度图不渲染），
        # 而且 Pillow 的 thumbnail/reduce 对 16 位、浮点这类模式直接 ValueError。
        # 有透明通道 → PNG 保住通道，没有 → JPEG。
        has_alpha = "A" in im.getbands() or "transparency" in im.info
        if has_alpha:
            fmt, ext = "PNG", ".png"
            if im.mode != "RGBA":
                im = im.convert("RGBA")
        else:
            fmt, ext = "JPEG", ".jpg"
            if im.mode != "RGB":
                im = im.convert("RGB")
        return _save_thumb_image(im, base, w, fit, mode)


def _save_thumb_image(im, base, w, fit="", mode=""):
    """把已解码的 RGB/RGBA 图缩放、补边并原子写入缩略图缓存。"""
    from PIL import Image                                    # noqa: PLC0415

    os.makedirs(THUMB_DIR, exist_ok=True)
    has_alpha = "A" in im.getbands() or "transparency" in im.info
    if has_alpha:
        fmt, ext = "PNG", ".png"
        if im.mode != "RGBA":
            im = im.convert("RGBA")
    else:
        fmt, ext = "JPEG", ".jpg"
        if im.mode != "RGB":
            im = im.convert("RGB")
    raw = mode == "raw"
    box = _thumb_box(fit, w) or (w, w)
    im.thumbnail((w, w) if raw else box)
    if not raw and im.size != box:
        rgba = im.mode == "RGBA"
        canvas = Image.new(im.mode, box, THUMB_PAD_RGB + ((255,) if rgba else ()))
        canvas.paste(im, ((box[0] - im.width) // 2, (box[1] - im.height) // 2),
                     im if rgba else None)
        im = canvas
    fd, tmp = tempfile.mkstemp(dir=THUMB_DIR, suffix=ext)
    os.close(fd)
    try:
        if fmt == "JPEG":
            im.save(tmp, fmt, quality=THUMB_QUALITY, optimize=True)
        else:
            im.save(tmp, fmt, optimize=True)
        dst = base + ext
        os.replace(tmp, dst)
        return dst
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def _rotate_frame_image(im, rotation):
    """按 PyAV frame.rotation 的顺时针语义旋转已解码的 PIL 图。"""
    from PIL import Image                                  # noqa: PLC0415

    angle = int(rotation or 0) % 360
    transpose = getattr(Image, "Transpose", Image)
    if angle == 90:
        return im.transpose(transpose.ROTATE_270)       # PIL 的 ROTATE_90 是逆时针
    if angle == 180:
        return im.transpose(transpose.ROTATE_180)
    if angle == 270:
        return im.transpose(transpose.ROTATE_90)
    return im


def _source_frame_memory(width, height):
    """单个源帧的工作峰值：RGB ndarray + PIL 副本 + float32 临时副本。"""
    return int(width) * int(height) * 3 * (1 + 1 + 4)


def _video_thumb_size(width, height, w, fit, mode, rotation):
    """先算出 _save_thumb_image 最终contain/raw尺寸，供 reformat 直接缩小。"""
    if int(rotation or 0) % 360 in (90, 270):
        width, height = height, width
    box = (w, w) if mode == "raw" else (_thumb_box(fit, w) or (w, w))
    scale = min(1.0, box[0] / float(width), box[1] / float(height))
    return (max(1, min(box[0], int(round(width * scale)))),
            max(1, min(box[1], int(round(height * scale)))))


def _make_video_thumb(src, base, w, fit="", mode="", seek_time=0.0):
    """PyAV 解码 seek_time 之后的第一帧；先按源帧预算拦截，再直接缩到目标尺寸。"""
    import av
    from PIL import Image

    target = max(0.0, float(seek_time or 0.0))
    with av.open(src, mode="r") as container:
        stream = next((s for s in container.streams if s.type == "video"), None)
        if stream is None:
            raise ValueError("没有视频流")
        if _source_frame_memory(stream.width, stream.height) > AV_MEMORY_LIMIT:
            raise ValueError("视频源帧超过 AV 内存保护限制")
        if target > 0:
            # 不能传 stream=：PyAV 会按该流的时间基解释第一个参数，而这里传的是微秒，
            # 相当于要求跳到 1000000 ticks，30fps 视频里约 65 秒，实测任何时间都落到片尾。
            # 容器级 seek 才用微秒时间轴。
            container.seek(int(target * 1000000), backward=True)
        frame = None
        for candidate in container.decode(stream):
            if _source_frame_memory(candidate.width, candidate.height) > AV_MEMORY_LIMIT:
                raise ValueError("视频源帧超过 AV 内存保护限制")
            frame = candidate
            if target <= 0:
                break
            stamp = getattr(candidate, "time", None)
            if stamp is None and getattr(candidate, "pts", None) is not None:
                stamp = float(candidate.pts * stream.time_base)
            if stamp is None or float(stamp) + 1e-6 >= target:
                break
        if frame is None:
            raise ValueError("没有可解码的视频帧")
        rotation = int(getattr(frame, "rotation", 0) or 0)
        out_w, out_h = _video_thumb_size(frame.width, frame.height, w, fit, mode, rotation)
        # 绝不要把完整大帧转成 numpy/PIL；让 PyAV 在 reformat 阶段直接缩到输出尺寸。
        # 90/270 的最终显示宽高已交换，reformat 仍要旋转前的宽高，随后再转 PIL。
        reformat_w, reformat_h = ((out_h, out_w) if rotation % 360 in (90, 270)
                                  else (out_w, out_h))
        frame = frame.reformat(width=reformat_w, height=reformat_h, format="rgb24")
        im = Image.fromarray(frame.to_ndarray())
        im = _rotate_frame_image(im, getattr(frame, "rotation", rotation))
    return _save_thumb_image(im, base, w, fit, mode)


def _thumb_prune_old():
    """清掉 THUMB_KEEP_DAYS 天没再命中的缓存（源图删了/换机了就靠这个收口）。

    认 .webp：老版本在这里出的是 webp，UXP 画不出来，路由已经不再发它，
    留着就是永远命不中的死文件，一起按天数清掉。
    """
    try:
        cutoff = time.time() - THUMB_KEEP_DAYS * 86400
        for fn in os.listdir(THUMB_DIR):
            if not fn.lower().endswith(THUMB_EXTS + (".jpeg", ".webp")):
                continue
            p = os.path.join(THUMB_DIR, fn)
            try:
                st = os.stat(p)
                if max(st.st_mtime, st.st_atime) < cutoff:
                    os.remove(p)
            except OSError:
                pass
    except OSError:
        pass


# ---------------------------------------------------------------- 关键帧挑选
# 每个镜头在窗口内取若干候选帧打分，取最高分者。打分只用 numpy，不引入任何模型：
# 引模型会带来权重下载、显存占用和离线失败，而下面四项指标已足够做预筛。
KEYFRAME_CANDIDATES = 8
# 离镜头边界太近的帧是转场残影，直接排除；按镜头时长的比例算，短镜头不会一刀切掉。
KEYFRAME_EDGE_RATIO = 0.12
KEYFRAME_EDGE_MIN_SECONDS = 0.08
KEYFRAME_ANALYSIS_WIDTH = 320
KEYFRAME_LIMIT = 500
# 每个候选帧都要独立打开容器并 seek（同一容器反复 seek 解不到目标帧），实测单帧约 0.6s。
# 串行时 20 多个镜头就会撞上接口超时，所以按候选帧并行解码；av/PyAV 在解码时会释放 GIL。
KEYFRAME_WORKERS = 8
# 优先用关键帧（I 帧）。实测这个视频 GOP=5 秒、全片 17 个 I 帧，只解 I 帧 0.38 秒就能拿全；
# 而要解一帧非关键帧，得从上个 I 帧往前解 75 帧（32 秒/全片的物理成本）。
# 剪辑软件时间轴上的胶片条本质上就是 I 帧序列，所以它「瞬间出图」。
# 区间里有 I 帧就从 I 帧里挑（评分照做，只是候选变少）；没有才补解非关键帧。
KEYFRAME_FIRST = True
# 扫到的 I 帧指标缓存条数（按源文件 mtime+size 指纹，改过文件自动失效）。
KEYFRAME_INDEX_CACHE = 16
_KEYFRAME_METRICS = {}
_KEYFRAME_METRICS_LOCK = threading.Lock()


def _frame_metrics(gray):
    """一帧灰度图的三项客观指标：清晰度、曝光、亮度均值。"""
    import numpy as np

    arr = np.asarray(gray, dtype=np.float32)
    if arr.size < 4:
        return {"sharpness": 0.0, "exposure": 0.0, "mean": 0.0}
    # 拉普拉斯方差：越高越清晰，运动模糊的帧会明显偏低。
    center = arr[1:-1, 1:-1]
    laplacian = (arr[:-2, 1:-1] + arr[2:, 1:-1] + arr[1:-1, :-2] + arr[1:-1, 2:]
                 - 4.0 * center)
    sharpness = float(laplacian.var())
    mean = float(arr.mean())
    # 曝光偏离中间亮度（128）越多越差；纯黑纯白都是坏帧。
    exposure = 1.0 - min(1.0, abs(mean - 128.0) / 128.0)
    return {"sharpness": sharpness, "exposure": exposure, "mean": mean}


def _score_frame(metrics, sharpness_peak):
    """把指标压成 0~1 的综合分。

    清晰度按本次候选里的最大值归一化（不同镜头量纲不可比），曝光本身就是 0~1。
    清晰度权重更高：模糊帧是硬伤，曝光偏差还能后期救。
    """
    if sharpness_peak <= 0:
        sharp = 0.0
    else:
        sharp = min(1.0, metrics["sharpness"] / sharpness_peak)
    return 0.7 * sharp + 0.3 * metrics["exposure"]


def _candidate_times(start, end, count=KEYFRAME_CANDIDATES):
    """镜头内均匀取候选时间点，避开两端边界。"""
    span = max(0.0, end - start)
    if span <= 0:
        return []
    edge = max(KEYFRAME_EDGE_MIN_SECONDS, span * KEYFRAME_EDGE_RATIO)
    if span <= 2 * edge:
        # 镜头太短：退化成取中点，总比拿边界帧强。
        return [start + span / 2.0]
    low, high = start + edge, end - edge
    if count <= 1:
        return [(low + high) / 2.0]
    step = (high - low) / float(count - 1)
    return [low + step * i for i in range(count)]


def _decode_frame_gray(path, target_time, analysis_width=KEYFRAME_ANALYSIS_WIDTH):
    """打开源、seek 到 target_time 之后解出第一帧，直接缩成小灰度图。

    每个候选都重新开容器：同一个 container 反复 seek 时解码器状态不会重置，
    第二次 seek 会从上次的解码位置继续，实测每次都拿到同一帧。
    """
    import av
    import numpy as np

    with av.open(path, mode="r") as container:
        stream = next((s for s in container.streams if s.type == "video"), None)
        if stream is None:
            raise ValueError("没有视频流")
        if _source_frame_memory(stream.width, stream.height) > AV_MEMORY_LIMIT:
            raise ValueError("视频源帧超过 AV 内存保护限制")
        # 不能传 stream=：PyAV 会按该流的时间基解释第一个参数，而传进去的是微秒，
        # 相当于要求跳到 1000000 ticks（约 65 秒），实测任何时间都落到片尾。
        # 容器级 seek 才用微秒时间轴。
        container.seek(int(max(0.0, target_time) * 1000000), backward=True)
        frame = None
        for candidate in container.decode(stream):
            if _source_frame_memory(candidate.width, candidate.height) > AV_MEMORY_LIMIT:
                raise ValueError("视频源帧超过 AV 内存保护限制")
            frame = candidate
            stamp = getattr(candidate, "time", None)
            if stamp is None and getattr(candidate, "pts", None) is not None:
                stamp = float(candidate.pts * stream.time_base)
            if stamp is None or float(stamp) + 1e-6 >= target_time:
                break
        if frame is None:
            return None
        scale = min(1.0, float(analysis_width) / float(max(1, frame.width)))
        width = max(2, int(round(frame.width * scale)))
        height = max(2, int(round(frame.height * scale)))
        small = frame.reformat(width=width, height=height, format="gray")
        return np.asarray(small.to_ndarray(), dtype=np.float32)


def _decode_shot_gray(path, start, end, moments, analysis_width=KEYFRAME_ANALYSIS_WIDTH,
                      cancel=None, deadline=None):
    """在一个镜头内只 seek 一次，顺序解码，沿途取出各候选时刻的帧。

    返回 [(moment, gray), ...]，顺序与 moments 一致，解不出帧的时刻直接缺席。

    为什么不是每个候选各 seek 一次：源的关键帧间隔（GOP）实测可达 5 秒，seek 只会落到
    前一个关键帧，之后还要逐帧解码到目标时刻。按候选逐个 seek 等于把同一段反复解码，
    12 段 × 8 候选实测 75 秒；改为每段 seek 一次顺序扫过去，同样的帧只需 24 秒。
    """
    import av
    import numpy as np

    if not moments:
        return []
    width = int(analysis_width)
    with av.open(path, mode="r") as container:
        stream = next((s for s in container.streams if s.type == "video"), None)
        if stream is None:
            raise ValueError("没有视频流")
        if _source_frame_memory(stream.width, stream.height) > AV_MEMORY_LIMIT:
            raise ValueError("视频源帧超过 AV 内存保护限制")
        # 容器级 seek 用微秒时间轴；传 stream= 会按该流时间基解释，实测会落到片尾。
        container.seek(int(max(0.0, start) * 1000000), backward=True)
        pending = list(moments)
        out = []
        for candidate in container.decode(stream):
            if cancel is not None and cancel.is_set():
                raise RuntimeError("关键帧挑选已取消")
            if deadline is not None and time.monotonic() > deadline:
                raise TimeoutError("关键帧挑选超时")
            if _source_frame_memory(candidate.width, candidate.height) > AV_MEMORY_LIMIT:
                raise ValueError("视频源帧超过 AV 内存保护限制")
            stamp = getattr(candidate, "time", None)
            if stamp is None and getattr(candidate, "pts", None) is not None:
                stamp = float(candidate.pts * stream.time_base)
            if stamp is None:
                continue
            stamp = float(stamp)
            if stamp > end + 1e-6 and not pending:
                break
            # 一帧可能同时越过多个候选时刻（候选比帧间隔还密时），都按这一帧记录。
            while pending and stamp + 1e-6 >= pending[0]:
                moment = pending.pop(0)
                scale = min(1.0, float(width) / float(max(1, candidate.width)))
                w = max(2, int(round(candidate.width * scale)))
                h = max(2, int(round(candidate.height * scale)))
                small = candidate.reformat(width=w, height=h, format="gray")
                out.append((moment, np.asarray(small.to_ndarray(), dtype=np.float32)))
            if not pending:
                break
            if stamp > end + 1e-6:
                break
    return out


def _scan_keyframe_metrics(path, until, analysis_width=KEYFRAME_ANALYSIS_WIDTH,
                           cancel=None, deadline=None):
    """顺序扫过容器，只解码关键帧，顺手算好指标。

    返回 ([(time, metrics), ...], 扫到的时间点)。解码器设 skip_frame=NONKEY 后不会去解
    P/B 帧，所以成本只和 I 帧数量有关：实测 85 秒视频 17 个 I 帧只要 0.38 秒，
    而顺序解完全部 2547 帧要 32 秒——这就是剪辑软件胶片条「瞬间出图」的原因。
    """
    import av
    import numpy as np

    out = []
    width = int(analysis_width)
    last = -1.0
    with av.open(path, mode="r") as container:
        stream = next((s for s in container.streams if s.type == "video"), None)
        if stream is None:
            raise ValueError("没有视频流")
        if _source_frame_memory(stream.width, stream.height) > AV_MEMORY_LIMIT:
            raise ValueError("视频源帧超过 AV 内存保护限制")
        stream.codec_context.skip_frame = "NONKEY"
        for frame in container.decode(stream):
            if cancel is not None and cancel.is_set():
                raise RuntimeError("关键帧挑选已取消")
            if deadline is not None and time.monotonic() > deadline:
                raise TimeoutError("关键帧挑选超时")
            if _source_frame_memory(frame.width, frame.height) > AV_MEMORY_LIMIT:
                raise ValueError("视频源帧超过 AV 内存保护限制")
            stamp = getattr(frame, "time", None)
            if stamp is None and getattr(frame, "pts", None) is not None:
                stamp = float(frame.pts * stream.time_base)
            if stamp is None:
                continue
            stamp = float(stamp)
            last = stamp
            scale = min(1.0, float(width) / float(max(1, frame.width)))
            w = max(2, int(round(frame.width * scale)))
            h = max(2, int(round(frame.height * scale)))
            small = frame.reformat(width=w, height=h, format="gray")
            gray = np.asarray(small.to_ndarray(), dtype=np.float32)
            out.append((stamp, _frame_metrics(gray)))
            if stamp > until + 1e-6:
                break
    return out, last


def _cached_keyframe_metrics(path, until):
    """按源文件指纹缓存 I 帧指标，避免每次打开浮层都重扫一遍。"""
    try:
        stat = os.stat(path)
    except OSError:
        return [], -1.0
    key = "%s|%d|%d|%d" % (path, stat.st_mtime_ns, stat.st_size, KEYFRAME_ANALYSIS_WIDTH)
    with _KEYFRAME_METRICS_LOCK:
        hit = _KEYFRAME_METRICS.get(key)
    # 之前只扫到更早的位置就不算命中：区间越长需要越多的 I 帧。
    if hit is not None and hit[1] + 1e-6 >= until:
        return hit
    metrics, last = _scan_keyframe_metrics(path, until)
    with _KEYFRAME_METRICS_LOCK:
        if len(_KEYFRAME_METRICS) >= KEYFRAME_INDEX_CACHE:
            _KEYFRAME_METRICS.clear()
        _KEYFRAME_METRICS[key] = (metrics, last)
    return metrics, last


def pick_keyframes(path, segments, candidates=KEYFRAME_CANDIDATES, cancel=None, timeout=None) -> dict:
    """为每个镜头挑一张最佳关键帧。

    segments 是 [{start, end}]（秒，相对源起点）。返回
    {ok, count, keyframes:[{index, start, end, time, score, sharpness, exposure}]}，
    time 是选中的帧相对源起点的时间，交给 /ps/thumb?t= 即可取图。
    评分只用清晰度与曝光两项客观指标，是预筛而非审美判断。
    """
    import av

    try:
        candidates = int(candidates)
    except (TypeError, ValueError):
        return {"ok": False, "error": "候选帧数必须是整数"}
    if candidates < 1 or candidates > 64:
        return {"ok": False, "error": "候选帧数必须在 1 到 64 之间"}
    if not isinstance(segments, list) or not segments:
        return {"ok": False, "error": "至少需要一个镜头区间"}
    if len(segments) > KEYFRAME_LIMIT:
        return {"ok": False, "error": "镜头数超过 %d 上限" % KEYFRAME_LIMIT}

    deadline = time.monotonic() + float(timeout) if timeout is not None else None
    # 先把所有区间校验一遍：参数错误要在开工前一次性拒掉，不能跑一半才报错。
    windows = []
    for index, segment in enumerate(segments):
        if not isinstance(segment, dict):
            return {"ok": False, "error": "第 %d 段必须是对象" % (index + 1)}
        try:
            start = float(segment["start"])
            end = float(segment["end"])
        except (KeyError, TypeError, ValueError):
            return {"ok": False, "error": "第 %d 段缺少合法的 start/end" % (index + 1)}
        if not math.isfinite(start) or not math.isfinite(end) or end <= start or start < 0:
            return {"ok": False, "error": "第 %d 段区间非法" % (index + 1)}
        windows.append((index, start, end))

    # 先用 I 帧覆盖：区间内有 I 帧就从 I 帧里评分挑选，不解任何 P/B 帧。
    # 只有覆盖不到的镜头才补解非关键帧——每个镜头仍只 seek 一次、顺序取全部候选，
    # 因为逐候选 seek 会把同一段反复解码（GOP 实测 5 秒），是更早前撞超时的主因。
    scored_by_index = {}
    gaps = []
    try:
        import av  # noqa: F401
        pool = []
        if KEYFRAME_FIRST:
            try:
                pool, _scanned = _cached_keyframe_metrics(
                    path, max(end for _index, _start, end in windows))
            except (RuntimeError, TimeoutError):
                raise                                   # 取消/超时按错误上报，不静默降级
            except Exception:                           # noqa: BLE001
                pool = []                               # 扫不了就退回逐帧解码
        # 命中 I 帧时下面可能一个非关键帧都不解，取消信号就没地方检查了，这里补一次。
        if cancel is not None and cancel.is_set():
            raise RuntimeError("关键帧挑选已取消")
        for index, start, end in windows:
            # I 帧位置固定，边界余量要比候选帧宽松：短镜头的整个区间可能只有一个 I 帧。
            margin = min(KEYFRAME_EDGE_MIN_SECONDS, (end - start) * KEYFRAME_EDGE_RATIO)
            lo, hi = start + margin, end - margin
            inside = [(moment, metrics) for moment, metrics in pool
                      if lo - 1e-3 <= moment <= hi + 1e-3]
            if inside:
                scored_by_index[index] = inside
            else:
                gaps.append((index, start, end))

        def score_shot(window):
            index, start, end = window
            moments = _candidate_times(start, end, candidates)
            frames = _decode_shot_gray(path, start, end, moments, cancel=cancel, deadline=deadline)
            return index, [(moment, _frame_metrics(gray)) for moment, gray in frames]

        if gaps:
            workers = max(1, min(KEYFRAME_WORKERS, len(gaps)))
            if workers > 1:
                with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as executor:
                    for index, scored in executor.map(score_shot, gaps):
                        if scored:
                            scored_by_index[index] = scored
            else:
                for window in gaps:
                    index, scored = score_shot(window)
                    if scored:
                        scored_by_index[index] = scored
    except Exception as exc:                            # noqa: BLE001
        return {"ok": False, "error": "关键帧挑选失败：%s" % exc}

    keyframes = []
    for index, start, end in windows:
        scored = scored_by_index.get(index, [])
        if not scored:
            keyframes.append({"index": index, "start": start, "end": end,
                              "time": start + (end - start) / 2.0, "score": 0.0,
                              "sharpness": 0.0, "exposure": 0.0, "fallback": True})
            continue
        scored.sort(key=lambda pair: pair[0])
        peak = max(metrics["sharpness"] for _moment, metrics in scored)
        best = None
        for moment, metrics in scored:
            score = _score_frame(metrics, peak)
            if best is None or score > best["score"]:
                best = {"index": index, "start": start, "end": end, "time": moment,
                        "score": score, "sharpness": metrics["sharpness"],
                        "exposure": metrics["exposure"], "fallback": False}
        keyframes.append(best)
    return {"ok": True, "count": len(keyframes), "keyframes": keyframes}


# ---------------------------------------------------------------- 封面导出（ffmpeg 子进程）
# 为什么换 ffmpeg 而不继续用 PyAV 逐帧解：同一段 85 秒视频顺序解 2547 帧，
# PyAV 实测 32.4 秒、ffmpeg 命令行 5.9 秒，差 5.5 倍——差在 PyAV 每帧都要过一遍 Python + numpy。
# 封面的活是「一次出几十张、每张都要」，交给子进程最划算；进程启动约 150ms，
# 摊到每张图上可以忽略，而且导出即 JPEG，省掉原先「挑帧解一遍灰度、前端取图再解一遍 RGB」。
COVER_DIR = os.path.join(os.path.dirname(paths.WORKFLOW_DIR), "kedou_covers")
COVER_WIDTH = 320
COVER_QUALITY = 4
COVER_WORKERS = 8
COVER_KEEP_DAYS = 30
_COVER_KEY_RE = re.compile(r"^[0-9a-f]{40}$")
_FFMPEG_BIN = {}
_FFMPEG_LOCK = threading.Lock()
_FFPROBE_KEYS = {}
_FFPROBE_KEYS_LOCK = threading.Lock()
_FFPROBE_KEYS_LIMIT = 32


def _no_window():
    """Windows 上别让子进程弹黑框。"""
    if os.name == "nt":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
    return {}


def _run_quiet(cmd, timeout=60):
    try:
        return subprocess.run(cmd, capture_output=True, timeout=timeout, check=False,
                              stdin=subprocess.DEVNULL, **_no_window())
    except (OSError, subprocess.SubprocessError):
        return None


def _ffmpeg_tools():
    """定位 ffmpeg / ffprobe，返回 (ffmpeg, ffprobe)，缺失给空串。

    查找顺序：环境变量 KEDOU_FFMPEG → PATH → 插件目录 / 插件 ffmpeg/bin / ComfyUI 根。
    找不到就是找不到，调用方必须能退回 PyAV，不能假设它一定在。
    """
    with _FFMPEG_LOCK:
        if "resolved" in _FFMPEG_BIN:
            return _FFMPEG_BIN["ffmpeg"], _FFMPEG_BIN["ffprobe"]
        _FFMPEG_BIN["resolved"] = True
        exe = ".exe" if os.name == "nt" else ""
        cands = []
        env = (os.environ.get("KEDOU_FFMPEG") or "").strip()
        if env:
            cands.append(env)
        for name in ("ffmpeg" + exe, "ffmpeg"):
            found = shutil.which(name)
            if found:
                cands.append(found)
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        cands.extend([os.path.join(root, "ffmpeg" + exe),
                      os.path.join(root, "ffmpeg", "bin", "ffmpeg" + exe),
                      os.path.join(os.path.dirname(root), "ffmpeg" + exe)])
        ffmpeg = ""
        for cand in cands:
            if cand and os.path.isfile(cand):
                ffmpeg = cand
                break
        probe = ""
        if ffmpeg:
            local = os.path.join(os.path.dirname(ffmpeg), "ffprobe" + exe)
            if os.path.isfile(local):
                probe = local
            else:
                probe = shutil.which("ffprobe" + exe) or shutil.which("ffprobe") or ""
        _FFMPEG_BIN["ffmpeg"], _FFMPEG_BIN["ffprobe"] = ffmpeg, probe
        return ffmpeg, probe


def _ffprobe_keyframes(path):
    """只读索引拿 I 帧时间，不解码任何帧。成功返回升序列表，失败返回 None。

    按源文件指纹缓存：ffprobe 读 2547 个 packet 要 0.6 秒，同一个视频重开面板不该再付一次。
    """
    try:
        stat = os.stat(path)
        cache_key = "%s|%d|%d" % (path, stat.st_mtime_ns, stat.st_size)
    except OSError:
        cache_key = ""
    if cache_key:
        with _FFPROBE_KEYS_LOCK:
            hit = _FFPROBE_KEYS.get(cache_key)
        if hit is not None:
            return hit
    _ffmpeg, probe = _ffmpeg_tools()
    if not probe:
        return None
    res = _run_quiet([probe, "-v", "error", "-select_streams", "v:0", "-show_packets",
                      "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", path],
                     timeout=30)
    if res is None or res.returncode != 0:
        return None
    times = []
    for line in res.stdout.decode("utf-8", "replace").splitlines():
        parts = line.strip().split(",")
        if len(parts) < 2 or "K" not in parts[1]:
            continue
        try:
            times.append(float(parts[0]))
        except ValueError:
            continue
    times.sort()
    if not times:
        return None
    if cache_key:
        with _FFPROBE_KEYS_LOCK:
            if len(_FFPROBE_KEYS) >= _FFPROBE_KEYS_LIMIT:
                _FFPROBE_KEYS.clear()
            _FFPROBE_KEYS[cache_key] = times
    return times


def _cover_key(src, moment, width):
    """缓存键：源文件指纹 + 取图时刻 + 宽度。源变则键变，可以放心让浏览器长缓存。"""
    try:
        stat = os.stat(src)
        stamp = "%d|%d" % (stat.st_mtime_ns, stat.st_size)
    except OSError:
        stamp = "0|0"
    raw = "%s|%s|%.3f|%d" % (src, stamp, float(moment), int(width))
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()


def _render_cover(path, moment, width, dst):
    """用 ffmpeg 导出 moment 处一帧到 dst（JPEG）。

    -ss 放在 -i 之前是输入 seek：落到前一个关键帧再精确丢弃到目标时刻。实测命中
    关键帧时 185ms、非关键帧 400ms（含约 150ms 进程启动）。
    """
    ffmpeg, _probe = _ffmpeg_tools()
    if not ffmpeg:
        return False
    cmd = [ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
           "-ss", "%.3f" % float(moment), "-i", path, "-frames:v", "1",
           "-vf", "scale=%d:-2" % int(width), "-q:v", str(COVER_QUALITY), dst]
    res = _run_quiet(cmd, timeout=90)
    return res is not None and res.returncode == 0 and os.path.isfile(dst)


def _pick_cover_moment(start, end, marks):
    """在镜头里挑取图时刻：优先落在区间内的 I 帧（离中点最近的），否则取中点。"""
    mid = (start + end) / 2.0
    margin = min(KEYFRAME_EDGE_MIN_SECONDS, (end - start) * KEYFRAME_EDGE_RATIO)
    lo, hi = start + margin, end - margin
    inside = [m for m in (marks or []) if lo - 1e-3 <= m <= hi + 1e-3]
    if inside:
        return min(inside, key=lambda m: abs(m - mid))
    return mid


def _cover_prune_old():
    """清掉 COVER_KEEP_DAYS 天没再命中的封面缓存。"""
    cutoff = time.time() - COVER_KEEP_DAYS * 86400
    try:
        names = os.listdir(COVER_DIR)
    except OSError:
        return
    for fn in names:
        if not fn.lower().endswith(".jpg"):
            continue
        p = os.path.join(COVER_DIR, fn)
        try:
            st = os.stat(p)
            if max(st.st_mtime, st.st_atime) < cutoff:
                os.remove(p)
        except OSError:
            continue


def cover_file(key):
    """把 /ps/covers/<key>.jpg 的 key 映射成真实路径；非法或不存在的给空串。"""
    if not _COVER_KEY_RE.match(key or ""):
        return ""
    path = os.path.join(COVER_DIR, key + ".jpg")
    return path if os.path.isfile(path) else ""


def render_segment_covers(path, segments, width=COVER_WIDTH, cancel=None, timeout=None):
    """为每个镜头导出一张 JPEG 封面，返回 {ok, count, failed, covers, ffmpeg}。

    covers 每项：{index, start, end, time, key, url, cached}，url 形如 /ps/covers/<key>.jpg。
    没有 ffmpeg 时返回 {ok: False, error}，调用方要能退回 PyAV 取图路径。
    """
    ffmpeg, _probe = _ffmpeg_tools()
    if not ffmpeg:
        return {"ok": False, "code": "no-ffmpeg", "error": "未找到 ffmpeg，请设置 KEDOU_FFMPEG 或改用 /ps/video/keyframes"}
    try:
        width = int(width)
    except (TypeError, ValueError):
        return {"ok": False, "error": "宽度必须是整数"}
    if width < 16 or width > THUMB_MAX_SIDE:
        return {"ok": False, "error": "宽度必须在 16 到 %d 之间" % THUMB_MAX_SIDE}
    if not isinstance(segments, list) or not segments:
        return {"ok": False, "error": "至少需要一个镜头区间"}
    if len(segments) > KEYFRAME_LIMIT:
        return {"ok": False, "error": "镜头数超过 %d 上限" % KEYFRAME_LIMIT}

    windows = []
    for index, segment in enumerate(segments):
        if not isinstance(segment, dict):
            return {"ok": False, "error": "第 %d 段必须是对象" % (index + 1)}
        try:
            start = float(segment["start"])
            end = float(segment["end"])
        except (KeyError, TypeError, ValueError):
            return {"ok": False, "error": "第 %d 段缺少合法的 start/end" % (index + 1)}
        if not math.isfinite(start) or not math.isfinite(end) or end <= start or start < 0:
            return {"ok": False, "error": "第 %d 段区间非法" % (index + 1)}
        windows.append((index, start, end))

    deadline = time.monotonic() + float(timeout) if timeout is not None else None
    # ffprobe 只读索引，比解码快得多；拿不到就退回 PyAV 的 I 帧表（结果一样，慢一点）。
    marks = _ffprobe_keyframes(path)
    if not marks:
        try:
            marks, _scanned = _cached_keyframe_metrics(
                path, max(end for _index, _start, end in windows))
        except Exception:                               # noqa: BLE001
            marks = []

    try:
        os.makedirs(COVER_DIR, exist_ok=True)
    except OSError as exc:
        return {"ok": False, "error": "封面目录不可写：%s" % exc}

    covers = []
    pending = []
    for index, start, end in windows:
        moment = _pick_cover_moment(start, end, marks)
        key = _cover_key(path, moment, width)
        dst = os.path.join(COVER_DIR, key + ".jpg")
        cached = os.path.isfile(dst)
        covers.append({"index": index, "start": start, "end": end, "time": round(moment, 3),
                       "key": key, "url": "/ps/covers/%s.jpg" % key, "cached": cached})
        if not cached:
            pending.append((dst, moment))

    if pending:
        workers = max(1, min(COVER_WORKERS, len(pending)))

        def worker(job):
            dst, moment = job
            if cancel is not None and cancel.is_set():
                return False
            if deadline is not None and time.monotonic() > deadline:
                return False
            ok = _render_cover(path, moment, width, dst)
            if not ok and os.path.isfile(dst):
                try:
                    os.remove(dst)                      # 半截文件不能留在缓存里
                except OSError:
                    pass
            return ok

        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            list(pool.map(worker, pending))
        if cancel is not None and cancel.is_set():
            return {"ok": False, "error": "封面导出已取消"}
        if deadline is not None and time.monotonic() > deadline:
            return {"ok": False, "error": "封面导出超时"}

    failed = sum(1 for item in covers
                 if not os.path.isfile(os.path.join(COVER_DIR, item["key"] + ".jpg")))
    return {"ok": True, "count": len(covers), "failed": failed, "covers": covers,
            "ffmpeg": os.path.basename(ffmpeg)}


# ---------------------------------------------------------------- 音频波形
WAVEFORM_DIR = os.path.join(os.path.dirname(paths.WORKFLOW_DIR), "kedou_waveforms")
WAVEFORM_WIDTH = 1024
WAVEFORM_KEEP_DAYS = 30

# ---------------------------------------------------------------- 音频规范化
# 不同素材采样率与音量各不相同，混进同一条成片会忽大忽小。归一化到统一采样率与目标
# 响度后再合成。目标响度取 -16 LUFS 近似值（网络视频常用 -14 到 -16）。
AUDIO_TARGET_RATE = 48000
AUDIO_TARGET_LUFS = -16.0
AUDIO_MAX_GAIN_DB = 24.0
AUDIO_SUPPORTED_RATES = (8000, 11025, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000)
AUDIO_LIMIT_SECONDS = 3600


def _audio_frame_float(frame):
    """把一帧音频解码成 -1~1 的 float32，形状 [channels, samples]；不支持的格式返回 None。

    AudioFrame 没有 reformat（那是 VideoFrame 的），格式转换只能走 AudioResampler。
    to_ndarray() 给的是编码器原生量纲（s16 的峰值是上万），必须先转 fltp 再读。
    """
    import av
    import numpy as np

    fmt = getattr(getattr(frame, "format", None), "name", "") or ""
    layout = getattr(getattr(frame, "layout", None), "name", "") or "mono"
    target = frame
    if fmt != "fltp":
        try:
            resampler = av.AudioResampler(format="fltp", layout=layout, rate=int(frame.sample_rate))
            frames = resampler.resample(frame)
            frames += resampler.resample(None)
        except Exception:                               # noqa: BLE001
            return None
        if not frames:
            return None
        target = frames[0]
    try:
        arr = np.asarray(target.to_ndarray(), dtype=np.float32)
    except Exception:                                   # noqa: BLE001
        return None
    if arr.size == 0:
        return None
    if arr.ndim == 1:
        arr = arr.reshape(1, -1)
    return arr


def _audio_rms_db(samples):
    """整体 RMS 的 dBFS；全静音返回 -inf。"""
    import numpy as np

    if len(samples) == 0:
        return float("-inf")
    rms = float(np.sqrt(np.mean(np.square(np.asarray(samples, dtype=np.float32)))))
    if rms <= 0:
        return float("-inf")
    return 20.0 * math.log10(rms)


def normalize_audio(path, target_rate=AUDIO_TARGET_RATE, target_lufs=AUDIO_TARGET_LUFS,
                    cancel=None, timeout=None) -> dict:
    """把音频重采样到 target_rate 并把整体响度对齐到 target_lufs。

    返回 {ok, path, sample_rate, source_rate, gain_db, peak, duration}，path 是写出
    的规范化文件（临时文件，调用方负责清理或转存）。增益有上限 AUDIO_MAX_GAIN_DB，
    纯静音不做放大（否则会把底噪顶成噪声）。target_rate 必须在
    AUDIO_SUPPORTED_RATES 内，编码器只保证这些采样率可用。
    """
    import av
    import numpy as np

    try:
        target_rate = int(target_rate)
        target_lufs = float(target_lufs)
    except (TypeError, ValueError):
        return {"ok": False, "error": "目标采样率与响度必须是数字"}
    if target_rate not in AUDIO_SUPPORTED_RATES:
        return {"ok": False, "error": "不支持的目标采样率：%d" % target_rate}
    if not math.isfinite(target_lufs):
        return {"ok": False, "error": "目标响度必须是有限数字"}

    deadline = time.monotonic() + float(timeout) if timeout is not None else None
    tmp = None
    try:
        chunks = []
        source_rate = 0
        channels = 0
        with av.open(path, mode="r") as container:
            stream = next((s for s in container.streams if s.type == "audio"), None)
            if stream is None:
                raise ValueError("没有音频流")
            source_rate = int(stream.codec_context.sample_rate)
            channels = int(stream.channels)
            if channels not in (1, 2):
                raise ValueError("只支持单声道或双声道音频")
            for frame in container.decode(stream):
                if cancel is not None and cancel.is_set():
                    raise RuntimeError("音频规范化已取消")
                if deadline is not None and time.monotonic() > deadline:
                    raise TimeoutError("音频规范化超时")
                # to_ndarray() 给的是编码器原生格式（s16 就是 int16 原始值，峰值上万），
                # 必须按 sample_format 归一化到 -1~1，否则增益会算成放大几百倍。
                arr = _audio_frame_float(frame)
                if arr is None:
                    continue
                if arr.ndim == 1:
                    arr = arr.reshape(1, -1)
                elif arr.shape[0] != channels and arr.shape[1] == channels:
                    arr = arr.T
                chunks.append(np.ascontiguousarray(arr))
        if not chunks or source_rate <= 0:
            raise ValueError("音频没有可解码的采样")
        data = np.concatenate(chunks, axis=1)
        duration = data.shape[1] / float(source_rate)
        if duration > AUDIO_LIMIT_SECONDS:
            raise ValueError("音频超过 %d 秒上限" % AUDIO_LIMIT_SECONDS)

        # 先算增益再重采样：增益是整体标量，重采样不改变它。
        mono = np.max(np.abs(data), axis=0) if channels > 1 else np.abs(data[0])
        current_db = _audio_rms_db(mono)
        if not math.isfinite(current_db):
            gain_db = 0.0
        else:
            gain_db = target_lufs - current_db
            gain_db = max(-AUDIO_MAX_GAIN_DB, min(AUDIO_MAX_GAIN_DB, gain_db))
        gain = float(10.0 ** (gain_db / 20.0))
        scaled = data * gain
        # 削波保护：峰值超过满刻度就按比例压回去，不做硬削。
        peak = float(np.max(np.abs(scaled))) if scaled.size else 0.0
        if peak > 1.0:
            scaled = scaled / peak
            gain_db -= 20.0 * math.log10(peak)

        fd, tmp = tempfile.mkstemp(prefix=".kedou-audio-", suffix=".wav")
        os.close(fd)
        layout = "mono" if channels == 1 else "stereo"
        with av.open(tmp, mode="w") as output:
            out_stream = output.add_stream("pcm_s16le", rate=target_rate)
            out_stream.codec_context.layout = layout
            resampler = av.AudioResampler(format="s16", layout=layout, rate=target_rate)
            frame = av.AudioFrame.from_ndarray(
                np.ascontiguousarray(scaled.reshape(channels, -1)), format="fltp", layout=layout)
            frame.sample_rate = source_rate
            # resample() 返回 frame 列表（可能拆成多帧），逐帧喂给编码器；flush 传 None 同理。
            for resampled in resampler.resample(frame):
                for packet in out_stream.encode(resampled):
                    output.mux(packet)
            for resampled in resampler.resample(None):
                for packet in out_stream.encode(resampled):
                    output.mux(packet)
        return {"ok": True, "path": tmp, "sample_rate": target_rate,
                "source_rate": source_rate, "gain_db": gain_db,
                "peak": float(np.max(np.abs(scaled))) if scaled.size else 0.0,
                "duration": duration}
    except Exception as exc:                            # noqa: BLE001
        if tmp:
            try:
                os.remove(tmp)
            except OSError:
                pass
        return {"ok": False, "error": "音频规范化失败：%s" % exc}


# ---------------------------------------------------------------- 静音检测
# 分析窗口固定 20ms：足够短能定位语句间隙，足够长不会被单个采样抖动误判。
SILENCE_WINDOW_SECONDS = 0.02
SILENCE_MIN_SECONDS = 0.3
SILENCE_DEFAULT_THRESHOLD_DB = -40.0
SILENCE_LIMIT = 2000


def _decode_audio_mono(src, cancel=None, deadline=None):
    """解码整条音轨为单声道 float32 绝对值序列；返回 (samples, sample_rate)。

    与波形共用同样的解码口径（PyAV 按帧转单声道），但不落盘、不画图。
    """
    import av
    import numpy as np

    chunks = []
    rate = 0
    with av.open(src, mode="r") as container:
        stream = next((s for s in container.streams if s.type == "audio"), None)
        if stream is None:
            raise ValueError("没有音频流")
        channels = int(stream.channels)
        rate = int(stream.codec_context.sample_rate)
        for frame in container.decode(stream):
            if cancel is not None and cancel.is_set():
                raise RuntimeError("静音检测已取消")
            if deadline is not None and time.monotonic() > deadline:
                raise TimeoutError("静音检测超时")
            arr = np.abs(frame.to_ndarray().astype(np.float32, copy=False))
            if arr.ndim == 1:
                mono = arr
            elif arr.ndim == 2 and arr.shape[0] == channels:
                mono = np.max(arr, axis=0)
            elif arr.ndim == 2 and arr.shape[1] == channels:
                mono = np.max(arr, axis=1)
            else:
                mono = np.max(arr.reshape(-1, channels), axis=1)
            mono = np.asarray(mono, dtype=np.float32)
            if len(mono):
                chunks.append(mono)
    if not chunks or rate <= 0:
        raise ValueError("音频没有可解码的采样")
    return np.concatenate(chunks), rate


def detect_silence(path, threshold_db=SILENCE_DEFAULT_THRESHOLD_DB,
                   min_seconds=SILENCE_MIN_SECONDS, cancel=None, timeout=None) -> dict:
    """按窗口 RMS 能量找出静音区间。

    返回 {ok, duration, threshold_db, min_seconds, silences:[{start,end,seconds}], count}。
    窗口能量低于阈值且连续时长不短于 min_seconds 才算静音；开头与结尾的静音也算。
    threshold_db 是相对满刻度的 dBFS（-40 表示低于满刻度 40dB）。
    """
    try:
        import numpy as np
    except ImportError as exc:
        return {"ok": False, "error": "numpy 不可用，无法检测静音：%s" % exc}
    try:
        threshold_db = float(threshold_db)
        min_seconds = float(min_seconds)
    except (TypeError, ValueError):
        return {"ok": False, "error": "阈值与最小时长必须是数字"}
    if not math.isfinite(threshold_db) or not math.isfinite(min_seconds):
        return {"ok": False, "error": "阈值与最小时长必须是有限数字"}
    if min_seconds <= 0:
        return {"ok": False, "error": "最小时长必须大于 0"}
    deadline = time.monotonic() + float(timeout) if timeout is not None else None
    try:
        samples, rate = _decode_audio_mono(path, cancel=cancel, deadline=deadline)
    except Exception as exc:                           # noqa: BLE001
        return {"ok": False, "error": "音频解码失败：%s" % exc}

    duration = len(samples) / float(rate)
    window = max(1, int(round(SILENCE_WINDOW_SECONDS * rate)))
    usable = len(samples) // window * window
    if usable <= 0:
        return {"ok": True, "duration": duration, "threshold_db": threshold_db,
                "min_seconds": min_seconds, "silences": [], "count": 0}
    frames = samples[:usable].reshape(-1, window)
    rms = np.sqrt(np.mean(np.square(frames), axis=1))
    # 20*log10(rms) 在 rms 为 0 时是 -inf，视为静音；用极小值夹住避免告警。
    with np.errstate(divide="ignore"):
        levels = 20.0 * np.log10(np.maximum(rms, 1e-12))
    quiet = levels < threshold_db

    silences = []
    start = None
    for index, is_quiet in enumerate(quiet):
        if is_quiet and start is None:
            start = index
        elif not is_quiet and start is not None:
            begin = start * window / float(rate)
            end = index * window / float(rate)
            if end - begin >= min_seconds:
                silences.append({"start": begin, "end": end, "seconds": end - begin})
            start = None
    if start is not None:
        begin = start * window / float(rate)
        end = duration
        if end - begin >= min_seconds:
            silences.append({"start": begin, "end": end, "seconds": end - begin})

    truncated = len(silences) > SILENCE_LIMIT
    if truncated:
        silences = silences[:SILENCE_LIMIT]
    return {"ok": True, "duration": duration, "threshold_db": threshold_db,
            "min_seconds": min_seconds, "silences": silences, "count": len(silences),
            "truncated": truncated}


def _make_waveform(src, base, width=WAVEFORM_WIDTH, cancel=None, timeout=None):
    """PyAV 解码音频，按全局采样区间保留峰值；支持协作取消与解码超时。"""
    import av
    import numpy as np
    from PIL import Image, ImageDraw

    width = max(128, min(2048, int(width)))
    height = max(64, width // 4)
    peaks = np.zeros(width, dtype=np.float32)
    total = 0
    deadline = time.monotonic() + float(timeout) if timeout is not None else None
    with av.open(src, mode="r") as container:
        stream = next((s for s in container.streams if s.type == "audio"), None)
        if stream is None:
            raise ValueError("没有音频流")
        channels = int(stream.channels)
        rate = int(stream.codec_context.sample_rate)
        expected = 0
        # AudioStream.frames 是音频帧/包数，不是采样数；必须先按 duration×sample_rate 换算。
        if stream.duration is not None and stream.time_base:
            expected = int(float(stream.duration * stream.time_base) * rate)
        if expected <= 0 and container.duration is not None and av.time_base:
            expected = int(float(container.duration / av.time_base) * rate)
        if expected <= 0:
            raise ValueError("无法确定音频采样数（缺少 stream/container duration）")
        for frame in container.decode(stream):
            if cancel is not None and cancel.is_set():
                raise RuntimeError("波形生成已取消")
            if deadline is not None and time.monotonic() > deadline:
                raise TimeoutError("波形生成超时")
            arr = np.abs(frame.to_ndarray().astype(np.float32, copy=False))
            if arr.ndim == 1:
                mono = arr
            elif arr.ndim == 2 and arr.shape[0] == channels:
                mono = np.max(arr, axis=0)
            elif arr.ndim == 2 and arr.shape[1] == channels:
                mono = np.max(arr, axis=1)
            else:
                mono = np.max(arr.reshape(-1, channels), axis=1)
            mono = np.asarray(mono, dtype=np.float32)
            count = len(mono)
            if not count:
                continue
            # 每帧都从全局 total 偏移映射；同列多样本必须用 maximum.at 聚合，不能当 reduceat 下标。
            cols = (total + np.arange(count, dtype=np.int64)) * width // expected
            valid = (cols >= 0) & (cols < width)
            np.maximum.at(peaks, cols[valid], mono[valid])
            total += count
    if not total:
        raise ValueError("音频没有可解码的采样")
    peak = float(peaks.max())
    if peak > 0:
        peaks /= peak
    image = Image.new("RGB", (width, height), (18, 18, 22))
    draw = ImageDraw.Draw(image)
    mid = height // 2
    draw.line((0, mid, width - 1, mid), fill=(65, 65, 75))
    for x, value in enumerate(peaks):
        amp = int(float(value) * (mid - 2))
        draw.line((x, mid - amp, x, mid + amp), fill=(86, 190, 255))
    os.makedirs(WAVEFORM_DIR, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=WAVEFORM_DIR, suffix=".png")
    os.close(fd)
    try:
        image.save(tmp, "PNG", optimize=True)
        dst = base + ".png"
        os.replace(tmp, dst)
        return dst
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def _waveform_prune_old():
    try:
        cutoff = time.time() - WAVEFORM_KEEP_DAYS * 86400
        for fn in os.listdir(WAVEFORM_DIR):
            if not fn.lower().endswith(".png"):
                continue
            path = os.path.join(WAVEFORM_DIR, fn)
            try:
                st = os.stat(path)
                if max(st.st_mtime, st.st_atime) < cutoff:
                    os.remove(path)
            except OSError:
                pass
    except OSError:
        pass
