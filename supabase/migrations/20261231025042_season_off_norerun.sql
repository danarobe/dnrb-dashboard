-- 2026-12-31: 시즌 오프 체크 — '재진행 안 함'(대표 요청: 이번 시즌만 진행하고 더 이상 진행하지 않는 상품을 따로 구분)
--   season_off_norerun = 상품(카페24 상품번호)마다 한 줄. 줄이 있으면 '재진행 안 함'. 서버(cafe24-analytics 의 soff_* — 관리자·MD)만 읽고 쓴다.
--   '소진 후 품절'은 새 표를 만들지 않는다 — 주문 점검이 쓰는 made_item_flags 를 시즌 오프 체크도 같이 읽고 써서 두 메뉴가 늘 같은 값을 본다.
-- 규칙: 새 표는 RLS를 켜고(enable row level security) anon·authenticated 권한을 회수한다. begin/commit 은 적지 않는다(파일 하나가 한 묶음으로 적용됨).
create table if not exists public.season_off_norerun (
  product_no integer primary key check (product_no > 0),
  by_name    text check (by_name is null or char_length(by_name) <= 60),
  created_at timestamptz not null default now()
);
alter table public.season_off_norerun enable row level security;
revoke all on public.season_off_norerun from public, anon, authenticated;
comment on table public.season_off_norerun is '시즌 오프 체크 — 재진행 안 함으로 표시한 상품(2026-12-31, 카페24 상품번호)';
