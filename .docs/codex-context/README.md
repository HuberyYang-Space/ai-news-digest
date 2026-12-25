# AI Weekly Codex 接续入口

先按 [项目协作规则](../../AGENTS.md) 核对本次任务的范围，再确认当前分支、已完成工作和下一步。需要继续某条任务时，从这次对话约定或对应的 GitHub Issue 查验收条件，再用 Git 和当前代码核对进展。

## 核对分支与刊期

```sh
git status --short --branch
git rev-list --left-right --count HEAD...origin/main
git ls-files -- content/
```

最后一条应无输出。核对实际刊期时查[正式首页](https://ai.huberyyang.site/ai-news-digest/)和[往期目录](https://ai.huberyyang.site/ai-news-digest/issues/)，再按[运行手册](../offline-publishing.md)核对当前发布指针和服务器回执。仓库的最新提交与正在服务的代码版本须分别检查。

## 按任务查资料

- 产品行为、运行命令、定时出刊和部署查 [README](../../README.md)。
- 选取与聚类调整查 [选取算法](../selection-algorithm.md)。
- 数据流与静态渲染变更查 [架构说明](../architecture.md)。
- 翻译改动查 [现行翻译契约](../../AGENTS.md#翻译) 与 [组装流程](../../src/data/assemble-issue.ts)。
- Issue 查询和分诊查 [Issue 操作](../../docs/agents/issue-tracker.md) 与 [标签映射](../../docs/agents/triage-labels.md)。
- 新增领域文档时查 [领域文档约定](../../docs/agents/domain.md)。

更新 README 后，用 `pnpm check-docs` 检查链接，并用 `git ls-files` 核对相对链接指向的文件是否已跟踪。与本次改动一同新增的文件应随文档入库，避免工作区链接存在、GitHub 上返回 404。
