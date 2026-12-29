-- 2026-12-29: 불량 반송 기록 — 반송 일자·반송 송장 번호·처리 완료(대표 요청)
--   ret_on = 중국으로 반송한 날(직접 적음, 비어 있으면 아직 안 적음) · ret_no = 반송 송장 번호 · handled_at/by = '처리 완료'로 체크한 때와 사람.
--   found_on(예전 화면 글자 '반송일')은 기록할 때 오늘 날짜가 들어가던 칸이라 '기록일'로 부른다 — ret_on 으로 옮겨 채우지 않는다(짐작 금지).
alter table public.cn_defects
  add column if not exists ret_on date,
  add column if not exists ret_no text,
  add column if not exists handled_at timestamptz,
  add column if not exists handled_by_name text;
alter table public.cn_defects drop constraint if exists cn_defects_ret_no_check;
alter table public.cn_defects add constraint cn_defects_ret_no_check check (ret_no is null or char_length(ret_no) between 1 and 60);
comment on column public.cn_defects.found_on is '기록일(적은 날 — 2026-12-29 전 화면 글자는 반송일). 실제 반송한 날은 ret_on';
comment on column public.cn_defects.ret_on is '반송 일자(2026-12-29)';
comment on column public.cn_defects.ret_no is '반송 송장 번호(2026-12-29)';
comment on column public.cn_defects.handled_at is '처리 완료로 체크한 때(2026-12-29) — null = 처리 전';

-- 고른 기록들을 한 번에(하나라도 안 되면 아무것도 안 바뀜). p_set = 바꿀 칸 이름들(ret_on·ret_no·to_done·handled).
--   to_done = 반송 대기 + 상태 미정 수량을 모두 반송 완료로(살림은 그대로). p_expect = 화면이 보여 준 '옮길 수량' — 그 사이 달라졌으면 멈춘다.
create or replace function public.cn_defect_bulk(p_ids bigint[], p_set text[], p_ret_on date, p_ret_no text, p_expect integer, p_handled boolean, p_by_name text)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare v_n integer; v_move integer; v_bad integer; v_rows jsonb;
begin perform 1 from public.cn_defects where id = any(p_ids) order by id for update;
  select count(*), coalesce(sum(defect_qty - saved_qty - done_qty), 0), count(*) filter (where defect_qty is null)
    into v_n, v_move, v_bad from public.cn_defects where id = any(p_ids);
  if v_n <> cardinality(p_ids) then return jsonb_build_object('err', 'notfound'); end if;
  if 'to_done' = any(p_set) and (v_bad > 0 or v_move is distinct from p_expect) then return jsonb_build_object('err', 'stale'); end if;
  with u as (
    update public.cn_defects set
      ret_on = case when 'ret_on' = any(p_set) then p_ret_on else ret_on end,
      ret_no = case when 'ret_no' = any(p_set) then p_ret_no else ret_no end,
      done_qty = case when 'to_done' = any(p_set) then defect_qty - saved_qty else done_qty end,
      wait_qty = case when 'to_done' = any(p_set) then 0 else wait_qty end,
      handled_at = case when not 'handled' = any(p_set) then handled_at when p_handled then coalesce(handled_at, now()) else null end,
      handled_by_name = case when not 'handled' = any(p_set) then handled_by_name when p_handled then case when handled_at is null then p_by_name else handled_by_name end else null end
    where id = any(p_ids) returning *
  ) select jsonb_agg(to_jsonb(u)) into v_rows from u;
  return jsonb_build_object('rows', v_rows);
end;
$$;
revoke all on function public.cn_defect_bulk(bigint[], text[], date, text, integer, boolean, text) from public, anon, authenticated;
grant execute on function public.cn_defect_bulk(bigint[], text[], date, text, integer, boolean, text) to service_role;
