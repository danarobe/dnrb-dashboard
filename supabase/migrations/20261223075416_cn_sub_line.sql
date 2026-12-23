-- 입고 검수 › 추후 체크 '대체 입고(판매)' (2026-12-23 대표 요청): 주문한 색 대신 우리가 파는 다른 색이 와서 그대로 판매하는 경우.
--   덜 온 줄(부모)의 차이를 n만큼 정리하고, 실제로 온 색을 같은 입고에 새 줄로 기입한다.
--   새 줄 = swap_of(부모 줄 번호) · 중국출고 0 · 실입고 n · 정리 −n(그래서 차이 0) · 단가 없음(금액·주문·미송 계산에 두 번 안 들어감).
--   두 줄을 한 번에(부모 줄을 잠그고) 바꾼다 — 한쪽만 저장되거나 두 번 눌러 두 장이 되지 않게.
alter table public.cn_lines add column if not exists swap_of bigint references public.cn_lines(id) on delete cascade;
create index if not exists cn_lines_swap_of_idx on public.cn_lines (swap_of) where swap_of is not null;
comment on column public.cn_lines.swap_of is '대체 입고(판매) 줄 — 대신 온 원래 줄의 번호(2026-12-23). 이 줄의 실입고는 직접 못 고치고 되돌리기만';

create or replace function public.cn_sub_add(p_line bigint, p_color text, p_size text, p_qty integer, p_by text, p_by_name text, p_confirm boolean)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  l public.cn_lines; s public.cn_lines;
  v_base integer; v_left integer; v_price numeric; v_note text;
begin select * into l from public.cn_lines where id = p_line for update;
  if not found then return jsonb_build_object('err', 'notfound'); end if;
  if l.swap_of is not null then return jsonb_build_object('err', 'issub'); end if;
  if l.qty_actual is null then return jsonb_build_object('err', 'nocheck'); end if;
  v_base := coalesce(l.gap_closed, 0) - coalesce(l.fu_closed, 0);   -- 상태(폐기 등)로 닫은 몫은 다시 열고 센다
  v_left := l.qty_sent - v_base - l.qty_actual;
  if p_qty < 1 or p_qty > v_left then return jsonb_build_object('err', 'left', 'left', greatest(v_left, 0)); end if;
  if coalesce(trim(p_color), '') = coalesce(trim(l.color), '')
     and (case when upper(coalesce(trim(p_size), '')) in ('', 'F', 'FREE') then 'FREE' else upper(trim(p_size)) end)
       = (case when upper(coalesce(trim(l.size), '')) in ('', 'F', 'FREE') then 'FREE' else upper(trim(l.size)) end) then
    return jsonb_build_object('err', 'same');
  end if;
  if not exists (select 1 from public.cn_lines x where x.sname = l.sname and x.color is not distinct from p_color and x.size is not distinct from p_size and x.swap_of is null)
     and not exists (select 1 from public.cn_order_lines x where x.sname = l.sname and x.color is not distinct from p_color and x.size is not distinct from p_size and x.qty > 0) then
    return jsonb_build_object('err', 'option');
  end if;
  select x.unit_price into v_price from public.cn_lines x join public.cn_shipments h on h.id = x.shipment_id
   where x.sname = l.sname and x.color is not distinct from p_color and x.size is not distinct from p_size and x.unit_price > 0
   order by (x.shipment_id = l.shipment_id) desc, h.ship_date desc nulls last, x.id desc limit 1;
  if not coalesce(p_confirm, false) and l.unit_price is not null and v_price is not null and abs(l.unit_price - v_price) >= 0.005 then
    return jsonb_build_object('err', 'price');
  end if;
  v_note := left('대체 입고: ' || concat_ws(' / ', nullif(trim(l.color), ''), nullif(trim(l.size), '')) || ' ' || p_qty || '장 대신 옴', 300);
  insert into public.cn_lines (shipment_id, seq, sname, color, size, qty_sent, qty_actual, checked_by, checked_by_name, checked_at, memo, chk_note, chk_by_name, chk_at, gap_closed, gap_note, gap_by_name, gap_at, swap_of)
  values (l.shipment_id, l.seq, l.sname, p_color, p_size, 0, p_qty, p_by, p_by_name, now(), v_note, v_note, p_by_name, now(), -p_qty, v_note, p_by_name, now(), l.id)
  returning * into s;
  update public.cn_lines set
    gap_closed = nullif(v_base + p_qty, 0),
    fu_status  = case when l.fu_closed is not null or p_qty = v_left then null else fu_status end,
    fu_by_name = case when l.fu_closed is not null or p_qty = v_left then null else fu_by_name end,
    fu_at      = case when l.fu_closed is not null or p_qty = v_left then null else fu_at end,
    fu_closed  = null
  where id = l.id returning * into l;
  return jsonb_build_object('line', to_jsonb(l), 'sub', to_jsonb(s));
end;
$$;

create or replace function public.cn_sub_undo(p_id bigint)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  l public.cn_lines; s public.cn_lines; v_parent bigint; v_reopen integer;
begin select swap_of into v_parent from public.cn_lines where id = p_id;
  if v_parent is null then return jsonb_build_object('err', 'notfound'); end if;
  select * into l from public.cn_lines where id = v_parent for update;   -- 부모 먼저 잠금(더하기와 같은 순서)
  delete from public.cn_lines where id = p_id and swap_of = v_parent returning * into s;
  if not found then return jsonb_build_object('err', 'notfound'); end if;
  v_reopen := coalesce(l.fu_closed, 0);   -- 나머지를 폐기 등으로 닫아 뒀으면 그것도 다시 열어 상태를 다시 고르게(닫힌 상태에 남은 수량이 섞이지 않게)
  update public.cn_lines set
    gap_closed = nullif(coalesce(l.gap_closed, 0) - v_reopen - s.qty_actual, 0),
    fu_status  = case when l.fu_closed is not null then null else fu_status end,
    fu_by_name = case when l.fu_closed is not null then null else fu_by_name end,
    fu_at      = case when l.fu_closed is not null then null else fu_at end,
    fu_closed  = null
  where id = l.id returning * into l;
  return jsonb_build_object('line', to_jsonb(l), 'sub_id', p_id, 'reopened', v_reopen);
end;
$$;

revoke all on function public.cn_sub_add(bigint, text, text, integer, text, text, boolean) from public, anon, authenticated;
revoke all on function public.cn_sub_undo(bigint) from public, anon, authenticated;
grant execute on function public.cn_sub_add(bigint, text, text, integer, text, text, boolean) to service_role;
grant execute on function public.cn_sub_undo(bigint) to service_role;
