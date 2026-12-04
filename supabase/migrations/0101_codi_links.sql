-- 코디 상품(카페24 추가구성상품) 연결 전체 목록 (2026-12-04 사용자 요청: "상위 40개 밖 상품에 걸린 코디도 체크되게").
--   카페24는 상품마다 따로 물어야 해서(약 600번) 보고서 때 한 번에 못 읽는다 →
--   밤 23:00~23:56(KST) 8분마다 cafe24-analytics codi_scan 이 진열·판매 중 상품을 100개씩 읽어 여기에 저장,
--   상품 전략 담당 보고서(00:45)의 codi(all_parents=1)가 이 표 + 상위 40개(새로 읽음)를 같이 쓴다.
--   parent_no = 코디 상품을 걸어 둔 상품, children = 걸려 있는 코디 상품 번호들. 진열·판매를 끈 상품은 다음 점검 때 지운다.
create table if not exists codi_links (
  parent_no  integer primary key,
  children   integer[] not null default '{}',
  checked_at timestamptz not null default now()
);
alter table codi_links enable row level security;
revoke all on codi_links from anon, authenticated;
