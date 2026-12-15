-- 2026-12-15: 중국 사입 입고 검수 — 표의 '메모'를 추후 체크의 '확인 메모'에 그대로(사용자 요청).
--   앞으로는 서버(cn_check)가 표 메모를 저장할 때 확인 메모도 같이 넣는다. 이 파일은 이미 적어 둔 표 메모를
--   확인 메모가 비어 있는 줄에만 한 번 채운다(이미 적힌 확인 메모는 그대로 둠 — 덮어쓰지 않음).
--   누가·언제(chk_by_name·chk_at)는 알 수 없어 비워 둔다. 새 표·권한 변화 없음.
update cn_lines
   set chk_note = left(btrim(memo), 300)
 where coalesce(btrim(chk_note), '') = ''
   and coalesce(btrim(memo), '') <> '';
