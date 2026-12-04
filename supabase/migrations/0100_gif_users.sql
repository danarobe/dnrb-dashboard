-- GIF 메이커 사용 허용 목록 (2026-12-04 사용자 요청: "CS팀 직원 한 명에게도 GIF 메이커 메뉴가 보이고 쓸 수 있게").
--   GIF 메이커는 관리자·MD/컨텐츠가 항상 쓰고, 그 밖의 직원(CS팀·물류팀)은 이 목록에 있을 때만 메뉴가 보이고 쓸 수 있다
--   (인사 명부 › 권한·보안의 이름 칩). 워크스페이스 역할은 그대로 둔다.
--   서버 gif 함수가 이 목록으로 통과시키고(진짜 차단), 화면은 db 프록시로 본인 행만 읽어 메뉴를 보여 준다
--   (관리자 전체 읽기·쓰기, 그 외는 본인 행 읽기만 — npm_users·hire_users 와 같은 규칙).
--   공유 프로젝트를 보거나 고치는 권한은 예전 그대로 gif_perms(읽기/쓰기)가 따로 정한다.
create table if not exists gif_users (
  user_id    text primary key references app_users(id) on delete cascade,
  added_by   text,
  created_at timestamptz not null default now()
);
alter table gif_users enable row level security;
revoke all on gif_users from anon, authenticated;

-- 퇴사·삭제 시 권한 부여 해제에 이 표를 더한다
create or replace function wm_sync_login_blocked() returns trigger language plpgsql security definer set search_path = public as $$
declare
  ids text[] := '{}';
  uid text;
begin
  if tg_op <> 'INSERT' and old.app_user_id is not null then ids := ids || old.app_user_id; end if;
  if tg_op <> 'DELETE' and new.app_user_id is not null then ids := ids || new.app_user_id; end if;
  foreach uid in array ids loop
    update app_users u set login_blocked = (
      exists (select 1 from wm_employees e where e.app_user_id = u.id and e.active = false)
      and not exists (select 1 from wm_employees e where e.app_user_id = u.id and e.active = true))
    where u.id = uid;
    if exists (select 1 from app_users u where u.id = uid and u.login_blocked and u.role <> 'admin') then
      delete from cxl_users where user_id = uid;
      delete from agent_users where user_id = uid;
      delete from ad_dashboard_users where user_id = uid;
      delete from purchase_managers where user_id = uid;
      delete from hire_users where user_id = uid;
      delete from alba_leave_approvers where user_id = uid;
      delete from npm_users where user_id = uid;
      delete from gif_users where user_id = uid;
    end if;
  end loop;
  return null;
end $$;
