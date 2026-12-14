#!/bin/bash
# 새 DB 변경 파일 만들기 (2026-12-15 — 공동 개발 안전장치 ③)
#   bash tools/new_migration.sh wm_overtime_note      → supabase/migrations/20261215093012_wm_overtime_note.sql
#   번호 대신 만든 시각(세계 표준시 14자리)을 이름에 써서 두 사람이 동시에 만들어도 겹치지 않는다.
#   만든 파일에 SQL을 적고 커밋 → bash tools/ship.sh "…" → main에 합쳐지면 자동으로 DB에 적용된다(손으로 적용하지 않는다).
#   한 번 올라간 파일은 고칠 수 없다 — 바꿀 게 생기면 새 파일을 또 만든다.
cd "$(dirname "$0")/.." || exit 1
name="${1:-}"
case "$name" in
  ''|*[!A-Za-z0-9_]*) echo "쓰는 법: bash tools/new_migration.sh 이름   (이름은 영어 소문자·숫자·밑줄만 — 예: cn_followup)"; exit 1 ;;
esac
file="supabase/migrations/$(date -u +%Y%m%d%H%M%S)_${name}.sql"
[ -e "$file" ] && { echo "같은 이름의 파일이 이미 있어요: $file"; exit 1; }
cat > "$file" <<EOF
-- $(date +%Y-%m-%d): (무엇을 왜 바꾸는지 한두 줄)
-- 규칙: 새 표는 RLS를 켜고(enable row level security) anon·authenticated 권한을 회수한다. begin/commit 은 적지 않는다(파일 하나가 한 묶음으로 적용됨).

EOF
echo "만들었어요: $file"
