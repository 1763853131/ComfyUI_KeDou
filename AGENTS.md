# ComfyUI_KeDou — 工作规矩

本文件是这个仓库唯一的规矩源。改代码、写文档、写记忆之前先读这里。

## 工作记忆规矩（2026-12-09 立，跨工具统一）

本仓库会被多个 AI 工具打开（WorkBuddy / CodeArts / ZCode / OfficeClaw 等）。无论用哪个工具，工作记忆**只准一处**：

- **日志**：`.workbuddy/memory/YYYY-MM-DD.md`，当天做了什么、踩了什么坑，当天追加。
- **长期结论**：`.workbuddy/memory/MEMORY.md`，半年后还用得上的才写，不堆流水账。
- **入库**：`.workbuddy/memory/` 必须进 git（`.gitignore` 不许忽略它）。
- **工具私有目录不算记忆**：`.workbuddy-ai/`、`.opencode/`、`.runtime/`、`.zcode/`、`.office-claw/`、`.box-agent*/` 这些是各家工具的工作区身份，一律不进仓库、也不当事实源。
- **不许第二套**：看到别处冒出工作日志（`.workbuddy-ai/memory/`、`.zcode/memory/` 等），合并回 `.workbuddy/memory/` 后删掉，别两套并存。历史上的 6 篇（10-22 ~ 10-29）已归位到 `.workbuddy/memory/`。
- 换工具接手先读这里 + `MEMORY.md` + 最近一份日志，别重新问已经答过的问题。

## 运行环境

- 仓库 `D:\Git\ComfyUI_KeDou`；运行实例 `E:\ComfyUI-Kedou-v1\ComfyUI\custom_nodes\ComfyUI_KeDou`，两端要同步。
- 跑测试用 `E:\ComfyUI-Kedou-v1\python_embeded\python.exe`，不要用 WorkBuddy 自带 python（无 aiohttp / pytest）。
