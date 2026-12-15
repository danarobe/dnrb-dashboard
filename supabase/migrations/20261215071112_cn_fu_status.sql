-- 2026-12-15: 중국 사입 입고 검수 › 추후 체크 — [정리] 버튼 대신 '상태'(사용자 요청).
--   fu_status: exch_wait 교환대기 · exch_done 교환완료 · add_wait 추가입고대기 · add_done 추가입고완료 · discard 폐기 (null = 아직 안 고름)
--   fu_closed: 상태(교환완료·추가입고완료·폐기)로 닫은 차이 수량 — gap_closed 안에 들어 있는 몫(상태를 되돌릴 때 이만큼 다시 엶)
--   기존 표에 칸만 추가(권한·RLS 변화 없음). 예전 [정리] 기록(gap_closed만 있는 줄)은 그대로.
alter table cn_lines
  add column if not exists fu_status text check (fu_status in ('exch_wait', 'exch_done', 'add_wait', 'add_done', 'discard')),
  add column if not exists fu_closed integer,
  add column if not exists fu_by_name text,
  add column if not exists fu_at timestamptz;
