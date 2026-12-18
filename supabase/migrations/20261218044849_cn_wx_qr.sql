-- 거래처 위챗 QR 코드(2026-12-18 대표 요청 — 입고 검수에서 위챗 ID가 wxid_로 시작하는 거래처는 ID로 검색이 안 돼 QR로 친구 추가)
--   위챗 ID(cn_products.vendor_wechat 값)마다 한 장 — 같은 거래처의 상품들이 같이 씀. 사진은 화면이 줄인 JPEG data URL
create table if not exists public.cn_wx_qr (
  wechat   text primary key,
  img      text not null,
  w        integer,
  h        integer,
  by_name  text,
  at       timestamptz not null default now()
);
alter table public.cn_wx_qr enable row level security;   -- 정책 없음 — 서버(cafe24-analytics)만
revoke all on public.cn_wx_qr from anon, authenticated;
