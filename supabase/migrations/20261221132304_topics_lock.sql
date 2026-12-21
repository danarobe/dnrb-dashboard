-- 2026-12-21: 보안 점검 — 옛 회의 보드(로그인 없는 별도 앱 meeting-board)의 표 topics 를 공개 키로 읽고 쓰고 지울 수 없게 잠근다(대표 결정 "잠가줘").
--   8월 이후 쓰지 않는 표. 자료(안건 21건)는 지우지 않고 그대로 둔다 — 서버(service_role)로는 계속 읽을 수 있다.
--   워크스페이스의 회의 메뉴는 다른 표(board_topics·ad_meeting_topics)를 써서 영향이 없다. 옛 회의 보드 앱 화면은 이제 목록이 비어 보인다.
drop policy if exists "team full access" on public.topics;
revoke all on public.topics from anon, authenticated, public;
alter publication supabase_realtime drop table public.topics;
