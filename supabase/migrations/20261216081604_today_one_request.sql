-- 2026-12-16: 오늘출발 자동화를 CS팀도 누를 수 있게(대표 요청) — 여러 사람이 동시에 눌러도 요청이 하나만 들어가게 한다.
--   요청은 서버 cafe24-product today_request 가 넣는다(오래 멈춰 있는 요청은 그때 '실패'로 정리).
create unique index if not exists automation_runs_one_today_ship on public.automation_runs (kind)
  where kind = 'today_ship' and status in ('requested', 'running');
