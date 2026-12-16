-- 2026-12-16: 오늘출발 자동화(대표 요청 — 셀메이트 가용재고 7개 이상 상품을 '오늘출발' 분류에 넣고 요약설명에 당일 출고 옵션을 적음, 미만이면 빼고 지움, 최근 7일 주문수량 순 배치).
--   today_config: 설정(k='rule' → min_qty 기준 수량, excluded 제외 상품번호, links 셀메이트 상품 직접 연결)
--   today_runs  : 실행·되돌리기 기록(상품별 바뀌기 전 요약설명·분류 소속, 바뀌기 전 순서, 진행 상황, 끝난 뒤 다시 읽은 확인 결과)
create table if not exists public.today_config (
  k       text primary key,
  v       jsonb not null default '{}'::jsonb,
  at      timestamptz not null default now(),
  by_name text
);
create table if not exists public.today_runs (
  id           bigserial primary key,
  kind         text not null check (kind in ('apply', 'revert')),
  by_id        text,
  by_name      text,
  at           timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  done_at      timestamptz,
  status       text not null default 'running' check (status in ('running', 'done', 'failed')),
  file_name    text,
  file_at      timestamptz,
  min_qty      integer,
  ops          jsonb not null default '[]'::jsonb,   -- [{no, name, member, sentence, before, after, set_text, snap}] 카페24로 보낼 것
  before_order jsonb not null default '[]'::jsonb,   -- 바뀌기 전 오늘출발 목록(상품번호, 화면 순서)
  sales        jsonb not null default '{}'::jsonb,   -- 최근 7일 주문수량·주문 건수 {상품번호: [수량, 건수]}
  sort_target  jsonb,                                -- 보낼 순서(상품 넣고 빼기가 끝난 뒤 정함)
  op_done      integer not null default 0,
  sort_done    integer not null default 0,
  ok           boolean,
  checks       jsonb,
  info         jsonb,                                -- 개수·못 맞춘 상품 목록
  note         text
);
create index if not exists today_runs_at on public.today_runs (at desc);
alter table public.today_config enable row level security;
alter table public.today_runs enable row level security;
revoke all on table public.today_config, public.today_runs from anon, authenticated;
revoke all on sequence public.today_runs_id_seq from anon, authenticated;
insert into public.today_config (k, v, by_name) values ('rule', '{"min_qty":7,"excluded":[],"links":{}}'::jsonb, '처음 값')
on conflict (k) do nothing;
