-- 2026-12-21: 보안 점검 — 뷰 wm_employees_pub 를 공개 키(anon)로 읽고 고칠 수 있던 것을 막는다.
--   이 뷰는 만든 사람(postgres) 권한으로 돌아 wm_employees 의 RLS를 건너뛰었고, anon·authenticated 에 모든 권한이 남아 있었다.
--   화면·서버 함수 어디에서도 쓰지 않는 뷰라(서버는 service_role 로 wm_employees 를 직접 읽음) 닫아도 동작은 그대로다.
revoke all on public.wm_employees_pub from anon, authenticated, public;
-- 앞으로 누가 다시 권한을 주더라도 밑의 표(wm_employees)의 RLS가 그대로 적용되게 한다.
alter view public.wm_employees_pub set (security_invoker = true);
