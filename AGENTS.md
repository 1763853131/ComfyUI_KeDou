# ComfyUI_KeDou — 工作规矩

本文件是这个仓库唯一的规矩源。改代码、写文档、写记忆之前先读这里。

## 工作记忆规矩（2026-12-09 定，跨工具统一；同日反转）

本仓库会被多个 AI 工具打开（WorkBuddy / CodeArts / ZCode / OfficeClaw 等）。工作记忆**只准一处、且一律不进 git**：

- **日志**：`.workbuddy/memory/YYYY-MM-DD.md`，当天做了什么、踩了什么坑，当天追加。
- **长期结论**：`.workbuddy/memory/MEMORY.md`，半年后还用得上的才写，不堆流水账。
- **🔴 不入库（2026-12-09 用户定）**：`.workbuddy/memory/` 与 `.workbuddy-ai/` **必须被 `.gitignore` 忽略**，
  不许 commit、不许 push 到 GitHub，也不许进任何分发包。记忆是本地工作记录，不是仓库资产。
- **工具私有目录不算记忆**：`.workbuddy-ai/`、`.opencode/`、`.runtime/`、`.zcode/`、`.office-claw/`、`.box-agent*/` 是各家工具的工作区身份，一律不进仓库、也不当事实源。
- **不许第二套**：看到别处冒出工作日志（`.zcode/memory/` 等），合并回 `.workbuddy/memory/` 后删掉，别两套并存。
- **跨机器怎么办**：靠仓库外备份与 Hindsight（NAS `kedou` bank），**不从 git 仓库取记忆**；换机器接手先读这里 + 本地 `MEMORY.md` + 最近一份日志，别重新问已经答过的问题。
## 运行环境

- 仓库 `D:\Git\ComfyUI_KeDou`；运行实例 `D:\ComfyUI_KeDou_v1\ComfyUI\custom_nodes\ComfyUI_KeDou`（当前 8188 实际启动的就是它）。
  **改完代码两边都要同步**：`D:\ComfyUI_KeDou_v1\ComfyUI\custom_nodes\ComfyUI_KeDou` 和 `E:\ComfyUI-Kedou-v1\ComfyUI\custom_nodes\ComfyUI_KeDou` 都更新，别只同步一边。
- 跑测试用 `D:\ComfyUI_KeDou_v1\python_embeded\python.exe`（或 `E:\ComfyUI-Kedou-v1\python_embeded\python.exe`），不要用 WorkBuddy 自带 python（无 aiohttp / pytest）。
