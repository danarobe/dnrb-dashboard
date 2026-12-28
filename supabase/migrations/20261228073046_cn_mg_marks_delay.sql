-- 2026-12-28: 미송 관리 — '예정일 지연' 분류(대표 요청 "출고 예정일 지남을 전체 체크해서 예정일 지연으로 분류, 분류한 것은 따로 골라 새 날짜 입력")
--   cn_mg_marks kind 'delay' = 주문 줄(okey)마다 하나, ship_plan = 분류할 때의 예정일(원래 날짜). 서버 cn_mg_delay 가 넣고 지움.
alter table public.cn_mg_marks drop constraint if exists cn_mg_marks_kind_check;
alter table public.cn_mg_marks add constraint cn_mg_marks_kind_check check (kind in ('ack', 'wait', 'ask', 'link', 'eta', 'memo', 'delay'));
