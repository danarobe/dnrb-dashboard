-- 중국 사입/제작 관리 › 불량 반송 기록 — '불량 수량'과 '반송 수량'을 따로 (2026-12-21 대표 요청)
--   "불량 수량·반송 수량을 기입해서 불량률·반송률·불량 중 살린 상품의 비율을 알 수 있게"
--   qty        = 반송 수량(예전 그대로). 이제 0도 됨 — 불량이 났지만 모두 살려서 반송 안 한 경우.
--   defect_qty = 불량 수량(새 칸). 예전 줄은 비어 있음(null = 아직 안 적음 — 반송 수량으로 짐작해 채우지 않는다).
--   불량 수량을 적었으면 반송 수량은 그보다 클 수 없다. 불량 수량이 비어 있으면 반송 수량은 1 이상(예전 규칙).
alter table public.cn_defects drop constraint if exists cn_defects_qty_check;
alter table public.cn_defects add column if not exists defect_qty integer;
alter table public.cn_defects add constraint cn_defects_qty_check check (
  qty >= 0 and qty <= 100000
  and (defect_qty is null or (defect_qty >= 1 and defect_qty <= 100000 and qty <= defect_qty))
  and (defect_qty is not null or qty > 0)
);
comment on column public.cn_defects.qty is '반송 수량(중국으로 반송한 수량, 0 = 모두 살림)';
comment on column public.cn_defects.defect_qty is '불량 수량(검수에서 불량으로 나온 수량, null = 아직 안 적음). 살린 수량 = defect_qty - qty';
