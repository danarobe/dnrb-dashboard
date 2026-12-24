-- 2026-12-23: 퇴사 처리 → 상품관리 시스템 계정도 자동으로 막기(대표 요청). 상품관리 시스템은 계정을 따로 둬서
--   워크스페이스에서 퇴사 처리해도 저쪽에 로그인해 둔 브라우저는 계속 열렸다. 맞추는 일은 서버 함수 auth?action=npm_block_sync 가 한다
--   (워크스페이스 아이디 전부 + 막힌 아이디를 상품관리에 보냄 — 몇 번을 불러도 결과가 같다). 여기서는 그 함수를 부르는 두 가지를 만든다.
--   ① 트리거: app_users.login_blocked(또는 역할)가 바뀐 순간 한 번 — 근무 관리의 퇴사·재직 처리는 wm_sync_login_blocked 트리거가 이 칸을 바꾼다
--   ② 예약 작업: 10분마다 — ①이 실패했거나(상품관리가 잠깐 안 받음) 계정이 지워진 경우를 맞춘다
--   부르는 길은 기존 agent_call(예약 작업용 호출 함수 — 예약 작업 비밀키를 안에 갖고 있음, anon·authenticated 는 실행 못 함)을 그대로 쓴다.
--   net.http_post 는 요청을 줄 세워 두고 저장이 끝난 뒤 보낸다 → 퇴사 처리 저장을 늦추거나 실패시키지 않는다(오류가 나도 삼킨다).
-- 규칙: 새 표 없음. begin/commit 은 적지 않는다.

create or replace function public.npm_block_notify() returns trigger language plpgsql security definer set search_path = public as $$
begin perform public.agent_call('auth', 'action=npm_block_sync');
  return null;
exception when others then return null;
end $$;
revoke all on function public.npm_block_notify() from public, anon, authenticated;

drop trigger if exists app_users_npm_block on public.app_users;
create trigger app_users_npm_block
  after update of login_blocked, role on public.app_users
  for each row
  when (old.login_blocked is distinct from new.login_blocked or old.role is distinct from new.role)
  execute function public.npm_block_notify();

select cron.schedule('npm-block-sync', '*/10 * * * *', $cron$select public.agent_call('auth','action=npm_block_sync')$cron$);
