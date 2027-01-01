# NetScoop 依赖与第三方组件清单

本文件对应 `deps.json`（第三方二进制定点）与 `package.json`（npm 依赖精确版本），许可见 `THIRD-PARTY-NOTICES.md` 与 `vendor/bin/FFMPEG-LICENSE.txt`。

## 1. 内嵌二进制（由 `scripts/fetch-deps.mjs` 按 `deps.json` 下载并 SHA256 校验）

| 组件 | 版本 | 来源 | SHA256 | 许可 | 用途 |
|---|---|---|---|---|---|
| yt-dlp | 2026.12.12 | https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/yt-dlp.exe | `4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6` | Unlicense | L1 站点分析（`--dump-single-json --skip-download`）、下载（`-f <id+audio>` + ffmpeg 流复制合并）、HLS 主力路径 |
| FFmpeg | n8.1.4-54-gc9f829d653（BtbN autobuild-2026-12-31-12-43，win64-lgpl-8.1） | https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-12-31-12-43/ffmpeg-n8.1.4-54-gc9f829d653-win64-lgpl-8.1.zip | `9b5ca5410a48a9c43db0eb87b39caf9256651d088aa63cb5fa4fc2dfa91391a2` | LGPL-3.0-or-later（构建无 GPL 组件；`vendor/bin/FFMPEG-LICENSE.txt` 随包释放） | 仅 `-c copy` 流复制重封装/合并（`-movflags +faststart`）与 HLS 独立音轨合并；**不转码、不用 GPU/NVENC** |
| FFprobe | 同上（同 zip 内 `ffprobe.exe`） | 同上 | 同上 zip | LGPL-3.0-or-later | 合成后媒体校验（流/时长/大小） |
| ClipWatch | 本仓库 `tools/ClipWatch.cs`，`csc.exe` 编译 | 本地构建（`scripts/build-clipwatch.ps1`） | 无预置哈希（构建产物，不入库） | MIT（与项目同） | 通过 `GetClipboardSequenceNumber` 提供真实剪贴板序列号；缺失时回退 Electron 轮询 |

- 校验：`scripts/fetch-deps.mjs` 下载后比对 SHA256，不符即删除并报错；已下载文件复用前也校验。
- 运行位置：打包时 `vendor/bin` 作为 `extraResources` 进入 `resources/bin`；首启由 `DepsManager` 种子复制到 `%LOCALAPPDATA%\NetScoop\bin`（缺失或大小不一致时临时文件 + rename 覆盖）。`versions.json` 记录版本/来源/SHA256。
- ffmpeg/ffprobe 锁定（不参与更新）；yt-dlp 可在应用内检查更新（官方 release + `SHA2-256SUMS`，原子替换并保留 `yt-dlp.exe.prev` 回滚）。

## 2. npm 依赖（`package.json` 精确版本，无 `^`/`~`）

| 包 | 版本 | 类型 | 说明 |
|---|---|---|---|
| electron | 45.8.3 | devDependency | 运行时（Chromium 156 / Node 22 内嵌） |
| electron-builder | 26.18.0 | devDependency | 打包 Windows portable x64 单文件 exe |
| esbuild | 0.28.2 | devDependency | 主进程/预加载/preload 与 e2e 驱动打包 |
| typescript | 5.9.3 | devDependency | 类型检查（`tsc --noEmit`） |
| vite | 7.3.8 | devDependency | 渲染进程构建（含仅 dev 的 CSP 插件） |
| vitest | 4.1.12 | devDependency | 单元测试 / 离线 e2e |
| @types/node | 24.19.5 | devDependency | Node 类型 |

- pnpm 配置：`onlyBuiltDependencies: [electron, esbuild]`；`ignoredBuiltDependencies: [electron-winstaller]`（portable 目标不需要）。
- 无运行时 npm 依赖（主进程只用 Node 内置模块与 Electron API；renderer 无第三方库）。
- 锁文件：`pnpm-lock.yaml` 随仓库提交。

## 3. 许可与合规

- 项目自身：MIT（`LICENSE`）。
- 第三方二进制：yt-dlp（Unlicense）、FFmpeg/FFprobe（LGPL-3.0-or-later，BtbN 静态 LGPL 构建，许可文本随包释放至 `%LOCALAPPDATA%\NetScoop\bin\FFMPEG-LICENSE.txt`）。
- 详见 `THIRD-PARTY-NOTICES.md`。
