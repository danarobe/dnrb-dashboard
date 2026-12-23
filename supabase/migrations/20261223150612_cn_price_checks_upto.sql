-- 2026-12-24: 중국 사입 단가 승인·오타 확인을 '그때까지 올라온 입고'에만 듣게 — 나중 입고가 또 오르거나 같은 오타로 다시 오면 다시 묻는다(대표 "단가가 올라간 경우는 무조건, 꼭 알아야 해").
--   upto_ship = 확인할 때 그 단가로 들어온 가장 최근 입고 번호. 판정(cafe24-analytics/cnprice.ts)은 입고 번호가 upto_ship 이하인 줄에만 이 확인을 쓴다.
alter table public.cn_price_checks add column if not exists upto_ship bigint;
update public.cn_price_checks c set upto_ship = coalesce((select max(l.shipment_id) from public.cn_lines l where l.sname = c.sname and l.unit_price = c.price), 0) where c.upto_ship is null;
alter table public.cn_price_checks alter column upto_ship set not null;
alter table public.cn_price_checks drop constraint if exists cn_price_checks_pkey;
alter table public.cn_price_checks add primary key (sname, price, upto_ship);
-- 6820: 새 규칙(조금이라도 오르면 승인)이 생기기 전에 이미 쓰고 있던 단가 → '승인'으로 넣어 지금 공급가를 그대로 유지
insert into public.cn_price_checks (sname, price, verdict, by_name, upto_ship)
select l.sname, max(l.unit_price), 'ok', '기존 값 유지', l.shipment_id from public.cn_lines l
where l.sname = '6820' and l.unit_price > 0
  and l.shipment_id = (select max(x.shipment_id) from public.cn_lines x where x.sname = '6820' and x.unit_price > 0)
group by l.sname, l.shipment_id on conflict do nothing;
