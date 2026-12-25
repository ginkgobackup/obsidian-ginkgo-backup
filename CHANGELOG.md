# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.19] - 2026-12-25

### Changed
- **插件界面重设计为「原生 Obsidian 融合」风格**：全面重写 `styles.css`，所有颜色改由 Obsidian 官方 CSS 变量驱动（背景、文字、强调色、成功/警告/错误色），自动适配亮/暗主题与社区主题，不再固定紫色主题色。
- 时间线视图采用原生 ItemView 紧凑密度：点阵日历、4 列当日统计条、快照时间轴与语义标签；设置页自定义块、版本历史、快照详情、首次引导、仓库选择与恢复预览统一到 Obsidian 原生控件与弹窗规范，差异视图新增行号槽。

## [0.5.18] - 2026-11-11

### Fixed
- **推送永久失败：pending 队列被一条 `file:C:/...` 脏路径毒化**。vault 索引里出现了一条带协议前缀的路径（`file:C:/Users/.../某某.md`），第 0.5.17 版把它原样当作 `rel_path` 发到 `/staging/push`。服务端把它拼成 `<staging>/files/file:C:\...`，Windows 不允许路径段含 `:` ⇒ 建目录失败返回 500；因为一次请求是整批提交，**同批的正常笔记也一起失败**，失败后插件又把整批（含脏条目）回填进 pending，于是每次推送都是同一个「服务器错误」，永远推不上去。
- **新增 `isVaultRelativePath()` 守卫**（`utils.ts`）：带盘符/协议前缀（`file:`、`app:`、`obsidian:`）、绝对路径、含 `..` 的条目一律视为非法。三处生效 —— ① vault `modify` 事件里不再让脏路径入队；② `loadPendingCache()` 加载时直接剔除历史脏数据（升级后自动清掉毒丸）；③ 推送前再过滤一次，单条脏数据只被丢弃，不再拖垮整批。
- **`stagingPushFile()` 拒绝 vault 外路径**并给出 Notice，而不是发一个必失败请求。

## [0.5.17] - 2026-10-17

### Changed
- **缓存也移入本机 localStorage**：pending / hash 缓存不再写在 vault 内的 `plugins/ginkgo-backup/devices/<deviceId>/` 文件，改为与本机设备状态同一套 localStorage 命名空间（`ginkgo.<vaultKey>.cache.*`）。这样设备私有数据**彻底不落 vault**，不再随 OneDrive 等同步工具推到其它电脑、也不再在各自 vault 里堆积另一个设备的缓存目录。
- **升级自动迁移**：首次启动时把旧版写在 vault 内的缓存文件读入 localStorage，并清理本机自己的 `devices/<deviceId>/` 目录（不触碰其它设备的目录，避免删除操作经同步误删那台电脑仍在用的缓存）。
- **data.json 只保留已知偏好键**：加载后自动清除所有非当前版本的字段，包括历史遗留的 `autoBackup` / `autoBackupIntervalMinutes` 与设备私有字段（apiHost/apiPort/apiToken/sourceId/vaultIdentifier），避免残留字段继续被同步。

## [0.5.16] - 2026-10-17

### Fixed
- **多设备同步 Vault 时插件「推送」报错**：同一个 Vault（如放在 OneDrive）在两台电脑分别安装插件时，插件把设备级状态（apiToken / sourceId / vaultIdentifier）和缓存（pending.json / hash-cache.json）写在 vault 内，被同步工具双向推送导致跨设备污染 —— sourceId 串台指向另一台电脑的备份源，推送报内部错误；hash 缓存互相覆盖导致漏备。
- **sourceId 串台自愈**：`detectSourceId()` 现在会校验本机记录的 sourceId 是否真实存在、且 `source.path` 与当前 vault 路径一致；失效则按 vault 路径回退查找并写回本机，找不到则清空并提示重新配置。网络等临时故障不会误清有效记录。

### Changed
- **设备私有状态改存本机 localStorage**：apiHost / apiPort / apiToken / sourceId 移出 `data.json`（vault 内、会同步），改存 Obsidian 本机 localStorage（Electron 存于用户目录，不在 vault 内）—— 多台电脑各存各的，互不干扰。
- **新增设备标识（deviceId）自动生成**：桌面端取主机名 + 4 位随机后缀，存储于 localStorage，用户无需手动填写。
- **缓存按设备隔离**：pending / hash 缓存路径从 `plugins/ginkgo-backup/` 改为 `plugins/ginkgo-backup/devices/<deviceId>/`，每台电脑只读写自己的目录。旧缓存文件在升级后一次性迁入本机目录。
- **移除「Vault 标识符」设置项**：改由设备标识自动隔离，用户无需手动配置；设置页说明与首次引导文案同步更新。

## [0.5.15] - 2026-08-15

### Fixed
- **时间线视图重入竞态**：慢网络下重复触发 `onOpen`（刷新按钮/重新打开视图）会渲染两份日历与日列表。引入加载序号守卫（`loadSeq`），旧一轮 `await` 返回后不再渲染，过期请求的错误也不覆盖新一轮 UI。
- **401 退避期间 Notice 周期弹窗**：health 是公开端点，Token 无效时 `connected` 每 60s 翻转一次并触发 `onReconnected` 推送 pending，失败 Notice 周期性弹出。现在重连补推改在 `getProgress`（鉴权端点）成功之后触发，鉴权未恢复时静默退避，恢复后正常补推。
- **进度轮询无限 3s 重试**：备份进度轮询出错后无限快速重试。改为连续失败计数 + 指数退避（前 3 次 3s → 10s → 30s 封顶，成功归零），约 112 秒仍不可达则停止本会话轮询，交由状态刷新（60s）兜底。
- **API 错误消息硬编码中文**：`GinkgoApiError.userMessage` 直接返回中文文案，英文用户看到中文错误。错误码（`GinkgoErrorType`）由错误对象携带，文案映射移到调用侧（`ui-utils.ts`）走 i18n `t()`，新增 `error.network` / `error.auth` 等 6 组中英文 key。
- **版本对比 B 侧标签错误**：文件历史「与当前内容对比」的 B 侧（当前内容）标签误用「旧版本」。新增 `modal.diffCurrentVersion`（当前版本 / Current version）替换。
- **首见文件漏即时推送**：hash 缓存无基线的文件首次编辑被记为"未变更"不入 pending，最坏要等最长 1 小时的兜底全量备份。现在首见文件视为已变更（入 pending 并记录基线）。
- **取消备份在未配置备份源时报 400**：`cancelBackup` 未配置 sourceId 时直接 Notice 提示，不再发出必失败请求。
- **设置页备份源 ID 输入逐字符触发请求**：ID 文本框每次按键都触发 `detectSourceId()` + 整页重渲染，加 300ms 防抖（Obsidian `debounce`）。

### Changed
- **网络错误分类正则提取为纯函数**：`classifyNetworkError(message)` 移入 `utils.ts`，供 `api.ts` 与单元测试共用；仅明确连接层错误码（ECONNREFUSED / ENOTFOUND / timeout 等）判为"无法连接"，服务端错误消息（如 "failed to connect to database"）不误判，大小写不敏感。
- **补核心单测**：新增 `tests/encoding.test.ts`（中文/emoji/二进制/base64 分块边界 round-trip），`classifyNetworkError` 三类用例追加至 `tests/utils.test.ts`。
- **清理死代码与残留 i18n key**：时间线视图重复定义的 `DirectoryPage` 接口改为从 `types.ts` 导入；删除零使用的中英文 key（`command.pushPending` / `menu.pushPending` / `btn.pushPending` / `notice.pendingPushed` / `notice.pendingFailed` / `notice.pendingRestored`）；修正设置页缩进错乱。

## [0.5.14] - 2026-08-15

### Fixed
- **卸载竞态与清理**：`onunload` 同步停止状态刷新/进度轮询并拆除文件监听，pending 数据异步落地，快速卸载时不再丢失或重复执行。
- **API 错误窄化**：`getSourceById` 仅把 404 视为"源不存在"，网络/鉴权/服务端错误原样上抛，避免调用方误判源已删除而重复创建。
- **空 body 契约**：2xx 响应要求有 JSON body，空 body / 非 JSON body 显式抛错而非静默返回 undefined；确可返回空 body 的端点通过 `allowEmpty` 豁免。
- **401 退避**：鉴权失败（401）时重试间隔升至 60s，完整错误只记录一次，避免无限 10s 重试刷日志。
- **网络错误分类收窄**：仅匹配明确的连接层错误码/模式，宽泛的 "fetch"/"connect" 关键词不再把服务端错误（如 "failed to connect to database"）误判为"客户端未运行"。

## [0.5.13] - 2026-07-30

### Fixed
- **手动修改备份源 ID 后 UI 不刷新**：设置页「备份源」ID 文本框的 `onChange` 只更新了 `settings.sourceId` 与 `vaultSourceId`，未重新渲染面板，描述仍显示旧 ID（如「已配置（ID: 2）」）。同时 `vaultRepoPath`（用于文件历史定位）不会根据新源重新拉取，导致 vault 从 Dropbox（id2）迁移到 OneDrive（id15）后插件仍指向旧仓库路径。修复：保存设置后调用 `connectionManager.detectSourceId()` 重新拉取源信息更新 `vaultRepoPath`，并调用 `this.display()` 重新渲染面板。

## [0.5.12] - 2026-07-07

### Fixed
- **README 组网图缺失**：0.5.11 引用的 `mesh-architecture.png` 文件不存在，导致 README 显示图片占位符。替换为矢量 SVG 组网架构图，支持任意分辨率缩放。

## [0.5.11] - 2026-07-07

### Added
- **设置页顶部未连接提示**：当插件无法连接到 Ginkgo Backup 桌面端时，在设置面板最上方显示红色提示条与下载按钮，引导用户安装桌面引擎。

### Changed
- **README 前置依赖声明**：在标题下方新增 `[!IMPORTANT]` 提示块，明确说明本插件是 vault 的 Sensor，必须配合 Ginkgo Desktop Engine 使用。
- **README 架构图**：在「How it works」章节补充组网备份（Mesh）架构说明，放置组网图占位。

## [0.5.10] - 2026-07-04

### Removed
- **定时全量备份**：从设置页移除「定时全量备份」开关与「全量备份间隔」滑块。Ginkgo Backup 桌面端已提供定时全量备份能力，插件层重复实现不再保留。底层 `autoBackup` / `autoBackupIntervalMinutes` 字段及 `StagingManager.scheduleAutoBackup()` / `autoBackupTimer` 一并删除，`StagingManager` 不再持有 `onBackupVault` 回调。

### Changed
- **防抖延迟单位改为秒**：原 `autoBackupDebounceMs`（默认 30000ms）改为 `autoBackupDebounceSec`（默认 30s）。设置页滑块范围调整为 5-120 秒，步进 5 秒。`loadSettings` 自动迁移旧配置（毫秒 → 秒）。

## [0.5.9] - 2026-07-04

### Fixed
- **即时推送在插件启动后不生效**：`StagingManager.initialize()` 未调用 `setupAutoBackup()`，导致文件 `modify` 监听器与防抖推送函数仅在用户修改设置时才被注册。现在插件启动即注册。
- **调整防抖时间后旧定时器残留**：`setupAutoBackup()` 重建防抖函数前未取消上一轮定时器，可能在旧延迟上误触发推送。现在重建前先 `cancel()`。

### Changed
- **设置页滑块显示当前值**：防抖延迟、全量备份间隔、状态刷新间隔、大文件阈值四个滑块此前只显示裸数字（如 `30000`、`60`），用户无法判断实际时长。现在通过 `setDynamicTooltip`（Obsidian <1.13 鼠标悬停浮窗）和 `setDisplayFormat`（Obsidian ≥1.13 滑块旁内联）显示格式化时长（如 `5 秒`、`1 分 30 秒`、`1 小时 30 分`、`5 MB`）。新增 `time.seconds` / `time.minutes` / `time.hours` 三组中英文 i18n key。

## [0.5.8] - 2026-07-04

### Fixed
- **平台声明修正**：README hero blockquote、Requirements 章节及 SetupGuide 首步文案（中英双语）中移除 macOS / Linux，仅保留 Windows，与官网下载页实际可用平台一致。

## [0.5.7] - 2026-07-04

### Changed
- **列表页描述重写**：`manifest.json` 的 `description` 从"local-first"自包含话术改为明示「需配合 Ginkgo Backup 桌面端使用」，避免用户安装后才发现依赖。
- **README hero 加前置声明**：在 tagline 下方、Overview 之前插入 blockquote，明确说明本插件是桌面端前端、不能独立备份。
- **Quick Start 精简为 3 步**：移除"4-step welcome modal"递归描述，改为"the welcome guide walks you through connecting"。
- **新增「How it works」章节**：把原 FAQ 中「Why do I need a separate desktop app?」答案上提，配文字架构图，将依赖重新定位为「备份独立于 Obsidian 生命周期」的优势。
- **Disclosures 收紧付费说明**：移除桌面端付费档位（Cloud / Notion backup）的提及，插件页只声明"插件在免费版本下功能完整"。

### Removed
- **FAQ「Why do I need a separate desktop app?」条目**：内容已迁移到「How it works」章节。

## [0.5.0] - 2026-06-30

### Added
- **时间线日历视图**：快照列表改为日历选择日期 + 当天快照列表模式，前端拉取 500 条快照缓存后按日过滤。
- **状态栏「打开设置」菜单项**：右键状态栏图标可直接跳转到本插件设置页。
- **配置完成后自动触发全量备份**：绑定 Vault 后立即备份，无需等待下一个调度周期。

### Changed
- **设置页 UI 精简**：移除 Banner logo 图标，保留名称与版本；连接状态改为紧凑胶囊样式（含 7px 状态点）。
- **时间线「当天大小」指标**：从 `total_size` 累加改为 `new_bytes` 累加，避免误解为中英文标签同步调整。
- **API 错误响应容错**：用 `safeParseJson` 解析服务端错误体，兼容 Nginx 纯文本错误（如 HTTPS/HTTP 协议错配），不再抛出 "Unexpected token"。

### Fixed
- **时间线日期显示 1970**：`tsToDate` 时间戳阈值（ns/µs/ms）修正，原阈值在 2026 年后失效。
- **「跳到最新」重复添加概览卡片**：在 `renderDayList` 中清理 `.ginkgo-day-summary` 元素。

## [0.4.2] - 2026-06-25

### Fixed
- **设置页版本号硬编码**：Banner 中显示 `v0.3.0` 与实际不符，改用 `manifest.version`。
- **hash-cache 跨设备污染**：当 `vaultIdentifier` 非空时，缓存按标识符子目录隔离，避免多设备同步 Vault 时哈希/pending 缓存互相覆盖。
- **timeline-view 脆弱 DOM 索引**：用 `contentEl` 替换 `containerEl.children[1]`。
- **isExcluded 误排除**：原前缀匹配会把 `notes` 误排除 `notes-archive/`，改为分段匹配。
- **onunload 未等待 finalize**：异常落地逻辑改为 fire-and-forget + try/catch，避免快速卸载时丢失 pending。

### Changed
- **HTTPS 强制**：非 localhost / 非内网 IP 默认走 HTTPS，避免 Token 明文走 HTTP。
- **统一时间戳转换**：新增 `tsToDate()` 统一处理 ns/µs/ms 三种单位，消除分散的魔法数字。
- **公共 utils 抽取**：`formatBytes` / `logError` / `handleError` / `tsToDate` 等不再在 4+ 文件重复。
- **魔法数字常量化**：LCS 阈值、base64 分块大小、哨兵时间戳均提取为命名常量。

### Added
- **首次启用引导**：Token 未配置或未连接时自动弹出 SetupGuideModal，含四步引导与一键测试连接。
- **i18n 完整覆盖 SetupGuide**：新增 `setup.*` 共 16 个 key 的中英文翻译。
- **恢复前自动备份**：覆盖当前文件前先把当前内容推送到 staging，避免本地未推送的改动被覆盖丢失。
- **纯函数单测**：新增 `tests/utils.test.ts` 覆盖 `formatBytes` / `isPathExcluded` / `tsToDate` / `isSentinelTs` / `effectiveTs`。

### Removed
- 删除未使用的 `file-diff-modal.ts`（死代码）。
- 移除未使用的 `diff` / `@types/diff` 依赖。

## [0.4.1] - 2026-06

- 初始公开版本：即时推送、全量备份、版本对比、A/B 比对、一键恢复、中英双语。
