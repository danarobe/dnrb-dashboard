-- 2026-12-17: 카테고리별 진열 — 분류마다 특정 상품을 특정 순위에 고정(대표 요청).
--   진열 적용(미리보기)을 할 때마다 규칙 순서를 만든 뒤, 고정한 상품을 그 순위 자리에 끼워 넣는다. 고정 풀기 전까지 계속 유지.
--   품절·판매 안 함이 된 상품은 카페24가 뒤로 보내므로 그동안은 고정이 쉬고(화면에 표시), 다시 판매되면 자리로 돌아간다.
-- 규칙: 새 표는 RLS를 켜고(enable row level security) anon·authenticated 권한을 회수한다. begin/commit 은 적지 않는다(파일 하나가 한 묶음으로 적용됨).

create table if not exists public.catsort_pins (
  category_no  integer not null,
  product_no   integer not null,
  position     integer not null check (position between 1 and 1000),
  product_name text,
  by_name      text,
  at           timestamptz not null default now(),
  primary key (category_no, product_no),
  unique (category_no, position)
);
alter table public.catsort_pins enable row level security;
revoke all on table public.catsort_pins from anon, authenticated;
