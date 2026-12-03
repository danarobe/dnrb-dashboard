-- 해외몰 관리 › 상세 번역할 상품 체크 목록 (2026-12-03 사용자 요청 — "번역해야 할 상품들을 체크할 수 있게만")
--   상세 사진 번역은 Claude에게 직접 요청해서 하는 일이라, 워크스페이스에서는 '어느 상품을 번역할지'만 체크해 둔다.
--   picked = 번역해 달라고 체크함 · done = 일문몰·영문몰에 번역된 상세가 등록됨(상세 번역기 등록 기록을 맥이 올림)
create table if not exists public.gmall_detail (
  product_no integer primary key,
  picked boolean not null default false,
  picked_at timestamptz,
  done boolean not null default false,
  done_at timestamptz,
  done_batch text,
  updated_by text,
  updated_at timestamptz not null default now(),
  constraint gmall_detail_len_chk check (coalesce(length(done_batch),0) <= 60 and coalesce(length(updated_by),0) <= 60)
);
alter table public.gmall_detail enable row level security;
revoke all on public.gmall_detail from anon, authenticated;
