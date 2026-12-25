# AI Weekly

[![Collect](https://github.com/HuberyYang-Space/ai-news-digest/actions/workflows/collect-to-server.yml/badge.svg)](https://github.com/HuberyYang-Space/ai-news-digest/actions/workflows/collect-to-server.yml)
[![Translate](https://github.com/HuberyYang-Space/ai-news-digest/actions/workflows/translate-for-server.yml/badge.svg)](https://github.com/HuberyYang-Space/ai-news-digest/actions/workflows/translate-for-server.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[阅读 AI 周刊](https://ai.huberyyang.site/ai-news-digest/) · [往期目录](https://ai.huberyyang.site/ai-news-digest/issues/)

每周一发布一期。GitHub Actions 采集 RSS 并翻译入选条目，服务器保存全部快照和期号，离线生成静态页面。源码推送不会发布站点。

## 功能特性

- 每周一自动出刊，`/` 是最新一期，`/issues/` 是往期列表，`/issues/N/` 永久可访问
- 聚合 13 个 AI 相关 RSS 源，按「官方/实验室」「科技媒体」「社区/独立博客」分板块，末尾固定一个「Claude」板块（官方博客 + Claude Code 发版记录），顶部锚点目录可跳转
- 同一事件的多家报道会被合并成一条并标注「另有 N 家报道」，报道家数同时作为排序信号
- 单个来源在一个板块内最多占 4 条，避免高产源霸榜
- 标题/摘要在出刊时通过 DeepL 翻译成中文并固化进当期数据，支持中英一键切换；未配置 Key 或翻译失败时降级为英文原文
- 浅色/深色/跟随系统三态主题切换，切换状态持久化到本地
- 单源抓取失败不影响采集，构建期零网络请求（详见下文「容错机制」）

## 快速开始

使用 Node 22 和 pnpm 11.22.0。新检出的仓库不含新闻归档。开发模式提供示例，空数据构建仅生成首页和往期目录。真实数据验证时，把 AI_WEEKLY_DATA_DIR 指向含 snapshots 和 issues 的绝对路径，使用独立副本。默认本地 content/ 被 Git 忽略。下列采集、出刊与重算命令只作用于指定的本地数据目录，不会发布线上站点。

```bash
pnpm install               # 安装依赖
pnpm dev                   # 热更新本地开发（改样式/结构用，见下方说明）
pnpm collect               # 抓取全部 RSS 源，写入当天快照
pnpm publish-issue --skip-translation  # 在副本中组装本地期号
pnpm build                 # 离线读取本地期号生成 dist/
pnpm preview               # 本地预览构建产物
pnpm lint                  # ESLint 检查
pnpm typecheck             # vue-tsc 类型检查
node --import tsx --test tests/*.test.ts
python3 -B -m unittest discover -s tests -p 'test_retention.py'
```

`pnpm publish-issue` 的常用参数：

| 参数 | 用途 |
|---|---|
| `--recent <天数>` | 改用「最近 N 天」而不是接续上一期，冷启动出第 1 期时用 |
| `--skip-translation` | 跳过翻译，调算法时避免消耗 DeepL 额度 |
| `--dry-run` | 只打印结果，不写文件 |

还有 `pnpm rebuild-issue <期号>`，用现有快照重算某一期，专门用来调参后验证效果。

> 脚本名是 `publish-issue` 而不是 `publish`——`pnpm publish` 是 pnpm 自带的发包命令，会覆盖同名脚本。

开发时 [main.ts](src/main.ts) 读取[示例数据](src/data/sample-issue.ts)。运行 `pnpm build` 和 `pnpm preview` 可核对实际静态产物。重算会覆盖副本中相应期号，`--dry-run` 仍可能访问 DeepL，离线验证加 `--skip-translation`。本地密钥仅放在被 Git 忽略的 .env。

## 工作原理

RSS 只能提供有限的最新条目。采集作业多次检查当日状态，服务器按北京时间每天保留首份有效快照。每期选稿从上期结束时间接续，按新闻发布时间过滤并去重。入选文本交由翻译作业处理，服务器固化译文后用 Vue 和 vite-ssg 构建全站，校验通过才切换发布指针。

### 内容怎么选

排序的核心信号是「被多家媒体报道 = 重要」，所以要先把同一事件的多家报道聚成一簇。

标题相似度用 **IDF 加权的 Jaccard**，而不是朴素词面重合——`ai` 在半数标题里都出现，`hugging`、`face` 只出现在少数几条里，同等对待会让无关标题和真正的同源报道拿到一样的分数。

聚类阈值 `0.18` 是实测出来的：在 110 条真实标题上，真正的跨源同源对落在 0.155–0.187，而唯一一组误配在 0.169——**真假区间是重叠的**，不存在既不漏又不误的分界线。取 0.18 是宁可漏合，也不把两件不相干的事并成一条。代价是每期大约只合并 1~2 组。要调这个值，请先用 `pnpm rebuild-issue` 在历史期上量一遍。

排序依次看：报道家数 → 来源权重（[`sources.json`](sources.json) 里的 `priority`）→ 发布时间。之后按单源配额（每分类最多 4 条）过滤，再取每类前 12 条。

## 项目结构

| 入口 | 职责 |
| --- | --- |
| [文件交接](scripts/actions-exchange.ts) | 联网采集、批次认领、上传和回执核对 |
| [出刊入口](scripts/publish-site.ts) | 收件、准备待译期号、推进发布和离线重建 |
| [筛选与聚类](src/data/build-issue.ts) | 排序、来源配额和去重 |
| [静态发布](src/data/publish-offline.ts) | 校验路由、资产和版本，原子替换指针 |
| [备份与恢复](ops/archive.py) | 校验 JSON 和待译状态，隔离恢复 |

## 自定义数据源

编辑 [`sources.json`](sources.json) 增删条目即可，无需改动脚本逻辑。`priority` 可选（缺省 1），用于决定同一事件由哪个源当代表条，以及排序时的优先级：

```json
{ "name": "Your Source", "url": "https://example.com/feed.xml", "category": "科技媒体", "priority": 2 }
```

分类板块按各来源在文件中首次出现的顺序展示。

## 定时任务的执行机制

所有时间均为北京时间。定时只提供执行机会，验收以服务器归档和公开页面为准。

| 调度入口 | 时间 | 行为 |
| --- | --- | --- |
| [采集](.github/workflows/collect-to-server.yml) | 每天 00:23、07:23、15:23 | 先读回执，当日已有快照就跳过，并检查缺采、备份和出刊异常 |
| 宝塔选稿 | 周一 08:23 | 冻结入选原文并生成待译请求 |
| [翻译](.github/workflows/translate-for-server.yml) | 周一 08:43、09:23、15:23 | 只领取有效批次，每批最多三次 |
| 宝塔收件 | 每分钟 | 收齐即发，周一 23:53 截止，未译部分保留原文 |
| 宝塔本机备份 | 每天 11:23 | 保留七份日备份，切换副本另存，备份成功后[清理过期文件](.docs/offline-publishing.md#自动清理) |

正式周报永久保存。原始快照至少保留最近 14 个自然日，未出刊及后续选稿所需的原料继续保留。历史站点可从成品重建，重新选稿需要完整的原始快照副本。

两项 Actions 均可从 main 手动触发。服务端定时任务调用一次性服务。代码更新、补跑、告警、备份和回退见[运行手册](.docs/offline-publishing.md)。

### 容错机制

- 每个 RSS 源单独 `try/catch`，单源失败或超时不影响本次采集；失败信息记进快照的 `errors` 字段。只有**所有**源都没返回内容时才让任务失败（那通常是网络问题，不是当天没新闻）
- 每次请求叠加两层超时：`rss-parser` 自身 15s socket 超时 + 额外一层 20s 硬超时，防止某个源长时间无响应把 Actions 任务挂死
- 翻译同样有 15s 超时；无 `DEEPL_API_KEY`、超时或接口失败都会静默降级为英文原文，并在页面上如实提示
- `pnpm build` 只读本地 JSON，不发任何网络请求，因此部署环节不会因为外部服务抖动而失败

## 技术栈

- Node.js 22（原生 ESM，`type: "module"`），`tsx` 跑 TypeScript 脚本
- [`rss-parser`](https://www.npmjs.com/package/rss-parser) 解析 RSS/Atom
- [DeepL API](https://www.deepl.com/docs-api) 做标题/摘要中文翻译
- Vue 3（`<script setup>` SFC）+ `vue-router` + [VueUse](https://vueuse.org/)
- [`vite-ssg`](https://github.com/antfu-collective/vite-ssg)（多页模式）：构建期 SSR + 客户端 hydration
- `@unhead/vue` 管理 `<title>` 等 head 内容
- Vite + TypeScript、ESLint（`@antfu/eslint-config`）、commitlint + husky（Conventional Commits）
- pnpm 作为包管理器
- Node 内置测试运行器

## Contributing

项目约束和任务入口见 [协作规则](AGENTS.md)。在 Codex 中接续已有任务时，可查 [接续入口](.docs/codex-context/README.md)。

欢迎提 Issue / PR。改动涉及选取算法时，用 `pnpm rebuild-issue <期号> --skip-translation` 在真实历史数据上验证效果；改动涉及渲染时，用 `pnpm build && pnpm preview` 验证。提交前确保 `pnpm typecheck` 和 `pnpm lint` 通过。

## License

[MIT](./LICENSE)
