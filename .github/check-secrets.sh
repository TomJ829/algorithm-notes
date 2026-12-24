#!/usr/bin/env bash
# 올리면 안 되는 파일이나 API 키가 저장소에 있으면 실패합니다. 키 자체는 출력하지 않고 파일 이름만 알려줍니다.
set -uo pipefail
failed=0

files=$(git ls-files | grep -E '(^|/)\.env$|^data/|\.db$|(^|/)(key|claude)-check\.txt$')
if [ -n "$files" ]; then
  echo "::error::올리면 안 되는 파일이 있습니다: ${files//$'\n'/, }"
  failed=1
fi

keys=$(git grep -lIE 'AIza[0-9A-Za-z_-]{35}|AQ\.[0-9A-Za-z_-]{30,}|sk-ant-[0-9A-Za-z_-]{20,}')
status=$?
if [ "$status" -gt 1 ]; then
  echo "::error::API 키를 검사하지 못했습니다."
  failed=1
elif [ -n "$keys" ]; then
  echo "::error::API 키로 보이는 글이 있습니다. 키를 폐기하고 새로 발급하세요: ${keys//$'\n'/, }"
  failed=1
fi

[ "$failed" -eq 0 ] && echo "비밀 정보가 없습니다."
exit "$failed"
