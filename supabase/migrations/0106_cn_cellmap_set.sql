-- 2026-12-12: 중국 옵션 ↔ 셀메이트 옵션 짝(cn_products.cell_map) 저장을 한 번에(원자적으로).
-- 예전에는 서버가 cell_map 전체를 읽고 → 한 칸 바꾸고 → 전체를 다시 썼다. 옵션 두 개를 연달아 고르면(또는 두 사람이 동시에)
-- 두 요청이 같은 옛 값을 읽어 나중 것이 앞 것을 지웠다(고른 짝이 '옵션 미연결'로 돌아감).
-- p_key = 저장할 칸, p_opt = 셀메이트 옵션 이름 | '__none' | null(지움 = 자동으로), p_drop = 같은 옵션의 다른 표기 칸(지움).
create or replace function public.cn_cellmap_set(p_sname text, p_key text, p_opt text, p_drop text[])
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v jsonb;
begin
  insert into public.cn_products as p (sname, cell_map)
  values (p_sname, case when p_opt is null then null else jsonb_build_object(p_key, p_opt) end)
  on conflict (sname) do update
    set cell_map = nullif(
      case when p_opt is null
        then (coalesce(p.cell_map, '{}'::jsonb) - coalesce(p_drop, '{}'::text[])) - p_key
        else (coalesce(p.cell_map, '{}'::jsonb) - coalesce(p_drop, '{}'::text[])) || jsonb_build_object(p_key, p_opt)
      end, '{}'::jsonb)
  returning p.cell_map into v;
  if v is not null and (select count(*) from jsonb_object_keys(v)) > 200 then
    raise exception 'too_many_pairs';
  end if;
  return v;
end;
$$;

revoke all on function public.cn_cellmap_set(text, text, text, text[]) from public, anon, authenticated;
grant execute on function public.cn_cellmap_set(text, text, text, text[]) to service_role;
