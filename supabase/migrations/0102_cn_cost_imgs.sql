-- 중국 사입/제작 관리 › 입고 비용 — 물류비 청구서 사진 (2026-12-04 사용자 요청 — "입고 비용도 앞으로 이런 사진을 넣을 수 있게, 각 항목에 자동 할당").
--   입고 건마다 한 장(다시 넣으면 바뀜). 사진은 브라우저에서 긴 변 2200px JPEG로 줄여 data URL로 보낸다(원본은 올리지 않음).
--   서버 함수 cn-invoice(관리자만)만 읽고 쓴다 — 비용 금액이 든 사진이라 입고 비용 탭과 같은 권한.
--   비용 항목 자체는 예전 그대로 cn_shipments.costs(jsonb)에 저장한다(cafe24-analytics cn_ship).
create table if not exists public.cn_cost_imgs (
  shipment_id bigint primary key references public.cn_shipments(id) on delete cascade,
  img         text not null,            -- data:image/jpeg;base64,…
  w           integer,
  h           integer,
  invoice_no  text,                     -- 청구서의 청구번호(읽은 값 — 같은 청구서를 다른 입고에 또 넣었는지 알려 주는 용도)
  by_id       text,
  by_name     text,
  at          timestamptz not null default now()
);
alter table public.cn_cost_imgs enable row level security;   -- 정책 없음 — 서버(cn-invoice)만
revoke all on table public.cn_cost_imgs from anon, authenticated;
