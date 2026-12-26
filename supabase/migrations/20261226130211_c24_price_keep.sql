-- 2026-12-26: 카페24에서 지운 상품도 옛 기간 마진율이 나오게, 상품의 판매가·공급가를 적어 두는 표(대표 요청 "저장해 줘").
--   종합 판매 데이터·상품 분석은 판매가·공급가를 카페24 상품의 '지금 값'으로 읽는다 → 상품을 지우면 값이 없어 마진율이 빈칸이었다.
--   서버(cafe24-analytics)가 조회할 때마다 카페24가 준 값을 여기에 적어 두고, 카페24에 없는 상품은 여기 값으로 채운다.
--   supply_price = 카페24 공급가 그대로(중국 사입 단가 × 250원으로 바꾸기 전 값). cn_yuan = 그때 쓰던 중국 사입 단가(위안, 중국 사입 상품만).
--   seen_on = 카페24에서 마지막으로 읽은 날(한국 날짜) — 화면에 'M/D 값'으로 보여 준다.
-- 규칙: 새 표는 RLS를 켜고(enable row level security) anon·authenticated 권한을 회수한다. begin/commit 은 적지 않는다(파일 하나가 한 묶음으로 적용됨).

create table if not exists public.c24_price_keep (
  product_no integer primary key,
  product_name text,
  price numeric not null,
  supply_price numeric not null default 0,
  cn_yuan numeric,
  seen_on date not null,
  updated_at timestamptz not null default now()
);
alter table public.c24_price_keep enable row level security;
revoke all on public.c24_price_keep from public, anon, authenticated;
comment on table public.c24_price_keep is '카페24 상품의 마지막으로 읽은 판매가·공급가(지운 상품의 옛 기간 마진율 계산용 — 서버 함수만 읽고 씀)';
