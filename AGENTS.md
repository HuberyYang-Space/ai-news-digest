# AI Weekly 项目协作规则

## 开工与提交

- 按全局协作规则开展本项目工作。开工先核对 Git 分支和工作区状态，再按下表查阅相关文档。修改子目录前，读取目标路径上的项目规则。
- 接续已有任务或缺少项目上下文时，查 [Codex 接续入口](.docs/codex-context/README.md)。历史记录中的分支、期号与工具能力须用当前环境核实。推送、合并、发版和浏览器验证沿用本次任务的授权。
- 提交使用 `$commit`，执行项目已有的提交检查。

## 索引

| 动手前 | 先读 | 不读的后果 |
|---|---|---|
| 改选取 / 聚类参数（[`src/data/build-issue.ts`](src/data/build-issue.ts)） | [`.docs/selection-algorithm.md`](.docs/selection-algorithm.md) | 把实测出来的阈值当成拍脑袋的数字改掉，页面上出现读者一眼可见的误合并 |
| 改数据流、渲染或构建管线的结构 | [`.docs/architecture.md`](.docs/architecture.md) | 破坏「纯静态 + 按路由切分数据」的性质，期数增长后首屏被全部历史期拖垮 |
| 改翻译链路 | [翻译契约](#翻译)及[当前组装流程](src/data/assemble-issue.ts) | 把翻译放回采集期会耗尽 DeepL Free 月额度 |
| 查产品行为、命令参数和流水线 | [`README.md`](README.md) | 依据旧记录判断现行行为，可能用错命令或数据 |

## 运行与验证

- 命令及参数见 [README 的快速开始](README.md#快速开始)。`pnpm dev` 读取示例数据，`pnpm build` 只用本地 JSON 生成静态站，`pnpm preview` 用于核对构建产物。
- `pnpm collect` 会请求 RSS 并写入当天快照。`pnpm publish-issue` 与 `pnpm rebuild-issue` 默认会请求 DeepL，即使出刊命令带了 `--dry-run`。离线验证用 `--skip-translation`。
- 仓库当前没有测试框架。改选取时，用 `pnpm rebuild-issue <期号> --skip-translation` 在隔离的内容副本上重算有原料的往期并核对 JSON。重算会覆盖目标期号文件。
- 改渲染时，用 `pnpm build` 和 `pnpm preview` 核对真实内容。改 Markdown 后运行 `pnpm check-docs`。改 README 时，用 `git ls-files` 核对相对链接的目标可随这次变更入库。
- 脚本名固定为 `publish-issue`，因为 `pnpm publish` 是发包命令。

## 禁令与契约

### 数据契约

- **不要把 `Date` 对象放进 `content/` 的 JSON 或 `initialState`。** 两者都要经 JSON 序列化跨越 SSR→客户端边界，`Date` 到浏览器里只剩字符串，原型和 `.toLocaleDateString()` 都没了；而 Vue 3 hydration 会拿现有 DOM 重跑一遍渲染函数，模板里现算日期就会抛错。所以 `IssueItem` 带的是 `formattedDate: string`，快照里的 `pubDate` 是 ISO **字符串**。新增任何构建期计算的字段都要保持 JSON-safe。

### 渲染

- **[`src/main.ts`](src/main.ts) 的 `ViteSSG(App, { routes, base }, …)` 必须传 `base`**（`import.meta.env.BASE_URL`）。站点部署在 `/ai-news-digest/` 下，不传的话 vue-router 的 history base 是 `/`，浏览器里没有路由能匹配，`RouterView` 渲染出**空白**。SSR 看起来一切正常，因为 vite-ssg 是直接按路径渲染的——这个故障只在浏览器里现形。
- **[`src/data/content-store.ts`](src/data/content-store.ts) 的路径必须从 `process.cwd()` 解析，不能用 `import.meta.url`。** SSR 构建会把该模块打进 `.vite-ssg-temp/<hash>/assets/`，相对 `import.meta.url` 的路径会落到临时目录，静默读到零期内容，页面渲染成「还没有发布任何一期」且不报错。
- **跨期导航必须用普通 `<a>`**（[`siteUrl()`](src/utils/site-url.ts)），不要换成 `RouterLink`。理由见 [`.docs/architecture.md`](.docs/architecture.md)。
- **[`src/data/sample-issue.ts`](src/data/sample-issue.ts) 只能从 `import.meta.env.DEV` 分支里动态导入。** `DEV` 是编译期常量，生产构建里被替换成 `false`，整个分支连同示例数据一起被摇树删掉。改动后运行 `pnpm build`，再用 `rg` 核对 `dist/assets` 下的客户端脚本，确认产物已排除示例数据。
- **不要手动转义 HTML。** Vue 的 `{{ }}` 和 `:href` 在 SSR 渲染期已由 `@vue/compiler-ssr` 自动转义。

### 选取与采集

- **改 `CLUSTER_THRESHOLD` 前必须用 `pnpm rebuild-issue` 重新实测**，不要凭页面观感调。它是在 110 条真实标题上量出来的，真假区间重叠，取值取舍见 [`.docs/selection-algorithm.md`](.docs/selection-algorithm.md)。
- **聚类只和簇的代表条比较，不要改成和全部成员比较**——会产生链式合并（A≈B、B≈C ⇒ A 和 C 被并进同一簇）。
- **保持[选取](src/data/build-issue.ts)是无 I/O 的纯函数**，`pnpm rebuild-issue` 依赖这一点。
- **单源容错不能去掉**：[`fetchSource()`](src/data/fetch-sources.ts) 逐源 `try/catch`，失败记进快照的 `errors`；[`collect.ts`](scripts/collect.ts) 只在**所有**源都没返回内容时才让任务失败（那是网络/DNS 问题，不是当天没新闻）。
- **两层超时都要保留**：[`withTimeout()`](src/utils/network.ts) 在 parser 自带的 15s socket 超时之外再套一层 20s 硬竞速，专门防止某个源卡死整个 Actions 任务。

### 翻译

- **只在组装期号时翻译入选条目。** 翻译结果固化进期号 JSON，构建静态站只读取成品。采集期处理全量文本会耗尽 DeepL Free 月额度。
- **翻译失败必须静默降级，永不 throw。** [`translate.ts`](src/data/translate.ts) 读 `process.env.DEEPL_API_KEY`，无 key / 超时 / 非 2xx / 网络错误一律 `console.warn` 后原样返回英文，这样 `pnpm build` 和 fork 都能跑通。降级结果由 `Issue.stats.translated` 透传到页面提示。
- **按板块分批调用**。每批至多 24 段文本（12 条新闻的标题与摘要），一批失败只让该板块回退英文。
- **[`sources.json`](sources.json) 里的来源名保持英文**，是品牌专名，不要翻译。
- **本地 `.env` 要在两处加载**：[`vite.config.ts`](vite.config.ts) 给 `pnpm build`/`dev` 调 `process.loadEnvFile()`，[`scripts/load-env.ts`](scripts/load-env.ts) 给 `tsx` 跑的脚本做同样的事——脚本根本不经过 Vite，少了它本地 `pnpm publish-issue` 会静默走「无 key」路径。

### 依赖与工具链

- **`@unhead/vue` 的版本必须和 `vite-ssg` 内部依赖的完全一致**（用 `pnpm why @unhead/vue` 核对）。两个实例意味着两套 head 注册表，`useHead()` 会静默失效。
- **CI 使用 Node 22，pnpm 固定到确切版本。** [`package.json`](package.json) 的 `packageManager` 与 [CI 工作流](.github/workflows/) 的 pnpm 版本保持一致。Node 20 曾导致 `setup-node` 探测 pnpm 缓存失败。
- pnpm 11.15+ 对 `--frozen-lockfile` 安装启用 `minimumReleaseAge` 供应链检查。若某个依赖解析到了刚发布不久的版本，CI 可能以 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` 拒绝 lockfile，哪怕几分钟前本地装得好好的。遇到该错误先确认触发检查的依赖版本。经授权调整依赖后，用 `pnpm install --frozen-lockfile` 复验。
- **[`pnpm-workspace.yaml`](pnpm-workspace.yaml) 上的 `pnpm/yaml-enforce-settings` 规则要保持禁用。** 该文件存在只是为了携带 `allowBuilds: esbuild: true`（tsx 的依赖需要跑安装脚本，否则 pnpm 以 `ERR_PNPM_IGNORED_BUILDS` 中止）；启用那条规则会写入 `trustPolicy: no-downgrade`，导致 `undici-types@6.21.0`（当前钉住的 `@types/node` 的传递依赖）以 `ERR_PNPM_TRUST_DOWNGRADE` 装不上。要启用得先升 `@types/node`。
- **ESLint 忽略 `content/**`**：那是抓来的数据不是源码，feed 文本里合法地含有会触发 `no-irregular-whitespace` 的字符。
- [`lint-staged`](lint-staged.config.mjs) 里的 `vue-tsc` 要用 `bash -c` 包住，否则 lint-staged 自动追加的文件参数会让它绕过 [`tsconfig.json`](tsconfig.json)。CI 里另有一个独立的 typecheck 步骤跑在 `pnpm build` 之前。

### CI/CD

三条 workflow 的对照表见 [README「定时任务的执行机制」](README.md#定时任务的执行机制)，拆分理由见 [`.docs/architecture.md`](.docs/architecture.md)。以下是不能动的部分：

- **两个 cron 都停在第 23 分钟，不要移回 `:00`。** GitHub 在高峰期是**丢弃**定时触发而不是延后执行，整点（尤其 UTC 午夜）是最挤的时段。[`publish.yml`](.github/workflows/publish.yml) 原来的 `0 0 * * 1` 在第一个该触发的周一就没响，第 2 期是手动补发的。
- **[`deploy.yml`](.github/workflows/deploy.yml) 必须 checkout `ref: ${{ github.ref_name }}`，不是触发本次运行的 SHA。** 被 [`publish.yml`](.github/workflows/publish.yml) 调用时，新一期的 commit 是运行开始之后才推上去的，用默认 SHA 会构建出一个没有新期号的站点。
- **出刊窗口的起点必须是上一期的 `endDate`**（[`scripts/publish.ts`](scripts/publish.ts)），不能改成重算「上一个完整周」。前者能让漏掉的那周被下一次出刊顺带扫进来，后者会把跳过那周的快照永久丢弃。
- **两条写内容的 workflow 共用 `concurrency: group: content` 并在推送前 `git pull --rebase`**，不要拆开，否则会在 `main` 上撞车。
- [`deploy.yml`](.github/workflows/deploy.yml) 的 `paths-ignore: content/**` 是防构建回环的第二道保险（第一道是 GitHub 不为 `GITHUB_TOKEN` 推送的 commit 触发 workflow），不要删。

### 协作文档

- **需要存档的方案讨论、设计和选型记录放入 [`.docs/decisions/`](.docs/decisions/)，文件名 `YYYY-MM-DD-<主题>.md`。** 技能产出的方案文档也使用这一入口，方便后续接续。
- 历史方案被取代时，在文首标记状态并链接到现役出处，保留当时的取舍。存档中显式添加的链接仍受 [文档链接检查](scripts/check-doc-links.ts) 验证。
- 项目约束写在本文件，架构、进度和取舍按任务索引放在 [`.docs/`](.docs/)。

## 项目技能配置

- **Issue 跟踪**：GitHub Issues（HuberyYang-Space/ai-news-digest），走 `gh` CLI。约定见 [`docs/agents/issue-tracker.md`](docs/agents/issue-tracker.md)。
- **领域建模**见 [`docs/agents/domain.md`](docs/agents/domain.md)。项目采用单 context 布局，按实际术语和决策需要创建领域文档。
- 技能按固定路径读取 [`docs/agents/`](docs/agents/) 的配置，迁移说明性文档时保留该目录。
