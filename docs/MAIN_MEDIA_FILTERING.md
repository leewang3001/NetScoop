# 主视频识别与无关媒体过滤方案

> 对应需求（用户 m02054）：*"我实际上想下载一个视频（就是这个 url 中的主视频），其他被检查到的其实是一些类似于广告等等之类无关的视频或 mp3 等，我是不想要这些的，只关心主视频，……你自己看看有没有方案可以屏蔽掉无关的媒体"*。
>
> 实现：`src/core/main-media.ts`（分类/打分）、`src/core/html.ts`（HTML 信号）、`src/core/analyze.ts`（分析层信号与最终过滤）、`src/main/browser.ts`（请求上下文/主框架信息）、`src/core/candidates.ts`（`decide` 只用主媒体做自动选择）。本文档记录规则、阈值与已知局限；根因代码以注释保持一致。

## 1. 目标与不变量

1. **默认只处理当前 URL 对应页面的主视频**：广告/推广、相关推荐、其他内嵌视频（iframe 播放器）、背景音乐/独立 MP3 等无关媒体默认不展示、不参与自动选择、不自动下载。
2. **多信号、不依赖单一广告域名黑名单**：综合页面结构（`<video>/<source>/<audio>`、`og:video`、JSON-LD、内联配置）、是主文档还是第三方 iframe、请求发起者、yt-dlp 对当前 URL 的主条目、页面 URL/标题与媒体地址的匹配度、时长/音视频完整性、置信度。广告主机/关键词只是其中两类硬信号。
3. **过滤 ≠ 删除**：被过滤的候选仍保留在任务里并带 `main:false`、`filterReasons`、`mainScore`；界面默认隐藏，用户通过"显示全部媒体"（设置 `showAllMedia` 或任务卡上的切换按钮）可以看到并手动选择；展开后该行与"仅显示主媒体"按钮仍保留，可随时切回默认视图。
4. **不确定时宁可停下**：无法高置信判定主媒体（多个主媒体候选、只有被过滤候选、置信度不足）时，`decide` 返回 `needs_choice`；**不会自动下载广告、推荐或无关音频**。
5. **不得误删唯一主媒体**：只有"硬信号"才把候选降级；若所有候选都被判为非主媒体，仍全部保留为 `main:false` 交由用户选择（`decide` 走 `needs_choice` 并给出原因），而不是报"无媒体"；若存在没有硬信号的非主媒体（例如低置信度），其中的最高分者会被保留为主媒体。
6. **既有红线不变**：DRM 一律拒绝（`E_UNSUPPORTED_DRM`）；不绕过登录/付费墙/验证码；SSRF 校验不变；播放列表仍只读展示、不自动展开。

## 2. 信号来源

| 信号（`mainSignals`） | 来源 | 含义 |
|---|---|---|
| `direct-url` | L0 直链 HEAD 探测（`analyze.ts` `directCandidate`） | 用户直接输入的媒体地址，永远视为主媒体；即使路径/域名带 `ad`/`promo` 字样也不过滤 |
| `ytdlp-main-entry` | L1 yt-dlp `--dump-single-json` 对当前 URL 的主条目（`analyze.ts` `runL1`） | yt-dlp 认定该 URL 的媒体；其候选不再做 `ad-keyword` 文本降级 |
| `hls-manifest` | L0 HLS 清单 / DASH 清单解析 | 输入的 URL 本身是清单 |
| `html-video-tag` | L2 HTML `<video>/<source>` / `data-src` / `data-video-src`（`html.ts`） | 主文档内的视频标签 |
| `html-audio-tag` | L2 HTML `<audio>/<source>`（`html.ts`） | 主文档内的音频标签；页面同时有视频标签时作为"无关音频" |
| `og-video` | L2 HTML `og:video`、`og:video:url`、`og:video:secure_url`、`twitter:player:stream` | 页面声明的分享视频 |
| `json-ld` | L2 JSON-LD `VideoObject.contentUrl` | 结构化数据中的视频；置信度 0.7 |
| `inline-config` | L2 内联脚本中的媒体配置（m3u8/mpd/mp4 等） | 置信度 0.55；常是推荐位/播放器配置，需结合页面匹配度 |
| `iframe-ad` | L2：内联/JSON-LD 媒体所在主机与页面 `<iframe src>` 主机一致，且该 iframe 主机带广告词（`html.ts` `embeddedSignals`） | 媒体来自广告 iframe |
| `iframe-third-party` | L2：同上，但 iframe 是第三方嵌入播放器（非广告词、非页面主机） | 其他内嵌视频/第三方播放器 |
| `browser-capture` | L3 内嵌 Chromium 捕获（webRequest/CDP/DOM） | 置信度 0.72–0.76 |
| `dom-main-document` | L3 DOM 读取到的 `video/audio` 的 `currentSrc`/`<source>` | 主文档播放器 |
| `third-party-frame` | L3：请求所属 frame 的 URL 主机 ≠ 页面主机（`browser.ts` 把 `details.frame.url` 传给捕获回调） | 第三方 iframe 内的媒体 |
| `third-party-initiator` | L3：请求发起者（`details.initiatorOrigin` / `referrer`）与页面跨源，且发起者主机带广告词 | 广告脚本发起的请求 |

> 说明：L3 webRequest 只把当前捕获上下文（frame URL、发起者、referrer）合并进该媒体条目；不读取系统浏览器 Cookie，不改动浏览器分区策略。

## 3. 硬过滤规则（`hardReasonsFor`）

候选带以下任一原因即 `main:false`（`filterReasons` 记录全部原因）。硬规则对 `source === 'direct'` 或带 `direct-url` 信号的候选一律不生效。

| `filterReasons` | 条件 | 典型场景 |
|---|---|---|
| `ad-host` | 候选页面 URL、变体 URL、`audioUrl` 的主机命中广告主机词（`AD_HOST_TOKEN_RE`/`isAdHost`）；或第三方候选页面 URL 主机命中 | `ads.example.net/preroll.mp4` |
| `ad-keyword` | 候选页面 URL 或变体 URL 的路径/查询参数命中媒体关键词（`AD_MEDIA_KEYWORD_RE`：`ad/ads/advert/preroll/midroll/postroll/promo/sponsor/banner/tracking/tracker/pixel/impression/popunder/popup/recommend/recommended/related/sidebar/widget/outstream/vast/vpaid`）；仅对 `source !== 'yt-dlp'` 且非直链候选生效 | `/recommended/sidebar.mp4`、`/x?type=sidebar` |
| `iframe-ad` | 媒体来自广告 iframe（见 §2） | 广告 iframe 里的视频 |
| `iframe-embedded` | `iframe-third-party` 或 `third-party-frame`：媒体来自第三方 iframe / 非主框架 | 其他内嵌视频、第三方播放器 |
| `third-party` | `third-party-initiator`：广告脚本/第三方发起者请求的媒体 | 广告脚本动态插入的媒体 |
| `unrelated-audio` | 候选是纯音频（`kind === 'audio'` 或所有变体均为 `audioOnly`），且同一页面存在含视频变体的候选 | 背景音乐、独立 MP3、`<audio>` 标签 |
| `low-confidence` | 非硬过滤，仅在"没有主媒体"回退时用于说明最低分候选为何未达阈值；进入回退后该候选仍保留为 `main:true`（`filterReasons` 为空），仅 `mainScore` 低于阈值 | 极低置信度候选（如 0.15） |

注：`ad-host`/`ad-keyword` 允许候选用**第三方页面 URL**（例如 JSON-LD/内联配置里的广告媒体）触发，主页面内联媒体仍按页面 URL 判断；关键词正则按 `/ . _ - ? & =` 与字符串边界分词，避免 `download`/`load` 之类子串误伤（匹配的是 `ad`、`ads` 等独立词元）。

## 4. 置信度评分（`mainScore`，0–1）

`mainScore = clamp(0, 1, candidate.confidence + 加分 − 减分)`：

| 项 | 分值 | 说明 |
|---|---|---|
| 基础 | 0.55–0.95 | 候选自身 `confidence`（直链 0.95/HEAD 0.82、yt-dlp 0.9、HLS 清单 0.92、HTML primary 0.88、JSON-LD 0.7、内联 0.55、浏览器 0.72/0.76） |
| 同主机 | +0.05 | 候选页面 URL 主机与当前页面主机一致 |
| 页面身份匹配 | +0.10 | 页面路径/查询中的 token（≥3 字符，排除泛化词）或标题 token 出现在媒体 URL 路径/查询中（例如 `video-1080.mp4`、视频 ID） |
| 主文档结构信号 | +0.05 | `html-video-tag`、`og-video`、`ytdlp-main-entry`、`hls-manifest` 任一 |
| 时长 | +0.05 | `candidate.durationSec >= 20`（广告/预览通常更短） |
| 音视频完整 | +0.03 | 存在带 `acodec` 的（合流）变体 |
| 主文档 DOM | +0.08 | `dom-main-document`（L3 DOM 主文档播放器） |
| 主框架 | +0.05 | `browser-main-frame`（保留给主框架捕获） |
| 跨源 | −0.05 | 候选页面 URL 主机与页面主机不同，且无页面身份匹配 |
| 结构化/内联配置 | −0.03 | `json-ld` 或 `inline-config`（推荐位/播放器配置噪声更多） |

**判定阈值**：`CONFIDENCE_THRESHOLD = 0.5`。`main = 无硬过滤原因 且 mainScore ≥ 0.5`。

**保主媒体规则**（不误删唯一主媒体）：
1. 若没有任何候选是 `main`，且存在"没有硬原因"的候选：取 `mainScore` 最高者作为主媒体（移除 `low-confidence` 原因；不改动其他候选的硬原因）。
2. 若所有候选都有硬原因：全部 `main:false`（不删除）；`decide` 返回 `needs_choice`，原因明确写出"仅发现 N 个疑似广告/推荐/无关音频的媒体，已默认过滤；如确认需要，请在任务中展开'显示全部媒体'后手动选择"。
3. 仅有单个候选且其唯一硬原因是 `ad-keyword` 或 `unrelated-audio`（页面没有其他候选可比对）时：不强制过滤，保留为 `main:true`（无法确认是无关媒体，避免把唯一媒体误删）。

播放列表候选 `kind === 'playlist'` 不做主媒体判定（`main:true`，仍只读展示 ≤50 条）。

## 5. 自动决策与回退（`candidates.ts` `decide`）

1. 先按 `refineCandidates` 去重/排序（置信度高→可用最高清晰度）。
2. 仅当没有任何可用候选（`usable` 为空）且存在带 DRM 标记的候选 → `action: 'drm'`（维持 `E_UNSUPPORTED_DRM`）；存在可用候选时，带 DRM 的候选不参与自动选择（`mainPool` 只含 `isUsableCandidate` 通过的候选，既有行为）。
3. 只取 `main !== false` 的可用候选 `mainPool` 参与自动选择；`main === false` 的候选只保留展示（"显示全部媒体"），**绝不参与自动下载**。
4. `mainPool` 为空但存在可用的被过滤候选 → `needs_choice`（理由见 §4 规则 2）。
5. `mainPool` 唯一且置信度 ≥ `minAutoConfidence`（默认 0.8）→ 自动选择（再按 §6 的 MP4 优先规则选变体）；否则多候选/低置信度 → `needs_choice`。
6. 播放列表只读展示不自动展开。
7. 用户手动 `choose()` 可以选被过滤候选（界面在"显示全部媒体"下展示），此时任务照常下载所选格式并在日志记录"已手动选择被过滤的非主媒体"。

**透明性**：`AnalyzeResult.filteredCount` 与 `Job.filteredCount` 记录被过滤数量；任务 `notice` 追加 `已过滤 N 个疑似广告/推荐/无关媒体（可在"显示全部媒体"中查看）`。候选区展示由纯函数 `getMediaVisibility`（`src/shared/media-visibility.ts`）计算，界面按它的结果渲染：
- **默认（`showAllMedia=false`）**：只列主媒体候选；有被过滤项时显示"已过滤 N 个疑似广告/推荐/无关媒体（默认仅显示主媒体）"与"显示全部媒体（含 N 个被过滤项）"按钮。
- **展开（`showAllMedia=true`）**：列出全部候选（被过滤项带"已过滤（非主媒体）"徽标与原因文字）；该行**始终保留**，提示改为"已过滤 N 个疑似广告/推荐/无关媒体；当前显示全部媒体，被过滤项标有"已过滤"徽标。"，按钮变为"仅显示主媒体"，确保仅主媒体视图随时可达（不会被 `hiddenCount > 0` 条件吞掉）。即使本任务没有被过滤项，展开态也保留"仅显示主媒体"按钮，便于关闭全局开关。
- **无可见主媒体**：收起态且全部候选被过滤时，不渲染任何候选，显示提示「未找到高置信度的主媒体……不会自动下载。请点击上方“显示全部媒体”查看并手动选择需要的候选。」；展开态仍无主媒体时提示改为「……请从上方标有“已过滤”的候选中手动选择。」

注：`Job.filteredCount` 来自分析阶段，与当前候选中 `main === false` 的数量通常一致；若不一致（例如分析后字段变化），过滤行会额外显示"本次分析共过滤 N 个"。

## 6. 下载画质/容器（与主媒体过滤的关系）

- 默认 `containerPreference='mp4'`：存在 MP4 变体时只在 MP4 中选最高画质（先分辨率，再编码/码率/体积），不会因为存在更高分辨率的 WebM/MKV 改选非 MP4；无 MP4 时回退到最佳可用格式，并在任务 `notice` 写明"没有可用的 MP4 变体，已回退到最佳可用格式（…）"。
- 1080p/720p/audio 预设保持不变：上限过滤优先，再应用 MP4 优先；无 MP4 回退同理。
- 规则由 `selectVariant`/`decide` 统一执行，覆盖直链、HLS、yt-dlp、HTML、浏览器捕获与合并路径（HLS 选变体同样先按上限/高度/带宽，HLS 输出始终重封装为 MP4）。

## 7. 局限与未覆盖（如实记录）

- **启发式而非语义理解**：没有页面视觉/DOM 结构分析（如"播放器区域 vs 推荐区"）。仅凭 URL 关键词/主机词与结构信号，命名不含广告词、同源、无 iframe 的"推荐视频"可能与主视频同为主媒体（进入 `needs_choice` 而不是自动下载——安全但需要用户选一次）。
- **`ad-keyword` 可能误伤**：路径含 `related`/`sidebar`/`promo` 等词元的正片（例如 `/promo/feature.mp4`）会被降级，但不会被删除，可在"显示全部媒体"中手动选择；直链 URL 与 yt-dlp 主条目不受此规则影响。
- **iframe 判定依赖静态 HTML 的 `<iframe src>` 与 L3 的 `details.frame.url`**：JS 动态注入、跨域 `about:blank` frame、重定向 iframe 可能无法映射；此类媒体可能落入常规评分（不确定时停在 `needs_choice`）。
- **HTML 源没有分辨率高度**：`<video>/<source>` 解析出的变体只有 `url/kind/ext/container/protocol/audioOnly`，没有 `height`/`width`；因此 1080p/720p 上限对纯 HTML 源只在"存在高度"的来源（yt-dlp、HLS `RESOLUTION`、直链 HEAD 探测等）生效，HTML 源内的多 `<source>` 按容器优先（MP4 优先）与实际解析到的字段选择。带真实高度的 720p/1080p 上限与 MP4 容器端到端由 HLS `RESOLUTION=1920x1080/1280x720` 夹具覆盖（`tests/e2e/offline.e2e.test.ts`），MP4 优先于更高分辨率非 MP4 的规则由单元测试覆盖（`tests/candidates.test.ts`）。
- **WebM 回退仍走 MP4 重封装**：无 MP4 变体而回退到 WebM/MKV 等格式时，下载完成后仍会尝试 `ffmpeg -c copy` 重封装为 MP4（不转码）；重封装成功则输出 `.mp4`（流编码保持原样，如 VP9/Opus，播放器兼容性取决于客户端）；若重封装失败且没有独立音轨，则保留通过 ffprobe 校验的原始 WebM 文件并在任务 `notice` 提示"ffmpeg 流复制重封装失败，已保留校验通过的原始文件（未转码）"。网页 `<source>` 的 `type="video/webm"` 只影响容器优先选择与提示文案，不会改变输出编码。
- **第三方 iframe 承载唯一主媒体时的隐藏风险**：若页面真正要下载的视频只存在于第三方 iframe（非广告词）且页面没有其他候选，`iframe-third-party`/`third-party-frame` 属于硬过滤原因，全部候选 `main:false`；此时 `decide` 返回 `needs_choice`（不自动下载），默认界面不显示任何候选，只提示「未找到高置信度的主媒体……请点击上方“显示全部媒体”查看并手动选择」。这是有意的安全取舍（避免误自动下载嵌入的广告/推荐播放器），但用户需要手动展开一次；不删除候选，也不会误删唯一主媒体。
- **`third-party-initiator` 只匹配广告词发起者**，不是所有第三方发起者都过滤（避免误伤 CDN/播放器脚本）。
- **L3 只在 L1/L2 无候选时运行**，所以主文档有静态候选时不会用浏览器捕获补充页面的其他媒体。
- **离线 fixture 覆盖**为本地 HTML/真实 ffmpeg 场景；真实站点（YouTube、Bilibili 等）的广告/推荐结构未做统计基准，本轮不声称"任意站点都能准确去广告"。
- **已知未覆盖**：页面 `<video>` 的 `poster`/图片过滤沿用既有逻辑（图片本就不在候选范围）；直播/图片/播放列表批量本就不在范围。

## 8. 测试与验证对应

| 测试 | 覆盖 |
|---|---|
| `tests/main-media.test.ts`（14 项） | 主视频+内联广告+独立 MP3（`html-audio-1` → `unrelated-audio`、内联广告 → `ad-keyword`/`iframe-ad`）、iframe 广告、浏览器第三方 frame、广告主机/发起者、唯一低置信度主媒体保护、仅音频页面、全部被过滤 → `needs_choice`、多主媒体 → `needs_choice`、直链不被过滤、播放列表、原因文案 |
| `tests/html.test.ts`（+3 项） | `<video>` 与 `<audio>` 拆分、混合页面生成 `html-audio-1`、og:video + 广告 iframe 信号、JSON-LD/内联 `mainSignals` |
| `tests/candidates.test.ts`（+11 项） | MP4 优先/回退/上限、`containerPreference='any'`、`decide` 只按主媒体自动选择、仅被过滤候选 → `needs_choice` |
| `tests/media-visibility.test.ts`（7 项） | 纯函数 `getMediaVisibility`：默认仅主媒体 + 显示全部按钮/文案；`showAllMedia=true` 展开态仍保留按钮（"仅显示主媒体"）；无被过滤项时展开态仍保留切回按钮；全过滤收起态提示指向"显示全部媒体"、展开态提示手动选择；旧候选无 `main` 字段按主媒体处理 |
| `tests/e2e/offline.e2e.test.ts`（主媒体/MP4/并发端到端） | main-ad.html：仅主视频自动下载、被过滤数量与提示、手动选择被过滤候选、切回主候选后下载；mp4-priority.html：选 720p MP4 而非 1080p WebM；no-mp4.html：回退 WebM 并提示；HLS `master-cap.m3u8`（`RESOLUTION=1920x1080/1280x720`）：720p/1080p 预设选到对应高度且容器为 MP4；并发 `Promise.all([scoopPending(), scoopPending()])` 只产生一批任务且无重复 URL，并发 `addPendingUrls` 不丢失、扫货进行中新增项保留；`choose` 在 `autoDownload=false` 时 `job.notice` 与 IPC 结果一致 |
| `docs/VERIFICATION.md` | 命令与结果、未验证项（含 needs_login、快捷键注册失败通知） |

> 实现代码注释里的阈值/规则与本文件同步维护；若调整 `AD_*_RE`、`CONFIDENCE_THRESHOLD` 或加减分，请同时更新本文件与对应测试。
