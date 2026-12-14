#!/bin/bash
# 본 코드(main)에 올리기 (2026-12-14 — 공동 개발 안전장치 ②: main 잠금)
#
#   main은 잠겨 있어 `git push`로 바로 올릴 수 없다. 커밋을 만든 뒤 이 스크립트 하나만 돌리면 된다:
#       bash tools/ship.sh "무엇을 고쳤는지 한 줄"
#
#   하는 일(전부 자동):
#     1) 최신 main을 받아 내 커밋과 합친다(다른 사람이 먼저 올린 것 반영 — 같은 줄을 서로 고쳤으면 여기서 멈추고 알려 준다)
#     2) 검사(tools/ci_check.sh)를 내 컴퓨터에서 먼저 돌린다
#     3) 내 커밋을 임시 가지(ship/…)로 올리고 '합치기 요청(PR)'을 만든다 → GitHub 검사를 통과하면 저절로 main에 합쳐진다
#     4) 합쳐지면 내 컴퓨터의 main을 최신으로 맞추고, 서버 함수 자동 배포가 끝날 때까지 기다려 결과를 알려 준다
#   실패하면(검사 실패·충돌) 요청을 닫고 이유를 알려 준다 — 내 커밋은 그대로 남아 있으니 고친 뒤 다시 돌리면 된다.
#
#   main에서 바로 커밋했든 따로 만든 작업 가지에서 커밋했든 똑같이 쓴다. 필요한 것: git · gh(로그인) · python3 · node 24 이상
set -uo pipefail
# 이 스크립트는 도중에 최신 main을 받아 합친다 — 그때 이 파일 자체가 바뀌면 실행이 꼬일 수 있어, 사본을 만들어 그 사본으로 돈다
if [ -z "${DNRB_SHIP_ROOT:-}" ]; then
  root="$(cd "$(dirname "$0")/.." && pwd)" || exit 1
  copy="$(mktemp "${TMPDIR:-/tmp}/dnrb-ship.XXXXXX")" || exit 1
  cp "$0" "$copy" || exit 1
  DNRB_SHIP_ROOT="$root" exec bash "$copy" "$@"
fi
trap 'rm -f "$0"' EXIT
cd "$DNRB_SHIP_ROOT" || exit 1
REPO="danarobe/dnrb-dashboard"
say() { printf '%s\n' "$*"; }
die() { say "❌ $*"; exit 1; }

command -v gh >/dev/null || die "gh(GitHub 명령 도구)가 없어요 — https://cli.github.com 에서 설치하고 'gh auth login' 해 주세요"
branch=$(git symbolic-ref --quiet --short HEAD) || die "가지 위에 있지 않아요(detached HEAD) — main이나 작업 가지로 옮긴 뒤 다시 해 주세요"
case "$branch" in ship/*) die "임시 가지($branch) 위에 있어요 — main이나 작업 가지에서 돌려 주세요" ;; esac

# 1) 최신 main 받아 합치기
say "── 최신 본 코드(main) 받는 중"
git fetch -q origin main || die "GitHub에서 받지 못했어요 — 인터넷·로그인을 확인해 주세요"
if ! git merge-base --is-ancestor origin/main HEAD; then
  say "   다른 변경이 먼저 올라와 있어요 — 내 커밋과 합쳐요"
  if ! git merge --no-edit origin/main; then
    git merge --abort 2>/dev/null
    die "합치지 못했어요. 이유는 둘 중 하나예요:
   · 같은 곳을 서로 다르게 고쳤다(충돌) → 'git merge origin/main' 을 해서 충돌한 파일을 정리하고 커밋한 뒤 다시 돌려 주세요
   · 아직 커밋하지 않은 수정이 방금 올라온 파일과 겹친다 → 그 수정을 먼저 커밋하거나 잠시 치워 둔 뒤 다시 돌려 주세요"
  fi
fi
ahead=$(git rev-list --count origin/main..HEAD)
[ "$ahead" -gt 0 ] || { say "✅ 올릴 것이 없어요 — 내 커밋이 이미 main에 다 들어 있어요"; exit 0; }
title="${1:-$(git log -1 --format=%s)}"

# 2) 내 컴퓨터에서 먼저 검사
say "── 검사 (tools/ci_check.sh)"
bash tools/ci_check.sh >/tmp/dnrb-ship-check.$$ 2>&1 || { cat /tmp/dnrb-ship-check.$$; rm -f /tmp/dnrb-ship-check.$$; die "검사에서 걸렸어요 — 위 내용을 고치고 커밋한 뒤 다시 돌려 주세요(아직 아무것도 올리지 않았어요)"; }
tail -1 /tmp/dnrb-ship-check.$$; rm -f /tmp/dnrb-ship-check.$$

# 3) 임시 가지로 올리고 합치기 요청
who=$(gh api user --jq .login 2>/dev/null || echo me)
tmp="ship/${who}-$(date +%m%d-%H%M%S)-$$${RANDOM}"   # 같은 계정의 두 세션이 같은 초에 올려도 이름이 안 겹치게
say "── 커밋 ${ahead}개를 올리는 중 ($tmp)"
if ! err=$(git push -q origin "HEAD:refs/heads/$tmp" 2>&1); then
  say "$err" | grep -E "error|rejected|denied|fatal" | head -3
  die "올리지 못했어요 — 이 저장소에 쓸 권한이 있는지, 인터넷이 되는지 확인해 주세요"
fi
cleanup() { gh pr close "$1" --repo "$REPO" --delete-branch >/dev/null 2>&1 || git push -q origin ":refs/heads/$tmp" >/dev/null 2>&1; }
body="$(git log --format='- %s' origin/main..HEAD | head -30)

🤖 Generated with [Claude Code](https://claude.com/claude-code)"
url=$(gh pr create --repo "$REPO" --base main --head "$tmp" --title "$title" --body "$body" 2>&1 | tail -1)
pr="${url##*/}"
case "$pr" in ''|*[!0-9]*) git push -q origin ":refs/heads/$tmp" >/dev/null 2>&1; die "합치기 요청을 만들지 못했어요: $url" ;; esac
say "   합치기 요청: $url"
gh pr merge "$pr" --repo "$REPO" --auto --merge >/dev/null 2>&1 || gh pr merge "$pr" --repo "$REPO" --merge >/dev/null 2>&1 || true

# GitHub 검사 → 저절로 합쳐질 때까지 기다림(최대 20분)
say "── GitHub 검사를 기다리는 중 (통과하면 저절로 합쳐져요)"
updated=0; i=0
while :; do
  i=$((i + 1)); [ "$i" -le 240 ] || { say "   20분이 지나도 끝나지 않았어요 — 요청은 열어 둔 채로 둘게요: $url"; exit 1; }
  sleep 5
  info=$(gh pr view "$pr" --repo "$REPO" --json state,mergeStateStatus,statusCheckRollup --jq '[.state, .mergeStateStatus, ([.statusCheckRollup[]? | select(.name == "check") | (.conclusion // "")] | last // "")] | join(" ")' 2>/dev/null) || continue
  set -- $info; state="${1:-}"; mss="${2:-}"; chk="${3:-}"
  if [ "$state" = "MERGED" ]; then break; fi
  if [ "$state" = "CLOSED" ]; then die "합치기 요청이 닫혔어요(누가 닫았거나 취소됨): $url"; fi
  case "$chk" in FAILURE|CANCELLED|TIMED_OUT)
    say "   GitHub 검사가 실패했어요:"
    rid=$(gh run list --repo "$REPO" --workflow ci.yml --branch "$tmp" --limit 1 --json databaseId --jq '.[0].databaseId' 2>/dev/null)
    [ -n "$rid" ] && gh run view "$rid" --repo "$REPO" --log-failed 2>/dev/null | sed 's/^.*Z //' | grep -E '✗|❌|오류|Error|error' | head -15
    cleanup "$pr"; die "요청을 닫았어요 — 고치고 커밋한 뒤 다시 돌려 주세요" ;;
  esac
  if [ "$mss" = "DIRTY" ]; then cleanup "$pr"; die "그 사이에 올라온 다른 변경과 충돌해요 — 요청을 닫았어요. 다시 돌리면 1)에서 충돌 내용을 알려 줘요"; fi
  if [ "$mss" = "BEHIND" ] && [ "$updated" -lt 5 ]; then
    updated=$((updated + 1)); say "   그 사이 다른 변경이 먼저 합쳐졌어요 — 최신 main을 반영해 다시 검사해요"
    gh pr update-branch "$pr" --repo "$REPO" >/dev/null 2>&1 || true
  fi
  if [ "$chk" = "SUCCESS" ] && { [ "$mss" = "CLEAN" ] || [ "$mss" = "UNSTABLE" ] || [ "$mss" = "HAS_HOOKS" ]; }; then gh pr merge "$pr" --repo "$REPO" --merge >/dev/null 2>&1 || true; fi
done
sha=$(gh pr view "$pr" --repo "$REPO" --json mergeCommit --jq .mergeCommit.oid 2>/dev/null)
say "✅ main에 합쳐졌어요 (${sha:0:7})"
git push -q origin ":refs/heads/$tmp" >/dev/null 2>&1 || true

# 4) 내 컴퓨터를 최신으로
git fetch -q origin main
if [ "$branch" = "main" ]; then
  git merge -q --ff-only origin/main 2>/dev/null || say "   ⚠ 내 컴퓨터의 main을 자동으로 맞추지 못했어요 — 'git pull' 을 해 주세요"
elif [ -z "$(git status --porcelain --untracked-files=no)" ]; then
  git checkout -q main && git merge -q --ff-only origin/main && git branch -q -d "$branch" 2>/dev/null && say "   작업 가지 '$branch' 는 다 합쳐져서 지우고 main으로 돌아왔어요"
else
  say "   ⚠ 커밋하지 않은 수정이 있어 가지를 그대로 뒀어요 — 정리한 뒤 'git checkout main && git pull' 해 주세요"
fi

# 서버 함수 자동 배포 결과(바뀐 함수가 있을 때만 배포됨)
say "── 서버 배포를 기다리는 중"
rid=""; i=0
while [ -z "$rid" ] && [ "$i" -lt 24 ]; do i=$((i + 1)); sleep 5; rid=$(gh run list --repo "$REPO" --workflow ci.yml --branch main --event push --limit 5 --json databaseId,headSha --jq ".[] | select(.headSha == \"$sha\") | .databaseId" 2>/dev/null | head -1); done
if [ -z "$rid" ]; then say "   ⚠ 배포 실행을 찾지 못했어요 — GitHub → Actions 에서 확인해 주세요"; exit 0; fi
gh run watch "$rid" --repo "$REPO" --interval 5 >/dev/null 2>&1
res=$(gh run view "$rid" --repo "$REPO" --json conclusion --jq .conclusion 2>/dev/null)
gh run view "$rid" --repo "$REPO" --log 2>/dev/null | grep "deploy-functions" | sed 's/^.*Z //' | grep -v '36;1m' | grep -E '^(배포할|✅ 배포 끝|공용 코드|DB 변경|적용할 DB|── .*적용됨|✅ DB|❌)' | sed 's/^/   /' | head -12
if [ "$res" = "success" ]; then say "✅ 끝 — 화면은 1분쯤 뒤 사이트에 반영돼요"; else die "main 실행이 실패했어요($res) — DB 변경이나 서버 함수가 반영되지 않았을 수 있어요: https://github.com/$REPO/actions/runs/$rid"; fi
