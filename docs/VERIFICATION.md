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

## 8. m02054 轮验证（待扫货列表/全局快捷键扫货、MP4 优先、主视频过滤）

本节记录用户 m02054 三项需求的实现与验证（2027-01-02，engineer）。§1–§7 保留为历史轮次；最终数字以本节为准。

### 8.1 合同验证命令（工作区根，`cmd /c` 取真实退出码）

| 命令 | 结果 | 日志 |
|---|---|---|
| `pnpm --dir NetScoop install` | exit 0（`verify/m02054-r2-install.log`；首轮日志 `verify/m02054-install.log`） | `verify/m02054-r2-install.log` |
| `pnpm --dir NetScoop run typecheck` | exit 0 | `verify/m02054-r2-typecheck.log` |
| `pnpm --dir NetScoop test` | exit 0 —— **23 个测试文件（22 通过 + 1 联网跳过），207 项中 206 通过 + 1 跳过**，约 32.6s（t5 二轮修复后；首轮 22 文件/198 项 197 通过见 `verify/m02054-test.log`） | `verify/m02054-r2-test.log` |
| `pnpm --dir NetScoop run build` | exit 0（typecheck OK / renderer OK / main+preload OK，4.8s） | `verify/m02054-r2-build.log` |
| `pnpm --dir NetScoop run package` | 见 §8.4（首轮）与 §8.6（t5 二轮修复后） | `verify/m02054-r2-package.log` |

### 8.2 测试覆盖（新增/更新）

- 新增 `tests/hotkey.test.ts`（5）：默认 `CommandOrControl+Alt+S`、归一化别名、非法输入拒绝、XDownload `Ctrl+Alt+D` 冲突检测、显示标签。
- 新增 `tests/pending.test.ts`（5）：入列顺序/去重、总量上限 500 与提示、移除/清空、`takePendingBatch` 25→20+5、持久化脱敏（`token=SECRET123` 落盘为 REDACTED、保留 `v=keep1` 与剪贴板序列号）、`normalizePendingItems` 容错。
- 新增 `tests/main-media.test.ts`（14）：广告主机/关键词判定；主视频 + 内联广告 + 独立 MP3（`html-primary` 主、`html-audio-1` `unrelated-audio`、内联 `ad-keyword`、`filteredCount`、`decide` 仍 auto 主视频）；iframe 广告页；浏览器捕获第三方 frame/第三方 initiator；广告主机；低置信度唯一主媒体保留但需选择；仅有音频页；全部被过滤 → `choice` 且原因含“已默认过滤”；多主候选 → `choice`；直链永不被过滤；播放列表保留为主；`filterReasonLabel`。
- 更新 `tests/candidates.test.ts`（+11）：MP4 优先（720p MP4 胜 1080p WebM；1080p/720p 上限内 MP4 优先；无 MP4 回退最佳并带“没有可用的 MP4 变体…回退”提示；`containerPreference:'any'` 恢复旧行为；m4v 视为 MP4；audio 预设不变）；`decide` 按 `main!==false` 过滤（忽略副候选、仅被过滤候选 → choice、多主候选 → choice、`containerPreference` 传递）。
- 更新 `tests/html.test.ts`（+3）：`video` 与 `audio` 拆分出 `html-primary`（`html-video-tag`）与 `html-audio-1`（`unrelated-audio`）；`og:video` + iframe 广告/第三方 iframe 信号（`iframe-ad`、`iframe-third-party`）；JSON-LD/内联的 `mainSignals`。
- 更新 `tests/state.test.ts`（+1）：`scoop`/`filteredCount`/`main`/`mainSignals`/`mainScore`/`filterReasons` 经 `stripJobForPersistence` 与 `normalizeLoadedJob` 往返保留，旧数据缺省安全。
- 更新 `tests/e2e/offline.e2e.test.ts`（14→19）：新增夹具 `/main-ad.html`（主视频 + audio MP3 + iframe 广告 + 内联广告/推荐）、`/mp4-priority.html`（1080p WebM + 720p MP4 source）、`/no-mp4.html`（仅 1080p WebM）；新增 5 项服务路径用例：
  1. 待扫货：空列表扫货 → 失败可见提示且不建任务；剪贴板入列不立即分析；重复入列忽略；`autoDownload=false` 下显式扫货仍自动下载并清空已消费项；
  2. 待扫货跨重启：`pending.json` 不落敏感值，重启后脱敏项拒绝重放（提示重新复制）且不阻塞后续新复制 URL；新 URL 继续入新列表并可扫货完成；
  3. 25 条待扫货 → 首次扫货 20 条、剩 5 条；第二次扫货 5 条、清空；
  4. 主视频过滤端到端：仅主视频自动选中并开始下载，广告/iframe/MP3 保留但 `main:false`（`filteredCount` 与 `notice` 含“已过滤/显示全部媒体”），可手动选择被过滤项再切回主视频并完成；
  5. MP4 优先端到端：720p MP4 胜过 1080p WebM；仅 WebM 时回退并提示“没有可用的 MP4 变体/回退”。
- 既有 14 项离线 e2e 与其余单元测试全部保持通过（回归）。

### 8.3 实现要点与文档

- 规则/阈值/信号/局限：新增 `docs/MAIN_MEDIA_FILTERING.md`；README 与 DESIGN §10.1 第 7–9 条同步；README 功能/设置/数据文件/仓库结构/测试数更新。
- 新增模块：`src/core/hotkey.ts`（归一化/冲突检测/显示标签）、`src/core/pending.ts`（待扫货纯逻辑与持久化脱敏）、`src/core/main-media.ts`（多信号评分 + 硬规则 + 唯一主媒体保护）；`src/core/candidates.ts`（MP4 优先与 `decide` 主媒体过滤）、`src/core/html.ts`（video/audio 拆分、iframe/ad 信号）、`src/core/analyze.ts`（主媒体标记、L3 上下文信号、`filteredCount`）、`src/core/settings.ts` / `types.ts` / `state.ts`；`src/main/service.ts`（`pending` 持久化、`addPendingUrls`/`removePending`/`clearPending`/`scoopPending`、`scoop` 强制自动下载）、`src/main/main.ts`（全局快捷键注册/注销/通知、剪贴板→待扫货默认、IPC、selftest 钩子）、`src/main/browser.ts`（frame/initiator/referrer 元数据）；`src/shared/api.ts` / `preload.ts` / `renderer/*`（待扫货面板、快捷键设置与状态、显示全部媒体切换、被过滤计数与徽标）。

### 8.4 打包与真机自检

- 首次 `pnpm --dir NetScoop run package`（`verify/m02054-package.log`）：构建成功，但 electron-builder 在写 `release/NetScoop.exe` 时卡在 `output file is locked for writing => waiting for unlock...` 直到 pnpm runner 300s 无输出被 SIGKILL（exit 1）。原因：用户正在运行的 NetScoop 来自 `release/NetScoop.exe`（PID 25380，portable 启动器仍持有旧 exe；实测写打开与重命名均被 Windows 拒绝）。未杀用户进程、未改用户配置。
- 修复 `scripts/package.mjs`：开始前检测 `release/NetScoop.exe` 是否被占用，占用或 `release/win-unpacked` 不可删时自动改用 `release-build*` 输出目录构建 portable；构建完成后若 `release/NetScoop.exe` 已解锁则覆盖就位，仍被占用则把新 exe 放到 `release/NetScoop-next.exe` 并在日志提示关闭 NetScoop 后复制/重跑。
- 第二次 `pnpm --dir NetScoop run package`（`verify/m02054-package2.log`）：**exit 0**；新 portable exe 产出在 `release-build/NetScoop.exe` 与 `release/NetScoop-next.exe`（旧 `release/NetScoop.exe` 因用户实例占用保持 2027-01-01 版本）。
  - `release/NetScoop-next.exe`：**205,527,428 字节**，SHA256 `ea773d45bd43931fa7a677c9b52790b56cf1f43e3789ee3de59cc2cefabc89bc`（与 `release-build/NetScoop.exe` 相同）。
  - 用户关闭 NetScoop 后重跑 `pnpm --dir NetScoop run package`（或把 `release/NetScoop-next.exe` 复制为 `release/NetScoop.exe`）即可让正式路径就位；按 captain 修订的验收第 9 项，占用期间允许交付 `release/NetScoop-next.exe` 并如实记录。
- 隔离真机自检（`verify/m02054-selftest.mjs`，隔离 `NETSCOOP_USER_DATA/OUTPUT_DIR/BIN_DIR/COOKIES_DIR`，`NETSCOOP_SELFTEST_PENDING=本地 page.html`（含主视频 + 一个独立 audio）, `NETSCOOP_SELFTEST_SCOOP=1`（与全局快捷键同一代码路径）, `NETSCOOP_SELFTEST_QUIT=1`，不触碰用户实例/配置）：
  - 直接启动 `release/NetScoop-next.exe` 时**未能验证新代码**：portable 自解压到 `%TEMP%\NetScoop`，该目录正被用户运行中的旧实例占用，自解压保留了旧 `app.exe`，启动的仍是旧版本（日志无扫货设置字段、无待扫货自检行、超时）；不据此认定新 exe 失败，仅记录 portable 共享解压目录的环境限制（旧实例关闭后再启动 `NetScoop-next.exe` 不会存在此冲突）。
  - 改用同一次构建产出的新解包版 `release-build/win-unpacked/NetScoop.exe`（SHA256 `0d9c317b47d893421b578ca1385a7e804cf24e74381d5a65b1e581b140017283`）跑同一自检：**pass=true**（`verify/m02054-selftest/result.json`）——冷启至服务就绪 5,738 ms、总 8,049 ms；日志 `扫货快捷键已注册：Ctrl/Cmd+Alt+S`；待扫货 1 → 扫货提交 1 个、剩余 0；任务 `state=completed`、`source=scoop`、`scoop=true`、`selectedCandidateId=html-primary`、`filteredCount=1`（独立 audio 被过滤）、`pendingCount=0`、输出 `m02054 selftest page_video.mp4` 308,130 字节；退出码 0。说明：自检中快捷键为注册成功路径（隔离 userData），未做真实按键触发。

### 8.5 未验证 / 限制（如实记录）

- 真实操作系统级全局快捷键触发（有无主窗口焦点、隐藏到托盘、与 XDownload `Ctrl+Alt+D` 同按的实机交互）未在本轮自动化中端到端验证：`globalShortcut.register` 逻辑、设置变更重注册、退出注销、失败提示均为代码审阅 + 类型检查 + 单元测试（`hotkey.test.ts`）覆盖；在打包 exe 中注册成功/失败日志未做人工按键验证。
- 真实系统剪贴板端到端（ClipWatch.exe → 待扫货列表）未人工验证；逻辑经 `tests/e2e/offline.e2e.test.ts` 以 `addPendingUrls` 服务路径覆盖。
- `needs_login` 流程（登录墙/验证码后在应用内浏览器登录并重试）与真实站点登录场景未作为本轮新增 e2e 覆盖（仅沿用既有实现与测试，不夸大覆盖）；真实 OS 下扫货快捷键“注册失败”通知（快捷键被其它程序占用）未实测，仅代码审阅与单元/类型检查覆盖。
- 渲染交互（点击“显示全部媒体/仅显示主媒体”按钮的真实 DOM 点击）未做浏览器自动化：候选可见性与按钮文案由纯函数 `getMediaVisibility` 的单测（`tests/media-visibility.test.ts`）覆盖，renderer 仅做一次内联渲染调用；未用临时 app 探针替代。
- 主媒体过滤在真实公网站点（含 SPA、加密/签名流、动态注入、同域广告、反爬）上的精度未做实测；阈值为启发式（0.5/0.8），可能误判少数站点，可通过“显示全部媒体”手动选择；已知局限见 `docs/MAIN_MEDIA_FILTERING.md`。
- `pnpm test` 默认不联网：`tests/real/ytdlp.real.test.ts` 1 项保持跳过。
- 未改动 XDownload、未创建 GitHub Release、未上传 exe、未提交 `release/`/临时验证文件（`verify/*.log` 在工作区根，非仓库内）。

### 8.6 二轮修复轮（t5，针对 t3 评审发现）

- **扫货串行化（单飞 + 原子消费）**：`NetScoopService.scoopPending()` 改为单飞（`scoopInFlight` Promise；并发第二次调用返回同一 Promise，不重复消费列表/不复活已消费项），实际工作移到 `runScoop()`：先用 `takePendingBatch` 取批并把 `this.pending = remaining` **原子移除并落盘**，再逐项校验/建任务；处理期间并发 `addPendingUrls` 进入 `this.pending`（即 remaining 尾部）；结束时需保留的被拒项（处理中重复、队列满）前置回列表 `this.pending = [...kept, ...this.pending]`，不会用批开始前的快照覆盖并发新增项。`main.ts` 的 `handleScoopHotkey()` 同样单飞（`scoopHotkeyInFlight`，`finally` 复位），快捷键与“立即扫货”按钮同时触发时共享同一 Promise，只产生一批任务与一次通知。
- **前缀归属统一**：service 消息保留自己的“扫货：已提交 N 个任务…”前缀；`main.ts` 日志直接输出 service 消息（不再拼 `扫货：`，消除 `扫货：扫货：`）；系统通知标题为 `NetScoop 扫货`，正文去掉 service 消息开头的 `扫货：`（如标题“NetScoop 扫货”+正文“已提交 1 个任务”），不重复“扫货”。`selftest` 的日志同样不再重复前缀。
- **过滤行/按钮在展开态仍渲染 + 纯函数单测**：新增 `src/shared/media-visibility.ts`（`getMediaVisibility(candidates, showAllMedia)` → `visible/filteredCount/hiddenCount/showFilterRow/filterNote/toggleLabel/emptyMainNote`）；`showFilterRow = filteredCount > 0 || showAllMedia`，因此 `showAllMedia=true` 时仍渲染该行与“仅显示主媒体”按钮，可随时切回仅主媒体视图；展开态即使没有被过滤项也保留“仅显示主媒体”按钮。收起态全过滤时 `visible` 为空、不列候选并提示“未找到高置信度的主媒体……请点击上方‘显示全部媒体’查看并手动选择需要的候选”；展开态直接显示带“已过滤（非主媒体）”徽标的候选（无空列表提示）。`renderer/main.ts` 改用该纯函数渲染，`docs/MAIN_MEDIA_FILTERING.md` §1/§5/§7/§8 同步按钮文案与行为。
- **choose 提示一致性**：`choose()` 在 `autoDownload=false` 时把 `已选择 <格式>；自动下载已关闭，请点击“开始下载”` 同时写入 `job.notice` 与 IPC 返回值；`autoDownload=true` 路径保持原行为（`notice` 置空、开始下载）。`tests/e2e/offline.e2e.test.ts` 的多候选用例新增断言 `after.notice === chosen.message` 且包含“自动下载已关闭/开始下载”。
- **文档限制补充**（`docs/MAIN_MEDIA_FILTERING.md` §7）：HTML 源无分辨率高度（720p/1080p 上限仅对带高度来源生效，由 HLS `RESOLUTION` 夹具端到端覆盖）；无 MP4 回退到 WebM/MKV 后仍尝试 `-c copy` 重封装为 MP4（失败且无独立音轨时保留校验通过的原始文件并提示“重封装失败…”）；第三方 iframe 承载唯一主媒体时全部被硬过滤 → `needs_choice`、默认界面不显示候选、需展开“显示全部媒体”手动选择（不删除、不自动下载）。
- **新增/更新测试**：`tests/media-visibility.test.ts`（7 项：默认仅主媒体 + 按钮/文案、展开态仍保留“仅显示主媒体”、无被过滤项时展开态仍保留切回按钮、无过滤行、全过滤收起态提示、全过滤展开态候选可见、旧候选无 `main` 字段兼容）；`tests/e2e/offline.e2e.test.ts` 19→21 项：新增 HLS `master-cap.m3u8`（`RESOLUTION=1920x1080` / `1280x720`）在 720p/1080p 预设下选中对应高度且容器为 MP4；新增并发回归（`Promise.all([scoopPending(), scoopPending()])` 只产生一批任务、无重复 URL、pending 清空；并发 `addPendingUrls` 两项都保留；扫货进行中新增 URL 不被覆盖并留待下次）。
- **合同命令复验（工作区根，`cmd /c` 取真实退出码，最终代码）**：`pnpm --dir NetScoop install` exit 0（`verify/m02054-r2-install.log`）；`pnpm --dir NetScoop test` exit 0（23 文件：22 通过 + 1 跳过；207 项：206 通过 + 1 跳过；`verify/m02054-r2-test.log`）；`pnpm --dir NetScoop run build` exit 0（`verify/m02054-r2-build.log`，4.6s）；`pnpm --dir NetScoop run package` exit 0（`verify/m02054-r2-package.log`）。此时用户运行中的 NetScoop 已释放文件锁，打包脚本正常写入 `release/NetScoop.exe`（`[package] done: release/NetScoop.exe`）：**205,521,581 字节**，SHA256 `c2706cd61be749f2bd0a6172699c49ca96d082181012d8f8a18e4972d469ac6f`（早先占用期间产出的 `release/NetScoop-next.exe` / `release-build/NetScoop.exe` 为上一轮 3a9f09c 版本，已被本次正确路径产出取代）。
- **未验证项保持如实**：真实 OS 快捷键按键/焦点/托盘触发、注册失败通知（被其它程序占用）、`needs_login` 流程、真实系统剪贴板端到端、真实网站过滤精度均仍列于 §8.5，未因本轮并发/渲染单测而夸大覆盖；未做 GUI 点击自动化，未创建 GitHub Release/上传 exe。

### 8.7 集成复验（t4，最终树）

- **最终树**：本地 `main` 在 3a9f09c（功能实现）与 dfe339e（二轮修复）之上，追加仅文档修正（`docs/MAIN_MEDIA_FILTERING.md` §5 第 2 步 DRM 措辞与实际 `decide` 实现对齐：仅 `usable` 为空时判 `drm`；本节）。源码/测试与 t3 评审通过版本一致。
- **合同命令复验（工作区根，`cmd /c` 取真实退出码，文档修正提交 7c3854b 之后重跑）**：`pnpm --dir NetScoop install` exit 0；`pnpm --dir NetScoop test` exit 0（**23 文件：22 通过 + 1 跳过；207 项：206 通过 + 1 跳过；耗时 47.76s**）；`pnpm --dir NetScoop run build` exit 0（3.5s）；`pnpm --dir NetScoop run package` exit 0（electron-builder 正常写入 `[package] done: release/NetScoop.exe`，无 EBUSY 回退）。日志位于工作区根 `verify/m02054-int2-*.log`（首轮 `verify/m02054-int-*.log` 为文档修正前同一代码树的运行：test 36.43s、build 3.4s、package exit 0）；均不入库。
- **最终便携 exe**：`NetScoop/release/NetScoop.exe`，**205,521,110 字节**，SHA256 `31FFFA505699E2AA314A0AF1D42CF9626999F91A28FECEB9A7528BCD4A69B454`（2027-01-02T14:25:35+08:00；同一代码树首次打包为 205,521,580 字节 / `AF25EB2A…4F6`，electron-builder portable 产物每次构建哈希不同，属构建非确定性的正常现象）。`release/NetScoop-next.exe` 与 `release-build/NetScoop.exe` 仍是上一轮 3a9f09c 构建（FF5225DF…732AE7），不随本次交付；新 exe 未上传/未创建 Release。
- **交付未验证项**：同 §8.5（真实 OS 快捷键按键/焦点/托盘、注册失败通知、`needs_login` 真实流程、真实系统剪贴板端到端、真实公网过滤精度）；本轮未新增 GUI 点击自动化；未杀/重启用户运行中的 NetScoop 进程，未改用户配置。
