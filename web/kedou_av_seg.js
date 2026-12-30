// kedou_av_seg.js —— 新版长视频分段面板（片段墙 + 通栏时间轴 + 设置抽屉）。
//
// 设计约定：
//   * 首屏只留两个动作：点「检测镜头」，或播放时按 I / O 手动标入出点；参数全部收进设置。
//   * 片段默认不选，输出顺序固定为时间顺序（批次模式从第一个输出接口按批走）。
//   * 封面用 /ps/video/keyframes 挑出的最佳关键帧，滚动到才加载，避免一次打上百个请求。
//   * 旧面板（kedou_av.js 的 openSegmentPopup）保留，可从顶部「旧版」切回。

import { t, serverError } from "./i18n.js";
import { kdToast, thumbUrl } from "./kedou_media.js";

const CSS_ID = "kedou-seg2-css";
const CSS = [
  ".ksg{position:fixed;z-index:100031;left:50%;top:50%;transform:translate(-50%,-50%);",
  "width:min(1360px,calc(100vw - 32px));height:min(860px,calc(100vh - 32px));",
  "display:flex;flex-direction:column;overflow:hidden;box-sizing:border-box;",
  "background:var(--interface-panel-surface,#20222a);color:var(--fg-color,#e7e7ea);",
  "border:1px solid var(--interface-stroke,#3a3a44);border-radius:16px;box-shadow:0 28px 72px rgba(0,0,0,.45);font:12px/1.45 system-ui;}",
  ".ksg *{box-sizing:border-box;}",
  ".ksg [hidden]{display:none!important;}",
  ".ksg input[type=checkbox],.ksg input[type=range]{accent-color:var(--fg-color,#888);}",
  ".ksg button:focus-visible,.ksg select:focus-visible,.ksg input:focus-visible{outline:1px solid rgba(128,128,128,.55);outline-offset:1px;}",
  ".ksg .kd-btn{font-size:11px;padding:4px 9px;border-radius:8px;border:1px solid transparent;background:transparent;color:inherit;}",
  ".ksg .kd-btn:hover{background:rgba(128,128,128,.14);color:inherit;}",
  ".ksg .kd-btn:disabled{opacity:.35;cursor:default;background:transparent;}",
  ".ksg .kd-btn.ksg-ico{width:28px;height:28px;padding:0;display:inline-flex;align-items:center;justify-content:center;flex:none;border-color:transparent;}",
  ".ksg-ico svg,.ksg-tabs svg{width:15px;height:15px;display:block;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;}",
  ".ksg .kd-btn.ksg-ico.ksg-primary{background:rgba(128,128,128,.18);}",
  ".ksg .kd-btn.ksg-ico.ksg-primary:hover{background:rgba(128,128,128,.28);}",
  ".ksg .kd-btn.ksg-textbtn{border:0;background:transparent;padding:4px 6px;border-radius:0;color:var(--muted-foreground,#9a9aa5);}",
  ".ksg .kd-btn.ksg-textbtn:hover{background:transparent;color:var(--fg-color,#e7e7ea);}",
  ".ksg select{font:inherit;font-size:11px;padding:4px 24px 4px 11px;border-radius:999px;cursor:pointer;color:inherit;",
  "border:1px solid rgba(128,128,128,.22);background-color:rgba(128,128,128,.08);appearance:none;-webkit-appearance:none;",
  "background-image:url('data:image/svg+xml;utf8,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22><path d=%22m6 9 6 6 6-6%22 fill=%22none%22 stroke=%22%239a9aa5%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22/></svg>');",
  "background-repeat:no-repeat;background-position:right 8px center;background-size:9px;}",
  ".ksg select:hover{border-color:rgba(128,128,128,.45);}",
  ".ksg select option{background:var(--interface-panel-surface,#20222a);color:var(--fg-color,#e7e7ea);}",
  ".ksg .kd-btn.kd-p{background:rgba(128,128,128,.18);border-color:transparent;color:inherit;font-weight:600;padding:5px 12px;border-radius:9px;}",
  ".ksg .kd-btn.kd-p:hover{background:rgba(128,128,128,.28);}",
  ".ksg-hd{display:flex;align-items:center;gap:10px;padding:12px 18px;flex:none;}",
  ".ksg-title{font-size:15px;font-weight:650;flex:none;letter-spacing:.01em;}",
  ".ksg-meta{font-size:11px;color:var(--muted-foreground,#9a9aa5);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;",
  "padding:2px 9px;border-radius:999px;background:rgba(128,128,128,.1);}",
  ".ksg-grow{flex:1;min-width:0;}",
  ".ksg-body{flex:1;min-height:0;display:grid;grid-template-columns:minmax(420px,46%) minmax(0,1fr);}",
  ".ksg-left{padding:10px 16px 14px;display:flex;flex-direction:column;gap:10px;justify-content:flex-start;min-height:0;overflow:hidden;}",
  ".ksg-video{width:100%;flex:1 1 0;min-height:160px;background:#0d0d10;border-radius:10px;display:block;",
  "object-fit:contain;cursor:pointer;}",
  ".ksg-seek{width:100%;margin:0;height:16px;cursor:pointer;flex:0 0 auto;accent-color:var(--fg-color,#888);}",
  ".ksg-row{display:flex;align-items:center;gap:8px;}",
  ".ksg-time{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;}",
  ".ksg-insp{border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:8px;background:rgba(128,128,128,.06);}",
  ".ksg-insp-hd{display:flex;align-items:center;gap:8px;}",
  ".ksg-fields{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;}",
  ".ksg-fields label{display:flex;flex-direction:column;gap:3px;font-size:11px;color:var(--muted-foreground,#9a9aa5);}",
  ".ksg-fields input{width:100%;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;padding:4px 6px;",
  "border-radius:7px;border:1px solid rgba(128,128,128,.22);background:transparent;color:inherit;}",
  ".ksg-right{padding:10px 16px 14px;display:flex;flex-direction:column;gap:12px;min-height:0;min-width:0;}",
  ".ksg-tools{display:flex;align-items:center;gap:8px;flex:none;flex-wrap:wrap;row-gap:6px;}",
  ".ksg-tabs{display:inline-flex;border-radius:9px;overflow:hidden;flex:none;background:rgba(128,128,128,.08);}",
  ".ksg-tabs button{border:0;background:transparent;color:inherit;font:inherit;width:32px;height:26px;padding:0;cursor:pointer;",
  "display:inline-flex;align-items:center;justify-content:center;}",
  ".ksg-tabs button.on{background:rgba(128,128,128,.22);}",
  ".ksg-wall{flex:1;min-height:0;overflow:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));",
  "grid-auto-rows:max-content;gap:12px;align-content:start;padding:1px;",
  "scrollbar-width:thin;scrollbar-color:rgba(128,128,128,.35) transparent;}",
  ".ksg-wall::-webkit-scrollbar,.ksg-tl::-webkit-scrollbar{width:8px;height:8px;}",
  ".ksg-wall::-webkit-scrollbar-button,.ksg-tl::-webkit-scrollbar-button{display:none;width:0;height:0;}",
  ".ksg-wall::-webkit-scrollbar-thumb,.ksg-tl::-webkit-scrollbar-thumb{background:rgba(128,128,128,.35);border-radius:4px;}",
  ".ksg-wall::-webkit-scrollbar-track,.ksg-tl::-webkit-scrollbar-track{background:transparent;}",
  ".ksg-wall.empty{display:flex;align-items:stretch;}",
  ".ksg-card{border-radius:10px;overflow:hidden;cursor:pointer;background:rgba(128,128,128,.07);transition:background .12s;}",
  ".ksg-card:hover{background:rgba(128,128,128,.12);}",
  ".ksg-card.on{background:rgba(128,128,128,.2);}",
  ".ksg-card.cur{outline:1px dashed rgba(128,128,128,.6);outline-offset:2px;}",
  ".ksg-card.silent{opacity:.45;}",
  ".ksg-cover{position:relative;aspect-ratio:16/9;background:#0d0d10;}",
  ".ksg-img{display:block;width:100%;height:100%;object-fit:cover;}",
  ".ksg-no{position:absolute;left:6px;top:6px;font-size:11px;padding:0 5px;border-radius:4px;background:rgba(0,0,0,.6);color:#fff;}",
  ".ksg-chk{position:absolute;right:6px;top:6px;width:16px;height:16px;border-radius:50%;background:var(--fg-color,#e7e7ea);",
  "color:var(--interface-panel-surface,#20222a);font-size:11px;display:flex;align-items:center;justify-content:center;}",
  ".ksg-dur{position:absolute;right:6px;bottom:6px;font-size:11px;padding:0 5px;border-radius:4px;background:rgba(0,0,0,.6);",
  "color:#fff;font-family:ui-monospace,Menlo,Consolas,monospace;}",
  ".ksg-acts{position:absolute;left:6px;bottom:6px;display:none;gap:4px;}",
  ".ksg-card:hover .ksg-acts{display:flex;}",
  ".ksg .ksg-acts .kd-btn.ksg-ico{width:24px;height:24px;background:rgba(0,0,0,.6);color:#fff;border-color:rgba(255,255,255,.3);}",
  ".ksg .ksg-acts .kd-btn.ksg-ico:hover{background:rgba(0,0,0,.75);}",
  ".ksg-acts .ksg-ico svg{width:13px;height:13px;}",
  ".ksg-cmeta{padding:6px 8px;font-size:11px;font-family:ui-monospace,Menlo,Consolas,monospace;",
  "color:var(--muted-foreground,#9a9aa5);display:flex;justify-content:space-between;gap:6px;}",
  ".ksg-empty{flex:1;width:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;",
  "min-height:300px;padding:44px 20px;text-align:center;color:var(--muted-foreground,#9a9aa5);",
  "border-radius:12px;background:rgba(128,128,128,.04);}",
  ".ksg-tlbar{display:flex;flex-direction:column;gap:8px;padding:4px 16px 10px;flex:none;}",
  ".ksg-tlhead{display:flex;align-items:center;gap:8px;flex-wrap:wrap;row-gap:8px;}",
  ".ksg-prec{display:inline-flex;align-items:center;gap:5px;flex:none;}",
  ".ksg-prec[hidden]{display:none;}",
  ".ksg-prec>span{font-size:11px;color:var(--muted-foreground,#9a9aa5);white-space:nowrap;}",
  ".ksg-prec input{font:inherit;font-size:11px;padding:3px 5px;border-radius:8px;",
  "border:1px solid rgba(128,128,128,.22);background:transparent;color:inherit;width:48px;text-align:right;}",
  ".ksg-prec input[type=range]{width:80px;padding:0;border:0;background:transparent;text-align:left;accent-color:var(--fg-color,#888);}",
  ".ksg-prec input[type=checkbox]{width:auto;padding:0;border:0;background:transparent;accent-color:var(--fg-color,#888);}",
  ".ksg-tl{flex:0 0 auto;width:100%;min-width:0;overflow-x:auto;overflow-y:hidden;",
  "scrollbar-width:thin;scrollbar-color:rgba(128,128,128,.35) transparent;}",
  ".ksg-tl-inner{position:relative;min-width:100%;padding-bottom:2px;user-select:none;}",
  ".ksg-ruler{position:relative;height:18px;}",
  ".ksg-tick{position:absolute;top:0;bottom:0;border-left:1px solid rgba(128,128,128,.22);padding-left:4px;",
  "font-size:10px;line-height:18px;color:var(--muted-foreground,#9a9aa5);white-space:nowrap;pointer-events:none;}",
  ".ksg-tick.minor{border-left-color:rgba(128,128,128,.12);}",
  ".ksg-blks{position:relative;display:flex;gap:3px;height:46px;margin-top:4px;}",
  ".ksg-blk{position:relative;background:rgba(128,128,128,.16);border-radius:7px;cursor:pointer;min-width:2px;overflow:hidden;",
  "transition:background .12s;}",
  ".ksg-blk:hover{background:rgba(128,128,128,.26);}",
  ".ksg-blk.on{background:rgba(128,128,128,.38);}",
  ".ksg-blk.cur{box-shadow:0 0 0 1px var(--fg-color,#e7e7ea) inset;}",
  ".ksg-blk>span{position:absolute;left:5px;top:3px;font-size:10px;color:inherit;pointer-events:none;white-space:nowrap;}",
  ".ksg-sil{position:relative;height:8px;margin-top:4px;background:rgba(128,128,128,.12);border-radius:4px;}",
  ".ksg-sil i{position:absolute;top:0;height:8px;background:repeating-linear-gradient(45deg,",
  "rgba(128,128,128,.4) 0 3px,transparent 3px 6px);border-radius:4px;}",
  ".ksg-ph{position:absolute;top:0;bottom:0;width:2px;margin-left:-1px;background:var(--fg-color,#e7e7ea);",
  "pointer-events:none;z-index:3;}",
  ".ksg-ph::before{content:\"\";position:absolute;left:-5px;top:0;width:12px;height:10px;",
  "background:var(--fg-color,#e7e7ea);border-radius:3px 3px 6px 6px;}",
  ".ksg-drag{position:absolute;top:22px;height:46px;background:rgba(128,128,128,.25);",
  "border-radius:7px;pointer-events:none;z-index:2;}",
  ".ksg-zoom{display:inline-flex;align-items:center;gap:2px;flex:none;}",
  ".ksg-zoom input[type=range]{width:64px;height:16px;margin:0 2px;padding:0;border:0;background:transparent;cursor:pointer;accent-color:var(--fg-color,#888);}",
  ".ksg-prog{display:flex;align-items:center;gap:8px;flex:none;}",
  ".ksg-prog progress{width:110px;height:6px;accent-color:var(--fg-color,#888);}",
  ".ksg-ft{display:flex;align-items:center;gap:10px;padding:4px 16px 12px;flex:none;}",
  ".ksg-count{font-weight:650;flex:none;}",
  ".ksg-hint{font-size:11px;color:var(--muted-foreground,#9a9aa5);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
  ".ksg-note{font-size:11px;color:var(--muted-foreground,#9a9aa5);}",
];
// 精度档位标出对应模型名（TransNetV2 / OmniShotCut）；不写「推荐」，由用户自己选。
const PRECISION = [
  { value: "fast", label: "Fast · frame difference", note: "Frame difference · instant · no download", threshold: 0.22 },
  { value: "balanced", label: "Balanced · TransNetV2", note: "TransNetV2 · 31MB · downloads on first use", threshold: 0.5 },
  { value: "high", label: "High precision · OmniShotCut", note: "OmniShotCut · 202MB · slowest and most accurate", threshold: 0.5 },
];
const ENGINE = { fast: "fast", balanced: "transnet", high: "omnishotcut" };
const ZOOMS = [1, 2, 4, 8];
const MIN_LEN = 0.05;            // 片段最短时长（秒）
const DEFAULT_SETTINGS = {
  precision: "balanced", sensitivity: 0.5, minShot: 0.5, maxDur: 0,
  seconds: 15, tail: "keep", skipSilence: false, precise: false,
};

let activePanel = null;

function ensureCss() {
  if (document.getElementById(CSS_ID)) return;
  const style = document.createElement("style");
  style.id = CSS_ID;
  style.textContent = CSS.join("\n");
  document.head.appendChild(style);
}

async function request(url, options) {
  let response;
  try { response = await fetch(url, options); }
  catch (e) { throw new Error(t("Request failed: {msg}", { msg: e.message || String(e) })); }
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.ok !== true) {
    throw new Error(serverError(data && data.error ? data.error : "HTTP " + response.status));
  }
  return data;
}

function sourceOf(item) {
  const name = String(item.filename || "").split("/").pop();
  const subfolder = item.filename && item.filename.includes("/")
    ? item.filename.slice(0, item.filename.lastIndexOf("/")) : "";
  return { name, subfolder, tab: item.tab === "output" ? "output" : "input" };
}

function viewUrl(src) {
  return "/view?" + new URLSearchParams({ filename: src.name, subfolder: src.subfolder, type: src.tab }).toString();
}

function fmt(seconds) {
  const value = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(value / 60);
  const rest = value - minutes * 60;
  return minutes + ":" + (rest < 10 ? "0" : "") + rest.toFixed(2);
}

function secs(seconds) {
  return (Math.max(0, Number(seconds) || 0)).toFixed(2);
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function stageText(job) {
  if (!job) return t("Preparing analysis");
  const raw = String(job.stage || "");
  if (/[一-鿿]/.test(raw)) return raw;
  const labels = {
    queued: t("Queued for processing"), running: t("Analyzing"), done: t("Analysis complete"),
    error: t("Analysis failed"), cancelled: t("Analysis cancelled"),
  };
  return labels[raw.toLowerCase()] || labels[job.status] || t("Analyzing");
}

// 图标：与旧面板 SEG_ICONS 同一套线条风格（24 视口、无填充、currentColor 描边）。
const ICONS = {
  history: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7M3 4v5h5M12 8v4l3 2"/></svg>',
  close: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>',
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h4v14H7zM14 5h4v14h-4z"/></svg>',
  eye: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>',
  trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 10v7M14 10v7"/></svg>',
  grid: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/></svg>',
  checkSquare: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8.5 12 2.5 2.5 4.5-5.5"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 5 5 9-10"/></svg>',
  deselect: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="m9 9 6 6M15 9l-6 6"/></svg>',
  film: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/></svg>',
  clock: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  cut: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="m8.2 8.2 11.3 7.6M8.2 15.8 19.5 8.2"/></svg>',
  reset: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6"/></svg>',
  minus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14"/></svg>',
  plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  export: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M4 16v5h16v-5"/></svg>',
  add: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
};

function iconButton(icon, label, cls = "kd-btn ksg-ico") {
  const el = document.createElement("button");
  el.type = "button";
  el.className = cls;
  el.innerHTML = ICONS[icon] || "";
  if (label) { el.title = label; el.setAttribute("aria-label", label); }
  return el;
}

function setLabel(el, label) {
  el.title = label;
  el.setAttribute("aria-label", label);
}

export function closeSegPanel() {
  if (activePanel) activePanel.destroy();
}

export function openSegPanel(anchor, item, onAdd, options = {}) {
  closeSegPanel();
  ensureCss();
  const src = sourceOf(item);
  const state = {
    item, src, onAdd, options,
    duration: 0,
    segments: [],          // {id,start,end,confidence,source,cover,silent}
    selected: new Set(),
    currentId: "",
    silences: [],
    jobId: null, jobKind: "", busy: false, timer: null, coverToken: 0,
    filter: "all", sort: "time", zoom: 1,
    markIn: null,
    seq: 0,
    closed: false,
    settings: { mode: "shot", ...DEFAULT_SETTINGS },
  };
  const cards = new Map();
  const order = new Map();   // 片段 id -> 时间顺序序号

  const el = document.createElement("div");
  el.className = "ksg";
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-label", t("Long video segmentation"));

  // ---- 顶栏 ----
  const hd = document.createElement("div"); hd.className = "ksg-hd";
  const title = document.createElement("span"); title.className = "ksg-title"; title.textContent = t("Long video segmentation");
  const meta = document.createElement("span"); meta.className = "ksg-meta"; meta.textContent = src.name;
  const grow = document.createElement("span"); grow.className = "ksg-grow";
  const legacy = iconButton("history", t("Legacy panel"));
  const closeBtn = iconButton("close", t("Close"));
  hd.append(title, meta, grow, legacy, closeBtn);

  // ---- 左栏：预览 + 检查器 ----
  const left = document.createElement("div"); left.className = "ksg-left";
  const video = document.createElement("video");
  video.className = "ksg-video"; video.src = viewUrl(src);
  video.preload = "metadata"; video.muted = true; video.playsInline = true; video.controls = false;
  const playRow = document.createElement("div"); playRow.className = "ksg-row";
  const playBtn = iconButton("play", t("Play"));
  const timeText = document.createElement("span"); timeText.className = "ksg-time"; timeText.textContent = "0:00.00 / 0:00.00";
  const rowGrow = document.createElement("span"); rowGrow.className = "ksg-grow";
  const loopLabel = document.createElement("label"); loopLabel.className = "ksg-note";
  loopLabel.style.display = "flex"; loopLabel.style.alignItems = "center"; loopLabel.style.gap = "4px";
  const loopBox = document.createElement("input"); loopBox.type = "checkbox"; loopBox.checked = true;
  loopLabel.append(loopBox, document.createTextNode(t("Loop current segment")));
  playRow.append(playBtn, timeText, rowGrow, loopLabel);
  // 可拖动的进度条：原生 video 控件被关掉了，这里补一个等价的拖动入口。
  const seekBar = document.createElement("input");
  seekBar.type = "range"; seekBar.className = "ksg-seek";
  seekBar.min = "0"; seekBar.max = "1000"; seekBar.step = "1"; seekBar.value = "0";
  seekBar.setAttribute("aria-label", t("Seek"));

  const insp = document.createElement("div"); insp.className = "ksg-insp"; insp.hidden = true;
  const inspHd = document.createElement("div"); inspHd.className = "ksg-insp-hd";
  const inspTitle = document.createElement("span"); inspTitle.style.fontWeight = "650";
  const inspConf = document.createElement("span"); inspConf.className = "ksg-note";
  const inspGrow = document.createElement("span"); inspGrow.className = "ksg-grow";
  inspHd.append(inspTitle, inspConf, inspGrow);
  const fields = document.createElement("div"); fields.className = "ksg-fields";
  const makeField = (label) => {
    const wrap = document.createElement("label");
    wrap.appendChild(document.createTextNode(label));
    const input = document.createElement("input");
    input.type = "number"; input.step = "0.01"; input.min = "0";
    wrap.appendChild(input); fields.appendChild(wrap);
    return input;
  };
  const inInput = makeField(t("In"));
  const outInput = makeField(t("Out"));
  const durInput = makeField(t("Duration"));
  const inspActs = document.createElement("div"); inspActs.className = "ksg-row";
  const previewSegBtn = iconButton("eye", t("Preview segment"));
  const deleteSegBtn = iconButton("trash", t("Delete"));
  inspActs.append(previewSegBtn, deleteSegBtn);
  insp.append(inspHd, fields, inspActs);
  left.append(video, seekBar, playRow, insp);

  // ---- 右栏：工具条 + 片段墙 ----
  const right = document.createElement("div"); right.className = "ksg-right";
  const tools = document.createElement("div"); tools.className = "ksg-tools";
  const tabs = document.createElement("div"); tabs.className = "ksg-tabs";
  const tabAll = iconButton("grid", t("All {n}", { n: 0 }), "");
  const tabSel = iconButton("checkSquare", t("Selected {n}", { n: 0 }), "");
  tabs.append(tabAll, tabSel);
  const toolsGrow = document.createElement("span"); toolsGrow.className = "ksg-grow";
  const sortSel = document.createElement("select");
  for (const [value, label] of [["time", t("Time order")], ["duration", t("Longest first")], ["sharp", t("Sharpest first")]]) {
    const option = document.createElement("option"); option.value = value; option.textContent = label; sortSel.appendChild(option);
  }
  const selectAllBtn = document.createElement("button");
  selectAllBtn.type = "button"; selectAllBtn.className = "kd-btn ksg-textbtn"; selectAllBtn.textContent = t("Select all");
  const clearBtn = document.createElement("button");
  clearBtn.type = "button"; clearBtn.className = "kd-btn ksg-textbtn"; clearBtn.textContent = t("Clear");
  // 主操作「检测镜头 / 按时长分段」固定在片段墙右上角，用文字按钮，不藏进下方时间轴条。
  const detectBtn = document.createElement("button");
  detectBtn.type = "button"; detectBtn.className = "kd-btn kd-p";
  detectBtn.textContent = t("Detect shots");
  tools.append(tabs, toolsGrow, sortSel, selectAllBtn, clearBtn, detectBtn);
  const wall = document.createElement("div"); wall.className = "ksg-wall";
  right.append(tools, wall);

  const body = document.createElement("div"); body.className = "ksg-body";
  body.append(left, right);

  // ---- 通栏时间轴 ----
  const tlbar = document.createElement("div"); tlbar.className = "ksg-tlbar";
  const tlhead = document.createElement("div"); tlhead.className = "ksg-tlhead";
  const modeTabs = document.createElement("div"); modeTabs.className = "ksg-tabs";
  const modeShot = iconButton("film", t("By shot"), "");
  const modeDur = iconButton("clock", t("By duration"), "");
  modeTabs.append(modeShot, modeDur);
  // 检测精度直接暴露在时间轴条上；选项只写档位和模型名，不写「推荐」。
  const precWrap = document.createElement("label"); precWrap.className = "ksg-prec";
  const precText = document.createElement("span"); precText.textContent = t("Detection precision");
  const precSel = document.createElement("select");
  for (const option of PRECISION) {
    const opt = document.createElement("option");
    opt.value = option.value; opt.textContent = t(option.label);
    precSel.appendChild(opt);
  }
  precWrap.append(precText, precSel);
  // 灵敏度也放到外面，和检测精度并排；按时长分段时与精度一起隐藏。
  const sensWrap = document.createElement("label"); sensWrap.className = "ksg-prec";
  const sensLabel = document.createElement("span"); sensLabel.textContent = t("Sensitivity");
  const sensInput = document.createElement("input");
  sensInput.type = "range"; sensInput.min = "0.05"; sensInput.max = "0.95"; sensInput.step = "0.05";
  const sensValue = document.createElement("span"); sensValue.className = "ksg-time"; sensValue.style.width = "30px"; sensValue.style.textAlign = "right";
  sensWrap.append(sensLabel, sensInput, sensValue);
  const durWrap = document.createElement("label"); durWrap.className = "ksg-prec";
  const durText = document.createElement("span"); durText.textContent = t("Seconds per segment");
  const secondsInput = document.createElement("input");
  secondsInput.type = "number"; secondsInput.min = "0.5"; secondsInput.max = "600"; secondsInput.step = "0.1"; secondsInput.value = "15";
  const tailText = document.createElement("span"); tailText.textContent = t("Tail handling");
  const tailSel = document.createElement("select");
  for (const [value, label] of [["keep", t("Keep tail")], ["merge", t("Merge tail into previous")], ["drop", t("Drop tail")]]) {
    const opt = document.createElement("option"); opt.value = value; opt.textContent = label; tailSel.appendChild(opt);
  }
  durWrap.append(durText, secondsInput, tailText, tailSel);
  const prog = document.createElement("div"); prog.className = "ksg-prog"; prog.hidden = true;
  const progBar = document.createElement("progress"); progBar.max = 100; progBar.value = 0;
  const progText = document.createElement("span"); progText.className = "ksg-note";
  const cancelBtn = iconButton("close", t("Cancel task"));
  prog.append(progBar, progText, cancelBtn);
  const tlGrow = document.createElement("span"); tlGrow.className = "ksg-grow";
  const zoomOut = iconButton("minus", t("Zoom out"));
  const zoomSlider = document.createElement("input");
  zoomSlider.type = "range"; zoomSlider.className = "ksg-zoom-slider";
  zoomSlider.min = "0"; zoomSlider.max = String(ZOOMS.length - 1); zoomSlider.step = "1"; zoomSlider.value = "0";
  zoomSlider.setAttribute("aria-label", t("Timeline zoom"));
  const zoomIn = iconButton("plus", t("Zoom in"));
  const zoomWrap = document.createElement("div"); zoomWrap.className = "ksg-zoom";
  zoomWrap.append(zoomOut, zoomSlider, zoomIn);
  // ---- 工具条参数：原来在设置抽屉里的项也直接排在同一行 ----
  const minWrap = document.createElement("label"); minWrap.className = "ksg-prec";
  const minLabel = document.createElement("span"); minLabel.textContent = t("Minimum shot seconds");
  const minInput = document.createElement("input");
  minInput.type = "number"; minInput.min = "0.2"; minInput.max = "30"; minInput.step = "0.1";
  minWrap.append(minLabel, minInput);
  const maxWrap = document.createElement("label"); maxWrap.className = "ksg-prec";
  const maxLabel = document.createElement("span"); maxLabel.textContent = t("Maximum duration");
  const maxSel = document.createElement("select");
  for (const [value, label] of [[0, t("No limit")], [5, t("{n} seconds", { n: 5 })], [10, t("{n} seconds", { n: 10 })],
    [15, t("{n} seconds", { n: 15 })], [30, t("{n} seconds", { n: 30 })]]) {
    const option = document.createElement("option"); option.value = String(value); option.textContent = label; maxSel.appendChild(option);
  }
  maxWrap.title = t("Longer shots are split again at this length");
  maxWrap.append(maxLabel, maxSel);
  const silWrap = document.createElement("label"); silWrap.className = "ksg-prec";
  const silBox = document.createElement("input"); silBox.type = "checkbox";
  const silLabel = document.createElement("span"); silLabel.textContent = t("Skip silent segments");
  silWrap.append(silBox, silLabel);
  const preciseWrap = document.createElement("label"); preciseWrap.className = "ksg-prec";
  const preciseBox = document.createElement("input"); preciseBox.type = "checkbox";
  const preciseLabel = document.createElement("span"); preciseLabel.textContent = t("Frame-accurate trimming");
  preciseWrap.title = t("Re-encodes for frame-accurate edges; slower than the default stream copy");
  preciseWrap.append(preciseBox, preciseLabel);
  const resetBtn = iconButton("reset", t("Restore defaults"));
  tlhead.append(modeTabs, precWrap, sensWrap, durWrap, minWrap, maxWrap, silWrap, preciseWrap, resetBtn, prog, tlGrow, zoomWrap);

  const tl = document.createElement("div"); tl.className = "ksg-tl";
  const tlInner = document.createElement("div"); tlInner.className = "ksg-tl-inner";
  const ruler = document.createElement("div"); ruler.className = "ksg-ruler";
  const blks = document.createElement("div"); blks.className = "ksg-blks";
  const silRow = document.createElement("div"); silRow.className = "ksg-sil";
  const playhead = document.createElement("div"); playhead.className = "ksg-ph";
  tlInner.append(ruler, blks, silRow, playhead);
  tl.appendChild(tlInner);
  tlbar.append(tlhead, tl);

  // ---- 底栏 ----
  const ft = document.createElement("div"); ft.className = "ksg-ft";
  const countText = document.createElement("span"); countText.className = "ksg-count";
  const hintText = document.createElement("span"); hintText.className = "ksg-hint";
  const ftGrow = document.createElement("span"); ftGrow.className = "ksg-grow";
  // 底栏三个动作保留文字按钮：加入节点 / 导出片段 / 清空选择。
  const clearSelBtn = document.createElement("button");
  clearSelBtn.type = "button"; clearSelBtn.className = "kd-btn"; clearSelBtn.textContent = t("Clear selection");
  const exportBtn = document.createElement("button");
  exportBtn.type = "button"; exportBtn.className = "kd-btn"; exportBtn.textContent = t("Export segments");
  const addBtn = document.createElement("button");
  addBtn.type = "button"; addBtn.className = "kd-btn kd-p"; addBtn.textContent = t("Add to node");
  ft.append(countText, hintText, ftGrow, clearSelBtn, exportBtn, addBtn);

  el.append(hd, body, tlbar, ft);
  document.body.appendChild(el);

  // ---- 行为 ----
  const byId = (id) => state.segments.find((s) => s.id === id) || null;
  const currentSeg = () => byId(state.currentId);
  const orderedSelected = () => state.segments.filter((s) => state.selected.has(s.id)).sort((a, b) => a.start - b.start);

  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      // 只有真的取到图才停止观察；封面未就绪时保留观察，否则卡片会永久失去加载机会。
      if (loadCover(entry.target)) io.unobserve(entry.target);
    }
  }, { root: wall, rootMargin: "160px" });

  // 返回 true 表示这一帧已经发起请求（或早已加载过），可以停止观察。
  function loadCover(card) {
    const seg = byId(card.dataset.id);
    const img = card.querySelector("img");
    if (!seg || !img) return true;
    if (img.dataset.loaded === "1" || img.dataset.failed === "1") return true;
    if (!seg.cover) return false;   // 封面还没挑好，等 loadCovers 完成
    img.dataset.loaded = "1";
    // ffmpeg 路径下后端直接给了带指纹的封面 URL，直接拿来用；挑帧路径才现算 /ps/thumb。
    img.src = seg.cover.url || thumbUrl(src.name, src.subfolder, 256, src.tab, "raw", seg.cover.time);
    return true;
  }

  function refreshCovers() {
    for (const card of cards.values()) {
      const img = card.querySelector("img");
      if (img && (img.dataset.loaded === "1" || img.dataset.failed === "1")) continue;
      const box = card.getBoundingClientRect();
      const wallBox = wall.getBoundingClientRect();
      const visible = box.bottom > wallBox.top - 160 && box.top < wallBox.bottom + 160;
      if (visible) loadCover(card); else io.observe(card);
    }
  }

  function paintMeta() {
    const bits = [src.name];
    if (state.duration) bits.push(secs(state.duration) + "s");
    if (video.videoWidth && video.videoHeight) bits.push(video.videoWidth + "×" + video.videoHeight);
    meta.textContent = bits.join(" · ");
  }

  function paintTime() {
    const now = Number(video.currentTime) || 0;
    const total = state.duration || Number(video.duration) || 0;
    timeText.textContent = fmt(now) + " / " + fmt(total);
    if (total) {
      playhead.style.left = (now / total * 100) + "%";
      // 拖动中不覆盖用户的手动值，否则进度条会跟手打架。
      if (!state.seeking) seekBar.value = String(Math.round(now / total * 1000));
    }
  }

  function paintCounts() {
    const picked = orderedSelected();
    const total = picked.reduce((sum, s) => sum + (s.end - s.start), 0);
    setLabel(tabAll, t("All {n}", { n: state.segments.length }));
    setLabel(tabSel, t("Selected {n}", { n: picked.length }));
    tabAll.classList.toggle("on", state.filter === "all");
    tabSel.classList.toggle("on", state.filter === "selected");
    countText.textContent = t("Selected {n} segments", { n: picked.length });
    hintText.textContent = t("Total {s}s · output in time order, one batch at a time", { s: secs(total) });
    addBtn.textContent = t("Add to node ({n})", { n: picked.length });
    addBtn.disabled = !picked.length || state.busy;
    exportBtn.disabled = !picked.length || state.busy;
    clearSelBtn.disabled = !picked.length;
    selectAllBtn.disabled = !state.segments.length;
    clearBtn.disabled = !state.segments.length;
  }

  function paintInspector() {
    const seg = currentSeg();
    insp.hidden = !seg;
    if (!seg) return;
    inspTitle.textContent = t("Segment {n}", { n: order.get(seg.id) || "?" });
    inspConf.textContent = seg.confidence == null ? "" : t("Confidence {p}%", { p: Math.round(seg.confidence * 100) });
    inInput.value = secs(seg.start);
    outInput.value = secs(seg.end);
    durInput.value = secs(seg.end - seg.start);
  }

  function visibleSegments() {
    let list = state.segments.slice();
    if (state.filter === "selected") list = list.filter((s) => state.selected.has(s.id));
    if (state.sort === "duration") list.sort((a, b) => (b.end - b.start) - (a.end - a.start));
    else if (state.sort === "sharp") list.sort((a, b) => ((b.cover && b.cover.sharpness) || 0) - ((a.cover && a.cover.sharpness) || 0));
    else list.sort((a, b) => a.start - b.start);
    return list;
  }

  function paintCard(card, seg) {
    card.classList.toggle("on", state.selected.has(seg.id));
    card.classList.toggle("cur", state.currentId === seg.id);
    card.classList.toggle("silent", !!seg.silent);
    const no = card.querySelector(".ksg-no");
    if (no) no.textContent = "#" + (order.get(seg.id) || "");
    const dur = card.querySelector(".ksg-dur");
    if (dur) dur.textContent = secs(seg.end - seg.start) + "s";
    const metaRow = card.querySelector(".ksg-cmeta");
    if (metaRow) {
      metaRow.textContent = "";
      const range = document.createElement("span");
      range.textContent = secs(seg.start) + " → " + secs(seg.end);
      metaRow.appendChild(range);
      if (seg.silent) {
        const tag = document.createElement("span");
        tag.textContent = t("Silent");
        metaRow.appendChild(tag);
      }
    }
    let chk = card.querySelector(".ksg-chk");
    if (state.selected.has(seg.id)) {
      if (!chk) {
        chk = document.createElement("span"); chk.className = "ksg-chk"; chk.textContent = "✓";
        card.querySelector(".ksg-cover").appendChild(chk);
      }
    } else if (chk) chk.remove();
  }

  function makeCard(seg) {
    const card = document.createElement("div");
    card.className = "ksg-card";
    card.dataset.id = seg.id;
    const cover = document.createElement("div"); cover.className = "ksg-cover";
    // 不用 loading="lazy"：懒加载已经由 IntersectionObserver 负责，两者同时用会互相抢控制权。
    const img = document.createElement("img"); img.className = "ksg-img"; img.alt = "";
    img.onerror = () => { img.dataset.failed = "1"; };
    const no = document.createElement("span"); no.className = "ksg-no";
    const dur = document.createElement("span"); dur.className = "ksg-dur";
    const acts = document.createElement("div"); acts.className = "ksg-acts";
    const previewBtn = iconButton("eye", t("Preview"));
    previewBtn.onclick = (ev) => { ev.stopPropagation(); setCurrent(seg.id); playSegment(seg); };
    const delBtn = iconButton("trash", t("Delete"));
    delBtn.onclick = (ev) => { ev.stopPropagation(); removeSegment(seg.id); };
    acts.append(previewBtn, delBtn);
    cover.append(img, no, dur, acts);
    const metaRow = document.createElement("div"); metaRow.className = "ksg-cmeta";
    card.append(cover, metaRow);
    card.onclick = () => { setCurrent(seg.id); toggle(seg.id); };
    paintCard(card, seg);
    return card;
  }

  function renderWall() {
    io.disconnect();
    wall.textContent = "";
    cards.clear();
    const list = visibleSegments();
    wall.classList.toggle("empty", !list.length);
    if (!list.length) {
      const empty = document.createElement("div"); empty.className = "ksg-empty";
      const text = document.createElement("div");
      text.textContent = state.filter === "selected"
        ? t("Nothing selected yet")
        : state.settings.mode === "duration"
          ? t("Click Split by duration to cut evenly, or press I / O while playing to mark a segment")
          : t("Click Detect shots to split automatically, or press I / O while playing to mark a segment");
      empty.appendChild(text);
      wall.appendChild(empty);
      return;
    }
    for (const seg of list) {
      const card = makeCard(seg);
      cards.set(seg.id, card);
      wall.appendChild(card);
      io.observe(card);
    }
    refreshCovers();
  }

  // 刻度间隔：按当前缩放挑一个让标签不至于挤在一起的步长。
  function tickStep() {
    const total = state.duration || 0;
    if (!total) return 1;
    const perPx = total / Math.max(1, tlInner.clientWidth * state.zoom);
    for (const step of [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]) {
      if (step / perPx >= 64) return step;
    }
    return 900;
  }

  function renderRuler() {
    ruler.textContent = "";
    const total = state.duration || 0;
    if (!total) return;
    const step = tickStep();
    for (let at = 0; at <= total + 1e-6; at += step) {
      const tick = document.createElement("div");
      tick.className = "ksg-tick";
      tick.style.left = (at / total * 100) + "%";
      tick.textContent = fmt(at).replace(/\.\d+$/, "");
      ruler.appendChild(tick);
    }
  }

  function renderTimeline() {
    renderRuler();
    blks.textContent = "";
    for (const seg of state.segments.slice().sort((a, b) => a.start - b.start)) {
      const blk = document.createElement("div");
      blk.className = "ksg-blk";
      blk.style.flex = String(Math.max(0.01, seg.end - seg.start));
      blk.title = secs(seg.start) + " → " + secs(seg.end);
      if (state.selected.has(seg.id)) blk.classList.add("on");
      if (state.currentId === seg.id) blk.classList.add("cur");
      const label = document.createElement("span");
      label.textContent = "#" + (order.get(seg.id) || "");
      blk.appendChild(label);
      blk.onclick = () => { setCurrent(seg.id); toggle(seg.id); seek(seg.start); };
      blks.appendChild(blk);
    }
    silRow.textContent = "";
    silRow.hidden = !state.silences.length || !state.duration;
    if (state.duration) {
      for (const sil of state.silences) {
        const mark = document.createElement("i");
        mark.style.left = (sil.start / state.duration * 100) + "%";
        mark.style.width = Math.max(0.5, (sil.end - sil.start) / state.duration * 100) + "%";
        silRow.appendChild(mark);
      }
    }
    tlInner.style.width = (state.zoom * 100) + "%";
    paintTime();
  }

  function renderAll() {
    order.clear();
    state.segments.slice().sort((a, b) => a.start - b.start).forEach((seg, index) => order.set(seg.id, index + 1));
    renderWall();
    renderTimeline();
    paintInspector();
    paintCounts();
  }

  function setCurrent(id) {
    state.currentId = id;
    for (const [segId, card] of cards) {
      const seg = byId(segId);
      if (seg) paintCard(card, seg);
    }
    paintInspector();
    renderTimeline();
  }

  function toggle(id) {
    if (state.selected.has(id)) state.selected.delete(id); else state.selected.add(id);
    const card = cards.get(id);
    const seg = byId(id);
    if (card && seg) paintCard(card, seg);
    paintCounts();
    renderTimeline();
  }

  function seek(time) {
    const target = clamp(Number(time) || 0, 0, state.duration || Number(video.duration) || 0);
    try { video.currentTime = target; } catch (e) { /* 元数据未就绪时忽略 */ }
    paintTime();
  }

  function setPlaying(playing) {
    playBtn.innerHTML = playing ? ICONS.pause : ICONS.play;
    setLabel(playBtn, playing ? t("Pause") : t("Play"));
  }

  function playFailed(error) {
    const name = String((error && error.name) || "");
    console.warn("[kedou] video play failed:", error);
    if (name === "NotAllowedError") kdToast(t("The browser blocked playback. Click the video once more to start it."), true);
    else if (name === "NotSupportedError") kdToast(t("This video format cannot be played in the browser."), true);
    else if (error) kdToast(String(error.message || error), true);
  }

  function togglePlay() {
    if (video.paused) {
      const promise = video.play();
      if (promise && promise.catch) promise.catch(playFailed);
    } else video.pause();
  }

  function playSegment(seg) {
    seek(seg.start);
    const promise = video.play();
    if (promise && promise.catch) promise.catch(playFailed);
  }

  function stepFrame(direction) {
    video.pause();
    seek((Number(video.currentTime) || 0) + direction * (1 / 30));
  }

  function nextId() {
    state.seq += 1;
    return "s" + state.seq + "-" + Math.abs(Math.round(state.segments.length)).toString(36);
  }

  function addManualSegment(start, end) {
    const from = clamp(Math.min(start, end), 0, state.duration);
    const to = clamp(Math.max(start, end), 0, state.duration);
    if (to - from < MIN_LEN) return null;
    const seg = { id: nextId(), start: from, end: to, confidence: null, source: "manual", cover: null, silent: false };
    state.segments.push(seg);
    state.selected.add(seg.id);
    state.currentId = seg.id;
    renderAll();
    loadCovers();
    return seg;
  }

  function removeSegment(id) {
    const index = state.segments.findIndex((s) => s.id === id);
    if (index < 0) return;
    state.segments.splice(index, 1);
    state.selected.delete(id);
    if (state.currentId === id) state.currentId = "";
    renderAll();
  }

  function updateSegment(seg, patch) {
    const limit = state.duration || Number(video.duration) || 0;
    let start = patch.start != null ? Number(patch.start) : seg.start;
    let end = patch.end != null ? Number(patch.end) : seg.end;
    if (patch.length != null) end = start + Number(patch.length);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return;
    start = clamp(start, 0, limit ? limit - MIN_LEN : start);
    end = clamp(end, start + MIN_LEN, limit || end);
    seg.start = start; seg.end = end;
    const card = cards.get(seg.id);
    if (card) paintCard(card, seg);
    paintInspector();
    renderTimeline();
    paintCounts();
  }

  function markIn() {
    state.markIn = Number(video.currentTime) || 0;
    hintText.textContent = t("Marked in at {t}s, press O to mark out", { t: secs(state.markIn) });
  }

  function markOut() {
    const now = Number(video.currentTime) || 0;
    if (state.markIn == null) { state.markIn = now; hintText.textContent = t("Marked in at {t}s, press O to mark out", { t: secs(state.markIn) }); return; }
    const seg = addManualSegment(state.markIn, now);
    state.markIn = null;
    if (seg) kdToast(t("Added 1 segment"));
    paintCounts();
  }

  function markSilent() {
    for (const seg of state.segments) {
      const length = seg.end - seg.start;
      let overlap = 0;
      for (const sil of state.silences) overlap += Math.max(0, Math.min(seg.end, sil.end) - Math.max(seg.start, sil.start));
      seg.silent = length > 0 && overlap / length >= 0.9;
      if (seg.silent) state.selected.delete(seg.id);
    }
  }

  async function loadSilences() {
    if (!state.settings.skipSilence || !state.duration) { state.silences = []; markSilent(); return; }
    try {
      const query = new URLSearchParams({ filename: src.name, subfolder: src.subfolder, type: src.tab, threshold_db: "-40", min_seconds: "0.3" });
      const data = await request("/ps/audio/silence?" + query.toString());
      state.silences = Array.isArray(data.silences) ? data.silences.map((s) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0 })) : [];
    } catch (e) {
      state.silences = [];
      console.warn("[kedou] silence detection failed:", e);
    }
    markSilent();
  }

  // 封面来源：auto 先试 ffmpeg 子进程（一次导出全部 JPEG，URL 带源文件指纹可直接长缓存），
  // 服务端没 ffmpeg 就整轮固定回落到「挑帧 + /ps/thumb」，不每批都试一遍。
  let coverMode = "auto";
  const COVER_CHUNK = 40;

  async function fetchCovers(chunk) {
    const data = await request("/ps/video/covers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...src, segments: chunk.map((s) => ({ start: s.start, end: s.end })) }),
    });
    const list = Array.isArray(data.covers) ? data.covers : [];
    list.forEach((cv, position) => {
      const seg = chunk[Number.isFinite(Number(cv.index)) ? Number(cv.index) : position];
      if (!seg || !cv.url) return;
      seg.cover = {
        time: Number.isFinite(Number(cv.time)) ? Number(cv.time) : seg.start,
        url: String(cv.url),
      };
    });
    return list.length;
  }

  async function fetchKeyframes(chunk) {
    const data = await request("/ps/video/keyframes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...src, segments: chunk.map((s) => ({ start: s.start, end: s.end })) }),
    });
    const list = Array.isArray(data.keyframes) ? data.keyframes : [];
    list.forEach((kf, position) => {
      const seg = chunk[Number.isFinite(Number(kf.index)) ? Number(kf.index) : position];
      if (!seg) return;
      // 后端在极端情况会返回 fallback（这一帧没解出来），此时没有可用时间点，
      // 不能拿 start 去取缩略图——那会拿到转场残影或直接 404。
      if (kf.fallback) return;
      seg.cover = {
        time: Number.isFinite(Number(kf.time)) ? Number(kf.time) : seg.start,
        sharpness: Number(kf.sharpness) || 0,
        score: Number(kf.score) || 0,
      };
    });
    return list.length;
  }

  async function loadCovers() {
    const token = ++state.coverToken;
    const pending = state.segments.filter((s) => !s.cover);
    let failed = 0;
    for (let index = 0; index < pending.length; index += COVER_CHUNK) {
      if (state.closed || token !== state.coverToken) return;
      const chunk = pending.slice(index, index + COVER_CHUNK);
      if (coverMode !== "keyframes") {
        try {
          await fetchCovers(chunk);
          coverMode = "covers";
          refreshCovers();
          continue;
        } catch (e) {
          if (coverMode === "covers") {
            // 已经确认过可用却失败，只记本批失败，不再降级。
            failed += chunk.length;
            console.warn("[kedou] cover export failed for a batch:", e);
            continue;
          }
          coverMode = "keyframes";
          console.info("[kedou] covers endpoint unavailable, falling back to keyframes:", e);
        }
      }
      try {
        await fetchKeyframes(chunk);
        refreshCovers();
      } catch (e) {
        // 单批失败不能让后面的批次全废：记下失败数，继续挑下一批。
        failed += chunk.length;
        console.warn("[kedou] keyframe picking failed for a batch:", e);
      }
    }
    if (failed) kdToast(t("Could not pick covers for {n} segments; the timeline and durations still work", { n: failed }), true);
  }

  function acceptResult(result) {
    const duration = Number(result && result.duration);
    if (Number.isFinite(duration) && duration > 0) state.duration = duration;
    const raw = Array.isArray(result && result.segments) ? result.segments : [];
    const built = [];
    for (const entry of raw) {
      let start = Number(entry.start), end = Number(entry.end);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;
      if (state.duration && end > state.duration + 0.001) end = state.duration;
      if (end - start < MIN_LEN) continue;
      const confidence = Number(entry.confidence);
      const parts = state.settings.mode !== "duration" && state.settings.maxDur > 0
        && (end - start) > state.settings.maxDur + 1e-6
        ? Math.ceil((end - start) / state.settings.maxDur - 1e-9) : 1;
      const step = (end - start) / parts;
      for (let i = 0; i < parts; i += 1) {
        built.push({
          id: nextId(),
          start: start + step * i,
          end: i === parts - 1 ? end : start + step * (i + 1),
          confidence: Number.isFinite(confidence) ? confidence : null,
          source: "auto", cover: null, silent: false,
        });
      }
    }
    const manual = state.segments.filter((s) => s.source === "manual");
    const kept = new Set(manual.map((s) => s.id));
    state.segments = built.concat(manual).sort((a, b) => a.start - b.start);
    for (const id of Array.from(state.selected)) if (!kept.has(id)) state.selected.delete(id);
    state.currentId = "";
    renderAll();
  }

  function setBusy(busy) {
    state.busy = busy;
    detectBtn.disabled = busy;
    modeShot.disabled = busy;
    modeDur.disabled = busy;
    secondsInput.disabled = busy;
    tailSel.disabled = busy;
    prog.hidden = !busy;
    paintCounts();
  }

  function paintJob(job) {
    const value = Number(job && job.progress);
    progBar.value = clamp(Number.isFinite(value) ? (value <= 1 ? value * 100 : value) : 0, 0, 100);
    progText.textContent = stageText(job);
  }

  async function poll() {
    if (!state.jobId || state.closed) return;
    const kind = state.jobKind || "analyze";
    try {
      const data = await request("/ps/video/segments/jobs/" + encodeURIComponent(state.jobId));
      const job = data.job;
      paintJob(job);
      if (job.status === "done") {
        clearInterval(state.timer); state.timer = null; state.jobId = null;
        if (kind === "export") {
          const count = Array.isArray(job.result && job.result.items) ? job.result.items.length : 0;
          state.jobKind = "";
          setBusy(false);
          hintText.textContent = t("Export complete: {n} segments", { n: count });
          kdToast(t("Exported {n} segments", { n: count }));
          return;
        }
        state.jobKind = "";
        setBusy(false);
        acceptResult(job.result);
        await loadSilences();
        renderAll();
        loadCovers();
        hintText.textContent = t("Analysis complete");
        return;
      }
      if (job.status === "error" || job.status === "cancelled") {
        clearInterval(state.timer); state.timer = null; state.jobId = null;
        state.jobKind = "";
        setBusy(false);
        const exportJob = kind === "export";
        hintText.textContent = job.status === "cancelled"
          ? (exportJob ? t("Export cancelled") : t("Analysis cancelled"))
          : (exportJob ? t("Export failed") : t("Analysis failed"));
        if (job.error) kdToast(serverError(job.error));
      }
    } catch (e) {
      clearInterval(state.timer); state.timer = null; state.jobId = null;
      state.jobKind = "";
      setBusy(false);
      kdToast(String(e.message || e));
    }
  }

  async function analyze() {
    if (state.busy) return;
    const settings = state.settings;
    const mode = settings.mode === "duration" ? "duration" : "shot";
    if (mode === "duration" && (!Number.isFinite(settings.seconds) || settings.seconds < 0.5 || settings.seconds > 600)) {
      kdToast(t("Seconds per segment must be greater than 0"), true);
      return;
    }
    state.jobKind = "analyze";
    setBusy(true);
    progBar.value = 0;
    progText.textContent = t("Preparing analysis");
    try {
      const params = mode === "duration"
        ? { seconds: settings.seconds, tail: settings.tail }
        : {
            engine: ENGINE[settings.precision] || "transnet",
            threshold: settings.sensitivity,
            min_scene_len: settings.minShot,
            adaptive: 2.5,
          };
      const data = await request("/ps/video/segments/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...src, mode, params }),
      });
      state.jobId = data.job_id;
      state.timer = setInterval(poll, 600);
    } catch (e) {
      state.jobKind = "";
      setBusy(false);
      kdToast(String(e.message || e));
    }
  }

  async function exportSelected() {
    if (state.busy) return;
    const picked = orderedSelected();
    if (!picked.length) { kdToast(t("Select at least one segment"), true); return; }
    state.jobKind = "export";
    setBusy(true);
    progBar.value = 0;
    progText.textContent = t("Preparing export");
    try {
      const data = await request("/ps/video/segments/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...src, mode: "copy", segments: picked.map((s) => ({ start: s.start, end: s.end })) }),
      });
      state.jobId = data.job_id;
      state.timer = setInterval(poll, 600);
    } catch (e) {
      state.jobKind = "";
      setBusy(false);
      kdToast(String(e.message || e));
    }
  }

  async function cancelJob() {
    if (!state.jobId) return;
    try {
      await request("/ps/video/segments/jobs/" + encodeURIComponent(state.jobId) + "/cancel", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
      });
    } catch (e) { console.warn("[kedou] cancel failed:", e); }
  }

  function syncModeUI() {
    const durationMode = state.settings.mode === "duration";
    modeShot.classList.toggle("on", !durationMode);
    modeDur.classList.toggle("on", durationMode);
    precWrap.hidden = durationMode;
    sensWrap.hidden = durationMode;
    durWrap.hidden = !durationMode;
    detectBtn.textContent = durationMode ? t("Split by duration") : t("Detect shots");
    // 最短镜头 / 最长时长都是镜头检测专用，按时长分段时不显示。
    for (const el of [minWrap, maxWrap]) el.hidden = durationMode;
  }

  function syncSettings() {
    precSel.value = state.settings.precision;
    const prec = PRECISION.find((option) => option.value === state.settings.precision);
    precSel.title = prec ? t(prec.note) : "";
    sensInput.value = String(state.settings.sensitivity);
    sensValue.textContent = Number(state.settings.sensitivity).toFixed(2);
    minInput.value = String(state.settings.minShot);
    maxSel.value = String(state.settings.maxDur);
    secondsInput.value = String(state.settings.seconds);
    tailSel.value = state.settings.tail;
    silBox.checked = state.settings.skipSilence;
    preciseBox.checked = state.settings.precise;
    syncModeUI();
  }

  // ---- 事件 ----
  playBtn.onclick = togglePlay;
  video.onclick = togglePlay;
  video.addEventListener("play", () => setPlaying(true));
  video.addEventListener("pause", () => setPlaying(false));
  video.addEventListener("ended", () => setPlaying(false));
  video.addEventListener("timeupdate", () => {
    const seg = currentSeg();
    if (loopBox.checked && seg && !video.paused && Number(video.currentTime) >= seg.end) seek(seg.start);
    paintTime();
  });
  video.addEventListener("loadedmetadata", () => {
    const duration = Number(video.duration);
    if (Number.isFinite(duration) && duration > 0 && !state.duration) state.duration = duration;
    paintMeta();
    paintTime();
  });
  closeBtn.onclick = () => closeSegPanel();
  detectBtn.onclick = () => analyze();
  modeShot.onclick = () => {
    if (state.busy) return;
    state.settings.mode = "shot";
    syncSettings();
    renderWall();
  };
  modeDur.onclick = () => {
    if (state.busy) return;
    state.settings.mode = "duration";
    syncSettings();
    renderWall();
  };
  secondsInput.onchange = () => {
    const value = Number(secondsInput.value);
    if (!Number.isFinite(value) || value < 0.5 || value > 600) {
      secondsInput.value = String(state.settings.seconds);
      kdToast(t("Seconds per segment must be greater than 0"), true);
      return;
    }
    state.settings.seconds = value;
    syncSettings();
  };
  tailSel.onchange = () => {
    state.settings.tail = ["keep", "merge", "drop"].includes(tailSel.value) ? tailSel.value : "keep";
    syncSettings();
  };
  cancelBtn.onclick = () => cancelJob();
  precSel.onchange = () => {
    state.settings.precision = precSel.value;
    syncSettings();
  };
  // 进度条拖动：拖动时只移动播放头，松手才真正 seek，避免频繁写 currentTime。
  seekBar.oninput = () => {
    const total = state.duration || Number(video.duration) || 0;
    if (!total) return;
    state.seeking = true;
    const at = Number(seekBar.value) / 1000 * total;
    playhead.style.left = (at / total * 100) + "%";
    timeText.textContent = fmt(at) + " / " + fmt(total);
  };
  seekBar.onchange = () => {
    const total = state.duration || Number(video.duration) || 0;
    state.seeking = false;
    if (total) seek(Number(seekBar.value) / 1000 * total);
  };
  legacy.onclick = () => {
    const fallback = state.options && state.options.onLegacy;
    closeSegPanel();
    if (typeof fallback === "function") fallback();
  };
  tabAll.onclick = () => { state.filter = "all"; renderWall(); paintCounts(); };
  tabSel.onclick = () => { state.filter = "selected"; renderWall(); paintCounts(); };
  sortSel.onchange = () => { state.sort = sortSel.value; renderWall(); };
  selectAllBtn.onclick = () => {
    for (const seg of visibleSegments()) if (!seg.silent) state.selected.add(seg.id);
    renderWall(); renderTimeline(); paintCounts();
  };
  clearBtn.onclick = () => { state.selected.clear(); renderWall(); renderTimeline(); paintCounts(); };
  clearSelBtn.onclick = () => { state.selected.clear(); renderWall(); renderTimeline(); paintCounts(); };
  addBtn.onclick = () => {
    const picked = orderedSelected();
    if (!picked.length) return;
    const items = picked.map((seg) => ({
      filename: state.item.filename, tab: src.tab, kind: "video",
      trim_start: seg.start, trim_end: seg.end, segment_id: seg.id,
      ...(state.settings.precise ? { precise: true } : {}),
    }));
    const count = items.length;
    closeSegPanel();
    state.onAdd(items);
    kdToast(t("Added {n} segments to the node", { n: count }));
  };
  previewSegBtn.onclick = () => { const seg = currentSeg(); if (seg) playSegment(seg); };
  exportBtn.onclick = () => exportSelected();
  deleteSegBtn.onclick = () => { if (state.currentId) removeSegment(state.currentId); };
  inInput.onchange = () => { const seg = currentSeg(); if (seg) updateSegment(seg, { start: Number(inInput.value) }); };
  outInput.onchange = () => { const seg = currentSeg(); if (seg) updateSegment(seg, { end: Number(outInput.value) }); };
  durInput.onchange = () => { const seg = currentSeg(); if (seg) updateSegment(seg, { length: Number(durInput.value) }); };
  const setZoom = (value) => {
    state.zoom = value;
    const index = ZOOMS.indexOf(value);
    zoomSlider.value = String(index < 0 ? 0 : index);
    renderTimeline();
  };
  zoomIn.onclick = () => setZoom(ZOOMS[Math.min(ZOOMS.length - 1, Math.max(0, ZOOMS.indexOf(state.zoom)) + 1)]);
  zoomOut.onclick = () => setZoom(ZOOMS[Math.max(0, ZOOMS.indexOf(state.zoom) - 1)]);
  zoomSlider.oninput = () => setZoom(ZOOMS[Number(zoomSlider.value)] || 1);
  sensInput.oninput = () => { state.settings.sensitivity = Number(sensInput.value); syncSettings(); };
  minInput.onchange = () => { state.settings.minShot = clamp(Number(minInput.value) || 0.5, 0.2, 30); syncSettings(); };
  maxSel.onchange = () => { state.settings.maxDur = Number(maxSel.value) || 0; };
  silBox.onchange = async () => {
    state.settings.skipSilence = silBox.checked;
    await loadSilences();
    renderAll();
  };
  preciseBox.onchange = () => { state.settings.precise = preciseBox.checked; };
  resetBtn.onclick = () => {
    state.settings = { mode: state.settings.mode, ...DEFAULT_SETTINGS };
    syncSettings();
  };

  // 时间轴空白处拖选 = 新建手动片段；点在刻度尺上 = 直接移动播放头。
  let drag = null;
  const timeAt = (clientX) => {
    const box = tlInner.getBoundingClientRect();
    return clamp((clientX - box.left) / box.width, 0, 1) * state.duration;
  };
  ruler.addEventListener("pointerdown", (ev) => {
    if (!state.duration) return;
    ruler.setPointerCapture(ev.pointerId);
    seek(timeAt(ev.clientX));
    const move = (e) => seek(timeAt(e.clientX));
    const up = () => {
      ruler.removeEventListener("pointermove", move);
      ruler.removeEventListener("pointerup", up);
      ruler.removeEventListener("pointercancel", up);
    };
    ruler.addEventListener("pointermove", move);
    ruler.addEventListener("pointerup", up);
    ruler.addEventListener("pointercancel", up);
  });
  tlInner.addEventListener("pointerdown", (ev) => {
    if (ev.target.closest(".ksg-blk") || ev.target.closest(".ksg-ruler") || !state.duration) return;
    drag = { from: timeAt(ev.clientX), to: timeAt(ev.clientX) };
    const mark = document.createElement("div"); mark.className = "ksg-drag";
    tlInner.appendChild(mark);
    drag.mark = mark;
    tlInner.setPointerCapture(ev.pointerId);
    paintDrag(tlInner.getBoundingClientRect());
  });
  const paintDrag = (box) => {
    if (!drag) return;
    const left = Math.min(drag.from, drag.to) / state.duration * box.width;
    const width = Math.max(2, Math.abs(drag.to - drag.from) / state.duration * box.width);
    drag.mark.style.left = left + "px";
    drag.mark.style.width = width + "px";
  };
  tlInner.addEventListener("pointermove", (ev) => {
    if (!drag) return;
    drag.to = timeAt(ev.clientX);
    paintDrag(tlInner.getBoundingClientRect());
  });
  const endDrag = () => {
    if (!drag) return;
    const { from, to, mark } = drag;
    drag = null;
    mark.remove();
    addManualSegment(from, to);
  };
  tlInner.addEventListener("pointerup", endDrag);
  tlInner.addEventListener("pointercancel", endDrag);

  const onKey = (ev) => {
    if (state.closed) return;
    if (ev.key === "Escape") { closeSegPanel(); return; }
    const target = ev.target;
    const typing = target && target.closest && target.closest("input,select,textarea");
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "a" && !typing) {
      ev.preventDefault();
      selectAllBtn.onclick();
      return;
    }
    if (typing || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.code === "Space") { ev.preventDefault(); togglePlay(); }
    else if (ev.code === "ArrowLeft") { ev.preventDefault(); stepFrame(-1); }
    else if (ev.code === "ArrowRight") { ev.preventDefault(); stepFrame(1); }
    else if (ev.key === "i" || ev.key === "I") { ev.preventDefault(); markIn(); }
    else if (ev.key === "o" || ev.key === "O") { ev.preventDefault(); markOut(); }
    else if (ev.key === "Delete" || ev.key === "Backspace") {
      if (state.currentId) { ev.preventDefault(); removeSegment(state.currentId); }
    }
  };
  window.addEventListener("keydown", onKey, true);

  state.destroy = () => {
    state.closed = true;
    state.coverToken += 1;
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
    window.removeEventListener("keydown", onKey, true);
    io.disconnect();
    try { video.pause(); } catch (e) { /* 已销毁 */ }
    el.remove();
    if (activePanel === state) activePanel = null;
  };

  syncSettings();
  renderAll();
  paintMeta();
  activePanel = state;
  return state;
}
