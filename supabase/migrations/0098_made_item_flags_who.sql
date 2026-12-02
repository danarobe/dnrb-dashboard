-- 중국 사입 / 제작 주문 점검 — '소진 후 품절'·'최소 주문 수량'·'각각/통합'을 누가 마지막으로 적었는지 서버가 기록 (2026-12-02 사용자 요청)
--   · 화면이 보낸 이름·날짜는 믿지 않는다 — db 프록시가 updated_by 를 로그인 계정 이름으로 덮어쓰고, 아래 트리거가 값이 바뀐 칸에만 날짜·이름을 찍는다.
--   · 체크를 풀거나 수량을 지운 것도 '마지막으로 바꾼 사람'으로 남는다(예전에는 풀면 날짜·이름이 지워졌음).
--   · mode_at / mode_by = 각각/통합을 마지막으로 바꾼 날짜·사람(처음 만들어질 때 기본값 '각각'이면 비움).
alter table made_item_flags add column if not exists mode_at timestamptz;
alter table made_item_flags add column if not exists mode_by text;
alter table made_item_flags add column if not exists updated_by text;
alter table made_item_flags drop constraint if exists made_item_flags_who_chk;
alter table made_item_flags add constraint made_item_flags_who_chk check (coalesce(length(mode_by),0) <= 60 and coalesce(length(updated_by),0) <= 60);

create or replace function made_item_flags_stamp() returns trigger language plpgsql set search_path = public as $$
declare who text := nullif(btrim(coalesce(new.updated_by, '')), '');
begin
  if tg_op = 'UPDATE' then
    if new.eol is distinct from old.eol then new.eol_at := now(); new.eol_by := who; else new.eol_at := old.eol_at; new.eol_by := old.eol_by; end if;
    if new.moq is distinct from old.moq then new.moq_at := now(); new.moq_by := who; else new.moq_at := old.moq_at; new.moq_by := old.moq_by; end if;
    if new.moq_mode is distinct from old.moq_mode then new.mode_at := now(); new.mode_by := who; else new.mode_at := old.mode_at; new.mode_by := old.mode_by; end if;
  else
    if new.eol then new.eol_at := now(); new.eol_by := who; else new.eol_at := null; new.eol_by := null; end if;
    if new.moq is not null then new.moq_at := now(); new.moq_by := who; else new.moq_at := null; new.moq_by := null; end if;
    if new.moq_mode <> 'each' then new.mode_at := now(); new.mode_by := who; else new.mode_at := null; new.mode_by := null; end if;
  end if;
  new.updated_at := now();
  return new;
end $$;
revoke all on function made_item_flags_stamp() from public, anon, authenticated;
drop trigger if exists made_item_flags_stamp on made_item_flags;
create trigger made_item_flags_stamp before insert or update on made_item_flags for each row execute function made_item_flags_stamp();
