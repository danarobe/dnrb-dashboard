-- 2026-12-30: 불량 반송 기록 — '처리 완료' 한 칸을 결과 둘로(대표 요청): 교환 완료(바꾼 물건이 들어옴) / 환불·폐기(더 안 들어옴)
--   handled_kind = 'exch'(교환 완료) | 'void'(환불/폐기). handled_at/by 는 그 결과를 표시한 때와 사람(결과를 바꾸면 새로 적힘).
--   그동안 '처리 완료'로 체크한 줄은 교환 완료로 본다(화면 글자를 그렇게 바꿔 달라는 요청).
--   이 칸은 기록만 — 입고 예정 수량은 입고 검수 › 추후 체크 상태(cn_lines.fu_status)로만 바뀐다(두 곳에서 두 번 빠지지 않게).
alter table public.cn_defects add column if not exists handled_kind text;
comment on column public.cn_defects.handled_kind is '반송 결과(2026-12-30) — exch = 교환 완료, void = 환불/폐기, null = 아직';
comment on column public.cn_defects.handled_at is '반송 결과를 표시한 때 — null = 아직(2026-12-29 화면 글자는 처리 완료)';

-- 칸이 하나 늘어서(p_kind) 예전 함수를 지우고 새로 만든다. p_kind 를 안 보내면(배포 사이의 예전 서버) 교환 완료로 본다.
drop function if exists public.cn_defect_bulk(bigint[], text[], date, text, integer, boolean, text);
create function public.cn_defect_bulk(p_ids bigint[], p_set text[], p_ret_on date, p_ret_no text, p_expect integer, p_handled boolean, p_by_name text, p_kind text default null)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare v_n integer; v_move integer; v_bad integer; v_rows jsonb; v_on boolean := coalesce(p_handled, false); v_kind text := coalesce(p_kind, 'exch');
begin perform 1 from public.cn_defects where id = any(p_ids) order by id for update;
  if 'handled' = any(p_set) and v_on and v_kind not in ('exch', 'void') then return jsonb_build_object('err', 'kind'); end if;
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
      handled_at = case when not 'handled' = any(p_set) then handled_at when not v_on then null when handled_at is not null and handled_kind = v_kind then handled_at else now() end,
      handled_by_name = case when not 'handled' = any(p_set) then handled_by_name when not v_on then null when handled_at is not null and handled_kind = v_kind then handled_by_name else p_by_name end,
      handled_kind = case when not 'handled' = any(p_set) then handled_kind when not v_on then null else v_kind end
    where id = any(p_ids) returning *
  ) select jsonb_agg(to_jsonb(u)) into v_rows from u;
  return jsonb_build_object('rows', v_rows);
end;
$$;
revoke all on function public.cn_defect_bulk(bigint[], text[], date, text, integer, boolean, text, text) from public, anon, authenticated;
grant execute on function public.cn_defect_bulk(bigint[], text[], date, text, integer, boolean, text, text) to service_role;

update public.cn_defects set handled_kind = 'exch' where handled_at is not null and handled_kind is null;
alter table public.cn_defects drop constraint if exists cn_defects_handled_kind_check;
alter table public.cn_defects add constraint cn_defects_handled_kind_check
  check ((handled_at is null) = (handled_kind is null) and (handled_kind is null or handled_kind in ('exch', 'void')));
