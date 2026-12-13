-- 2026-12-13: 중국 사입/제작 관리 › 입고 검수 — '추후 체크'(엑셀 수량과 실입고가 다르고 아직 정리 안 한 옵션을 모아 잊지 않게).
-- 확인 중 메모(관리자·MD·물류팀이 적음, 검수 완료한 입고에도). 해결은 기존 차이 정리(gap_*) — 옵션 바뀜 인정도 gap_closed에 기록.
alter table public.cn_lines add column if not exists chk_note text check (chk_note is null or char_length(chk_note) <= 300);
alter table public.cn_lines add column if not exists chk_by_name text;
alter table public.cn_lines add column if not exists chk_at timestamptz;
