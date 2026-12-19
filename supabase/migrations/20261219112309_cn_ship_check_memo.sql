-- 입고 검수 '체크 할 것' 메모(2026-12-19 대표 요청 — 입고 엑셀마다 하나, 엑셀 저장 때 맨 위에 크게)
--   지워도 누가·언제는 남긴다(check_memo_at = 동시에 고칠 때 앞사람 글을 덮어쓰지 않게 비교하는 값)
alter table public.cn_shipments
  add column if not exists check_memo         text,
  add column if not exists check_memo_by_name text,
  add column if not exists check_memo_at      timestamptz;
