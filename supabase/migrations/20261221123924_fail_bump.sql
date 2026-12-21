-- 2026-12-21: 보안 점검 — 실패 횟수를 한 번에(원자적으로) 올리는 함수.
--   예전에는 서버 함수가 "지금 몇 번인지 읽고 → +1 해서 적는" 두 단계라, 요청을 한꺼번에 여러 개 보내면 모두 같은 숫자를 읽어 잠금 횟수를 넘겨 시도할 수 있었다.
--   fail_bump(열쇠, 기간(ms), 더할 값) → 더한 뒤의 횟수. 마지막 기록이 기간보다 오래됐으면 다시 1부터. 더할 값이 음수면 줄이기만 한다(성공한 로그인 되돌리기).
--   횟수는 api_cache 표에 { n } 으로 둔다(로그인 잠금이 예전부터 쓰던 자리 그대로). 서버 함수(service_role)만 부를 수 있다.
create or replace function public.fail_bump(p_key text, p_window_ms integer, p_delta integer default 1)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare n integer;
begin if p_key is null or length(p_key) = 0 or length(p_key) > 300 or p_window_ms is null or p_window_ms <= 0 or p_delta is null then return null; end if;
  if p_delta <= 0 then
    update api_cache c
       set payload = jsonb_build_object('n', greatest((case when c.payload->>'n' ~ '^[0-9]{1,9}$' then (c.payload->>'n')::integer else 0 end) + p_delta, 0))
     where c.cache_key = p_key
    returning (c.payload->>'n')::integer into n;
    return coalesce(n, 0);
  end if;
  insert into api_cache as c (cache_key, payload, created_at)
  values (p_key, jsonb_build_object('n', p_delta), now())
  on conflict (cache_key) do update
    set payload = jsonb_build_object('n',
          case when c.created_at < now() - make_interval(secs => p_window_ms / 1000.0) then p_delta
               else (case when c.payload->>'n' ~ '^[0-9]{1,9}$' then (c.payload->>'n')::integer else 0 end) + p_delta end),
        created_at = now()
  returning (c.payload->>'n')::integer into n;
  return n;
end
$$;
revoke all on function public.fail_bump(text, integer, integer) from public, anon, authenticated;
grant execute on function public.fail_bump(text, integer, integer) to service_role;
