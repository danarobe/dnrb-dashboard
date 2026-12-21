-- 불량 반송 기록 — 기존 수량은 '반송'이 아니라 '불량' (2026-12-21 대표 요청 "기존 수량을 반송에 기입하지 말고, 불량에 기입해줘")
--   ① 반송 수량(qty)을 비워 둘 수 있게: null = 반송 수량 아직 안 적음(0 = 반송 안 함과 다름 — 짐작해 0으로 채우지 않는다).
--   ② 반송일 2026-12-04 이후 기록 가운데 불량 수량이 비어 있는 줄(화면이 새로 바뀌기 전에 적은 줄) = 그 수량을 불량 수량으로 옮기고 반송 수량은 비움.
--      그 전 기록(화면에 안 보이는 줄)은 그대로 둔다. 새 화면으로 이미 불량 수량을 적은 줄은 건드리지 않는다(defect_qty is null 조건).
alter table public.cn_defects alter column qty drop not null;
alter table public.cn_defects drop constraint if exists cn_defects_qty_check;
alter table public.cn_defects add constraint cn_defects_qty_check check (
  (qty is null or (qty >= 0 and qty <= 100000))
  and (defect_qty is null or (defect_qty >= 1 and defect_qty <= 100000 and (qty is null or qty <= defect_qty)))
  and (defect_qty is not null or coalesce(qty, 0) > 0)
);
update public.cn_defects set defect_qty = qty, qty = null
 where found_on >= date '2026-12-04' and defect_qty is null and qty is not null;
comment on column public.cn_defects.qty is '반송 수량(중국으로 반송한 수량, 0 = 반송 안 함, null = 아직 안 적음)';
