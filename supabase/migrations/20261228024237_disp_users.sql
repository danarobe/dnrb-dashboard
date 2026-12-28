-- 2026-12-28: 카테고리별 진열 사용 허용 목록(대표 요청 "CS팀 직원 한 명도 카테고리별 진열 메뉴를 쓸 수 있게").
--   카테고리별 진열은 관리자·MD/컨텐츠가 항상 쓰고, 그 밖의 직원(CS팀·물류팀)은 이 목록에 있을 때만 메뉴가 보이고 MD/컨텐츠와 같은 범위로 쓴다
--   (미리보기·진열 적용·되돌리기·고정·시즌 제외 — 설정 저장과 오늘출발 분류는 예전대로 관리자만). 워크스페이스 역할은 그대로 둔다.
--   서버 cafe24-product 함수가 이 목록으로 통과시키고(진짜 차단), 화면은 db 프록시로 본인 행만 읽어 메뉴를 보여 준다(gif_users 와 같은 규칙).
-- 규칙: 새 표는 RLS를 켜고(enable row level security) anon·authenticated 권한을 회수한다. begin/commit 은 적지 않는다(파일 하나가 한 묶음으로 적용됨).

create table if not exists public.disp_users (
  user_id    text primary key references public.app_users(id) on delete cascade,
  added_by   text,
  created_at timestamptz not null default now()
);
alter table public.disp_users enable row level security;
revoke all on public.disp_users from public, anon, authenticated;
comment on table public.disp_users is '카테고리별 진열 사용 허용 목록(관리자·MD/컨텐츠 밖의 직원) — 서버 cafe24-product 가 이 표로 통과시킨다';

-- 퇴사 처리 때 권한을 지우는 함수에 이 표를 더한다(다른 줄은 그대로 — plpgsql 의 begin 은 같은 줄에 내용을 붙여 씀)
create or replace function public.wm_sync_login_blocked() returns trigger language plpgsql security definer set search_path = public as $$
declare
  ids text[] := '{}';
  uid text;
begin if tg_op <> 'INSERT' and old.app_user_id is not null then ids := ids || old.app_user_id; end if;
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
      delete from disp_users where user_id = uid;
    end if;
  end loop;
  return null;
end $$;
