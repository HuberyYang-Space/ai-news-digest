# 服务器离线出刊运行手册

两条 Actions 分别上传每日快照和翻译入选文本。期号、公开成品和站点版本由服务器生成。正式地址沿用 [AI 周报](https://ai.huberyyang.site/ai-news-digest/)。

## 域、凭据与工作流

- 采集使用角色 **collect**，每天北京时间 00:23、07:23、15:23 检查，已有当日快照就跳过。翻译使用角色 **translate**，周一北京时间 08:43、09:23、15:23 运行。合成验收从各工作流的手动入口勾选 **probe**。
- 每个角色使用独立的 GitHub Environment。命名为 **ai-weekly-stage-collect**、**ai-weekly-stage-translate**，正式阶段对应 **ai-weekly-production-collect**、**ai-weekly-production-translate**。在 Environment 中配置 AI_WEEKLY_SFTP_HOST、AI_WEEKLY_SFTP_PORT、AI_WEEKLY_SFTP_USER、AI_WEEKLY_SFTP_KNOWN_HOSTS，以及 AI_WEEKLY_SFTP_KEY secret。主机公钥以 weekly-exchange 作为 known_hosts 别名。翻译读取现有的 DEEPL_API_KEY secret。 [采集](../.github/workflows/collect-to-server.yml) · [翻译](../.github/workflows/translate-for-server.yml)
- 在默认分支合入 staging 工作流前，把仓库变量 AI_WEEKLY_SKIP_LEGACY_PUSH_DEPLOY 设为 true。它仅用于防止普通推送触发旧部署。确认环境和权限后把 AI_WEEKLY_EXCHANGE_ENV 设为 stage。实际定时验收完成后再推进正式切换。 [过渡期旧部署](../.github/workflows/deploy.yml)
- [OpenSSH staging 配置](../ops/sshd/ai-weekly-stage.conf) 使用现有 SSH 网关。两个隔离根分别位于 /srv/ai-weekly/exchange/stage/collect 和 /srv/ai-weekly/exchange/stage/translate。根及其上级由 root 所有，0755。角色 inbox 归该角色和 ai-weekly 组，模式 2770，receipts 和翻译 requests 归应用及共享组，模式 2750。role.txt 使用对应的角色名。应用的状态目录和收件区须在同一文件系统。
- 加载 SSH 配置前保存配置副本，执行 sshd -t，并用 sshd -T -C 核对两条 Match 的生效规则。保留现有管理连接，完成第二个管理连接验证，再通过真实 runner 测试合成往返、权限、主机公钥和中断重传。

## 运行、导入与备份

- 从联网环境准备 Linux x64 版 Node 22、pnpm 11.22.0、锁定后的依赖 store 及 registry 元数据。服务器经校验后运行 pnpm install --offline --frozen-lockfile。代码入口位于 /srv/ai-weekly/code/ENV，应用环境文件位于 /etc/ai-weekly/ENV.env，配置 AI_WEEKLY_CODE_SHA、AI_WEEKLY_PNPM 和 AI_WEEKLY_LOCK。使用独立的 ai-weekly 系统账户，提供 Python 3.9 或以上、上海时区数据和应用可写的备份目录。出刊环境文件设 TZ=UTC，沿用旧 runner 的文章日期格式，刊期窗与定时器继续使用北京时间。 [pnpm 离线安装](https://pnpm.io/cli/install#--offline)
- 以固定的默认分支 SHA 执行 [归档工具](../ops/archive.py) 的 export SOURCE_SHA DESTINATION，把目录传到服务器后，在应用锁下执行 import SOURCE_SHA BUNDLE。快照与期号原件逐文件验哈希。正式切换时在保留切换前备份和暂停旧写入后，用最终 SHA 导入增量。--final 允许以旧公开档案覆写冲突。
- 在同一应用锁下，使用 [出刊入口](../scripts/publish-site.ts) 的 rebuild-archived 从归档验证站点。stage 使用 /srv/ai-weekly/stage/web/ai-news-digest。正式数据与站点指针分别位于 /srv/ai-weekly/data 和 /srv/ai-weekly/web。
- 先核对宝塔调度的收件服务成功。验收首次合成交接时，用 stage 的出刊入口执行 probe 生成待译请求，完成真实 runner 测试后执行 clear-probe。及时核对请求、认领和译文回执。合成请求一小时后自动清理，合成输入及诊断留在私有状态目录。
- 宝塔调用[一次性服务](../ops/systemd/)，对应 timer 保持停用。每分钟收件。周一 08:23 选取，10:23 是宝塔选稿补跑的边界。翻译齐全立即发布，周一 23:53 截止，保留已收到的译文。运行日志中检查期号、缺采日期、翻译状态、发布版本和 systemd 记录的峰值内存。
- [备份入口](../scripts/backup-data.sh) 默认每天 11:23 保留最近七份日备份。正式切换前使用 backup --cutover 保留一份单独副本。使用 restore BUNDLE ISOLATED_DIRECTORY 恢复到新目录，逐文件比对并使用记录的代码版本离线重建。恢复待译期号时核对原截止时间、已完成批次和已用尝试数。

## 轻量告警

[状态生成与检查](../src/data/publication-status.ts)沿用收件锁，在采集账户的只读回执区按变化更新 status.json。先部署服务器并检查当日状态，再更新 Actions。状态从当前静态发布指针、归档和已落盘备份生成，不含稿件。日备份可能遇到待译期号，恢复时须校验其状态。

[采集任务](../scripts/collect-if-needed.ts)完成当日投递或跳过后报告昨日缺采、刊期过期和备份缺失。每天 12:23 起要求当日备份，周二检查本期翻译是否降级。查看 Actions 运行摘要及失败日志，再核对当日归档和宝塔记录。无待译任务时翻译作业可以正常空跑，单独的成功标识不能证明已出刊。若所有 Actions 均停摆，仍需从宝塔检查本地执行情况。保留在 GitHub 内的告警不保证送达外部邮箱。

## 正式切换与回退

完成一次真实定时采集、选取、翻译和隔离出刊，并通过本机备份恢复后，再冻结旧链路、排清正在写入的作业和导入最终增量。核对唯一出刊方，再把 Nginx 的原周报地址切到新的静态发布指针。以实际 Nginx 用户读取静态页面和资源，核对仅静态子树及必要的父目录可访问。确认 HTTPS、最新一期、往期、首末期、静态资源和未知期号 404 后撤下 Pages 与 Git 当前树的数据。保留现有 Git 历史。

发布失败时保留当前站点指针和待发布候选。配置切换失败时恢复原 Nginx 配置并在重载后重新验收正式地址。单次新版本回退时在应用锁下将发布指针原子恢复到上一已验收的版本。随后按同一归档与冻结候选重建。
