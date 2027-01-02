# NetScoop 网兜 v0.1.0

网兜（NetScoop）是一个 Windows x64 单文件便携桌面应用：复制或粘贴媒体页面链接，自动完成
**L0–L3 分析 → 候选决策 → 下载 → ffmpeg CPU 流复制重封装/合并 → ffprobe 校验 → 原子落盘 → 历史/通知**。
设计与用户修订基线见 [DESIGN/README.md](DESIGN/README.md)（已批准的设计提案全文 + 本实现的落地说明）。

> 不承诺“任意站点可下”。不登录即可完成公开媒体的完整流程；需要登录/验证码时给出应用内浏览器入口，但绝不读取或导入系统浏览器 Cookie，不绕过 DRM、付费墙、验证码或访问控制。

## 快速开始（验证命令）

```powershell
pnpm --dir NetScoop install        # 安装依赖（依赖版本锁定在 package.json + pnpm-lock.yaml）
pnpm --dir NetScoop test           # 单元测试 + 离线 service e2e（vitest，207 项，不访问外网）
pnpm --dir NetScoop run build      # 类型检查 + 渲染进程 Vite 构建 + 主进程/预加载 esbuild 打包
pnpm --dir NetScoop run package    # 获取固定版本 yt-dlp/ffmpeg/ffprobe → 构建 → electron-builder 单文件便携 exe
```

产出：`release/NetScoop.exe`（Windows x64 portable 单文件；首次运行解压后启动）。
其它入口：

| 命令 | 作用 |
|---|---|
| `pnpm run dev` | Vite 开发服务器 + Electron 调试 |
| `pnpm run e2e:offline` | 离线 e2e（`tests/e2e/offline.e2e.test.ts`，隔离 userData/输出目录，本地回环 fixture） |
| `pnpm run e2e:p1` | P1 内嵌 Chromium 抓包验证（真实 Electron 运行时，本地 fixture 页） |
| `pnpm run test:real` | P2 yt-dlp 真实样本验证（需网络/代理，`NETSCOOP_REAL=1`；默认样本为公开 HLS 流） |
| `pnpm run e2e:p4` | P4 打包验证：启动 `release/NetScoop.exe` 走真实 GUI 进程完成一次自检下载 |
| `pnpm run fetch-deps` | 按 `deps.json` 固定版本 + SHA256 下载 yt-dlp / ffmpeg LGPL / ffprobe 到 `vendor/` |
| `pnpm run build:clipwatch` | 用系统 csc.exe 编译剪贴板序列号辅助工具 `ClipWatch.exe`（需要 .NET Framework） |

注：本机若 `node` 是 Electron 包装器（`ELECTRON_RUN_AS_NODE=1`），`pnpm run package` 的脚本会自动用真实
Node.js 重新执行 electron-builder（可用 `NETSCOOP_NODE` 指定 node.exe）；其余脚本在两种运行时下都能工作。

## 用户修订的落实（与设计提案的差异）

1. **不强制登录**：未登录即可完成公开媒体的分析、候选选择、下载、合并、校验与落盘。登录是可选项：
   任务卡片/设置里的“应用内登录”打开可见的 Chromium 窗口（`persist:analysis` 分区），登录态只存在
   NetScoop 自己的持久化分区（`%APPDATA%\NetScoop\Partitions\analysis`），按站点由 Chromium 隔离。
   从不调用 `--cookies-from-browser`，不读取系统 Edge/Chrome/Firefox Cookie；传给 yt-dlp 的 Cookie 是从
   应用内分区导出到 `%LOCALAPPDATA%\NetScoop\tmp\cookies` 的临时 Netscape 文件，用完即删，且只发给与
   目标 URL 同主机的请求（`headersFor` 会剥掉跨站 Cookie）。
2. **下载设置与默认最高画质 MP4**（2027-01-02 用户修订）：`qualityPreset` 默认 `max`（最高画质），
   `containerPreference` 默认 `mp4`（MP4 优先）。**存在可用 MP4 变体时，只在符合画质上限的 MP4 中选最高画质**
   （先分辨率，再 H.264→HEVC/AV1/VP9 编码、AAC→Opus→MP3 音频、码率、体积），不会因为存在更高分辨率的
   WebM/MKV 而改选非 MP4；**没有任何 MP4 时**回退到最佳可用格式，并在任务 `notice` 写明“没有可用的 MP4 变体，
   已回退到最佳可用格式（…）”。设置可选 `containerPreference='any'` 恢复“不限容器、最高画质优先”的旧行为；
   保留 `1080p`、`720p`、`audio`（仅音频）预设：先按上限过滤，再应用 MP4 优先；只有更高档时选“可用的最低更高
   清晰度”并提示。规则由 `selectVariant`/`decide` 统一执行，覆盖直链、HLS、yt-dlp、HTML、浏览器捕获与合并路径，
   设置修改即时生效（下一次分析/选择/下载使用新设置）。
3. **批量 URL 无确认框**：粘贴/剪贴板里的多个 URL 去重（按归一化 URL）后直接建任务；>5 条也不弹确认框。
   保留设计的安全上限：单批最多 20 个 URL（`maxBatchUrls` 可调 1–20），超出的部分截断并在输入框下方和日志里
   明确提示；队列总量默认上限 100（`maxQueue`），满了会拒绝并提示。
3a. **待扫货列表 + 全局快捷键扫货**（2027-01-02 用户修订，XDownload 式）：启用剪贴板监听时，捕获到的 URL
   **默认追加到“待扫货列表”**（`pending.json`，跨重启保留；可在任务页顶部查看/移除/清空，最多 500 个），不再
   立即分析/下载；设置 `pendingListEnabled=false` 可恢复旧的“剪贴板链接立即处理”行为。手动入口：“加入待扫货”
   按钮或“读取剪贴板并添加”也把 URL 加入列表（单次可加入多个，超出 500 上限的会在提示/日志中说明）；
   “添加链接并立即分析”仍走旧的立即入队路径。扫货有两种显式提交方式：任务页的“立即扫货”按钮与**全局快捷键**
   （默认 `CommandOrControl+Alt+S`，避开运行中 XDownload 占用的 `Ctrl+Alt+D`；设置可改键或禁用）。每次扫货
   一次性提交列表中最前最多 20 个 URL（`maxBatchUrls` 可调 1–20），创建任务并自动完成分析 → 主视频过滤 → 选择
   → 下载；**扫货是显式提交，即使 `autoDownload=false`，主媒体唯一确定时也会自动选择并开始下载**（多候选/需登录
   仍按状态机停在 `needs_choice`/`needs_login` 并提示）。已提交项从列表移除，超出 20/队列已满/被过滤的项保留待
   下次；单批任一 URL 失败（脱敏、非法、重复处理中）不阻塞其余项；空列表按快捷键给出可见提示（系统通知 + 界面
   提示）且不创建任务。快捷键支持在窗口有/无焦点、隐藏到托盘时触发；设置变更时重新注册，退出时注销；注册失败
   （被其他程序占用/无效）在设置页、状态栏与日志给出提示并通知。
3b. **主视频识别与无关媒体过滤**（2027-01-02 用户修订）：默认只处理**当前 URL 页面的主视频**，屏蔽广告/推广、
   相关推荐视频、其他内嵌视频、背景音乐/独立 MP3 等无关媒体。基于多信号：主文档 `<video>/<source>/<audio>`、
   `og:video`、JSON-LD、内联配置；yt-dlp 对当前 URL 的主条目；主框架/iframe/请求上下文与发起者（`details.frame.url`/
   `initiatorOrigin`/`referrer`）；页面 URL/标题/ID 匹配度；时长/大小/音视频完整性；广告主机/关键词与第三方特征；
   候选置信度评分。默认界面与下载只显示/使用主媒体并提示“已过滤 N 个非主媒体”；任务卡与设置提供“显示全部
   媒体/包含其他媒体”入口查看并手动选择被过滤候选（被过滤候选不会被删除）；无法高置信判定时不会自动下载广告/
   推荐/无关音频，停在 `needs_choice` 或给出明确原因；直链输入与 yt-dlp 主条目不被关键词规则误伤，所有候选都
   被判为无关时仍保留全部候选供选择（不误删唯一主媒体）。规则、阈值、信号表与局限详见
   [docs/MAIN_MEDIA_FILTERING.md](docs/MAIN_MEDIA_FILTERING.md)。
4. **多候选不因缺少登录而阻塞**：登录/验证码页面上解析出的候选照常展示与选择；只有“确实没有任何可用候选且
   页面需要登录/验证码”时任务才进入 `needs_login`（可重试、可见登录引导），也保留“重试”按钮。
5. **ffmpeg 仅 CPU 流复制**：只执行 `-c copy`（视频+音频流复制）+ `-movflags +faststart` 的 MP4 重封装/合并，
   之后用 ffprobe 校验；不转码，无 GPU/NVENC 参数。ffmpeg/ffprobe 版本锁定，不自动更新。
6. 其余按设计提案：桌面优先 + 内嵌 Chromium 兜底、剪贴板监听、自动下载开关、默认目录/命名、状态机、持久化、
   并发与重试、TTL 清理、日志脱敏、限制与合规红线。

## 功能与实现位置

| 设计模块 | 实现文件 | 说明 |
|---|---|---|
| 输入/URL/SSRF | `src/core/url.ts` | 提取 http(s) 与 `www.` 链接、归一化、去重、20 上限；仅 http(s)；拒绝 localhost/私网/保留 IP/凭据 URL；HTML 抓取逐跳校验重定向（≤5 跳、≤5MB） |
| 剪贴板 | `src/core/clipboard-watch.ts`、`src/main/clipboard-monitor.ts`、`tools/ClipWatch.cs` | 默认轮询 100ms（可调 50–2000ms）、防抖 250ms（50–1000ms）；只处理含 URL 的 ≤100KB 文本；启用时先取基线不触发；用 Windows 剪贴板序列号区分“同 URL 再次复制”，可重新触发；首次启用需勾选同意；**默认先进入待扫货列表**（`pendingListEnabled=false` 恢复立即处理） |
| L0 直链/清单 | `src/core/analyze.ts`、`src/core/manifest.ts`、`src/core/hls.ts` | 直链 HEAD 类型探测；HLS 清单解析（主清单/媒体清单、AES-128 密钥、fMP4 `EXT-X-MAP`、DRM 信号）；DASH MPD 解析 DRM 信号 |
| L1 yt-dlp | `src/core/ytdlp.ts` | `--dump-single-json --skip-download`；已知站点走 L1 后再 L2；播放列表用 `--flat-playlist --playlist-end 50` 只读展示 ≤50 条，不整批展开下载 |
| L2 静态 HTML | `src/core/html.ts` | `<video>/<source>/<audio>`、`og:video*`、`twitter:player:stream`、JSON-LD `VideoObject`、内联媒体配置（含转义 `\u002F`/`\/`/`&amp;`） |
| L3 内嵌 Chromium | `src/main/browser.ts` | `persist:analysis` 分区、默认隐藏窗口、webRequest 主捕获 + CDP `Network.responseReceived` 辅捕获 + DOM 检测（登录/验证码/DRM）；登录或需播放验证时才显示可见窗口；拒绝所有权限请求、禁止 `window.open`、`webview`、非 http(s) 导航；25 秒超时 |
| 候选与决策 | `src/core/candidates.ts`、`src/core/main-media.ts` | 候选含来源、引擎、格式/质量、DRM、置信度 0–1、上下文、主媒体标记（`main`/`mainSignals`/`mainScore`/`filterReasons`）；过滤广告域名/直播/图片/过小文件；**主媒体识别与无关媒体过滤**（多信号评分 + 硬规则，默认只自动处理主视频；被过滤候选保留并可“显示全部媒体”手动选择；不确定 → `needs_choice`）；DRM 一律拒绝（`E_UNSUPPORTED_DRM`）；唯一主候选且置信度 ≥0.8 自动选择并按 MP4 优先选变体，多候选/低置信度进入 `needs_choice` 展示选择 |
| 待扫货/扫货快捷键 | `src/core/pending.ts`、`src/core/hotkey.ts`、`src/main/service.ts`、`src/main/main.ts` | 剪贴板/手动/批量 URL 先进入待扫货列表（持久化 `pending.json`，最多 500 条，可移除/清空）；“立即扫货”与全局快捷键（默认 `CommandOrControl+Alt+S`，可改键/禁用，注册失败提示）一次性提交最多 20 条，自动分析 → 主视频过滤 → 下载（即使 `autoDownload=false` 也自动开始），提交后清空已消费项、超出/失败项保留；快捷弹出/空列表给出可见反馈；与单实例/托盘/退出注销兼容 |
| 下载 | `src/core/download.ts`、`src/core/hls.ts`、`src/core/ytdlp.ts` | 内置直链下载器：`.part` + Range 续传、取消、3 次退避重试、Content-Type/Content-Length 校验、超时/限速；yt-dlp 为主力（站点 + HLS）：直链 `.m3u8` 先走 L1 yt-dlp，yt-dlp 不可用或失败时才回退内置 HLS；HLS VOD 内置兜底（AES-128 分段解密 + 合并，含 `EXT-X-MEDIA` 独立音轨下载与 `ffmpeg -c copy` 合并，音轨缺失/失败显式报错 E_NO_MEDIA，不会静默输出无音轨视频）；未加密 DASH 交给 yt-dlp 尽力处理 |
| 合并/校验 | `src/core/ffmpeg.ts`、`src/core/process.ts` | `-c copy -movflags +faststart`；ffprobe 校验时长/流/大小；取消时 `taskkill /T /F` 结束进程树；ffmpeg 若流复制失败会回退保留已通过 ffprobe 校验的原始文件并提示（不转码） |
| 状态/持久化 | `src/core/state.ts`、`src/main/service.ts`、`src/main/store.ts` | 状态机 + 允许转移表；`jobs.json`/`settings.json`/`history.json`/`login-sites.json` 原子写（临时文件 + rename，保留 `.bak`）；启动恢复（分析中→重新排队；下载/合并/校验中→失败并保留临时文件；等待态→重新排队）；取消/重试/移除；历史默认 800（500–1000）；临时目录 TTL 默认 72h 每小时清理；队列上限 100 |
| 调度默认值 | `src/core/settings.ts`、`src/main/service.ts` | 分析并发 2（1–3）、下载任务 2（1–4）、每主机 2（1–4）、分段 4（1–6）、合并 1；HTTP 重试 3 次（1s/2s/4s ±25% 抖动，重试仅限网络/408/425/429/5xx，403/404/410 不重试）；分析 30s/56s 硬上限、嵌入浏览器 25s、HTML 10s；限速可设（KB/s，0=不限）；失败原因与下一步建议写入任务 `error.hint` |
| 落盘 | `src/main/service.ts`、`src/core/naming.ts` | 临时目录 `<outputDir>\.NetScoop-tmp\<jobId>\` → ffprobe 校验 → 命名 `{title}_{resolution}.{ext}`（默认）→ 同名追加 `-2`/`-3` → 原子 rename 到输出目录（跨卷回退复制+删除）；默认 `%USERPROFILE%\Downloads\NetScoop` |
| 日志/脱敏 | `src/main/logger.ts`、`src/core/redact.ts` | 日志与磁盘快照中 URL 去查询串/片段/凭据，Cookie/Bearer/token 等键值打码；`jobs.json`/`history.json` 不保存候选的真实媒体 URL 与请求头（仅内存保留） |
| UI | `src/main/main.ts`、`src/preload/preload.ts`、`src/shared/api.ts`、`src/renderer/*` | 主窗口（任务/历史/设置/日志四个标签）；待扫货面板（列表/移除/清空/立即扫货/快捷键状态）；Windows 托盘（显示/打开下载目录/退出）、单实例、关闭时隐藏到托盘；任务列表含进度/取消/重试/候选与格式选择（默认仅主媒体，提示被过滤数量；“显示全部媒体”展开后该行仍保留并变为“仅显示主媒体”，可随时切回；候选可见性由纯函数 `src/shared/media-visibility.ts` 计算并单测）/播放列表只读/登录引导/打开文件夹；设置项完整且重启保持（画质、容器偏好、待扫货开关、快捷键、显示全部媒体、自动下载等）；完成/失败通知点击可打开文件位置或主窗口；扫货有系统通知 + 界面提示（含空列表/注册失败） |
| 工具与更新 | `src/main/deps.ts`、`src/main/browser.ts`、`scripts/fetch-deps.mjs` | 单 exe 内嵌 yt-dlp/ffmpeg/ffprobe/ClipWatch + 许可与版本清单；首启种子到 `%LOCALAPPDATA%\NetScoop\bin`（缺失或大小不一致时复制）；yt-dlp 每日检查更新（官方 release + SHA2-256SUMS 校验、临时文件、旧版 `yt-dlp.exe.prev` 回滚）；ffmpeg/ffprobe 锁定 |

### 设置项（`settings.json`，`%APPDATA%\NetScoop`）

| 键 | 默认 | 范围/说明 |
|---|---|---|
| `outputDir` | `%USERPROFILE%\Downloads\NetScoop` | 可在设置里选择目录（环境变量 `NETSCOOP_OUTPUT_DIR` 仅供 e2e 覆盖） |
| `namingTemplate` | `{title}_{resolution}` | 可用令牌 `{title}{resolution}{site}{id}{height}{width}{date}{ext}`；非法字符/保留名自动清理，基名 ≤80 字符 |
| `qualityPreset` | `max` | `max`（最高画质 MP4 优先）/`1080p`/`720p`/`audio`（仅音频） |
| `containerPreference` | `mp4` | `mp4`：存在可用 MP4 时只在符合上限的 MP4 中选最高画质，无 MP4 回退最佳可用格式并提示；`any`：不限容器，按最高画质（旧行为） |
| `pendingListEnabled` | `true` | `true`：剪贴板捕获的 URL 先追加到待扫货列表；`false`：恢复旧行为（剪贴板链接立即分析/下载） |
| `scoopHotkeyEnabled` | `true` | 是否注册全局扫货快捷键 |
| `scoopHotkey` | `CommandOrControl+Alt+S` | 全局扫货快捷键（Electron accelerator；可改键；空字符串或取消勾选 = 禁用）；默认避开 XDownload 的 `Ctrl+Alt+D`；注册失败在设置/状态栏/日志提示 |
| `showAllMedia` | `false` | `false`：任务只显示主媒体候选；`true`：显示全部候选（含被过滤的广告/推荐/无关音频）以便手动选择 |
| `clipboardConsent` | `false` | 首次启用剪贴板监听前必须由用户勾选同意 |
| `clipboardEnabled` | `false` | 未同意时强制为 `false` |
| `clipboardIntervalMs` | `100` | 50–2000 |
| `clipboardDebounceMs` | `250` | 50–1000 |
| `autoDownload` | `true` | 关：分析出候选后停在 `ready`/`needs_choice`，需手动点“开始下载” |
| `duplicateWindowMinutes` | `10` | 1–60；重复链接只提示，不弹确认框，仍按要求重新处理 |
| `maxBatchUrls` | `20` | 1–20；超出截断并提示 |
| `analysisConcurrency` | `2` | 1–3 |
| `downloadConcurrency` | `2` | 1–4 |
| `perHostConcurrency` | `2` | 1–4 |
| `segmentConcurrency` | `4` | 1–6（HLS 分段 / yt-dlp `--concurrent-fragments`） |
| `mergeConcurrency` | `1` | 固定 1（ffmpeg 合并串行） |
| `rateLimitKBps` | `0` | 0=不限速，最大 10,000,000 KB/s |
| `historyLimit` | `800` | 500–1000 |
| `tempTtlHours` | `72` | 1–720 |
| `embedBrowserFallback` | `true` | 关闭后 L3 不运行，仅提示 |
| `ytdlpUpdateCheck` | `true` | 每日一次检查 yt-dlp 更新（不更新 ffmpeg） |
| `notifyOnComplete` / `notifyOnFailure` | `true` | 系统通知开关 |
| `keepFailedTemp` | `true` | 失败时保留临时文件供重试 |
| `maxQueue`（仅内部，默认 100） | `100` | 队列中非终态任务的硬上限 |

### 数据与文件位置

| 位置 | 内容 |
|---|---|
| `%APPDATA%\NetScoop\`（Electron `userData`，dev 下为 `Electron`） | `settings.json`、`jobs.json`、`history.json`、`login-sites.json`、`pending.json`（待扫货列表，敏感查询参数落盘脱敏）、`logs\netscoop.log`（2MB 轮转保留 3 个）、`Partitions\analysis\`（应用内浏览器持久化分区） |
| `%LOCALAPPDATA%\NetScoop\bin\` | 首次启动释放的 `yt-dlp.exe`、`ffmpeg.exe`、`ffprobe.exe`、`ClipWatch.exe`、`FFMPEG-LICENSE.txt`、`versions.json`；yt-dlp 更新状态 `ytdlp-update.json`、旧版 `yt-dlp.exe.prev` |
| `%LOCALAPPDATA%\NetScoop\tmp\cookies\` | 仅当分析/下载需要应用内登录 Cookie 时生成的临时 Netscape Cookie 文件，任务结束即删 |
| `%USERPROFILE%\Downloads\NetScoop\`（默认） | 成品文件；下载中临时目录 `.NetScoop-tmp\<jobId>\`，成功后删除，失败按 `keepFailedTemp` 或 TTL 保留 |
| `%TEMP%` | portable exe 运行时自身解压目录（electron-builder 行为）；e2e 临时目录 |

## 安全、隐私与合规

- **不读取/导入系统浏览器 Cookie**：全仓库无 `--cookies-from-browser`，不访问 Chrome/Edge/Firefox 数据目录；仅应用内 `persist:analysis` 分区会话，按站点隔离。传给 yt-dlp 的 Cookie 文件为临时导出并只发往目标主机。
- **不向第三方发送 Cookie**；无遥测、无自动上传；不监听任何本地端口（主进程仅通过 IPC 与渲染进程通信；仅 e2e 夹具脚本在本地临时监听回环）。
- **渲染进程隔离**：`contextIsolation:true`、`sandbox:true`、`nodeIntegration:false`、`webSecurity:true`、`webviewTag:false`；CSP 禁止外联与 `frame-src`/`object-src`（`connect-src 'self'`；开发模式由 `vite.config.ts` 的 `devCspPlugin` 仅在 `vite serve` 时追加本地 HMR WebSocket 源，生产构建的 `dist/renderer/index.html` 不含任何 `ws://`）；所有 IPC 通过 preload 暴露的受限 API；内置浏览器分区拒绝全部权限请求（摄像头/麦克风/通知/地理位置等）、`setDisplayMediaRequestHandler` 拒绝屏幕采集、禁止新窗口与 `<webview>`、导航仅限 http(s)。
- **SSRF 限制**：所有出站请求（输入 URL、直链下载及每个重定向、HLS 主/媒体清单、分段、密钥、`EXT-X-MAP`、HTML 发现的媒体、内嵌浏览器捕获的媒体）都经 `assertPublicHttpUrl` 校验；重定向用 `redirect:'manual'` 逐跳复查（≤5 跳，跨主机去掉 Cookie/Authorization），拒绝非 http(s)、带凭据 URL、localhost/`.local`/`.internal` 等后缀、私网/回环/保留 IP 字面量与 DNS 解析到私网的地址；`allowLoopback` 仅 e2e/自检环境变量开启且只放行回环（127.0.0.1/::1/localhost），其它私网地址仍拒绝。
- **合规红线**：识别 DRM（Widevine/PlayReady/FairPlay/SAMPLE-AES/`ContentProtection`/EME 等）并拒绝，不绕过付费墙/验证码/访问控制；不提供过站抓取/批量爬虫功能；播放列表只读展示前 50 条；批量上限 20/批、队列上限 100；日志脱敏（Cookie、Bearer/token、签名 URL 查询串）。
- **无密钥/用户数据入库**：仓库不包含密钥、账号、Cookie、下载产物；`release/`、`verify/`、`vendor/bin`、`vendor/tools/ClipWatch.exe` 已在 `.gitignore` 中。

## 打包与内嵌工具

- `release/NetScoop.exe`：electron-builder `portable` 目标，Windows x64，asar 打包，内嵌 `bin/` 资源（yt-dlp、ffmpeg、ffprobe、ClipWatch、许可与版本清单）与 `icon.ico`。
- 首次启动：`DepsManager` 将内嵌工具种子复制到 `%LOCALAPPDATA%\NetScoop\bin`（缺失或大小不一致时覆盖；临时文件 + rename）；种子后探测版本并支持 yt-dlp 坏文件回滚（`yt-dlp.exe.prev`）；yt-dlp 更新失败/校验失败会保留旧版。
- **未签名**：exe 未做代码签名，Windows SmartScreen 首次运行会提示“未知发布者”，需用户确认“仍要运行”。应用自更新不内置（手动重新下载新版本 exe）。
- 固定版本与 SHA256 见 [deps.json](deps.json)、[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)；ffmpeg 为 BtbN LGPL 构建（win64-lgpl-8.1，无 GPL 组件）。
- 实测体积 **196.0 MiB（205,519,873 字节，t4 集成轮最终打包）**，低于 220–330MB 目标下限（压缩后比预估小）；SHA256 与冷启动实测见 [docs/VERIFICATION.md](docs/VERIFICATION.md)。**冷启动未达设计目标**：portable 单文件每次启动自解压约 14s，干净首启到服务就绪约 17s（另有种子复制约 3s）；解包版 `win-unpacked\NetScoop.exe` 就绪约 2.8s。详见 §5。

### yt-dlp 更新与回滚

- 每日一次（`ytdlpUpdateCheck` 开启时，设置/日志页有“检查 yt-dlp 更新”手动按钮）：读取 GitHub releases/latest，比较版本；下载 `yt-dlp.exe` 与 `SHA2-256SUMS`，校验 SHA256，写入 `yt-dlp.update.exe` 并运行 `--version` 验证，再把当前版本复制为 `yt-dlp.exe.prev`、原子替换；替换后版本探测失败自动恢复 `prev`。
- 自动化验证：`tests/deps-update.test.ts`（本地回环服务模拟 release，真实 yt-dlp 二进制 23MB）覆盖：更新成功并保留 prev、错误 SHA256 拒绝且不改动现有文件、损坏的 `yt-dlp.exe` 在启动时由 `prev` 回滚、已是最新时 24h 缓存提示。ffmpeg/ffprobe 不参与更新。

## 验证记录（真实样本，详见 [docs/VERIFICATION.md](docs/VERIFICATION.md)）

- **P1 内嵌抓包**：`pnpm run e2e:p1` 在真实 Electron 45.8.3（Chromium 156）里用本地 fixture 页验证：隐藏窗口 webRequest 捕获 `/media/secret-clip.mp4`（found=true，1.99s）；登录+验证码页 DOM 检测 `loginRequired=true, captcha=true`；应用内分区 Cookie 仅存在 `persist:analysis`，默认会话无 Cookie。**限制**：本轮为最小真实验证，未做设计 §4.2 的 20/30–50 页统计基准；CDP 辅通道与可见窗口登录流程未在自动化中单独验证（webRequest 先命中；登录窗口为手动交互）。
- **P2 yt-dlp**：`pnpm run test:real` 用真实 yt-dlp 2026.12.12 分析公开 HLS 流 `https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8` 并下载最高质量（format 1080）：分析 3.0s，下载 42.9s，产出 488,204,087 字节 MP4，ffprobe 校验 `duration 634.59s / H.264 1920x1080 + AAC`。**限制**：本环境访问 YouTube 被反爬拦截（`BaW_jenozKc` 返回 null），未做多站点统计；`yt-dlp` 真实下载测试需要网络与代理；未加密 DASH 仅由 yt-dlp 尽力处理。
- **P4 打包**：`pnpm run e2e:p4` 启动 `release/NetScoop.exe`（196.0 MiB，205,519,873 字节，SHA256 `f02b36b8…4c06`，t4 集成轮最终打包），通过环境变量让真实 GUI 进程入库一条自检链接并完成“页面解析→下载→ffmpeg 流复制→ffprobe 校验→落盘→退出”：exit 0，任务 `completed`，输出 308,130 字节 MP4，bin 种子 6 个文件齐全，冷启动到服务就绪 16,987 ms（总耗时 18,806 ms；t5 轮 16,682 ms；首轮 t1 打包冷启动 17,954 ms、第二次 18,079 ms；解包版 2,824 ms）。**冷启动未达 ≤5s/≤3s 目标**（portable 自解压约 14s），体积低于 220–330MB 目标下限，均如实记录在 docs/VERIFICATION.md §5。未签名的 SmartScreen 提示属于预期风险。
- **离线 e2e**：`pnpm run e2e:offline`（21 项）覆盖单候选自动下载+重封装+校验+原子移动、多候选选择、剪贴板同 URL 重触发（序列号）、25 URL 批量截断为 20、仅音频跳过重封装、DRM 拒绝、取消/重试、503 重试、启动恢复、设置/历史重启保持、日志/快照脱敏；以及 t5 修复轮新增的经服务路径用例：直链 HLS 走 yt-dlp 主路径（`engine=yt-dlp`、ffprobe 有视频+音频）、yt-dlp 不可用时内置 HLS 兜底并合并 `EXT-X-MEDIA` 独立音轨（ffprobe `hasAudio=true`）、HTML 发现的 HLS 内置路径、`?v=` 页面 URL 重启恢复、含敏感参数页面重启后明确提示重新粘贴；m02054 轮新增 5 项：待扫货列表剪贴板入列/显式扫货（`autoDownload=false` 也自动下载）/清空、待扫货跨重启持久化与脱敏重放拒绝/新 URL 继续可用、25 条待扫货分两次 20+5 提交、主视频过滤端到端（主视频自动下载，广告/iframe/音频被标记过滤且可手动选择）、MP4 优先端到端（720p MP4 胜过 1080p WebM；无 MP4 回退并提示）；t5 二轮修复新增 2 项：HLS `RESOLUTION=1920x1080/1280x720` 夹具的 720p/1080p 上限选择（MP4 容器）、并发 `Promise.all([scoopPending(), scoopPending()])` 单批无重复 + 并发 `addPendingUrls` 不丢失 + 扫货进行中新增项保留，并扩展多候选测试断言 `choose` 的 `job.notice` 与 IPC 结果一致。
- **单元测试**：174 项 + 7 项 `tests/media-visibility.test.ts`（候选可见性/过滤行/按钮文案纯函数：默认仅主媒体、展开态仍保留“仅显示主媒体”、全过滤收起态提示、旧候选无 `main` 字段兼容）（URL/SSRF/重定向/HLS 分段与密钥私网拦截、候选选择与画质 + MP4 优先/回退、主媒体识别与过滤（广告主机/关键词、iframe/第三方框、独立音频、低置信度、唯一主媒体保护、全过滤回退选择）、待扫货列表（入列/去重/上限/移除/清空/取批 20/持久化脱敏/规范化）、扫货快捷键（默认/归一化/冲突检测/显示标签）、命名冲突、设置钳制、状态机/恢复、重试退避、脱敏、HTML 解析与 DRM 强弱信号、HLS/DASH 清单与 master 变体回退、剪贴板防抖与序列号、直链下载、ffmpeg 参数、yt-dlp 参数与解析含独立音轨配对）；加上 4 项 yt-dlp 更新/回滚、3 项 HLS（2 项 VOD 内置兜底：真实 ffmpeg 生成分段 TS 清单 → downloadHls → `-c copy` 重封装 → ffprobe；1 项 master 变体清单回退）与 21 项离线 e2e；t5 二轮修复后 `pnpm test` 实测 23 个测试文件（22 通过 + 1 跳过），207 项中 206 项通过 + 1 项联网真实测试跳过（`verify/m02054-r2-test.log`，t5 二轮修复轮）。

## MVP 非目标（明确不做）

- 浏览器扩展（设计 §5 二期）
- 自研 DASH 下载/解密（未加密 DASH 仅交 yt-dlp 尽力）
- 直播流下载（HLS 仅 VOD；未结束清单/直播直接拒绝 `E_UNSUPPORTED`）
- 转码、GPU/NVENC 编码、抽音频转码（仅 `-c copy` 流复制；仅音频预设优先纯音频流，否则保存合流文件并提示）
- 图片/图集批量下载
- 播放列表整批下载/展开（只读展示 ≤50 条）
- macOS / Linux 构建
- 自动更新应用本体、遥测、云端同步

## 已知限制与未验证项（如实标注）

- **P1/P2 统计基准**：本轮只做最小真实样本验证，未达到设计 §4.2 的 20 页 / 30–50 页统计门槛；不得据此声称“支持任意站点”。YouTube 在本环境不可用（反爬）。
- **P1 细节**：CDP `Network.responseReceived` 辅捕获已实现但自动验证中 webRequest 先命中；可见窗口的登录/播放流程为手工交互，未做自动化 UI 测试；`webRequest` 捕获依赖媒体请求真正发出（页面未播放/未加载时可能捕获不到，此时给出 `E_NO_MEDIA` 与浏览器内打开引导）。
- **L3 结果**：浏览器只做“发现 + 捕获 URL + 登录/验证码/DRM 检测”，不在浏览器内执行下载；捕获到的直链/HLS 交给内置下载器或 yt-dlp。
- **HLS**：yt-dlp 为主力（直链 `.m3u8` 先走 L1 yt-dlp，yt-dlp 不可用或失败才回退内置 HLS）；内置兜底支持 VOD + AES-128 + fMP4，以及 `EXT-X-MEDIA TYPE=AUDIO` 独立音轨下载后经 ffmpeg `-c copy` 合并（音轨清单/下载失败显式报错并中止，不静默输出无音轨视频）；主清单中首个变体清单获取失败会回退到其它变体；直播、SAMPLE-AES/未知密钥方法拒绝。限制：只逐一核验主清单与选中的变体清单，其余变体未逐条核验（`inspectHls` note 标注）。
- **DASH**：仅 DRM 检测与交给 yt-dlp；无自研 DASH 下载。
- **ffmpeg**：只做流复制重封装/合并（`-c copy` + faststart），不做转码；若容器/编码不兼容导致流复制失败，会回退为保留 ffprobe 校验通过的原始文件并提示，或失败并给出可读原因。
- **剪贴板**：首启需用户勾选同意后才会开始监听；`ClipWatch.exe` 缺失时自动回退为 Electron 轮询（无系统序列号，同文本重复复制通过序号变更重新触发）；Electron 45 `clipboard.readText()` 为异步实现。
- **yt-dlp 更新**：依赖 GitHub API 可访问；离线时返回失败提示但不影响下载；网络更新测试不进入默认 `pnpm test`（本地 `tests/deps-update.test.ts` 已用回环服务真实验证）。
- **未签名 exe**：SmartScreen 警告为已知风险，未做签名。
- **打包环境**：本环境 `node` 为 Electron 包装器，`scripts/package.mjs` 检测到后需真实 node.exe（`NETSCOOP_NODE` 或常见路径）；`pnpm install` 会警告忽略 `electron-winstaller` 构建脚本（仅 NSIS 相关，portable 构建不受影响）。
- **app 自更新**：无，手动替换 exe。

## 仓库结构

```
NetScoop/
├─ DESIGN/README.md        设计提案（已批准）+ 实现落地说明
├─ docs/VERIFICATION.md    验证记录（P1/P2/P4、离线 e2e、命令与结果）
├─ docs/MAIN_MEDIA_FILTERING.md  主视频识别/无关媒体过滤与 MP4 优先规则、阈值、局限
├─ src/core/               纯 Node 核心：URL/命名/设置/候选/HTML/清单/下载/HLS/ffmpeg/yt-dlp/分析/剪贴板/状态/脱敏/重试
├─ src/main/               Electron 主进程：main、service（调度/管线）、store、logger、deps、browser、clipboard-monitor
├─ src/preload/            contextBridge API
├─ src/shared/api.ts       IPC 通道与类型
├─ src/renderer/           渲染进程（Vite 构建，无网络请求）
├─ src/e2e/p1.ts           P1 驱动
├─ scripts/                build/package/dev/fetch-deps/e2e-* /run-real-tests
├─ tests/                  单元测试 + tests/e2e 离线 e2e + tests/real 真实样本
├─ tools/ClipWatch.cs      剪贴板序列号辅助（csc 编译）
├─ build/                  icon.ico / icon.png
├─ vendor/                 运行期下载（不入库，见 .gitignore）；打包时内嵌
├─ deps.json               固定版本 + URL + SHA256 清单
├─ electron-builder.yml     portable x64 配置
└─ package.json
```

## 许可

NetScoop 代码 MIT（[LICENSE](LICENSE)）。内嵌第三方工具与许可见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) 与 `vendor/bin/FFMPEG-LICENSE.txt`。
