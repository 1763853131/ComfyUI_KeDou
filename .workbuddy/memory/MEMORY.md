# ComfyUI_KeDou · 长期项目笔记

> 只记「半年后还用得上」的东西。日常流水账进 `YYYY-MM-DD.md`。

## 环境事实

- 仓库：`D:\Git\ComfyUI_KeDou`；部署：`D:\ComfyUI_KeDou_v1\ComfyUI\custom_nodes\ComfyUI_KeDou`
- 改完必须同步部署目录，并留 `.bak-<时间戳>`；用户实例跑在 8188，**不要杀**
- 推 GitHub 要带代理：`git -c http.proxy=http://127.0.0.1:7890 push`
  ⚠️ 推送常报**假错** `cannot lock ref ... is at <我们刚推的 sha> but expected <旧 sha>` ——
  其实已经写进远程了。别急着 force push，先 `git fetch` 看 `rev-list --left-right --count`
  是不是 `0 0`。
- 启动器「打包」口径：用户跑的是**免安装版** `D:\Git\KedouLauncher\dist\win-unpacked\蝌蚪启动器.exe`，
  改完前端 = `tools/build_single.py` → 把 `comfyui-launcher.html` 覆盖进 `dist/win-unpacked/resources/`
  （`C:\Program Files\kedou-launcher\` 那个是 2026-09-20 的旧安装，没写权限，别去动）
- 工作流目录：`D:\ComfyUI_KeDou_v1\ComfyUI\user\default\workflows`（纯工作流；2026-10-26 起应用包不再放这儿）
- **应用归档目录**：`user/default/kedou_apps`（扁平：`<应用名>.json` 工作流副本 + `<应用名>.kapp.json`）。
  打包时自动写副本、`source` 固定指向副本 —— 「每个包都切得回工作流」靠这个保证。
  ComfyUI 扫不到它，改应用只能走面板的「工作流」按钮。
- ⚠️ **改这个目录的位置要同时看三个端**：
  * ComfyUI 插件 `kedou_bridge/apps.find_app_files`（已扫两个根）
  * 启动器 `backend/kedou/apps.py`（**自己扫盘**，已改：`_walk_two_roots` + `kedou_apps/` 前缀口径）
  * PS 插件（`KedouRetouch/uxp/index.js`）**只调 /ps/apps 接口，不扫盘，不用改**
  漏掉启动器那条的后果：应用墙一个应用都不剩，且不报错。
- 应用包回收站：`user/default/kedou_trash`（**故意放在工作流目录外**，否则 `find_app_files` 的
  `os.walk` 会把删掉的应用又扫回来）

## 出包（插件本体）

- **出包只跑 `python tools/pack_release.py`，绝不再手动压文件夹。** 2026-10-29 踩过：
  把 `custom_nodes/ComfyUI_KeDou` 整个目录压给朋友，里面藏着一个 2026-10-13 的旧 `.git`
  （落后 46 个提交，跟踪的 `__init__.py` 是 72KB 老单文件架构，`kedou_bridge/` 在它眼里
  是 untracked）。对方在 ComfyUI-Manager 点一次「更新」→ git 回滚入口文件、新模块却留着
  → **新模块 + 旧入口，表现得像旧版**。旧 `.git` 的 remote 还指向另一个账号
  `1814772011/ComfyUI_KeDou`（现仓库是 `1763853131/...`）。
- 同批脏东西：`__pycache__/__init__.cpython-315.pyc` 118KB（编译自 115KB 老版本）、
  15 个 `.bak-*`。脚本已全部排除。
- **版本号唯一事实源 = `kedou_bridge/version.py`**，`pyproject.toml` 的 version 跟着改
  （ComfyUI-Manager 读那个）。两处不一致脚本直接拒绝出包。规则同启动器：只加末位。
- 装对了的标志：启动日志第一行 `[KeDou] ComfyUI_KeDou vX.Y.Z 已加载`；`/ps/version` 也带 `version`。
- 部署目录的 `.bak-*` / `__pycache__` / 旧 `.git` 移到 `D:\ComfyUI_KeDou_v1\custom_nodes_backup\<时间戳>\`，
  别在 `custom_nodes` 里原地堆备份。
- **2026-10-29 起部署目录是正规 clone**：`custom_nodes/ComfyUI_KeDou` 的 remote =
  `1763853131/ComfyUI_KeDou`，跟踪 `origin/master`，工作区干净，`git pull --ff-only` 返回
  Already up to date。ComfyUI-Manager 点更新可用（git 全局已配 `http.proxy=127.0.0.1:7890`，
  实测不带参数 `git fetch` 退出码 0）。**不要再把旧账号 `1814772011` 的仓库挂回来。**
- 部署目录换行是 **CRLF**（git clone 出来的标准状态），仓库工作区是 LF。两边比对内容前
  必须归一化 `\r\n`→`\n`，否则 27 个文件全报「内容不同」，全是假阳性。

## 另外两个 Topaz 插件（2026-10-29 一并整理）

`custom_nodes/ComfyUI-TopazPhoto`、`custom_nodes/ComfyUI-TopazStarlight`：
- remote 原来都是旧账号 `1814772011`，已改 `1763853131`，并补设 `upstream = origin/master`
  （原来**没有 upstream**，`git pull` 直接报错，所以一直「落后 1 个提交」拉不下来）。
- 旧地址和新地址 `ls-remote` 的 HEAD 完全相同（GitHub 用户名 301 重定向），改地址不换内容。
- 已各自拉到 10-12 的修复：Photo → `718d72c`（find_engine 便携包优先）、
  Starlight → `cc26a7c`（TVAI 模型元数据优先引擎包 model_meta）。
- ⚠️ Starlight 本地原有一个未提交改动（`topaz_fi_pipeline.py`，tail deque + 日志关键词），
  比对后确认是**远程提交的子集**（只少了 model_meta 那段），备份后 `checkout` 丢弃。
  备份在 `custom_nodes_backup/20261029-1416/topaz_starlight_local/`。
- 验证：Photo 3 个节点、Starlight 3 个节点，import 均正常。
- 教训：**custom_nodes 里的仓库没有 upstream 时，「落后 N 个提交」永远拉不下来**，
  只改 remote 不够，必须 `git branch --set-upstream-to=origin/master master`。

## 发版（KedouLauncher）

- **版本号一律只加末位**（0.6.0 → 0.6.1），不管改动多大、攒了多少个提交。
  中间位 / 首位**只有用户明确开口才动**。用户 2026-10-26 原话：
  「我从一开始就说了要更新小版本号，就算是攒起来的也要按小版本号更新。」
  ⚠️ 旧规范 `docs/版本号规范.md` 里「新功能进中间位」那条已作废并改掉，别再按性质分流。
- **一个版本只讲一件事**，按提交的先后顺序 + 主题拆成多个小版本，**不许堆在一起**。
  同批 10 个提交被拆成 `0.6.1`（改名）/ `0.6.2`（应用侧三件）/ `0.6.3`（尺寸口径三件）。
  同类小修补可以并进一版，类型不同的必须分版。
- 发版流程：改 `app/package.json` 的 version（唯一事实源）→ CHANGELOG 加 `## vX.Y.Z` 段
  → `python tools/build_single.py` 重建（注入版本号）→ `python tools/gen_timeline.py`
  → 提交 → 推 master → `python tools/release.py`（打 tag + 推 tag + 建 Release）。
  `release.py` **只推 tag 不推 master**，master 得先自己推。
- ⚠️ **CHANGELOG 各版本段落之间必须有 `---` 分隔**。`gen_timeline.py` 的正则是
  `(?=^---\s*$|\Z)`，缺分隔符会把连续几段并成一张卡（数字对不上：22 段只出 20 个版本）。
  Release notes 不受影响（`release.py` 按 `## v` 切）。
- 拆版/补发历史版本：`git tag -a vX.Y.Z <sha> -m "…"` 打在对应提交上，
  `python tools/release.py --version X.Y.Z` 只建 Release 不动 tag。
- `_verify_launcher` 有两条硬断言：界面版本号 = `app/package.json`、CHANGELOG 必须有当前版本段落。

## 路径口径（踩过坑，别混）

- `paths._rel(p)` → 相对 **ComfyUI 根**（`user/default/workflows/x.json`），只用于展示
- **`paths.pack_rel(p)` → 唯一的回写口径**，两种形态共存，别统一：
  * 在 `kedou_apps` 里 → `kedou_apps/x.json`（相对 user/default，带前缀）
  * 在工作流目录里 → `修图/x.json`（相对工作流目录，**老包全是这个写法，改了它们就全解析不到**）
  `_resolve_pack_target` / `_resolve_workflow_rel` 都按前缀分派。
- ⚠️ `_find_workflow_file` 必须**先精确文件名、再按 stem** 两轮扫：归档里 `x.json` 和
  `x.kapp.json` 的 stem 都是 `x`，一轮按 stem 猜会随机拿到 kapp → 拿应用包当工作流的死循环。
- ⚠️ `find_app_files` 必须扫**两个根**（workflows + kedou_apps），只扫一个会让应用列表
  整个空掉且不报错。同 stem 多份时优先级 = `(是否在 kedou_apps, 是否 kapp)`。

## 验证手法（可复用）

- 改前端 JS 后**只跑 `node --check` 不够**：它只查语法，抓不到「整块删代码时把同块里的
  `const` 定义一起删掉」。补一手「声明集合 diff」：对比改动前后 `openPackPanel` 里所有
  `const/let/function` 名字，被删掉的名字在新文件里若还有引用 → 就是悬空引用。
  2026-10-25 靠这招抓到 `syncFmt` / `setPrimaryLabel` 被误删。
- 想真机验前端：`python main.py --port 8189 --cpu` 起第二个实例（8188 是用户的，别动），
  再用 `playwright-core` + `channel:'msedge'` + `launchPersistentContext` 打真实页面。
  profile 放 `.workbuddy-ai/evidence/_pw_profile`（沙箱不让 chrome 写 `%TEMP%`）。
- 语言包一致性：`.workbuddy-ai/evidence/_verify_locales.py`（比对 `t("…")` 字面量与
  `locales/zh/main.json`）。注意大量 key 是 `t(变量)` 动态查的，脚本报的「冗」多半是假阳性。
- Playwright 脚本别放 `%TEMP%`：那里有 `package.json` 带 `type: module`，`.js` 会被当 ESM，
  `require` 直接报错。放项目里，或改后缀 `.cjs`。
- **Playwright 验前端时 DOM 查询必须限定在 `node._kdCard` 里，别用 `document.querySelector`。**
  ComfyUI 加载页面会**自动恢复上一个工作流**，上一轮测试留下的节点卡片会留在 DOM 里，
  `document.querySelector('.kd-xxx')` 很容易抓到别人的。而且新建节点的卡片
  要 `app.canvas.draw(true,true)` 之后才挂进文档 —— 查早了会以为「元素脱离文档」，
  误判成「重复建卡片 / 引用变孤儿」这类严重 bug。2026-10-26 在这上面绕了很久。
- 验 KedouLauncher 的 UI **不要占 8777**（用户真后端常驻）。做法：复制 `comfyui-launcher.html`
  一份，把 `http://127.0.0.1:8777` 替换成 mock 端口（8799）再 `file://` 打开；
  mock 见 `.workbuddy-ai/evidence/_bbox_mock.py`，驱动用 `puppeteer-core`（Chrome）。
  注意应用列表是**懒加载**的，不点左侧「应用」导航连 `/api/apps` 都不会请求。
- 桥接侧的纯逻辑（候选推断 / kapp 校验 / 注值）不用起服务：用部署里的
  `python_embeded/python.exe` + `sys.path` 指到仓库，喂真机 `/object_info`（8188 只读）就能测。

## kapp 参数类型（新增一种要动的所有地方）

`text / number / toggle / combo / image / kedou_media / prompt / bbox`，跨两个仓库：
- 插件：`registry._WIDGET_TYPES`、`pack._suggest_widget`、`pack.pack_candidates`、
  `pack.pack_app`、`apps._KAPP_WIDGETS` + `_KAPP_KIND`、`apps._kapp_param_item`、
  `web/kedou_media.js` 的 `KP_WIDGETS` / `KP_WIDGET_LABEL` / `KP_WIDGET_KIND` / `kpPreview`、语言包
- 启动器：`10-app-run.js` 的 `KAPP_WIDGET_KIND` + `bridgeToInputs` + `readAppFormValues`、
  `09-app-render.js` 的 `renderAppInput` 分支、`22-pack.js` 的 `PACK_WIDGETS` + `WIDGET_LABEL`

⚠️ **`registry._WIDGET_TYPES` 漏一个类型，不只是「少一个候选」**：`_declared_widgets`
用它排 `widgets_values` 的下标，漏掉会让同节点后面所有参数的默认值全部错位。
`BOUNDING_BOX(ES)` 就是这么漏的（表现：打包面板只剩「高度」「宽度」）。

⚠️ **前端打包面板还有第二道闸 `hideInPanel`**：`collectCandidates` 里
`opt.serialize === false || opt.canvasOnly || opt.hideInPanel` 一律跳过。
`hideInPanel` 只是「别在节点属性面板里显示」的 UI 提示，**不等于这个值没用** ——
`CreateBoundingBoxes.editor_state` 真机就带 `hideInPanel: true`，只补白名单它照样不出现。
现在只对 bbox 放行。它的默认显示名还是「编辑器状态」，打包时换成「边界框」。

## ComfyUI 前端坑（踩过，跨项目复用）

- ⚠️ **`app.extensionManager.workflow` 是 store，它的 `openWorkflow()` 不加载图。**
  源码 `workflowStore.ts` 里它只 `await workflow.load()` + `activeWorkflow.value = loaded`
  + push 一个 `openWorkflowPaths`，**画布一个节点都不会变**。
  真正加载图的是 `useWorkflowService().openWorkflow`（`workflowService.ts`），内部是
  `workflow.load()` → `app.loadGraphData(state, true, true, workflow)`。
  那个 service **没暴露给扩展**，所以扩展里想「打开某张工作流」只有一条路：
  `await app.loadGraphData(state, true, true, wf实例)` —— 第 4 个参数传实例，
  收尾 `afterLoadNewGraph → activateLoadedWorkflow` 会自己 `workflowStore.openWorkflow(实例)`
  挂好页签，不用再单独调一次 store 的 openWorkflow。
  症状（2026-10-27 用户报的）：「点了页签变成应用名，画布还是原来那张」，像被重命名。
- **前端源码能直接捞**：`comfyui_frontend_package/static/assets/*.js.map` 带
  `sourcesContent`。用 `.workbuddy-ai/evidence/_extract_src.py <正则>` 按正则把
  `workflowStore.ts` / `workflowService.ts` / `comfyWorkflow.ts` / `app.ts` 抠出来，
  比啃 minified 快得多。别凭印象猜前端 API。
- **`mgr.createTemporary(name, wf)`：`fullFilename` 永远只是 basename，`path` 是 `"workflows/" + name`。**
  想让「重复点同一个东西只切页签、不新开」，就传**完整相对路径**作 name
  （`kedou_apps/x.json` → `path = workflows/kedou_apps/x.json`，能被
  `p === "workflows/" + target` 认出来）。传 basename 会撞上工作流目录里的同名文件、
  被自动加 `(2)`，而且每次点都新开一个页签。
- **节点槽位一律按名字找**（`findInputSlot('x')` / `findOutputSlot('x')`），别猜索引。
  schema 里写的输入顺序 ≠ 实际 `node.inputs` 顺序（widget 输入会被重排）。
  按索引连错类型时 `connect()` **静默返回 null** —— 不报错，只是线没连上，
  表现为下游拿到空值。2026-10-26 在 `Flux3LayoutPrompt` 上踩过
  （schema 是 `prompt, element`，实际 `0=element` / `1=prompt`）。
- **自绘控件有两条序列化路径，看两个不同字段**：
  `widgets_values`（存工作流）看 `widget.serialize`；
  API 图（`graphToPrompt`）看 `widget.options.serialize`。
  想彻底不序列化，两个都要设 `false`，只设一个另一条路上会多带一格 `""`。
- **执行器把任何 `list` 都当成节点连线**：`execution.py` 输入校验里
  `if isinstance(val, list)` 就要求它是 `[节点id, 槽号]`，长度不对 → `bad_linked_input`，
  长度正好 2 还会去 `prompt[val[0]]` 查节点然后崩。所以数组型控件值（`editor_state`、
  `BOUNDING_BOXES`、任何 list 型输入）写进图时必须包一层 `{"__value__": [...]}`，
  `execution.py:1002` 会拆。`kedou_bridge.apps._inject_values` 已统一包。
- `{"__value__": [...]}` **不是 bug**：前端对数组型控件值统一包一层，后端
  `execution.py:997` 会拆。看到别去改代码。

## 面板 UI 约定

- 打包面板只有「点选」一条路（2026-10-25 删掉了「全部选项」分组勾选表）。
  `rows` 是唯一数据模型，`lab` / `sel` 只是状态容器，真正的输入框由 `renderPick` 每次重建。
- 删应用包一律进回收站，不 `os.remove`。
- **下拉里的「兜底项」排最后，不当默认选中。** 兜底项（如引用写法的「通用」）不是具体模型，
  排第一会让人以为要先选它。默认落点应该是该场景的第一项（图像编辑 = Flux 3，视频 = Seedance）。
  同理：任何依赖 `REF_STYLES[0]` 之类的「数组第一项」兜底，挪顺序时都会失效 —— 要显式按 id 找。
- **尺寸控件按「面积」不按「长边」**（2026-10-26 改的，启动器 `08e-size-picker.js`）。
  长边恒定会偷偷改像素量：16:9 的 1024 长边只有 0.59MP，1:1 是 1.06MP，差 44%。
  Qwen 编码器的 `resolution` 本来就是面积语义 `round(sqrt(res²·r)/32)*32`。
  对齐网格 **32**：Qwen 按 32 取整、latent 是 /16 而 ComfyUI 是 /8，用 8 会掉进
  872/16=54.5 这种缝里；用 64 够不到官方 16:9@1024² 的 1376。公式抄桥接
  `nodes.py::bucket_size`，带不动点迭代（取整会移动比例）。
  区间 768–2048 按 **Qwen-Image 2.1 原生 2048²** 定，别拿 SDXL 的 /64 分桶当标准。
- **通用控件的语义按「所有应用」定，不能只按手边那一个定。** 尺寸控件一度被判断成
  「编辑类应用不需要」，实际 Flux 应用根本没有 width/height（走 VAEEncode），天生通用。
- **状态只能有一个源头，UI 文案不许写死。** 打包面板的点选开关踩过：`pickSwitch.textContent`
  写死 `t("Picking is on")`、初值 `pickOn = true`，但 `hookPick()` 从没在开面板时调用 ——
  按钮说「已开启」、实际点画布没反应，点一下反倒变「已关闭」。现在 `pickOn` / `pickHooked`
  声明在按钮创建**之前**，文案一律 `pickOn ? … : …`。加开关类控件时照这个来。
