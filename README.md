# 知岚共读室

以 [meowmana/coread](https://github.com/meowmana/coread) 为基础的两人私用共读室，保留上游 MIT 许可。鉴权、私密草稿与最近上下文的设计参考 [idleprocesscc/co-reading-mcp](https://github.com/idleprocesscc/co-reading-mcp)，权限边界按本项目重新实现。

网页与远程 MCP 共用一个 HTTPS 入口：
- 网页：https://reading.ddnsto.com/
- MCP：https://reading.ddnsto.com/mcp
- 部署说明：[NAS 与 DDNSTO](deploy/README.md)

## 使用方式

网页登录后可导入 EPUB/TXT/Markdown、翻页、划线、批注、回复、保存进度，并导出 EPUB/Markdown 或完整书库备份。浏览器页表与 MCP 共用段落编号和 UTF-16 偏移；换设备重新排版后，段落锚点保持稳定。

默认作者为知和岚，可在设置页保存。人类新批注默认私密；保存时勾选分享，或在批注线程点击“分享给岚”后，AI 才能读取整条线程。撤回分享会阻止后续读取，不能清除 AI 已经接收的旧上下文。

## 安全与连接

没有匿名阅读模式。启动前必须设置 HTTPS 的 COREAD_PUBLIC_URL 和 scrypt 格式的 COREAD_PASSWORD_HASH。网页使用 HttpOnly/Secure 会话及同源 CSRF；远程 MCP 使用官方 SDK 提供的 OAuth 授权码、PKCE S256、DCR、刷新和撤销。MCP 凭据没有分享草稿、修改设置、删书或恢复备份的权限。

原有关门功能保留为 AI 访问开关，覆盖全部阅读工具。网页主人仍可正常管理共读室。旧 SSE 入口返回迁移提示，统一使用 /mcp。

本地 stdio 仍可通过 npm run mcp 使用，只能读取共享内容和以 AI 身份写入；它不提供网页主人权限。

## MCP 工具

保留 list_books、read_book、add_comment、list_comments、get_toc、import_book、delete_comment、update_progress、get_reading_stats、add_reading_note。新增 get_recent_activity，一次返回最近书籍位置、共享划线、批注、回复与增量游标。

list_comments 可使用 limit（最多 100）和 after_id 继续读取。普通读取不推进共享书签；read_book 仅兼容旧版显示分页，取书页、取原文和 get_recent_activity 均不产生阅读记录；只有确认读过的范围才计入阅读。

## 开发与检查

使用 Node.js 24。安装依赖后运行 npm run check、npm test 和 npm run build。npm run start 与 npm run mcp:sse 都启动同一个受保护的网页/MCP 服务，不再开启单独的裸露 MCP 端口。

新增集成测试覆盖匿名拒绝、CSRF、OAuth/PKCE、私密线程、额外参数拒绝、显式分享和撤回、动态游标、服务重启、令牌轮换、导入导出与备份恢复。原有分页、引文校准、阅读时长与辅助阅读测试继续保留。

## 数据

默认数据库 data/coread.db，授权数据在独立 coread.db.auth 文件中，不进入书库导出。schemaVersion 6 备份保留私密状态、作者角色、AI 阅读日志和活动数据；支持导入 v1–v5 备份（保留旧共享书签，不分配给任何人），历史人类/未知作者批注保守恢复为私密。

旧 Reading Nest 的格式尚需现场核实；新服务使用独立数据目录，部署脚本保留旧容器与挂载，不自动把不兼容数据库当作 coread 数据读取。

### 三人书架与笔记解锁
在 OAuth 批准页为岚或 Lumi 选择真实阅读身份；旧通用授权没有新书架或笔记权限，不会代入任何一人。工具 `get_shelves`、`shelf_action` 提供独立书架与邀请；`get_bookmark` 和 `update_progress` 保存个人原文坐标；`record_read_range` 只登记本人真实读过的原文 UTF-16 区间；`pending_notes` 不返回正文，只有主动调用 `peek_note` 才揭开某条共读讨论。不改变读过的范围。私人笔记只向作者本人开放。`/?book=<书籍编号>` 打开原阅读器，按本人书签继续。目录与预览不写进度。

浏览器可携带的备份只包含当前可见的记录；有受保护内容的书库不可经网页整库覆盖，请在服务器侧用一致性备份恢复。旧的通用批注通知命令不再接收原文，因为它不能验证实际收件人的阅读权限。

### 阅读手记与文章剪藏

- 手记记录实际阅读、收藏、邀请、读完和当前可见的共读批注；单独保存书签、目录跳转和偷看不是阅读事件。近邻阅读归并显示。
- 文章用 `prepare_clip` 预览、`save_clip` 确认；亦可粘贴完整正文。原链接、原始快照和清洗后的原文坐标随书保存，同一链接再次上架会生成另一版本。抓取仅走公网，并逐次复核重定向和图片地址；已保存正文不会自动重新抓取。正文不全时请粘贴原文。
- 阅读器可在当前页明确点「读完本页」，不必翻走才解锁。离线补交只补已读区间，不倒写较早的书签。普通留言不触发回复；`discussion_invites` 只提供不剧透的邀请，受邀者可自行揭开、留下回复或留到下次。

- 每个人独立确认读完；人类在最后一页显式按「确认读完本书」，AI 可显式调用 `finish_reading`。如果仍有原文未确认已读，只保留已读区间。旧共享完成表保留为历史，不并入任何人的统计。
- 聊天书页引用只在模型发送时取共同可见资料。只允许当前仍可看的共读讨论及共同读过的原文；未读、仅偷看、私人及已撤回分支都不能通过引用进入别人的聊天上下文。

### 页边便笺与划线
- `get_shelf_notes` 可指定作者，但只返回当前访问者有权查看、含独立正文的一级批注。纯划线、原文摘抄和回复不会成为便笺。
- `add_highlight` 保存纯划线，不通知、不生成讨论；`write_highlight_note` 仅供作者补写正文，保留原段落和 UTF-16 偏移。修改可见性和取消划线仍使用既有工具。新增能力不改变数据库结构。
- 阅读器的「留下回复」只保存留言；「邀请讨论」另留一条本人可查的邀请。未解锁时，受邀者自行选择是否提前看。

## 阅读连续性

在阅读器的「回顾前情」查看本人已读篇章、证据与修订、私人脉络和折痕。默认不授权辅助整理；仅在此明确允许后，宿主才能领取本书已读原文。停用会丢弃尚未提交的任务，不删除已有资产。

- HTTP 使用所有者登录态与 CSRF，POST /v1/reading/{操作名}；MCP 使用绑定 aion 或 connor 的授权。身份只来自会话。新操作要求在自己的书架。open_book 接收 book_id，返回 edition、bookmark、overview、recent 和 thread。continue_reading 可传 paragraph_idx、paragraph_offset、chars，返回 fragments 和 next。确认用 confirm_reading，传 book_id、edition、ranges 数组（paragraph_idx、start_offset、end_offset，UTF-16 左闭右开）；move 默认为真。仅定位沿用 update_progress。
- review_book 按 offset 展开篇章，request 可申请补齐；recap 传 recap_id，history 查原文与历史，correct 以当前有效版本为基础修正 detail、brief、evidence，regenerate 提交同范围重整。已人工修正时新稿为非活动版本，需明确采用。线程操作 thread：get、history、save、restore、delete、share；写入传 edition，保存、恢复和分享还要当前 id 作为 base，首次为 0。只允许摘取自己当前内容中的短句。
- search_study 支持 query、book_id、source、offset、limit。引用格式 cr:正文版本:类型:记录号，原文为 cr:正文版本:text:段号.起.止。按次重查权限，不是访问凭证。HTTP 的 audience 仅能增加共读限制。allow_recap 和 worker 只开放给所有者 HTTP。worker 以 mode=auto/demand 和 chars 取一份已确认的原文片段，用 lease、edition、detail、brief、evidence、model 提交；失败传 failed=true，不接收读者身份。
- 正文不可变，新书独立分配 edition。原有数据库追加 book_editions、reader_stops、reader_threads、book_recaps；recap_queue 只保存待处理坐标和租约，不保存请求或模型上下文。宿主无需直接连接数据库。v7 整库备份保留版本；网页便携导出不带他人脉络、历史停点和共享前情。存在受保护记录时禁止直接网页整库覆盖，便携导入也不继承原书外发授权。迁移应使用服务器侧完整快照，勿使用便携导出替代。

### 两种回顾

review_book 默认即时抽样；deep=true 明确请求或读取按 reader、edition、已读范围和篇章版本校验的综合结果。复用 recap_queue 的 -2 类型；AI 身份的材料经本人 OAuth 的 deep_worker 领取，所有者接口不代领 AI 的篇章。deep_cache 是可丢弃的派生缓存。重叠纠错按段内半开区间与后续修订判断 pending；history 返回可见的相关修正供对照。search_study(personal=true) 限本人书签、停点、当前脉络与私人批注。
