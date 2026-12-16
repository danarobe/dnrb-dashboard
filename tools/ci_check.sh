#!/bin/bash
# 올리기 전 검사 모음 (2026-12-14 — 공동 개발 안전장치 ①)
#   GitHub가 코드를 받을 때마다 이 스크립트를 돌린다(.github/workflows/ci.yml). 내 컴퓨터에서도 똑같이: bash tools/ci_check.sh
#   하나라도 실패하면 1 — 그 코드는 본 코드(main)에 합쳐지지 않고 서버에도 배포되지 않는다.
#   검사를 늘릴 땐 여기에 한 줄 추가(GitHub 쪽 파일은 안 고쳐도 됨). 필요한 것: python3 · node 24 이상 · bash
cd "$(dirname "$0")/.." || exit 1
fail=0
step() {
  local name="$1"; shift
  echo "── $name"
  if "$@"; then :; else echo "✗ 실패: $name"; fail=1; fi
  echo
}
step "화면 구조 (index.html의 칸 짝·화면 겹침·id 중복)" python3 tools/check_html.py
step "화면·서버 코드 문법" node tools/check_js_syntax.mjs
step "카페24로 값을 보내는 코드가 허용된 곳뿐인지" bash tools/check_cafe24_writes.sh
step "DB 변경 파일 (이름·번호 겹침·이미 올라간 파일을 고쳤는지)" node tools/check_migrations.mjs
step "알바 채용·면접비 자동 점검 (계산식·권한·암호화)" node tools/hire_check.mjs
step "오늘출발 자동화 점검 (재고 계산·요약설명 문구·실행·되돌리기)" node tools/today_check.mjs
step "중분류 자동 넣기 점검 (넣을 곳 고르기·빼기·실행)" node tools/subcat_check.mjs
if [ "$fail" = 0 ]; then echo "✅ 모든 검사 통과"; else echo "❌ 실패한 검사가 있어요 — 위 내용을 고친 뒤 다시 올려 주세요"; fi
exit $fail
