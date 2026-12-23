-- 2026-12-23: 중국 사입 단가 확인 기록 — 중국 출고 엑셀의 단가 오타가 공급가·마진율에 들어가지 않게(대표 "다른 상품에도 이런 문제가 생기면 절대 안 돼").
--   지난 단가와 10% 넘게 다른 단가는 여기에 'ok'(단가가 정말 바뀜)로 적히기 전까지 계산에 쓰지 않는다(supabase/functions/cafe24-analytics/cnprice.ts).
--   verdict: ok = 맞는 단가 · typo = 엑셀 오타(계속 안 씀, 알림에서만 내림). 품번 × 단가마다 한 줄.
create table if not exists public.cn_price_checks (
  sname    text not null check (char_length(sname) between 1 and 100),
  price    numeric not null check (price > 0),
  verdict  text not null check (verdict in ('ok', 'typo')),
  by_name  text,
  at       timestamptz not null default now(),
  primary key (sname, price)
);
alter table public.cn_price_checks enable row level security;   -- 정책 없음 — 서버(cafe24-analytics)만
revoke all on public.cn_price_checks from anon, authenticated;
-- 26839: 11/15 입고부터 오른 단가가 다음 입고에도 같은 단가로 왔고 지금까지 이 값으로 계산해 왔다 → 가장 최근 입고의 단가를 '맞음'으로 넣어 그대로 유지
insert into public.cn_price_checks (sname, price, verdict, by_name)
select l.sname, max(l.unit_price), 'ok', '기존 값 유지' from public.cn_lines l
where l.sname = '26839' and l.unit_price > 0
  and l.shipment_id = (select s.id from public.cn_shipments s join public.cn_lines x on x.shipment_id = s.id where x.sname = '26839' and x.unit_price > 0 order by s.ship_date desc nulls last, s.id desc limit 1)
group by l.sname on conflict do nothing;
