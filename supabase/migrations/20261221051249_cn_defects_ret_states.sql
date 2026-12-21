-- 불량 반송 기록 — 불량 수량을 '반송 대기' · '살림' · '반송 완료'로 나눠 적기 (2026-12-21 대표 요청)
--   불량 수량(defect_qty) = 반송 대기(wait_qty) + 살림(saved_qty) + 반송 완료(done_qty) + 상태 미정(나머지 — 저장하지 않고 화면이 계산).
--   세 칸은 0부터(0 = 그 상태 없음). 처음엔 모두 0 = 전부 상태 미정 — 짐작해서 채우지 않는다.
--   예전 '반송 수량'(qty)은 반송일 12/04 전 기록(불량 수량 없는 줄, 화면에 안 보임)에만 남는다. 12/04 이후 줄은 모두 qty 가 비어 있어 옮길 값 없음(확인함).
--   불량 수량이 없는 예전 줄은 세 칸이 모두 0이어야 한다.
alter table public.cn_defects
  add column if not exists wait_qty integer not null default 0,
  add column if not exists saved_qty integer not null default 0,
  add column if not exists done_qty integer not null default 0;
alter table public.cn_defects drop constraint if exists cn_defects_states_check;
alter table public.cn_defects add constraint cn_defects_states_check check (
  wait_qty between 0 and 100000 and saved_qty between 0 and 100000 and done_qty between 0 and 100000
  and (case when defect_qty is null then wait_qty + saved_qty + done_qty = 0
            else wait_qty + saved_qty + done_qty <= defect_qty end)
);
comment on column public.cn_defects.wait_qty is '불량 중 반송 대기 수량(2026-12-21)';
comment on column public.cn_defects.saved_qty is '불량 중 살린 수량(고쳐서·그대로 판매, 2026-12-21)';
comment on column public.cn_defects.done_qty is '불량 중 반송 완료 수량(2026-12-21)';
comment on column public.cn_defects.qty is '예전 반송 수량 — 반송일 2026-12-04 전 기록에만(그 뒤는 wait_qty·saved_qty·done_qty)';
