-- 미송 관리 — 주문 줄마다 '특이사항' 메모(2026-12-21 대표 요청 "미송 관리 소메뉴에 특이사항을 기입할 수 있도록")
--   cn_mg_marks kind 'memo' = 주문 줄(okey)마다 하나, note = 특이사항(500자까지). 다시 적으면 바꾸고, 비우면 지움(서버 cn_mg_memo).
alter table public.cn_mg_marks drop constraint if exists cn_mg_marks_kind_check;
alter table public.cn_mg_marks add constraint cn_mg_marks_kind_check check (kind in ('ack', 'wait', 'ask', 'link', 'eta', 'memo'));
