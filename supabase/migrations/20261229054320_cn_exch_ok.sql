-- 2026-12-29: 오배송 교환분이 도착해도 저절로 '해결된 것'으로 넘어가지 않게(대표 요청) — 사람이 [확인 완료]를 누른 기록을 교환분 줄에 남긴다.
--   exch_ok = {sig, tot, parts, before, n, got, rest, actual, from, by, at} — 누른 때의 숫자 그대로(이력). 수량 계산에는 쓰지 않는다. 입고를 지우면 같이 지워진다.
alter table public.cn_lines add column if not exists exch_ok jsonb;
comment on column public.cn_lines.exch_ok is '오배송 교환분 도착 확인 기록(2026-12-29) — 누른 때의 숫자와 누가·언제. 계산에는 안 씀';
