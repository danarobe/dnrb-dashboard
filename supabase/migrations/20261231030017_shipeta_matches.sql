-- 2026-12-31: 발송예정일 업데이트(#shipeta) › [매칭하기] — 출고예정일 표에 적힌 상품명·옵션과 주문(카페24) 상품명·옵션을 사람이 짝지어 둔 목록(팀 공용).
--   대표 지시: 이름이 다른 상품(셀메이트 상품명 등)은 저절로 맞추지 않고, 사람이 직접 매칭한 것만 쓴다(자동으로 하면 다른 상품이 묶일 수 있음).
--   두 가지 줄: 상품명 매칭(h_opt·c_opt 둘 다 null) / 옵션 매칭(둘 다 값 — 나눈 옵션 값의 JSON 배열 글자, 예 ["블랙","M"]).
--   상품명·옵션 글자만 담는다(손님 정보 없음). 화면은 db 프록시로 읽기·추가·풀기(누가 짝지었는지는 서버가 적음).
-- 규칙: 새 표는 RLS를 켜고(enable row level security) anon·authenticated 권한을 회수한다. begin/commit 은 적지 않는다(파일 하나가 한 묶음으로 적용됨).

create table if not exists public.shipeta_matches (
  id         bigint generated always as identity primary key,
  h_name     text not null,
  h_opt      text,
  c_name     text not null,
  c_opt      text,
  by_id      text,
  by_name    text,
  created_at timestamptz not null default now(),
  constraint shipeta_matches_opt_pair check ((h_opt is null) = (c_opt is null)),
  constraint shipeta_matches_len check (char_length(h_name) between 1 and 300 and char_length(c_name) between 1 and 300
    and char_length(coalesce(h_opt, '')) <= 600 and char_length(coalesce(c_opt, '')) <= 600)
);
-- 같은 짝을 두 번 넣지 못하게(null 옵션은 빈 글자로 보고 견줌 — JSON 배열 글자는 빈 글자가 될 수 없다)
create unique index if not exists shipeta_matches_uq on public.shipeta_matches (h_name, c_name, coalesce(h_opt, ''), coalesce(c_opt, ''));
alter table public.shipeta_matches enable row level security;
revoke all on public.shipeta_matches from public, anon, authenticated;
comment on table public.shipeta_matches is '발송예정일 업데이트 › 직접 매칭 — 출고예정일 표의 상품명·옵션 ↔ 주문(카페24) 상품명·옵션(팀 공용, 손님 정보 없음)';
