-- 2026-12-24: 계정을 '삭제'한 때도 상품관리 시스템 계정을 끄기(대표 요청 — 12-23 연동은 퇴사 처리만 따라갔다).
--   지워진 계정은 app_users 에 없어서 맞추기 함수(auth?action=npm_block_sync)가 알 길이 없었다 → 지워진 아이디를 잠깐 적어 두는 표를 둔다.
--   ① 표 npm_block_deleted: 아직 상품관리에 전하지 못한 '지워진 아이디'(이름은 알림 글에만 씀). 전하고 나면 서버 함수가 그 줄을 지운다
--      (쌓이지 않음 — 상품관리가 안 받으면 남아 있다가 10분마다 도는 예약 작업이 다시 전한다).
--   ② 트리거: app_users 에서 줄이 지워진 순간 위 표에 적고 맞추기 함수를 부른다. 적기·부르기 어느 쪽이 실패해도 계정 삭제는 그대로 된다.
--   같은 아이디로 계정을 다시 만들면 서버 함수가 '살아 있는 계정'을 먼저 보고 그 줄을 버린다(끄지 않음).
-- 규칙: begin/commit 은 적지 않는다(plpgsql 의 begin 은 같은 줄에 내용을 붙여 씀).

create table if not exists public.npm_block_deleted (
  id text primary key,
  name text,
  deleted_at timestamptz not null default now()
);
alter table public.npm_block_deleted enable row level security;
revoke all on public.npm_block_deleted from public, anon, authenticated;
comment on table public.npm_block_deleted is '상품관리 시스템에 아직 전하지 못한, 지워진 워크스페이스 계정 아이디(전하면 지워짐)';

create or replace function public.npm_block_deleted_add() returns trigger language plpgsql security definer set search_path = public as $$
begin begin insert into public.npm_block_deleted (id, name) values (old.id, old.name)
      on conflict (id) do update set name = excluded.name, deleted_at = now();
    exception when others then null;
  end;
  begin perform public.agent_call('auth', 'action=npm_block_sync');
    exception when others then null;
  end;
  return null;
end $$;
revoke all on function public.npm_block_deleted_add() from public, anon, authenticated;

drop trigger if exists app_users_npm_block_deleted on public.app_users;
create trigger app_users_npm_block_deleted
  after delete on public.app_users
  for each row
  execute function public.npm_block_deleted_add();
