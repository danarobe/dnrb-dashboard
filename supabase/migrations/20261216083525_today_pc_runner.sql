-- 2026-12-16: 오늘출발 자동화를 대표 맥 없이 직원 PC에서 직접(대표 요청).
--   runner  : 'pc' = 직원 PC의 연결 프로그램이 셀메이트 일을 함(서버 today_pc_* 가 적음), null = 대표 맥
--   beat_at : PC 쪽 생존 신호 — 3분 넘게 없으면 창을 닫은 것으로 보고 다음 실행 때 '실패'로 정리
alter table public.automation_runs
  add column if not exists runner text check (runner in ('pc')),
  add column if not exists beat_at timestamptz;
