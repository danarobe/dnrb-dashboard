-- 2026-12-17: 미송 관리 — 시뮬레이션에서 찾은 빈틈 ④: 중국이 출고서 A열(주문날짜)을 주문서와 다른 날로 적으면 그 출고가 '주문서에 없음'으로 떨어진다.
--   cn_mg_marks에 kind 'link' 추가 — okey(출고서에 적힌 주문일의 줄)를 note(붙일 주문서 줄 okey)로 본다. 대표가 [이 주문으로 붙이기]를 눌러야 생김, [풀기]로 지움.
alter table public.cn_mg_marks drop constraint if exists cn_mg_marks_kind_check;
alter table public.cn_mg_marks add constraint cn_mg_marks_kind_check check (kind in ('ack', 'wait', 'ask', 'link'));
