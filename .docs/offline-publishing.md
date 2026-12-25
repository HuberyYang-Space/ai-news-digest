# 服务器离线出刊运行手册

两条 Actions 分别上传每日快照和翻译入选文本。期号、公开成品和站点版本由服务器生成。正式地址沿用 [AI 周报](https://ai.huberyyang.site/ai-news-digest/)。

## 生产维护

- [采集](../.github/workflows/collect-to-server.yml)和[翻译](../.github/workflows/translate-for-server.yml)仅从 main 运行。AI_WEEKLY_EXCHANGE_ENV 设为 production。两个限 main 的 GitHub Environment 分别是 ai-weekly-production-collect、ai-weekly-production-translate。配置 AI_WEEKLY_SFTP_HOST、AI_WEEKLY_SFTP_PORT、AI_WEEKLY_SFTP_USER、AI_WEEKLY_SFTP_KNOWN_HOSTS 及独立的 AI_WEEKLY_SFTP_KEY secret。固定主机公钥别名 weekly-exchange。翻译使用 DEEPL_API_KEY。手动运行生产任务时关闭 probe。
- [OpenSSH 配置](../ops/sshd/ai-weekly-production.conf)将两角色限制在不同目录。只允许写入各自的 inbox。收件回执、待译请求对对应账户只读。隔离根由 root 所有，收件区与私有状态在同一文件系统。先校验 sshd 配置及有效规则，保留管理连接并用第二连接复验。
- 宝塔调用[三个一次性服务](../ops/systemd/)，实例为 production。保持两套 systemd timer 停用。所有时间为北京时间。收件每分钟执行，周一 08:23 选稿，10:23 为选稿补跑边界。收齐译文即发，周一 23:53 仍有缺失时保留成功批次并降级。任务时间和入口见[调度表](../README.md#定时任务的执行机制)。
- 线上目录统一以 /srv/ai-weekly 为根。data 保存 snapshots、issues，state 保存待译和回执，releases 保存构建版本，web/ai-news-digest 是唯一公开指针。禁止将整个根目录或私有数据暴露给 Nginx。服务按 /etc/ai-weekly/production.env 读取代码 SHA、pnpm 路径和写锁。TZ=UTC 用于渲染日期。
- 代码推送只更新仓库。发布代码时先跑类型检查、回归、构建。固定提交并传输不含内容或密钥的源码包，在独立目录以 Node 22 和 pnpm 11.22.0 执行 `pnpm install --offline --frozen-lockfile`，显式指定已校验的 --store-dir、--cache-dir。确认无待刊和在途任务后持应用写锁，同步切换 code/production 和环境中的 AI_WEEKLY_CODE_SHA。先在副本演练，再以应用用户运行[出刊入口](../scripts/publish-site.ts)的 rebuild-archived。核对指针、版本清单、页面和静态资源，保留前一版本。
- 手动补发前先查当前期号、窗口和待译状态。prepare 仅对有完整新窗口的刊期选稿，已有待译则继续处理。只对未完成的请求重新运行翻译作业。没有待译请求时禁止反复重发。周中加刊需单独确认截止点和下次接续，不能覆盖既有成品。

## 本机备份与恢复

每天 11:23 在写锁下执行[备份入口](../scripts/backup-data.sh)的 backup。/var/backups/ai-weekly/production 保留最近七份校验成功的日备份，切换副本单独保留。同机副本不能抵御整盘丢失。

通过 restore BUNDLE ISOLATED_DIRECTORY 恢复到不存在的独立路径。逐文件核对清单、摘要及代码 SHA。若存在待译状态，先检查原请求、租约、尝试次数和截止时间。隔离重建使用专用 AI_WEEKLY_HOME、独立交换区及锁，禁止向正式交换区写入恢复数据。验收页面、指针与下一期后再决定是否替换线上数据。

## 自动清理

在宝塔「计划任务」管理原有的周报生产备份任务（ID 8），调度时间和启停同时影响备份与清理。无需新增 cron 或 timer。[清理规则](../ops/retention.py)仅在普通生产日备份首次成功落盘并校验后运行。当天已有备份、切换备份、待刊或公开清单不一致均不执行删除。

- 在 production.env 单独设置 AI_WEEKLY_RETENTION。preview 为默认预览，apply 开启，off 仅停清理。下次一次性服务启动时生效。需要立即预览时，以应用用户在生产代码目录加载同一服务环境，在同一写锁下执行 `sh scripts/backup-data.sh preview`。只读取当天备份，未备份会报错。同日重复备份不会补删。
- 快照至少保留今天和此前 13 个自然日，另保留上期截止日前一天起的全部原料。仅清除已覆盖、日期一致且摘要匹配日备份的完整旧快照。落选稿件随快照到期。全部正式期号永久保留。原料不足时不要运行 rebuild-issue 覆盖历史期号，重建静态站使用 rebuild-archived。
- 站点保留当前与上一成功版本。切换记录 state/previous-release.json 中 current、previous 均为版本目录名。首次无记录或回退关系不明时保留全部版本。人工回退时持锁原子更新对应记录和指针，验证前保持清理关闭。
- 成对回执和拒收包保留 14 天，中断的 .part 上传连续 7 天无变化后移入私有目录，静置满 12 小时再由后续日备份清理。保留状态、在途包和未知路径。过期交接文件不保证可恢复。
- 在宝塔查看备份任务结果，在 ai-weekly-backup@production.service 日志核对 [retention] 数量、字节和耗时。清理异常时先关闭清理，核实当日备份及发布指针，保留异常文件。误删原料只从删除前的备份隔离恢复，检查摘要后持锁补缺，不覆盖线上新数据。

## 轻量告警

[状态生成与检查](../src/data/publication-status.ts)沿用收件锁，在采集账户的只读回执区按变化更新 status.json。先部署服务器并检查当日状态，再更新 Actions。状态从当前静态发布指针、归档和已落盘备份生成，不含稿件。日备份可能遇到待译期号，恢复时须校验其状态。

[采集任务](../scripts/collect-if-needed.ts)完成当日投递或跳过后报告昨日缺采、刊期过期和备份缺失。每天 12:23 起要求当日备份，周二检查本期翻译是否降级。查看 Actions 运行摘要及失败日志，再核对当日归档和宝塔记录。无待译任务时翻译作业可以正常空跑，单独的成功标识不能证明已出刊。若所有 Actions 均停摆，仍需从宝塔检查本地执行情况。保留在 GitHub 内的告警不保证送达外部邮箱。

## 故障与回退

发布失败时保留已冻结候选和当前指针。优先排查磁盘、权限、静态资源和版本一致性。修复后由收件服务接续。禁止通过改写同号成品重试。

回退静态版本时持写锁，将指针原子切回已验收版本。代码变更同时恢复原代码入口与 SHA。Nginx 变更恢复原配置前先核对其他站点是否有后续修改，通过语法检查再平滑加载。核对 HTTPS、首页、往期、首末期、静态资源、未知期号 404 和私有目录不可见。保持唯一写入方，禁止恢复旧 GitHub 写回或双重部署。
