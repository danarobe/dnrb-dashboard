-- 2026-12-30: 시즌 오프 체크 메뉴(대표 요청) — 시즌 오프 행사 상품으로 고른 옵션과 상품별 할인율
--   season_off_opts  = 고른 옵션 한 줄씩(product_no = 카페24 상품번호, opt = 셀메이트 옵션 이름 그대로 · 옵션이 없는 상품은 빈 글자).
--   season_off_rates = 상품마다 할인율(%) 하나. 그 상품에 고른 옵션이 하나도 없게 되면 같이 지운다(나중에 다시 고를 때 낡은 할인율이 되살아나지 않게).
--   둘 다 서버(cafe24-analytics 의 soff_* — 관리자·MD)만 읽고 쓴다.
-- 규칙: 새 표는 RLS를 켜고(enable row level security) anon·authenticated 권한을 회수한다. begin/commit 은 적지 않는다(파일 하나가 한 묶음으로 적용됨).
create table if not exists public.season_off_opts (
  product_no integer not null check (product_no > 0),
  opt        text    not null default '' check (char_length(opt) <= 200),
  by_name    text,
  created_at timestamptz not null default now(),
  primary key (product_no, opt)
);
alter table public.season_off_opts enable row level security;
revoke all on public.season_off_opts from public, anon, authenticated;
comment on table public.season_off_opts is '시즌 오프 행사 상품으로 고른 옵션(2026-12-30) — 카페24 상품번호 + 셀메이트 옵션 이름';

create table if not exists public.season_off_rates (
  product_no integer primary key check (product_no > 0),
  pct        numeric(4,1) not null check (pct > 0 and pct < 100),
  by_name    text,
  updated_at timestamptz not null default now()
);
alter table public.season_off_rates enable row level security;
revoke all on public.season_off_rates from public, anon, authenticated;
comment on table public.season_off_rates is '시즌 오프 상품별 할인율 %(2026-12-30) — 고른 옵션이 없어지면 같이 지움';

-- 한 상품의 옵션 여러 개를 한 번에 고르기/풀기(전부 되거나 전부 안 되거나). 풀어서 고른 옵션이 하나도 안 남으면 할인율도 지운다.
create or replace function public.season_off_set(p_product_no integer, p_opts text[], p_on boolean, p_by_name text)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare v_left integer; v_rate_gone boolean := false;
begin perform pg_advisory_xact_lock(hashtext('season_off'), p_product_no);
  if p_on then
    insert into public.season_off_opts (product_no, opt, by_name)
      select p_product_no, o, p_by_name from (select distinct unnest(p_opts) o) t
      on conflict (product_no, opt) do nothing;
  else
    delete from public.season_off_opts where product_no = p_product_no and opt = any(p_opts);
  end if;
  select count(*) into v_left from public.season_off_opts where product_no = p_product_no;
  if v_left = 0 then
    delete from public.season_off_rates where product_no = p_product_no;
    v_rate_gone := found;
  end if;
  return jsonb_build_object(
    'opts', coalesce((select jsonb_agg(to_jsonb(o) order by o.opt) from public.season_off_opts o where o.product_no = p_product_no), '[]'::jsonb),
    'rate', (select to_jsonb(r) from public.season_off_rates r where r.product_no = p_product_no),
    'rate_gone', v_rate_gone);
end;
$$;
revoke all on function public.season_off_set(integer, text[], boolean, text) from public, anon, authenticated;
grant execute on function public.season_off_set(integer, text[], boolean, text) to service_role;

-- 할인율 적기/지우기 — 고른 옵션이 있는 상품에만 적을 수 있다(없으면 err).
create or replace function public.season_off_rate(p_product_no integer, p_pct numeric, p_by_name text)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
begin perform pg_advisory_xact_lock(hashtext('season_off'), p_product_no);
  if p_pct is null then
    delete from public.season_off_rates where product_no = p_product_no;
    return jsonb_build_object('rate', null);
  end if;
  if not exists (select 1 from public.season_off_opts where product_no = p_product_no) then return jsonb_build_object('err', 'nosel'); end if;
  insert into public.season_off_rates (product_no, pct, by_name, updated_at) values (p_product_no, p_pct, p_by_name, now())
    on conflict (product_no) do update set pct = excluded.pct, by_name = excluded.by_name, updated_at = now();
  return jsonb_build_object('rate', (select to_jsonb(r) from public.season_off_rates r where r.product_no = p_product_no));
end;
$$;
revoke all on function public.season_off_rate(integer, numeric, text) from public, anon, authenticated;
grant execute on function public.season_off_rate(integer, numeric, text) to service_role;
