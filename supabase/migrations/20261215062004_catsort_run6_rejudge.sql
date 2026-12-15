-- 2026-12-15: OUTER(24) 첫 실제 진열 적용 기록의 판정 바로잡기.
--   순서는 보낸 대로 들어갔는데, '품절이면서 판매 안 함' 상품 1개(진열 안 함 — 손님에게 안 보임)를 카페24가 맨 끝에 세우는 것을
--   판정 규칙이 몰라 '보낸 순서와 다름(79번째부터)'으로 잘못 적혔다. 규칙은 같은 커밋에서 고쳤고(tierOf 네 번째 묶음),
--   이 한 줄은 그 틀린 판정만 바로잡는다(적용 전·후 순서 기록은 그대로 둔다). 조건이 정확히 맞는 그 한 줄에만 적용된다.
-- 규칙: 새 표는 RLS를 켜고(enable row level security) anon·authenticated 권한을 회수한다. begin/commit 은 적지 않는다(파일 하나가 한 묶음으로 적용됨).

update catsort_runs
   set ok = true,
       checks = (checks - 'first_diff') || '{"order_match": true, "rejudged": true}'::jsonb,
       note = '판정 바로잡음(12-15): 품절이면서 판매 안 함인 상품 1개는 카페24가 맨 끝에 둬요 — 순서는 보낸 대로 들어갔어요'
 where id = 6 and category_no = 24 and kind = 'apply' and status = 'done' and ok = false
   and checks->>'first_diff' = '79' and checks->>'members_same' = 'true';
