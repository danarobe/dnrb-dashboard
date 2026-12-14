-- 2026-12-14: DB 변경 적용 기록 표에 설명을 붙인다(자동 적용 첫 시험 — 표의 내용·동작은 바뀌지 않음).
comment on table supabase_migrations.schema_migrations is 'DB 변경 적용 기록 — tools/db_migrate.mjs 가 쓴다(공동 개발 안전장치 3, 2026-12-14)';
