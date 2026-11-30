-- 상품 관리 메뉴 보기 허용 목록 (2026-11-30 사용자 요청: "CS팀 직원 한 명도 상품 관리 메뉴를 볼 수 있게").
--   워크스페이스의 '상품 관리' 메뉴(상품 관리 시스템으로 넘어가는 링크)는 관리자·MD/컨텐츠·물류팀에게 늘 보이고,
--   그 밖의 직원(CS팀)은 이 목록에 있을 때만 보인다(인사 명부 › 권한·보안의 이름 칩).
--   이 표는 메뉴를 보여 줄지만 정한다 — 상품 관리 시스템에서 무엇을 할 수 있는지는 그 시스템의 사용자 관리(역할)가 정한다.
--   (CS팀 계정은 상품 관리 시스템에 계정이 미리 있어야 넘어가진다 — 자동으로 만들어 주지 않음.)
--   화면은 db 프록시로 읽는다(관리자 전체 읽기·쓰기, 그 외는 본인 행 읽기만 — hire_users와 같은 규칙).
create table if not exists npm_users (
  user_id    text primary key,
  added_by   text,
  created_at timestamptz not null default now()
);
alter table npm_users enable row level security;
revoke all on npm_users from anon, authenticated;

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
    end if;
  end loop;
  return null;
end $$;
