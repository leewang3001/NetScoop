# Third-party notices / 第三方组件与许可

NetScoop 本身以 MIT 许可发布（见 [LICENSE](LICENSE)）。发行版（`release/NetScoop.exe`）内嵌以下固定版本的第三方工具；它们随应用一起解压到 `%LOCALAPPDATA%\NetScoop\bin`，不修改、不替换为其它版本（yt-dlp 可选更新除外，见 README）。

| 组件 | 版本 | 许可 | 来源 / 固定校验 |
|---|---|---|---|
| yt-dlp | 2026.12.12 | Unlicense | https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.12/yt-dlp.exe · SHA256 `4ecf269cf8d492df9a1e5c8b52658a2b531bb18cb7739045229707fa3d8c76b6` |
| FFmpeg / ffprobe | BtbN LGPL 构建 `n8.1.4-54-gc9f829d653`（`autobuild-2026-12-31-12-43`，win64-lgpl-8.1） | LGPL v2.1+（构建为 LGPL，不含 GPL 组件） | https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-12-31-12-43/ffmpeg-n8.1.4-54-gc9f829d653-win64-lgpl-8.1.zip · SHA256 `9b5ca5410a48a9c43db0eb87b39caf9256651d088aa63cb5fa4fc2dfa91391a2` |

- 许可文本：`vendor/bin/FFMPEG-LICENSE.txt`（随 exe 内嵌并在首次启动时释放到 `%LOCALAPPDATA%\NetScoop\bin\FFMPEG-LICENSE.txt`），yt-dlp 为 Unlicense（公有领域）。
- 固定清单：[deps.json](deps.json)；实际写入 `vendor/bin/versions.json` 并随应用释放。
- NetScoop 只调用 ffmpeg/ffprobe 做 CPU 上的 `-c copy` 流复制重封装/合并与校验，不做转码，不使用 GPU/NVENC；ffmpeg 版本锁定，不自动更新。
- yt-dlp 支持手动/每日更新检查（官方发布资产 + SHA256 校验 + 原子替换 + 旧版保留回滚），详见 README 的“yt-dlp 更新与回滚”。
- Electron、Chromium、Node.js 等运行时的许可见各自发行包（Electron 的 LICENSE 随打包产物分发）。
- 字体/图标：`build/icon.ico` 为同一所有者项目 XDownload 复用（非第三方）。
