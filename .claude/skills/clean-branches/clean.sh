#!/usr/bin/env bash
# main으로 머지된 PR의 브랜치를 로컬과 GitHub에서 지웁니다. --dry-run: 지우지 않고 보여주기만 합니다.
set -euo pipefail

dry=
case "${1:-}" in
  "") ;;
  --dry-run) dry=1 ;;
  *) echo "사용법: clean.sh [--dry-run]" >&2; exit 2 ;;
esac

git fetch --quiet --prune origin
# 목록을 못 가져오면 여기서 멈춥니다. 판단할 근거 없이 지우지 않습니다.
merged=$(gh pr list --state merged --base main --limit 1000 --json headRefName,headRefOid --jq '.[] | "\(.headRefName) \(.headRefOid)"')
in_use=$(gh pr list --state open --limit 1000 --json headRefName,baseRefName --jq '.[] | .headRefName, .baseRefName')

# 지워도 되면 0, 아니면 남기는 이유를 출력하고 1
can_delete() { # 브랜치 커밋 위치
  if grep -Fxq -- "$1" <<<"$in_use"; then echo "남김 ($3): $1 - 열린 PR이 사용 중"; return 1; fi
  if grep -Fxq -- "$1 $2" <<<"$merged"; then return 0; fi
  echo "남김 ($3): $1 - 머지된 PR의 마지막 커밋과 다르거나 PR이 없음"; return 1
}

while read -r oid name; do
  [ "$name" = main ] && continue
  can_delete "$name" "$oid" 로컬 || continue
  if [ -n "$dry" ]; then echo "지울 대상 (로컬): $name"; continue; fi
  if [ "$name" = "$(git branch --show-current)" ]; then
    if [ -n "$(git status --porcelain)" ]; then echo "남김 (로컬): $name - 커밋하지 않은 변경이 있음"; continue; fi
    git switch --quiet main
    git merge --quiet --ff-only origin/main || echo "주의: 로컬 main을 최신으로 맞추지 못했습니다."
  fi
  # 다른 작업 폴더(worktree)에서 쓰는 브랜치는 git이 거절합니다.
  if git branch --quiet -D -- "$name"; then echo "지움 (로컬): $name ($oid)"; else echo "남김 (로컬): $name - git이 거절함"; fi
done < <(git for-each-ref --format='%(objectname) %(refname:lstrip=2)' refs/heads)

while read -r oid name; do
  case "$name" in main|HEAD) continue ;; esac
  can_delete "$name" "$oid" GitHub || continue
  if [ -n "$dry" ]; then echo "지울 대상 (GitHub): $name"; continue; fi
  # 확인한 뒤에 누가 커밋을 올렸다면 지우지 않습니다.
  if git push --quiet --force-with-lease="refs/heads/$name:$oid" origin ":refs/heads/$name"; then echo "지움 (GitHub): $name ($oid)"; else echo "남김 (GitHub): $name - GitHub가 거절함"; fi
done < <(git for-each-ref --format='%(objectname) %(refname:lstrip=3)' refs/remotes/origin)
