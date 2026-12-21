// kedou_media.js —— 「蝌蚪图片加载器」节点的前端扩展（自绘多选面板）
//
// 不使用官方 image_upload 控件的原因（依据前端 WidgetSelect bundle 的实现）：
//   * 该控件仅支持单选，bundle 中未出现 multiselect；
//   * 它还附带「遮罩编辑器 / 下载」两个按钮，与本节点职责重叠。
// 因此参照 MiniMaxH3-Easy 媒体加载器的做法：唯一控件为隐藏的
// media_state(JSON)，媒体清单由本文件的自绘面板管理。
//
// 面板：图片 N + 上传图片 / 从库里选 + 图片缩略图网格（序号 + × 移除）；
//       点缩略图放大预览；底部输出槽按实际会出图的张数重建（后端声明满 50 个）。
//
// 注意：media_state 是位置型控件，只能隐藏、不可删除（computeSize = () => [0, -4]），
//    否则节点上的其它控件值会整体错位。

import { app } from "../../scripts/app.js";
import { t, locale, initI18n, onLocaleChange, serverError } from "./i18n.js";

const NODE_CLASS = "KedouImageLoader";
// 输出槽上限。ComfyUI 的 RETURN_TYPES 必须静态声明，所以「不限制数量」只能体现为
// 给一个足够大的上限（原来是 10，2026-09-28 提到 50）。实际露出几个由 syncOutputs 控制：
// 槽数随实际会出图的张数增长（选择模式按 picked，批次模式 1 个），已连线的槽始终保留。
// 空槽运行时由后端在 /prompt 入口剔除，既不用重连，也不会把 None 送进下游。
const IMG_SLOTS = 50;
// 对齐分辨率（分辨率桶）允许范围；0 = 原尺寸（与后端 nodes.py 的 BUCKET_MAX 保持一致）
const BUCKET_MAX = 4096;
// 新节点的默认尺寸。必须在 nodeCreated 里**同步**设：
// build() 要等 i18n，等它回来时 node.configure 早把存档尺寸写好了，那之后再设就会把
// 用户存下来的尺寸覆盖掉。加载工作流时 nodeCreated 先跑、configure 随后覆盖 —— 所以
// 这里设的「默认值」只对新建节点生效，动不到已有工作流的布局。
// 360 宽时工具行四个按钮塞不下，会被 flex 压成一字一行（2026-10-26 实机截图）；
// 实测 440 仍会折成两行，460 才能一行放完，所以默认 460×380。
const KD_DEFAULT_W = 460;
const KD_DEFAULT_H = 380;
function applyDefaultSize(node) {
  try { node.setSize([KD_DEFAULT_W, KD_DEFAULT_H]); } catch (e) { /* 极老前端没有 setSize */ }
}
const IMG_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"];
const VID_EXTS = [".mp4", ".mov", ".webm", ".avi", ".mkv"];
const AUD_EXTS = [".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac"];

const CSS = [
  // 2026-09-28 试过 flex:1 + align-self:stretch 撑满，**已撤回**：
  // 卡片高度会被计入节点尺寸 → 撑高卡片 → 节点变高 → 容器变高 → 卡片再变高（正反馈），
  // 最后节点被撑到拖不小。所以回到 height:100%（它不会引起这个循环）。
  // 注意：右侧输出槽栏不能碰，卡片宽度靠父容器留给它的空间，这里不设宽度。
  ".kd-card{border:1px solid var(--border-color,#3a3a44);border-radius:10px;overflow:hidden;",
  "background:var(--comfy-input-bg,rgba(0,0,0,.28));display:flex;flex-direction:column;height:100%;}",
  ".kd-top{display:flex;align-items:center;gap:8px;row-gap:6px;padding:7px 10px;flex:none;flex-wrap:wrap;",
  "border-bottom:1px solid var(--border-color,#3a3a44);}",
  ".kd-top b{font-size:12px;font-weight:600;}",
  ".kd-top em{font-style:normal;font-size:11px;color:var(--descrip-text,#9a9aa6);}",
  // 开关（toggle switch）：批次 / 选择模式共用
  ".kd-sw{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--descrip-text,#9a9aa6);cursor:pointer;flex:none;user-select:none;}",
  ".kd-sw i{width:26px;height:14px;border-radius:999px;background:rgba(127,127,127,.35);position:relative;transition:background .15s;flex:none;}",
  ".kd-sw i::after{content:\"\";position:absolute;left:2px;top:2px;width:10px;height:10px;border-radius:50%;background:#fff;transition:transform .15s;}",
  ".kd-sw input{display:none;}",
  ".kd-sw input:checked + i{background:var(--p-primary-color,#4a7dff);}",
  ".kd-sw input:checked + i::after{transform:translateX(12px);}",
  // 对齐分辨率：贴在节点底栏（与 KeDou 同一行），不额外占内容高度。
  // 绝对定位而不是跟着 flex 排：底栏右端可能被前端追加别的按钮，跟着流走就会与上面的卡片对不齐；
  // right 由 alignLimitBar() 按「卡片右边缘」实测得出（卡片比底栏内缩 12px）。
  // top:0（不是垂直居中）：左边 KeDou 那个胶囊是 h-6，在 20px 底栏里是**顶对齐**、向下探 4px，
  // 居中摆的话会比它高 2px，两者高度就对不上了。
  ".kd-limitbar{position:absolute;right:12px;top:0;pointer-events:auto;",
  "display:flex;align-items:center;gap:6px;z-index:3;height:24px;}",
  // 新前端（1.62+）节点底栏没了，KeDou 徽标挪到节点上方的 node-badges 栏（pointer-events:none）：
  // 下拉跟着排进那一行 —— 静态流式、自身接管指针事件，不再绝对定位（否则永远挂不上底栏、悄悄消失）
  ".kd-limitbar.kd-limitbar-inline{position:static;right:auto;top:auto;height:20px;margin-right:2px;}",
  ".kd-limitbar.kd-limitbar-inline .kd-dd{height:20px;min-width:80px;}",
  ".kd-limitbar span{font-size:11px;white-space:nowrap;opacity:.85;flex:none;}",
  // 自绘下拉（外观照官方 combo）：原生 select 的弹层是系统画的，改不了圆角/搜索/勾选
  ".kd-dd{display:flex;align-items:center;gap:4px;height:24px;min-width:88px;box-sizing:border-box;",
  "padding:0 8px;font-size:12px;line-height:1;color:var(--fg-color,#ddd);",
  "background:var(--comfy-input-bg,#1b1b21);border:1px solid var(--border-color,#3a3a44);border-radius:7px;",
  "cursor:pointer;flex:none;user-select:none;outline:none;}",
  ".kd-dd:hover{border-color:var(--interface-stroke,#555);}",
  ".kd-dd.kd-open,.kd-dd:focus-visible{border-color:var(--p-primary-color,#4a7dff);}",
  ".kd-dd .kd-dd-txt{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
  ".kd-dd svg{flex:none;opacity:.7;}",
  ".kd-dd-pop{position:fixed;z-index:100010;display:flex;flex-direction:column;padding:6px;",
  "background:var(--interface-panel-surface,#20222a);border:1px solid var(--interface-stroke,#3a3a44);",
  "border-radius:10px;box-shadow:0 12px 32px rgba(0,0,0,.5);overflow:hidden;}",
  ".kd-dd-search{position:relative;display:flex;align-items:center;margin:0 0 4px;}",
  ".kd-dd-search svg{position:absolute;left:8px;opacity:.55;pointer-events:none;}",
  ".kd-dd-search input{width:100%;height:28px;box-sizing:border-box;padding:0 8px 0 28px;font:inherit;font-size:12px;",
  "color:var(--fg-color,#ddd);background:var(--comfy-input-bg,#16161c);",
  "border:1px solid var(--interface-stroke,#3a3a44);border-radius:7px;outline:none;}",
  ".kd-dd-search input:focus{border-color:var(--p-primary-color,#4a7dff);}",
  ".kd-dd-list{overflow-y:auto;max-height:280px;display:flex;flex-direction:column;gap:1px;}",
  ".kd-dd-group{font-size:10px;opacity:.55;padding:6px 8px 2px;}",
  ".kd-dd-item{display:flex;align-items:center;gap:8px;border:none;background:none;text-align:left;",
  "color:var(--fg-color,#ddd);font:inherit;font-size:12px;padding:6px 8px;border-radius:6px;cursor:pointer;}",
  ".kd-dd-item:hover,.kd-dd-item.kd-hi{background:var(--content-bg,#2a2d36);}",
  ".kd-dd-item.kd-on{background:rgba(74,125,255,.18);}",
  ".kd-dd-item span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
  ".kd-dd-item svg{flex:none;color:var(--p-primary-color,#5b8cff);}",
  ".kd-dd-empty{padding:10px 8px;font-size:12px;opacity:.6;}",
  // 选择模式下的格子状态：选中的主色描边 + 顺序徽标；未选中的序号变暗
  ".kd-cell.kd-picked{border-color:var(--p-primary-color,#4a7dff);box-shadow:0 0 0 1px var(--p-primary-color,#4a7dff);}",
  ".kd-cell.kd-picked .kd-no{background:var(--p-primary-color,#4a7dff);color:#fff;font-weight:600;}",
  // 框选：拖拽时画的临时选框
  ".kd-marquee{position:fixed;z-index:100002;border:1px solid var(--p-primary-color,#4a7dff);",
  "background:rgba(74,125,255,.12);pointer-events:none;}",
  // 媒体库分类按钮组（全部/已导入/已生成）
  ".kd-seg{display:flex;gap:2px;}",
  ".kd-segbtn{border:1px solid transparent;background:transparent;color:var(--descrip-text,#9a9aa6);font:inherit;font-size:11px;padding:2px 8px;border-radius:999px;cursor:pointer;}",
  ".kd-segbtn.on{background:var(--p-primary-color,#4a7dff);color:#fff;}",
  // 拖拽排序的目标高亮
  ".kd-cell.drag-over{outline:2px dashed var(--p-primary-color,#4a7dff);outline-offset:-2px;}",
  ".kd-cell.kd-skip .kd-no{opacity:.35;}",
  // 按钮不许被 flex 压缩：宽度不够时让整组换到第二行（`.kd-top` 可换行），
  // 而不是把「媒体库」压成一字一行 —— 360 宽的老节点上就是这么显示错的。
  ".kd-btns{margin-left:auto;display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;}",
  ".kd-btn{border:1px solid var(--border-color,#3a3a44);background:transparent;color:var(--fg-color,#e7e7ea);",
  "font:inherit;font-size:11px;padding:3px 10px;border-radius:7px;cursor:pointer;white-space:nowrap;flex:none;}",
  ".kd-btn:hover{border-color:var(--p-primary-color,#4a7dff);color:var(--p-primary-color,#4a7dff);}",
  ".kd-btn.kd-p{border-color:transparent;background:var(--p-primary-color,#4a7dff);color:#fff;font-weight:600;}",
  ".kd-btn[disabled]{opacity:.45;cursor:default;}",
  ".kd-card.kd-batch-lock .kd-body{pointer-events:none;user-select:none;}",
  // 图片排列预设：浮在按钮下方的小面板
  ".kd-setsmenu{position:fixed;z-index:100003;width:min(330px,calc(100vw - 24px));max-height:min(440px,72vh);",
  "display:flex;flex-direction:column;gap:7px;padding:10px;border-radius:12px;",
  "background:var(--comfy-menu-bg,#232329);color:var(--fg-color,#e7e7ea);",
  "border:1px solid var(--border-color,#3a3a44);box-shadow:0 14px 40px rgba(0,0,0,.45);",
  "font:12px/1.5 system-ui,sans-serif;}",
  ".kd-sets-head{display:flex;align-items:center;gap:8px;font-weight:600;font-size:12.5px;}",
  ".kd-sets-head button{margin-left:auto;border:none;background:none;color:var(--descrip-text,#9a9aa6);",
  "font:inherit;font-size:16px;line-height:1;cursor:pointer;padding:0 4px;}",
  ".kd-sets-head button:hover{color:var(--error-text,#ffb3b3);}",
  ".kd-sets-save{display:flex;gap:6px;}",
  ".kd-sets-save input{flex:1;min-width:0;border:1px solid var(--border-color,#3a3a44);background:transparent;",
  "color:inherit;font:inherit;font-size:11.5px;padding:5px 9px;border-radius:7px;outline:none;}",
  ".kd-sets-save input:focus{border-color:var(--p-primary-color,#4a7dff);}",
  ".kd-sets-list{display:flex;flex-direction:column;gap:3px;overflow-y:auto;scrollbar-width:thin;min-height:34px;}",
  ".kd-setsrow{display:flex;align-items:center;gap:7px;padding:6px 8px;border-radius:8px;cursor:pointer;",
  "border:1px solid transparent;}",
  ".kd-setsrow:hover{background:var(--content-bg,#16161c);border-color:var(--border-color,#3a3a44);}",
  ".kd-setsrow .kd-sets-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;}",
  ".kd-setsrow .kd-sets-meta{flex:none;font-size:10px;color:var(--descrip-text,#9a9aa6);white-space:nowrap;}",
  ".kd-setsrow .kd-sets-del{flex:none;border:none;background:none;color:var(--descrip-text,#9a9aa6);",
  "font:inherit;font-size:13px;line-height:1;padding:2px 5px;cursor:pointer;border-radius:5px;}",
  ".kd-setsrow .kd-sets-del:hover{color:var(--error-text,#ffb3b3);background:var(--content-bg,#16161c);}",
  ".kd-setsrow .kd-sets-del.kd-armed{color:#fff;background:var(--error-text,#a33);}",
  ".kd-sets-empty{padding:8px 4px;font-size:11px;color:var(--descrip-text,#9a9aa6);text-align:center;}",
  ".kd-sets-hint{font-size:10px;line-height:1.45;color:var(--descrip-text,#9a9aa6);",
  "border-top:1px solid var(--border-color,#3a3a44);padding-top:6px;}",
  ".kd-body{padding:8px 10px 10px;display:flex;flex-direction:column;gap:9px;flex:1;overflow:auto;}",
  ".kd-sec{display:flex;flex-direction:column;gap:6px;}",
  ".kd-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(100px,1fr));gap:8px;}",
  ".kd-cell{position:relative;aspect-ratio:1/1;border-radius:10px;overflow:hidden;",
  "border:1px solid var(--border-color,#3a3a44);background:rgba(127,127,127,.14);",
  "transition:transform .12s ease,border-color .12s ease,box-shadow .12s ease;}",
  // hover 反馈：描边高亮 + 图片由 cover 改 contain（完整显示，不再被方形裁掉）
  ".kd-cell:hover{border-color:var(--p-primary-color,#4a7dff);z-index:3;",
  "box-shadow:0 0 0 1px var(--p-primary-color,#4a7dff),0 4px 14px rgba(0,0,0,.35);}",
  ".kd-cell img{width:100%;height:100%;object-fit:cover;display:block;}",
  ".kd-cell:hover img{object-fit:contain;}",
  // 悬浮放大层：跟随鼠标显示完整大图。
  // 为什么不是给格子加 scale：格子在 .kd-libbody / .kd-body 这些 overflow:auto 的滚动容器里，
  // transform 放大的部分会被容器裁掉；所以用 fixed 定位的独立层。
  ".kd-zoom{position:fixed;z-index:100001;pointer-events:none;display:none;",
  "max-width:344px;border-radius:10px;overflow:hidden;",
  "border:2px solid var(--p-primary-color,#4a7dff);",
  // 底色写死深色，不跟主题变量：新版前端把 --comfy-menu-bg 接到了 var(--background)
  // （main-*.css 实测），白主题下它是白的，浅字压上去整条看不见（2026-11-11 用户截图）。
  // 悬浮层是临时浮层，两种主题统一深底浅字，和格子角标 .kd-no 一个口径。
  "box-shadow:0 10px 30px rgba(0,0,0,.55);background:#1c1c22;}",
  ".kd-zoom img{display:block;margin:0 auto;max-width:340px;max-height:340px;width:auto;height:auto;object-fit:contain;}",
  // 信息条：文件名 + 尺寸合在同一条里（文件名一行、尺寸一行）。
  // 以前文件名走格子的原生 title 提示，浏览器自己摆位置，正好压在这条上 —— 现在只留这一层。
  ".kd-zoomcap{display:flex;flex-direction:column;align-items:center;gap:2px;",
  "padding:5px 10px;font:11px/1.35 system-ui,sans-serif;color:#e8e8ee;",
  "background:rgba(0,0,0,.34);border-top:1px solid rgba(255,255,255,.09);}",
  ".kd-zname{max-width:322px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.82;}",
  ".kd-zdim{display:flex;align-items:center;justify-content:center;gap:5px;white-space:nowrap;}",
  ".kd-zd{font-weight:600;font-variant-numeric:tabular-nums;letter-spacing:.2px;}",
  ".kd-za{color:var(--p-primary-color,#4a7dff);}",
  ".kd-zl{opacity:.6;font-size:10px;}",
  // 输出尺寸用主色的浅色调：#4a7dff 本身压在深底上对比度不到 4.5，小字会发闷
  ".kd-zo{color:#cfe0ff;font-weight:600;font-variant-numeric:tabular-nums;}",
  ".kd-bigdim{display:flex;align-items:center;justify-content:center;gap:6px;margin-top:3px;font-size:12.5px;}",
  ".kd-no{position:absolute;left:4px;bottom:4px;font-size:10px;line-height:16px;padding:0 6px;border-radius:999px;",
  "background:rgba(0,0,0,.66);color:#fff;max-width:calc(100% - 8px);overflow:hidden;text-overflow:ellipsis;",
  "white-space:nowrap;}",
  ".kd-x{position:absolute;right:3px;top:3px;width:17px;height:17px;line-height:15px;padding:0;border:0;",
  "border-radius:50%;cursor:pointer;background:rgba(0,0,0,.6);color:#fff;font-size:11px;opacity:0;transition:opacity .12s;}",
  ".kd-cell:hover .kd-x{opacity:1;}",
  ".kd-empty{padding:12px 6px;text-align:center;font-size:11.5px;color:var(--descrip-text,#9a9aa6);}",
  ".kd-lib{position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.55);",
  "display:flex;align-items:center;justify-content:center;}",
  ".kd-libwin{width:min(820px,92vw);height:min(600px,86vh);display:flex;flex-direction:column;",
  "background:var(--comfy-menu-bg,#232329);color:var(--fg-color,#e7e7ea);border:1px solid var(--border-color,#3a3a44);",
  "border-radius:12px;overflow:hidden;font:12.5px/1.6 system-ui,sans-serif;}",
  ".kd-libtop{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--border-color,#3a3a44);}",
  ".kd-libtop b{font-size:13.5px;}",
  ".kd-libtop input{margin-left:auto;width:180px;padding:4px 10px;border-radius:999px;",
  "border:1px solid var(--border-color,#3a3a44);background:transparent;color:inherit;font:inherit;outline:none;}",
  ".kd-libbody{flex:1;overflow:auto;padding:12px;}",
  ".kd-libfoot{display:flex;align-items:center;gap:10px;padding:10px 12px;border-top:1px solid var(--border-color,#3a3a44);}",
  ".kd-libfoot i{font-style:normal;font-size:11px;opacity:.75;}",
  ".kd-big{position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.82);",
  "display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;",
  "padding:24px;cursor:zoom-out;}",
  ".kd-big img{max-width:92vw;max-height:84vh;object-fit:contain;border-radius:8px;display:block;}",
  ".kd-bigcap{font:12px/1.6 system-ui,sans-serif;color:#e8e8ee;opacity:.85;word-break:break-all;text-align:center;}",
  // 右键菜单（媒体库删除）：底/字/边都走随主题变的变量对，白黑主题都可读。
  ".kd-menu{position:fixed;z-index:100002;min-width:136px;padding:4px;border-radius:8px;",
  "background:var(--interface-panel-surface,#1c1c22);color:var(--fg-color,#e7e7ea);",
  "border:1px solid var(--interface-stroke,#3a3a44);box-shadow:0 8px 24px rgba(0,0,0,.4);",
  "font:12px/1.4 system-ui,sans-serif;}",
  ".kd-menu button{display:block;width:100%;text-align:left;padding:6px 10px;border:0;border-radius:6px;",
  "background:transparent;color:inherit;font:inherit;cursor:pointer;white-space:nowrap;}",
  ".kd-menu button:hover{background:var(--content-bg,#4e4e4e);}",
  // 两步确认的「armed」态：与图片排列预设的删除按钮同一口径（白字压错误色）
  ".kd-menu button.kd-armed{color:#fff;background:var(--error-text,#a33);}",
  ".kd-menu button:disabled{opacity:.6;cursor:default;}",
  // 轻提示：删除成功/失败都要有可见反馈，格子消失本身不算说明
  ".kd-toast{position:fixed;left:50%;bottom:28px;z-index:100003;transform:translateX(-50%) translateY(12px);",
  "max-width:min(560px,90vw);padding:8px 14px;border-radius:8px;opacity:0;pointer-events:none;",
  "background:var(--interface-panel-surface,#1c1c22);color:var(--fg-color,#e7e7ea);",
  "border:1px solid var(--interface-stroke,#3a3a44);box-shadow:0 8px 24px rgba(0,0,0,.4);",
  "font:12px/1.5 system-ui,sans-serif;transition:opacity .18s,transform .18s;}",
  ".kd-toast.kd-show{opacity:1;transform:translateX(-50%) translateY(0);}",
  ".kd-toast.kd-err{border-color:var(--error-text,#a33);color:var(--error-text,#ffb3b3);}",
].join("");

let cssDone = false;
function ensureCss() {
  if (cssDone || document.getElementById("kd-two-css")) {
    cssDone = true;
    return;
  }
  console.log("[kedou] 前端扩展已加载 · build 2026-10-22");
  const s = document.createElement("style");
  s.id = "kd-two-css";
  s.textContent = CSS;
  document.head.appendChild(s);
  cssDone = true;
}

const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function wOf(node, name) {
  return (node.widgets || []).find((w) => w.name === name);
}

function baseName(v) {
  const p = String(v || "").replace(/\\/g, "/").split("/");
  return p[p.length - 1] || String(v || "");
}

function subOf(v) {
  const s = String(v || "").replace(/\\/g, "/");
  const i = s.lastIndexOf("/");
  return i >= 0 ? s.slice(0, i) : "";
}

function viewUrl(name, sub) {
  return "/view?" + new URLSearchParams({ filename: name, subfolder: sub || "", type: "input" }).toString();
}

// 缩略图 URL：走我们自己的 /ps/thumb（真缩尺寸 + 落盘 webp 缓存）。
// 2026-10-15 实测：官方 /view?preview= 只重编码、不缩尺寸（server.py 的 preview 分支里
// 根本没有 resize），5120x8192 的图照样回 8.7MB，且全图解码同步跑在 async 处理函数里，
// 一屏几十格能把事件循环堵死；参数末尾的 ";0.0" 也不会被当成质量（后端只认最后一段
// 且要求纯数字），实际按 quality=90 出图。以前那套 "jpeg;50;0.0" 的写法两头都落空。
function thumbUrl(name, sub, w, tab, mode, time) {
  // mode="raw"：要原比例、不补边的图 —— 格子靠 CSS object-fit 决定裁切/完整。
  // 后端默认出的是「补边成正方形」的版本（PS 面板要，UXP 会把 max-* 各自钳位拽变形），
  // 那张图喂给 ComfyUI 会让 cover 失效、所有图看起来都变成全图显示。
  const p = { filename: name, subfolder: sub || "", type: tab || "input", w: String(w || 256) };
  if (mode) p.mode = mode;
  if (Number(time) > 0) p.t = String(Number(time));
  return "/ps/thumb?" + new URLSearchParams(p).toString();
}

// ---- 原图尺寸（悬浮层与大图预览共用） ----
// 缩略图是缩过的、/ps/media 的 size 是字节数，都答不了「这张图多少像素」，
// 所以走桥接的 /ps/imgsize：后端只读文件头，不解码、不发图。
// 绝不为了看一个数字去下载原图（一屏几十张 8MB 原图会把面板拖死）。
const KD_SIZE_ERR_TTL = 10000;   // 读失败后再等多久才重试：图可能刚生成到一半
const KD_SIZE_CAP = 800;         // 缓存条数上限（媒体库一屏就 400 条），超了丢最早的
const kdSizeCache = new Map();   // "tab|sub/name" -> {w,h,tab} | {p:Promise} | {err:时间戳}

function kdSizeKey(info) {
  return (info.tab || "input") + "|" + (info.sub ? info.sub + "/" : "") + info.name;
}
function kdSizePeek(info) {
  const rec = kdSizeCache.get(kdSizeKey(info));
  return rec && rec.w ? rec : null;
}
function kdSizeFailed(info) {
  const rec = kdSizeCache.get(kdSizeKey(info));
  return !!(rec && rec.err && Date.now() - rec.err < KD_SIZE_ERR_TTL);
}
// 拿不到就现拉；已在请求中返回同一个 Promise，鼠标扫过多少次都只发一次请求。
function kdSizeFetch(info) {
  if (!info || !info.name) return null;
  const key = kdSizeKey(info);
  const rec = kdSizeCache.get(key);
  if (rec && rec.w) return null;                       // 已有结果
  if (rec && rec.p) return rec.p;                      // 正在请求
  if (rec && rec.err && Date.now() - rec.err < KD_SIZE_ERR_TTL) return null;
  const qs = new URLSearchParams({
    filename: info.name, subfolder: info.sub || "", type: info.tab || "input",
  }).toString();
  const p = (async () => {
    // /api/ 前缀兜底：ComfyUI 挂在子路径下时相对根路径会 404（与 fetchLibrary 同一套）
    for (const pre of ["/ps/imgsize?", "/api/ps/imgsize?"]) {
      try {
        const r = await fetch(pre + qs);
        if (!r.ok) continue;                           // 404 = 文件没了，或后端还没这条路由
        const j = await r.json();
        if (j && j.ok && j.width > 0 && j.height > 0) {
          const got = { w: j.width, h: j.height, tab: j.tab || info.tab || "input" };
          if (kdSizeCache.size >= KD_SIZE_CAP) kdSizeCache.delete(kdSizeCache.keys().next().value);
          kdSizeCache.set(key, got);
          // 后端会 input→output 兜底，命中的目录也记一份：换个格子问同一个文件不用再跑一趟
          kdSizeCache.set(kdSizeKey({ name: info.name, sub: info.sub, tab: got.tab }), got);
          return got;
        }
      } catch (e) { /* 试下一个前缀 */ }
    }
    kdSizeCache.set(key, { err: Date.now() });
    return null;
  })();
  kdSizeCache.set(key, { p });
  return p;
}

// 对齐分辨率下的输出尺寸：与后端 nodes.py::bucket_size 逐字对齐（官方编码器的取整公式）。
// 注意 round：Python 的 round() 是「四舍六入五取偶」，Math.round 是「.5 一律进位」，
// 1089×4096 @1024 这种正好落在 .5 的比例上两者会差 32px —— 所以自己写一个。
function kdRound(x) {
  const f = Math.floor(x), d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}
function kdBucketSize(w, h, res) {
  if (!(res > 0) || !(w > 0) || !(h > 0)) return [w, h];
  let ratio = w / h, best = null;
  for (let i = 0; i < 6; i++) {
    const bw = Math.max(32, kdRound(Math.sqrt(res * res * ratio) / 32) * 32);
    const bh = Math.max(32, kdRound(Math.sqrt(res * res / ratio) / 32) * 32);
    const nr = bw / bh;
    const err = Math.abs(Math.log(nr / ratio));
    if (!best || err < best[0]) best = [err, [bw, bh]];
    if (Math.abs(nr - ratio) < 1e-9) break;            // 已是不动点
    ratio = nr;
  }
  return best[1];
}

// 尺寸文本：原图像素 +（桶开着且尺寸真会变时）「→ 输出 W×H」。
// 桶开着但尺寸不变就不啰嗦，免得出两条一样的数字。
function kdFillSize(el, w, h, bucket) {
  el.textContent = "";
  const add = (cls, text) => {
    const s = document.createElement("span");
    s.className = cls;
    s.textContent = text;
    el.appendChild(s);
  };
  add("kd-zd", w + " × " + h);
  const b = Math.max(0, Number(bucket) || 0);
  if (b > 0) {
    const out = kdBucketSize(w, h, b);
    if (out[0] !== w || out[1] !== h) {
      add("kd-za", "→");
      add("kd-zl", t("Output"));
      add("kd-zo", out[0] + " × " + out[1]);
    }
  }
}

// ---- 悬浮放大预览（媒体库网格 + 图片加载器面板共用） ----
// 鼠标移到格子上时，在鼠标旁边浮出一张完整大图（contain，不裁切，主色高亮边）+ 一条尺寸。
// 用 dataset 记住当前 url，只在换图时才重设 src —— 否则 mousemove 每动一下都会重新发起请求。
let kdZoomEl = null;
let kdZoomAt = [0, 0];    // 最近一次鼠标位置：图/尺寸晚到时按新高度重贴，别掉出视口
let kdMarquee = false;    // 框选进行中：不弹悬浮层，免得跟选框抢视线
function kdZoomBox() {
  if (kdZoomEl && document.contains(kdZoomEl)) return kdZoomEl;
  const d = document.createElement("div");
  d.className = "kd-zoom";
  const img = document.createElement("img");
  img.addEventListener("load", () => {
    if (kdZoomEl === d && d.style.display !== "none") kdZoomPlace(d, kdZoomAt[0], kdZoomAt[1]);
  });
  d.appendChild(img);
  const cap = document.createElement("div");
  cap.className = "kd-zoomcap";
  cap.style.display = "none";
  // 文件名和尺寸同住一条：名字一行（超长省略）、尺寸一行。格子不再挂原生 title，
  // 否则浏览器自己的提示会摆到这条上面，两块信息互相盖（用户截图里就是那样）。
  const nm = document.createElement("div");
  nm.className = "kd-zname";
  const dim = document.createElement("div");
  dim.className = "kd-zdim";
  cap.append(nm, dim);
  d.appendChild(cap);
  document.body.appendChild(d);
  kdZoomEl = d;
  return d;
}
// 贴位用实测宽高，不再写死 344：窄长条的图本来就矮，加上尺寸条后高度还会再变一次
function kdZoomPlace(d, x, y) {
  const W = d.offsetWidth || 344, H = d.offsetHeight || 344, pad = 16;
  let left = x + pad;
  let top = y + pad;
  if (left + W > window.innerWidth) left = Math.max(8, x - W - pad);
  if (top + H > window.innerHeight) top = Math.max(8, window.innerHeight - H - 8);
  d.style.left = left + "px";
  d.style.top = top + "px";
}
function kdZoomPaintCap(d, info, force) {
  const cap = d.querySelector(".kd-zoomcap");
  if (!cap) return;
  const nm = cap.querySelector(".kd-zname");
  const dim = cap.querySelector(".kd-zdim");
  const bucket = info ? Math.max(0, Number(info.bucket) || 0) : 0;
  const key = info && info.name ? kdSizeKey(info) + "|" + bucket : "";
  // mousemove 每秒来几十次，数字已经在就别重建 DOM
  if (!force && key && d.dataset.size === key && dim && dim.dataset.state === "num") return;
  d.dataset.size = key;
  const name = info && info.name ? String(info.name) : "";
  if (nm) {
    nm.textContent = name;
    nm.style.display = name ? "" : "none";
  }
  const rec = key ? kdSizePeek(info) : null;
  if (dim) {
    dim.textContent = "";
    if (rec) {
      dim.style.display = "";
      dim.dataset.state = "num";
      kdFillSize(dim, rec.w, rec.h, bucket);
    } else {
      // 读不到尺寸（文件没了 / 后端还没这条路由）只收尺寸行，绝不编数字，也不留永远的「…」；
      // 文件名照常显示 —— 格子的原生 title 已经去掉，名字只剩这一处可看。
      const wait = !!key && !kdSizeFailed(info);
      dim.style.display = wait ? "" : "none";
      dim.dataset.state = wait ? "wait" : "off";
      if (wait) dim.textContent = "…";
    }
  }
  cap.style.display = (name || (dim && dim.style.display !== "none")) ? "" : "none";
}
function kdZoomShow(url, x, y, info) {
  const d = kdZoomBox();
  const img = d.firstElementChild;
  if (url) {
    img.style.display = "";
    if (d.dataset.url !== url) {
      img.src = url;
      d.dataset.url = url;
    }
  } else {
    img.style.display = "none";      // 没有图可放时只留信息条（兜底，正常调用都带 url）
  }
  d.style.display = "block";
  kdZoomAt = [x, y];
  kdZoomPaintCap(d, info);
  kdZoomPlace(d, x, y);
}
function kdZoomHide() { if (kdZoomEl) kdZoomEl.style.display = "none"; }
// 尺寸是异步来的：回来时若鼠标还停在同一张图上，就地补上数字并按新高度重贴
function kdSizeWarm(info) {
  const p = kdSizeFetch(info);
  if (!p) return;
  const key = kdSizeKey(info) + "|" + Math.max(0, Number(info.bucket) || 0);
  p.then(() => {
    const d = kdZoomEl;
    if (!d || d.style.display === "none" || d.dataset.size !== key) return;   // 已经移开了
    kdZoomPaintCap(d, info, true);
    kdZoomPlace(d, kdZoomAt[0], kdZoomAt[1]);
  });
}
// url 可以是字符串，也可以是函数（图片加载器的 src 会在 input→output 回退时变化，需要现取）；
// info 同理，给 {name, sub, tab, bucket} 就会在悬浮层里显示原图尺寸，不给就还是纯放大图。
function attachZoom(cell, urlOrFn, infoOrFn) {
  if (!urlOrFn && !infoOrFn) return;
  const getUrl = typeof urlOrFn === "function" ? urlOrFn : () => urlOrFn || "";
  const getInfo = typeof infoOrFn === "function" ? infoOrFn : () => infoOrFn || null;
  const at = (e) => {
    if (kdMarquee) { kdZoomHide(); return; }
    const info = getInfo();
    kdZoomShow(getUrl(), e.clientX, e.clientY, info);
    if (info) kdSizeWarm(info);
  };
  cell.addEventListener("mouseenter", at);
  cell.addEventListener("mousemove", at);
  cell.addEventListener("mouseleave", kdZoomHide);
}

// 统一手势：格子或空白按下 → 移动超阈值 = 框选（相交回调）；未拖动 = 点击（格子回调 / 空白回调）。
// 替代原先「格子上 click + 空白框选」两套逻辑——现在图片上也能直接起框。
function kdGesture(container, getCells, handlers) {
  container.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || e.target.closest("button, input")) return;
    if (handlers.enabled && !handlers.enabled()) return;
    e.preventDefault();                       // 抑制原生图片拖拽与文字选择
    const sx = e.clientX, sy = e.clientY;
    const cellSelector = handlers.cellSelector || ".kd-cell";
    const startCell = e.target.closest(cellSelector);
    const startIdx = startCell ? getCells().indexOf(startCell) : -1;
    const shift = e.shiftKey;
    let dragging = false, box = null;
    const move = (ev) => {
      if (!dragging && Math.abs(ev.clientX - sx) < 5 && Math.abs(ev.clientY - sy) < 5) return;
      dragging = true;
      kdMarquee = true;                 // 框选期间不弹悬浮预览（尺寸浮标也一起收）
      kdZoomHide();
      if (!box) { box = document.createElement("div"); box.className = "kd-marquee"; document.body.appendChild(box); }
      box.style.left = Math.min(sx, ev.clientX) + "px";
      box.style.top = Math.min(sy, ev.clientY) + "px";
      box.style.width = Math.abs(ev.clientX - sx) + "px";
      box.style.height = Math.abs(ev.clientY - sy) + "px";
    };
    const up = (ev) => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      kdMarquee = false;
      if (box) box.remove();
      const cells = getCells();
      if (dragging) {
        const r = { l: Math.min(sx, ev.clientX), t: Math.min(sy, ev.clientY),
                    r: Math.max(sx, ev.clientX), b: Math.max(sy, ev.clientY) };
        const hit = [];
        cells.forEach((cell, i) => {
          const cr = cell.getBoundingClientRect();
          if (cr.left < r.r && cr.right > r.l && cr.top < r.b && cr.bottom > r.t) hit.push(i);
        });
        if (hit.length && handlers.onMarquee) handlers.onMarquee(hit);
        return;
      }
      if (startIdx >= 0 && handlers.onCellTap) handlers.onCellTap(startIdx, shift);
      else if (startIdx < 0 && handlers.onBlankTap) handlers.onBlankTap();
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  });
}

function removeMediaStateInput(node) {
  if (!node || !Array.isArray(node.inputs)) return;
  const index = node.inputs.findIndex((input) => input && input.name === "media_state");
  if (index >= 0) node.removeInput(index);
}

function hideMediaStateInput(node) {
  if (!node) return;
  removeMediaStateInput(node);
  if (node._kdMediaStateInputHidden) return;
  node._kdMediaStateInputHidden = true;
  if (typeof node.configure !== "function") return;
  const configure = node.configure;
  node.configure = function (info) {
    const result = configure.call(this, info);
    removeMediaStateInput(this);
    return result;
  };
}

function hideWidget(w, on) {
  if (!w) return;
  if (on) {
    if (w._kdHidden) {
      w._kdHidden = false;
      if (w._kdType) w.type = w._kdType;
      if (w._kdCompute) w.computeSize = w._kdCompute;
      if (w.inputEl) w.inputEl.style.display = "";
      if (w.element) w.element.style.display = "";
      if ("hidden" in w) w.hidden = false;
    }
    return;
  }
  if (w._kdHidden) return;
  w._kdHidden = true;
  if (!w._kdType) w._kdType = w.type;
  // 关键：光改 computeSize 在新前端（Vue 渲染控件）里藏不住 ——
  // 还得把类型标成 converted-widget，前端就跳过绘制；值仍照常随工作流序列化。
  w.type = "converted-widget";
  if (!w._kdCompute) w._kdCompute = w.computeSize;
  w.computeSize = () => [0, -4];
  if (w.inputEl) w.inputEl.style.display = "none";
  if (w.element) w.element.style.display = "none";
  if ("hidden" in w) w.hidden = true;
  if (!w._kdSerializeSaved) {
    w._kdSerializeSaved = w.serializeValue || null;
    w.serializeValue = async () => w.value;   // 值照常进工作流 / API 图
  }
}

function hookWidget(w, fn) {
  if (!w || w._kdHooked) return;
  w._kdHooked = true;
  const prev = w.callback;
  w.callback = function () {
    const r = typeof prev === "function" ? prev.apply(this, arguments) : undefined;
    setTimeout(fn, 0);
    return r;
  };
}

// ---------------------------------------------------------------- 状态
function readState(node) {
  const w = wOf(node, "media_state");
  let obj = null;
  try {
    obj = JSON.parse(w ? String(w.value == null ? "" : w.value) : "");
  } catch (e) {
    obj = null;
  }
  const list = obj && Array.isArray(obj.images) ? obj.images : [];
  return {
    images: list
      .map((it) => (it && typeof it === "object" ? it : { filename: it }))
      .filter((it) => it && typeof it.filename === "string" && it.filename.trim())
      .slice(0, IMG_SLOTS),
    // 批次 / 选择模式字段：批次循环与选择输出都靠它们驱动，读取入口必须带出来
    batch: !!(obj && obj.batch),
    cursor: (obj && Number(obj.cursor)) || 0,
    select: !!(obj && obj.select),
    picked: (obj && Array.isArray(obj.picked)) ? obj.picked.filter((f) => typeof f === "string") : [],
    // 对齐分辨率（0 = 原尺寸）；旧工作流里叫 max_side，沿用同一个数
    bucket: Math.max(0, Math.min(BUCKET_MAX,
      Math.round(Number((obj && (obj.bucket != null ? obj.bucket : obj.max_side)) || 0)))),
  };
}

function writeState(node, state, quiet) {
  const w = wOf(node, "media_state");
  if (!w) return;
  // batch/cursor/select/picked 必须一起写：批次循环与选择输出都靠它们驱动，
  // 上次就吃过「序列化只写一部分、其余字段被静默丢掉」的亏
  w.value = JSON.stringify({
    images: state.images.map((it) => ({ filename: it.filename })),
    batch: !!state.batch,
    cursor: Math.max(0, Number(state.cursor) || 0),
    select: !!state.select,
    picked: (state.picked || []).filter((f) => typeof f === "string"),
    bucket: Math.max(0, Math.min(BUCKET_MAX, Math.round(Number(state.bucket) || 0))),
  });
  try {
    if (typeof w.callback === "function" && !quiet) w.callback(w.value);
  } catch (e) {
    /* callback 不是必须的 */
  }
  node.setDirtyCanvas(true, true);
  // 批次提交只改 cursor，不触发整面板重绘/媒体事件；正常操作仍即时通知其它面板。
  if (!quiet) {
    try {
      window.dispatchEvent(new CustomEvent("kedou:media-changed", { detail: { nodeId: node.id } }));
    } catch (e) {
      /* ignore */
    }
  }
}

// ---------------------------------------------------------------- 输出槽重建
function linksOf(node, index) {
  const out = node && node.outputs ? node.outputs[index] : null;
  return Array.isArray(out && out.links) ? out.links.slice() : (out && out.link != null ? [out.link] : []);
}

// 删槽/重排后需重指已有连线的起点槽号，否则连线会落到错误的输入槽。
// LiteGraph 用 origin_slot；Vue 图适配器用 originSlot / from_slot / fromSlot，四个都写。
function repointLinks(node) {
  const graph = (node && node.graph) || app.graph;
  if (!graph || !node || !Array.isArray(node.outputs)) return;
  node.outputs.forEach((_out, index) => {
    for (const id of linksOf(node, index)) {
      const link = typeof graph.getLink === "function" ? graph.getLink(id) : graph.links && graph.links[id];
      if (!link) continue;
      link.origin_slot = index;
      if ("originSlot" in link) link.originSlot = index;
      if ("from_slot" in link) link.from_slot = index;
      if ("fromSlot" in link) link.fromSlot = index;
    }
  });
}

function resizeToContent(node) {
  if (!node || typeof node.computeSize !== "function" || typeof node.setSize !== "function") return;
  const measured = node.computeSize();
  if (!Array.isArray(measured) || !Number.isFinite(Number(measured[1]))) return;
  const w = Math.max(300, Number(node.size && node.size[0]) || 0, Number(measured[0]) || 0);
  // **只增不减**：内容比当前矮时保留当前高度。以前无条件按内容高度 setSize，
  // 用户拉大 → 存盘 → 下次加载第一次重绘又缩回去，只能反复拉。
  // 真要缩只有一处：图片被删光时由空态分支明确设回默认高度。
  const h = Math.max(1, Math.ceil(Number(measured[1])), Number(node.size && node.size[1]) || 0);
  if (h > (Number(node.size && node.size[1]) || 0) + 1) node.setSize([w, h]);
}

// 兜底：直接把高度写给卡片。为什么需要它——ComfyUI 不一定把卡片直接放进宿主容器，
// 中间可能隔一层 wrapper，那样 height:100% / flex:1 都会失效，卡片退回内容高度并被居中
// （这就是输出槽一多、上下就留白的原因）。所以这里向上找若干层，取最高的那个祖先高度；
// 祖先高度都不可信时，再按节点高度推算（扣掉标题栏等固定开销），并夹住不让它超出节点。
function fitCard(node, quick) {
  const ui = node && node._kdUI;
  if (!ui || !ui.card) return;
  const card = ui.card;
  const host = card.parentElement;
  if (!host) return;
  // 拖拽节点边缘缩放不会触发 renderPanel —— 用 ResizeObserver 盯住容器，
  // 容器一变（拉大/缩小）就走 quick 模式实时跟随，卡片才能一直铺满。
  if (!node.__kdRO && typeof ResizeObserver === "function") {
    node.__kdRO = new ResizeObserver(function () { fitCard(node, true); });
    node.__kdRO.observe(host);
  }
  // 两条硬知识（都是实测教训）：
  // ① node.size[1] 是画布坐标，DOM 容器是 CSS 像素，两套坐标系不能互相换算，高度只能实测；
  // ② 卡片高度会被计入节点尺寸 —— 撑高卡片 → 节点变高 → 容器变高 → 卡片再变高是正反馈，
  //    所以「容器高 ≈ 上次设置的卡片高 + off」就是平衡态，此时必须停手，否则节点会自己长个不停。
  let contentH = Number(node.__kdContentH || 0);
  if (!quick) {
    // 完整测量（图片增删/连线变化时）：清掉拉伸回到内容布局，量真实的偏移与内容高度
    if (host.style.height) host.style.height = "";
    if (card.style.height) card.style.height = "";
    node.__kdOff = card.offsetTop;         // 卡片起始位置 = 输出槽区结束处
    contentH = card.scrollHeight;
    node.__kdContentH = contentH;
  }
  const off = Number(node.__kdOff || 0);
  const hostH = host.clientHeight;
  const prev = Number(node.__kdFitH || 0);
  if (prev && Math.abs(hostH - (prev + off)) < 12) return;   // 平衡态，动它只会爬升
  const target = hostH - off - 6;          // 从槽位区结束处一路撑到容器底部
  if (target > contentH + 20 && target > 150) {
    card.style.height = target + "px";
    node.__kdFitH = target;
  } else if (prev) {
    // 内容已经够高（图片多到自然占满）—— 去掉拉伸，让卡片回自然高度
    card.style.height = "";
    delete node.__kdFitH;
  }
}

function syncOutputs(node) {
  if (!node.outputs) node.outputs = [];
  // 槽数 = 实际会出图的张数（选择模式 = picked；批次模式固定 1 张；至少 1 个），
  // 但**已连线的槽一律保留**：连线是用户的接线资产，不能因为临时删图就断掉。
  // 空槽真正执行时由后端钩子剔除（/prompt 入口），下游不会收到 None，
  // 所以保留连线既不用重连，也不会再打挂 Batch Images。
  const state = readState(node);
  // 选择模式**已经选了**几张 = 这次真要输出的张数，必须有对应槽位（选 5 张就得有 5 个口）。
  // 非选择模式、或选了但还没点任何图时不预铺 —— 否则面板里几十张图会一次性铺出几十个
  // 空槽，用户看到的就是「刚打开多出来一堆」，点一下又缩回去。
  // picked 里可能残留已删掉的文件名（删图时同步清理了，但旧工作流/外部写入不一定），
  // 所以按 effectiveImages 过滤后的真实张数算，否则会照着一堆死名字多铺空槽。
  const effList = effectiveImages(state);
  const pickedN = (state.select && (state.picked || []).length) ? effList.length : 0;
  let hi = -1;
  node.outputs.forEach((o, i) => {
    if (linksOf(node, i).length) hi = i;   // .links 之外也认旧版/适配器的 .link
  });
  // 槽数 = 已连线数 + 1（永远给下一个留位，连一个才长一个），选图后至少铺到选中张数。
  // 注意这里**不用图片总数**：面板有 24 张图但只连了 16 个口时，槽数就是 17，
  // 而不是 25 —— 否则每次打开工作流槽数都会「长」回图片数。
  let n = Math.max(1, Math.min(IMG_SLOTS, Math.max(hi + 2, pickedN)));
  // 工作流配置期间连线/控件可能还没恢复：只增不删，等下一次同步再收槽。
  if (node.__kdGrowOnly || app.configuringGraph) n = Math.max(n, node.outputs.length);
  let changed = false;
  while (node.outputs.length > n) {
    const idx = node.outputs.length - 1;
    // 正常不会删到有连线的槽（n 已覆盖最高连线）；适配器若漏报连线，先断开更安全。
    try {
      if (typeof node.disconnectOutput === "function" && linksOf(node, idx).length) {
        node.disconnectOutput(idx);
      }
    } catch (_) { /* 删槽入口还会再处理 */ }
    try {
      if (typeof node.removeOutput === "function") node.removeOutput(idx);
      else node.outputs.pop();
    } catch (_) {
      node.outputs.pop();   // 极端适配器下保住渲染，不让一次收槽把整个面板打断
    }
    changed = true;
  }
  while (node.outputs.length < n) {
    const i = node.outputs.length + 1;
    if (typeof node.addOutput === "function") node.addOutput("image_" + i, "IMAGE");
    else node.outputs.push({ name: "image_" + i, type: "IMAGE", links: [] });
    changed = true;
  }
  node.outputs.forEach((o, i) => {
    const label = t("Image {i}", { i: i + 1 });
    if (o.name !== "image_" + (i + 1)) o.name = "image_" + (i + 1);
    o.type = "IMAGE";
    o.display_name = label;
    if ("label" in o) o.label = label;
  });
  if (changed) repointLinks(node);
  return changed;
}

// ---------------------------------------------------------------- 放大预览
function openBig(name, sub, bucket) {
  const ov = document.createElement("div");
  ov.className = "kd-big";
  const img = document.createElement("img");
  const cap = document.createElement("div");
  cap.className = "kd-bigcap";
  cap.textContent = (sub ? sub + "/" : "") + name;
  const dim = document.createElement("div");
  dim.className = "kd-bigdim";
  dim.style.display = "none";
  cap.appendChild(dim);
  // 这里放的就是原图，naturalWidth/Height 本身即答案，不用再问后端一趟。
  // Chrome 的 natural* 已按 EXIF 方向换算过，与 /ps/imgsize 给的宽高一致。
  img.addEventListener("load", () => {
    if (!img.naturalWidth || !img.naturalHeight) return;
    dim.style.display = "";
    kdFillSize(dim, img.naturalWidth, img.naturalHeight, bucket);
  });
  let tried = false;
  img.onerror = () => {
    if (tried) {
      img.alt = t("Could not load this image");
      return;
    }
    tried = true;
    img.src = viewUrl(name, sub).replace("type=input", "type=output");
  };
  img.src = viewUrl(name, sub);
  ov.append(img, cap);

  function close() {
    ov.remove();
    document.removeEventListener("keydown", onKey, true);
  }
  function onKey(e) {
    if (e.key === "Escape") close();
  }
  ov.onclick = close;
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(ov);
}

// ---------------------------------------------------------------- 媒体库弹窗（走桥接 /ps/media）
async function fetchLibrary(kind, q, tab) {
  const qs = new URLSearchParams({ type: kind, tab: tab || "all", q: q || "" }).toString();
  for (const p of ["/ps/media?", "/api/ps/media?"]) {
    try {
      const r = await fetch(p + qs);
      if (!r.ok) continue;
      const j = await r.json();
      if (j && j.ok) return j.items || [];
    } catch (e) {
      /* 试下一个前缀 */
    }
  }
  return null;
}

// 选择身份必须带 tab：input/output 允许同名、同子目录，旧 data-kd-key 仍只保留路径供兼容。
function mediaKey(it) {
  const path = (it.subfolder ? it.subfolder + "/" : "") + it.name;
  return String(it.tab || "all") + "|" + path;
}

// output 先由桥接复制/映射为 input 文件名，再交给加载器，避免同名时又读回 input 的旧图。
async function pickMedia(it) {
  if (it.tab !== "output") return { ok: true, filename: (it.subfolder ? it.subfolder + "/" : "") + it.name };
  const body = JSON.stringify({ name: it.name, subfolder: it.subfolder || "", tab: it.tab });
  for (const p of ["/ps/media/pick", "/api/ps/media/pick"]) {
    try {
      const r = await fetch(p, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      if (r.status === 404) continue;
      const j = await r.json().catch(() => null);
      if (r.ok && j && j.ok && j.filename) return { filename: j.filename };
      return { ok: false, error: (j && j.error) || ("HTTP " + r.status) };
    } catch (e) {
      if (p === "/api/ps/media/pick") return { ok: false, error: e.message };
    }
  }
  return { ok: false, error: t("Picking needs one ComfyUI restart (bridge route not registered yet).") };
}

// 轻提示（删除成功/失败等一次性反馈）。单例，2.4s 自动收；不挡鼠标。
let kdToastEl = null, kdToastTimer = null;
function kdToast(msg, isErr) {
  ensureCss();
  if (!kdToastEl || !document.contains(kdToastEl)) {
    kdToastEl = document.createElement("div");
    kdToastEl.className = "kd-toast";
    document.body.appendChild(kdToastEl);
  }
  kdToastEl.textContent = msg;
  kdToastEl.classList.toggle("kd-err", !!isErr);
  kdToastEl.classList.add("kd-show");
  clearTimeout(kdToastTimer);
  kdToastTimer = setTimeout(() => kdToastEl.classList.remove("kd-show"), 2400);
}

// 媒体库删除：POST /ps/media/delete（后端移进回收站，不真删）。
// 两个前缀都 404 = 后端还没注册这条路由（没重启过），给明确提示而不是笼统的「失败」。
async function deleteMedia(it) {
  const body = JSON.stringify({ name: it.name, subfolder: it.subfolder || "", tab: it.tab });
  for (const p of ["/ps/media/delete", "/api/ps/media/delete"]) {
    try {
      const r = await fetch(p, { method: "POST", headers: { "Content-Type": "application/json" }, body });
      if (r.status === 404) continue;
      const j = await r.json().catch(() => null);
      if (j) return j;
    } catch (e) { /* 试下一个前缀 */ }
  }
  return { ok: false, error: t("Deleting needs one ComfyUI restart (bridge route not registered yet).") };
}

function openLibrary(onPick) {
  ensureCss();   // 样式原本只在节点面板 build() 里注入；从这里单独打开时也得有，否则整个弹窗是裸的
  const picked = new Map();
  const prepared = new Map();
  const ov = document.createElement("div");
  ov.className = "kd-lib";
  const win = document.createElement("div");
  win.className = "kd-libwin";
  const top = document.createElement("div");
  top.className = "kd-libtop";
  top.innerHTML = '<b>' + t("Media library") + '</b>';
  // 分类：全部 / 已导入（input 目录）/ 已生成（output 目录）
  let curTab = "all";
  const tabBar = document.createElement("div");
  tabBar.className = "kd-seg";
  [["all", t("All")], ["input", t("Imported")], ["output", t("Generated")]].forEach(([v, label]) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "kd-segbtn" + (v === curTab ? " on" : "");
    b.textContent = label;
    b.onclick = () => {
      curTab = v;
      tabBar.querySelectorAll(".kd-segbtn").forEach((x) => x.classList.toggle("on", x === b));
      render();
    };
    tabBar.appendChild(b);
  });
  top.appendChild(tabBar);
  const search = document.createElement("input");
  search.placeholder = t("Search file name…");
  top.appendChild(search);
  const body = document.createElement("div");
  body.className = "kd-libbody";
  const foot = document.createElement("div");
  foot.className = "kd-libfoot";
  const cancelBtn = document.createElement("button");
  cancelBtn.className = "kd-btn";
  cancelBtn.textContent = t("Cancel");
  cancelBtn.style.marginLeft = "auto";
  const tip = document.createElement("i");
  const okBtn = document.createElement("button");
  okBtn.className = "kd-btn kd-p";
  foot.append(cancelBtn, tip, okBtn);
  win.append(top, body, foot);
  ov.appendChild(win);
  ov.onclick = (e) => { if (e.target === ov) close(); };
  document.body.appendChild(ov);

  function close() { renderSeq++; closeMenu(); ov.remove(); }
  cancelBtn.onclick = close;
  okBtn.onclick = async () => {
    if (okBtn.__kdPicking) return;
    const list = [...picked.values()];   // 转换期间锁定本次选择结果，避免 UI 改动混进这一批
    if (!list.length) return;
    okBtn.__kdPicking = true;
    okBtn.disabled = true;
    try {
      const converted = [];
      for (const it of list) {
        const key = mediaKey(it);
        let item = prepared.get(key);
        if (!item) {
          item = await pickMedia(it);
          if (!item.ok && item.error) {
            kdToast(serverError(item.error) || t("Could not prepare the selected media"), true);
            return;                     // 失败时选择器保持打开，已选项不会丢
          }
          prepared.set(key, item);
        }
        converted.push({ filename: item.filename });
      }
      if (!ov.isConnected) return;   // 转换期间用户取消：不回调，也不把选择强加给节点
      close();
      onPick(converted);
    } finally {
      okBtn.__kdPicking = false;
      syncFoot();
    }
  };
  // 防抖 300ms：否则每敲一个字符都重新请求后端并重建整个网格（400 张缩略图重来一遍）
  let searchTimer = null;
  search.oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(render, 300);
  };

  function syncFoot() {
    tip.textContent = picked.size ? t("Selected {n} items", { n: picked.size }) : "";
    okBtn.textContent = picked.size ? t("Add {n}", { n: picked.size }) : t("Add");
    okBtn.disabled = !picked.size;
  }

  // 分批渲染：一次只画 80 格（400 格即便都是缩略图，首屏也要等十几秒），
  // 滚到底部再增量追加 —— 追加而不是重建，已渲染的格子不会重新加载图片。
  const BATCH = 80;
  let curItems = [], shown = 0, gridEl = null;
  let renderSeq = 0;    // 搜索请求序号：晚到的旧响应直接丢掉
  let anchorIdx = -1;   // Shift 范围多选的锚点（上一次点击的格子序号）

  // 批量重画选中描边：点击单格只动一处，Shift/框选会改一整片，统一刷一遍
  function updateOutlines() {
    if (!gridEl) return;
    gridEl.querySelectorAll(".kd-cell").forEach((c) => {
      c.style.outline = picked.has(c.dataset.kdPickKey) ? "2px solid var(--p-primary-color,#4a7dff)" : "none";
    });
  }


  // 统一手势：图片上按下直接可拖框；未拖动的点击 = 单格切换；Shift+点击 = 范围；
  // 点击空白 = 清空全部选择（替代「一张张点掉」）
  kdGesture(body, () => gridEl ? Array.from(gridEl.querySelectorAll(".kd-cell")) : [], {
    onCellTap(idx, shift) {
      if (shift && anchorIdx >= 0) {
        const lo = Math.min(anchorIdx, idx), hi = Math.max(anchorIdx, idx);
        for (let k = lo; k <= hi; k++) {
          const it2 = curItems[k];
          if (!it2) continue;
          const kk = mediaKey(it2);
          if (!picked.has(kk)) picked.set(kk, { ...it2 });
        }
      } else {
        const it2 = curItems[idx];
        if (!it2) return;
        const kk = mediaKey(it2);
        if (picked.has(kk)) picked.delete(kk);
        else picked.set(kk, { ...it2 });
      }
      anchorIdx = idx;
      updateOutlines();
      syncFoot();
    },
    onBlankTap() {
      if (!picked.size) return;
      picked.clear();
      updateOutlines();
      syncFoot();
    },
    onMarquee(idxs) {
      for (const i of idxs) {
        const it = curItems[i];
        if (!it) continue;
        const kk = mediaKey(it);
        if (picked.has(kk)) picked.delete(kk);
        else picked.set(kk, { ...it });
      }
      anchorIdx = -1;
      updateOutlines();
      syncFoot();
    },
  });

  // ---- 右键菜单：删除。两步确认，与顶栏「清除」同口径：先变红「确认删除？」，2.5s 内再点才执行 ----
  let menuEl = null, menuOff = null;
  function closeMenu(expected) {
    if (expected && menuEl !== expected) return;   // 旧删除回调不能关掉等待期间新开的菜单
    if (menuEl) { menuEl.remove(); menuEl = null; }
    if (menuOff) { menuOff(); menuOff = null; }
  }
  function openCellMenu(e, it) {
    closeMenu();
    kdZoomHide();                       // 悬浮预览别盖在菜单上
    const m = document.createElement("div");
    m.className = "kd-menu";
    const del = document.createElement("button");
    del.type = "button";
    del.textContent = t("Delete");
    del.title = t("Moves the file to user/default/kedou_trash (not erased); it can be restored.");
    let armedAt = 0, timer = null;
    del.onclick = async (ev) => {
      ev.stopPropagation();
      if (!armedAt || Date.now() - armedAt > 2500) {
        armedAt = Date.now();
        del.textContent = t("Confirm delete?");
        del.classList.add("kd-armed");
        clearTimeout(timer);
        timer = setTimeout(() => {
          armedAt = 0;
          del.textContent = t("Delete");
          del.classList.remove("kd-armed");
        }, 2500);
        return;
      }
      clearTimeout(timer);
      del.disabled = true;
      // 捕获发起请求时的视图身份；搜索/切 tab/新一轮渲染后，旧回调不得改新列表。
      const seq = renderSeq, items = curItems, grid = gridEl, tab = curTab;
      const res = await deleteMedia(it);
      closeMenu(m);                    // 只收自己创建的菜单
      if (res && res.ok) {
        if (seq !== renderSeq || items !== curItems || grid !== gridEl || tab !== curTab || !ov.isConnected) return;
        const key = mediaKey(it);
        picked.delete(key);
        curItems = items.filter((x) => x !== it);
        shown = Math.max(0, shown - 1);
        const esc = window.CSS && CSS.escape ? CSS.escape(key) : key.replace(/["\\]/g, "\\$&");
        const cell = gridEl && gridEl.querySelector('.kd-cell[data-kd-pick-key="' + esc + '"]');
        if (cell) cell.remove();
        if (!curItems.length) {
          gridEl = null;
          body.innerHTML = "";
          body.textContent = t("No matching images.");
          body.style.color = "var(--descrip-text,#9a9aa6)";
        }
        updateOutlines();
        syncFoot();
        kdToast(t("Deleted {name} (moved to trash, restorable).", { name: it.name }));
      } else {
        kdToast(serverError((res && res.error) || "") || t("Delete failed"), true);
      }
    };
    m.appendChild(del);
    document.body.appendChild(m);
    const W = m.offsetWidth, H = m.offsetHeight;
    let left = e.clientX, top = e.clientY;
    if (left + W > window.innerWidth - 8) left = window.innerWidth - W - 8;
    if (top + H > window.innerHeight - 8) top = window.innerHeight - H - 8;
    m.style.left = Math.max(8, left) + "px";
    m.style.top = Math.max(8, top) + "px";
    menuEl = m;
    const away = (ev) => { if (!m.contains(ev.target)) closeMenu(); };
    const onKey = (ev) => { if (ev.key === "Escape") closeMenu(); };
    const onScroll = () => closeMenu();
    document.addEventListener("mousedown", away, true);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("scroll", onScroll, true);
    menuOff = () => {
      document.removeEventListener("mousedown", away, true);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("scroll", onScroll, true);
    };
  }

  function mkCell(it, idx) {
    const key = (it.subfolder ? it.subfolder + "/" : "") + it.name;
    const pickKey = mediaKey(it);
    const cell = document.createElement("div");
    cell.className = "kd-cell";
    cell.dataset.kdKey = key;          // 保留旧选择器（如 wide.png）兼容现有测试
    cell.dataset.kdPickKey = pickKey;  // 实际选择身份带 tab，杜绝 input/output 同名冲突
    cell.style.outline = picked.has(pickKey) ? "2px solid var(--p-primary-color,#4a7dff)" : "none";
    const src = thumbUrl(it.name, it.subfolder, 256, it.tab, "raw");
    const img = document.createElement("img");
    img.loading = "lazy";
    img.draggable = false;                  // 禁原生图片拖拽（拖出去没意义还干扰框选）
    img.src = src;
    img.onerror = () => { img.style.visibility = "hidden"; };
    cell.appendChild(img);
    const no = document.createElement("span");
    no.className = "kd-no";
    no.textContent = it.name;
    cell.appendChild(no);
    // 悬浮层是 344px 见方，格子只有 ~100px：两者不能共用一张图，否则悬浮必糊
    attachZoom(cell, thumbUrl(it.name, it.subfolder, 512, it.tab, "raw"),
               { name: it.name, sub: it.subfolder, tab: it.tab });
    // 右键 = 删除菜单（两步确认）。左键手势不受影响：kdGesture 只认 button 0。
    cell.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openCellMenu(ev, it);
    });
    // 点击逻辑统一由 kdGesture 手势接管（tap 切换/Shift 范围），这里不再挂 onclick
    return cell;
  }

  function appendBatch() {
    if (!gridEl) return;
    const next = curItems.slice(shown, shown + BATCH);
    let k = shown;
    for (const it of next) gridEl.appendChild(mkCell(it, k++));
    shown = k;
  }

  function render() {
    const seq = ++renderSeq;           // 搜索防抖后仍可能乱序返回，只认最后一次
    kdZoomHide();
    syncFoot();
    body.style.color = "";
    body.textContent = t("Loading…");
    body.onscroll = null;
    fetchLibrary("image", search.value, curTab).then((items) => {
      if (seq !== renderSeq) return;   // 过期响应：别把旧结果盖到新搜索上
      body.innerHTML = "";
      curItems = []; shown = 0; gridEl = null; anchorIdx = -1;
      if (items === null) {
        body.textContent = t("Bridge plugin not loaded: restart ComfyUI once (/ps/media unavailable).");
        body.style.color = "var(--descrip-text,#9a9aa6)";
        return;
      }
      if (!items.length) {
        body.textContent = t("No matching images.");
        body.style.color = "var(--descrip-text,#9a9aa6)";
        return;
      }
      curItems = items; shown = 0; anchorIdx = -1;
      gridEl = document.createElement("div");
      gridEl.className = "kd-grid";
      body.appendChild(gridEl);
      appendBatch();          // 先渲染第一批，剩下的滚动到底再追加
      body.onscroll = () => {
        if (shown >= curItems.length) return;
        if (body.scrollTop + body.clientHeight >= body.scrollHeight - 140) appendBatch();
      };
    });
  }
  render();
}

async function uploadFiles(files) {
  const added = [];
  let failed = 0;
  for (const f of files) {
    const low = String(f.name).toLowerCase();
    if (!IMG_EXTS.some((e) => low.endsWith(e))) continue;
    const fd = new FormData();
    fd.append("image", f);
    fd.append("overwrite", "true");
    let ok = false;
    for (const p of ["/upload/image", "/api/upload/image"]) {
      try {
        const r = await fetch(p, { method: "POST", body: fd });
        if (!r.ok) continue;
        const j = await r.json();
        if (j && j.name) {
          added.push({ filename: (j.subfolder ? j.subfolder + "/" : "") + j.name });
          ok = true;
          break;
        }
      } catch (e) {
        /* 试下一个前缀 */
      }
    }
    if (!ok) failed += 1;
  }
  return { added, failed };
}

// ---------------------------------------------------------------- 面板
function renderPanel(node) {
  const ui = node._kdUI;
  if (!ui || node.__kdBatchRun) return;   // 批次排队期间保持冻结视图，结束后再按最终状态重绘
  const state = readState(node);
  // 内容指纹：只有「图片列表 / 选择模式」变了才需要重建 DOM。
  // 单纯改 picked（点选一张图）绝不该重建 —— 否则每格 <img> 都要重新创建、重新解码，
  // 滚动位置还会归零，看起来就像整块面板被刷新了一遍。
  // 这个短路是必须的：writeState 里的 w.callback() 会被 hookWidget 再排一次
  // renderPanel（setTimeout 0），不挡住就是「点一次图、整块重建两遍」。
  // 指纹要带上语言：切语言时 onLocaleChange 会调 renderPanel，若指纹只看图片和 select，
  // 空面板时就会走短路分支直接返回，「No images yet…」永远停在旧语言。
  const sig = JSON.stringify([state.images.map((it) => it.filename), !!state.select, locale()]);
  const sameShape = node.__kdSig === sig && Array.isArray(node.__kdCells);
  // 记住「这个节点手里确实有图」：只有这种情况下的空态才该收高度（用户把图删光了）。
  // 新建 / 加载一个空加载器也走空态分支，跟着收就会把默认高度或存下来的高度压掉。
  if (state.images.length) node.__kdHadImages = true;
  kdZoomHide();        // 重绘会销毁当前格子的 mouseleave 宿主，悬浮层必须一起收掉
  const changed = syncOutputs(node);   // 输出槽按实际张数增长；已连线的槽保留，空槽由后端在运行时剔除
  ui.count.textContent = String(state.images.length);
  // 两个开关与按钮的状态跟随（赋值 checked 不会触发 onchange，安全）
  if (ui.swBatchCb) ui.swBatchCb.checked = !!state.batch;
  if (ui.swSelCb) ui.swSelCb.checked = !!state.select;
  try { if (ensureLimitBar(node)) node.__kdLimitDone = true; } catch (_) { /* 底栏还没挂好时看门狗会补 */ }
  const effN = effectiveImages(state).length;
  if (ui.runBtn) {
    ui.runBtn.style.display = state.batch ? "" : "none";
    ui.runBtn.textContent = t("▶ Run {n}", { n: effN });
    ui.runBtn.disabled = !effN;
  }
  if (sameShape) {
    // 结构没变：只刷徽标 / 描边 / 按钮，DOM 一个都不动
    paintPicked(node);
    if (changed) setTimeout(() => { resizeToContent(node); fitCard(node); }, 0);
    return;
  }
  node.__kdSig = sig;
  // 全量重建前记住滚动位置：否则图片一多，任何一次重绘（删图 / 上传 / 切开关）
  // 都会把面板弹回顶部，看起来就像「整个刷新了一下」。
  const keepScroll = ui.body.scrollTop || 0;
  ui.body.innerHTML = "";

  const sec = document.createElement("div");
  sec.className = "kd-sec";

  if (!state.images.length) {
    const d = document.createElement("div");
    d.className = "kd-empty";
    d.textContent = t("No images yet — use \"Upload image\" or \"From library\" to add.");
    sec.appendChild(d);
    ui.body.appendChild(sec);
    node.__kdCells = [];   // 清空引用，别让 paintPicked 摸到已销毁的旧格子
    // 只有「刚把图删光」才回到默认高度（否则下方留一大片空白）；
    // 新建 / 加载工作流也走这里，但那不是删除动作，不能把默认/存下来的高度吃掉。
    if (node.__kdHadImages) {
      node.__kdHadImages = false;
      try { node.setSize([Math.max(300, Number(node.size[0]) || 0), KD_DEFAULT_H]); } catch (e) { /* ignore */ }
    }
    fitCard(node);
    setTimeout(() => { resizeToContent(node); fitCard(node); }, 0);
    return;
  }

  const grid = document.createElement("div");
  grid.className = "kd-grid";
  // 选择模式：点击 = 按顺序选中/取消（选中顺序即输出顺序），不放大预览；
  // 普通模式：点击 = 放大预览，hover 跟随。
  const selMode = !!state.select;
  const pickOrder = {};
  (state.picked || []).forEach((f, idx) => { if (!(f in pickOrder)) pickOrder[f] = idx + 1; });
  const cellRecs = [];   // 选择模式：{cell, no} 供 paintPicked 局部刷新用，避免整面板重建
  state.images.forEach((it, i) => {
    const cell = document.createElement("div");
    cell.className = "kd-cell";
    // 不挂原生 title：浏览器自己的文件名提示会摆在悬浮层上面，把尺寸盖住。
    // 文件名并进悬浮层的信息条（kd-zname），这里只留 aria-label 给读屏。
    cell.setAttribute("aria-label", it.filename);
    const img = document.createElement("img");
    img.loading = "lazy";
    img.draggable = false;                  // 禁原生拖拽：拖图片出去会在画布创建官方 LoadImage 节点，没用还干扰
    // 先按 input 找，找不到再退到 output；悬浮预览要跟着用最终那个地址
    const fn = baseName(it.filename), sd = subOf(it.filename);
    let tab = "input";
    const cellSrc = () => thumbUrl(fn, sd, 256, tab, "raw");
    img.onerror = () => {
      if (tab === "output") {
        img.style.visibility = "hidden";
        return;
      }
      tab = "output";
      img.src = cellSrc();
    };
    img.src = cellSrc();
    cell.appendChild(img);
    // 悬浮预览两种模式一致：放大图 + 文件名/尺寸信息条。选择模式只是把「点击」留给选中
    // （kdGesture 接管），悬浮层 pointer-events:none，不挡点击也不挡框选（框选期间会收起）。
    // bucket 每次现取：改对齐分辨率只写状态、不重绘面板，缓存下来就会显示旧的输出尺寸。
    const sizeInfo = () => ({ name: fn, sub: sd, tab, bucket: readState(node).bucket });
    attachZoom(cell, () => thumbUrl(fn, sd, 512, tab, "raw"), sizeInfo);
    // 序号：普通模式 = 面板顺序；选择模式下选中的显示选择顺序号（主色徽标），未选中的变暗
    const pk = selMode ? (pickOrder[it.filename] || 0) : 0;
    const no = document.createElement("span");
    no.className = "kd-no";
    no.textContent = selMode && pk ? String(pk) : String(i + 1);
    if (selMode) {
      no.style.background = pk ? "var(--p-primary-color,#4a7dff)" : "";
      no.style.opacity = pk ? "" : ".35";
    }
    cell.appendChild(no);
    const x = document.createElement("button");
    x.type = "button";
    x.className = "kd-x";
    x.textContent = "×";
    x.onclick = (e) => {
      e.stopPropagation();
      if (node.__kdBatchRun) return;
      const st2 = readState(node);
      st2.images.splice(i, 1);
      if (st2.picked) st2.picked = st2.picked.filter((f) => f !== it.filename);   // 同步清理选择集
      writeState(node, st2);
      renderPanel(node);
    };
    cell.appendChild(x);
    if (selMode) {
      cell.classList.toggle("kd-picked", !!pk);
      // 选择模式的点击统一由 kdGesture 接管（支持 Shift 范围 / 框选 / 点空白清空）。
      // 这里**不再**单独挂 onclick —— 两套逻辑并存时一次点击会被 toggle 两回，
      // 而且每回都走 renderPanel 全量重建，这正是「点一张图整块闪一下」的来源。
      cellRecs.push({ cell, no });
    } else {
      cell.onclick = () => openBig(fn, sd, readState(node).bucket);
    }
    grid.appendChild(cell);
  });
  sec.appendChild(grid);
  ui.body.appendChild(sec);
  node.__kdCells = cellRecs;   // 点选走局部刷新，靠这份引用找格子（非选择模式为空数组）
  // 先把卡片顶满，再算节点高度，最后再顶一次（节点高度变了，容器高度也跟着变）
  fitCard(node);
  setTimeout(() => {
    resizeToContent(node); fitCard(node);
    if (keepScroll) ui.body.scrollTop = keepScroll;   // 布局定稳后再还原，否则会被 clamp
  }, 0);
}

// 点选后的局部刷新：只改序号徽标 / 选中描边 / 运行按钮，**绝不重建 DOM**。
// 走全量重建的话每格 <img> 都会重新创建、重新解码，滚动位置还会归零 ——
// 那就是「点一张图整块闪一下」的真正原因。媒体库弹窗一直是这么做的，面板这边之前漏了。
function paintPicked(node) {
  const ui = node && node._kdUI;
  const recs = node && node.__kdCells;
  if (!ui || !Array.isArray(recs) || !recs.length) return;
  const state = readState(node);
  const pickOrder = {};
  (state.picked || []).forEach((f, idx) => { if (!(f in pickOrder)) pickOrder[f] = idx + 1; });
  recs.forEach((rec, i) => {
    const it = state.images[i];
    if (!rec || !rec.cell || !rec.no || !it) return;
    const pk = pickOrder[it.filename] || 0;
    rec.cell.classList.toggle("kd-picked", !!pk);
    rec.no.textContent = pk ? String(pk) : String(i + 1);
    rec.no.style.background = pk ? "var(--p-primary-color,#4a7dff)" : "";
    rec.no.style.opacity = pk ? "" : ".35";
  });
  const effN = effectiveImages(state).length;
  if (ui.runBtn) {
    ui.runBtn.textContent = t("▶ Run {n}", { n: effN });
    ui.runBtn.disabled = !effN;
  }
}

// 一次点选的收尾：renderPanel 会按内容指纹自动短路成局部刷新，
// 所以这里不用再单独维护一条「只刷局部」的路径 —— 单一入口不容易走岔。
function afterPick(node) {
  renderPanel(node);
}

async function uploadFilesWrapper(node, files) {
  if (node.__kdBatchRun) { kdToast(t("A batch is already being queued"), true); return; }
  uiSetBusy(node, true);
  let res;
  try {
    res = await uploadFiles(files);
  } finally {
    uiSetBusy(node, false);
  }
  const { added, failed } = res || { added: [], failed: 0 };
  const state = readState(node);
  const have = new Set(state.images.map((it) => it.filename));
  for (const it of added) {
    // overwrite=true 下重传同名文件很常见；后端按文件名去重，
    // 面板这里不去重就会出现“面板 N 张、实际输出 M 张”的槽位错位。
    if (have.has(it.filename)) continue;
    have.add(it.filename);
    state.images.push(it);
  }
  state.images = state.images.slice(0, IMG_SLOTS);
  writeState(node, state);
  renderPanel(node);
  if (failed) kpToast(t("Upload failed: {n} file(s)", { n: failed }), true);
}

// 当前「生效」的图片列表：选择模式开且有选中 → 选中的（按选择顺序）；否则全部照片。
// 批次循环的次数、输出槽的启用数都以它为准。
function effectiveImages(state) {
  if (state.select && state.picked && state.picked.length) {
    const map = {};
    state.images.forEach((it) => { map[it.filename] = it; });
    const list = state.picked.filter((f) => map[f]).map((f) => map[f]);
    if (list.length) return list;
  }
  return state.images;
}

function uiSetBusy(node, busy) {
  const ui = node._kdUI;
  if (!ui) return;
  if (ui.upBtn) {
    ui.upBtn.disabled = busy;
    ui.upBtn.textContent = busy ? t("Uploading…") : t("Upload image");
  }
  if (ui.libBtn) ui.libBtn.disabled = busy;
  if (ui.runBtn) {
    const st = readState(node);
    ui.runBtn.disabled = !!busy || !(st.images || []).length;
  }
}

function nodeOnCanvas(node) {
  const local = node && node.graph;
  const graph = local && (Array.isArray(local._nodes) || typeof local.getNodeById === "function") ? local : app.graph;
  if (!graph || !node) return false;
  if (Array.isArray(graph._nodes)) return graph._nodes.indexOf(node) !== -1;
  return typeof graph.getNodeById === "function" && graph.getNodeById(node.id) === node;
}

async function settleQueueSubmission(node, token, result) {
  if (result !== false) return;
  // ComfyUI 1.55 的 false 表示已放进 app.queueItems，但当前 submission processor 正忙。
  // 必须等它真正把这一轮 graphToPrompt 读完，才能推进下一张的 cursor。
  if (typeof app.processingQueue !== "boolean") {
    throw new Error(t("ComfyUI rejected the batch submission"));
  }
  const deadline = Date.now() + 60000;
  while (app.processingQueue) {
    if (token.cancelled || !nodeOnCanvas(node)) throw new Error(t("The image node was removed; batch stopped"));
    if (Date.now() >= deadline) throw new Error(t("Timed out waiting for ComfyUI to finish queue submission"));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  // false 已表示本次进入 ComfyUI 内部队列；lastNodeErrors 是全局运行状态，不能据此判本次成败。
}

function lockBatchUI(node, token) {
  const ui = node && node._kdUI;
  const controls = ui && [ui.libBtn, ui.setsBtn, ui.clearBtn, ui.upBtn, ui.fileEl,
    ui.runBtn, ui.swBatchCb, ui.swSelCb];
  // 少一个关键控件就不能证明交互已锁住；此时绝不开始提交。
  if (!ui || !ui.body || !ui.card || controls.some((el) => !el)) return false;
  const canInert = "inert" in ui.body;
  if (!canInert && !(window.CSS && CSS.supports && CSS.supports("pointer-events", "none"))) return false;
  const saved = controls.map((el) => ({ el, disabled: !!el.disabled }));
  controls.forEach((el) => { el.disabled = true; });
  if (canInert) ui.body.inert = true;
  ui.card.classList.add("kd-batch-lock");
  if (bucketMenu && bucketMenu.node === node) closeBucketMenu();
  token.restore = () => {
    saved.forEach(({ el, disabled }) => { el.disabled = disabled; });
    if (canInert) ui.body.inert = false;
    ui.card.classList.remove("kd-batch-lock");
  };
  return true;
}

// 批次运行：提交前冻结生效图片、选择模式与 picked；每轮只从该快照取 cursor。
// 排队期间锁住面板交互，并在每次 await 后复核节点/状态，绝不静默覆盖用户的额外操作。
async function runBatch(node) {
  if (node && node.__kdBatchRun) { kdToast(t("A batch is already being queued"), true); return; }
  const frozen = readState(node);
  const images = effectiveImages(frozen).map((it) => ({ filename: it.filename }));
  const n = images.length;
  if (!n) { kpToast(t("No images to run"), true); return; }
  const snapshot = {
    images: frozen.images.map((it) => ({ filename: it.filename })),
    batch: true, cursor: 0, select: !!frozen.select,
    picked: (frozen.picked || []).slice(), bucket: frozen.bucket,
  };
  const token = { cancelled: false, restore: null };
  if (node) node.__kdBatchRun = token;
  if (!node || !nodeOnCanvas(node) || !lockBatchUI(node, token)) {
    if (node && node.__kdBatchRun === token) node.__kdBatchRun = null;
    kdToast(t("Cannot safely lock the image panel; no batch was queued"), true);
    return;
  }
  uiSetBusy(node, true);
  try {
    for (let i = 0; i < n; i++) {
      if (token.cancelled || !nodeOnCanvas(node)) throw new Error(t("The image node was removed; batch stopped"));
      const st = { ...snapshot, images: snapshot.images.map((it) => ({ ...it })),
        picked: snapshot.picked.slice(), cursor: i };
      writeState(node, st, true);
      const expected = (wOf(node, "media_state") || {}).value;
      console.log("[kedou] 批次提交 " + (i + 1) + "/" + n + " cursor=" + i + " widget=" + expected);
      const result = await app.queuePrompt(0);      // 内部 graphToPrompt 同步读取本轮冻结的 cursor
      await settleQueueSubmission(node, token, result);
      if (token.cancelled || !nodeOnCanvas(node)) throw new Error(t("The image node was removed; batch stopped"));
      // 被锁住的正常 UI 不会改这里；若有外部路径绕过锁，明确停下并保留它的改动。
      if ((wOf(node, "media_state") || {}).value !== expected) {
        throw new Error(t("Image settings changed while queuing; batch stopped without overwriting them"));
      }
      kdToast(t("Batch {i}/{n} queued", { i: i + 1, n }));
    }
    kdToast(t("Batch submitted: {n} images queued, ComfyUI will run them in order", { n }));
  } catch (e) {
    kdToast(t("Batch submit failed: {msg}", { msg: e && e.message ? e.message : String(e) }), true);
  } finally {
    if (node.__kdBatchRun === token) node.__kdBatchRun = null;
    if (token.restore) token.restore();
    if (!token.cancelled && nodeOnCanvas(node)) {
      uiSetBusy(node, false);
      renderPanel(node);            // 之前冻结的选择/顺序视图现在按最终真实状态恢复
    }
  }
}

// ---------------------------------------------------------------- 图片排列预设
// 一条记录只存文件名/顺序/选择状态；图片本身仍在 input/output，加载时逐张检查。
const SETS_API = "/ps/image-sets";
let setsMenu = null;
let setsOwner = null;

function closeSetsMenu() {
  if (!setsMenu) return;
  if (setsMenu.__kdCleanup) setsMenu.__kdCleanup();
  setsMenu.remove();
  setsMenu = null;
  setsOwner = null;
}

// 排列在「排列」菜单里增删后，提示词库面板（词库 → 图片排列）要能立刻看到
function notifySetsChanged() {
  try { window.dispatchEvent(new CustomEvent("kedou:sets-changed")); } catch (e) { /* ignore */ }
}

async function setsApi(path, body) {
  const r = await fetch(SETS_API + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  let d = null;
  try { d = await r.json(); } catch (e) { /* 非 JSON 错误 */ }
  if (!r.ok) throw new Error((d && d.error) || ("HTTP " + r.status));
  return d || {};
}

async function openSetsMenu(node, anchor) {
  closeSetsMenu();
  const menu = document.createElement("div");
  menu.className = "kd-setsmenu";
  setsMenu = menu;
  setsOwner = node;

  const head = document.createElement("div");
  head.className = "kd-sets-head";
  const title = document.createElement("span");
  title.textContent = t("Image arrangements");
  const x = document.createElement("button");
  x.type = "button";
  x.textContent = "×";
  x.title = t("Close");
  x.onclick = closeSetsMenu;
  head.append(title, x);

  const saveRow = document.createElement("div");
  saveRow.className = "kd-sets-save";
  const nameEl = document.createElement("input");
  nameEl.type = "text";
  nameEl.placeholder = t("Name this arrangement (optional)");
  nameEl.maxLength = 60;
  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "kd-btn kd-p";
  saveBtn.textContent = t("Save");
  saveRow.append(nameEl, saveBtn);

  const list = document.createElement("div");
  list.className = "kd-sets-list";

  const hint = document.createElement("div");
  hint.className = "kd-sets-hint";
  hint.textContent = t("Only names and order are saved. Images must still be in the input/output folders.");

  menu.append(head, saveRow, list, hint);
  document.body.appendChild(menu);

  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth || 330;
  const mh = Math.min(menu.offsetHeight || 260, Math.round((window.innerHeight || 800) * 0.72));
  menu.style.left = Math.max(6, Math.min(r.left, (window.innerWidth || 1280) - mw - 6)) + "px";
  const below = r.bottom + 6;
  menu.style.top = (below + mh <= (window.innerHeight || 800) - 6)
    ? below + "px"
    : Math.max(6, r.top - mh - 6) + "px";

  // 点面板外 / Escape 收掉；点按钮本身由按钮的 onclick 负责切换
  const onDoc = (e) => {
    if (menu.contains(e.target) || anchor.contains(e.target)) return;
    closeSetsMenu();
  };
  const onKey = (e) => { if (e.key === "Escape") closeSetsMenu(); };
  document.addEventListener("pointerdown", onDoc, true);
  document.addEventListener("keydown", onKey);
  menu.__kdCleanup = () => {
    document.removeEventListener("pointerdown", onDoc, true);
    document.removeEventListener("keydown", onKey);
  };

  async function paintList() {
    list.innerHTML = "";
    let items = [];
    try {
      const r = await fetch(SETS_API);
      if (!r.ok) throw new Error("HTTP " + r.status);
      const d = await r.json();
      items = (d && d.items) || [];
    } catch (e) {
      const err = document.createElement("div");
      err.className = "kd-sets-empty";
      err.textContent = t("Load failed: {error}", { error: serverError(e.message) });
      list.appendChild(err);
      return;
    }
    if (!items.length) {
      const empty = document.createElement("div");
      empty.className = "kd-sets-empty";
      empty.textContent = t("No saved arrangements yet");
      list.appendChild(empty);
      return;
    }
    let armed = { id: "", at: 0 };
    items.forEach((item) => {
      const row = document.createElement("div");
      row.className = "kd-setsrow";
      const nm = document.createElement("span");
      nm.className = "kd-sets-name";
      nm.textContent = item.name || t("(unnamed)");
      nm.title = item.name || "";
      const meta = document.createElement("span");
      meta.className = "kd-sets-meta";
      meta.textContent = t("{n} images", { n: (item.images || []).length });
      const del = document.createElement("button");
      del.type = "button";
      del.className = "kd-sets-del";
      del.textContent = "×";
      del.title = t("Delete");
      row.append(nm, meta, del);

      row.onclick = async () => {
        try {
          const res = await setsApi("/load", { id: item.id });
          const found = res.found || [];
          if (!found.length) {
            kpToast(t("No images in this arrangement are still available"), true);
            return;
          }
          const st = readState(node);
          st.images = found.map((f) => ({ filename: f.filename }));
          st.picked = (res.item.picked || []).filter(
            (f) => found.some((x) => x.filename === f));
          st.select = !!res.item.select;
          st.batch = !!res.item.batch;
          st.cursor = 0;
          writeState(node, st);
          renderPanel(node);
          let msg = t("Arrangement loaded: {name} ({n} images)",
            { name: res.item.name, n: found.length });
          const missing = res.missing || [];
          if (missing.length) {
            msg += " · " + t("Missing {n}: {names}", {
              n: missing.length,
              names: missing.slice(0, 3).join(", ") + (missing.length > 3 ? "…" : ""),
            });
          }
          kpToast(msg, missing.length > 0);
          closeSetsMenu();
        } catch (e) {
          kpToast(t("Load failed: {error}", { error: serverError(e.message) }), true);
        }
      };

      del.onclick = async (e) => {
        e.stopPropagation();
        if (armed.id !== item.id || Date.now() - armed.at > 2500) {
          armed = { id: item.id, at: Date.now() };
          del.textContent = t("Confirm");
          del.classList.add("kd-armed");
          setTimeout(() => {
            if (Date.now() - armed.at >= 2500) {
              del.textContent = "×";
              del.classList.remove("kd-armed");
            }
          }, 2600);
          return;
        }
        try {
          await setsApi("/delete", { id: item.id });
          armed = { id: "", at: 0 };
          notifySetsChanged();
          await paintList();
        } catch (e) {
          kpToast(t("Delete failed: {error}", { error: serverError(e.message) }), true);
        }
      };
      list.appendChild(row);
    });
  }

  saveBtn.onclick = async () => {
    const st = readState(node);
    if (!(st.images || []).length) {
      kpToast(t("No images to save"), true);
      return;
    }
    saveBtn.disabled = true;
    try {
      const res = await setsApi("/save", {
        name: nameEl.value.trim(),
        images: st.images.map((x) => x.filename),
        batch: st.batch,
        select: st.select,
        picked: st.picked,
      });
      kpToast(t("Arrangement saved: {name}", { name: res.item.name }));
      nameEl.value = "";
      notifySetsChanged();
      await paintList();
    } catch (e) {
      kpToast(t("Save failed: {error}", { error: serverError(e.message) }), true);
    } finally {
      saveBtn.disabled = false;
    }
  };

  await paintList();
}

// ---------------------------------------------------------------- 底栏：对齐分辨率
// 放在节点原生底栏（与 KeDou 同一行），不额外占图片区域高度。
// 选一个数值 = 把每张输出图对齐到官方 Qwen-Image 文本编码器在该分辨率下会用的尺寸
// （边长 32 的倍数、比例不变、cover 裁切），编码器那边就跳过缩放，画布与像素严格对齐。
// 「原尺寸」= 不处理；旧工作流里的非预设值也会临时列进下拉，不会被悄悄改掉。
// 下拉分两组：常用档位在前，后面跟 64 步进的细分档（512~4096），找某个面积附近的值不用猜。
const BUCKET_PRESETS = [0, 768, 1024, 1280, 1440, 1536, 2048, 2560, 3072, 4096];
const BUCKET_STEP = 64;
const BUCKET_MIN = 512;

function nodeFooterEl(node) {
  const card = node._kdUI && node._kdUI.card;
  if (!card) return null;
  // 新前端（1.62+）：节点底栏取消，徽标（KeDou 胶囊）挪到节点外层的 [data-testid="node-badges"] 栏，
  // 位置在 [data-node-id] 的直接子级。卡片到 [data-node-id] 的层级不止 6 层，要一路往上找。
  let outer = card;
  for (let i = 0; i < 12 && outer; i++) {
    if (outer.getAttribute && outer.getAttribute("data-node-id") != null) break;
    outer = outer.parentElement;
  }
  if (outer && outer.getAttribute && outer.getAttribute("data-node-id") != null) {
    for (const child of outer.children) {
      if (child.getAttribute && child.getAttribute("data-testid") === "node-badges") return child;
    }
  }
  // 老前端：节点底栏是带 mt-auto h-5 的容器（找不到新徽标栏时退回）
  let el = card;
  for (let i = 0; i < 6 && el; i++) {
    el = el.parentElement;
    if (!el) break;
    for (const child of el.children) {
      if (child.classList && child.classList.contains("mt-auto") && child.classList.contains("h-5")) {
        return child;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------- 分辨率下拉（自绘）
// 原生 <select> 的弹层由系统绘制：方角、无搜索、勾选样式跟着操作系统走，跟官方 combo 差得远，
// 所以这里自绘一个：闭合态是个小按钮，展开后是「搜索框 + 分组长列表 + 右侧勾选」，
// 外观用与官方一致的 token（输入底色 / 面板底色 / 发丝边 / 主色）。弹层挂 body + fixed，
// 不参与节点布局，也不会被节点的圆角或缩放裁切。
const KD_CARET_SVG = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>';
const KD_CHECK_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
const KD_SEARCH_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/></svg>';

function bucketGroups(node) {
  const cur = node ? (readState(node).bucket || 0) : 0;
  const common = BUCKET_PRESETS.map((v) => ({ v, label: v ? String(v) : t("Original") }));
  const inFine = cur >= BUCKET_MIN && cur <= BUCKET_MAX && cur % BUCKET_STEP === 0;
  // 手改过、不在任何档位里的旧值：单列一条“当前值”，保证看得见也能选回去
  if (cur > 0 && BUCKET_PRESETS.indexOf(cur) < 0 && !inFine) {
    common.unshift({ v: cur, label: String(cur) });
  }
  const fine = [];
  for (let v = BUCKET_MIN; v <= BUCKET_MAX; v += BUCKET_STEP) {
    if (BUCKET_PRESETS.indexOf(v) >= 0) continue;
    fine.push({ v, label: String(v) });
  }
  return [
    { label: t("Common"), items: common },
    { label: t("Finer steps ({n})", { n: BUCKET_STEP }), items: fine },
  ].filter((g) => g.items.length);
}

function bucketLabel(node) {
  const v = readState(node).bucket || 0;
  return v ? String(v) : t("Original");
}

// 把选中的分辨率写回 media_state（只写状态，不重绘面板）
function setBucket(node, v) {
  if (node && node.__kdBatchRun) return;
  v = Math.max(0, Math.min(BUCKET_MAX, Math.round(Number(v) || 0)));
  const st = readState(node);
  if (st.bucket === v) { syncBucketTrigger(node); return; }
  st.bucket = v;
  writeState(node, st);
  syncBucketTrigger(node);
}

function syncBucketTrigger(node) {
  const dd = node.__kdLimitDD;
  if (!dd) return;
  if (node.__kdLimitTxt) node.__kdLimitTxt.textContent = bucketLabel(node);
  dd.title = t("Snap each output image to the size the Qwen-Image text encoder uses at this resolution (multiples of 32, aspect ratio kept, cover-cropped), so the canvas and the pixels line up exactly. Small images are enlarged to reach that size. Choose \"Original\" to leave images untouched.");
}

let bucketMenu = null;      // {node, pop, input, list, hi}

function closeBucketMenu() {
  if (!bucketMenu) return;
  const { pop, node, onDoc, onKey } = bucketMenu;
  document.removeEventListener("pointerdown", onDoc, true);
  document.removeEventListener("keydown", onKey, true);
  try { pop.remove(); } catch (_) { /* 已移除 */ }
  if (node && node.__kdLimitDD) node.__kdLimitDD.classList.remove("kd-open");
  bucketMenu = null;
}

function paintBucketMenu() {
  if (!bucketMenu) return;
  const { node, pop, input, list } = bucketMenu;
  const cur = readState(node).bucket || 0;
  const q = String(input.value || "").trim();
  const groups = bucketGroups(node);
  list.innerHTML = "";
  const flat = [];
  groups.forEach((g) => {
    const items = g.items.filter((it) => !q || it.label.indexOf(q) >= 0 || String(it.v).indexOf(q) >= 0);
    if (!items.length) return;
    const h = document.createElement("div");
    h.className = "kd-dd-group";
    h.textContent = g.label;
    list.appendChild(h);
    items.forEach((it) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "kd-dd-item" + (it.v === cur ? " kd-on" : "");
      const s = document.createElement("span");
      s.textContent = it.label;
      b.appendChild(s);
      if (it.v === cur) {
        const c = document.createElement("i");
        c.innerHTML = KD_CHECK_SVG;
        c.style.display = "flex";
        b.appendChild(c);
      }
      b.onclick = (e) => { e.stopPropagation(); setBucket(node, it.v); closeBucketMenu(); };
      // 悬停只换高亮，**不滚动列表**：鼠标扫过时列表跟着跑会完全没法看，
      // 要滚动用滚轮（原生 overflow），键盘 ↑↓ 才带自动滚动。
      b.onpointerenter = () => setBucketHi(flat.indexOf(b), false);
      list.appendChild(b);
      flat.push(b);
    });
  });
  if (!flat.length) {
    const e = document.createElement("div");
    e.className = "kd-dd-empty";
    e.textContent = t("No matches");
    list.appendChild(e);
  }
  bucketMenu.flat = flat;
  // 默认高亮当前值（没有就第一条）
  const idx = flat.findIndex((b) => b.classList.contains("kd-on"));
  setBucketHi(idx >= 0 ? idx : 0, false);
}

function setBucketHi(i, scroll) {
  if (!bucketMenu) return;
  const flat = bucketMenu.flat || [];
  flat.forEach((b, k) => b.classList.toggle("kd-hi", k === i));
  bucketMenu.hi = i;
  // 直接算 scrollTop：scrollIntoView 在 fixed 弹层里只滚一小截，位置不可靠
  const list = bucketMenu.list;
  if (scroll !== false && list && flat[i]) {
    const it = flat[i];
    list.scrollTop = Math.max(0, it.offsetTop - Math.round((list.clientHeight - it.offsetHeight) / 2));
  }
}

function openBucketMenu(node) {
  if (node && node.__kdBatchRun) return;
  closeBucketMenu();
  const dd = node.__kdLimitDD;
  if (!dd || !dd.isConnected || !document.body) return;
  const pop = document.createElement("div");
  pop.className = "kd-dd-pop";
  // 滚轮只管滚列表，别传给画布（否则滚到尽头会把画布缩放掉）
  pop.onwheel = (e) => e.stopPropagation();
  const sw = document.createElement("div");
  sw.className = "kd-dd-search";
  const icon = document.createElement("i");
  icon.innerHTML = KD_SEARCH_SVG;
  icon.style.display = "contents";
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = t("Search");
  input.spellcheck = false;
  sw.append(icon, input);
  const list = document.createElement("div");
  list.className = "kd-dd-list";
  pop.append(sw, list);

  const onDoc = (e) => {
    if (pop.contains(e.target) || dd.contains(e.target)) return;
    closeBucketMenu();
  };
  const onKey = (e) => {
    if (!bucketMenu) return;
    const flat = bucketMenu.flat || [];
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeBucketMenu(); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault(); e.stopPropagation();
      const cur = bucketMenu.hi >= 0 ? bucketMenu.hi : 0;
      setBucketHi(Math.max(0, Math.min(flat.length - 1, cur + (e.key === "ArrowDown" ? 1 : -1))));
    } else if (e.key === "Enter") {
      e.preventDefault(); e.stopPropagation();
      const b = flat[bucketMenu.hi];
      if (b) b.click();
    }
  };
  bucketMenu = { node, pop, input, list, hi: 0, flat: [], onDoc, onKey };
  document.addEventListener("pointerdown", onDoc, true);
  document.addEventListener("keydown", onKey, true);
  dd.classList.add("kd-open");
  input.oninput = () => paintBucketMenu();

  // 先填好内容再定位：空列表量出来的高度会把弹层放歪（第一次就是这么放到视口下方的）
  paintBucketMenu();
  const r = dd.getBoundingClientRect();
  const w = Math.max(200, Math.round(r.width));
  pop.style.width = w + "px";
  const spaceAbove = Math.round(r.top) - 12;
  const spaceBelow = Math.round(window.innerHeight - r.bottom) - 12;
  const wantUp = spaceAbove >= 220 || spaceAbove >= spaceBelow;
  // 列表高度夹到可用空间里，保证整个弹层留在视口内
  list.style.maxHeight = Math.max(140, Math.min(280, (wantUp ? spaceAbove : spaceBelow) - 46)) + "px";
  document.body.appendChild(pop);
  const ph = pop.getBoundingClientRect().height;
  let top = wantUp ? Math.round(r.top - ph - 6) : Math.round(r.bottom + 6);
  top = Math.max(8, Math.min(top, window.innerHeight - ph - 8));
  let left = Math.round(r.right - w);
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  pop.style.top = top + "px";
  pop.style.left = left + "px";
  // 选中项可能在中段，滚到中间（官方下拉也是打开就定位到当前值）。
  // 用 setTimeout 而不是 rAF：弹层刚插入时列表还没滚动能力，rAF 里量出来的 scrollTop 是 0。
  setTimeout(() => {
    if (!bucketMenu) return;
    const idx = (bucketMenu.flat || []).findIndex((b) => b.classList.contains("kd-on"));
    if (idx >= 0) setBucketHi(idx, true);
  }, 30);
  setTimeout(() => { try { input.focus(); } catch (_) { /* ignore */ } }, 0);
}


// 底栏右端可能被前端追加别的按钮（跟着 flex 排就会被挤到左边），所以下拉框绝对定位，
// right 按「卡片右边缘」实测。卡片比底栏窄（前端给控件区留了 12px 内缩），换算时要除掉画布缩放。
function alignLimitBar(node) {
  const bar = node.__kdLimitBar;
  const card = node._kdUI && node._kdUI.card;
  const foot = bar && bar.parentElement;
  if (!bar || !card || !foot) return;
  if (bar.classList.contains("kd-limitbar-inline")) return;   // 新前端：徽标栏里流式排，不需要算内缩
  const fr = foot.getBoundingClientRect();
  const cr = card.getBoundingClientRect();
  const scale = card.offsetWidth ? (cr.width / card.offsetWidth) : 1;
  let inset = scale > 0.2 ? Math.round((fr.right - cr.right) / scale) : 12;
  if (!(inset >= 0 && inset <= 48)) inset = 12;      // 量不到时退回默认内缩
  if (bar.dataset.inset !== String(inset)) {
    bar.style.right = inset + "px";
    bar.dataset.inset = String(inset);
  }
}

function ensureLimitBar(node) {
  const ui = node._kdUI;
  if (!ui) return false;
  let bar = node.__kdLimitBar;
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "kd-limitbar";
    const name = document.createElement("span");
    // 闭合态：只显示当前值 + 小箭头；展开后是自绘弹层（见 openBucketMenu）
    const dd = document.createElement("div");
    dd.className = "kd-dd";
    dd.tabIndex = 0;
    dd.setAttribute("role", "button");
    const txt = document.createElement("span");
    txt.className = "kd-dd-txt";
    const caret = document.createElement("i");
    caret.innerHTML = KD_CARET_SVG;
    caret.style.display = "contents";
    dd.append(txt, caret);
    dd.onpointerdown = (e) => e.stopPropagation();
    dd.onclick = (e) => {
      e.stopPropagation();
      if (bucketMenu && bucketMenu.node === node) closeBucketMenu();
      else openBucketMenu(node);
    };
    dd.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        openBucketMenu(node);
      }
    };
    dd.onwheel = (e) => e.stopPropagation();
    bar.append(name, dd);
    node.__kdLimitBar = bar;
    node.__kdLimitName = name;
    node.__kdLimitDD = dd;
    node.__kdLimitTxt = txt;
  }
  const foot = nodeFooterEl(node);
  if (!foot) return false;
  const inline = foot.getAttribute("data-testid") === "node-badges";
  bar.classList.toggle("kd-limitbar-inline", inline);
  if (bar.parentElement !== foot) foot.appendChild(bar);
  if (!inline) {
    // 绝对定位的锚点：底栏本身要 relative（前端默认 static）
    if (getComputedStyle(foot).position === "static") foot.style.position = "relative";
    alignLimitBar(node);
  } else {
    if (bar.style.right) bar.style.right = "";
    delete bar.dataset.inset;
  }

  // 语言切换 / 外部改状态后同步文案和当前值
  if (node.__kdLimitName) node.__kdLimitName.textContent = t("Alignment resolution");
  syncBucketTrigger(node);
  return true;
}

// 原生底栏由前端组件渲染，可能比卡片晚几帧才出现；前 1 秒每 100ms 试一次，
// 之后每 500ms 再试到约 6 秒（大工作流加载慢时 1 秒窗口根本等不到底栏）。
function attachLimitBar(node) {
  let tries = 0;
  const step = () => {
    if (node.__kdLimitDone) return;                 // 已挂上（或被看门狗挂上）就不再重试
    if (ensureLimitBar(node)) { node.__kdLimitDone = true; return; }
    if (tries++ >= 20) return;
    setTimeout(step, tries < 10 ? 100 : 500);
  };
  setTimeout(step, 0);
}

// 模块级看门狗（全页只有一个定时器）：只查"下拉框是否还挂在文档里"，
// 正常情况一次布尔判断就跳过，不动 DOM。用于两类会导致下拉框悄悄消失的情形：
//   * 节点在视口外，底栏当时还没被渲染出来（前端按可见性挂载 DOM）；
//   * 前端重挂节点组件时把底栏整个换掉，我们的下拉框跟着旧节点一起掉出文档。
let kdLimitWatchdog = null;
function startLimitWatchdog() {
  if (kdLimitWatchdog) return;
  kdLimitWatchdog = setInterval(() => {
    const nodes = (app.graph && app.graph._nodes) || [];
    for (const n of nodes) {
      if (n.comfyClass !== NODE_CLASS || !n._kdUI) continue;
      const bar = n.__kdLimitBar;
      if (bar && bar.isConnected) { n.__kdLimitDone = true; continue; }
      if (!n._kdUI.card.isConnected) continue;      // 卡片本身还没上屏，等它出现再看
      try { if (ensureLimitBar(n)) n.__kdLimitDone = true; } catch (_) { /* 单节点失败不影响其它 */ }
    }
  }, 2000);
}

function build(node) {
  ensureCss();
  hideWidget(wOf(node, "media_state"), false);

  const card = document.createElement("div");
  card.className = "kd-card";
  const top = document.createElement("div");
  top.className = "kd-top";
  const title = document.createElement("b");
  title.textContent = t("Images");
  const count = document.createElement("em");
  const btns = document.createElement("div");
  btns.className = "kd-btns";
  const libBtn = document.createElement("button");
  libBtn.className = "kd-btn";
  libBtn.textContent = t("Media library");
  // 图片排列预设：存文件名+顺序，换工作流也能一键还原（不复制图片）
  const setsBtn = document.createElement("button");
  setsBtn.className = "kd-btn";
  setsBtn.textContent = t("Sets");
  setsBtn.title = t("Save or load an image arrangement");
  setsBtn.onclick = (e) => {
    e.stopPropagation();
    if (node.__kdBatchRun) return;
    if (setsMenu && setsOwner === node) {
      closeSetsMenu();
      return;
    }
    openSetsMenu(node, setsBtn).catch((err) => {
      kpToast(t("Load failed: {error}", { error: serverError(err && err.message) }), true);
    });
  };
  // 一键清除全部已加载图片：二次确认态（2.5 秒内再点才执行），防止误触
  const clearBtn = document.createElement("button");
  clearBtn.className = "kd-btn";
  clearBtn.textContent = t("Clear");
  let clearArmed = 0;
  clearBtn.onclick = () => {
    if (node.__kdBatchRun) return;
    const st = readState(node);
    if (!(st.images || []).length) return;
    if (Date.now() - clearArmed < 2500 && clearBtn.textContent.indexOf(t("Confirm clear?")) !== -1) {
      st.images = [];
      st.picked = [];
      st.cursor = 0;
      writeState(node, st);
      clearArmed = 0;
      clearBtn.textContent = t("Clear");
      clearBtn.style.color = "";
      renderPanel(node);
    } else {
      clearArmed = Date.now();
      clearBtn.textContent = t("Confirm clear?");
      clearBtn.style.color = "var(--error-text,#ff6b6b)";
      setTimeout(() => {
        if (Date.now() - clearArmed >= 2500) {
          clearBtn.textContent = t("Clear");
          clearBtn.style.color = "";
        }
      }, 2600);
    }
  };
  const upBtn = document.createElement("button");
  upBtn.className = "kd-btn kd-p";
  upBtn.textContent = t("Upload image");
  const fileEl = document.createElement("input");
  fileEl.type = "file";
  fileEl.multiple = true;
  fileEl.accept = IMG_EXTS.join(",");
  fileEl.style.display = "none";
  // 批次模式开关：打开后「跑 N 张」按钮出现，点一下把所有图片逐张排队（每次从图片1 出一张）
  const runBtn = document.createElement("button");
  runBtn.className = "kd-btn kd-p";
  runBtn.style.display = "none";
  runBtn.onclick = () => runBatch(node);
  btns.append(libBtn, setsBtn, clearBtn, upBtn, runBtn, fileEl);
  // 批次 / 选择两个开关（toggle 样式）
  const mkSwitch = (label, title) => {
    const lab = document.createElement("label");
    lab.className = "kd-sw";
    lab.title = title;
    const cb = document.createElement("input");
    cb.type = "checkbox";
    lab.append(cb, document.createElement("i"), document.createTextNode(label));
    return { lab, cb };
  };
  const swBatch = mkSwitch(t("Batch"), t("Batch mode: when on, click \"Run N\" to queue each effective image one by one, running the workflow once per image and outputting from image 1 in turn"));
  const swSel = mkSwitch(t("Select"), t("Select mode: when on, clicking a panel image selects it (numbered in click order), click again to deselect; only selected images are output and clicking no longer opens the zoom preview"));
  swBatch.cb.onchange = function () {
    if (node.__kdBatchRun) return;
    const st = readState(node);
    st.batch = swBatch.cb.checked;
    writeState(node, st);
    renderPanel(node);
  };
  swSel.cb.onchange = function () {
    if (node.__kdBatchRun) return;
    const st = readState(node);
    st.select = swSel.cb.checked;
    if (!st.select) st.picked = [];   // 关掉选择模式 = 回到全部输出，选择集清空
    writeState(node, st);
    renderPanel(node);
  };
  top.append(title, count, swBatch.lab, swSel.lab, btns);

  const body = document.createElement("div");
  body.className = "kd-body";
  card.append(top, body);

  node._kdUI = { card, body, count, libBtn, setsBtn, clearBtn, upBtn, fileEl, runBtn,
    swBatchCb: swBatch.cb, swSelCb: swSel.cb };
  // 选择/框选手势（仅选择模式且非批次排队期间生效）：点击切换、Shift 范围、点击空白清空、拖框多选
  kdGesture(body, () => Array.from(body.querySelectorAll(".kd-cell")), {
    enabled: () => !node.__kdBatchRun && !!readState(node).select,
    onCellTap(idx, shift) {
      const st = readState(node);
      st.picked = st.picked || [];
      if (shift && typeof node.__kdAnchor === "number" && node.__kdAnchor >= 0 && node.__kdAnchor < st.images.length) {
        const lo = Math.min(node.__kdAnchor, idx), hi = Math.max(node.__kdAnchor, idx);
        for (let k = lo; k <= hi; k++) {
          const fn = (st.images[k] || {}).filename;
          if (fn && st.picked.indexOf(fn) < 0) st.picked.push(fn);
        }
      } else {
        const fn = (st.images[idx] || {}).filename;
        if (fn) {
          const at = st.picked.indexOf(fn);
          if (at >= 0) st.picked.splice(at, 1); else st.picked.push(fn);
        }
      }
      node.__kdAnchor = idx;
      writeState(node, st);
      afterPick(node);          // 局部刷新：只改徽标/描边，不重建整块面板
    },
    onBlankTap() {
      const st = readState(node);
      if (!st.select || !(st.picked || []).length) return;
      st.picked = [];
      writeState(node, st);
      afterPick(node);
    },
    onMarquee(idxs) {
      const st = readState(node);
      if (!st.select) return;
      st.picked = st.picked || [];
      for (const i of idxs) {
        const fn = (st.images[i] || {}).filename;
        if (!fn) continue;
        const at = st.picked.indexOf(fn);
        if (at >= 0) st.picked.splice(at, 1);
        else st.picked.push(fn);
      }
      writeState(node, st);
      afterPick(node);
    },
  });
  // 拖拽排序（普通模式）：拖格子换位置，顺序 = 输出槽顺序；选择模式禁拖（顺序由点击决定）
  let kdSort = null;
  body.addEventListener("mousedown", (e) => {
    if (node.__kdBatchRun) return;
    const slot = e.target.closest(".kd-cell");
    if (!slot || e.target.closest(".kd-x")) return;
    slot.draggable = !readState(node).select;
  });
  body.addEventListener("dragstart", (e) => {
    if (node.__kdBatchRun) { e.preventDefault(); return; }
    const slot = e.target.closest(".kd-cell");
    if (!slot) return;
    if (readState(node).select) { slot.draggable = false; e.preventDefault(); return; }
    const cells = Array.from(body.querySelectorAll(".kd-cell"));
    kdSort = { el: slot, idx: cells.indexOf(slot) };
    slot.style.opacity = "0.45";
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
      try { e.dataTransfer.setData("text/plain", "kd-cell"); } catch (err) { /* 忽略 */ }
    }
  });
  body.addEventListener("dragover", (e) => {
    if (!kdSort) return;
    const slot = e.target.closest(".kd-cell");
    if (!slot || slot === kdSort.el || !body.contains(slot)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    body.querySelectorAll(".kd-cell").forEach((c) => c.classList.remove("drag-over"));
    slot.classList.add("drag-over");
  });
  body.addEventListener("drop", (e) => {
    if (node.__kdBatchRun || !kdSort) return;
    e.preventDefault();
    const slot = e.target.closest(".kd-cell");
    const cells = Array.from(body.querySelectorAll(".kd-cell"));
    const from = kdSort.idx;
    const to = slot ? cells.indexOf(slot) : -1;
    const st = readState(node);
    if (to >= 0 && from !== to && from < st.images.length && to < st.images.length) {
      const moved = st.images.splice(from, 1)[0];
      st.images.splice(to, 0, moved);
      writeState(node, st);
    }
    body.querySelectorAll(".kd-cell").forEach((c) => c.classList.remove("drag-over"));
    kdSort = null;
    renderPanel(node);
  });
  body.addEventListener("dragend", () => {
    if (kdSort) {
      kdSort = null;
      body.querySelectorAll(".kd-cell").forEach((c) => c.classList.remove("drag-over"));
    }
  });
  node.addDOMWidget("kedou_media", "div", card, {
    getMinHeight: () => 200,
    hideOnZoom: false,
    serialize: false,
  });

  // 语言切换时面板文案要即时跟着变（库弹窗是临时 DOM，下次打开自然用新语言）
  node.__kdLocaleUnsub = onLocaleChange(() => {
    try { renderPanel(node); } catch (_) { /* 单个面板重绘失败不牵连其它 */ }
  });

  upBtn.onclick = () => fileEl.click();
  fileEl.onchange = () => {
    if (node.__kdBatchRun) return;
    const files = [...(fileEl.files || [])];
    fileEl.value = "";
    if (files.length) uploadFilesWrapper(node, files);
  };
  libBtn.onclick = () => {
    if (node.__kdBatchRun) return;
    openLibrary((list) => {
      const state = readState(node);
      const have = new Set(state.images.map((it) => it.filename));
      for (const it of list) if (!have.has(it.filename)) state.images.push({ filename: it.filename });
      state.images = state.images.slice(0, IMG_SLOTS);
      writeState(node, state);
      renderPanel(node);
    });
  };

  hookWidget(wOf(node, "media_state"), () => renderPanel(node));
  const onConn = node.onConnectionsChange;
  node.onConnectionsChange = function () {
    const r = typeof onConn === "function" ? onConn.apply(this, arguments) : undefined;
    setTimeout(() => {
      // 配置过程中连线是一条条恢复的，此时收槽会把「还没恢复的连线」当成没连线而删掉，
      // 下游直接断。所以只有确认配置结束才允许收；否则只重绘不收槽。
      if (node.__kdGrowOnly && !app.configuringGraph) {
        node.__kdGrowOnly = false;
        node.__kdCfgToken = (node.__kdCfgToken || 0) + 1;   // 作废还在轮询的那条链
      }
      if (!node.__kdGrowOnly) syncOutputs(node);
      resizeToContent(node);
    }, 0);
    return r;
  };
  const onCfg = node.onConfigure;
  node.onConfigure = function () {
    const r = typeof onCfg === "function" ? onCfg.apply(this, arguments) : undefined;
    // 配置同步阶段先只增不删（连线/控件可能还没恢复）；等整张图 configure 完再收槽。
    // app.configuringGraph 在 setTimeout(0) 时**往往还没落回 false**（整图 configure 跨好几个
    // tick），所以轮询到它结束。到上限仍没结束就**保持只增不删**——宁可槽多，也绝不能
    // 因为「连线还没恢复」而删掉有连线的槽（那会直接把下游断开）。
    // 收尾交给 onConnectionsChange：连线恢复时它一定会触发，那时 configuringGraph 已为 false。
    node.__kdGrowOnly = true;
    const token = (node.__kdCfgToken = (node.__kdCfgToken || 0) + 1);   // 新一轮加载作废旧轮询
    let tries = 0;
    const settle = () => {
      if (node.__kdCfgToken !== token) return;          // 已被新一轮加载取代
      if (app.configuringGraph) {
        if (tries++ < 200) setTimeout(settle, 50);      // 最多等 10 秒
        return;                                         // 还在配置：保持 growOnly，不冒险收槽
      }
      node.__kdGrowOnly = false;
      renderPanel(node);
    };
    setTimeout(settle, 0);
    return r;
  };
  // 节点被删除时断开 ResizeObserver，否则观察着一个已移除的容器属于白占内存
  const onRm = node.onRemoved;
  node.onRemoved = function () {
    if (node.__kdBatchRun) node.__kdBatchRun.cancelled = true;
    if (bucketMenu && bucketMenu.node === node) closeBucketMenu();
    if (node.__kdRO) { node.__kdRO.disconnect(); node.__kdRO = null; }
    if (node.__kdLocaleUnsub) { node.__kdLocaleUnsub(); node.__kdLocaleUnsub = null; }
    return typeof onRm === "function" ? onRm.apply(this, arguments) : undefined;
  };
  renderPanel(node);
  attachLimitBar(node);      // 原生底栏可能比卡片晚几帧挂上，用退避重试补上
  startLimitWatchdog();      // 大工作流/节点在视口外时底栏可能还没渲染，看门狗兜底
}

// 词库面板的「图片排列」点加载时走这里：由媒体模块自己写 media_state 并重绘，
// 两个扩展只通过事件通信，不各自维护一份序列化逻辑。
window.addEventListener("kedou:media-apply", (ev) => {
  const d = ev.detail || {};
  const node = (app.graph && d.nodeId != null) ? app.graph.getNodeById(d.nodeId) : null;
  if (!node || node.__kdBatchRun) return;
  const cur = readState(node);
  writeState(node, {
    images: (d.images || []).map((f) => ({ filename: String(f) })),
    batch: !!d.batch,
    select: !!d.select,
    picked: Array.isArray(d.picked) ? d.picked : [],
    cursor: 0,
    // 排列只还原图片和输出顺序；对齐分辨率是节点设置，保持用户当前值
    bucket: cur.bucket,
  });
  renderPanel(node);
});

app.registerExtension({
  name: "kedou.imageLoader",
  async nodeCreated(node) {
    const cls = (node.constructor && node.constructor.comfyClass) || node.comfyClass || "";
    if (cls !== NODE_CLASS) return;
    hideMediaStateInput(node);
    // 尺寸必须在 await 之前设（见 applyDefaultSize 的说明）：加载工作流时 nodeCreated
    // 先跑、configure 随后用存档尺寸覆盖，所以这里只影响新建节点。
    applyDefaultSize(node);
    await initI18n(app);   // 语言包就绪后再构建界面（重复调用只生效一次）
    try {
      build(node);
    } catch (e) {
      console.error("[kedou] 图片加载器界面构建失败", e);
    }
  },
});

// ====================================================================
// 「打包应用」内嵌面板（kapp 打包面板专用）
// --------------------------------------------------------------------
// 入口按钮：优先挂 ComfyUI 顶层菜单（app.ui.menuContainer / 旧版 .comfy-menu），
// 都失败则右下角悬浮 pill。点击弹侧面板：从 app.graph._nodes 收集启用节点的
// widget 候选，勾选 + 改名 + 改控件类型，点「生成应用包」把 graph（app.graphToPrompt()
// 的 output 即 API 格式）与勾选参数 POST 到 /ps/pack/save。不依赖工作流先保存。
// 这套逻辑与上面的 KedouImageLoader 面板完全独立，互不影响。

const KP_WIDGETS = ["text", "number", "toggle", "combo", "image", "video", "audio", "kedou_media", "kedou_av", "prompt", "bbox", "dynamic_group"];
// 下拉里显示的名字：值是落进 kapp 的协议字段，不能翻；只有显示名走 t()。
// 说明：toggle 在 PS 面板里渲染成真开关（spec.type == BOOLEAN → .sw），所以叫「开关」；
// prompt 是「提示词 + 用途」复合控件，启动器里渲染成带词库/历史的完整提示词框；
// bbox 是「创建边界框」节点那套框选数据，启动器里渲染成能直接拖框的画布；
// video / audio 是素材选择，启动器里渲染成「下拉 + 播放器预览 + 拖入 + 媒体库」；
// dynamic_group 是动态分组（LoadLoraModel.loras 这类可增删的行列表），应用里渲染成可增删列表。
const KP_WIDGET_LABEL = {
  text: "Text", number: "Number", toggle: "Switch",
  combo: "Dropdown", image: "Image", video: "Video", audio: "Audio",
  kedou_media: "Kedou image loader",
  kedou_av: "Kedou audio/video loader",
  prompt: "Kedou prompt", bbox: "Bounding boxes",
  dynamic_group: "Dynamic list",
};
// 主题适配（2026-09-28，2026-11-11 复核）：全部颜色改走 ComfyUI 主题变量，白/黑主题自动切换。
// 实测取自本机 comfyui_frontend_package 的 main-*.css：
//   随主题变（可用）：--fg-color(黑#fff/白#000) --bg-color --content-bg(#4e4e4e/#e0e0e0)
//                    --interface-panel-surface(charcoal-800/white) --interface-stroke
//                    --error-text --backdrop
//   ⚠ --comfy-menu-bg 旧前端恒定深色，新版前端已改成 var(--background) —— 白主题下是白的。
//     所以「深底 + 写死浅字」的浮层（.kd-zoom）不能再拿它当底色，见该处注释；
//     拿它当底色的地方必须同时用 --fg-color 当字色（.kd-card / .kd-libwin 是这样）。
//   仍恒定深色（不可用，白主题下仍是黑块）：--comfy-input-bg --border-color
//                    --descrip-text --input-text
// 所有 var() 都带一份深色回退值，老前端没有这些变量时保持原外观。
const KPCSS = [
  ".kp-ov{position:fixed;inset:0;z-index:99990;background:rgba(0,0,0,.45);display:flex;justify-content:flex-end;}",
  ".kp-panel{width:min(400px,94vw);height:100vh;background:var(--interface-panel-surface,rgba(28,28,34,.98));color:var(--fg-color,#e7e7ea);",
  "border-left:1px solid var(--interface-stroke,#3a3a44);display:flex;flex-direction:column;font:12.5px/1.5 system-ui,sans-serif;",
  "box-shadow:-8px 0 30px rgba(0,0,0,.4);}",
  ".kp-hd{display:flex;align-items:center;gap:8px;padding:10px 12px;cursor:move;",
  "border-bottom:1px solid var(--interface-stroke,#3a3a44);user-select:none;}",
  ".kp-hd b{font-size:13.5px;}",
  ".kp-hd .kp-x{margin-left:auto;width:22px;height:22px;border:0;border-radius:6px;cursor:pointer;",
  "background:transparent;color:var(--fg-color,#e7e7ea);opacity:.7;font-size:15px;}",
  ".kp-hd .kp-x:hover{background:var(--content-bg,#e0e0e0);opacity:1;}",
  ".kp-body{padding:12px;display:flex;flex-direction:column;gap:10px;flex:1;overflow:auto;}",
  ".kp-field{display:flex;flex-direction:column;gap:4px;}",
  ".kp-field label{font-size:11px;color:var(--fg-color,#e7e7ea);opacity:.62;}",
  ".kp-field input,.kp-field textarea{background:var(--content-bg,#e0e0e0);border:1px solid var(--interface-stroke,#3a3a44);",
  "color:var(--fg-color,#e7e7ea);font:inherit;padding:6px 8px;border-radius:7px;outline:none;width:100%;box-sizing:border-box;}",
  ".kp-field select{background:var(--content-bg,#e0e0e0);border:1px solid var(--interface-stroke,#3a3a44);",
  "color:var(--fg-color,#e7e7ea);font:inherit;padding:6px 8px;border-radius:7px;outline:none;width:100%;box-sizing:border-box;}",
  ".kp-field input:focus,.kp-field textarea:focus,.kp-field select:focus{border-color:var(--p-primary-color,#4a7dff);}",
  // 「已打包的应用」列表：一行一个包，左边名字+规模，右边三个动作
  ".kp-applist-hd{display:flex;align-items:center;gap:8px;font-size:11px;color:var(--fg-color,#e7e7ea);opacity:.62;}",
  ".kp-applist-hd .kp-tbtn{margin-left:auto;flex:none;opacity:1;}",
  // 列表限高自己滚：11 个包就有 11 行，不限高会把下面的表单和清单全挤出可视区
  ".kp-applist{display:flex;flex-direction:column;gap:6px;max-height:34vh;overflow-y:auto;padding-right:2px;}",
  ".kp-approw{display:flex;align-items:center;gap:7px;padding:6px 8px;border:1px solid var(--interface-stroke,#3a3a44);",
  "border-radius:8px;background:transparent;}",
  ".kp-approw.kp-on{border-color:var(--p-primary-color,#4a7dff);background:rgba(74,125,255,.10);}",
  ".kp-appinfo{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px;}",
  ".kp-appname{font-size:12px;color:var(--fg-color,#e7e7ea);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
  ".kp-appmeta{font-size:10.5px;color:var(--fg-color,#e7e7ea);opacity:.55;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
  ".kp-appacts{display:flex;gap:4px;flex:none;}",
  ".kp-appacts .kp-tbtn{padding:3px 7px;font-size:10.5px;opacity:.9;}",
  ".kp-appacts .kp-tbtn[disabled]{opacity:.35;cursor:default;}",
  ".kp-appacts .kp-tbtn[disabled]:hover{border-color:var(--interface-stroke,#3a3a44);color:var(--fg-color,#e7e7ea);}",
  ".kp-appacts .kp-danger:hover{border-color:var(--error-text,#ff7a7a);color:var(--error-text,#ff7a7a);}",
  ".kp-empty{font-size:11px;color:var(--fg-color,#e7e7ea);opacity:.55;padding:2px 0;}",
  ".kp-edithint{color:var(--p-primary-color,#4a7dff);opacity:.85;}",
  ".kp-chk{display:flex;align-items:center;gap:6px;font-size:11.5px;cursor:pointer;user-select:none;opacity:.9;}",
  ".kp-chk input{width:14px;height:14px;accent-color:var(--p-primary-color,#4a7dff);cursor:pointer;flex:none;}",
  ".kp-tbtn{border:1px solid var(--interface-stroke,#3a3a44);background:transparent;color:var(--fg-color,#e7e7ea);font:inherit;font-size:11px;",
  "padding:4px 10px;border-radius:7px;cursor:pointer;}",
  ".kp-tbtn:hover{border-color:var(--p-primary-color,#4a7dff);color:var(--p-primary-color,#4a7dff);}",
  ".kp-lab{background:var(--content-bg,#e0e0e0);border:1px solid var(--interface-stroke,#3a3a44);color:inherit;font:inherit;font-size:11.5px;",
  "padding:4px 6px;border-radius:6px;outline:none;width:100%;box-sizing:border-box;}",
  ".kp-lab:focus{border-color:var(--p-primary-color,#4a7dff);}",
  ".kp-sel{width:84px;flex:none;font-size:11px;padding:4px;background:var(--content-bg,#e0e0e0);border:1px solid var(--interface-stroke,#3a3a44);",
  "color:inherit;border-radius:6px;outline:none;align-self:center;}",
  ".kp-err{color:var(--error-text,#ff7a7a);font-size:11.5px;min-height:14px;}",
  ".kp-ft{padding:10px 12px;border-top:1px solid var(--interface-stroke,#3a3a44);}",
  ".kp-gen.kp-gen-off{opacity:.45;cursor:not-allowed;}",
  ".kp-gen{width:100%;border:0;background:var(--p-primary-color,#4a7dff);color:#fff;font:inherit;font-weight:600;font-size:13px;",
  "padding:9px;border-radius:8px;cursor:pointer;}",
  ".kp-gen:hover{filter:brightness(1.1);}",
  ".kp-gen[disabled]{opacity:.5;cursor:default;}",
  ".kp-menu-btn{margin-left:8px;padding:4px 10px;border:1px solid var(--interface-stroke,#3a3a44);background:transparent;color:var(--fg-color,#e7e7ea);",
  "font:inherit;font-size:12px;border-radius:7px;cursor:pointer;}",
  ".kp-menu-btn:hover{border-color:var(--p-primary-color,#4a7dff);color:var(--p-primary-color,#4a7dff);}",
  ".kp-pill{position:fixed;right:18px;bottom:18px;z-index:99990;padding:10px 16px;border:1px solid var(--interface-stroke,#3a3a44);border-radius:999px;",
  "background:var(--interface-panel-surface,rgba(20,20,26,.85));color:var(--fg-color,#e7e7ea);font:inherit;font-size:13px;cursor:pointer;",
  "box-shadow:0 6px 20px rgba(0,0,0,.45);backdrop-filter:blur(6px);}",
  ".kp-pill:hover{border-color:var(--p-primary-color,#4a7dff);color:var(--p-primary-color,#4a7dff);}",
  ".kp-toast{position:fixed;left:50%;bottom:28px;transform:translateX(-50%) translateY(12px);",
  "z-index:99999;padding:10px 18px;border-radius:9px;border:1px solid var(--interface-stroke,#3a3a44);",
  "background:var(--interface-panel-surface,rgba(30,30,38,.96));color:var(--fg-color,#e7e7ea);",
  "font:13px/1.5 system-ui,sans-serif;box-shadow:0 8px 26px rgba(0,0,0,.5);opacity:0;transition:.3s;pointer-events:none;}",
  ".kp-toast.kp-show{opacity:1;transform:translateX(-50%) translateY(0);}",
  ".kp-toast.kp-err{border-color:var(--error-text,#a33);color:var(--error-text,#ffb3b3);}",
  // 侧栏内嵌模式覆盖（挂进 ComfyUI 左侧栏页签时用）
  // 2026-09-28：底色改为随主题。原来是写死的深色 rgba(28,28,34,.98)——当初是怕
  // 「白底 + 浅字」隐形才涂黑，结果白色主题下变成一块黑砖；正解是底和字都跟着主题走。
  // 高度 auto —— 超长内容由页签容器滚动（openPackPanel 里会给宿主开 overflowY）
  ".kp-inset{position:static;width:auto;height:auto;max-height:none;border:0;border-radius:10px;box-shadow:none;background:var(--interface-panel-surface,rgba(28,28,34,.98));color:var(--fg-color,#e7e7ea);}",
  ".kp-pane{display:flex;flex-direction:column;gap:8px;}",
  ".kp-pickhint{font-size:11px;line-height:1.5;color:var(--fg-color,#e7e7ea);opacity:.62;}",
  // 开关按钮 + 悬浮说明：说明默认 display:none（不占位），hover 按钮才浮出来
  ".kp-picktop{position:relative;display:flex;}",
  ".kp-picktop>.kp-tbtn{flex:1;}",
  // 开启时按钮亮起来：默认是关的，光靠「已开启/已关闭」四个字看不出状态
  ".kp-picktop>.kp-tbtn.kp-on{border-color:var(--p-primary-color,#4a7dff);color:var(--p-primary-color,#4a7dff);",
  "background:rgba(74,125,255,.12);}",
  ".kp-picktip{display:none;position:absolute;left:0;right:0;top:calc(100% + 6px);z-index:7;",
  "padding:7px 9px;border-radius:9px;border:1px solid var(--interface-stroke,#3a3a44);",
  "background:var(--interface-panel-surface,#2a2a33);box-shadow:0 8px 22px rgba(0,0,0,.45);",
  "opacity:1;pointer-events:none;}",
  ".kp-picktop:hover .kp-picktip{display:block;}",
  ".kp-groups,.kp-group-list{display:flex;flex-direction:column;gap:6px;}",
  ".kp-group-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px;padding:8px;border:1px solid var(--interface-stroke,#3a3a44);border-radius:8px;}",
  ".kp-group-settings{grid-column:1/-1;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;}",
  ".kp-group-settings>label{display:flex;align-items:center;gap:6px;}",
  ".kp-pv-group{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;}",
  ".kp-pv-sw.kp-on{background:var(--p-primary-color,#4a7dff);}",
  ".kp-pv-sw.kp-on:after{left:18px;background:#fff;opacity:1;}",
  ".kp-picklist{display:flex;flex-direction:column;gap:6px;}",
  ".kp-pickrow{display:flex;align-items:center;gap:6px;padding:6px 7px;border:1px solid var(--interface-stroke,#3a3a44);border-radius:8px;}",
  ".kp-pickrow .kp-lab{flex:1;min-width:0;}",
  ".kp-pickrow .kp-sel{width:74px;}",
  ".kp-pmove{border:1px solid var(--interface-stroke,#3a3a44);background:transparent;color:var(--fg-color,#e7e7ea);",
  "font:inherit;font-size:10px;line-height:1;padding:4px 5px;border-radius:5px;cursor:pointer;flex:none;opacity:.7;}",
  ".kp-pmove:hover{border-color:var(--p-primary-color,#4a7dff);color:var(--p-primary-color,#4a7dff);opacity:1;}",
  ".kp-pdel{border:0;background:transparent;color:var(--fg-color,#e7e7ea);font:inherit;font-size:14px;line-height:1;",
  "padding:2px 4px;cursor:pointer;opacity:.5;flex:none;}",
  ".kp-pdel:hover{color:var(--error-text,#ff7a7a);opacity:1;}",
  ".kp-drag{cursor:grab;flex:none;opacity:.4;font-size:11px;line-height:1;user-select:none;padding:2px 1px;}",
  ".kp-drag:hover{opacity:.85;}",
  ".kp-pickrow.kp-dragging{opacity:.55;border-style:dashed;}",
  ".kp-pickrow.kp-orphan{border-style:dashed;}",
  ".kp-orbadge{flex:none;width:13px;height:13px;border-radius:50%;font-size:9px;line-height:13px;text-align:center;",
  "background:rgba(255,170,60,.22);color:#ffb454;font-weight:700;}",
  ".kp-pickfoot{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;opacity:.62;}",
  ".kp-pclear{border:1px solid var(--interface-stroke,#3a3a44);background:transparent;color:inherit;",
  "font:inherit;font-size:11px;padding:3px 7px;border-radius:6px;cursor:pointer;opacity:.8;}",
  ".kp-pclear:hover{border-color:var(--error-text,#ff7a7a);color:var(--error-text,#ff7a7a);opacity:1;}",
  // 「用户看到的样子」预览：照着应用界面的样子摆一遍，纯展示，不能操作
  ".kp-pv{border:1px solid var(--interface-stroke,#3a3a44);border-radius:10px;padding:0 10px;",
  "background:var(--comfy-menu-bg,#23232b);margin-top:2px;}",
  ".kp-pv>summary{cursor:pointer;font-size:11.5px;padding:8px 0;opacity:.8;list-style:none;}",
  ".kp-pv>summary::-webkit-details-marker{display:none;}",
  ".kp-pv>summary:before{content:'▸ ';opacity:.7;}",
  ".kp-pv[open]>summary:before{content:'▾ ';}",
  ".kp-pv-body{display:flex;flex-direction:column;gap:9px;padding:2px 0 11px;}",
  ".kp-pv-name{font-size:12.5px;font-weight:600;}",
  ".kp-pv-desc{font-size:11px;opacity:.6;margin-top:2px;}",
  ".kp-pv-field{display:flex;flex-direction:column;gap:3px;}",
  ".kp-pv-lab{font-size:11px;opacity:.85;}",
  ".kp-pv-in{border:1px solid var(--interface-stroke,#3a3a44);border-radius:7px;padding:6px 8px;",
  "font-size:11px;opacity:.72;background:var(--content-bg,#1b1b22);min-height:14px;overflow:hidden;",
  "text-overflow:ellipsis;white-space:nowrap;}",
  ".kp-pv-area{min-height:52px;white-space:pre-wrap;line-height:1.45;max-height:96px;}",
  ".kp-pv-sw{width:34px;height:18px;border-radius:9px;background:var(--interface-stroke,#3a3a44);position:relative;}",
  ".kp-pv-sw:after{content:'';position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;",
  "background:var(--fg-color,#e7e7ea);opacity:.75;}",
  ".kp-pv-up{border:1px dashed var(--interface-stroke,#3a3a44);border-radius:8px;padding:14px 8px;",
  "text-align:center;font-size:11px;opacity:.6;}",
  ".kp-pv-run{border:1px solid var(--p-primary-color,#4a7dff);background:var(--p-primary-color,#4a7dff);",
  "color:#fff;border-radius:8px;padding:7px;text-align:center;font-size:11.5px;opacity:.85;margin-top:2px;}",
  // 画布上的勾选框层（照官方 App Builder 的样子）：一层透明蒙层，里面每个参数一格小方框
  ".kp-layer{position:fixed;inset:0;pointer-events:none;z-index:40;}",
  // 点选时给每个参数行让出左侧一条：方框落在这条里，参数名整体右移，和官方构建器一致
  "body.kp-picking .lg-node-widgets .lg-node-widget{padding-left:24px;}",
  "body.kp-picking .lg-node-widgets .kp-indent{padding-left:24px;}",
  ".kp-hit{position:absolute;box-sizing:border-box;border-radius:3px;border:1.5px solid rgba(255,255,255,.5);",
  "background:rgba(18,18,26,.72);pointer-events:auto;cursor:pointer;display:flex;align-items:center;justify-content:center;",
  "transition:background .08s,border-color .08s;}",
  ".kp-hit:hover{border-color:#7aa2ff;background:rgba(59,130,246,.28);}",
  ".kp-hit.kp-hi{border-color:#fff;box-shadow:0 0 0 3px rgba(122,162,255,.55);}",
  ".kp-hit.kp-on{background:#3579f6;border-color:#3579f6;}",
  ".kp-hit.kp-on::after{content:'';width:50%;height:26%;border-left:2px solid #fff;border-bottom:2px solid #fff;",
  "transform:rotate(-45deg) translateY(-15%);}",
  ".kp-hit.kp-part{background:rgba(53,121,246,.55);border-color:#3579f6;}",
  ".kp-hit.kp-part::after{content:'';width:50%;height:2px;border-radius:1px;background:#fff;}",
  ".kp-hit.kp-nodehit{border-radius:4px;z-index:1;}",
  ".kp-pv-dg{display:flex;flex-direction:column;gap:5px;}",
  ".kp-pv-dgrow{border:1px solid var(--interface-stroke,#3a3a44);border-radius:8px;padding:6px 7px;",
  "display:flex;flex-direction:column;gap:4px;}",
  ".kp-pv-dghd{font-size:10.5px;opacity:.6;}",
  ".kp-pv-dgf{padding:4px 7px;min-height:12px;}",
  ".kp-selbox{position:absolute;box-sizing:border-box;border:2px solid #3579f6;border-radius:7px;",
  "background:rgba(53,121,246,.10);pointer-events:none;}",
  ".kp-selbox.kp-sel-hi{border-style:dashed;border-width:1.5px;border-color:rgba(140,180,255,.85);background:rgba(53,121,246,.05);}",
].join("");

let kpCssDone = false;
function ensurePackCss() {
  if (kpCssDone || document.getElementById("kp-css")) {
    kpCssDone = true;
    return;
  }
  const s = document.createElement("style");
  s.id = "kp-css";
  s.textContent = KPCSS;
  document.head.appendChild(s);
  kpCssDone = true;
}

let kpOverlay = null;
let kpUnsubRepaint = null;   // 面板常驻/浮层共用：关闭或重建时注销语言订阅
let kpUnhookPick = null;     // 点选模式挂在 window 上的监听器（关面板时必须摘掉）
let kpRefreshTimer = null;   // 侧栏面板的工作流切换监视器
let kpOpenGraph = "";        // 打开面板时的工作流 id；生成前复核，防止拿着旧候选打包
// 切完源工作流后面板会整块重建（候选必须按新画布重新收集），重建完要自动回到原来那个应用。
// 这里存一下它的 id，由 loadApps 消费一次就清空。
let kpRestoreApp = "";
function kpOnKey(e) { if (e.key === "Escape") closePackPanel(); }

function kpGraphKey() {
  const g = app.graph;
  return String((g && g.id) || "none");
}

function stopPackPanelRuntime() {
  if (kpRefreshTimer) { clearInterval(kpRefreshTimer); kpRefreshTimer = null; }
  if (kpUnsubRepaint) { kpUnsubRepaint(); kpUnsubRepaint = null; }
  if (kpUnhookPick) { kpUnhookPick(); kpUnhookPick = null; }
}

function closePackPanel() {
  // 侧栏面板由 ComfyUI 页签托管，这里只负责关闭浮层
  if (!kpOverlay) return;
  stopPackPanelRuntime();
  kpOverlay.remove();
  kpOverlay = null;
  kpOpenGraph = "";
  document.removeEventListener("keydown", kpOnKey, true);
}

function kpToast(msg, isErr) {
  const el = document.createElement("div");
  el.className = "kp-toast" + (isErr ? " kp-err" : "");
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => { el.classList.add("kp-show"); }, 10);
  setTimeout(() => { el.classList.remove("kp-show"); setTimeout(() => el.remove(), 300); }, 2800);
}

function kpPreview(v, widget) {
  if (widget === "kedou_av") {
    try {
      const st = JSON.parse(String(v || "{}"));
      const name = (it) => it && it.filename ? String(it.filename).split("/").pop() : "";
      const videos = Array.isArray(st.videos) ? st.videos : (st.video ? [st.video] : []);
      const audios = Array.isArray(st.audios) ? st.audios : (st.audio ? [st.audio] : []);
      const parts = [];
      if (videos.length) parts.push(videos.slice(0, 2).map(name).join(" + ") + (videos.length > 2 ? " +" + videos.length : ""));
      if (audios.length) parts.push(audios.slice(0, 2).map(name).join(" + ") + (audios.length > 2 ? " +" + audios.length : ""));
      return parts.join(" / ") || t("(not selected)");
    } catch (_) { return t("(not selected)"); }
  }
  if (widget === "image" || widget === "kedou_media" || widget === "video" || widget === "audio") {
    const s = String(v == null ? "" : v);
    return (s.split("/").pop() || t("(not selected)")).slice(0, 40);
  }
  // 边界框：值是一串框对象，直接 JSON 出来是一屏括号，看不出有几个框
  if (widget === "bbox") {
    const n = Array.isArray(v) ? v.length : 0;
    return n ? t("{n} box(es)", { n }) : t("(empty)");
  }
  if (widget === "dynamic_group") {
    const n = Array.isArray(v) ? v.length : 0;
    return n ? t("{n} row(s)", { n }) : t("(empty)");
  }
  if (v === true || v === false) return String(v);
  if (v == null) return t("(empty)");
  let s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.length > 40 ? s.slice(0, 40) + "…" : s;
}

// 「提示词框」复合控件：提示词主体输入 -> 同节点里承载用途的输入名（没有则空串）。
// 与 KedouImageLoader / LoadImage 两处品牌特判同性质：只认本家节点，不按应用推断。
function promptUsageOf(ntype, name) {
  return (ntype === "KedouPromptBox" && name === "prompt_state") ? "usage" : "";
}

// 「创建边界框」那几个控件的默认标题都是内部名字（真机是「编辑器状态」），
// 打包时换成类型名 —— 应用面板上不该出现一个用户看不懂的参数名。
const BBOX_INTERNAL_LABELS = /^(编辑器状态|边界框状态|editor_state|last_incoming|editor state)$/i;

// ComfyUI 1.55 的控件 canonical 类型与别名（前端 vA 注册表）。
// 真机 widget.type 是 "number"/"combo"/"toggle"/"customtext" 这类小写名，
// 不是 INPUT_TYPES 里的 "INT"/"FLOAT"；旧版只认大写，数值框就会退化成文本。
// 值为 null 的：按钮、预览、曲线、3D 等专用控件，不适合打包成参数。
const KP_WIDGET_KIND = {
  int: "number", float: "number", number: "number", slider: "number", gradientslider: "number",
  boolean: "toggle", toggle: "toggle",
  combo: "combo", asset: "combo",
  string: "text", text: "text", textarea: "text", multiline: "text", customtext: "text",
  color: "text",
  button: null, chart: null, imagecompare: null, galleria: null, markdown: null,
  progresstext: null, textpreview: null, text_preview: null,
  audiorecord: null, audioui: null, audio_ui: null,
  load3d: null, load3dadvanced: null, camerainfo: null, cameraangle: null,
  imagecrop: null,
  // 「创建边界框」节点的框选控件：值是 [{x,y,width,height,metadata}]。
  // 它既不是数字也不是文本，打包时给独立类型 bbox，应用里渲染成能拖框的画布。
  boundingbox: "bbox", boundingboxes: "bbox",
  curve: null, painter: null, compositor: null, range: null, videoedit: null,
  colors: null, resolutionpreview: null,
  legacy: "",                    // 未知的旧控件：交给值/选项兜底
};

function widgetKind(type) {
  const t = String(type || "").toLowerCase();
  return Object.prototype.hasOwnProperty.call(KP_WIDGET_KIND, t)
    ? KP_WIDGET_KIND[t] : undefined;
}

function suggestWidget(node, w) {
  const ntype = node.type || node.comfyClass || "";
  if (ntype === "KedouImageLoader" && w.name === "media_state") return "kedou_media";
  if (ntype === "KedouAVLoader" && w.name === "media_state") return "kedou_av";
  if (ntype === "LoadImage" && w.name === "image") return "image";
  // 视频 / 音频素材：只列「名字和后缀对不上」的几处（VHS 的控件叫 video、原生叫 file/audio），
  // 其余靠下面的后缀表兜底 —— 与后端 pack.py 的 _suggest_widget 同一套规则，两边必须一致。
  if (ntype === "VHS_LoadVideo" && w.name === "video") return "video";
  if (ntype === "LoadVideo" && w.name === "file") return "video";
  if ((ntype === "VHS_LoadAudio" || ntype === "LoadAudio") && w.name === "audio") return "audio";
  if (promptUsageOf(ntype, w.name)) return "prompt";
  const kind = widgetKind(w.type);
  // 普通下拉也要先过一遍后缀表：真机 combo 的 w.type 就是 "combo"，直接 return 的话
  // 下面那条后缀兜底永远走不到，视频/音频只能靠上面几个写死节点名认（与后端 pack.py 同规则）
  if (kind === "combo") return mediaKindOfChoices(comboValuesOf(w)) || "combo";
  if (kind) return kind;         // null/""/undefined 继续往下兜底
  // 自定义类型名（如 ResolutionSelector 的 aspect_ratio）：控件对象里有选项列表就是下拉，
  // 不应按类型名推断：判为 text 会使应用中的下拉退化为输入框
  const vals = comboValuesOf(w);
  if (vals && vals.length) return mediaKindOfChoices(vals) || "combo";
  // 有些插件把数值/布尔塞进自定义控件，类型名认不出时按值兜底
  if (typeof w.value === "boolean") return "toggle";
  if (typeof w.value === "number") return "number";
  return "text";
}

// 选项**全部**是视频/音频文件名时判成素材控件，否则空串（混着图片的一律不猜）。
// 后缀是最硬的信号：VHS 升版、原生改 schema、别人 fork 一个加载节点，后缀都不会变。
const KP_VIDEO_EXTS = [".mp4", ".webm", ".mkv", ".mov", ".m4v", ".avi", ".ogv"];
const KP_AUDIO_EXTS = [".flac", ".wav", ".mp3", ".ogg", ".m4a", ".opus", ".aac"];
function mediaKindOfChoices(vals) {
  const names = (vals || []).filter((x) => typeof x === "string" && x).map((x) => x.toLowerCase());
  if (!names.length) return "";
  if (names.every((n) => KP_VIDEO_EXTS.some((e) => n.endsWith(e)))) return "video";
  if (names.every((n) => KP_AUDIO_EXTS.some((e) => n.endsWith(e)))) return "audio";
  return "";
}

// 真机 combo 选项列表：标准在 w.options.values；个别插件给函数（动态生成），调用一次取回
function comboValuesOf(w) {
  const o = w && w.options;
  if (!o) return null;
  let v = o.values;
  if (typeof v === "function") {
    try { v = v(); } catch (_e) { return null; }
  }
  return Array.isArray(v) ? v : null;
}

// 动态分组（ComfyUI 的 COMFY_DYNAMICGROUP_V3，如 LoadLoraModel.loras）：
// 节点控件里有一个隐藏的行数控制器（名字 = 组名，options.min/max 就是行数上下限）、
// 一个分组提示控件「组名.$notice」（label 是组名 "LoRA"），以及每行若干
// `组名.<行号>.<字段>` 的字段控件。打包时整组只出一个 dynamic_group 候选
// （应用端渲染成可增删的列表），行内字段不再逐个列出。
function dynamicGroupsOf(node, widgets) {
  const rowFields = new Map();      // 组名 -> Map(行号 -> [{w, fid}])
  for (const w of widgets) {
    const nm = w && w.name;
    if (!nm || typeof nm !== "string") continue;
    const m = /^(.+)\.(\d+)\.([^.]+)$/.exec(nm);
    if (!m) continue;
    if (!rowFields.has(m[1])) rowFields.set(m[1], new Map());
    const rows = rowFields.get(m[1]);
    const idx = Number(m[2]);
    if (!rows.has(idx)) rows.set(idx, []);
    rows.get(idx).push({ w, fid: m[3] });
  }
  const groups = [];
  const fieldNames = new Set();
  for (const [gname, rows] of rowFields) {
    const ctrl = widgets.find((w) => w && w.name === gname && w.options
      && typeof w.options.min === "number" && typeof w.options.max === "number");
    if (!ctrl) continue;
    const idxs = Array.from(rows.keys()).sort((a, b) => a - b);
    const first = rows.get(idxs[0]) || [];
    if (!first.length) continue;
    const template = first.map(({ w, fid }) => {
      const kind = suggestWidget(node, w);
      const f = { id: fid, label: fid, widget: kind, default: w.value };
      if (kind === "number") {
        const o = w.options || {};
        if (typeof o.min === "number") f.min = o.min;
        if (typeof o.max === "number") f.max = o.max;
        if (typeof o.step === "number") f.step = o.step;
        if (f.default == null) f.default = 0;
      } else if (kind === "combo") {
        const vals = comboValuesOf(w);
        f.options = vals ? vals.slice() : [];
        if (f.default == null) f.default = f.options[0] || "";
      } else if (kind === "toggle") {
        if (typeof f.default !== "boolean") f.default = !!f.default;
      } else if (f.default == null) {
        f.default = "";
      }
      return f;
    });
    const defaultRows = idxs.map((i) => {
      const row = {};
      for (const f of template) {
        const hit = (rows.get(i) || []).find((x) => x.fid === f.id);
        row[f.id] = hit ? hit.w.value : f.default;
      }
      return row;
    });
    const notice = widgets.find((w) => w && w.name === gname + ".$notice");
    const groupName = (notice && notice.label) ? String(notice.label) : gname;
    for (const rowsMap of rows.values()) for (const it of rowsMap) fieldNames.add(it.w.name);
    groups.push({
      node: String(node.id), input: gname, widget: "dynamic_group",
      default: defaultRows, template, min: Math.max(0, Math.round(ctrl.options.min)),
      max: Math.max(1, Math.round(ctrl.options.max)),
      label: groupName, node_type: node.type || node.comfyClass || "",
      node_title: (node.title || "").trim(),
      valuePreview: kpPreview(defaultRows, "dynamic_group"),
    });
  }
  return { groups, fieldNames };
}

function collectCandidates() {
  const nodes = (app.graph && app.graph._nodes) || [];
  const out = [];
  for (const node of nodes) {
    if (node.mode !== 0) continue;                 // 跳过被静音（NEVER / bypass）的节点
    const ntype = node.type || node.comfyClass || "";
    const title = (node.title || "").trim();
    const widgets = node.widgets || [];
    // 动态分组整组收成一个候选，行内字段（组名.<行>.<字段>）不再逐个列
    const { groups: dgGroups, fieldNames: dgFields } = dynamicGroupsOf(node, widgets);
    // 被「提示词框」吸收的输入不再单独列为候选（否则应用里会出现两个用途下拉）
    const absorbed = new Set();
    for (const w of widgets) {
      const u = promptUsageOf(ntype, w && w.name);
      if (u) absorbed.add(u);
    }
    for (const w of widgets) {
      if (!w || !w.name) continue;
      if (dgFields.has(w.name)) continue;
      if (w.name === "control_after_generate" || w.type === "control_after_generate") continue;
      // 「创建边界框」画布的内部状态：记录上一次从上游吃到什么，用来判断要不要重新初始化画布。
      // 它跟着框数据一起序列化，但露到应用面板上就是个纯噪音参数（而且改了会让画布重置）。
      if (w.name === "last_incoming") continue;
      if (absorbed.has(w.name)) continue;
      // DOM 控件是节点自绘的面板 UI 本身（图片选择器 / 提示词输入框），没有值，不能当参数
      if (w.type === "div" || w.name === "kedou_media" || w.name === "kedou_promptbox") continue;
      const special = (ntype === "KedouImageLoader" || ntype === "KedouAVLoader") && w.name === "media_state";
      if (w.type === "converted-widget" && !special) continue;  // 隐藏格
      // 已转换为输入且连着上游的 widget：值由上游驱动，打包成可调参数会在运行时破坏连线，故不提供勾选
      if (w.type === "converted-widget" && Array.isArray(node.inputs)
          && node.inputs.some((inp) => inp && inp.name === w.name && inp.link != null)) continue;
      const opt = w.options && typeof w.options === "object" ? w.options : {};
      const kind0 = widgetKind(w.type);
      if (!special) {
        // 按钮 / 预览 / 曲线 / 3D 等专用控件不是参数；不进应用面板
        if (kind0 === null) continue;
        // 不随工作流序列化、只在画布或属性面板展示的控件也不适合打包
        if (opt.serialize === false || opt.canvasOnly) continue;
        // hideInPanel 只是「别在节点的属性面板里显示」这个 UI 提示，**不等于这个值没用** ——
        // 「创建边界框」的 editor_state 就带着它（真机实测 hideInPanel:true），
        // 而它正是要打包的东西。只对 bbox 放行，其余保持原样。
        if (opt.hideInPanel && kind0 !== "bbox") continue;
      }
      const widget = suggestWidget(node, w);
      // 能力采集与建议类型解耦：选项/范围/多行一律从真机控件对象取下来存进候选，
      // 用户手动改控件类型（如文本→下拉）时能力不丢：仅按建议类型采集时，
      // 自定义类型名的下拉（ResolutionSelector 的 aspect_ratio）会落为空输入框
      let min, max, step;
      if (typeof opt.min === "number") min = opt.min;
      if (typeof opt.max === "number") max = opt.max;
      if (typeof opt.step === "number") step = opt.step;
      const options = comboValuesOf(w) ? comboValuesOf(w).slice() : null;
      const rawType = String(w.type || "").toLowerCase();
      // customtext / multiline / textarea 没带 options.multiline，但它们在应用里应是多行文本框
      const multiline = !!opt.multiline || rawType === "customtext"
        || rawType === "multiline" || rawType === "textarea";
      // 复合控件的能力项一起存进候选：用户把建议类型改掉再改回来时不丢用途信息
      const usage = promptUsageOf(ntype, w.name);
      let usageInput, usageOptions, usageDefault;
      if (usage) {
        const uw = widgets.find((x) => x && x.name === usage);
        usageInput = usage;
        const uv = uw ? comboValuesOf(uw) : null;
        if (uv && uv.length) usageOptions = uv.slice();
        usageDefault = uw ? uw.value : undefined;
      }
      // 控件自己的标题（本地化 label），不是节点标题；没有就用控件名
      let label = String(w.label || w.displayName || w.name || "").trim() || w.name;
      // 「编辑器状态」这种内部名字换成人话（边界框）
      if (widget === "bbox" && BBOX_INTERNAL_LABELS.test(label)) label = t("Bounding boxes");
      // 边界框要连带画布尺寸：框是像素坐标，应用里按别的比例画完再交给节点，
      // 坐标就全歪了。width/height 就在同一个节点上，顺手取。
      let canvasW, canvasH;
      if (widget === "bbox") {
        const ww = widgets.find((x) => x && x.name === "width");
        const wh = widgets.find((x) => x && x.name === "height");
        if (ww && typeof ww.value === "number") canvasW = ww.value;
        if (wh && typeof wh.value === "number") canvasH = wh.value;
      }
      out.push({
        node: String(node.id), input: w.name, widget, default: w.value,
        node_type: ntype, node_title: title,
        min, max, step, options, multiline,
        usage_input: usageInput, usage_options: usageOptions, usage_default: usageDefault,
        canvas_w: canvasW, canvas_h: canvasH,
        label,
        valuePreview: kpPreview(w.value, widget),
      });
    }
    for (const g of dgGroups) out.push(g);
  }
  return out;
}

// 应用名默认取工作流名字：新建/未保存的占位名不算，退回 untitled。
// 顺序：页签上的名字 → 文件名 → 图标题（官方 .app.json 里有）。
function defaultAppName() {
  const strip = (s) => String(s == null ? "" : s).trim()
    .replace(/\.kapp\.json$/i, "")
    .replace(/\.app\.json$/i, "")
    .replace(/\.json$/i, "")
    .replace(/\.kapp$/i, "");
  const placeholder = (s) => !s || /^unsaved/i.test(s) || /^untitled$/i.test(s)
    || /^未保存/.test(s) || /^未命名/.test(s);
  const pick = (s) => { const v = strip(s); return placeholder(v) ? "" : v; };
  try {
    const mgr = app.extensionManager && app.extensionManager.workflow;
    const wf = (mgr && mgr.activeWorkflow) || (app.workflowManager && app.workflowManager.activeWorkflow);
    if (wf) {
      const base = wf.path ? String(wf.path).split("/").pop() : "";
      const v = pick(wf.name) || pick(wf.filename) || pick(wf.fullFilename) || pick(base);
      if (v) return v;
    }
  } catch (_) { /* ignore */ }
  try {
    const g = app.graph;
    if (g) { const v = pick(g.title); if (v) return v; }
  } catch (_) { /* ignore */ }
  return "untitled";
}

// 这里原来有个 currentWorkflowRel()：读 ComfyUI 的 activeWorkflow.path 来记 kapp 的 source。
// 2026-10-26 删掉 —— 它只对「已经存成磁盘文件」的工作流有值，新建画布直接打包拿到空串，
// 包就永远不记得自己从哪来。现在改成打包时自己把画布另存一份到应用归档目录，
// 不再问 ComfyUI「你这张图存过盘没有」。

function kpGroupCandidates() {
  const graph = app.rootGraph || app.graph;
  return Array.from(graph.groups || graph._groups || []).map((group, index) => {
    // boundingRect 这个 getter 会先把布局 store 里的最新尺寸同步进来，_bounding 可能是旧的
    const bounds = group.boundingRect || group._bounding;
    const nodes = (graph.nodes || graph._nodes || []).filter((node) => {
      const r = node.boundingRect;
      const x = r[0] + r[2] / 2, y = r[1] + r[3] / 2;
      return bounds && x >= bounds[0] && x <= bounds[0] + bounds[2]
        && y >= bounds[1] && y <= bounds[1] + bounds[3];
    });
    return {
      id: "group-" + String(group.id ?? index),
      label: String(group.title || t("Untitled group")),
      nodes: nodes.map((node) => String(node.id)),
      hasSubgraph: nodes.some((node) => !!node.subgraph),
    };
  });
}

async function kpGroupPrompt(switches) {
  const root = app.rootGraph || app.graph;
  const workflow = root.serialize();
  const candidates = kpGroupCandidates();
  const chosen = switches.map((item) => {
    const group = candidates.find((candidate) => candidate.id === item.id);
    if (!group) throw new Error(t("Group \"{name}\" is no longer on this canvas.", { name: item.label }));
    if (group.hasSubgraph && item.mode === "bypass") {
      throw new Error(t("Group \"{name}\" contains a subgraph; use Disable, or move the processing nodes into a main-canvas group to use Skip.", { name: item.label }));
    }
    return { ...item, members: group.nodes };
  });
  // 独立图上启用成员，才能把默认关闭的节点也打进包；绝不切换用户画布的 mode。
  const graph = new root.constructor();
  try {
    graph.configure(JSON.parse(JSON.stringify(workflow)));
    const enabled = new Set(chosen.flatMap((item) => item.members));
    const ports = {};
    const visit = (current, prefix = "", force = false) => {
      for (const node of current._nodes || []) {
        const id = prefix + String(node.id);
        const active = force || (!prefix && enabled.has(id));
        if (active) node.mode = 0;
        if (node.subgraph) {
          visit(node.subgraph, id + ":", active);
        } else {
          ports[id] = {
            inputs: (node.inputs || []).map((slot) => ({ name: slot.name, type: String(slot.type ?? "*") })),
            outputs: (node.outputs || []).map((slot) => String(slot.type ?? "*")),
          };
        }
      }
    };
    visit(graph);
    const prompt = await app.graphToPrompt(graph);
    const output = prompt.output || {};
    const groups = chosen.map(({ members, ...item }) => {
      const nodes = Object.keys(output).filter((id) => members.some((member) => id === member || id.startsWith(member + ":")));
      if (!nodes.length) throw new Error(t("Group \"{name}\" has no executable nodes.", { name: item.label }));
      return { ...item, nodes };
    });
    const groupNodes = {};
    for (const id of Object.keys(output)) {
      if (!ports[id]) throw new Error(t("Cannot map execution node {id} to the canvas.", { id }));
      groupNodes[id] = ports[id];
    }
    return { output, workflow, groups, groupNodes };
  } finally {
    graph.clear();
  }
}

function openPackPanel(hostEl) {
  ensurePackCss();
  const sidebar = !!hostEl;                         // 侧栏模式：内容直接挂进页签元素
  const gkey = kpGraphKey();
  if (sidebar) {
    if (hostEl.dataset.kpMounted && hostEl.dataset.kpGraph === gkey) return;
    // 工作流切了：清掉旧候选，按新图重建
    hostEl.dataset.kpMounted = "1";
    hostEl.dataset.kpGraph = gkey;
    hostEl.innerHTML = "";
  } else if (kpOverlay) return;                     // 面板已开，不叠加
  stopPackPanelRuntime();
  kpOpenGraph = gkey;

  const ov = sidebar ? null : document.createElement("div");
  if (ov) ov.className = "kp-ov";
  const panel = document.createElement("div");
  panel.className = "kp-panel" + (sidebar ? " kp-inset" : "");

  const hd = document.createElement("div");
  hd.className = "kp-hd";
  const titleEl = document.createElement("b");
  titleEl.textContent = t("Pack app");
  const x = document.createElement("button");
  x.className = "kp-x";
  x.textContent = "×";
  x.onclick = closePackPanel;
  hd.append(titleEl, x);

  const body = document.createElement("div");
  body.className = "kp-body";

  // ---- 已打包的应用列表 ----
  // 原来是一个「编辑已有应用」下拉：看得到名字，看不到有几个参数，也没法删。
  // 现在铺成列表，一行一个包，右边三个动作：工作流（在新页签打开它的来源图）、编辑、删除。
  const listField = document.createElement("div");
  listField.className = "kp-field";
  const listHd = document.createElement("div");
  listHd.className = "kp-applist-hd";
  const appCount = document.createElement("span");
  const newBtn = document.createElement("button");
  newBtn.className = "kp-tbtn";
  newBtn.textContent = t("New");
  newBtn.title = t("Start a new app from the current workflow");
  listHd.append(appCount, newBtn);
  const appListEl = document.createElement("div");
  appListEl.className = "kp-applist";
  listField.append(listHd, appListEl);

  // 编辑态提示：保存会写回原文件，跟「生成新包」是两回事，得说清楚
  const editHint = document.createElement("div");
  editHint.className = "kp-pickhint kp-edithint";
  editHint.style.display = "none";

  const nameField = document.createElement("div");
  nameField.className = "kp-field";
  const nameLab = document.createElement("label");
  nameLab.textContent = t("App name");
  const nameInput = document.createElement("input");
  nameInput.value = defaultAppName();
  // 名字还没被用户改过时跟着工作流走：换工作流后面板自动换成新名字
  let nameAuto = true;
  nameInput.addEventListener("input", () => { nameAuto = false; });
  nameField.append(nameLab, nameInput);

  const descField = document.createElement("div");
  descField.className = "kp-field";
  const descLab = document.createElement("label");
  descLab.textContent = t("Description (optional)");
  const descInput = document.createElement("input");
  descInput.placeholder = t("One sentence describing what this app does");
  descField.append(descLab, descInput);

  // 这里原来有个「输出格式」下拉（kapp / 官方 .app.json）。
  // 2026-10-26 用户要求删掉：现在只产 kapp，官方那套已经不参与，留个只有一项的下拉是噪音。
  // 后端 /ps/pack/app 接口保留（启动器还认 .app.json 文件），只是面板不再提供入口。

  const graphField = document.createElement("label");
  graphField.className = "kp-chk";
  graphField.style.display = "none";
  const graphCb = document.createElement("input");
  graphCb.type = "checkbox";
  const graphSpan = document.createElement("span");
  graphSpan.textContent = t("Update graph from current workflow");
  graphField.append(graphCb, graphSpan);

  const err = document.createElement("div");
  err.className = "kp-err";

  const ft = document.createElement("div");
  ft.className = "kp-ft";
  const gen = document.createElement("button");
  gen.className = "kp-gen";
  gen.textContent = t("Generate app package");
  ft.appendChild(gen);

  const pickPane = document.createElement("div");
  pickPane.className = "kp-pane";
  // 点选状态：打开面板时**默认关**，用户自己点一下才开（2026-10-26 用户要求）。
  // 状态只有这一个源头 —— 按钮文案 / 高亮 / 画布蒙层都从它派生。
  // 以前这里写死 `t("Picking is on")` 而 hookPick 又从没在开面板时调过：
  // 按钮说「已开启」、实际点画布没反应，点一下反倒变「已关闭」。
  let pickOn = false;
  let pickHooked = false;
  // 开关按钮 + 用法说明：说明默认收起来，鼠标悬浮在按钮上才浮出来。
  // 原来是常驻一行灰字，占地方又吵 —— 2026-10-26 用户要求改成悬浮显示。
  const pickTop = document.createElement("div");
  pickTop.className = "kp-picktop";
  const pickSwitch = document.createElement("button");
  pickSwitch.className = "kp-tbtn";
  pickSwitch.textContent = pickOn ? t("Picking is on") : t("Picking is off");
  const pickHint = document.createElement("div");
  pickHint.className = "kp-pickhint kp-picktip";
  pickHint.textContent = t("Click a parameter on the canvas to add it; click again to remove it. Or tick the little box on its left.");
  pickTop.append(pickSwitch, pickHint);
  const pickList = document.createElement("div");
  pickList.className = "kp-picklist";
  // 清单底下：几条 + 一键清空
  const pickFoot = document.createElement("div");
  pickFoot.className = "kp-pickfoot";
  const pickCount = document.createElement("span");
  const pickClear = document.createElement("button");
  pickClear.className = "kp-pclear";
  pickClear.textContent = t("Clear all");
  pickClear.title = t("Remove every picked parameter; the canvas is untouched");
  pickFoot.append(pickCount, pickClear);
  // 「用户看到的样子」：照应用的样子把清单摆一遍，纯预览，点不动
  const previewEl = document.createElement("details");
  previewEl.className = "kp-pv";
  const previewSum = document.createElement("summary");
  const previewBody = document.createElement("div");
  previewBody.className = "kp-pv-body";
  previewEl.append(previewSum, previewBody);
  try { previewEl.open = localStorage.getItem("kedou.pack.pv") !== "0"; } catch (_) { /* ignore */ }
  previewEl.addEventListener("toggle", () => {
    try { localStorage.setItem("kedou.pack.pv", previewEl.open ? "1" : "0"); } catch (_) { /* ignore */ }
  });
  let groupSwitches = [];
  const groupField = document.createElement("div");
  groupField.className = "kp-groups";
  const groupAdd = document.createElement("button");
  groupAdd.className = "kp-tbtn kp-group-add";
  groupAdd.textContent = t("Add group switch");
  const groupSelect = document.createElement("select");
  groupSelect.className = "kp-lab kp-group-select";
  groupSelect.setAttribute("aria-label", t("Choose a canvas group"));
  groupSelect.hidden = true;
  const groupList = document.createElement("div");
  groupList.className = "kp-group-list";
  groupField.append(groupAdd, groupSelect, groupList);
  pickPane.append(pickTop, pickList, pickFoot, groupField, previewEl);

  body.append(listField, editHint, nameField, descField, graphField,
              pickPane, err);
  if (sidebar) {
    // 侧栏模式：无标题栏/遮罩/Esc，内容直接挂进页签
    panel.append(body, ft);
    try {
      // 面板自然高度常超页签可视区 —— 让页签容器自行滚动，否则「生成应用包」按钮会超出可视范围
      hostEl.style.overflowY = "auto";
      hostEl.style.maxHeight = "100%";
      hostEl.style.boxSizing = "border-box";
    } catch (_) { /* ignore */ }
    hostEl.appendChild(panel);
  } else {
    panel.append(hd, body, ft);
    ov.appendChild(panel);

    ov.onclick = (e) => { if (e.target === ov) closePackPanel(); };
    document.body.appendChild(ov);
    kpOverlay = ov;
    document.addEventListener("keydown", kpOnKey, true);
  }

  // ---- 收集候选 ----
  // 「全部选项」那张分组勾选表已经删掉了：能力全在「点选」里（画布上点参数即加减，
  // 清单里能改名 / 改控件 / 排序 / 删除）。那页只是同一批数据的第二份视图，纯负担。
  const candidates = collectCandidates();
  const rows = [];

  // 点选状态：pickOrder = 用户点选的先后顺序，kapp 里的参数就按它排。
  // syncPick / renderPick 在下面点选模块里赋值；updateCount 每变一次就刷新一遍。
  let pickOrder = [];
  let syncPick = () => {};
  let renderPick = () => {};
  let renderPreview = () => {};

  const updateCount = () => {
    syncPick();
    renderPick();
    // 一个参数都没勾时「生成」按钮变灰：省得点了才发现空清单
    gen.disabled = !rows.some((r) => r.cb.checked) && !groupSwitches.length;
    gen.classList.toggle("kp-gen-off", gen.disabled);
  };

  const renderGroups = () => {
    groupAdd.textContent = t("Add group switch");
    groupList.replaceChildren();
    for (const item of groupSwitches) {
      const row = document.createElement("div");
      row.className = "kp-group-row";
      row.dataset.group = item.id;
      const name = document.createElement("input");
      name.className = "kp-lab kp-group-name";
      name.value = item.label;
      name.setAttribute("aria-label", t("Switch name"));
      name.oninput = () => { item.label = name.value; renderPreview(); };
      const remove = document.createElement("button");
      remove.className = "kp-pdel";
      remove.textContent = "×";
      remove.title = t("Remove");
      remove.onclick = () => {
        groupSwitches = groupSwitches.filter((other) => other !== item);
        renderGroups(); updateCount();
      };
      const settings = document.createElement("div");
      settings.className = "kp-group-settings";
      const modeLabel = document.createElement("label");
      modeLabel.textContent = t("When off");
      const mode = document.createElement("select");
      mode.className = "kp-sel kp-group-mode";
      for (const [value, label] of [["bypass", "Skip"], ["mute", "Disable"]]) {
        const option = document.createElement("option");
        option.value = value; option.textContent = t(label);
        mode.appendChild(option);
      }
      mode.value = item.mode;
      mode.title = t("Skip: the group does not run, data passes straight through to the next node (ComfyUI Bypass). Disable: the group does not run and nothing is passed on, so downstream loses that input (ComfyUI Mute).");
      mode.onchange = () => { item.mode = mode.value; renderPreview(); };
      modeLabel.appendChild(mode);
      const defaultLabel = document.createElement("label");
      defaultLabel.className = "kp-chk";
      const checked = document.createElement("input");
      checked.type = "checkbox"; checked.checked = item.default;
      checked.className = "kp-group-default";
      checked.onchange = () => { item.default = checked.checked; renderPreview(); };
      defaultLabel.append(checked, document.createTextNode(t("Default on")));
      settings.append(modeLabel, defaultLabel);
      row.append(name, remove, settings);
      groupList.appendChild(row);
    }
  };
  groupAdd.onclick = () => {
    if (editing && !graphCb.checked) {
      err.textContent = t("To add a canvas group, enable Update graph from current workflow first.");
      return;
    }
    const choices = kpGroupCandidates().filter((item) => !groupSwitches.some((selected) => selected.id === item.id));
    groupSelect.replaceChildren(new Option(t("Choose a canvas group"), ""));
    for (const item of choices) {
      groupSelect.add(new Option(item.label + " · " + item.nodes.length, item.id));
    }
    groupSelect.hidden = !choices.length;
    err.textContent = choices.length ? "" : t("No more canvas groups to add. Create a group around the nodes first.");
    if (choices.length) groupSelect.focus();
  };
  groupSelect.onchange = () => {
    const item = kpGroupCandidates().find((candidate) => candidate.id === groupSelect.value);
    if (!item || groupSwitches.some((selected) => selected.id === item.id)) return;
    groupSwitches.push({ id: item.id, label: item.label, default: true, mode: item.hasSubgraph ? "mute" : "bypass", nodes: item.nodes });
    groupSelect.hidden = true;
    err.textContent = item.hasSubgraph
      ? t("This group contains a subgraph. Disable works here; Skip needs the processing nodes in a main-canvas group.") : "";
    renderGroups(); updateCount();
  };

  // 一行参数的数据载体。删掉列表页后不再有行 DOM —— lab / sel 只当状态容器，
  // 用户看到的输入框由 renderPick 每次重建（它会把值写回这里）。
  const addRow = (c) => {
    const cb = document.createElement("input");
    cb.type = "checkbox";
    const lab = document.createElement("input");
    lab.className = "kp-lab";
    lab.value = c.label;
    const sel = document.createElement("select");
    sel.className = "kp-sel";
    for (const opt of KP_WIDGETS) {
      const o = document.createElement("option");
      o.value = opt;
      o.textContent = t(KP_WIDGET_LABEL[opt] || opt);
      if (opt === c.widget) o.selected = true;
      sel.appendChild(o);
    }
    if (KP_WIDGETS.indexOf(c.widget) < 0) sel.value = "text";
    const entry = { cb, lab, sel, c, orphan: false, existingParam: null };
    rows.push(entry);
    cb.onchange = () => updateCount();
    return entry;
  };
  for (const c of candidates) addRow(c);
  updateCount();

  // ---- 点选：在画布上点参数即加/减，不用在列表里逐个比对 ----
  //
  // 命中靠 litegraph 自己的命中测试：调整鼠标坐标后 graph.getNodeOnPos + node.getWidgetOnPos，
  // 和 ComfyUI 构建器判断“鼠标悬停在哪一项”用的是同一套，缩放/滚动都自动正确。
  // 监听挂在 window 的捕获阶段：命中就拦下这次按下，litegraph 不会再当成拖控件/连线。
  // 自绘控件（图片框/提示词框）是 DOM 元素，canvas 上收不到，用 DOM 反查补上。
  const keyOf = (r) => String(r.c.node) + "|" + String(r.c.input);
  const rowMap = () => {
    const m = new Map();
    for (const r of rows) m.set(keyOf(r), r);
    return m;
  };
  syncPick = () => {
    const keys = rows.filter((r) => r.cb.checked).map(keyOf);
    for (let i = pickOrder.length - 1; i >= 0; i--) {
      if (keys.indexOf(pickOrder[i]) < 0) pickOrder.splice(i, 1);
    }
    for (const k of keys) if (pickOrder.indexOf(k) < 0) pickOrder.push(k);
  };

  // pickOn / pickHooked 在创建开关按钮那里就声明了（默认关），这里不再重复声明

  const toggleRow = (r) => {
    r.cb.checked = !r.cb.checked;
    updateCount();
    setTimeout(dropRowFocus, 0);
  };

  // 节点级全选 / 全不选：该节点下所有候选参数一起切（动态分组本身只占一行，整组一起变）
  const toggleNodeRows = (nodeId) => {
    const list = rows.filter((r) => String(r.c.node) === String(nodeId));
    if (!list.length) return;
    const allOn = list.every((r) => r.cb.checked);
    for (const r of list) r.cb.checked = !allOn;
    updateCount();
    setTimeout(dropRowFocus, 0);
  };

  const findRowByIds = (nodeId, names) => {
    const list = Array.isArray(names) ? names : [names];
    for (const r of rows) {
      if (String(r.c.node) !== String(nodeId)) continue;
      for (const n of list) {
        if (n && (r.c.input === n || r.c.widget === n)) return r;
      }
    }
    return null;
  };

  const domWidgetAt = (t) => {
    for (const n of (app.graph && app.graph.nodes) || []) {
      for (const w of n.widgets || []) {
        const el = w && w.element;
        if (el && (el === t || (el.contains && el.contains(t)))) return { node: n, widget: w };
      }
    }
    return null;
  };

  const rowH = (w) => {
    const ch = w && w.computedHeight;
    if (typeof ch === "number" && ch > 0) return ch;
    return (w && w.height) || 20;
  };

  // 新版 Vue 节点渲染里，节点卡片是真 DOM：每个画出来的参数行是一个 .lg-node-widget 元素，
  // 但控件对象上没有行坐标（.y / computedHeight 是老布局的估算值，行高、多行框、折叠高级输入
  // 一改就错位），所以位置和命中一律以行元素为准。
  // 行元素上没有名字，只有显示名；按「显示名 + 顺序」和面板里的候选行做一次序列对齐，
  // 就知道每行对应哪个参数（有控件被折叠/被连线顶掉时顺序会对不上，靠对齐一次补上）。
  const rowLabelText = (rowEl) => {
    try {
      for (const e of rowEl.querySelectorAll("*")) {
        if (e.childElementCount === 0) {
          const s = (e.textContent || "").trim();
          if (s) return s;
        }
      }
    } catch (_) { /* ignore */ }
    return "";
  };

  const alignRows = (els, cands) => {
    const n = els.length, m = cands.length;
    if (!n || !m) return null;
    const le = els.map(rowLabelText);
    const lc = cands.map((c) => String(c.lab.value || c.c.label || "").trim());
    const NEG = -1e9;
    const dp = [];
    for (let i = 0; i <= n; i++) dp.push(new Array(m + 1).fill(NEG));
    dp[0][0] = 0;
    for (let i = 0; i <= n; i++) {
      for (let j = 0; j <= m; j++) {
        if (!i && !j) continue;
        let best = NEG;
        if (j > 0) best = Math.max(best, dp[i][j - 1]);          // 这个控件没画出来（跳过）
        if (i > 0 && j > 0 && dp[i - 1][j - 1] > NEG / 2) {
          const same = le[i - 1] && lc[j - 1] && le[i - 1] === lc[j - 1] ? 4 : 0;
          best = Math.max(best, dp[i - 1][j - 1] + same);
        }
        dp[i][j] = best;
      }
    }
    if (dp[n][m] <= NEG / 2) return null;
    const pairs = [];
    let i = n, j = m;
    while (i > 0 && j > 0) {
      const same = le[i - 1] && lc[j - 1] && le[i - 1] === lc[j - 1] ? 4 : 0;
      if (dp[i][j] === dp[i - 1][j - 1] + same) { pairs.push([cands[j - 1], els[i - 1]]); i--; j--; }
      else j--;
    }
    return pairs;
  };

  // 圆点（被连线占用的参数只剩一个输入点）所在的行：往上找到直接挂在控件网格下面的那一层。
  // 节点顶部那排纯连线口不在控件网格里，返回 null（那些本来也不该勾）。
  const dotRowEl = (dot) => {
    let e = dot;
    while (e && e.parentElement) {
      // 动态分组节点（如 LoadLoraModel 的 loras）会把多行包在一个分组容器里：
      // 分组容器的父级才是 .lg-node-widgets，如果一路走到那里，三行会全映射成同一个元素。
      // 先认离圆点最近的 .lg-node-widget（真正的那一行），没有再退回旧规则。
      if (e.classList && e.classList.contains("lg-node-widget")) return e;
      const p = e.parentElement;
      if (p.classList && p.classList.contains("lg-node-widgets")) return e;
      if (p.getAttribute && p.getAttribute("data-node-id")) return null;
      e = p;
    }
    return null;
  };

  // 节点 -> { byRow: rowKey -> 行元素, byEl: 行元素 -> row }
  // 先按输入点自带的序号（data-slot-key = 节点-输入下标）一对一认，认不出的再按显示名对齐。
  // 这样连上线的参数（只剩圆点、行高变了）也能对上，纯连线的口没有 widget 就不给它方框。
  const nodeRows = (node) => {
    if (!node) return null;
    let card = null;
    try { card = document.querySelector('[data-node-id="' + node.id + '"]'); } catch (_) { card = null; }
    if (!card) return null;
    const byRow = new Map(), byEl = new Map();
    const used = new Set();
    const pre = node.id + "-in-";
    let dots = [];
    try { dots = Array.from(card.querySelectorAll("[data-slot-key]")); } catch (_) { dots = []; }
    for (const d of dots) {
      const k = String(d.getAttribute("data-slot-key") || "");
      if (k.indexOf(pre) !== 0) continue;
      const idx = Number(k.slice(pre.length));
      if (!(idx >= 0)) continue;
      const inp = node.inputs && node.inputs[idx];
      const name = inp && inp.widget && inp.widget.name;
      if (!name) continue;                       // 纯连线的口：官方也不让勾
      const el = dotRowEl(d);
      if (!el || used.has(el)) continue;
      const row = findRowByIds(node.id, name);
      if (!row) continue;
      byRow.set(keyOf(row), el); byEl.set(el, row); used.add(el);
    }
    const els = Array.from(card.querySelectorAll(".lg-node-widget")).filter((e) => !used.has(e));
    const cands = rows.filter((r) => String(r.c.node) === String(node.id) && !byRow.has(keyOf(r)));
    const pairs = alignRows(els, cands);
    if (pairs) for (const [c, e] of pairs) { byRow.set(keyOf(c), e); byEl.set(e, c); }
    if (!byRow.size) return null;
    return { byRow, byEl };
  };

  // 元素 -> {node, widget:{name}}：行元素就是参数本身
  const rowElFromTarget = (el) => {
    if (!el || !el.closest) return null;
    const card = el.closest("[data-node-id]");
    if (!card) return null;
    const id = Number(card.getAttribute("data-node-id"));
    const node = app.canvas && app.canvas.graph ? app.canvas.graph.getNodeById(id) : null;
    const nr = nodeRows(node);
    if (!nr) return null;
    let e = el;
    while (e && e !== card) {
      const row = nr.byEl.get(e);
      if (row) return { node, widget: { name: row.c.input } };
      e = e.parentElement;
    }
    return null;
  };

  // 鼠标位置 -> {node, widget}（老渲染兜底用）
  const widgetUnder = (cv, e) => {
    try { cv.adjustMouseEvent(e); } catch (_) { return null; }
    const gx = e.canvasX, gy = e.canvasY;
    if (typeof gx !== "number" || typeof gy !== "number") return null;
    const node = cv.graph.getNodeOnPos(gx, gy);
    if (!node) return null;
    let w = null;
    try { if (node.getWidgetOnPos) w = node.getWidgetOnPos(gx, gy, false); } catch (_) { w = null; }
    if (w) return { node, widget: w };
    const local = gy - (node.pos ? node.pos[1] : 0);
    for (const cand of node.widgets || []) {
      const y = cand.y;
      if (typeof y !== "number") continue;
      const h = rowH(cand);
      if (local < y || local > y + h) continue;
      return { node, widget: cand };
    }
    return { node, widget: null };
  };

  const onPickDown = (e) => {
    if (!pickOn || (e.button !== undefined && e.button !== 0)) return;
    const cv = app.canvas;
    if (!cv || !cv.graph || !cv.canvas) return;
    const tgt = e.target;
    if (!tgt) return;
    if (tgt.closest && tgt.closest(".kp-layer")) return;   // 画布蒙层上的小方框有自己的处理

    // 0) Vue 节点卡片里的参数行：一个行元素就是一个参数，按元素认最准
    const rowHit0 = rowElFromTarget(tgt);
    if (rowHit0) {
      let r = findRowByIds(rowHit0.node.id, [rowHit0.widget.name]);
      if (!r) {
        // 动态分组的行内字段（组名.<行>.<字段>）：整组是一个参数，点组里任意一行都切换它
        const gm = /^(.+)\.\d+\.[^.]+$/.exec(String(rowHit0.widget.name || ""));
        if (gm) {
          const g = findRowByIds(rowHit0.node.id, [gm[1]]);
          if (g && g.c.widget === "dynamic_group") r = g;
        }
      }
      if (r) {
        e.preventDefault();
        e.stopPropagation();
        swallowMouse();
        toggleRow(r);
      }
      return;
    }

    // 1) 自绘控件（图片框 / 提示词框）：它们是真实 DOM 元素，优先按元素认
    const dom = domWidgetAt(tgt);
    if (dom && dom.widget && dom.widget.name) {
      const r = findRowByIds(dom.node.id, [dom.widget.name]);
      if (r) {
        e.preventDefault();
        e.stopPropagation();
        swallowMouse();
        toggleRow(r);
      }
      return;
    }

    // 2) 落在节点卡片上但没落到参数行/自绘控件上（标题、连线口、折叠按钮……）：
    //    Vue 卡片里行元素就是唯一依据，不再用老坐标猜，免得把纯连线的口认成某个参数。
    if (tgt.closest && tgt.closest("[data-node-id]")) return;

    // 3) 老渲染器（关掉 Vue 节点）没有卡片 DOM，退回按坐标估
    const host = cv.canvas.parentElement;
    const inGraph = tgt === cv.canvas
      || (host && host.contains && host.contains(tgt));
    if (!inGraph) return;

    const hit = widgetUnder(cv, e);
    if (!hit || !hit.widget || !hit.widget.name) return;   // 空白处 / 连线 / 非控件位置：不打扰
    const r = findRowByIds(hit.node.id, [hit.widget.name]);
    if (!r) return;
    e.preventDefault();
    e.stopPropagation();
    swallowMouse();
    toggleRow(r);
  };

  // 拦下一次按下后，浏览器仍会派发 mousedown / mouseup / click；litegraph 的编辑/拖拽是在
  // 这些事件上启动的，所以紧跟着的那一串也要吃掉，否则点选参数时会顺带把参数带进输入状态
  // （出现光标、把键盘输入写进参数值）。
  let swallowNext = false;
  const swallowMouse = () => {
    swallowNext = true;
    setTimeout(() => { swallowNext = false; }, 0);
  };
  const onPickMouseDown = (e) => {
    if (!swallowNext) return;
    swallowNext = false;
    e.preventDefault();
    e.stopPropagation();
  };
  const onPickFollow = (e) => {
    if (!swallowNext) return;
    e.preventDefault();
    e.stopPropagation();
  };
  const dropRowFocus = () => {
    const a = document.activeElement;
    if (a && a !== document.body && a.closest && a.closest(".lg-node-widget")) {
      try { a.blur(); } catch (_) { /* ignore */ }
    }
  };

  const onPickMove = (e) => { lastPointer = [e.clientX, e.clientY]; };

  const hookPick = (on) => {
    pickSwitch.classList.toggle("kp-on", !!on);
    pickSwitch.textContent = on ? t("Picking is on") : t("Picking is off");
    if (on === pickHooked) return;
    pickHooked = on;
    if (on) {
      window.addEventListener("pointerdown", onPickDown, true);
      window.addEventListener("mousedown", onPickMouseDown, true);
      window.addEventListener("mouseup", onPickFollow, true);
      window.addEventListener("click", onPickFollow, true);
      window.addEventListener("pointermove", onPickMove, true);
    } else {
      window.removeEventListener("pointerdown", onPickDown, true);
      window.removeEventListener("mousedown", onPickMouseDown, true);
      window.removeEventListener("mouseup", onPickFollow, true);
      window.removeEventListener("click", onPickFollow, true);
      window.removeEventListener("pointermove", onPickMove, true);
      lastPointer = null;
    }
    paintLayerLive(on);
  };

  // ---- 画布上的勾选框（照官方 App Builder 的样子） ----
  // 官方构建器是在每个参数行左边画一个小方框，勾上就把这项变成应用里的输入；勾了的行
  // 外面再套一圈蓝框。这里复刻同样的手感：一层固定定位的透明蒙层盖在画布上，按当前
  // 缩放/平移把方框贴到每个参数行上，每帧重算（几十个方框，成本可以忽略）。缩放、拖动
  // 画布、折叠节点都会跟住；画布外和被面板盖住的行不画。
  let layerEl = null;
  let layerRaf = 0;
  let layerNodes = new Map();     // 行 key -> {box, sel}
  let layerNodeBoxes = new Map(); // 节点 id -> {box}：标题栏总勾选框（全选该节点参数）
  let hoverNodeId = null;         // 鼠标停在哪个节点总勾选框上
  let hoverBoxKey = null;         // 鼠标停在哪个方框上（用来高亮它对应的行）
  let lastPointer = null;         // 最近一次鼠标位置（悬停高亮用）
  const KP_PICK_PAD = 24;         // 点选时给每行左侧让出的宽度（节点坐标，跟画布一起缩放）
  const indented = new Set();     // 被连线顶上、只剩圆点的那种行：临时加缩进，好把方框放进去

  const ensureLayer = () => {
    if (!layerEl || !document.contains(layerEl)) {
      layerEl = document.createElement("div");
      layerEl.className = "kp-layer";
      document.body.appendChild(layerEl);
      layerNodes = new Map();
      layerNodeBoxes = new Map();
    }
    return layerEl;
  };

  const dropLayer = () => {
    if (layerRaf) { cancelAnimationFrame(layerRaf); layerRaf = 0; }
    if (layerEl) { layerEl.remove(); layerEl = null; }
    layerNodes = new Map();
    layerNodeBoxes = new Map();
    hoverBoxKey = null;
    hoverNodeId = null;
    for (const e of indented) { try { e.classList.remove("kp-indent"); } catch (_) { /* ignore */ } }
    indented.clear();
    document.body.classList.remove("kp-picking");
  };

  const paintLayer = () => {
    const cv = app.canvas;
    const layer = layerEl;
    if (!layer || !cv || !cv.canvas || !cv.ds || !cv.graph) return;
    const scale = cv.ds.scale || 1;
    const ox = cv.ds.offset[0], oy = cv.ds.offset[1];
    const cr = cv.canvas.getBoundingClientRect();
    let pr = null;
    try { pr = hostEl && document.contains(hostEl) ? hostEl.getBoundingClientRect() : null; } catch (_) { pr = null; }

    // 鼠标正压在哪一行：直接问行元素，跟眼睛看到的完全一致
    let hoverKey = null;
    const hp = lastPointer;
    if (hp) {
      let el = null;
      try { el = document.elementFromPoint(hp[0], hp[1]); } catch (_) { el = null; }
      if (el && !(el.closest && el.closest(".kp-layer"))) {
        const rh = rowElFromTarget(el);
        if (rh) {
          const row = findRowByIds(rh.node.id, [rh.widget.name]);
          if (row) hoverKey = keyOf(row);
        }
      }
    }

    const seen = new Set();
    const cache = new Map();
    for (const r of rows) {
      const node = cv.graph.getNodeById(r.c.node);
      if (!node || (node.flags && node.flags.collapsed)) continue;
      const key = keyOf(r);
      let map = cache.get(node.id);
      if (map === undefined) { map = nodeRows(node); cache.set(node.id, map); }

      let rowLeft = 0, rowTop = 0, rowPx = 0, rowW = 0, domRow = true;
      const nr = map;
      const el = nr ? nr.byRow.get(key) : null;
      if (nr) {
        // Vue 卡片在：只认真正画出来的行，没画出来的（折叠/隐藏）不出方框
        if (!el) continue;
        const b = el.getBoundingClientRect();
        if (b.width < 8 || b.height < 4) continue;
        if (el.classList && !el.classList.contains("lg-node-widget")) {
          // 被连线顶成圆点的行本来没有左侧留白，临时补上，方框才不压住圆点
          if (!el.classList.contains("kp-indent")) el.classList.add("kp-indent");
          indented.add(el);
        }
        rowLeft = b.left; rowTop = b.top; rowPx = b.height; rowW = b.width;
        const gx = (b.left + 6 - cr.left) / scale - ox;
        const gy = (b.top + b.height / 2 - cr.top) / scale - oy;
        let topNode = null;
        try { topNode = cv.graph.getNodeOnPos(gx, gy); } catch (_) { topNode = null; }
        if (topNode && topNode !== node) continue;      // 被别的节点压住：不画，免得飘在人家身上
      } else {
        domRow = false;
        const w = (node.widgets || []).find((x) => x && x.name === r.c.input);
        if (!w || typeof w.y !== "number") continue;
        const ch = rowH(w);
        if (!ch) continue;
        const surf = w._visibility && w._visibility.surfaces;
        if (surf && surf.vueNode === "hidden") continue;
        const gyTop = node.pos[1] + w.y;
        let topNode = null;
        try { topNode = cv.graph.getNodeOnPos(node.pos[0] + 2, gyTop + ch / 2); } catch (_) { topNode = null; }
        if (topNode && topNode !== node) continue;
        rowLeft = (node.pos[0] + ox) * scale + cr.left;
        rowTop = (gyTop + oy) * scale + cr.top;
        rowPx = ch * scale;
        rowW = (node.size ? node.size[0] : 200) * scale;
      }

      const hi = key === hoverKey || key === hoverBoxKey;
      // 方框画在行首：Vue 卡片给每行留了一点左内边距（见下面的 CSS），方框正好落进去，
      // 参数名整体右移，跟官方构建器一样；老渲染没有那列空白，就贴到节点左外侧。
      const padPx = domRow ? Math.max(0, Math.min(KP_PICK_PAD * scale, rowPx)) : 0;
      const size = Math.max(8, Math.min(16, domRow ? padPx - 3 : rowPx * 0.8));
      const sx = domRow ? rowLeft + Math.max(1, (padPx - size) / 2) : rowLeft - size - 5;
      const boxTop = rowTop + Math.max(0, Math.min((rowPx - size) / 2, (Math.min(rowPx, 26 * scale) - size) / 2));
      if (sx < cr.left - 2 || sx > cr.right - size || rowTop < cr.top || rowTop + rowPx > cr.bottom) continue;
      if (pr && sx + size > pr.left && sx < pr.right && rowTop + rowPx > pr.top && rowTop < pr.bottom) continue;
      seen.add(key);

      let it = layerNodes.get(key);
      if (!it) {
        const sel = document.createElement("div");
        sel.className = "kp-selbox";
        const box = document.createElement("div");
        box.className = "kp-hit";
        box.onpointerdown = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          swallowMouse();
          toggleRow(r);
          renderPick();
        };
        box.onpointerenter = () => { hoverBoxKey = key; };
        box.onpointerleave = () => { if (hoverBoxKey === key) hoverBoxKey = null; };
        layer.append(sel, box);
        it = { box, sel };
        layerNodes.set(key, it);
      }
      const on = !!r.cb.checked;
      it.box.classList.toggle("kp-on", on);
      it.box.classList.toggle("kp-hi", hi);
      let byWire = false;
      for (const s of node.inputs || []) {
        if (s && s.widget && s.widget.name === r.c.input) { byWire = !!(s.link || (s.links && s.links.length)); break; }
      }
      it.box.title = ((node.title || node.type || "") + " · " + (r.lab.value || r.c.label))
        + (byWire ? "（现在由连线提供）" : "");
      it.box.style.left = sx + "px";
      it.box.style.top = boxTop + "px";
      it.box.style.width = size + "px";
      it.box.style.height = size + "px";
      // 勾中的行套蓝框；鼠标压着的那行给一圈虚框，跟方框对上号
      if (on || hi) {
        it.sel.style.display = "";
        it.sel.classList.toggle("kp-sel-hi", !on);
        it.sel.style.left = rowLeft + "px";
        it.sel.style.top = rowTop + "px";
        it.sel.style.width = rowW + "px";
        it.sel.style.height = rowPx + "px";
      } else {
        it.sel.style.display = "none";
      }
    }
    for (const [k, it] of layerNodes) {
      if (seen.has(k)) continue;
      it.box.remove();
      it.sel.remove();
      layerNodes.delete(k);
    }

    // 节点级总勾选框：贴在每个有候选参数的节点卡片左上角（标题栏左端）。
    // 点一下 = 把该节点全部候选参数一起勾上 / 一起取消（含动态分组整组一个参数）。
    const nodeSeen = new Set();
    const byNode = new Map();
    for (const r of rows) {
      const nid = String(r.c.node);
      if (!byNode.has(nid)) byNode.set(nid, []);
      byNode.get(nid).push(r);
    }
    for (const [nid, list] of byNode) {
      const node = cv.graph.getNodeById(nid);
      if (!node) continue;
      let nx = 0, ny = 0, card = null;
      try { card = document.querySelector('[data-node-id="' + nid + '"]'); } catch (_) { card = null; }
      if (card) {
        const b = card.getBoundingClientRect();
        if (b.width < 12 || b.height < 8) continue;
        nx = b.left + 3;
        ny = b.top + 3;
      } else {
        if ((node.flags && node.flags.collapsed)) continue;
        nx = (node.pos[0] + ox) * scale + cr.left + 3;
        ny = (node.pos[1] + oy) * scale + cr.top + 3;
      }
      const nsize = Math.max(10, Math.min(16, 14 * scale));
      if (nx < cr.left - 2 || nx > cr.right - nsize || ny < cr.top - 2 || ny > cr.bottom - nsize) continue;
      if (pr && nx + nsize > pr.left && nx < pr.right && ny + nsize > pr.top && ny < pr.bottom) continue;
      nodeSeen.add(nid);
      let it = layerNodeBoxes.get(nid);
      if (!it) {
        const box = document.createElement("div");
        box.className = "kp-hit kp-nodehit";
        box.onpointerdown = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          swallowMouse();
          toggleNodeRows(nid);
          renderPick();
        };
        box.onpointerenter = () => { hoverNodeId = nid; };
        box.onpointerleave = () => { if (hoverNodeId === nid) hoverNodeId = null; };
        layer.append(box);
        it = { box };
        layerNodeBoxes.set(nid, it);
      }
      const total = list.length;
      const onCount = list.filter((r) => r.cb.checked).length;
      const allOn = total > 0 && onCount === total;
      const partOn = onCount > 0 && onCount < total;
      it.box.classList.toggle("kp-on", allOn);
      it.box.classList.toggle("kp-part", partOn);
      it.box.classList.toggle("kp-hi", hoverNodeId === nid);
      it.box.title = (node.title || node.type || nid) + " · "
        + (allOn ? t("Click to remove all {n} parameters of this node", { n: total })
          : t("Click to add all {n} parameters of this node", { n: total }));
      it.box.style.left = nx + "px";
      it.box.style.top = ny + "px";
      it.box.style.width = nsize + "px";
      it.box.style.height = nsize + "px";
    }
    for (const [nid, it] of layerNodeBoxes) {
      if (nodeSeen.has(nid)) continue;
      it.box.remove();
      layerNodeBoxes.delete(nid);
    }
  };

  const tickLayer = () => {
    layerRaf = 0;
    if (!pickHooked) return;
    try { paintLayer(); } catch (_) { /* 单帧失败不打断循环 */ }
    if (pickHooked) layerRaf = requestAnimationFrame(tickLayer);
  };

  function paintLayerLive(on) {
    if (!on) { dropLayer(); return; }
    ensureLayer();
    document.body.classList.add("kp-picking");
    if (!layerRaf) layerRaf = requestAnimationFrame(tickLayer);
  }

  renderPick = () => {
    const map = rowMap();
    const ordered = pickOrder.map((k) => map.get(k)).filter(Boolean);
    pickCount.textContent = ordered.length ? t("Top to bottom is the order users see") : "";
    pickClear.style.display = ordered.length ? "" : "none";
    pickList.innerHTML = "";
    if (!ordered.length) {
      const empty = document.createElement("div");
      empty.className = "kp-pickhint";
      // 这张图压根没有可暴露的控件时，再说「去画布上点一个」就是误导
      empty.textContent = rows.length
        ? t("Nothing picked yet — click a parameter on the canvas.")
        : t("No exposeable widgets in the current workflow (all nodes are connection-type?).");
      pickList.appendChild(empty);
      renderPreview();
      return;
    }
    ordered.forEach((r, i) => {
      const el = document.createElement("div");
      el.className = "kp-pickrow" + (r.orphan ? " kp-orphan" : "");
      el.dataset.key = keyOf(r);
      const grip = document.createElement("span");
      grip.className = "kp-drag";
      grip.textContent = "⋮⋮";
      grip.title = t("Hold and drag to reorder");
      const lab = document.createElement("input");
      lab.className = "kp-lab";
      lab.value = r.lab.value || r.c.label;
      lab.title = r.orphan
        ? t("Name shown to users · #{node}:{input} · not in the current workflow",
            { node: r.c.node, input: r.c.input })
        : t("Name shown to users · #{node}:{input}", { node: r.c.node, input: r.c.input });
      lab.oninput = () => { r.lab.value = lab.value; renderPreview(); };
      const sel = document.createElement("select");
      sel.className = "kp-sel";
      for (const opt of KP_WIDGETS) {
        const o = document.createElement("option");
        o.value = opt;
        o.textContent = t(KP_WIDGET_LABEL[opt] || opt);
        if (opt === r.sel.value) o.selected = true;
        sel.appendChild(o);
      }
      sel.onchange = () => {
        r.sel.value = sel.value;
        renderPreview();
      };
      // 动态分组是「整组一个列表」参数，不能改回普通控件类型
      if (r.sel.value === "dynamic_group" || (r.c && r.c.widget === "dynamic_group")) sel.disabled = true;
      const move = (dir) => {
        const j = pickOrder.indexOf(keyOf(r));
        const k = j + dir;
        if (j < 0 || k < 0 || k >= pickOrder.length) return;
        pickOrder.splice(j, 1);
        pickOrder.splice(k, 0, keyOf(r));
        renderPick();
      };
      const up = document.createElement("button");
      up.className = "kp-pmove";
      up.textContent = "↑";
      up.title = t("Move up");
      up.disabled = i === 0;
      up.onclick = () => move(-1);
      const down = document.createElement("button");
      down.className = "kp-pmove";
      down.textContent = "↓";
      down.title = t("Move down");
      down.disabled = i === ordered.length - 1;
      down.onclick = () => move(1);
      const del = document.createElement("button");
      del.className = "kp-pdel";
      del.textContent = "×";
      del.title = t("Remove");
      del.onclick = () => toggleRow(r);
      el.append(grip);
      if (r.orphan) {
        const badge = document.createElement("span");
        badge.className = "kp-orbadge";
        badge.textContent = "!";
        badge.title = t("This parameter is not in the current workflow; it comes from the app package.");
        el.append(badge);
      }
      el.append(lab, sel, up, down, del);
      pickList.appendChild(el);
      if (dragKey && el.dataset.key === dragKey) el.classList.add("kp-dragging");
    });
    renderPreview();
  };

  // 按住 ⋮⋮ 上下拖：拖动过程中直接改 pickOrder，松手就定下来（小箭头仍在，两种都行）
  let dragKey = null;
  const rowKeyAt = (y) => {
    const list = Array.from(pickList.querySelectorAll(".kp-pickrow"));
    if (!list.length) return null;
    for (const el of list) {
      const r = el.getBoundingClientRect();
      if (y >= r.top && y <= r.bottom) return el.dataset.key;
    }
    return y < list[0].getBoundingClientRect().top ? list[0].dataset.key : list[list.length - 1].dataset.key;
  };
  pickList.addEventListener("pointerdown", (e) => {
    const grip = e.target.closest && e.target.closest(".kp-drag");
    if (!grip) return;
    const row = grip.closest(".kp-pickrow");
    if (!row || !row.dataset.key) return;
    dragKey = row.dataset.key;
    row.classList.add("kp-dragging");
    try { pickList.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    e.preventDefault();
  });
  pickList.addEventListener("pointermove", (e) => {
    if (!dragKey) return;
    const toKey = rowKeyAt(e.clientY);
    if (!toKey) return;
    const from = pickOrder.indexOf(dragKey);
    const to = pickOrder.indexOf(toKey);
    if (from < 0 || to < 0 || from === to) return;
    pickOrder.splice(from, 1);
    pickOrder.splice(to, 0, dragKey);
    renderPick();
  });
  const endDrag = () => {
    if (!dragKey) return;
    dragKey = null;
    renderPick();
  };
  pickList.addEventListener("pointerup", endDrag);
  pickList.addEventListener("pointercancel", endDrag);
  pickClear.onclick = () => {
    pickOrder.length = 0;
    for (const r of rows) r.cb.checked = false;
    updateCount();
  };

  // 预览：按清单顺序摆一遍应用的样子（只画，不接任何操作）
  renderPreview = () => {
    const map = rowMap();
    const ordered = pickOrder.map((k) => map.get(k)).filter(Boolean);
    previewSum.textContent = t("Preview");
    previewBody.innerHTML = "";
    // 一项没勾时预览区就空着 —— 原来那句「勾几个参数，这里就按应用的样子排出来。」
    // 被用户点名删掉（2026-10-26），也不要悬浮版
    if (!ordered.length && !groupSwitches.length) return;
    const head = document.createElement("div");
    const nm = document.createElement("div");
    nm.className = "kp-pv-name";
    nm.textContent = nameInput.value.trim() || t("Untitled app");
    head.appendChild(nm);
    const dsc = descInput.value.trim();
    if (dsc) {
      const dd = document.createElement("div");
      dd.className = "kp-pv-desc";
      dd.textContent = dsc;
      head.appendChild(dd);
    }
    previewBody.appendChild(head);
    for (const item of groupSwitches) {
      const field = document.createElement("div");
      field.className = "kp-pv-group";
      const label = document.createElement("span");
      label.textContent = item.label;
      const sw = document.createElement("div");
      sw.className = "kp-pv-sw" + (item.default ? " kp-on" : "");
      sw.title = item.default ? t("On") : t("Off");
      field.append(label, sw);
      previewBody.appendChild(field);
    }
    for (const r of ordered) {
      const field = document.createElement("div");
      field.className = "kp-pv-field";
      const lab = document.createElement("div");
      lab.className = "kp-pv-lab";
      lab.textContent = r.lab.value || r.c.label;
      field.appendChild(lab);
      const w = r.sel.value;
      if (w === "dynamic_group") {
        // 动态列表：照应用端的样子画成多行（每行：行头 + 各字段值 + 末尾「添加」条）
        const tmpl = Array.isArray(r.c.template) ? r.c.template : [];
        const rows = Array.isArray(r.c.default) ? r.c.default : [];
        const list = document.createElement("div");
        list.className = "kp-pv-dg";
        const gname = r.lab.value || r.c.label || "";
        rows.forEach((row, i) => {
          const rr = document.createElement("div");
          rr.className = "kp-pv-dgrow";
          const rh = document.createElement("div");
          rh.className = "kp-pv-dghd";
          rh.textContent = gname + " #" + (i + 1);
          rr.appendChild(rh);
          for (const f of tmpl) {
            const fb = document.createElement("div");
            fb.className = "kp-pv-in kp-pv-dgf";
            const val = row && row[f.id] != null ? row[f.id] : f.default;
            let txt;
            if (f.widget === "toggle") txt = val ? t("On") : t("Off");
            else if (f.widget === "combo") txt = (String(val == null ? "" : val).split(/[\\/]/).pop() || t("(empty)")) + "  ▾";
            else txt = String(val == null ? "" : val);
            fb.textContent = txt;
            fb.title = (f.label || f.id) + ": " + String(val == null ? "" : val);
            rr.appendChild(fb);
          }
          list.appendChild(rr);
        });
        const add = document.createElement("div");
        add.className = "kp-pv-up";
        add.textContent = t("Add {name} +", { name: gname });
        list.appendChild(add);
        field.appendChild(list);
        previewBody.appendChild(field);
        continue;
      }
      if (w === "toggle") {
        const sw = document.createElement("div");
        sw.className = "kp-pv-sw";
        field.appendChild(sw);
      } else if (w === "image" || w === "kedou_media") {
        const up = document.createElement("div");
        up.className = "kp-pv-up";
        up.textContent = t("Click to upload an image");
        field.appendChild(up);
      } else if (w === "kedou_av") {
        const up = document.createElement("div");
        up.className = "kp-pv-up";
        up.textContent = t("Choose a reference video and audio");
        field.appendChild(up);
      } else {
        const box = document.createElement("div");
        box.className = "kp-pv-in" + (w === "prompt" ? " kp-pv-area" : "");
        const txt = kpPreview(r.c.default, w) || t("(empty)");
        box.textContent = txt + (w === "combo" ? "  ▾" : "");
        field.appendChild(box);
      }
      previewBody.appendChild(field);
    }
    const run = document.createElement("div");
    run.className = "kp-pv-run";
    run.textContent = t("Run");
    previewBody.appendChild(run);
  };
  nameInput.addEventListener("input", () => { if (typeof renderPreview === "function") renderPreview(); });
  descInput.addEventListener("input", () => { if (typeof renderPreview === "function") renderPreview(); });

  pickSwitch.onclick = () => {
    pickOn = !pickOn;
    hookPick(pickOn);
  };
  kpUnhookPick = () => {
    if (pickHooked) {
      pickHooked = false;
      window.removeEventListener("pointerdown", onPickDown, true);
      window.removeEventListener("mousedown", onPickMouseDown, true);
      window.removeEventListener("mouseup", onPickFollow, true);
      window.removeEventListener("click", onPickFollow, true);
      window.removeEventListener("pointermove", onPickMove, true);
      lastPointer = null;
    }
    dropLayer();
  };
  syncPick();
  renderPick();

  // ---- 编辑已打包应用 ----
  // 从列表里点「编辑」后，把包里的参数映射回当前画布的候选行；当前画布没有的参数
  // 仍然留在清单里（打 ! 标），可以改标签 / 控件类型，也可以取消勾选。
  let editing = null;        // {id, file, kapp}

  const setPrimaryLabel = () => {
    gen.textContent = editing ? t("Save changes") : t("Generate app package");
  };

  const resetRows = () => {
    // 上一轮编辑旧包时补进来的孤立行（画布上根本没有这个节点）留着没用，直接丢掉，
    // 否则换一个应用后它们还挂在 rows 里，看着像当前工作流的参数。
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].orphan) rows.splice(i, 1);
    }
    for (const r of rows) {
      r.cb.checked = false;
      r.lab.value = r.c.label;
      r.sel.value = KP_WIDGETS.indexOf(r.c.widget) >= 0 ? r.c.widget : "text";
      r.orphan = false;
      r.existingParam = null;
    }
  };

  // 旧版打包把数值/布尔都存成了 text；重新打开时以当前控件识别结果为准。
  // 用户自己改过的类型（非 text）保留，不覆盖。
  const editedWidgetType = (saved, cand) => {
    const w = KP_WIDGETS.indexOf(saved) >= 0 ? saved : "text";
    if (!cand || w !== "text") return w;
    return KP_WIDGETS.indexOf(cand.widget) >= 0 ? cand.widget : w;
  };
  // 标题：旧应用的 label 往往就是节点标题（整组同名），换成控件自己的标题；
  // 用户改过的标题保留。同节点多个参数共用一个标题也视为旧的节点标题。
  const editedLabel = (saved, p, cand, dup) => {
    const s = String(saved || "").trim();
    const input = String((cand && cand.input) || p.input || "").trim();
    const titles = [cand && cand.node_title, p.node_title].filter(Boolean);
    const stale = !s || s === input || titles.indexOf(s) >= 0 || (dup && dup[s] > 1);
    if (stale && cand && cand.label) return String(cand.label);
    return s || input;
  };
  const applyEditing = (file, kapp, id) => {
    editing = { id: id || "", file, kapp: kapp || {} };
    groupSwitches = JSON.parse(JSON.stringify(editing.kapp.groups || []));
    groupSelect.hidden = true;
    renderGroups();
    resetRows();
    nameInput.value = String(editing.kapp.name || "");
    nameAuto = false;
    nameInput.title = t("For an existing app, this only changes the display name; the file name stays.");
    descInput.value = String(editing.kapp.desc || "");
    graphCb.checked = false;
    graphField.style.display = "";
    editHint.textContent = t("Editing \"{name}\": saving writes back to that app file.",
                             { name: editing.kapp.name || id || "" });
    editHint.style.display = "";
    const params = Array.isArray(editing.kapp.params) ? editing.kapp.params : [];
    const labelCount = {};
    pickOrder = [];                  // 清单按包里原来的顺序重建，别被画布顺序打乱
    for (const p of params) {
      const s = p && typeof p === "object" ? String(p.label || "").trim() : "";
      if (s) labelCount[s] = (labelCount[s] || 0) + 1;
    }
    for (const p of params) {
      if (!p || typeof p !== "object") continue;
      const nodeId = String(p.node == null ? "" : p.node);
      const input = String(p.input == null ? "" : p.input);
      let r = rows.find((x) => x.c.node === nodeId && x.c.input === input);
      const widget = editedWidgetType(p.widget, r ? r.c : null);
      const label = editedLabel(p.label, p, r ? r.c : null, labelCount);
      if (!r) {
        // 当前画布上没有这个参数：仍然列出来（否则一编辑旧包就丢参数），标成 orphan
        r = addRow({
          node: nodeId, input, widget,
          default: p.default,
          node_type: p.node_type || "", node_title: p.node_title || "",
          label,
          valuePreview: kpPreview(p.default, widget),
          min: p.min, max: p.max, step: p.step,
          options: Array.isArray(p.options) ? p.options : null,
          multiline: !!p.multiline,
          template: Array.isArray(p.template) ? JSON.parse(JSON.stringify(p.template)) : null,
          usage_input: p.usage_input,
          usage_options: p.usage_options,
          usage_default: p.usage_default,
        });
        r.orphan = true;
      }
      r.cb.checked = true;
      r.lab.value = label;
      r.sel.value = widget;
      r.existingParam = p;
      pickOrder.push(keyOf(r));
    }
    updateCount();
    setPrimaryLabel();
    renderAppList();                 // 高亮正在编辑的这一行
    err.textContent = "";
  };
  const resetEditor = () => {
    editing = null;
    groupSwitches = [];
    groupSelect.hidden = true;
    renderGroups();
    resetRows();
    nameInput.value = defaultAppName();
    nameAuto = true;
    nameInput.title = "";
    descInput.value = "";
    graphCb.checked = false;
    graphField.style.display = "none";
    editHint.style.display = "none";
    updateCount();
    setPrimaryLabel();
    renderAppList();
    err.textContent = "";
  };
  newBtn.onclick = () => resetEditor();

  // ---- 已打包的应用列表：拉取 + 渲染 ----
  let appsData = [];
  const renderAppList = () => {
    appListEl.innerHTML = "";
    appCount.textContent = appsData.length
      ? t("Packaged apps ({n})", { n: appsData.length })
      : t("Packaged apps");
    if (!appsData.length) {
      const empty = document.createElement("div");
      empty.className = "kp-empty";
      empty.textContent = t("No apps packed yet.");
      appListEl.appendChild(empty);
      return;
    }
    for (const a of appsData) {
      const row = document.createElement("div");
      row.className = "kp-approw" + (editing && editing.id === a.id ? " kp-on" : "");
      const info = document.createElement("div");
      info.className = "kp-appinfo";
      const nm = document.createElement("div");
      nm.className = "kp-appname";
      nm.textContent = String(a.name || a.id);
      nm.title = nm.textContent;
      const meta = document.createElement("div");
      meta.className = "kp-appmeta";
      meta.textContent = t("{p} params · {n} nodes", { p: a.param_count || 0, n: a.node_count || 0 });
      info.append(nm, meta);
      const acts = document.createElement("div");
      acts.className = "kp-appacts";
      const wfB = document.createElement("button");
      wfB.className = "kp-tbtn";
      wfB.textContent = t("Workflow");
      // 不置灰：11 个老包全都没有 source，一排灰按钮看着像坏了。
      // 点了如实说明「旧包没记来源，重新打包一次就好」，比灰着等人来猜强。
      wfB.title = a.source
        ? t("Open the workflow this app was packed from in a tab")
        : t("This app was packed before the source workflow was recorded; re-pack it once and this button will work.");
      wfB.onclick = () => openSourceWorkflow(a, wfB);
      const edB = document.createElement("button");
      edB.className = "kp-tbtn";
      edB.textContent = t("Edit");
      edB.title = t("Load this app's parameters into the panel");
      edB.onclick = () => loadAppForEdit(a.id);
      const delB = document.createElement("button");
      delB.className = "kp-tbtn kp-danger";
      delB.textContent = t("Delete");
      delB.title = t("Move this app file to the recycle folder");
      delB.onclick = () => deleteApp(a);
      acts.append(wfB, edB, delB);
      row.append(info, acts);
      appListEl.appendChild(row);
    }
  };

  const loadApps = async () => {
    try {
      const r = await fetch("/ps/pack/apps");
      let j = null;
      try { j = await r.json(); } catch (_) { /* ignore */ }
      if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || ("HTTP " + r.status));
      appsData = (j.apps || []).filter((a) => a && !a.error && a.id);
      renderAppList();
      // 切过源工作流 / 存过新包：面板重建后自动回到原来那个应用，用户不用再点一次
      if (kpRestoreApp) {
        const want = kpRestoreApp;
        kpRestoreApp = "";
        loadAppForEdit(want);
      }
    } catch (e) {
      console.warn("[kedou] 打包应用列表加载失败", e);
      appsData = [];
      appCount.textContent = t("Packaged apps");
      appListEl.innerHTML = "";
      const bad = document.createElement("div");
      bad.className = "kp-empty";
      bad.textContent = t("Failed to load the app list: {msg}",
                          { msg: String((e && e.message) || e) });
      appListEl.appendChild(bad);
    }
  };
  loadApps();

  let editReq = 0;            // 连点两下时，丢弃过期的读取结果
  const loadAppForEdit = async (id) => {
    if (!id) { resetEditor(); return; }
    if (editing && editing.id === id) return;    // 正在编辑它，别把没保存的改动冲掉
    const seq = ++editReq;
    err.textContent = "";
    try {
      const r = await fetch("/ps/apps/" + encodeURIComponent(id) + "/package");
      let j = null;
      try { j = await r.json(); } catch (_) { /* ignore */ }
      if (seq !== editReq) return;
      if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || ("HTTP " + r.status));
      // target 相对工作流目录，回写时原样传回；file 只是展示路径（相对 ComfyUI 根）
      applyEditing(j.target || j.file, j.kapp, id);
    } catch (e) {
      if (seq !== editReq) return;
      const msg = serverError(e && e.message ? e.message : String(e));
      resetEditor();
      err.textContent = t("Failed to load app: {msg}", { msg });
    }
  };

  // 「工作流」：把这张应用对应的源工作流**真的加载进画布**，走 ComfyUI 自己的页签。
  //   ① 已经开着的页签里有 → 切过去（未保存的改动由前端存成草稿，不会丢）
  //   ② 磁盘工作流列表里有 → 新开一个页签
  //   ③ 列表里没有（刚建 / 刚改名 / 侧栏还没扫到）→ 读文件内容，造临时工作流开新页签
  //
  // ⚠️ 加载图这一步**必须**用 app.loadGraphData。
  //   `app.extensionManager.workflow.openWorkflow` 是 **store** 上的方法，它只把
  //   activeWorkflow 指针挪过去、push 一个页签路径，**从不把图灌进画布**
  //   （见前端 workflowStore.ts 的 openWorkflow：只 workflow.load() + 赋值 activeWorkflow）。
  //   真正加载图的是 useWorkflowService().openWorkflow，它内部干的就是
  //   `workflow.load()` + `app.loadGraphData(state, true, true, workflow)`，
  //   而那个 service 没暴露给扩展 —— 只能照它的写法自己调 loadGraphData。
  //   2026-10-26 用户报的「点工作流只把当前画布重命名成应用名」就是踩了这个：
  //   页签换成应用名了，画布还是原来那张。
  const openSourceWorkflow = async (a, btn) => {
    const want = String((a && a.source) || "").trim();
    if (!want) {
      kpToast(t("This app was packed before the source workflow was recorded; re-pack it once and this button will work."), true);
      return;
    }
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = t("Opening…");
    const done = () => { btn.disabled = false; btn.textContent = old; };
    try {
      const mgr = app.extensionManager && app.extensionManager.workflow;
      if (!mgr) {
        throw new Error(t("This ComfyUI frontend has no workflow tabs; update ComfyUI."));
      }
      if (typeof app.loadGraphData !== "function") {
        throw new Error(t("This ComfyUI frontend has no workflow tabs; update ComfyUI."));
      }
      // computed ref 和普通数组都兜住
      const listOf = (x) => (x && x.value !== undefined ? x.value : x) || [];
      const norm = (s) => String(s || "").replace(/\\/g, "/");
      const target = norm(want);
      // fullFilename 是 basename（UserFile 里 getPathDetails 拆出来的），
      // path 是「相对 user/ 目录」的全路径（workflows/xxx.json），所以按 path 比。
      const same = (w) => {
        if (!w) return false;
        const rel = norm(w.fullFilename);
        const p = norm(w.path);
        return rel === target || p === "workflows/" + target || p.endsWith("/" + target);
      };
      kpRestoreApp = (editing && editing.id) || "";   // 加载完面板会重建，把它选回来

      // ① 已经就是当前这张：什么都不用做，别白重载一次画布
      const opened = listOf(mgr.openWorkflows).find(same);
      const onDisk = opened ? null : listOf(mgr.workflows).find(same);
      let wf = opened || onDisk;
      let label = (wf && (wf.fullFilename || target)) || target;

      if (wf && typeof mgr.isActive === "function" && mgr.isActive(wf)) {
        kpToast(t("Switched to {name}", { name: label }));
        done();
        return;
      }
      if (!wf) {
        // ③ 列表里没有：读文件内容，造一个临时工作流（同样会开新页签）
        //    name 传**完整 target**（含 kedou_apps/ 前缀），不是 basename ——
        //    ComfyUI 的 path 是 "workflows/" + name，传全路径后下次点同一个应用，
        //    上面 ① 的 `p === "workflows/" + target` 就能命中、切到已开的页签；
        //    传 basename 的话每次点都会新开一个，还因为撞上工作流目录里的同名文件
        //    被自动加序号（显示成「xxx (2).json」，看着像另一个文件）。
        if (typeof mgr.createTemporary !== "function") {
          throw new Error(t("This ComfyUI frontend has no workflow tabs; update ComfyUI."));
        }
        const r = await fetch("/ps/pack/workflow?file=" + encodeURIComponent(want));
        let j = null;
        try { j = await r.json(); } catch (_) { /* ignore */ }
        if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || ("HTTP " + r.status));
        wf = mgr.createTemporary(target, j.workflow);
        label = j.file || target;
      }
      // 内容还没取过就先取；已经加载过的（含未保存改动）直接用内存里那份，别冲掉
      if (!wf.isLoaded || !wf.activeState) await wf.load();
      const state = wf.activeState || (wf.content ? JSON.parse(wf.content) : null);
      if (!state) throw new Error(t("Could not read the workflow \"{name}\".", { name: label }));
      // 第 4 个参数传工作流实例：loadGraphData 收尾（afterLoadNewGraph）会自己
      // 把它挂成 activeWorkflow、开好页签，不需要我们再调一次 openWorkflow。
      const loaded = await app.loadGraphData(state, true, true, wf);
      if (loaded === false) { done(); return; }   // 失败时前端已经弹过错误框了
      kpToast(t("Opened {name} in a new tab", { name: label }));
      // 候选是按旧画布收集的，必须重建：侧栏骗一下那个 800ms 监视器，浮层直接重开
      if (sidebar && hostEl) hostEl.dataset.kpGraph = "__kedou_switch__";
      else { closePackPanel(); openPackPanel(); }
      done();
    } catch (e) {
      done();
      err.textContent = serverError(e && e.message ? e.message : String(e));
    }
  };

  // 「删除」= 移到 user/default/kedou_trash，不是真删 —— 手滑点错还能捞回来。
  const deleteApp = async (a) => {
    const label = String(a.name || a.id);
    if (!window.confirm(t("Delete \"{name}\"? It moves to user/default/kedou_trash (not erased) and disappears from the launcher and the PS panel.", { name: label }))) return;
    err.textContent = "";
    try {
      const r = await fetch("/ps/pack/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ file: a.target || "" }),
      });
      let j = null;
      try { j = await r.json(); } catch (_) { /* ignore */ }
      if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || ("HTTP " + r.status));
      if (editing && editing.id === a.id) resetEditor();
      kpToast(t("Deleted {name}", { name: label }));
      await loadApps();
    } catch (e) {
      err.textContent = t("Delete failed: {msg}",
                          { msg: serverError(e && e.message ? e.message : String(e)) });
    }
  };

  const repaint = () => {
    titleEl.textContent = t("Pack app");
    newBtn.textContent = t("New");
    newBtn.title = t("Start a new app from the current workflow");
    nameLab.textContent = t("App name");
    descLab.textContent = t("Description (optional)");
    descInput.placeholder = t("One sentence describing what this app does");
    nameInput.title = editing ? t("For an existing app, this only changes the display name; the file name stays.") : "";
    if (editing) {
      editHint.textContent = t("Editing \"{name}\": saving writes back to that app file.",
                               { name: editing.kapp.name || editing.id || "" });
    }
    graphSpan.textContent = t("Update graph from current workflow");
    pickSwitch.textContent = pickOn ? t("Picking is on") : t("Picking is off");
    pickHint.textContent = t("Click a parameter on the canvas to add it; click again to remove it. Or tick the little box on its left.");
    pickClear.textContent = t("Clear all");
    pickClear.title = t("Remove every picked parameter; the canvas is untouched");
    if (!gen.disabled) setPrimaryLabel();
    renderAppList();     // 行内按钮文案也要跟着语言走
    renderGroups();
    groupSelect.setAttribute("aria-label", t("Choose a canvas group"));
    updateCount();       // 清单 + 预览随之重画
  };
  kpUnsubRepaint = onLocaleChange(repaint);   // 侧栏常驻也要能注销，否则重建一次泄漏一个监听

  gen.onclick = () => doGenerate({
    nameInput, descInput, rows, err, gen, graphCb,
    order: () => pickOrder,
    editing: () => editing,
    groups: () => groupSwitches,
    refreshList: () => loadApps(),
  });

  if (sidebar) {
    // 侧栏页签只挂载一次；用户切工作流后候选会全部指向旧节点 id。
    // 图 id 变了就重建面板（只看 id，不看 _version，避免拖节点也触发）。
    kpRefreshTimer = setInterval(() => {
      if (!document.contains(hostEl)) { stopPackPanelRuntime(); return; }
      if (kpGraphKey() !== hostEl.dataset.kpGraph) {
        stopPackPanelRuntime();
        hostEl.innerHTML = "";
        delete hostEl.dataset.kpMounted;
        openPackPanel(hostEl);
        return;
      }
      if (nameAuto && !editing) {
        const auto = defaultAppName();
        if (auto && nameInput.value !== auto) nameInput.value = auto;
      }
    }, 800);
  }

  // ---- 标题栏拖拽 + 视口夹持（仅浮层模式；侧栏模式由 ComfyUI 管布局） ----
  if (sidebar) return;
  let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
  hd.addEventListener("pointerdown", (e) => {
    if (e.target === x) return;
    dragging = true;
    sx = e.clientX;
    sy = e.clientY;
    const r = panel.getBoundingClientRect();
    ox = r.left;
    oy = r.top;
    try { hd.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
  });
  hd.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const w = panel.offsetWidth, h = panel.offsetHeight;
    let nx = ox + (e.clientX - sx);
    let ny = oy + (e.clientY - sy);
    nx = Math.max(-w + 40, Math.min(window.innerWidth - 40, nx));
    ny = Math.max(0, Math.min(window.innerHeight - h, ny));
    panel.style.position = "fixed";
    panel.style.left = nx + "px";
    panel.style.top = ny + "px";
    panel.style.right = "auto";
    panel.style.bottom = "auto";
  });
  hd.addEventListener("pointerup", (e) => {
    dragging = false;
    try { hd.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
  });
}

async function doGenerate(ctx) {
  const graphKey = kpOpenGraph || kpGraphKey();   // 本次候选对应的打开时工作流
  if (kpOpenGraph && kpGraphKey() !== kpOpenGraph) {
    // 候选快照来自另一张图：宁可拒绝，也不要生成一个绑错节点的包
    ctx.err.textContent = t("Workflow changed; reopen the pack panel and try again.");
    return;
  }
  const editing = typeof ctx.editing === "function" ? ctx.editing() : null;
  const switches = typeof ctx.groups === "function" ? ctx.groups() : [];
  const checked = ctx.rows.filter((r) => r.cb.checked);
  // 点选页的顺序就是 kapp 里的参数顺序：按 pickOrder 排一遍（没点过的排在后面）
  if (typeof ctx.order === "function") {
    const ord = ctx.order() || [];
    const pos = (r) => {
      const i = ord.indexOf(String(r.c.node) + "|" + String(r.c.input));
      return i < 0 ? 1e6 : i;
    };
    checked.sort((a, b) => pos(a) - pos(b));
  }
  if (!checked.length && !switches.length) {
    ctx.err.textContent = t("Select at least one parameter or group switch");
    return;
  }
  // 编辑已有应用时默认保留原 graph / outputs，只改参数声明；
  // 勾了「用当前工作流更新图」才重新抓图（参数也得能在新图里找到）。
  const updateGraph = !editing || !!(ctx.graphCb && ctx.graphCb.checked);
  // 不更新图就没有新分组的 ports 数据，包会被后端退回；在这里说清楚该勾哪个
  if (!updateGraph && switches.some((item) => !(editing.kapp.groups || []).some((g) => g.id === item.id))) {
    ctx.err.textContent = t("New group switches need \"Update graph from current workflow\".");
    return;
  }
  const primary = () => editing ? t("Save changes") : t("Generate app package");
  ctx.gen.disabled = true;
  ctx.gen.textContent = editing ? t("Saving…") : t("Generating…");
  ctx.err.textContent = "";
  let output, groupPrompt;
  if (updateGraph) {
    try {
      if (switches.length) groupPrompt = await kpGroupPrompt(switches);
      const pr = groupPrompt || await app.graphToPrompt();
      // graphToPrompt/分组图构建都会 await；用户可能在这期间切换了工作流。
      // 旧候选和旧 API 图不能与新画布混成一个包，面板侧栏轮询还没来得及重建也要拦。
      if (kpGraphKey() !== graphKey || kpOpenGraph !== graphKey) {
        ctx.err.textContent = t("Workflow changed; reopen the pack panel and try again.");
        ctx.gen.disabled = false;
        ctx.gen.textContent = primary();
        return;
      }
      output = (pr && pr.output) || {};
    } catch (e) {
      ctx.err.textContent = (kpGraphKey() !== graphKey || kpOpenGraph !== graphKey)
        ? t("Workflow changed; reopen the pack panel and try again.")
        : t("Failed to get workflow: {msg}", { msg: e && e.message ? e.message : e });
      ctx.gen.disabled = false;
      ctx.gen.textContent = primary();
      return;
    }
  } else {
    output = editing.kapp.graph || {};
  }
  const params = checked.map((r) => {
    const c = r.c;
    // 保留原声明里的 default / 能力项等，只覆盖面板上能改的字段；
    // 更新图时以画布当前值为准（图换了，旧默认值可能已无意义）。
    const p = updateGraph ? {} : Object.assign({}, r.existingParam || {});
    p.node = c.node;
    p.input = c.input;
    p.label = r.lab.value.trim() || c.label || p.label || c.input;
    p.widget = r.sel.value;
    if (updateGraph || !Object.prototype.hasOwnProperty.call(p, "default")) p.default = c.default;
    if (updateGraph || !p.node_type) p.node_type = c.node_type || "";
    if (updateGraph || !p.node_title) p.node_title = c.node_title || "";
    if (p.widget === "number") {
      if (updateGraph || p.min == null) { if (c.min != null) p.min = c.min; }
      if (updateGraph || p.max == null) { if (c.max != null) p.max = c.max; }
      if (updateGraph || p.step == null) { if (c.step != null) p.step = c.step; }
    }
    if (p.widget === "combo" && (!p.options || !p.options.length) && c.options) p.options = c.options;
    if (p.widget === "text" && c.multiline) p.multiline = true;
    if (p.widget === "prompt") {
      if (!p.usage_input && c.usage_input) p.usage_input = c.usage_input;
      if (!p.usage_options && c.usage_options) p.usage_options = c.usage_options;
      if (p.usage_default === undefined && c.usage_default !== undefined) p.usage_default = c.usage_default;
    }
    if (p.widget === "bbox") {
      // 画布比例跟着节点的 width/height 走（换图时以画布当前值为准）
      if (updateGraph || p.canvas_w == null) { if (c.canvas_w != null) p.canvas_w = c.canvas_w; }
      if (updateGraph || p.canvas_h == null) { if (c.canvas_h != null) p.canvas_h = c.canvas_h; }
    }
    if (p.widget === "dynamic_group") {
      const tpl = (updateGraph || !Array.isArray(p.template)) ? c.template : p.template;
      if (Array.isArray(tpl)) p.template = JSON.parse(JSON.stringify(tpl));
      if (updateGraph || p.min == null) { if (c.min != null) p.min = c.min; }
      if (updateGraph || p.max == null) { if (c.max != null) p.max = c.max; }
    }
    return p;
  });
  // 保留原图时，新勾的参数必须真的存在于那张图里（后端也会拦，这里先给可读的提示）
  if (!updateGraph) {
    for (const p of params) {
      const node = output[p.node];
      const val = node && node.inputs ? node.inputs[p.input] : undefined;
      if (!node) {
        ctx.err.textContent = t("Parameter \"{label}\" points to node {node}, which is not in this app's graph. Uncheck it or update the graph from the current workflow.", { label: p.label, node: p.node });
        ctx.gen.disabled = false;
        ctx.gen.textContent = primary();
        return;
      }
      if (p.widget === "dynamic_group" && node.inputs && Object.keys(node.inputs).some((k) => {
        if (!k.startsWith(p.input + ".")) return false;
        const parts = k.slice(p.input.length + 1).split(".");
        return parts.length === 2 && /^\d+$/.test(parts[0]) && !!parts[1];
      })) {
        continue;                         // 动态分组：图里是 group.<行>.<字段> 平铺键，有子键就算在
      }
      if (val === undefined) {
        ctx.err.textContent = t("Parameter \"{label}\" ({node}:{input}) does not exist in this app's graph. Uncheck it or update the graph from the current workflow.", { label: p.label, node: p.node, input: p.input });
        ctx.gen.disabled = false;
        ctx.gen.textContent = primary();
        return;
      }
      if (Array.isArray(val) && val.length === 2) {
        ctx.err.textContent = t("Parameter \"{label}\" ({node}:{input}) is a linked input in this app's graph and cannot be edited.", { label: p.label, node: p.node, input: p.input });
        ctx.gen.disabled = false;
        ctx.gen.textContent = primary();
        return;
      }
    }
  }
  let outputs;
  if (updateGraph) {
    outputs = [];
    for (const id of Object.keys(output)) {
      const ct = output[id] && output[id].class_type;
      if (String(ct || "").toLowerCase().includes("save")) outputs.push(id);
    }
  } else if (Array.isArray(editing.kapp.outputs)) {
    outputs = editing.kapp.outputs;
  } else {
    // 老包没声明 outputs：从保留的图里按 Save 节点补齐，别越存越空
    outputs = [];
    for (const id of Object.keys(output)) {
      const ct = output[id] && output[id].class_type;
      if (String(ct || "").toLowerCase().includes("save")) outputs.push(id);
    }
  }
  const kapp = Object.assign({}, editing ? editing.kapp : {}, {
    kedou_app: 1,
    name: ctx.nameInput.value.trim() || (editing && editing.kapp.name) || defaultAppName(),
    desc: ctx.descInput.value.trim(),
    graph: output,
    params,
    outputs,
  });
  if (switches.length) {
    kapp.groups = groupPrompt ? groupPrompt.groups : JSON.parse(JSON.stringify(switches));
    kapp.group_nodes = groupPrompt ? groupPrompt.groupNodes : editing.kapp.group_nodes;
  } else {
    delete kapp.groups;
    delete kapp.group_nodes;
  }
  // 打包 = 归档：把画布这一刻另存一份 **UI 格式**工作流（app.graph.serialize()），
  // 后端写到 user/default/kedou_apps/<应用名>.json，和应用包并排放，source 指向它。
  //
  // 原来这里是 currentWorkflowRel() —— 读 ComfyUI 的 activeWorkflow.path，
  // 只有工作流已经存成磁盘文件才有值。新建的画布直接打包拿到空串 → 包里没有 source
  // → 「切回工作流」永远是灰的（用户 2026-10-26 那三个应用就是这么丢的）。
  // 现在不依赖 ComfyUI 存没存过：我们自己存。
  let uiWf = null;
  if (updateGraph) {
    try { uiWf = groupPrompt ? groupPrompt.workflow : app.graph.serialize(); } catch (_) { uiWf = null; }
  }
  const payload = { name: kapp.name, desc: kapp.desc, kapp };
  if (uiWf && Array.isArray(uiWf.nodes) && uiWf.nodes.length) payload.workflow = uiWf;
  if (editing) payload.target = editing.file;
  try {
    const resp = await fetch("/ps/pack/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    let j = null;
    try { j = await resp.json(); } catch (_) { /* ignore */ }
    if (!resp.ok || !j || !j.ok) {
      const msg = serverError((j && j.error) ? j.error : ("HTTP " + resp.status));
      ctx.err.textContent = t(editing ? "Saving failed: {msg}" : "Generation failed: {msg}", { msg });
      kpToast(t(editing ? "Saving failed: {msg}" : "Generation failed: {msg}", { msg }), true);
    } else {
      if (typeof ctx.refreshList === "function") ctx.refreshList();   // 列表里补上新包
      const warns = (j.warnings && j.warnings.length) ? j.warnings : [];
      if (warns.length) {
        // 有提醒（如缺输入但不影响打包）时留着面板，用户看完错误行再手动关
        ctx.err.style.color = "";
        const list = warns.slice(0, 4).join(t("; ")) + (warns.length > 4 ? "…" : "");
        ctx.err.textContent = t(editing ? "Saved {file} with {w} warnings: {list}" : "Generated {file}, {w} warnings: {list}", { file: j.file || "", w: warns.length, list });
        kpToast(t(editing ? "Saved with {w} warnings — see details in the panel" : "Generated with {w} warnings — see details in the panel", { w: warns.length }), true);
      } else {
        kpToast(t(editing ? "Saved changes to {file}" : "Generated {file}; refresh the launcher to see it", { file: j.file || kapp.name }));
        closePackPanel();
      }
    }
  } catch (e) {
    const msg = serverError(e && e.message ? e.message : String(e));
    ctx.err.textContent = t("Request failed: {msg}", { msg });
    kpToast(t("Request failed: {msg}", { msg }), true);
  } finally {
    ctx.gen.disabled = false;
    ctx.gen.textContent = primary();
  }
}


const kpBtnEls = [];      // 入口按钮/悬浮球，语言切换时统一重刷文案
let kpBtnSubDone = false;
function kpEntryLabel(btn) {
  btn.textContent = t("Pack app");
  btn.title = t("Package the current workflow as a kapp app");
}
function mountPackButton() {
  ensurePackCss();   // 必须先注样式：无样式按钮落在 body 末尾，会被 100vh 画布挤出屏幕外
  if (!kpBtnSubDone) {
    kpBtnSubDone = true;
    onLocaleChange(() => { kpBtnEls.forEach((b) => { if (document.contains(b)) kpEntryLabel(b); }); });
  }
  // 入口挂载在左侧栏：新版前端的官方侧栏页签接口
  try {
    if (app.extensionManager && typeof app.extensionManager.registerSidebarTab === "function") {
      // 注意：挂载使用 e.render(el)，旧文档记载的 content 字段会被忽略，导致页签空白。
      // 两个字段都传，新旧版本通吃。
      const packTabContent = (el) => {
        try { openPackPanel(el); }
        catch (e) { console.error("[kedou] 侧栏面板挂载失败", e); }
      };
      app.extensionManager.registerSidebarTab({
        id: "kedou-pack",
        icon: "pi pi-box",
        title: t("Pack app"),
        tooltip: t("Package the current workflow as a kapp app"),
        content: packTabContent,
        render: packTabContent,
      });
      return;                       // 侧栏挂载成功，不再需要悬浮球/菜单按钮
    }
  } catch (e) { console.warn("[kedou] 侧栏页签挂载失败，退回悬浮球/菜单", e); }
  // 新版 ComfyUI 前端里 app.ui.menuContainer 是隐藏的遗留兼容壳（按钮挂进去不会显示）。
  // 规矩：只挂进「真实可见」的容器；都不行就退到永远可见的悬浮 pill。
  function visible(el) {
    if (!el || !el.appendChild) return false;
    const r = el.getBoundingClientRect();
    return !!(el.offsetParent || r.width > 0) && r.width > 0 && r.height > 0;
  }
  let target = null;
  try {
    if (app.ui && app.ui.menuContainer && visible(app.ui.menuContainer)) target = app.ui.menuContainer;
  } catch (_) { /* ignore */ }
  if (!target) {
    const m = document.querySelector(".comfyui-menu");        // 新版顶部菜单栏
    if (visible(m)) target = m;
  }
  if (!target) {
    const m = document.querySelector(".comfy-menu");          // 旧版底部菜单
    if (visible(m)) target = m;
  }
  const btn = document.createElement("button");
  if (target) {
    btn.className = "kp-menu-btn";
    target.appendChild(btn);
  } else {
    btn.className = "kp-pill";
    document.body.appendChild(btn);
  }
  kpEntryLabel(btn);
  kpBtnEls.push(btn);
  btn.onclick = openPackPanel;
  // 防御：前端框架重渲染可能移除外挂按钮，3 秒后若不在文档中则重挂为悬浮 pill
  setTimeout(function () {
    if (!document.contains(btn)) {
      const pill = document.createElement("button");
      pill.className = "kp-pill";
      kpEntryLabel(pill);
      kpBtnEls.push(pill);
      pill.onclick = openPackPanel;
      document.body.appendChild(pill);
    }
  }, 3000);
}

app.registerExtension({
  name: "kedou.packPanel",
  async setup() {
    await initI18n(app);   // 语言包就绪后再挂载入口（重复调用只生效一次）
    try {
      mountPackButton();
    } catch (e) {
      console.error("[kedou] 打包按钮挂载失败", e);
    }
  },
});

export { ensureCss, thumbUrl, fetchLibrary, kdToast, nodeOnCanvas, settleQueueSubmission, kdGesture, hideMediaStateInput };
