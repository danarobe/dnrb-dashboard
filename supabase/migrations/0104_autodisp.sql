-- 자동 진열 (2026-12-08 대표 요청서 '자동진열-버튼-요청서'): 카페24 '상품 자동 진열'(계정 전체 30개 한도)에 못 넣은 분류의
--   추천상품 영역(display_group=2, 한국몰)을 워크스페이스 버튼으로 '최근 7일 주문 수 상위 10개'로 바꾼다.
--   쓰기는 cafe24-product 함수(상품 등록 전용 앱)의 c24pRecWrite 하나 — 일반상품 목록·신상품 영역·진열방식·다른 몰은 건드리지 않는다.
-- autodisp_config: 설정값(k='rule' → 제외 분류 번호·상품 수·집계 일수, k='add_order' → 넣는 순서, k='lock:분류번호' → 실행 중 잠금)
-- autodisp_runs  : 실행 기록(분류·시각·사람·바뀌기 전 목록·예정 목록·실행 뒤 다시 읽은 목록·확인 결과)
create table if not exists public.autodisp_config (
  k       text primary key,
  v       jsonb not null default '{}'::jsonb,
  at      timestamptz not null default now(),
  by_name text
);
create table if not exists public.autodisp_runs (
  id            bigserial primary key,
  category_no   integer not null,
  category_name text,
  kind          text not null check (kind in ('run', 'revert')),
  by_id         text,
  by_name       text,
  at            timestamptz not null default now(),
  period_start  date,
  period_end    date,
  before_list   jsonb not null default '[]'::jsonb,   -- [{no, name}] 바뀌기 전 추천상품(순서대로)
  planned       jsonb not null default '[]'::jsonb,   -- [{no, name, orders}] 넣으려던 목록
  after_list    jsonb not null default '[]'::jsonb,   -- [{no, name}] 실행 뒤 서버가 카페24에서 다시 읽은 목록
  ok            boolean not null default false,
  checks        jsonb,
  note          text
);
create index if not exists autodisp_runs_cat_at on public.autodisp_runs (category_no, at desc);
alter table public.autodisp_config enable row level security;
alter table public.autodisp_runs enable row level security;
revoke all on table public.autodisp_config, public.autodisp_runs from anon, authenticated;
revoke all on sequence public.autodisp_runs_id_seq from anon, authenticated;

-- 제외 분류 = 카페24 자동 진열이 켜진 분류(요청서 19곳 + 2026-12-08 카페24 자동 진열 목록에서 확인한 오늘출발 64·MADE 76).
--   실행 때 서버가 카페24 자동 진열 목록을 다시 읽어 한 번 더 막으므로, 이 목록은 그 밖에 손으로 막아 둘 분류를 적는 곳이기도 하다.
insert into public.autodisp_config (k, v, by_name) values
  ('rule', '{"excluded":[24,30,31,25,52,55,58,26,56,57,32,92,117,118,119,121,122,123,124,64,76],"count":10,"days":7}'::jsonb, '처음 값')
on conflict (k) do nothing;
