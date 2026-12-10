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
  "width:min(1180px,calc(100vw - 24px));height:min(760px,calc(100vh - 24px));",
  "display:flex;flex-direction:column;overflow:hidden;box-sizing:border-box;",
  "background:var(--interface-panel-surface,#20222a);color:var(--fg-color,#e7e7ea);",
  "border:1px solid var(--interface-stroke,#3a3a44);border-radius:14px;box-shadow:0 24px 64px rgba(0,0,0,.6);font:12px system-ui;}",
  ".ksg *{box-sizing:border-box;}",
  ".ksg-hd{display:flex;align-items:center;gap:10px;padding:10px 16px;border-bottom:1px solid var(--interface-stroke,#3a3a44);flex:none;}",
  ".ksg-title{font-size:14px;font-weight:650;flex:none;}",
  ".ksg-meta{font-size:11px;color:var(--muted-foreground,#9a9aa5);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
  ".ksg-grow{flex:1;min-width:0;}",
  ".ksg-body{flex:1;min-height:0;display:grid;grid-template-columns:minmax(360px,42%) minmax(0,1fr);}",
  ".ksg-left{padding:12px 16px;border-right:1px solid var(--interface-stroke,#3a3a44);display:flex;flex-direction:column;gap:8px;min-height:0;overflow:auto;}",
  ".ksg-video{width:100%;aspect-ratio:16/9;max-height:46%;background:#111;border-radius:8px;display:block;",
  "object-fit:contain;flex:0 0 auto;min-height:120px;cursor:pointer;}",
  ".ksg-seek{width:100%;margin:0;height:16px;cursor:pointer;flex:0 0 auto;accent-color:var(--p-primary-color,#4a7dff);}",
  ".ksg-row{display:flex;align-items:center;gap:8px;}",
  ".ksg-time{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;}",
  ".ksg-insp{border:1px solid var(--interface-stroke,#3a3a44);border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:8px;}",
  ".ksg-insp-hd{display:flex;align-items:center;gap:8px;}",
  ".ksg-fields{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;}",
  ".ksg-fields label{display:flex;flex-direction:column;gap:3px;font-size:11px;color:var(--muted-foreground,#9a9aa5);}",
  ".ksg-fields input{width:100%;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11px;padding:3px 6px;",
  "border-radius:6px;border:1px solid var(--border-color,#3a3a44);background:transparent;color:inherit;}",
  ".ksg-right{padding:12px 16px;display:flex;flex-direction:column;gap:12px;min-height:0;min-width:0;}",
  ".ksg-tools{display:flex;align-items:center;gap:8px;flex:none;}",
  ".ksg-tabs{display:inline-flex;border:1px solid var(--border-color,#3a3a44);border-radius:8px;overflow:hidden;flex:none;}",
  ".ksg-tabs button{border:0;background:transparent;color:inherit;font:inherit;font-size:11px;padding:3px 10px;cursor:pointer;}",
  ".ksg-tabs button.on{background:var(--p-primary-color,#4a7dff);color:#fff;}",
  ".ksg-wall{flex:1;min-height:0;overflow:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));",
  "grid-auto-rows:max-content;gap:12px;align-content:start;}",
  ".ksg-card{border:1px solid var(--border-color,#3a3a44);border-radius:8px;overflow:hidden;cursor:pointer;background:rgba(0,0,0,.18);}",
  ".ksg-card.on{border-color:var(--p-primary-color,#4a7dff);box-shadow:0 0 0 1px var(--p-primary-color,#4a7dff) inset;}",
  ".ksg-card.cur{outline:1px dashed var(--fg-color,#e7e7ea);outline-offset:2px;}",
  ".ksg-card.silent{opacity:.45;}",
  ".ksg-cover{position:relative;aspect-ratio:16/9;background:#181820;}",
  ".ksg-img{display:block;width:100%;height:100%;object-fit:cover;}",
  ".ksg-no{position:absolute;left:6px;top:6px;font-size:11px;padding:0 5px;border-radius:4px;background:rgba(0,0,0,.6);color:#fff;}",
  ".ksg-chk{position:absolute;right:6px;top:6px;width:16px;height:16px;border-radius:50%;background:var(--p-primary-color,#4a7dff);",
  "color:#fff;font-size:11px;display:flex;align-items:center;justify-content:center;}",
  ".ksg-dur{position:absolute;right:6px;bottom:6px;font-size:11px;padding:0 5px;border-radius:4px;background:rgba(0,0,0,.6);",
  "color:#fff;font-family:ui-monospace,Menlo,Consolas,monospace;}",
  ".ksg-acts{position:absolute;left:6px;bottom:6px;display:none;gap:4px;}",
  ".ksg-card:hover .ksg-acts{display:flex;}",
  ".ksg-acts button{font-size:10.5px;padding:2px 6px;border-radius:5px;border:1px solid rgba(255,255,255,.35);",
  "background:rgba(0,0,0,.6);color:#fff;cursor:pointer;}",
  ".ksg-meta{padding:6px 8px;font-size:11px;font-family:ui-monospace,Menlo,Consolas,monospace;",
  "color:var(--muted-foreground,#9a9aa5);display:flex;justify-content:space-between;gap:6px;}",
  ".ksg-empty{grid-column:1/-1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;",
  "padding:36px 16px;text-align:center;color:var(--muted-foreground,#9a9aa5);}",
  ".ksg-tlbar{display:flex;flex-direction:column;gap:0;padding:8px 16px 10px;border-top:1px solid var(--interface-stroke,#3a3a44);flex:none;}",
  ".ksg-tlhead{display:flex;align-items:center;gap:10px;padding-bottom:8px;}",
  ".ksg-prec{display:inline-flex;align-items:center;gap:6px;flex:none;}",
  ".ksg-prec>span{font-size:11px;color:var(--muted-foreground,#9a9aa5);}",
  ".ksg-prec select{font:inherit;font-size:11px;padding:4px 8px;border-radius:8px;cursor:pointer;",
  "border:1px solid var(--border-color,#3a3a44);background:transparent;color:inherit;}",
  ".ksg-tl{flex:0 0 auto;width:100%;min-width:0;overflow-x:auto;overflow-y:hidden;}",
  ".ksg-tl-inner{position:relative;min-width:100%;padding-bottom:2px;user-select:none;}",
  ".ksg-ruler{position:relative;height:18px;border-bottom:1px solid var(--border-color,#3a3a44);}",
  ".ksg-tick{position:absolute;top:0;bottom:0;border-left:1px solid var(--border-color,#3a3a44);padding-left:4px;",
  "font-size:10px;line-height:18px;color:var(--muted-foreground,#9a9aa5);white-space:nowrap;pointer-events:none;}",
  ".ksg-tick.minor{border-left-color:rgba(128,128,128,.25);}",
  ".ksg-blks{position:relative;display:flex;gap:2px;height:44px;margin-top:4px;}",
  ".ksg-blk{position:relative;background:rgba(128,128,128,.22);border:1px solid var(--border-color,#3a3a44);",
  "border-radius:6px;cursor:pointer;min-width:2px;overflow:hidden;}",
  ".ksg-blk:hover{border-color:var(--fg-color,#e7e7ea);}",
  ".ksg-blk.on{background:rgba(74,125,255,.28);border-color:var(--p-primary-color,#4a7dff);}",
  ".ksg-blk.cur{box-shadow:0 0 0 1px var(--fg-color,#e7e7ea) inset;}",
  ".ksg-blk>span{position:absolute;left:5px;top:3px;font-size:10px;color:var(--fg-color,#e7e7ea);",
  "text-shadow:0 1px 2px rgba(0,0,0,.8);pointer-events:none;white-space:nowrap;}",
  ".ksg-sil{position:relative;height:8px;margin-top:4px;background:rgba(0,0,0,.25);border-radius:4px;}",
  ".ksg-sil i{position:absolute;top:0;height:8px;background:repeating-linear-gradient(45deg,",
  "rgba(160,160,170,.55) 0 3px,transparent 3px 6px);border-radius:4px;}",
  ".ksg-ph{position:absolute;top:0;bottom:0;width:2px;margin-left:-1px;background:var(--p-primary-color,#4a7dff);",
  "pointer-events:none;z-index:3;}",
  ".ksg-ph::before{content:\"\";position:absolute;left:-5px;top:0;width:12px;height:10px;",
  "background:var(--p-primary-color,#4a7dff);border-radius:3px 3px 6px 6px;}",
  ".ksg-drag{position:absolute;top:22px;height:44px;background:rgba(74,125,255,.3);",
  "border:1px solid var(--p-primary-color,#4a7dff);border-radius:6px;pointer-events:none;z-index:2;}",
  ".ksg-prog{display:flex;align-items:center;gap:8px;flex:none;}",
  ".ksg-prog progress{width:110px;height:6px;}",
  ".ksg-ft{display:flex;align-items:center;gap:12px;padding:10px 16px;border-top:1px solid var(--interface-stroke,#3a3a44);flex:none;}",
  ".ksg-count{font-weight:650;flex:none;}",
  ".ksg-hint{font-size:11px;color:var(--muted-foreground,#9a9aa5);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
  ".ksg-set{position:absolute;right:16px;top:46px;z-index:4;width:320px;max-height:calc(100% - 70px);overflow:auto;",
  "background:var(--interface-panel-surface,#20222a);border:1px solid var(--interface-stroke,#3a3a44);border-radius:12px;",
  "padding:12px 14px;display:flex;flex-direction:column;gap:10px;box-shadow:0 12px 32px rgba(0,0,0,.45);}",
  ".ksg-set[hidden]{display:none;}",
  ".ksg-set h4{margin:0;font-size:12px;font-weight:650;}",
  ".ksg-opt{border:1px solid var(--border-color,#3a3a44);border-radius:8px;overflow:hidden;}",
  ".ksg-opt button{display:block;width:100%;text-align:left;border:0;border-bottom:1px solid var(--border-color,#3a3a44);",
  "background:transparent;color:inherit;font:inherit;padding:8px 10px;cursor:pointer;}",
  ".ksg-opt button:last-child{border-bottom:0;}",
  ".ksg-opt button.on{background:rgba(74,125,255,.16);}",
  ".ksg-opt b{display:block;font-size:12px;font-weight:600;}",
  ".ksg-opt span{display:block;font-size:11px;color:var(--muted-foreground,#9a9aa5);}",
  ".ksg-set details{border-top:1px solid var(--border-color,#3a3a44);padding-top:8px;}",
  ".ksg-set summary{cursor:pointer;font-size:12px;font-weight:600;}",
  ".ksg-f{display:flex;align-items:center;gap:8px;padding:6px 0;}",
  ".ksg-f>span:first-child{flex:1;}",
  ".ksg-set input[type=number],.ksg-set select{font:inherit;font-size:11px;padding:3px 6px;border-radius:6px;",
  "border:1px solid var(--border-color,#3a3a44);background:transparent;color:inherit;}",
  ".ksg-set input[type=number]{width:64px;text-align:right;}",
  ".ksg-note{font-size:11px;color:var(--muted-foreground,#9a9aa5);}",
  ".ksg-kbd{font-size:11px;color:var(--muted-foreground,#9a9aa5);line-height:1.7;}",
];

// 精度档位只暴露「快慢与代价」，引擎名和权重体积只在选项副标题里出现。
const PRECISION = [
  { value: "fast", label: "Fast", note: "Frame difference · instant · no download", threshold: 0.22 },
  { value: "balanced", label: "Balanced (recommended)", note: "TransNetV2 · 31MB · downloads on first use", threshold: 0.5 },
  { value: "high", label: "High precision", note: "OmniShotCut · 202MB · slowest and most accurate", threshold: 0.5 },
];
const ENGINE = { fast: "fast", balanced: "transnet", high: "omnishotcut" };
const ZOOMS = [1, 2, 4, 8];
const MIN_LEN = 0.05;            // 片段最短时长（秒）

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

function button(label, cls = "kd-btn") {
  const el = document.createElement("button");
  el.type = "button";
  el.className = cls;
  el.textContent = label;
  return el;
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
    jobId: null, busy: false, timer: null, coverToken: 0,
    filter: "all", sort: "time", zoom: 1,
    markIn: null,
    seq: 0,
    closed: false,
    settings: { precision: "balanced", sensitivity: 0.5, minShot: 0.5, maxDur: 0, skipSilence: false, precise: false },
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
  const legacy = button(t("Legacy panel"));
  const settingsBtn = button(t("Settings"), "kd-btn ksg-setbtn");
  const closeBtn = button(t("Close"));
  hd.append(title, meta, grow, legacy, settingsBtn, closeBtn);

  // ---- 左栏：预览 + 检查器 ----
  const left = document.createElement("div"); left.className = "ksg-left";
  const video = document.createElement("video");
  video.className = "ksg-video"; video.src = viewUrl(src);
  video.preload = "metadata"; video.muted = true; video.playsInline = true; video.controls = false;
  const playRow = document.createElement("div"); playRow.className = "ksg-row";
  const playBtn = button(t("Play"));
  const timeText = document.createElement("span"); timeText.className = "ksg-time"; timeText.textContent = "0:00.00 / 0:00.00";
  const rowGrow = document.createElement("span"); rowGrow.className = "ksg-grow";
  const loopLabel = document.createElement("label"); loopLabel.className = "ksg-note";
  loopLabel.style.display = "flex"; loopLabel.style.alignItems = "center"; loopLabel.style.gap = "4px";
  const loopBox = document.createElement("input"); loopBox.type = "checkbox";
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
  const previewSegBtn = button(t("Preview segment"));
  const deleteSegBtn = button(t("Delete"));
  inspActs.append(previewSegBtn, deleteSegBtn);
  insp.append(inspHd, fields, inspActs);
  left.append(video, seekBar, playRow, insp);

  // ---- 右栏：工具条 + 片段墙 ----
  const right = document.createElement("div"); right.className = "ksg-right";
  const tools = document.createElement("div"); tools.className = "ksg-tools";
  const tabs = document.createElement("div"); tabs.className = "ksg-tabs";
  const tabAll = button("", ""); tabAll.type = "button";
  const tabSel = button("", ""); tabSel.type = "button";
  tabs.append(tabAll, tabSel);
  const toolsGrow = document.createElement("span"); toolsGrow.className = "ksg-grow";
  const sortSel = document.createElement("select");
  for (const [value, label] of [["time", t("Time order")], ["duration", t("Longest first")], ["sharp", t("Sharpest first")]]) {
    const option = document.createElement("option"); option.value = value; option.textContent = label; sortSel.appendChild(option);
  }
  const selectAllBtn = button(t("Select all"));
  const clearBtn = button(t("Clear"));
  tools.append(tabs, toolsGrow, sortSel, selectAllBtn, clearBtn);
  const wall = document.createElement("div"); wall.className = "ksg-wall";
  right.append(tools, wall);

  const body = document.createElement("div"); body.className = "ksg-body";
  body.append(left, right);

  // ---- 通栏时间轴 ----
  const tlbar = document.createElement("div"); tlbar.className = "ksg-tlbar";
  const tlhead = document.createElement("div"); tlhead.className = "ksg-tlhead";
  const detectBtn = button(t("Detect shots"), "kd-btn kd-p");
  // 检测精度直接暴露在检测按钮旁：它是唯一会显著改变结果的选择，不该藏进设置。
  const precWrap = document.createElement("label"); precWrap.className = "ksg-prec";
  const precText = document.createElement("span"); precText.textContent = t("Detection precision");
  const precSel = document.createElement("select");
  for (const option of PRECISION) {
    const opt = document.createElement("option");
    opt.value = option.value; opt.textContent = t(option.label);
    precSel.appendChild(opt);
  }
  precWrap.append(precText, precSel);
  const prog = document.createElement("div"); prog.className = "ksg-prog"; prog.hidden = true;
  const progBar = document.createElement("progress"); progBar.max = 100; progBar.value = 0;
  const progText = document.createElement("span"); progText.className = "ksg-note";
  const cancelBtn = button(t("Cancel task"));
  prog.append(progBar, progText, cancelBtn);
  const tlGrow = document.createElement("span"); tlGrow.className = "ksg-grow";
  const zoomOut = button("−"); zoomOut.setAttribute("aria-label", t("Zoom out"));
  const zoomIn = button("+"); zoomIn.setAttribute("aria-label", t("Zoom in"));
  tlhead.append(detectBtn, precWrap, prog, tlGrow, zoomOut, zoomIn);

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
  const clearSelBtn = button(t("Clear selection"));
  const addBtn = button(t("Add to node"), "kd-btn kd-p");
  ft.append(countText, hintText, ftGrow, clearSelBtn, addBtn);

  // ---- 设置抽屉（精度已移到时间轴工具条，这里只放低频参数）----
  const set = document.createElement("div"); set.className = "ksg-set"; set.hidden = true;
  const setTitle = document.createElement("h4"); setTitle.textContent = t("Settings");
  const adv = document.createElement("details");
  const advSum = document.createElement("summary"); advSum.textContent = t("Advanced parameters");
  adv.appendChild(advSum);
  const sensRow = document.createElement("div"); sensRow.className = "ksg-f";
  const sensLabel = document.createElement("span"); sensLabel.textContent = t("Sensitivity");
  const sensInput = document.createElement("input");
  sensInput.type = "range"; sensInput.min = "0.05"; sensInput.max = "0.95"; sensInput.step = "0.05";
  const sensValue = document.createElement("span"); sensValue.className = "ksg-time"; sensValue.style.width = "30px"; sensValue.style.textAlign = "right";
  sensRow.append(sensLabel, sensInput, sensValue);
  const sensNote = document.createElement("div"); sensNote.className = "ksg-note"; sensNote.textContent = t("Higher → more shots");
  const minRow = document.createElement("div"); minRow.className = "ksg-f";
  const minLabel = document.createElement("span"); minLabel.textContent = t("Minimum shot seconds");
  const minInput = document.createElement("input");
  minInput.type = "number"; minInput.min = "0.2"; minInput.max = "30"; minInput.step = "0.1";
  minRow.append(minLabel, minInput);
  const maxRow = document.createElement("div"); maxRow.className = "ksg-f";
  const maxLabel = document.createElement("span"); maxLabel.textContent = t("Maximum duration");
  const maxSel = document.createElement("select");
  for (const [value, label] of [[0, t("No limit")], [5, t("{n} seconds", { n: 5 })], [10, t("{n} seconds", { n: 10 })],
    [15, t("{n} seconds", { n: 15 })], [30, t("{n} seconds", { n: 30 })]]) {
    const option = document.createElement("option"); option.value = String(value); option.textContent = label; maxSel.appendChild(option);
  }
  maxRow.append(maxLabel, maxSel);
  const maxNote = document.createElement("div"); maxNote.className = "ksg-note"; maxNote.textContent = t("Longer shots are split again at this length");
  const skipSilRow = document.createElement("div"); skipSilRow.className = "ksg-f";
  const silBox = document.createElement("input"); silBox.type = "checkbox";
  const silLabel = document.createElement("span"); silLabel.textContent = t("Skip silent segments");
  skipSilRow.append(silBox, silLabel);
  adv.append(sensRow, sensNote, minRow, maxRow, maxNote, skipSilRow);

  const exp = document.createElement("details");
  const expSum = document.createElement("summary"); expSum.textContent = t("Export processing");
  exp.appendChild(expSum);
  const preciseRow = document.createElement("div"); preciseRow.className = "ksg-f";
  const preciseBox = document.createElement("input"); preciseBox.type = "checkbox";
  const preciseLabel = document.createElement("span"); preciseLabel.textContent = t("Frame-accurate trimming");
  preciseRow.append(preciseBox, preciseLabel);
  const preciseNote = document.createElement("div"); preciseNote.className = "ksg-note";
  preciseNote.textContent = t("Re-encodes for frame-accurate edges; slower than the default stream copy");
  exp.append(preciseRow, preciseNote);

  const resetBtn = button(t("Restore defaults"));
  const kbd = document.createElement("div"); kbd.className = "ksg-kbd";
  kbd.textContent = t("Space play · I / O mark in / out · ← → step frame · Delete remove · Ctrl+A select all · Esc close");
  set.append(setTitle, adv, exp, resetBtn, kbd);

  el.append(hd, body, tlbar, ft, set);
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
    tabAll.textContent = t("All {n}", { n: state.segments.length });
    tabSel.textContent = t("Selected {n}", { n: picked.length });
    tabAll.classList.toggle("on", state.filter === "all");
    tabSel.classList.toggle("on", state.filter === "selected");
    countText.textContent = t("Selected {n} segments", { n: picked.length });
    hintText.textContent = t("Total {s}s · output in time order, one batch at a time", { s: secs(total) });
    addBtn.textContent = t("Add to node ({n})", { n: picked.length });
    addBtn.disabled = !picked.length || state.busy;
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
    const metaRow = card.querySelector(".ksg-meta");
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
    const previewBtn = button(t("Preview"), "");
    previewBtn.onclick = (ev) => { ev.stopPropagation(); setCurrent(seg.id); playSegment(seg); };
    const delBtn = button(t("Delete"), "");
    delBtn.onclick = (ev) => { ev.stopPropagation(); removeSegment(seg.id); };
    acts.append(previewBtn, delBtn);
    cover.append(img, no, dur, acts);
    const metaRow = document.createElement("div"); metaRow.className = "ksg-meta";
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
    if (!list.length) {
      const empty = document.createElement("div"); empty.className = "ksg-empty";
      const text = document.createElement("div");
      text.textContent = state.filter === "selected"
        ? t("Nothing selected yet")
        : t("Click Detect shots to split automatically, or press I / O while playing to mark a segment");
      empty.appendChild(text);
      if (state.filter === "all") {
        const cta = button(t("Detect shots"), "kd-btn kd-p");
        cta.onclick = () => analyze();
        empty.appendChild(cta);
      }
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
    playBtn.textContent = playing ? t("Pause") : t("Play");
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
      const parts = state.settings.maxDur > 0 && (end - start) > state.settings.maxDur + 1e-6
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
    try {
      const data = await request("/ps/video/segments/jobs/" + encodeURIComponent(state.jobId));
      const job = data.job;
      paintJob(job);
      if (job.status === "done") {
        clearInterval(state.timer); state.timer = null; state.jobId = null;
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
        setBusy(false);
        hintText.textContent = job.status === "cancelled" ? t("Analysis cancelled") : t("Analysis failed");
        if (job.error) kdToast(serverError(job.error));
      }
    } catch (e) {
      clearInterval(state.timer); state.timer = null; state.jobId = null;
      setBusy(false);
      kdToast(String(e.message || e));
    }
  }

  async function analyze() {
    if (state.busy) return;
    setBusy(true);
    progBar.value = 0;
    progText.textContent = t("Preparing analysis");
    try {
      const settings = state.settings;
      const data = await request("/ps/video/segments/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...src, mode: "shot",
          params: {
            engine: ENGINE[settings.precision] || "transnet",
            threshold: settings.sensitivity,
            min_scene_len: settings.minShot,
            adaptive: 2.5,
          },
        }),
      });
      state.jobId = data.job_id;
      state.timer = setInterval(poll, 600);
    } catch (e) {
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

  function syncSettings() {
    precSel.value = state.settings.precision;
    sensInput.value = String(state.settings.sensitivity);
    sensValue.textContent = Number(state.settings.sensitivity).toFixed(2);
    minInput.value = String(state.settings.minShot);
    maxSel.value = String(state.settings.maxDur);
    silBox.checked = state.settings.skipSilence;
    preciseBox.checked = state.settings.precise;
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
  settingsBtn.onclick = (ev) => { ev.stopPropagation(); set.hidden = !set.hidden; };
  detectBtn.onclick = () => analyze();
  cancelBtn.onclick = () => cancelJob();
  precSel.onchange = () => {
    const picked = PRECISION.find((option) => option.value === precSel.value);
    state.settings.precision = precSel.value;
    if (picked) state.settings.sensitivity = picked.threshold;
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
  deleteSegBtn.onclick = () => { if (state.currentId) removeSegment(state.currentId); };
  inInput.onchange = () => { const seg = currentSeg(); if (seg) updateSegment(seg, { start: Number(inInput.value) }); };
  outInput.onchange = () => { const seg = currentSeg(); if (seg) updateSegment(seg, { end: Number(outInput.value) }); };
  durInput.onchange = () => { const seg = currentSeg(); if (seg) updateSegment(seg, { length: Number(durInput.value) }); };
  zoomIn.onclick = () => { state.zoom = ZOOMS[Math.min(ZOOMS.length - 1, ZOOMS.indexOf(state.zoom) + 1)]; renderTimeline(); };
  zoomOut.onclick = () => { state.zoom = ZOOMS[Math.max(0, ZOOMS.indexOf(state.zoom) - 1)]; renderTimeline(); };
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
    state.settings = { precision: "balanced", sensitivity: 0.5, minShot: 0.5, maxDur: 0, skipSilence: false, precise: false };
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

  // 设置面板：点面板外任意处即收回（点设置按钮本身由它自己处理，避免闪开闪关）。
  const onDocPointer = (ev) => {
    if (set.hidden) return;
    const target = ev.target;
    if (target && target.closest && (target.closest(".ksg-set") || target.closest(".ksg-setbtn"))) return;
    set.hidden = true;
  };
  document.addEventListener("pointerdown", onDocPointer, true);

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
    document.removeEventListener("pointerdown", onDocPointer, true);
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
