-- 미송 관리 — 중국 출고 예정일 직접 적기(2026-12-18 대표 요청 "CS·물류·관리자가 예정 일정을 기입, 그 날짜를 중국 출고로 보고 사무실 도착 예정일 자동 계산")
--   kind 'eta' = 주문 줄(okey)마다 하나, ship_plan = 중국 출고 예정일. 사무실 도착일은 화면이 배송 일정표(CN_SCHED)로 계산(저장 안 함)
alter table public.cn_mg_marks add column if not exists ship_plan date;
alter table public.cn_mg_marks drop constraint if exists cn_mg_marks_kind_check;
alter table public.cn_mg_marks add constraint cn_mg_marks_kind_check check (kind in ('ack', 'wait', 'ask', 'link', 'eta'));
