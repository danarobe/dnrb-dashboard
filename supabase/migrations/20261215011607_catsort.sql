-- 2026-12-15: 카테고리별 진열을 단순한 규칙 + 버튼 적용으로 바꿈(대표 결정 — 점수제·엑셀 대신 '신상 7일 → 최근 7일 판매량 순 → 시즌 제외', API로 일반상품 목록 순서 적용).
--   catsort_config: 설정값(k='rule' → 신상 기간·집계 일수)
--   catsort_runs  : 적용·되돌리기 기록(분류·사람·시각·바뀌기 전 순서·보낸 순서·끝난 뒤 다시 읽은 순서·확인 결과). 큰 분류는 여러 번에 나눠 보내므로 진행 상황(progress)도 여기 둔다.
-- 규칙: 새 표는 RLS를 켜고(enable row level security) anon·authenticated 권한을 회수한다. begin/commit 은 적지 않는다(파일 하나가 한 묶음으로 적용됨).

create table if not exists public.catsort_config (
  k       text primary key,
  v       jsonb not null default '{}'::jsonb,
  at      timestamptz not null default now(),
  by_name text
);
create table if not exists public.catsort_runs (
  id            bigserial primary key,
  category_no   integer not null,
  category_name text,
  kind          text not null check (kind in ('apply', 'revert')),
  by_id         text,
  by_name       text,
  at            timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  done_at       timestamptz,
  period_start  date,
  period_end    date,
  status        text not null default 'running' check (status in ('running', 'done', 'failed')),
  progress      integer not null default 0,
  total         integer not null default 0,
  before_list   jsonb not null default '[]'::jsonb,   -- [{no, name}] 바뀌기 전 일반상품 목록(화면 순서)
  target        jsonb not null default '[]'::jsonb,   -- [{no, name}] 보낼 순서
  after_list    jsonb not null default '[]'::jsonb,   -- [{no, name}] 끝난 뒤 카페24에서 다시 읽은 순서
  aux           jsonb,                                 -- 시작할 때의 추천·신상품 영역과 상품별 정렬 설정(끝나고 그대로인지 비교용)
  ok            boolean,
  checks        jsonb,
  note          text
);
create index if not exists catsort_runs_cat_at on public.catsort_runs (category_no, at desc);
alter table public.catsort_config enable row level security;
alter table public.catsort_runs enable row level security;
revoke all on table public.catsort_config, public.catsort_runs from anon, authenticated;
revoke all on sequence public.catsort_runs_id_seq from anon, authenticated;

insert into public.catsort_config (k, v, by_name) values ('rule', '{"fresh_days":7,"days":7}'::jsonb, '처음 값')
on conflict (k) do nothing;
