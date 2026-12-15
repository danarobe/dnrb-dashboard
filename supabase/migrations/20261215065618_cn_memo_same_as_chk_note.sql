-- 2026-12-15: 중국 사입 입고 검수 — 표의 '메모'와 추후 체크의 '확인 메모'를 늘 같은 내용으로(사용자 요청 "확인 메모 고치면 표 메모도 같이 바뀌게").
--   앞으로는 서버가 두 칸을 같이 저장한다. 이 파일은 지금 서로 다른 줄을 한 번 맞춘다:
--   ① 확인 메모가 있는 줄 = 표 메모를 확인 메모(더 나중에 이어 적은 쪽)와 같게  ② 표 메모만 있는 줄 = 확인 메모를 표 메모로.
update cn_lines
   set memo = left(btrim(chk_note), 300)
 where coalesce(btrim(chk_note), '') <> ''
   and coalesce(btrim(memo), '') <> btrim(chk_note);
update cn_lines
   set chk_note = left(btrim(memo), 300)
 where coalesce(btrim(chk_note), '') = ''
   and coalesce(btrim(memo), '') <> '';
