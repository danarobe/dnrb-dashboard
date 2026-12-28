#!/bin/bash
# 배포 전 검사 (2026-11-25): 상품 등록 전용 카페24 앱(cafe24-product)의 안전장치가 그대로인지 본다.
#   - 상품 쓰기 권한(mall.write_product)과 그 토큰(api_tokens provider='cafe24p')은 cafe24-product 함수 안에서만 쓴다
#   - 카페24로 값을 보내는 곳은 c24pWrite(상품 등록) + c24pSortWrite(카테고리별 진열 — 2026-12-15 대표 승인) + c24pTodayWrite(오늘출발 자동화 — 2026-12-16 대표 승인) + c24pRecWrite(자동 진열 — 2026-12-08 승인, 12-16 되살림) + c24pSubWrite(중분류 자동 넣기 — 2026-12-16 대표 승인) 다섯(+ 토큰 교환), PATCH 없음
#   - c24pSubWrite 는 정해진 기획 대분류(SUB_PARENTS) 바로 아래 중분류의 분류 소속만(상품 1개, PUT /admin/products/{상품} 의 add_category_no·delete_category_no), 한국몰
#   - c24pRecWrite 는 분류의 추천상품 영역(display_group 2)·한국몰(shop_no 1)에 상품 1개 넣기(POST)·빼기(DELETE)만.
#     DELETE 는 여기 한 곳뿐이고 주소는 /admin/categories/{분류}/products/{상품}?display_group=2&shop_no=1 로 고정 — 상품이나 분류 소속을 지우지 않는다
#   - c24pSortWrite 는 분류 일반상품 목록(display_group 1)·한국몰(shop_no 1)의 순서 번호(sequence)만, 한 번에 상품 1개, PUT 하나
#   - 상품 만들기는 진열·판매 'F' 고정, 상품번호가 든 쓰기는 이 시스템이 만든 상품(c24p_registry)만
# 사용: bash tools/check_cafe24_product_writes.sh   (check_cafe24_writes.sh 가 끝에서 같이 부른다)
cd "$(dirname "$0")/.." || exit 1
F=supabase/functions/cafe24-product/index.ts
bad=0
[ -f "$F" ] || { echo "위반: $F 없음"; exit 1; }
code=$(grep -v '^\s*//' "$F")
# ① PATCH 를 보내지 않는다. DELETE 는 c24pRecWrite(추천 영역에서 빼기) 안에만
#    (우리 DB로 가는 sb(…) 줄의 PATCH 는 기록 갱신이라 제외)
echo "$code" | grep -n -E '"PATCH"|method: *"PATCH"' | grep -v 'await sb(`c24p_' | grep -q . && { echo "위반: cafe24-product 에 카페24용 PATCH 가 있습니다"; bad=1; }
rs=$(grep -n "^async function c24pRecWrite" "$F" | cut -d: -f1); re=$(awk -v s="$rs" 'NR>s && /^}/ {print NR; exit}' "$F")
[ -n "$rs" ] && [ -n "$re" ] || { echo "위반: c24pRecWrite 함수가 없습니다"; bad=1; rs=0; re=0; }
while IFS=: read -r ln _; do
  [ -z "$ln" ] && continue
  [ "$ln" -ge "$rs" ] && [ "$ln" -le "$re" ] || { echo "위반: c24pRecWrite 밖에 DELETE 가 있습니다 ($F:$ln)"; bad=1; }
done < <(grep -n -E '"DELETE"' "$F" | grep -v '^[0-9]*:\s*//' | grep -v 'await sb(`c24p_')
grep -n 'await sb(`c24p_' "$F" | grep -q 'API_BASE' && { echo "위반: sb() 가 카페24 주소를 씁니다"; bad=1; }
# ② 카페24 주소로 fetch 하는 곳 = tokenRequest(토큰)·c24Get(읽기)·c24pWrite(상품 등록 쓰기)·c24pSortWrite(진열 순서 쓰기)·c24pTodayWrite(오늘출발 쓰기)·c24pRecWrite(추천 영역 쓰기)·c24pSubWrite(중분류 소속 쓰기) 일곱 군데뿐
n=$(grep -c 'fetch(`${API_BASE}' "$F"); [ "$n" = 7 ] || { echo "위반: 카페24 주소 fetch 가 $n 곳입니다(허용 7: 토큰·읽기·상품 등록 쓰기·진열 순서 쓰기·오늘출발 쓰기·추천 영역 쓰기·중분류 소속 쓰기)"; bad=1; }
[ "$(grep -c 'fetch(' "$F")" = 8 ] || { echo "위반: fetch 가 8곳이 아닙니다(카페24 7 + 우리 DB sb 1)"; bad=1; }
for fn in tokenRequest c24Get c24pWrite c24pSortWrite c24pTodayWrite c24pRecWrite c24pSubWrite; do
  s=$(grep -n "^async function $fn" "$F" | cut -d: -f1); e=$(awk -v s="$s" 'NR>s && /^}/ {print NR; exit}' "$F")
  [ -n "$s" ] || { echo "위반: $fn 함수가 없습니다"; bad=1; continue; }
  c=$(sed -n "${s},${e}p" "$F" | grep -c 'fetch(`${API_BASE}'); [ "$c" = 1 ] || { echo "위반: $fn 안의 카페24 fetch 가 $c 곳"; bad=1; }
done
# c24Get 은 읽기만 (method 지정 없음)
s=$(grep -n "^async function c24Get" "$F" | cut -d: -f1); e=$(awk -v s="$s" 'NR>s && /^}/ {print NR; exit}' "$F")
sed -n "${s},${e}p" "$F" | grep -q 'method' && { echo "위반: c24Get 에 method 가 있습니다(읽기 전용이어야 함)"; bad=1; }
# ③ 허용 목록은 POST/PUT + 상품·분류·메인 진열 주소만
grep -n -E '^\s*\{ method: "' "$F" | grep -v -E 'method: "(POST|PUT)", re: /\^\\/admin\\/(products|categories|mains)' | grep -q . && { echo "위반: WRITE_RULES 에 허용 밖 메서드·주소가 있습니다"; bad=1; }
# ④ 상품 만들기 = 숨김·판매 안 함 고정, 내 상품 검사 두 곳
grep -q 'r.display = "F"; r.selling = "F";' "$F" || { echo "위반: 상품 만들기의 진열·판매 F 고정이 없습니다"; bad=1; }
grep -q 'isOurProduct(\[no\])' "$F" || { echo "위반: 주소 상품번호의 '이 시스템이 만든 상품' 검사가 없습니다"; bad=1; }
grep -q 'isOurProduct(nos)' "$F" || { echo "위반: 본문 상품번호의 '이 시스템이 만든 상품' 검사가 없습니다"; bad=1; }
# ⑤ 권한 범위 = 상품 읽기·쓰기, 분류 읽기, 디자인 읽기 (바꾸려면 사용자 결정 + 이 줄 수정)
grep -q '^const SCOPE = "mall.read_product,mall.write_product,mall.read_category,mall.read_design";' "$F" || { echo "위반: cafe24-product SCOPE 가 정해진 값과 다릅니다"; bad=1; }
# ⑤-2 상품관리 서버는 전용 비밀키(CAFE24P_SYNC_SECRET)로만 — 다른 연동의 NPM_SYNC_SECRET 을 받지 않는다(보안 검토 2026-11-25)
grep -q 'NPM_SYNC_SECRET' "$F" && echo "$code" | grep -q 'NPM_SYNC_SECRET' && { echo "위반: cafe24-product 가 NPM_SYNC_SECRET 을 받습니다"; bad=1; }
grep -q 'Deno.env.get("CAFE24P_SYNC_SECRET")' "$F" || { echo "위반: 전용 비밀키 CAFE24P_SYNC_SECRET 검사가 없습니다"; bad=1; }
# ⑥ 이 앱의 비밀값·토큰은 다른 함수가 쓰지 않는다
grep -rln -E 'CAFE24P_|"cafe24p"|c24p_registry' supabase/functions | grep -v "^$F$" | grep -q . && { echo "위반: 다른 함수가 상품 등록용 앱 비밀값·토큰을 씁니다:"; grep -rln -E 'CAFE24P_|"cafe24p"|c24p_registry' supabase/functions | grep -v "^$F$"; bad=1; }
# ⑦ 카테고리별 진열(2026-12-15): 진열 순서 쓰기 통로 c24pSortWrite 의 고정값·확인 절차가 그대로인지
ss=$(grep -n "^async function c24pSortWrite" "$F" | cut -d: -f1); se=$(awk -v s="$ss" 'NR>s && /^}/ {print NR; exit}' "$F")
[ -n "$ss" ] && [ -n "$se" ] || { echo "위반: c24pSortWrite 함수가 없습니다"; bad=1; ss=1; se=1; }
srt=$(sed -n "${ss},${se}p" "$F")
grep -q '^const SORT_GROUP = 1;$' "$F" || { echo "위반: SORT_GROUP 이 1(일반상품 목록)이 아닙니다"; bad=1; }
grep -q '^const SORT_SHOP = 1;$' "$F" || { echo "위반: SORT_SHOP 이 1(한국몰)이 아닙니다"; bad=1; }
echo "$srt" | grep -q 'if (!SORT_GUARDS.has(guard) || guard.catNo !== catNo || !sortRoleOk(guard.role, catNo) || Date.now() - guard.at > 3 \* 60e3) throw' || { echo "위반: c24pSortWrite 의 확인 정보(sortGuard) 검사가 바뀌었습니다"; bad=1; }
echo "$srt" | grep -q 'if (!guard.members.has(productNo)) throw' || { echo "위반: 보내는 상품이 그 분류 일반상품 목록에 있는지 검사가 없습니다"; bad=1; }
echo "$srt" | grep -q 'if (!Number.isInteger(sequence) || sequence < 1 || sequence > guard.members.size) throw' || { echo "위반: 순서 번호 범위 검사가 없습니다"; bad=1; }
echo "$srt" | grep -q 'const path = `/admin/categories/${catNo}/products`;' || { echo "위반: c24pSortWrite 주소가 바뀌었습니다"; bad=1; }
echo "$srt" | grep -q 'const payload = JSON.stringify({ shop_no: SORT_SHOP, request: { display_group: SORT_GROUP, product_no: productNo, sequence } });' || { echo "위반: c24pSortWrite 본문이 바뀌었습니다(일반상품 목록·한국몰·상품 1개·순서 번호만)"; bad=1; }
[ "$(echo "$srt" | grep -c 'fetch(`${API_BASE}${path}`, { method: "PUT", headers:')" = 1 ] || { echo "위반: c24pSortWrite 의 전송이 PUT 한 곳이 아닙니다"; bad=1; }
[ "$(echo "$srt" | grep -o 'method: *"[A-Z]*"' | sort -u | tr -d ' ')" = 'method:"PUT"' ] || { echo "위반: c24pSortWrite 안에 PUT 말고 다른 메서드가 있습니다"; bad=1; }
echo "$srt" | grep -q -E 'method: *"(POST|DELETE|PATCH)"|auto_sort|fixed_sort' && { echo "위반: c24pSortWrite 가 PUT·순서 번호 말고 다른 것을 보냅니다"; bad=1; }
[ "$(grep -c 'SORT_GUARDS.add(' "$F")" = 1 ] || { echo "위반: 확인 정보(SORT_GUARDS)를 만드는 곳이 한 군데가 아닙니다"; bad=1; }
gs=$(grep -n "^async function sortGuard" "$F" | cut -d: -f1); ge=$(awk -v s="$gs" 'NR>s && /^}/ {print NR; exit}' "$F")
g=$(sed -n "${gs},${ge}p" "$F")
echo "$g" | grep -q 'SORT_GUARDS.add(g);' || { echo "위반: sortGuard 밖에서 확인 정보를 만듭니다"; bad=1; }
echo "$g" | grep -q 'if (!sortRoleOk(user.role, catNo) || user.id === "npm") throw' || { echo "위반: sortGuard 의 관리자 검사가 없습니다"; bad=1; }
echo "$g" | grep -q 'if (!cat.ok) throw' || { echo "위반: sortGuard 의 진열방식(사용자지정) 검사가 없습니다"; bad=1; }
grep -q 'ok: type === "U" };' "$F" || { echo "위반: 진열방식 판정(사용자지정 = U)이 바뀌었습니다"; bad=1; }
[ "$(echo "$code" | grep -c 'c24pSortWrite')" = 2 ] || { echo "위반: c24pSortWrite 를 쓰는 곳이 정의 + SORT_DEPS 한 곳이 아닙니다"; bad=1; }
grep -q 'if (viaSync || user.id === "npm") return json({ error: "권한 없음" }, 403);' "$F" || { echo "위반: 카테고리별 진열을 상품관리 비밀키로 못 부르게 하는 검사가 없습니다"; bad=1; }
# catsort.ts 는 카페24에 직접 요청하지 않는다(읽기·쓰기는 index.ts 가 넘긴 함수로만) — fetch 는 판매 수량 집계(cafe24-analytics summary) 한 곳
A=supabase/functions/cafe24-product/catsort.ts
[ -f "$A" ] || { echo "위반: $A 없음"; bad=1; }
acode=$(grep -v '^\s*//' "$A")
echo "$acode" | grep -q -E 'cafe24api|API_BASE|accessToken|oauth' && { echo "위반: catsort.ts 가 카페24 주소·토큰을 직접 다룹니다"; bad=1; }
[ "$(echo "$acode" | grep -c 'fetch(')" = 1 ] && echo "$acode" | grep 'fetch(' | grep -q 'functions/v1/cafe24-analytics?action=summary' || { echo "위반: catsort.ts 의 fetch 가 판매 수량 집계 한 곳이 아닙니다"; bad=1; }
echo "$acode" | grep -q 'if (user.role !== "admin" && user.role !== "staff") return json' || { echo "위반: catsort.ts 의 역할 검사(관리자 + MD/컨텐츠)가 없습니다"; bad=1; }
# MD/컨텐츠(staff)에게 연 것은 카테고리별 진열(sort_*)뿐(2026-12-22 대표 요청) — 설정 저장은 관리자만, 오늘출발 분류는 역할 규칙(sortRoleOk)이 막는다
[ "$(echo "$code" | grep -c 'u.role === "staff"')" = 1 ] && echo "$code" | grep 'u.role === "staff"' | grep -qF 'if (action && action.startsWith("sort_") && (u.role === "staff" || await dispUserAllowed(u))) return await handleCatsort(action, req, url, { id: u.id, name: u.name, role: "staff" }, SORT_DEPS);' || { echo "위반: MD/컨텐츠·허용 목록 예외가 카테고리별 진열(sort_*) 한 곳이 아닙니다"; bad=1; }
# 허용 목록(disp_users, 2026-12-28 대표 요청): CS팀·물류팀 직원 가운데 목록에 있는 사람만 MD/컨텐츠와 같은 범위로 — 판정 함수는 하나, 쓰는 곳은 위 예외 한 곳, 못 읽으면 아님
[ "$(echo "$code" | grep -c 'dispUserAllowed')" = 2 ] || { echo "위반: dispUserAllowed 를 쓰는 곳이 정의 + 카테고리별 진열 예외 한 곳이 아닙니다"; bad=1; }
ds=$(grep -n "^async function dispUserAllowed" "$F" | cut -d: -f1); de=$(awk -v s="$ds" 'NR>s && /^}/ {print NR; exit}' "$F")
[ -n "$ds" ] && [ -n "$de" ] || { echo "위반: dispUserAllowed 함수가 없습니다"; bad=1; ds=1; de=1; }
du=$(sed -n "${ds},${de}p" "$F")
echo "$du" | grep -qF 'if (u.role !== "cs") return false;' || { echo "위반: dispUserAllowed 의 역할 검사가 바뀌었습니다"; bad=1; }
echo "$du" | grep -qF 'const r = await sb(`disp_users?user_id=eq.${encodeURIComponent(u.id)}&select=user_id`);' || { echo "위반: dispUserAllowed 가 본인 행(disp_users)을 읽지 않습니다"; bad=1; }
echo "$du" | grep -qF 'return r.ok && ((await r.json()) as unknown[]).length > 0;' || { echo "위반: dispUserAllowed 가 못 읽었을 때 막지 않습니다"; bad=1; }
echo "$acode" | grep -A1 'if (action === "sort_config") {' | grep -q 'if (user.role !== "admin") return json' || { echo "위반: 진열 설정 저장(sort_config)의 관리자 검사가 없습니다"; bad=1; }
[ "$(echo "$acode" | grep -c 'if (lock) return json({ error: lock, blocked: true }, 403);')" = 2 ] || { echo "위반: 적용·고정 전에 역할별 분류 잠금(deps.lock)을 보는 곳이 두 군데가 아닙니다"; bad=1; }
# ⑧ 오늘출발 자동화(2026-12-16): 쓰기 통로 c24pTodayWrite 의 고정값·확인 절차가 그대로인지
ts=$(grep -n "^async function c24pTodayWrite" "$F" | cut -d: -f1); te=$(awk -v s="$ts" 'NR>s && /^}/ {print NR; exit}' "$F")
[ -n "$ts" ] && [ -n "$te" ] || { echo "위반: c24pTodayWrite 함수가 없습니다"; bad=1; ts=1; te=1; }
td=$(sed -n "${ts},${te}p" "$F")
grep -q '^const TODAY_CAT = 64;$' "$F" || { echo "위반: TODAY_CAT 이 64(오늘출발)가 아닙니다"; bad=1; }
grep -q '^const TODAY_SHOP = 1;$' "$F" || { echo "위반: TODAY_SHOP 이 1(한국몰)이 아닙니다"; bad=1; }
echo "$td" | grep -q 'if (!TODAY_GUARDS.has(guard) || !sortRoleOk(guard.role, TODAY_CAT) || Date.now() - guard.at > 3 \* 60e3) throw' || { echo "위반: c24pTodayWrite 의 확인 정보 검사가 바뀌었습니다"; bad=1; }
echo "$td" | grep -q 'guard.ops.get(op.no) !== op) throw' || { echo "위반: 계획에 든 상품인지 검사가 없습니다"; bad=1; }
echo "$td" | grep -q 'stripSentence(op.summary).trim() !== stripSentence(before).trim()) throw' || { echo "위반: 요약설명의 다른 문구를 지키는 검사가 없습니다"; bad=1; }
echo "$td" | grep -q 'const path = `/admin/products/${op.no}`;' || { echo "위반: c24pTodayWrite 주소가 바뀌었습니다"; bad=1; }
echo "$td" | grep -q 'const payload = JSON.stringify({ shop_no: TODAY_SHOP, request });' || { echo "위반: c24pTodayWrite 본문이 바뀌었습니다"; bad=1; }
[ "$(echo "$td" | grep -o 'request\.[a-z_]*' | sort -u | tr '\n' ' ')" = 'request.add_category_no request.delete_category_no request.summary_description ' ] || { echo "위반: c24pTodayWrite 가 정해진 세 칸 말고 다른 칸을 보냅니다"; bad=1; }
echo "$td" | grep -q 'request.add_category_no = \[{ category_no: TODAY_CAT, recommend: "F", new: "F" }\];' && echo "$td" | grep -q 'request.delete_category_no = \[TODAY_CAT\];' || { echo "위반: 넣고 빼는 분류가 오늘출발로 고정돼 있지 않습니다"; bad=1; }
[ "$(echo "$td" | grep -o 'method: *"[A-Z]*"' | sort -u | tr -d ' ')" = 'method:"PUT"' ] || { echo "위반: c24pTodayWrite 안에 PUT 말고 다른 메서드가 있습니다"; bad=1; }
[ "$(grep -c 'TODAY_GUARDS.add(' "$F")" = 1 ] || { echo "위반: 확인 정보(TODAY_GUARDS)를 만드는 곳이 한 군데가 아닙니다"; bad=1; }
hs=$(grep -n "^function todayGuard" "$F" | cut -d: -f1); he=$(awk -v s="$hs" 'NR>s && /^}/ {print NR; exit}' "$F"); h=$(sed -n "${hs},${he}p" "$F")
echo "$h" | grep -q 'TODAY_GUARDS.add(g);' && echo "$h" | grep -q 'if (!sortRoleOk(user.role, TODAY_CAT) || user.id === "npm") throw' || { echo "위반: todayGuard 의 관리자 검사가 없습니다"; bad=1; }
[ "$(echo "$code" | grep -c 'c24pTodayWrite')" = 2 ] || { echo "위반: c24pTodayWrite 를 쓰는 곳이 정의 + TODAY_DEPS 한 곳이 아닙니다"; bad=1; }
[ "$(grep -c 'if (viaSync || user.id === "npm") return json({ error: "권한 없음" }, 403);' "$F")" = 3 ] || { echo "위반: 진열·오늘출발·자동 진열을 상품관리 비밀키로 못 부르게 하는 검사가 셋이 아닙니다"; bad=1; }
# CS팀 예외(2026-12-16) = 보기 셋 + 실행 요청 하나뿐, 그 길에는 쇼핑몰 쓰기가 없다
grep -q '^export const TODAY_CS_ACTIONS = \["today_status", "today_request", "today_state", "today_preview"\];$' supabase/functions/cafe24-product/today.ts || { echo "위반: CS팀이 쓸 수 있는 오늘출발 액션이 바뀌었습니다"; bad=1; }
[ "$(echo "$code" | grep -c 'TODAY_CS_ACTIONS.includes(action) && await isCsTeam(u)')" = 1 ] || { echo "위반: CS팀 예외의 역할 확인이 바뀌었습니다"; bad=1; }
# CS팀이 자기 PC에서 직접 실행(2026-12-16): 역할 'cs-today' 는 한 곳에서만 붙고, 쓰기는 오늘출발(64)만. 강행(force)·일부만(only)·되돌리기는 이 길에 없다
grep -q '^const sortRoleOk = (role: string, catNo: number) => role === "admin" || (role === "staff" \&\& catNo !== TODAY_CAT) || (role === "cs-today" \&\& catNo === TODAY_CAT);' "$F" || { echo "위반: 쓰기 통로의 역할 규칙(sortRoleOk)이 바뀌었습니다"; bad=1; }
[ "$(echo "$code" | grep -c 'role: "cs-today"')" = 1 ] && echo "$code" | grep -B1 -A1 'role: "cs-today"' | grep -q 'TODAY_PC_ACTIONS.includes(action) && await isCsTeam(u)' || { echo "위반: 'cs-today' 역할을 붙이는 곳이 바뀌었습니다"; bad=1; }
grep -q '^export const TODAY_PC_ACTIONS = \["today_pc_start", "today_pc_beat", "today_pc_apply", "today_pc_step", "today_pc_fail"\];$' supabase/functions/cafe24-product/today.ts || { echo "위반: PC 실행 액션 목록이 바뀌었습니다"; bad=1; }
grep -q 'return await startApply(deps, req, user, { file_name: name });' supabase/functions/cafe24-product/today.ts || { echo "위반: PC 실행의 적용 시작에 다른 값이 넘어갑니다"; bad=1; }
grep -q 'runner=eq.pc&status=eq.running&requested_by=eq.${encodeURIComponent(user.id)}' supabase/functions/cafe24-product/today.ts || { echo "위반: PC 실행이 본인 것인지 확인하지 않습니다"; bad=1; }
vs=$(grep -n "^async function viewToday" supabase/functions/cafe24-product/today.ts | cut -d: -f1); ve=$(awk -v s="$vs" 'NR>s && /^}/ {print NR; exit}' supabase/functions/cafe24-product/today.ts)
sed -n "${vs},${ve}p" supabase/functions/cafe24-product/today.ts | grep -q -E 'todayWrite|todayGuard|deps\.write|deps\.guard' && { echo "위반: CS팀도 쓰는 viewToday 안에 쇼핑몰 쓰기가 있습니다"; bad=1; }
for A in supabase/functions/cafe24-product/today.ts supabase/functions/cafe24-product/todaylogic.ts; do
  [ -f "$A" ] || { echo "위반: $A 없음"; bad=1; continue; }
  grep -v '^\s*//' "$A" | grep -q -E 'cafe24api|API_BASE|accessToken|oauth' && { echo "위반: $A 가 카페24 주소·토큰을 직접 다룹니다"; bad=1; }
done
tcode=$(grep -v '^\s*//' supabase/functions/cafe24-product/today.ts)
[ "$(echo "$tcode" | grep -c 'fetch(')" = 1 ] && echo "$tcode" | grep 'fetch(' | grep -q 'functions/v1/cafe24-analytics?action=summary' || { echo "위반: today.ts 의 fetch 가 판매 수량 집계 한 곳이 아닙니다"; bad=1; }
grep -q 'fetch(' supabase/functions/cafe24-product/todaylogic.ts && { echo "위반: todaylogic.ts 는 계산만 해야 합니다"; bad=1; }
echo "$tcode" | grep -q 'if (user.role !== "admin") return json' || { echo "위반: today.ts 의 관리자 검사가 없습니다"; bad=1; }
# ⑨ 자동 진열(2026-12-08, 2026-12-16 되살림 + 매일 자동): 추천 영역 쓰기 통로 c24pRecWrite 의 고정값·확인 절차가 그대로인지
rec=$(sed -n "${rs},${re}p" "$F")
grep -q '^const REC_GROUP = 2;$' "$F" || { echo "위반: REC_GROUP 이 2(추천상품 영역)가 아닙니다"; bad=1; }
grep -q '^const REC_SHOP = 1;$' "$F" || { echo "위반: REC_SHOP 이 1(한국몰)이 아닙니다"; bad=1; }
echo "$rec" | grep -q 'if (!REC_GUARDS.has(guard) || guard.catNo !== catNo || guard.role !== "admin" || Date.now() - guard.at > 3 \* 60e3) throw' || { echo "위반: c24pRecWrite 의 확인 정보(recGuard) 검사가 바뀌었습니다"; bad=1; }
echo "$rec" | grep -q 'path = `/admin/categories/${catNo}/products`; method = "POST";' || { echo "위반: c24pRecWrite 넣기 주소가 바뀌었습니다"; bad=1; }
echo "$rec" | grep -q 'payload = JSON.stringify({ shop_no: REC_SHOP, request: { display_group: REC_GROUP, product_no: \[productNo\] } });' || { echo "위반: c24pRecWrite 넣기 본문이 바뀌었습니다(추천 영역·한국몰·상품 1개 고정)"; bad=1; }
echo "$rec" | grep -q 'path = `/admin/categories/${catNo}/products/${productNo}?display_group=${REC_GROUP}&shop_no=${REC_SHOP}`; method = "DELETE";' || { echo "위반: c24pRecWrite 빼기 주소가 바뀌었습니다"; bad=1; }
echo "$rec" | grep -q 'if (!guard.members.has(productNo)) throw' || { echo "위반: 넣는 상품이 그 분류 일반상품 목록에 있는지 검사가 없습니다"; bad=1; }
echo "$rec" | grep -q 'if (!guard.current.has(productNo)) throw' || { echo "위반: 빼는 상품이 지금 추천 영역에 있는지 검사가 없습니다"; bad=1; }
[ "$(echo "$rec" | grep -c 'path = ')" = 2 ] || { echo "위반: c24pRecWrite 의 주소가 두 가지가 아닙니다"; bad=1; }
[ "$(echo "$rec" | grep -c 'method = ')" = 2 ] || { echo "위반: c24pRecWrite 의 메서드 지정이 두 곳이 아닙니다"; bad=1; }
echo "$rec" | grep -q '"PUT"' && { echo "위반: c24pRecWrite 에 PUT 이 있습니다"; bad=1; }
[ "$(grep -c 'REC_GUARDS.add(' "$F")" = 1 ] || { echo "위반: 확인 정보(REC_GUARDS)를 만드는 곳이 한 군데가 아닙니다"; bad=1; }
gs=$(grep -n "^async function recGuard" "$F" | cut -d: -f1); ge=$(awk -v s="$gs" 'NR>s && /^}/ {print NR; exit}' "$F")
g=$(sed -n "${gs},${ge}p" "$F")
echo "$g" | grep -q 'REC_GUARDS.add(g);' || { echo "위반: recGuard 밖에서 확인 정보를 만듭니다"; bad=1; }
echo "$g" | grep -q 'if (user.role !== "admin" || user.id === "npm") throw' || { echo "위반: recGuard 의 관리자 검사가 없습니다"; bad=1; }
echo "$g" | grep -q 'if (ex.liveError) throw' || { echo "위반: 카페24 자동 진열 목록을 못 읽었을 때 막는 검사가 없습니다"; bad=1; }
echo "$g" | grep -q 'if (ex.live.includes(catNo)) throw' || { echo "위반: recGuard 의 '카페24 자동 진열 중인 분류' 검사가 없습니다"; bad=1; }
[ "$(echo "$code" | grep -c 'c24pRecWrite')" = 2 ] || { echo "위반: c24pRecWrite 를 쓰는 곳이 정의 + AD_DEPS 한 곳이 아닙니다"; bad=1; }
# 매일 자동(runDaily)은 refresh(cron 비밀키 확인 뒤) 한 곳에서만 부른다
[ "$(echo "$code" | grep -c 'runDaily(')" = 1 ] || { echo "위반: runDaily 를 부르는 곳이 한 군데가 아닙니다"; bad=1; }
rf=$(grep -n 'if (action === "refresh") {' "$F" | cut -d: -f1); rl=$(grep -n 'runDaily(AD_DEPS, req)' "$F" | cut -d: -f1); rc=$(grep -n 'if (!secret || !safeEqual(req.headers.get("x-cron-secret") ?? "", secret)) return json({ error: "권한 없음" }, 403);' "$F" | cut -d: -f1)
[ -n "$rf" ] && [ -n "$rl" ] && [ -n "$rc" ] && [ "$rc" -gt "$rf" ] && [ "$rl" -gt "$rc" ] && [ "$((rl - rf))" -lt 15 ] || { echo "위반: runDaily 가 refresh 의 cron 비밀키 확인 뒤에 있지 않습니다"; bad=1; }
# autodisp.ts 는 카페24에 직접 요청하지 않는다(읽기·쓰기는 index.ts 가 넘긴 함수로만) — fetch 는 주문 수 집계(cafe24-analytics summary) 한 곳
A=supabase/functions/cafe24-product/autodisp.ts
[ -f "$A" ] || { echo "위반: $A 없음"; bad=1; }
acode=$(grep -v '^\s*//' "$A")
echo "$acode" | grep -q -E 'cafe24api|API_BASE|accessToken|oauth' && { echo "위반: autodisp.ts 가 카페24 주소·토큰을 직접 다룹니다"; bad=1; }
[ "$(echo "$acode" | grep -c 'fetch(')" = 1 ] && echo "$acode" | grep 'fetch(' | grep -q 'functions/v1/cafe24-analytics?action=summary' || { echo "위반: autodisp.ts 의 fetch 가 주문 수 집계 한 곳이 아닙니다"; bad=1; }
echo "$acode" | grep -q 'if (user.role !== "admin") return json' || { echo "위반: autodisp.ts 의 관리자 검사가 없습니다"; bad=1; }
# ⑩ 중분류 자동 넣기(2026-12-16): 쓰기 통로 c24pSubWrite 의 고정값·확인 절차가 그대로인지
us=$(grep -n "^async function c24pSubWrite" "$F" | cut -d: -f1); ue=$(awk -v s="$us" 'NR>s && /^}/ {print NR; exit}' "$F")
[ -n "$us" ] && [ -n "$ue" ] || { echo "위반: c24pSubWrite 함수가 없습니다"; bad=1; us=1; ue=1; }
ud=$(sed -n "${us},${ue}p" "$F")
grep -q '^const SUB_PARENTS = \[49, 64, 76, 99, 116\];' "$F" || { echo "위반: 중분류 자동 넣기 대상 대분류(SUB_PARENTS)가 정해진 값과 다릅니다 — 바꾸려면 대표 결정 + 이 줄 수정"; bad=1; }
grep -q '^const SUB_SHOP = 1;$' "$F" || { echo "위반: SUB_SHOP 이 1(한국몰)이 아닙니다"; bad=1; }
echo "$ud" | grep -q 'if (!SUB_GUARDS.has(guard) || !SUB_PARENTS.includes(guard.parent) || guard.role !== "admin" || Date.now() - guard.at > 3 \* 60e3) throw' || { echo "위반: c24pSubWrite 의 확인 정보(subGuard) 검사가 바뀌었습니다"; bad=1; }
echo "$ud" | grep -q 'if (!guard.inParent.has(productNo) || guard.inSub.has(productNo)) throw' || { echo "위반: 넣는 상품이 '대분류에 있고 중분류에 없는 상품'인지 검사가 없습니다"; bad=1; }
echo "$ud" | grep -q 'if (!guard.inSub.has(productNo) || guard.inParent.has(productNo)) throw' || { echo "위반: 빼는 상품이 '중분류에 있고 대분류에 없는 상품'인지 검사가 없습니다"; bad=1; }
echo "$ud" | grep -q 'const path = `/admin/products/${productNo}`;' || { echo "위반: c24pSubWrite 주소가 바뀌었습니다"; bad=1; }
echo "$ud" | grep -q 'const payload = JSON.stringify({ shop_no: SUB_SHOP, request });' || { echo "위반: c24pSubWrite 본문이 바뀌었습니다"; bad=1; }
[ "$(echo "$ud" | grep -o 'request\.[a-z_]*' | sort -u | tr '\n' ' ')" = 'request.add_category_no request.delete_category_no ' ] || { echo "위반: c24pSubWrite 가 분류 소속 두 칸 말고 다른 칸을 보냅니다"; bad=1; }
echo "$ud" | grep -q 'request.add_category_no = \[{ category_no: guard.sub, recommend: "F", new: "F" }\];' && echo "$ud" | grep -q 'request.delete_category_no = \[guard.sub\];' || { echo "위반: 넣고 빼는 분류가 확인 정보의 중분류로 고정돼 있지 않습니다"; bad=1; }
[ "$(echo "$ud" | grep -o 'method: *"[A-Z]*"' | sort -u | tr -d ' ')" = 'method:"PUT"' ] || { echo "위반: c24pSubWrite 안에 PUT 말고 다른 메서드가 있습니다"; bad=1; }
[ "$(grep -c 'SUB_GUARDS.add(' "$F")" = 1 ] || { echo "위반: 확인 정보(SUB_GUARDS)를 만드는 곳이 한 군데가 아닙니다"; bad=1; }
gs=$(grep -n "^async function subGuard" "$F" | cut -d: -f1); ge=$(awk -v s="$gs" 'NR>s && /^}/ {print NR; exit}' "$F")
g=$(sed -n "${gs},${ge}p" "$F")
echo "$g" | grep -q 'SUB_GUARDS.add(g);' || { echo "위반: subGuard 밖에서 확인 정보를 만듭니다"; bad=1; }
echo "$g" | grep -q 'if (user.role !== "admin" || user.id === "npm") throw' || { echo "위반: subGuard 의 관리자 검사가 없습니다"; bad=1; }
echo "$g" | grep -q 'if (!SUB_PARENTS.includes(parent) || !Number.isInteger(sub) || sub <= 0 || SUB_PARENTS.includes(sub)) throw' || { echo "위반: subGuard 의 대상 대분류 검사가 없습니다"; bad=1; }
echo "$g" | grep -q 'if (Number(c.category_no) !== sub || Number(c.parent_category_no) !== parent) throw' || { echo "위반: 그 대분류 바로 아래 중분류인지(카페24에서 다시 읽어) 검사가 없습니다"; bad=1; }
echo "$g" | grep -q 'if (!p.length) throw' || { echo "위반: 대분류 목록이 비었을 때 막는 검사가 없습니다"; bad=1; }
[ "$(echo "$code" | grep -c 'c24pSubWrite')" = 2 ] || { echo "위반: c24pSubWrite 를 쓰는 곳이 정의 + SUB_DEPS 한 곳이 아닙니다"; bad=1; }
# 매일 자동(runSubDaily)은 refresh(cron 비밀키 확인 뒤)의 runDaily 와 같은 줄 한 곳에서만. 화면에서 부르는 길은 autod_ 블록(관리자 로그인만) 안
[ "$(echo "$code" | grep -c 'runSubDaily(')" = 1 ] && grep -q 'runDaily(AD_DEPS, req).catch(() => null).then(() => runSubDaily(SUB_DEPS).catch(() => null))' "$F" || { echo "위반: runSubDaily 가 refresh 의 runDaily 뒤 한 곳이 아닙니다"; bad=1; }
hl=$(grep -n 'handleSubcat(action, req, user, SUB_DEPS)' "$F" | cut -d: -f1); al=$(grep -n 'if (action && action.startsWith("autod_")) {' "$F" | cut -d: -f1)
[ -n "$hl" ] && [ -n "$al" ] && [ "$((hl - al))" = 2 ] && sed -n "$((al + 1))p" "$F" | grep -q 'if (viaSync || user.id === "npm") return json({ error: "권한 없음" }, 403);' || { echo "위반: 중분류 자동 넣기가 자동 진열의 '관리자 로그인만' 검사 바로 뒤에 있지 않습니다"; bad=1; }
A=supabase/functions/cafe24-product/subcat.ts
[ -f "$A" ] || { echo "위반: $A 없음"; bad=1; }
acode=$(grep -v '^\s*//' "$A")
echo "$acode" | grep -q -E 'cafe24api|API_BASE|accessToken|oauth|fetch\(' && { echo "위반: subcat.ts 가 카페24 주소·토큰을 직접 다루거나 fetch 를 씁니다"; bad=1; }
echo "$acode" | grep -q 'if (user.role !== "admin") return json' || { echo "위반: subcat.ts 의 관리자 검사가 없습니다"; bad=1; }
[ "$bad" = 0 ] && echo "OK — 상품 등록용 앱: 상품 등록 쓰기(숨김 고정·내 상품만) + 진열 순서 쓰기(분류 일반상품 목록·한국몰의 순서 번호만) + 오늘출발 쓰기(요약설명의 당일 출고 문장·오늘출발 분류만) + 자동 진열 쓰기(분류 추천상품 영역·한국몰에 넣기·빼기만) + 중분류 자동 넣기 쓰기(정해진 대분류 바로 아래 중분류 소속만) · DELETE 는 추천 영역에서 빼기 하나" || exit 1
