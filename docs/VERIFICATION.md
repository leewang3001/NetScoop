# NetScoop v0.1.0 验证记录

所有结果均在当前工作目录 `H:\DSH-Work-Dir\x-download\NetScoop` 的真实运行中得到，日志在 `verify/`（不入库）。
环境：Windows 10.0.19045 x64，Node.js v24.17.0（真实 node：`C:\Users\Administrator\AppData\Local\Temp\xdownload-node\node-v24.17.0-win-x64\node.exe`；PATH 上的 `node` 在本机是 DSH Electron 包装器），pnpm 10.34.5，Electron 45.8.3（Chromium 156），electron-builder 26.18.0；联网经代理 `http://127.0.0.1:26001`（`HTTPS_PROXY`/`HTTP_PROXY` + `NODE_USE_ENV_PROXY=1`；yt-dlp 原生读取 `HTTPS_PROXY`）。

## 1. 合同验证命令

| 命令 | 结果 | 日志/证据 |
|---|---|---|
| `pnpm --dir NetScoop install` | exit 0，约 1.5–2s；Lockfile up to date，Already up to date；仅提示忽略 `electron-winstaller` 构建脚本（portable 不需要） | `verify/final-install.log`（t4 集成轮；此前 `verify/install-t5.log`、`install3.log`） |
| `pnpm --dir NetScoop test` | 见 §2（最终一次：18 个测试文件 153 项通过 + 1 项联网真实测试跳过；约 27.3s，vitest 报告 24.57s） | `verify/final-test.log`（t4 集成轮；此前 `verify/test-t5h.log`、`test8.log`） |
| `pnpm --dir NetScoop run build` | exit 0，约 4.9s：typecheck OK、renderer OK、main+preload OK，构建脚本 3.2s | `verify/final-build.log`（t4 集成轮；此前 `verify/build-t5.log`） |
| `pnpm --dir NetScoop run package` | exit 0，约 246.9s：真实 Node re-exec 后 electron-builder portable x64 成功；产出 `release/NetScoop.exe`（t4 集成轮最终打包） | `verify/final-package.log`（完整过程见 §5、§7） |

说明：PowerShell 下 `pnpm ... 2>&1` 会把包装器 stderr 横幅当错误导致 `$LASTEXITCODE=1`，所以上面用 `cmd /c "pnpm ... > log 2>&1"` 取真实退出码。

## 2. 单元测试与离线 e2e（默认 `pnpm test`，不访问外网）

- 18 个测试文件、**153 项全部通过**（约 27.3s，vitest 报告 24.57s；另有 `tests/real/ytdlp.real.test.ts` 1 项联网真实测试默认跳过，由 `pnpm run test:real` 单独运行），`verify/final-test.log`（t4 集成轮；此前 t5 为 `verify/test-t5h.log`；t1 首轮为 17 文件 133 项 `verify/test8.log`）。
- 单元 132 项 + deps-update 4 项 + HLS 3 项：`tests/url.test.ts`（提取/归一化/SSRF/DNS 私网/重定向）、`tests/ssrf.test.ts`（10 项：`safeFetch` 302→127.0.0.1 与 301→10.0.0.8 拒绝、超过 maxRedirects 拒绝、跨主机去 Cookie/Authorization、同主机保留、downloadDirect 302→回环拒绝、HLS 分段/EXT-X-KEY/EXT-X-MAP 私网拒绝、HTML 混合私网媒体只保留公网、仅私网无候选、内嵌浏览器捕获私网被过滤）、`tests/candidates.test.ts`（DRM 识别、画质选择 max→2160、1080p/720p 上限与“仅更高档”提示、MP4/H.264/AAC 同质量优先、仅音频与合流回退提示、自动/选择/DRM/播放列表决策）、`tests/naming.test.ts`、`tests/settings.test.ts`、`tests/state.test.ts`（允许转移、启动恢复、持久化剥离媒体 URL/formatId/请求头、键级脱敏 `redactPersistedUrl` 保留 `?v=`/`list`/`t`、敏感参数 token/sig/expires/key/X-Amz-Signature → REDACTED、`isRedactedUrl`）、`tests/retry.test.ts`、`tests/redact.test.ts`、`tests/html.test.ts`（video/source、og:video、JSON-LD、内联转义；强 DRM 信号拒绝、弱词仅提示不拒绝明文候选）、`tests/manifest.test.ts`、`tests/clipboard-watch.test.ts`、`tests/download.test.ts`（本地回环 HTTP：.part+Range 续传、200 重启、HTML 拒绝且不重试、404 不重试、503 三次重试、取消保留 .part）、`tests/ffmpeg.test.ts`、`tests/ytdlp.test.ts`（参数从不含 `--cookies-from-browser`、`--flat-playlist --playlist-end 50`、格式化解析、音频配对含 HLS `EXT-X-MEDIA` 独立音轨配对、DRM/直播/播放列表、错误分类）、`tests/analyze.test.ts`（L0 直链、HLS 清单（直链 `.m3u8` 走 yt-dlp 优先）、DRM MPD、L2 HTML 解析与私网媒体过滤、L1/L2 并行先得可用即停、L3 兜底、登录/验证码、SSRF、强/弱 DRM 关键词对比）、`tests/deps-update.test.ts`（4 项，真实 23MB yt-dlp 二进制 + 回环 release 服务：更新成功保留 `yt-dlp.exe.prev`、错误 SHA256 拒绝、损坏文件由 prev 回滚、已是最新 24h 缓存）、`tests/hls.test.ts`（3 项：2 项 HLS VOD 内置兜底：vendor ffmpeg 生成 mpeg2video+aac 多段 TS 清单，`inspectHls` 判定 VOD/非直播，`downloadHls` 下载并合并分段，`remuxToMp4` 以 `-c copy` + `aac_adtstoasc` 重封装，ffprobe 校验通过；1 项 master 变体 1080 清单 404 → 回退 720 清单成功）。
- 离线 e2e 14 项（`tests/e2e/offline.e2e.test.ts`，`pnpm run e2e:offline` 可单独跑）：本地回环 HTTP 夹具 + 真实 vendor ffmpeg/ffprobe（mpeg4+aac 样本，236KB），隔离 `userData`/输出目录：
  1. 单候选自动流程：L2 解析→下载→`-c copy` 重封装（faststart）→ffprobe 校验→原子移动→完成通知、历史、日志；临时目录删除；URL 中 `token=SECRET123` 不出现在快照/jobs.json/history.json/日志；
  2. 多候选 + `autoDownload=false`：停在 `needs_choice`，`choose` 后 `ready`，`startJob` 后完成；
  3. 剪贴板同 URL 再次复制（`fromClipboardSeq` 1→2）：两次都完成，第二次输出 `-2.mp4`，提示“仍按要求重新处理”；
  4. 25 个不同 URL 批量：接受 20、截断 5，消息含“已截断 5 个”，无确认框；
  5. 仅音频预设：保存 `.m4a`，跳过重封装，大小与源一致；
  6. DRM 页面：`failed` + `E_UNSUPPORTED_DRM`，历史 errorCode 记录，失败通知；
  7. 下载中取消：`canceled`，`.part` 保留（0<size<完整），`retry` 后完成且临时目录清理；
  8. 503 两次后成功：三次 GET 完成下载；
  9. 启动恢复：`downloading`→`failed E_INTERNAL` 且提示含“重试”、保留 `.part`；`analyzing`→重新排队并完成；设置/历史跨重启保持（autoDownload、720p、剪贴板 150/200ms、命名模板、并发、关闭嵌入兜底、通知、输出目录）。
  10. （t5/R2）经 `analyzeUrl → NetScoopService` 的直链 HLS 主路径：真实 vendor yt-dlp 对本地 master（`EXT-X-MEDIA TYPE=AUDIO` 独立音轨 + 视频变体）分析→选择最高视频并配对独立音轨→yt-dlp 下载合流→ffprobe 校验 `hasVideo=true, hasAudio=true`，`engine=yt-dlp`；
  11. （t5/R2）yt-dlp 不可用（路径不存在）时直链 HLS 回退内置 HLS：`engine=hls`、候选 note 含“内置 HLS 兜底”、变体带 `audioUrl`（`audio.m3u8`），`downloadHls` 下载视频与独立音轨，服务用 `ffmpeg -c copy` 合并两输入，ffprobe `hasAudio=true`；音轨缺失/失败时显式 `E_NO_MEDIA` 不静默丢音（代码路径 + 单测）；
  12. （t5/R2）HTML 页面中发现的 `.m3u8` 走“yt-dlp 优先、内置兜底”路径，ffprobe `hasAudio=true`；
  13. （t5/R3）含 `?v=abc123` 的页面 URL 在 `jobs.json` 中原样保留，重启后恢复到 `ready` 且有候选；
  14. （t5/R3）含 `?token=SECRET777&v=keep1` 的页面：`jobs.json` 中无 `SECRET777`、含 `token=REDACTED` 与 `v=keep1`，重启后任务为 `failed`、错误信息含“敏感参数”、hint/notice 含“重新粘贴”、候选清空。

## 3. P1 内嵌 Chromium 抓包（最小真实样本）

- 命令：`pnpm run e2e:p1`（`scripts/e2e-p1.mjs`；esbuild 打包 `src/e2e/p1.ts` 后由真实 `node_modules/electron/dist/electron.exe` 运行；移除 `ELECTRON_RUN_AS_NODE`；本地回环夹具，`--no-proxy-server`）。
- 样本：本地 `http://127.0.0.1:<port>/page.html`（`<video autoplay src="/media/secret-clip.mp4">`，真实 5s 640x360 mpeg4+aac mp4 约 300KB，由 vendor ffmpeg 生成）、`/gated.html`（密码框 + “请先登录后继续” + `class="captcha"`、“人机验证”）；两页都写应用内 Cookie。
- 结果（`verify/e2e-p1/result.json`，exit 0）：
  - Electron 45.8.3 / Chromium 156.0.8078.159；
  - `capture.found=true`，捕获 `{url:"http://127.0.0.1:<port>/media/secret-clip.mp4", kind:"direct", source:"webRequest"}`，`title="P1 抓包样本页"`，耗时 **1.99s**，隐藏窗口；
  - `gated`：`found=false, loginRequired=true, captcha=true, title="P1 登录/验证页"`（DOM 检测）；
  - 会话隔离：`persist:analysis` 分区有 `netscoop_p1`、`netscoop_p1_gated` 两个 Cookie，`session.defaultSession` 对同源 Cookie 列表为空 → `sessionIsolation.pass=true`。
  - 备注：该驱动进程的 userData 为 Electron 默认目录（未覆盖），因此分区物理路径显示 `%APPDATA%\Electron\Partitions\analysis`；正式应用 userData 为 `%APPDATA%\NetScoop`，分区在其下。
- 限制（未虚报）：最小样本，未做设计 §4.2 的 20 页/30–50 页统计基准；CDP 辅捕获已实现但本次 webRequest 先命中，未单独触发 CDP 证据；可见登录窗口（手动交互）与验证码后继续流程未自动化；仅测了本地回环页，未在公网站点实测登录墙。

## 4. P2 yt-dlp 真实样本

- 命令：`$env:HTTPS_PROXY='http://127.0.0.1:26001'; $env:HTTP_PROXY='http://127.0.0.1:26001'; $env:NODE_USE_ENV_PROXY='1'; pnpm run test:real`（`scripts/run-real-tests.mjs` → `vitest run tests/real`，`NETSCOOP_REAL=1`）。
- 样本：公开 HLS 流 `https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8`（Mux 测试流，Big Buck Bunny）。
- 结果（`verify/e2e-p2/result.json`，`verify/real2.log`，exit 0，46.2s）：
  - 分析（真实 `vendor/bin/yt-dlp.exe` 2026.12.12，`--dump-single-json --skip-download --no-playlist`）：3.04s，kind=video，site=generic，5 个格式（480p/720p/1080p/…，protocol hls，最高 1080 @ 6221.6 kbps）；
  - `selectVariant(candidate,'max')` → format 1080（1080p, mp4）；
  - 下载（真实 yt-dlp + `--ffmpeg-location vendor/bin`，`--concurrent-fragments 4`）：42.9s，931 次进度事件，产出 MP4 **488,204,087 字节**；
  - ffprobe 校验：`ok=true`，`duration=634.589667s`，流：audio aac + video h264 1920x1080；`hasVideo=true, hasAudio=true`。
- 限制：先用 `https://www.youtube.com/watch?v=BaW_jenozKc` 探测，返回 `null`（本环境反爬/机器人校验），未纳入真实样本；未做多站点与 §4.2 的 30–50 页统计；仅验证 L1（yt-dlp）路径；未加密 DASH 仅由 yt-dlp 尽力，未单独做真实 DASH 样本；`pnpm test` 默认不跑联网测试。

## 5. P4 打包与单文件 exe 启动

（由 `pnpm run e2e:p4` 填入，见 `verify/e2e-p4/result.json`；t4 集成轮最终打包后再次实测，记录见 `verify/e2e-p4/result-final.json`；t5 修复轮记录见 `verify/e2e-p4/result-t5.json`）

- 打包：`pnpm run package`（t4 集成轮最终：`verify/final-package.log` exit 0，约 246.9s）→ electron-builder 26.18.0 portable x64；实际 exe 体积、SHA256 与各工具版本见下方结果。**说明**：本机 `release/win-unpacked` 与 `release-build/` 内的 `resources/app.asar` 被外部进程锁定（`EBUSY`，非代码问题，当时无 NetScoop 进程可见；可能是杀毒/索引器或遗留句柄，未能定位持锁进程）；`scripts/package.mjs` 在默认 `release/win-unpacked` 不可删除时会依次尝试 `release-build/`、`release-build-<时间戳>/` 构建并把 `NetScoop.exe` 复制回 `release/`（这些目录已加入 `.gitignore`），随后 `pnpm --dir NetScoop run package` exit 0（最终轮使用 `release-build-1798818654248/`）。
- 启动自检：`release/NetScoop.exe` 在隔离 `NETSCOOP_USER_DATA`/`NETSCOOP_OUTPUT_DIR`/`NETSCOOP_BIN_DIR` 下启动（`NETSCOOP_START_HIDDEN=1`、`NETSCOOP_DISABLE_YTDLP_UPDATE=1`、`NETSCOOP_ALLOW_LOOPBACK=1`），`NETSCOOP_SELFTEST_URL` 注入本地 `page.html`（`<video src="/sample.mp4">`，真实 6s 640x360 mpeg4+aac 样本），`NETSCOOP_SELFTEST_QUIT=1` 在任务终态后退出。
- 打包结果（t4 集成轮最终，当前 `release/NetScoop.exe`）：**205,519,873 字节（196.0 MiB）**，SHA256 `f02b36b830a86ef6b43f960020ac36345dd147bbc50398511f6d267566a74c06`；electron-builder 26.18.0 portable x64；未签名（`no code signing certificate configured, signing is skipped`）。**体积低于设计目标 220–330MB**（压缩后比预估小；已内嵌 Electron 45.8.3 + yt-dlp 23,676,803 + ffmpeg 134,583,808 + ffprobe 134,379,520 字节 + ClipWatch 6,144 字节）。
- 启动自检结果（`verify/e2e-p4/result-final.json`，`node scripts\e2e-p4.mjs`，exit 0）：
  - `pass=true`、`exitCode=0`、`timedOut=false`；
  - 冷启动（进程启动→日志“服务已启动”，干净 `userData`/`bin`/`output`）：**16,987 ms**；总耗时（含下载与退出）**18,806 ms**；
  - 任务：`state=completed`，`site` 记录为 `0.1`（回环 IP 经 `siteFromUrl` 的展示值，无影响），`title="P4 打包自检页"`，输出 `P4 打包自检页_video.mp4` **308,130 字节**（与夹具一致，经真实 GUI 进程完成“L2 页面解析→直链下载→ffmpeg `-c copy` 重封装→ffprobe 校验→原子移动”）；
  - bin 种子文件齐全：`ClipWatch.exe 6,144`、`FFMPEG-LICENSE.txt 7,651`、`ffmpeg.exe 134,583,808`、`ffprobe.exe 134,379,520`、`versions.json 840`、`yt-dlp.exe 23,676,803`；
  - 日志含 `[selftest] 已提交自检链接`、`分析命中：页面解析，自动选择 视频 · MP4 · http`、`下载完成：…（308130 字节，6.0 秒）`、`[selftest] 任务结束：completed`；结果文件中保存的日志尾部已脱敏（URL 显示为 `<url>`）。
- 历史轮次（t5 修复轮：`verify/e2e-p4/result-t5.json`，exe 205,517,699 字节 SHA256 `56eb830d…c90a88`，冷启 16,682 ms/总 18,623 ms；t1 首轮：`result-cold.json`、`result-warm.json`，exe 205,517,395 字节 SHA256 `33f1bdf2…c0de3`，冷启 17,954 ms、第二次 18,079 ms、总耗时 20,192/20,345 ms；解包版 `win-unpacked\NetScoop.exe` 就绪 2,824 ms）。portable 每次启动把约 196MB 自解压到临时目录（约 14s），并非应用主进程初始化慢。
- **与设计目标对比（如实记录）**：体积 196MB < 220–330MB 目标下限（偏小，非超标）；冷启动 ≤5s（首次）/≤3s（后续）**未达标**——portable 单文件自解压本身约 14s，另有首启种子复制约 3s；解包版 `win-unpacked\NetScoop.exe` 就绪 2.8s 达到 ≤3s。若需达标，后续可评估 NSIS 安装版/zip 分发或减少自解压体积（非本轮范围）。
- 限制：自检入口仅用于验证（环境变量驱动），不是用户功能；未签名 exe 首次运行有 SmartScreen 提示；冷启动为“进程启动→日志出现‘服务已启动’”的观测值，非严格首帧时间；`release/win-unpacked/` 仅用于上述对比测量。

## 6. 未验证 / 阻塞项（如实标注）

- 设计 §4.2 的 P1/P2 全量统计基准未做（本轮要求最小真实样本）。
- 公网站点登录墙、CDP 辅捕获、可见窗口播放触发、验证码流程未自动化实测。
- 未加密 DASH 真实下载样本未做（仅 DRM 检测 + yt-dlp 尽力路径与单测）。
- 剪贴板真实系统剪贴板的端到端（ClipWatch.exe → 服务）手动测试：**未执行**（本轮无人工交互记录）；自动化覆盖到 `ClipboardWatcher`/`ClipboardMonitor` 逻辑、`ClipWatch.cs` 编译产物存在性与 `service.ingestUrls` 序列号路径；详见 §7。
- 应用本体无自动更新；未签名。
- HLS 主清单只逐一核验选中变体与主清单 CODECS/SESSION-KEY，其余变体未逐条核验（`inspectHls` note 标注）；`yt-dlp` 主路径依赖站点/yt-dlp 支持，内置 HLS 兜底不合并 HLS 直播、不处理非 AES-128 密钥。

## 7. t5 修复轮验证（对应 t3 评审 R1–R8）

本轮（2027-01-01，t5 repair-round-2）按 t3 报告修复后重测；之前 §1–§5 的记录保持为 t1/t2 历史轮次，最终测试数字以本节与 §2 为准。

| 项 | 修复 | 自动化证据（`pnpm test`，verify/test-t5h.log） |
|---|---|---|
| R1 SSRF/重定向 | `url.ts` 新增 `safeFetch`：初始 URL 与每一跳调用 `assertPublicHttpUrl`，`redirect:'manual'` ≤5 跳，跨主机去 Cookie/Authorization；`downloadDirect`、HLS 全部请求（清单/分段/密钥/`EXT-X-MAP`，`fetchBufferOnce`）、`headProbe`、DASH GET、HTML 与内嵌浏览器发现的媒体 URL 全部校验；`allowLoopback` 改为只放行回环（127.0.0.0/8、::1、localhost），其它私网/保留/metadata 仍拒绝；`AnalysisDeps.lookup` 可注入 | `tests/ssrf.test.ts` 10 项：`safeFetch` 302→127.0.0.1 拒、301→10.0.0.8 拒、超过 maxRedirects 拒、跨主机去 Cookie/Authorization、同主机保留、`downloadDirect` 302→回环拒（E_URL_BLOCKED）、HLS 分段/EXT-X-KEY/EXT-X-MAP 指向 10.0.0.9 拒（E_URL_BLOCKED）、HTML 混合私网只保留公网、仅私网无候选、浏览器捕获私网被过滤；`tests/analyze.test.ts` 补充 lookup 注入 |
| R2 HLS 主路径/音轨 | 直链 `.m3u8` 不再由 L0 直接定案：`analyzeUrl` 先跑 L1 yt-dlp，不可用/失败/无候选时回退 `runL0Hls`（内置 HLS），L3 不用于 `.m3u8`；HTML 发现的 HLS 交给 L3/内置 HLS（yt-dlp 若可用由候选引擎走 L1）；内置 `downloadHls` 解析 `EXT-X-MEDIA TYPE=AUDIO`，下载独立音轨并在 `service.runDownload` 以 `ffmpeg -c copy` 合并两输入，音轨缺失/失败显式 `E_NO_MEDIA`，不静默丢音；yt-dlp 侧 `isAudioOnlyFormat` 识别无 acodec 的独立音轨格式并配对 `formatId+audioFormatId`；master 首选变体清单失败回退其它变体 | `tests/e2e/offline.e2e.test.ts` #10（真实 yt-dlp 对本地 master：`engine=yt-dlp`、ffprobe hasVideo/hasAudio）、#11（yt-dlp 路径不存在→`engine=hls`、候选 note 含“内置 HLS 兜底”、变体带 `audioUrl`、合并后 ffprobe hasAudio=true）、#12（HTML 发现的 `.m3u8` 内置路径 hasAudio）；`tests/ytdlp.test.ts` 新增 EXT-X-MEDIA 独立音轨配对测试；`tests/hls.test.ts` 新增 master 变体 1080→404→回退 720 测试 |
| R3 jobs.json URL | `state.ts` 新增 `redactPersistedUrl`：只把敏感 query 参数（token/sig/signature/expires/key/auth/session/policy/nonce/x-amz-/x-goog-/x-oss- 等）值替换为 `REDACTED`，保留 `?v=`、`list`、`t` 等非敏感参数；`isRedactedUrl` 判定；`service.init` 对重启后仍可重排但 URL 含 `REDACTED` 的任务置 `failed`，明确提示“重新粘贴原始链接” | `tests/state.test.ts`（`?v=abc123&list=PL1&t=42` 保留、敏感参数脱敏、`stripJobForPersistence` 结果）；e2e #13（`?v=abc123` 重启后 ready 且有候选）、#14（`token=SECRET777` 不落盘、含 `token=REDACTED&v=keep1`、重启后 failed + 提示重新粘贴） |
| R4 HTML DRM | `html.ts` 新增强信号集合（`requestMediaKeySystemAccess(`、`MediaKeys`/`createMediaKeys(`、widevine/playready/fairplay key system、`skd://`、`#EXT-X-SESSION-KEY`、`METHOD=SAMPLE-AES`、`ContentProtection`）与 `detectHtmlDrm`（强信号→拒绝；弱词如 widevine/licenseUrl/encryptedMedia 仅作 `drmHints` 提示，不拒绝明文候选） | `tests/html.test.ts` 强/弱用例；`tests/analyze.test.ts` `/drm.php` 强信号拒绝、`/drm-words.php` 弱词 `drmSignals=[]` 且候选 `!drm`、note 含“疑似 DRM 关键词”、`decide=auto` |
| R5 变体清单回退 | `inspectHls` 按偏好顺序逐个尝试变体清单，失败回退并在 note 说明“仅依据主清单 CODECS/SESSION-KEY 判定/未逐一核验”；`downloadHls` 同样回退，全失败抛最后错误 | `tests/hls.test.ts` master 回退用例 |
| R6 CSP | `index.html` 生产 CSP `connect-src 'self'`（无 `ws://`）；`vite.config.ts` 新增 `devCspPlugin` 仅 `serve` 模式注入本地 HMR ws 源 | 构建产物 `dist/renderer/index.html` 实测 `connect-src 'self'`（本轮 grep 结果；开发服务器保留 ws 仅用于 HMR） |
| R7 文档 | 新建 `docs/DEPENDENCIES.md`（npm 精确版本 + 二进制 SHA256/许可/用途）；`deps.json` 引用已可解析；`docs/VERIFICATION.md` 新增本节（§7），修正 §6 对 §7 的悬空引用；`DESIGN/README.md` 中与 §10.1 冲突的默认 1080p 上限、>5 确认等条目已用删除线/〔§10.1 修订〕标注并改写为生效口径；README 同步 R2/R6 与测试数 | 文档审阅（本文件、README.md、DESIGN/README.md、docs/DEPENDENCIES.md） |
| R8 结论限定 | 本节记录 R1/R2 经服务路径（`analyzeUrl → NetScoopService → download/ffmpeg`）的重测证据；t2 `qa-report.md` 中关于验收项 5（yt-dlp 为主 HLS）与 SSRF 的宽泛结论只适用于 t2 旧版本，已在 `qa-report.md` 末尾追加限定说明 | e2e #10–#12（服务路径）+ `tests/ssrf.test.ts`；见 `qa-report.md` 末尾“t5 修复轮复核” |

- 验证命令（工作区根，`cmd /c` 取真实退出码）：`pnpm --dir NetScoop install` exit 0（`verify/install-t5.log`）；`pnpm --dir NetScoop test` exit 0（18 文件 153 通过 + 1 联网跳过，`verify/test-t5h.log`）；`pnpm --dir NetScoop run build` exit 0（`verify/build-t5.log`）；`pnpm --dir NetScoop run package` 见 §5/`verify/package-t5*.log`（注：首次尝试因 `release/win-unpacked/resources/app.asar` 被外部进程锁定报 EBUSY，`scripts/package.mjs` 增加回退：在 `release-build/` 或时间戳目录构建后复制 `NetScoop.exe` 到 `release/`）。
- **t4 集成轮最终复验（2027-01-01，提交 `ac9a27d` 后重跑）**：四条合同命令全部 exit 0 —— `verify/final-install.log`（约 1.5s）、`verify/final-test.log`（18 文件 153 通过 + 1 联网跳过，约 27.3s，vitest 24.57s）、`verify/final-build.log`（约 4.9s，构建脚本 3.2s）、`verify/final-package.log`（约 246.9s；本机两个 win-unpacked 的 app.asar 仍被外部进程锁定，脚本自动回退到 `release-build-<时间戳>/` 构建并复制到 `release/`）。最终 `release/NetScoop.exe` **205,519,873 字节（196.0 MiB）**，SHA256 `f02b36b830a86ef6b43f960020ac36345dd147bbc50398511f6d267566a74c06`；`node scripts\e2e-p4.mjs` 真机 GUI 自检 `pass=true`（`verify/e2e-p4/result-final.json`：冷启 16,987 ms、总 18,806 ms、输出 308,130 字节）。
- 仍未验证：真实系统剪贴板（ClipWatch.exe → 服务）手动端到端（本轮未做人工交互，如实标注）；公网登录墙/验证码/CDP 辅通道/可见窗口；未加密 DASH 真实样本；设计 §4.2 全量统计基准；`yt-dlp` 真实流程本轮未重新联网下载（P2 记录仍为 t1 样本，yt-dlp 主路径在本轮的验证为本地 HLS 夹具）。
