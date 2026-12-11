#!/bin/sh
# 只读盘点 Octopus 收尾对象，不删除任何东西。
# 用法：sh .claude/skills/octopus-close/inventory.sh [feature]
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo=$(git -C "$script_dir" rev-parse --show-toplevel 2>/dev/null || pwd)
feature=$1

git -C "$repo" fetch -q --prune origin 2>/dev/null || true
echo "== worktree"
git -C "$repo" worktree list
echo "== 已合入 origin/main 的分支（可删）"
git -C "$repo" branch -a --merged origin/main | grep -vE '(^\*| main$|origin/main$|origin/HEAD)'
echo "== 未合入的分支（先问）"
git -C "$repo" branch -a --no-merged origin/main
echo "== main 工作区未提交和未跟踪"
git -C "$repo" status --short
echo "== /tmp/octopus-review"
ls /tmp/octopus-review 2>/dev/null
[ -n "$feature" ] && ls -d "/tmp/octopus-review/$feature" 2>/dev/null
echo "== 本机监听端口（node / chrome）"
lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | LC_ALL=C awk 'NR>1 && ($1 ~ /node|Chrome|chrome/) {print $1, $2, $9}' | LC_ALL=C sort -u
echo "== 容器"
docker ps --format '{{.Names}}  {{.Image}}  {{.Status}}' 2>/dev/null
