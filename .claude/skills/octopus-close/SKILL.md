---
name: octopus-close
description: Octopus 仓库 feature 合入 main 后的收尾：盘点并清理已合入的 worktree 和分支、评审临时材料、自起的预览服务和验收容器，汇报保留项。合入 main 后，或用户说“收尾”“清理”时使用。
---

# Octopus 收尾

规则以仓库 `AGENTS.md`「收尾」一节为准，同时遵循全局任务收尾规则。这里补充 Octopus 的具体步骤；盘点覆盖本批所有实现、评审、文档、集成、验证与发布工作树，不能只检查最后一个 worktree。用户已有清理授权时直接完成符合条件的项目，不重复询问。

## 1. 盘点（只读）

```sh
sh .claude/skills/octopus-close/inventory.sh <feature>
```

`<feature>` 是 `/tmp/octopus-review/` 下这批的目录名，没有就省略。

## 2. 分类

- **直接清理**：已合入 `origin/main` 的本批分支及其 worktree（worktree 无未提交改动）；本批的 `/tmp/octopus-review/<feature>/`；本批自起、已确认不再使用的预览服务；main 工作区里已原样提交进 main 的未跟踪副本（先 `cmp` 确认一致）。
  刚建、还没提交的分支也会列在“已合入”里；只有确认它这批的提交已合入 main 才删，拿不准就当在用。
- **先问**：未合入的分支、有未提交改动的 worktree、不是本批起的进程和容器、用户可能还在看的预览、`/tmp/octopus-review/` 里其他 feature 的目录。
- **不碰**：和 Octopus 无关的容器和进程。

浏览器验收容器由执行验收的 agent（GPT / Gemini / Claude）按 chrome-acceptance 释放；这里只核对它已不在，还在就报告，不自己删。

## 3. 清理

先检查未跟踪和忽略文件，将唯一证据移存到项目已有证据目录并核验；`git status` 干净不能替代这一步。默认使用下列非强制命令；仅因已确认可丢弃的忽略产物导致移除失败时，按全局收尾规则核实后处理，不能据此放弃整个批次的清理。

```sh
git worktree remove <path>   # 不加 --force
git branch -d <branch>       # 用 -d，不用 -D
git push origin --delete <branch>
git worktree prune
```

后台服务用 TaskStop 停自己起的任务；不是自己起的，报告 PID 和端口，问用户。

## 4. 汇报

再跑一次盘点，确认结果。汇报写三组：已清理、保留及原因、需要用户决定的项。
