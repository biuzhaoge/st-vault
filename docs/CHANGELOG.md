# 更新日志 · Changelog

## 0.3.9

### 中文

- 取关后的本地清理改为在固定时间预算内大批量删除。拥挤的清理队列从数小时缩短到数十分钟，升级后自动按新节奏排空，期间与前台读取的争用时间同步缩短。

### English

- Local cleanup after an unfollow deletes in large batches under a fixed time budget. A crowded cleanup queue now drains in minutes instead of hours, the existing backlog resumes at the new pace after upgrading, and foreground reads are contended for less time.

## 0.3.8

### 中文

- 选中历史录像时，播放器只检查与当前时间窗相交的已删除录像单元。大量历史回收记录不会拖慢无关日期的时间线。
- 主播清理先核对已确认的取关记录，再用索引检查现存媒体与回收任务。持续录制时，截图任务复用短时主播名单，新分片仍立即进入截图发现流程。
- 恢复巡检在后台核对已登记的文件，仅对疑似孤立的文件进入录制队列复核。磁盘繁忙时，巡检给录制和回放留出更多时间。
- 八天概览窗口不再因索引格数上限直接失败：目录视图超出预算时保留最近的完整时间格，主播列表照常显示。
- 同一份主播名单的并发读取合并为一次查询，页面刷新、录制巡检与截图调度不再各自重复发起重量查询。
- 运行时镜像缩小约 60 MB（531 MB → 471 MB）：界面依赖不再进入生产安装，Node 二进制去掉调试符号，依赖去重后只保留一份。
- 部署模板改名为 `compose.yaml`（Docker Compose 推荐名），架构文档改名为 `ARCHITECTURE*.md`，仓库内引用同步更新。

### English

- Opening an archive selection checks retired recording units within its time window. Reclaimed history from other dates no longer holds up the player timeline.
- Subject cleanup checks accepted unfollow receipts before probing indexed media and reclamation records. The screenshot scheduler reuses the history roster while continuing to discover newly committed fragments immediately.
- Recovery checks catalogued files in the background. Only potential orphans are rechecked under the recording queue, and recovery yields more time to recording and playback under load.
- An eight day overview window no longer fails at the tile budget: the directory keeps the newest whole tiles inside the budget so the broadcaster list still renders.
- Concurrent reads of one subject roster share a single query, so page refreshes, capture sweeps and screenshot scheduling stop repeating the same heavy read.
- The runtime image shrank by about 60 MB (531 MB → 471 MB): UI dependencies no longer enter the production install, the bundled Node binary is stripped, and deduplicated dependencies land once.
- The deployment template is now `compose.yaml` (the name Docker Compose recommends) and the architecture documents are `ARCHITECTURE*.md`; references across the repository were updated with them.

## 0.3.7

### 中文

- 时间线优先补齐屏幕上的空缺。标记已读或收藏时保留已显示的录像区间，减少小段反复扫光。
- 区间删除跳过已经结束的无关录像单元，减少每批回收进度写回的数据库往返。任务完成后立即重新读取磁盘可用空间。
- 修复少见的长分片跨过选区起点时，收藏覆盖和区间删除可能遗漏对应录像的问题。

### English

- Visible gaps on the timeline load first. Changing a favorite or marking footage as viewed keeps published intervals on screen while their markers refresh.
- Range deletion skips recording units that ended before the selection and uses fewer database calls per reclamation checkpoint. The server samples free disk space again when a job finishes.
- Fixed missing favorite coverage and range deletion for unusually long fragments that overlap the start of a selection.

## 0.3.6

### 中文

- 时间线按整天浏览，使用 15 分钟、30 分钟和 1 小时摘要。旧库自动迁移，进度可在状态面板查看。删除录像后，对应区间立即更新。
- 监控墙可同时观看在线主播。新标签页或设备接管工作台时，旧端停止观看，后台录制和截图继续运行。
- 调整账户、筛选和截图工具栏的留白，改善中英文对齐与触屏操作。

### English

- Browse the timeline in whole days using 15-minute, 30-minute and hourly summaries. Existing libraries migrate automatically and report progress in the status panel. Deletions update the affected intervals immediately.
- The monitor wall can show all online broadcasters. Opening a new workspace tab or taking over from another device ends viewing on the previous client while background recording and screenshots continue.
- Account controls, filters and screenshot actions have more room around their labels, with balanced alignment in both languages.

## 0.3.5

### 中文

- 列表时间线按 15 分钟、1 小时和 2 小时三级索引读取。录制写入只标记受影响的时段，后台逐级更新。旧库继续使用原有目录并逐步迁移摘要。
- 已显示的轨道在后台刷新时持续可见，只有首次加载区域显示扫光，所有可见冷区共用动画。确认删除后立即遮盖对应区间，只刷新受影响的主播和时段。

### English

- The directory timeline reads from 15-minute, one-hour, and two-hour indexes. Recording writes mark affected intervals and the background worker updates each level. Existing libraries retain their data and media mounts while summaries migrate progressively.
- Published tracks remain visible during background updates. Genuinely cold regions share a loading animation. Accepted deletions hide affected intervals immediately and refresh only affected subjects and time ranges.

## 0.3.4

### 中文

- 标题栏右上角常显当前构建版本，工作台与监控墙共用。
- 列表时间线按可见主播批量读取小时摘要。七天视图每行显示 84 格，短录像仍有标记。播放选区、截图和删除沿用精确时间。
- 升级后继续使用原有 data 和 media。旧库首次打开某段历史时会补建摘要，已经就绪的时段可先显示。

### English

- The directory reads hourly summaries for visible subjects in batches. Seven-day rows use 84 cells and retain brief recordings. Playback selections, screenshots and deletion use precise timestamps.
- The workbench and monitor wall show the build version in the upper-right corner of the title bar.
- Existing data and media mounts carry forward. Opening historical intervals for the first time builds missing summaries and displays ready intervals as they arrive.

## 0.3.3

### 中文

- 提高多路录制和截图的调度优先级。截图有空闲解码槽就开始处理；分片落盘变慢或截图积压时，目录查询和后台维护会减少并发。
- 列表时间线按跨度汇总并复用半天数据块，平移只补缺失时段。从一天扩展到多天时，新时段显示加载扫光。短录像和短时状态变化仍有标记，选区播放和截图定位保留原始精度。
- 监控墙与普通播放器共享观看名额，满额时显示封面，空位释放后自动接入。四核容器合计可观看四路，录制和截图独立调度。
- 合并直播封面更新，减少面板轮询及繁忙时的例行巡检。从 0.3.2 升级继续使用现有 data 和 media 挂载。

### English

- Concurrent recording and screenshots take priority. An available decoder can start a queued screenshot immediately. Slow recording writes or a growing screenshot queue reduce concurrent directory reads and background maintenance.
- The directory timeline adjusts detail to the displayed time span and reuses half-day blocks when panning. Expanding from one day to several shows a loading sweep over the new range. Short recordings and status changes stay visible, and playback selections and screenshot seeking retain their original precision.
- The monitor wall and regular player share live viewing slots. Waiting rooms display a cover and start when a slot opens. A four-core container supports four simultaneous views. Recording and screenshots run independently.
- Live cover updates are coalesced, panels poll less often, and routine checks yield under load. Upgrades from 0.3.2 reuse the existing data and media mounts.

## 0.3.2

### 中文

- 平移或缩放时间线时复用仍可见的数据，取消过期的数据库查询。主播状态或录像发生变化时，只刷新受影响的主播和时段。
- 选择长录像区间后先加载起点附近两分钟的播放清单，随后分段接续。截图翻页复用索引，收藏与选区继续覆盖整段录像。
- 合并同一天的录像日期查询，按写入量调整媒体库完整检查点。在集中读取历史录像时，后台截图任务会降低处理频率。
- 静态封面和头像复用缓存，收起状态面板后减少后台请求。从 0.3.1 升级可沿用现有 data 和 media 挂载。
- 刚确认删除就打开状态面板时，任务保持可见，收到服务端回执后继续显示实际进度。

### English

- Panning and zooming the timeline reuses visible data and cancels obsolete database queries. Changes to a streamer or recording refresh only the affected rows and time ranges.
- Playback of a long selection starts with a two-minute manifest and loads subsequent sections as needed. Screenshot pagination reuses its index. Favorites and selections still cover the full interval.
- Concurrent requests for the same recording date share one lookup. Full media-library checkpoints adapt to write volume, and background screenshot generation slows down during concurrent archive reads.
- Static covers and avatars use caching, and closing the status panel reduces background requests. Upgrades from 0.3.1 reuse the existing data and media mounts.
- Opening the status panel immediately after confirming a deletion keeps the task visible until the server receipt takes over.

## 0.3.1

### 中文

- 优化历史空白日期查询。稀疏录像库按日期索引查找首个可见分片，降低时间线查询开销。
- 优化关注清单同步。批量比对已有资料，只对新增或变更的主播资料调用写入流程，保留关注关系、归档和录制策略的完整核对。

### English

- Reduced the cost of finding empty recording dates in sparse libraries by using indexed lookups for the first visible fragment.
- Batched profile comparisons during follow synchronization. Only new or changed profiles enter the writer, while membership, archive evidence and recording policy are still reconciled for the full roster.

## 0.3.0

### 中文

- 新增动态监控墙，按在线列表排列公开和私密房间，支持连接失败自动重试，单用户同时播放额度提高到 8–64 路。
- 统一关注清单、批量直播状态与归档原因的来源，增加 SOCKS5 代理设置。
- 周期同步连续三轮失败才告警，恢复后自动清除。历史面板扩展至约 20 行，播放等待封面完整显示并带柔和模糊。

### English

- Added a live monitor wall with ordered public and private rooms and automatic connection retries. Per-user live playback capacity now ranges from 8 to 64 streams.
- Unified following, batch live status and archive classification sources. Added SOCKS5 proxy settings.
- Scheduled sync raises an alert after three consecutive failed rounds and clears it on recovery. History shows around 20 rows, and waiting players display the full cover with a soft blur.

## 0.2.0

### 中文

- 录像删除按页生成清单并分批回收空间。已确认任务可排队，重启后继续处理。
- 截图区支持点击播放、双击切换收藏和拖动批量反选。历史空白日期自动清理，当天保留。
- 主播筛选支持多选。点击列表序号切换录制，曾用名集中显示在播放器标题栏。
- 登录站点列表把 Stripchat 的主域名和中文子域名合并为一项。已有账户继续使用原绑定域名。
- 升级沿用现有数据、媒体和 PostgreSQL 挂载。

### English

- Recording deletion reclaims files as durable plan pages become available. Confirmed jobs queue and resume after restart.
- Click a screenshot to play, double-click to toggle its favorite status, or drag to toggle a range. Empty historical days are cleaned up while today is retained.
- Directory filters support multiple statuses. Click a row number to toggle recording. Former names appear in the player header.
- The sign-in list groups the main Stripchat domain and its Chinese subdomain. Existing accounts keep their bound host.
- Keep existing data, media, and PostgreSQL mounts when upgrading.

## 0.1.1

### 简体中文

- **工作台与触屏。** 桌面和平板横屏共用布局，缩放时菜单、时间线和截图按钮保持可用。触屏可上下滚动主播列表、横拖时间线取段、上下滑动截图翻页。手机、竖屏和过小的窗口显示尺寸提示。
- **时间线与列表滚动。** 滚动时保留仍在视野内的行和轨道，只为新进入视野的行加载并呈现数据。视图最右可浏览到今天午夜。状态轨道和录像覆盖轨道使用一致的底纹，便于辨认空白和实际覆盖。
- **截图与收藏。** 收藏按钮移到截图左上角，移除图片上的时间戳。已收藏的覆盖范围用粉色显示，优先于已看和未看颜色。删除非喜欢录像后，从原选区重新吸附到剩余覆盖。选区清空时关闭回放并保持列表浏览位置。
- **账户同步与状态。** 登录后后台立即补齐头像和默认封面，新加入的主播也立即排队下载，已有图片只在变化时更新。状态面板按事项展示结果、说明和可用的重试操作，存储条合并显示已用比例和剩余空间。密钥面板的输入、可用标签与账户面板对齐。
- **部署与存储。** Compose 默认映射 `10002:10002`，可信局域网可直接用 HTTP，现有 HTTPS 反向代理可继续使用。启动时检查 PostgreSQL 数据目录和 WAL 所在文件系统，避免在 9p 或 SMB 挂载上运行。PostgreSQL 仍为 18，升级时保留现有 `data`、`media` 和数据库挂载。Windows Docker Desktop 可将数据库放在 WSL 的 Linux 文件系统或本地 Docker 卷。

镜像 `biuzhaoge/st-vault:0.1.1` 和 `latest` 同时支持 `linux/amd64` 与 `linux/arm64`。

### English

- **Workspace and touch controls.** Desktop and landscape tablets share one layout that keeps menus, timelines, and screenshot controls usable as the window resizes. Swipe vertically to scroll the list or page through screenshots, and drag horizontally on a timeline to select footage. Phones, portrait screens, and undersized windows show a display-size prompt.
- **Timeline and list scrolling.** Rows that remain visible keep their loaded tracks. Only newly visible rows load and reveal data as you scroll. The view extends through midnight today. Matching status and coverage tracks make gaps and recorded footage easier to distinguish.
- **Screenshots and favorites.** The favorite button sits in the top-left corner of each screenshot, with no timestamp overlay. Favorite footage appears pink above the seen or unseen color. Deleting non-favorites snaps the original selection to remaining footage. If the range is empty, playback closes and the list stays at its current scroll position.
- **Account sync and status.** Sign-in immediately queues missing avatars and default covers, and newly followed broadcasters get the same treatment. Cached images refresh only when they change. Status rows show results, explanations, and retry actions where available. One storage bar shows used capacity and free space. The key panel aligns its entry and availability indicator with the Account panel.
- **Deployment and storage.** Compose publishes `10002:10002` by default. Direct HTTP works on trusted LANs, and existing HTTPS reverse proxies remain supported. Startup checks the PostgreSQL data and WAL filesystems and refuses 9p and SMB mounts. PostgreSQL stays on version 18. Keep your existing `data`, `media`, and database mounts when upgrading. On Windows Docker Desktop, database storage can use a WSL Linux filesystem or a local Docker volume.

The `biuzhaoge/st-vault:0.1.1` and `latest` tags support both `linux/amd64` and `linux/arm64`.

## 0.1.0

### 简体中文

ST-Vault 首个正式版。把公开直播的观看、录制和回看集中在一个可部署到 NAS 的工作台。

- **同步关注与录制。** 用账户 Cookies 同步 Stripchat 的关注清单，按主播开启自动录制。名称变更自动保留曾用名，归档的主播仍可查看已有录像。
- **从时间线找到想看的片段。** 状态与录像覆盖分轨显示。点击封面看直播，拖选有录像的范围回看，再点击截图定位到对应画面。
- **按录像单元管理媒体。** 支持用桃心保留片段，批量删除会保护喜欢的录像。已接受的删除任务在后台执行，并可在重启后继续。
- **单容器部署。** 包含 PostgreSQL，应用数据和媒体可分别挂载。提供中英文界面、运行状态面板和 Compose 部署模板。

镜像 `biuzhaoge/st-vault:0.1.0` 同时支持 `linux/amd64` 和 `linux/arm64`。新部署可直接使用文档中的 Compose 模板。替换现有容器时，请先备份 `data` 和 `media` 并保持原挂载路径。

### English

The first official ST-Vault release brings public livestream viewing, recording and replay into a single workspace for your NAS.

- **Sync follows and record.** Import your Stripchat following list with account cookies and enable automatic recording per broadcaster. ST-Vault remembers previous names and keeps existing recordings browsable in the archive.
- **Find footage on the timeline.** Broadcast status and recording coverage appear on separate tracks. Click a cover to watch live, select a recorded range to replay it, or click a snapshot to jump to its footage.
- **Manage complete recording units.** Favorite clips to protect them from bulk deletion. Accepted deletion jobs run in the background and can resume after a restart.
- **Deploy one container.** PostgreSQL is included, with separate mounts for app data and media. The workspace includes English and Simplified Chinese, a status panel and a Compose template.

The `biuzhaoge/st-vault:0.1.0` image supports `linux/amd64` and `linux/arm64`. Start a fresh deployment with the documented Compose template. When replacing an existing container, back up `data` and `media` first and keep their mount paths.
