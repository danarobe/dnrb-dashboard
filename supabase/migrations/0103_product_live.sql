-- 판매 개시 시점 기록 (2026-12-04 대표: "진열·판매를 한국어 쇼핑몰에 체크한 때부터 7일 = 신상 초기 — 첫 결제일과 다르다").
--   카페24에는 진열·판매를 켠 날짜가 없어 cafe24-analytics live_scan 이 1시간마다(pg_cron live-scan-hourly) 국문몰 진열·판매 중 목록을 읽어 기록한다.
--   live_since = 처음 진열·판매로 보인 시각(null + seeded = 기록을 시작할 때 이미 켜져 있던 상품), resumed = 새로 보였지만 예전에 팔린 적 있는 상품(판매 재개, null = 확인 못 함)
create table if not exists product_live (
  product_no integer primary key,
  live_since timestamptz,
  seeded     boolean not null default false,
  resumed    boolean,
  live       boolean not null default true,
  first_seen timestamptz not null default now(),
  last_seen  timestamptz not null default now(),
  off_at     timestamptz,
  reon_at    timestamptz
);
alter table product_live enable row level security;
revoke all on product_live from anon, authenticated;
