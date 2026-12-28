// ═══════════════════════════════════════════════
// cafe24-product — 상품 등록 전용 카페24 앱 (2026-11-25 사용자 결정)
//
// 왜 따로인가: 상품 쓰기(mall.write_product)는 삭제·전체 가격 변경까지 되는 넓은 권한이라
//   2026-09-29에 워크스페이스 앱(UzeJXo, cafe24-oauth)에는 넣지 않기로 했다. 상품 관리 시스템의
//   '업로드 대기' 상품을 엑셀 대신 API로 등록하기로 하면서(2026-11-25), 이 권한은
//   **새 전용 앱 하나에만** 주고 그 토큰은 **이 함수 안에서만** 쓴다.
//   - 토큰은 api_tokens provider='cafe24p' (기존 'cafe24'와 다른 앱 → 서로 무효화되지 않음)
//   - 다른 함수는 이 토큰을 읽지 않는다 (tools/check_cafe24_product_writes.sh 가 검사)
//
// 액션
//   POST ?action=start_url     (관리자 로그인) → 카페24 동의 화면 주소 {url} — state는 서명·10분 만료
//   GET  ?code=…&state=…       카페24가 돌아오는 redirect_uri → 토큰 저장 → 워크스페이스로 돌아감
//   GET  ?action=status        (관리자) 연동 상태·권한(scope)·마지막 자동 갱신 · &live=1 이면 실제로 읽어 확인
//   POST ?action=refresh       (x-cron-secret) 매일 자동 갱신 — 2주 안 쓰면 refresh 토큰이 만료되므로
//   GET  ?action=lookups       (관리자·상품관리) 분류·메인 진열 영역·최근 상품의 아이콘/진열/분류 사용 빈도 (읽기만)
//   POST ?action=register      (관리자·상품관리) 상품 관리 시스템 상품 하나를 숨김·판매 안 함으로 등록 — 2단계(2026-11-25)
//   POST ?action=reg_list      (관리자·상품관리) {npm_ids} → 등록 기록
//   POST ?action=forget        (관리자·상품관리) {npm_id, product_name?} → 사람이 카페24에서 지운 상품의 등록 기록을 비워 다시 등록할 수 있게(2026-11-27).
//                              카페24에는 아무것도 보내지 않는다(읽기로 '정말 없어졌는지'만 확인 — 아직 있으면 거부)
//   GET  ?action=compare&product_no=&ref=  (관리자·상품관리) 우리가 만든 상품과 엑셀로 만든 상품의 설정 칸 비교
//   POST ?action=upload_image  (상품관리) {npm_id, data(base64), mime} → 상세 본문용 사진을 카페24에 올리고 주소 — 이 시스템이 만든 상품만
//   POST ?action=set_photos    (상품관리) {npm_id, urls[], thumb(data URI gif)} → 상세설명(사진 순서대로) + 대표이미지(gif, 대표이미지등록) — 3단계(2026-11-25)
//   GET/POST ?action=sort_*    (관리자 + MD/컨텐츠 로그인 — 2026-12-22, 설정 저장은 관리자만) 카테고리별 진열 — 분류 일반상품 목록 순서를 '신상 → 최근 7일 판매량 순'으로(2026-12-15). 내용은 catsort.ts, 쓰기는 아래 c24pSortWrite
//   GET/POST ?action=today_*   (관리자 로그인만) 오늘출발 자동화 — 셀메이트 가용재고 기준으로 '오늘출발' 분류 넣기·빼기 + 요약설명의 당일 출고 문장 + 순서(2026-12-16). 내용은 today.ts, 쓰기는 아래 c24pTodayWrite
//   GET/POST ?action=autod_sub_*  (관리자 로그인만) 중분류 자동 넣기 — 기획 대분류에만 있고 중분류에 없는 상품을 맞는 중분류에 넣고, 대분류에서 빠진 상품은 중분류에서도 뺀다(2026-12-16). 내용은 subcat.ts, 쓰기는 아래 c24pSubWrite
//   상품관리 서버는 x-sync-secret = **전용 비밀키 CAFE24P_SYNC_SECRET**으로 부른다(다른 연동의 NPM_SYNC_SECRET과 따로 — 보안 검토 2026-11-25) — 이 세 액션과 lookups만
//
// 안전장치 (카페24로 값을 보내는 곳은 c24pWrite + 카테고리별 진열의 c24pSortWrite(분류 일반상품 목록·한국몰의 순서 번호만) + 오늘출발의 c24pTodayWrite(요약설명의 당일 출고 문장·오늘출발 분류 소속만) + 자동 진열의 c24pRecWrite(분류 추천상품 영역에 넣기·빼기만) + 중분류 자동 넣기의 c24pSubWrite(정해진 대분류 바로 아래 중분류 소속만) 다섯뿐)
//   ① DELETE는 보내지 않는다 — 허용 목록 WRITE_RULES 에 없음
//   ② 허용 목록 밖의 주소·메서드는 거부
//   ③ 상품을 만들 때는 진열·판매를 항상 'F'(숨김·판매 안 함)로 덮어쓴다
//   ④ 상품번호가 들어가는 쓰기는 **이 시스템이 만든 상품(c24p_registry)** 일 때만 — 기존 상품은 못 건드린다
//   ⑤ 쓰기마다 c24p_log 에 기록 (사진 원본 등 본문은 저장하지 않음)
//
// 필요 secrets: CAFE24_MALL_ID(공용), CAFE24P_CLIENT_ID, CAFE24P_CLIENT_SECRET, CAFE24P_SYNC_SECRET, AUTH_SECRET, CRON_SECRET, DASHBOARD_URL
// ═══════════════════════════════════════════════
import { handleOptions, json, getToken, saveToken, verifyAuthToken, safeEqual } from "../_shared/util.ts";
import { handleAutodisp, runDaily, type AdDeps, type AdExcluded, type AdUser, type RecGuard, type RecRow } from "./autodisp.ts";
import { handleCatsort, type SortCat, type SortDeps, type SortGuard, type SortRow, type SortUser } from "./catsort.ts";
import { handleToday, handleTodayCs, handleTodayPc, TODAY_CS_ACTIONS, TODAY_PC_ACTIONS, type TodayDeps, type TodayGuard, type TodayOp } from "./today.ts";
import { MAX_SUMMARY, stripSentence } from "./todaylogic.ts";
import { handleSubcat, runSubDaily, type SubDeps, type SubGuard, type SubUser } from "./subcat.ts";

const MALL_ID = Deno.env.get("CAFE24_MALL_ID") ?? "";
const CLIENT_ID = Deno.env.get("CAFE24P_CLIENT_ID") ?? "";
const CLIENT_SECRET = Deno.env.get("CAFE24P_CLIENT_SECRET") ?? "";
const PROVIDER = "cafe24p";
// 개발자센터 전용 앱 권한(2026-11-25 사용자가 켬): 상품 읽기·쓰기, 상품분류 읽기, 디자인 읽기 (+앱 기본)
//   ⚠ 여기에 더 넣으려면 개발자센터 앱 권한을 먼저 켜고 저장한 뒤 다시 연동해야 한다(아니면 invalid_scope).
const SCOPE = "mall.read_product,mall.write_product,mall.read_category,mall.read_design";
const API_BASE = `https://${MALL_ID}.cafe24api.com/api/v2`;
// 새 앱은 2026-09-01만 받음(2026-03-01을 보내면 400 — 2026-11-25 실측)
const API_VERSION = "2026-09-01";

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_KEY = (Deno.env.get("SB_SERVICE_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")) ?? "";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── 우리 DB (서비스 키) ──
async function sb(path: string, init: RequestInit = {}): Promise<Response> {
  return await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}
async function stateGet(k: string): Promise<Record<string, unknown> | null> {
  const r = await sb(`c24p_state?k=eq.${encodeURIComponent(k)}&select=v,at`);
  if (!r.ok) return null;
  const row = (await r.json())[0];
  return row ? { ...(row.v ?? {}), at: row.at } : null;
}
async function stateSet(k: string, v: Record<string, unknown>): Promise<void> {
  await sb(`c24p_state?on_conflict=k`, {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ k, v, at: new Date().toISOString() }),
  });
}

// ── state 서명 (연동 시작을 관리자 로그인으로만 열고, 돌아온 요청이 우리가 보낸 것인지 확인) ──
const b64u = (s: string) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
async function hmac(data: string): Promise<string> {
  const secret = Deno.env.get("AUTH_SECRET") ?? "";
  if (!secret) throw new Error("AUTH_SECRET 미설정");
  // 로그인 토큰과 섞이지 않게 파생 키 사용
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret + "|cafe24p-state"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return b64u(String.fromCharCode(...new Uint8Array(sig)));
}
async function makeState(uid: string, name: string): Promise<string> {
  const p = b64u(unescape(encodeURIComponent(JSON.stringify({ uid, name, exp: Date.now() + 10 * 60 * 1000 }))));
  return `${p}.${await hmac(p)}`;
}
async function readState(s: string): Promise<{ uid: string; name: string } | null> {
  const [p, sig] = String(s || "").split(".");
  if (!p || !sig || !safeEqual(sig, await hmac(p))) return null;
  try {
    const o = JSON.parse(decodeURIComponent(escape(unb64u(p))));
    if (!o.exp || o.exp < Date.now()) return null;
    return { uid: String(o.uid), name: String(o.name ?? "") };
  } catch { return null; }
}

function selfUrl(): string {
  // 개발자센터 Redirect URI와 한 글자도 다르면 안 된다 (2026-11-25 등록값)
  return `${SB_URL}/functions/v1/cafe24-product`;
}

function textResponse(msg: string, status = 200): Response {
  // 게이트웨이가 text/html을 text/plain으로 바꾸므로 BOM 붙인 일반 텍스트
  return new Response(`﻿${msg}`, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" } });
}

// ── 토큰 ──
async function tokenRequest(params: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetch(`${API_BASE}/oauth/token`, {
    method: "POST",
    headers: { Authorization: `Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`token ${res.status}: ${String((body as Record<string, unknown>).error_description ?? (body as Record<string, unknown>).error ?? "")}`);
  return body as Record<string, unknown>;
}
async function persist(body: Record<string, unknown>, prevRefresh = ""): Promise<string> {
  const now = Date.now();
  const access = String(body.access_token ?? "");
  await saveToken({
    provider: PROVIDER,
    access_token: access,
    refresh_token: String(body.refresh_token ?? prevRefresh),
    expires_at: body.expires_at ? new Date(String(body.expires_at)).toISOString() : new Date(now + 2 * 3600e3).toISOString(),
    refresh_expires_at: body.refresh_token_expires_at ? new Date(String(body.refresh_token_expires_at)).toISOString() : new Date(now + 14 * 86400e3).toISOString(),
  });
  if (Array.isArray(body.scopes)) await stateSet("scopes", { scopes: body.scopes });
  return access;
}
// force: 401(다른 요청이 먼저 갱신) 복구용 강제 재발급
async function accessToken(force = false): Promise<string> {
  const t = await getToken(PROVIDER);
  if (!t?.refresh_token) throw new Error("상품 등록용 카페24가 연동되지 않았습니다 — 워크스페이스에서 '상품 등록용 연동'을 먼저 해 주세요");
  const exp = t.expires_at ? new Date(t.expires_at).getTime() : 0;
  if (!force && t.access_token && exp - Date.now() > 5 * 60e3) return t.access_token;
  try {
    return await persist(await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token }), t.refresh_token);
  } catch (e) {
    await sleep(1500);   // 동시에 다른 요청이 갱신했으면 그 토큰을 쓴다
    const latest = await getToken(PROVIDER);
    if (latest?.access_token && latest.access_token !== t.access_token) return latest.access_token;
    throw e;
  }
}

// 카페24와의 연결이 응답 전에 끊기는 일이 가끔 있다(2026-11-27 실제 사례: 사진 8장 올린 직후 상세설명 PUT).
//   화면에는 내부 주소가 섞인 원문 대신 쉬운 문구만 보낸다.
const NET_MSG = "카페24 연결이 끊겼어요 — 잠시 뒤 다시 눌러 주세요";
const NET_RE = /error sending request|connection (closed|reset|refused)|tcp connect|dns error|timed out|unexpected eof/i;
function userMsg(e: unknown): string {
  const m = (e as Error)?.message ?? String(e);
  return NET_RE.test(m) ? "연결이 끊겼어요 — 잠시 뒤 다시 눌러 주세요" : m;
}

// ── 카페24 읽기 (429·401·연결 끊김 재시도) ──
async function c24Get(path: string): Promise<Record<string, unknown>> {
  let tok = await accessToken();
  let net = 0;
  for (let i = 0; i < 6; i++) {
    let res: Response;
    try { res = await fetch(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", "X-Cafe24-Api-Version": API_VERSION } }); }
    catch { if (net++ < 3) { await sleep(700 * net); i--; continue; } throw new Error(NET_MSG); }   // 읽기는 다시 해도 안전
    if (res.status === 401 && i === 0) { tok = await accessToken(true); continue; }
    if (res.status === 429) { await sleep(Number(res.headers.get("Retry-After")) * 1000 || 1000 * 2 ** i); continue; }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`카페24 ${res.status}: ${JSON.stringify((body as Record<string, unknown>).error ?? body).slice(0, 300)}`);
    return body as Record<string, unknown>;
  }
  throw new Error("카페24 요청 한도 — 잠시 후 다시 시도하세요");
}

// ── 카페24 쓰기: 이 함수 하나만 값을 보낸다 ──
//   kind: create = 상품 만들기(진열·판매 F 강제) / own = 주소의 상품번호가 우리 등록 상품이어야 함
//         own_body = 본문의 product_no(들)가 우리 등록 상품이어야 함 / file = 상품과 무관한 본문 사진 업로드
const WRITE_RULES: { method: "POST" | "PUT"; re: RegExp; kind: "create" | "own" | "own_body" | "file" }[] = [
  { method: "POST", re: /^\/admin\/products$/, kind: "create" },
  { method: "PUT", re: /^\/admin\/products\/(\d+)$/, kind: "own" },
  { method: "POST", re: /^\/admin\/products\/(\d+)\/options$/, kind: "own" },
  { method: "PUT", re: /^\/admin\/products\/(\d+)\/variants$/, kind: "own" },
  { method: "POST", re: /^\/admin\/products\/(\d+)\/images$/, kind: "own" },
  { method: "POST", re: /^\/admin\/products\/(\d+)\/additionalimages$/, kind: "own" },
  { method: "POST", re: /^\/admin\/products\/(\d+)\/icons$/, kind: "own" },
  { method: "PUT", re: /^\/admin\/products\/(\d+)\/icons$/, kind: "own" },
  { method: "POST", re: /^\/admin\/categories\/(\d+)\/products$/, kind: "own_body" },
  { method: "POST", re: /^\/admin\/mains\/(\d+)\/products$/, kind: "own_body" },
  { method: "POST", re: /^\/admin\/products\/images$/, kind: "file" },
];

async function isOurProduct(nos: number[]): Promise<boolean> {
  const list = [...new Set(nos.filter((n) => Number.isInteger(n) && n > 0))];
  if (!list.length || list.length !== nos.length) return false;
  const r = await sb(`c24p_registry?product_no=in.(${list.join(",")})&select=product_no`);
  if (!r.ok) return false;
  return (await r.json()).length === list.length;
}

async function writeLog(row: Record<string, unknown>): Promise<void> {
  try { await sb(`c24p_log`, { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(row) }); } catch { /* 기록 실패는 쓰기 결과를 바꾸지 않음 */ }
}

async function c24pWrite(method: "POST" | "PUT", path: string, body: Record<string, unknown>, who: { name: string; npm_id?: string }): Promise<Record<string, unknown>> {
  const rule = WRITE_RULES.find((r) => r.method === method && r.re.test(path));
  if (!rule) throw new Error(`허용되지 않은 카페24 쓰기: ${method} ${path}`);
  const req = (body.request ?? body.requests) as unknown;
  if (rule.kind === "create") {
    if (!req || typeof req !== "object" || Array.isArray(req)) throw new Error("상품 만들기 본문 형식 오류");
    const r = req as Record<string, unknown>;
    r.display = "F"; r.selling = "F";   // ③ 숨김·판매 안 함 고정 (2026-11-25)
  } else if (rule.kind === "own") {
    const no = Number(path.match(rule.re)?.[1]);
    if (!(await isOurProduct([no]))) throw new Error(`이 시스템이 등록한 상품이 아니라 바꿀 수 없습니다 (상품번호 ${no})`);
  } else if (rule.kind === "own_body") {
    const r = (req ?? {}) as Record<string, unknown>;
    const raw = r.product_no;
    const nos = (Array.isArray(raw) ? raw : [raw]).map((n) => Number(n));
    if (!(await isOurProduct(nos))) throw new Error("이 시스템이 등록한 상품이 아니라 분류·진열을 바꿀 수 없습니다");
  }
  let tok = await accessToken();
  let last: Response | null = null;
  // 연결이 끊겼을 때 다시 보내도 되는 쓰기만 자동으로 다시 시도한다: PUT(같은 값 덮어쓰기)·사진 올리기(…/images).
  //   상품 만들기·옵션 추가는 다시 보내면 두 번 만들어질 수 있어 다시 시도하지 않는다.
  const retryNet = method === "PUT" || /\/images$/.test(path);
  let net = 0;
  for (let i = 0; i < 6; i++) {
    try {
      last = await fetch(`${API_BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", "X-Cafe24-Api-Version": API_VERSION },
        body: JSON.stringify(body),
      });
    } catch {
      if (retryNet && net++ < 3) { await sleep(1000 * net); i--; continue; }
      await writeLog({ by_name: who.name, npm_id: who.npm_id ?? null, method, path, status: 0, ok: false, note: `연결 끊김(응답 없음) — ${retryNet ? "3번 다시 시도했지만 실패" : "다시 시도 안 함(두 번 만들기 방지)"}` });
      throw new Error(rule.kind === "create"
        ? "카페24 연결이 끊겨 상품이 만들어졌는지 알 수 없어요 — 카페24 상품 목록을 확인한 뒤 다시 눌러 주세요(같은 이름 상품이 있으면 새로 만들지 않아요)"
        : NET_MSG);
    }
    if (last.status === 401 && i === 0) { tok = await accessToken(true); continue; }
    if (last.status === 429) { await sleep(Number(last.headers.get("Retry-After")) * 1000 || 1000 * 2 ** i); continue; }
    break;
  }
  const res = last!;
  const out = await res.json().catch(() => ({})) as Record<string, unknown>;
  await writeLog({ by_name: who.name, npm_id: who.npm_id ?? null, method, path, status: res.status, ok: res.ok, note: res.ok ? null : JSON.stringify(out.error ?? out).slice(0, 500) });
  if (!res.ok) throw new Error(`카페24 ${res.status}: ${JSON.stringify(out.error ?? out).slice(0, 300)}`);
  return out;
}

// ═══ 카테고리별 진열 — 두 번째 쓰기 통로: 분류 '일반상품 목록'의 진열 순서 번호 바꾸기 (2026-12-15 대표 승인) ═══
//   카페24 공식 문서상 분류 상품 진열 수정은 '상품 쓰기' 권한이라, 워크스페이스 앱(상품 쓰기 없음)이 아니라 이 전용 앱 토큰으로 한다.
//   c24pWrite 와 따로 둔 까닭: 저쪽은 '이 시스템이 만든 상품만'이 규칙이고, 이쪽은 모든 상품이 대상이되 **주소·영역·몰·보내는 칸이 고정**이다.
//   ① 주소는 PUT /admin/categories/{분류}/products 하나, 한 번에 상품 1개
//   ② display_group = 1(일반상품), shop_no = 1(한국몰) 고정, 보내는 칸은 product_no·sequence 둘뿐
//      — 추천상품(2)·신상품(3) 영역, 자동정렬·고정 설정(auto_sort·fixed_sort), 다른 몰에는 값을 보낼 수 없다. 분류에 넣거나 빼지 않는다(POST·DELETE 없음)
//   ③ sortGuard 가 만든 확인 정보가 있어야만 보낸다: 관리자(2026-12-22부터 MD/컨텐츠도 — 오늘출발 분류 64 빼고) · 그 분류의 일반상품 진열방식이 '사용자지정'(U) ·
//      보내는 상품은 그 분류의 일반상품 목록에 이미 있는 것 · 순서 번호는 1 ~ 상품 수 · 3분 안
//   ④ 보낸 것은 c24p_log 에 기록(성공은 모아서 한 번에, 실패는 바로). tools/check_cafe24_product_writes.sh 가 이 모양을 배포 전에 검사한다.
const SORT_GROUP = 1;
const SORT_SHOP = 1;
const SORT_GUARDS = new WeakSet<SortGuard>();
const SORT_LOG: Record<string, unknown>[] = [];
const sortNonce = () => `_=${Date.now()}${Math.floor(Math.random() * 1000)}`;   // 카페24 읽기 저장본 피하기(같은 주소는 몇 분 전 결과가 나옴 — 2026-12-08 실측)
async function sortList(catNo: number, group: 1 | 2 | 3): Promise<SortRow[]> {
  if (!Number.isInteger(catNo) || catNo <= 0 || ![1, 2, 3].includes(group)) throw new Error("분류 번호 오류");
  const b = await c24Get(`/admin/categories/${catNo}/products?shop_no=${SORT_SHOP}&display_group=${group}&limit=1000&${sortNonce()}`);
  const rows = (b.products ?? []) as Record<string, unknown>[];
  if (rows.length >= 1000) throw new Error("상품이 1000개 이상인 분류는 다루지 않아요");
  return rows.map((p) => ({ product_no: Number(p.product_no), sequence_no: Number(p.sequence_no) || 0, auto_sort: p.auto_sort === true, fixed_sort: p.fixed_sort === true, sold_out: p.sold_out === true, not_for_sale: p.not_for_sale === true }));
}
// 분류 정보 + 일반상품 목록의 진열방식(영역별 설정이면 일반상품 것, 아니면 분류 전체 것). ok = 사용자지정(U)
async function sortCat(catNo: number): Promise<SortCat | null> {
  if (!Number.isInteger(catNo) || catNo <= 0) return null;
  let c: Record<string, unknown> | undefined;
  try {
    c = (await c24Get(`/admin/categories/${catNo}?shop_no=${SORT_SHOP}&fields=category_no,category_name,full_category_name,use_display,product_display_scope,product_display_type,normal_product_display_type&${sortNonce()}`)).category as Record<string, unknown> | undefined;
  } catch (e) { if (/카페24 404/.test(String(e))) return null; throw e; }
  if (!c || Number(c.category_no) !== catNo) return null;
  const f = (c.full_category_name ?? {}) as Record<string, unknown>;
  const parts = ["1", "2", "3", "4"].map((k) => String(f[k] ?? "").trim()).filter(Boolean);
  const type = String((c.product_display_scope === "G" ? c.normal_product_display_type : c.product_display_type) ?? "");
  return { no: catNo, name: String(c.category_name ?? "").trim(), full_name: parts.length ? parts.join(" › ") : String(c.category_name ?? "").trim(), use_display: c.use_display === "T", type, ok: type === "U" };
}
const sortRoleOk = (role: string, catNo: number) => role === "admin" || (role === "staff" && catNo !== TODAY_CAT) || (role === "cs-today" && catNo === TODAY_CAT);   // staff = MD/컨텐츠는 카테고리별 진열만(2026-12-22 대표 요청) — 오늘출발 분류(64)는 빼고 · cs-today = CS팀이 자기 PC에서 오늘출발 실행(64번만)
// 이 역할이 이 분류에 적용할 수 없으면 그 까닭(화면에 그대로 보여 줌), 있으면 null — 판정은 sortRoleOk 하나
const sortLock = (role: string, catNo: number): string | null => sortRoleOk(role, catNo) ? null
  : role === "staff" && catNo === TODAY_CAT ? "오늘출발 분류는 오늘출발 자동화가 순서를 정해요. 이 분류는 관리자만 적용할 수 있어요." : "이 분류는 적용할 권한이 없어요.";
async function sortGuard(catNo: number, user: SortUser): Promise<SortGuard> {
  if (!sortRoleOk(user.role, catNo) || user.id === "npm") throw new Error(sortLock(user.role, catNo) ?? "관리자만 적용할 수 있습니다");
  const cat = await sortCat(catNo);
  if (!cat) throw new Error("카페24에 없는 분류예요");
  if (!cat.ok) throw new Error("이 분류는 카페24 진열방식이 '사용자지정'이 아니라서 순서를 바꾸지 않습니다");
  const g1 = await sortList(catNo, SORT_GROUP);
  const g: SortGuard = { catNo, role: user.role, members: new Set(g1.map((p) => p.product_no)), at: Date.now() };
  SORT_GUARDS.add(g);
  return g;
}
async function sortLogFlush(): Promise<void> {
  const rows = SORT_LOG.splice(0, SORT_LOG.length);
  if (!rows.length) return;
  try { await sb(`c24p_log`, { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(rows) }); } catch { /* 기록 실패는 쓰기 결과를 바꾸지 않음 */ }
}
async function c24pSortWrite(catNo: number, productNo: number, sequence: number, guard: SortGuard, who: { name: string }): Promise<void> {
  if (!SORT_GUARDS.has(guard) || guard.catNo !== catNo || !sortRoleOk(guard.role, catNo) || Date.now() - guard.at > 3 * 60e3) throw new Error("허용되지 않은 진열 순서 쓰기(확인 정보 없음)");
  if (!Number.isInteger(catNo) || catNo <= 0 || !Number.isInteger(productNo) || productNo <= 0) throw new Error("허용되지 않은 진열 순서 쓰기(번호)");
  if (!guard.members.has(productNo)) throw new Error(`이 분류의 일반상품 목록에 없는 상품은 순서를 바꾸지 않습니다 (상품번호 ${productNo})`);
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > guard.members.size) throw new Error("허용되지 않은 진열 순서 쓰기(순서 번호)");
  const path = `/admin/categories/${catNo}/products`;
  const payload = JSON.stringify({ shop_no: SORT_SHOP, request: { display_group: SORT_GROUP, product_no: productNo, sequence } });
  let tok = await accessToken();
  let last: Response | null = null;
  for (let i = 0; i < 8; i++) {
    try {
      last = await fetch(`${API_BASE}${path}`, { method: "PUT", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", "X-Cafe24-Api-Version": API_VERSION }, body: payload });
    } catch {
      await writeLog({ by_name: who.name, npm_id: null, method: "PUT", path, status: 0, ok: false, note: `진열 순서 — 연결 끊김(상품 ${productNo} → ${sequence}번째)` });
      throw new Error(NET_MSG);
    }
    if (last.status === 401 && i === 0) { tok = await accessToken(true); continue; }
    if (last.status === 429) { await sleep(Number(last.headers.get("Retry-After")) * 1000 || Math.min(1000 * 2 ** i, 8000)); continue; }
    break;
  }
  const res = last!;
  if (res.ok) { await res.body?.cancel(); SORT_LOG.push({ by_name: who.name, npm_id: null, method: "PUT", path, status: res.status, ok: true, note: `진열 순서 — 상품 ${productNo} → ${sequence}번째` }); return; }
  const out = await res.json().catch(() => ({})) as Record<string, unknown>;
  await writeLog({ by_name: who.name, npm_id: null, method: "PUT", path, status: res.status, ok: false, note: `진열 순서 — 상품 ${productNo} → ${sequence}번째: ` + JSON.stringify(out.error ?? out).slice(0, 400) });
  throw new Error(`카페24 ${res.status}: ${JSON.stringify(out.error ?? out).slice(0, 300)}`);
}
const SORT_DEPS: SortDeps = { get: c24Get, sb, list: sortList, cat: sortCat, lock: sortLock, guard: sortGuard, write: c24pSortWrite, flush: sortLogFlush, sign: (d: string) => hmac("catsort|" + d) };

// ═══ 오늘출발 자동화 — 세 번째 쓰기 통로: 요약설명의 '당일 출고' 문장 + '오늘출발' 분류 소속 (2026-12-16 대표 승인) ═══
//   ① 주소는 PUT /admin/products/{상품} 하나, 한 번에 상품 1개, 한국몰(shop_no 1) 고정
//   ② 보내는 칸은 셋뿐: summary_description · add_category_no · delete_category_no, 분류 번호는 64(오늘출발) 고정 — 가격·이름·진열·판매·다른 분류는 보낼 수 없다
//   ③ 요약설명은 **당일 출고 문장을 뺀 나머지가 보내기 직전 값과 같을 때만**(사람이 적은 다른 문구를 못 바꿈), 250자까지
//   ④ todayGuard 가 만든 확인 정보가 있어야만: 관리자 · 그 계획에 든 상품·내용 그대로 · 3분 안
//   ⑤ 보낸 것은 c24p_log 에 기록. tools/check_cafe24_product_writes.sh ⑧ 이 이 모양을 배포 전에 검사한다.
const TODAY_CAT = 64;
const TODAY_SHOP = 1;
const TODAY_GUARDS = new WeakSet<TodayGuard>();
function todayGuard(ops: TodayOp[], before: Map<number, string>, user: SortUser): TodayGuard {
  if (!sortRoleOk(user.role, TODAY_CAT) || user.id === "npm") throw new Error("관리자만 적용할 수 있습니다");
  const g: TodayGuard = { role: user.role, ops: new Map(ops.map((o) => [o.no, o])), before: new Map(before), at: Date.now() };
  TODAY_GUARDS.add(g);
  return g;
}
async function c24pTodayWrite(op: TodayOp, guard: TodayGuard, who: { name: string }): Promise<void> {
  if (!TODAY_GUARDS.has(guard) || !sortRoleOk(guard.role, TODAY_CAT) || Date.now() - guard.at > 3 * 60e3) throw new Error("허용되지 않은 오늘출발 쓰기(확인 정보 없음)");
  if (!Number.isInteger(op.no) || op.no <= 0 || guard.ops.get(op.no) !== op) throw new Error("허용되지 않은 오늘출발 쓰기(계획에 없는 상품)");
  const before = guard.before.get(op.no);
  if (before === undefined) throw new Error("허용되지 않은 오늘출발 쓰기(지금 값을 모름)");
  const request: { summary_description?: string; add_category_no?: { category_no: number; recommend: "F"; new: "F" }[]; delete_category_no?: number[] } = {};
  if (op.summary !== undefined) {
    if (op.summary.length > MAX_SUMMARY || stripSentence(op.summary).trim() !== stripSentence(before).trim()) throw new Error(`요약설명의 다른 문구까지 바뀌게 돼서 보내지 않았습니다 (상품번호 ${op.no})`);
    request.summary_description = op.summary;
  }
  if (op.member === "add") request.add_category_no = [{ category_no: TODAY_CAT, recommend: "F", new: "F" }];
  if (op.member === "remove") request.delete_category_no = [TODAY_CAT];
  if (!Object.keys(request).length) return;
  const path = `/admin/products/${op.no}`;
  const payload = JSON.stringify({ shop_no: TODAY_SHOP, request });
  const note = `오늘출발 — ${op.member === "add" ? "분류에 넣기 " : op.member === "remove" ? "분류에서 빼기 " : ""}${op.summary !== undefined ? `요약설명 '${before}' → '${op.summary}'` : ""}`.slice(0, 480);
  let tok = await accessToken();
  let last: Response | null = null;
  let net = 0;
  for (let i = 0; i < 8; i++) {
    try {
      last = await fetch(`${API_BASE}${path}`, { method: "PUT", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", "X-Cafe24-Api-Version": API_VERSION }, body: payload });
    } catch {
      if (net++ < 2) { await sleep(1000 * net); i--; continue; }   // 같은 값을 다시 보내는 것이라 안전
      await writeLog({ by_name: who.name, npm_id: null, method: "PUT", path, status: 0, ok: false, note: `연결 끊김 · ${note}`.slice(0, 500) });
      throw new Error(NET_MSG);
    }
    if (last.status === 401 && i === 0) { tok = await accessToken(true); continue; }
    if (last.status === 429) { await sleep(Number(last.headers.get("Retry-After")) * 1000 || Math.min(1000 * 2 ** i, 8000)); continue; }
    break;
  }
  const res = last!;
  if (res.ok) { await res.body?.cancel(); SORT_LOG.push({ by_name: who.name, npm_id: null, method: "PUT", path, status: res.status, ok: true, note }); return; }
  const out = await res.json().catch(() => ({})) as Record<string, unknown>;
  await writeLog({ by_name: who.name, npm_id: null, method: "PUT", path, status: res.status, ok: false, note: `${note} : ${JSON.stringify(out.error ?? out)}`.slice(0, 800) });
  throw new Error(`카페24 ${res.status} (상품번호 ${op.no}): ${JSON.stringify(out.error ?? out).slice(0, 300)}`);
}
// CS팀인지 — 로그인 토큰의 역할은 물류팀도 cs 로 합쳐져 있어 원래 역할을 다시 읽는다(못 읽으면 아님)
async function isCsTeam(u: { id: string; role: string }): Promise<boolean> {
  if (u.role !== "cs") return false;
  const r = await sb(`app_users?id=eq.${encodeURIComponent(u.id)}&select=role`);
  return r.ok && String((await r.json())[0]?.role ?? "") === "cs";
}
// 카테고리별 진열 사용 허용 목록(disp_users, 2026-12-28 대표 요청 — CS팀·물류팀 직원 가운데 목록에 있는 사람만). 못 읽으면 아님
async function dispUserAllowed(u: { id: string; role: string }): Promise<boolean> {
  if (u.role !== "cs") return false;   // 로그인 토큰의 cs = CS팀 + 물류팀
  const r = await sb(`disp_users?user_id=eq.${encodeURIComponent(u.id)}&select=user_id`);
  return r.ok && ((await r.json()) as unknown[]).length > 0;
}
const TODAY_DEPS: TodayDeps = { ...SORT_DEPS, cat64: TODAY_CAT, todayGuard, todayWrite: c24pTodayWrite };

// ═══ 자동 진열 — 네 번째 쓰기 통로: 분류의 '추천상품 영역'(Best Sellers)에 넣기·빼기 (2026-12-08 대표 요청서로 승인 → 12-14 걷어냄 → 2026-12-16 대표 요청으로 되살림 + 매일 자동) ═══
//   카페24 '상품 자동 진열'(계정 전체 30개 한도)에 못 넣은 분류의 추천상품 영역을 '최근 7일 주문 수 상위 10개'로. 내용은 autodisp.ts.
//   ① 주소는 /admin/categories/{분류}/products 두 가지 꼴뿐 — 넣기 POST(상품 1개), 빼기 DELETE(상품 1개)
//   ② display_group = 2(추천상품), shop_no = 1(한국몰) 고정 — 일반상품 목록(1)·신상품 영역(3)·다른 몰에는 값을 보낼 수 없다
//   ③ recGuard 가 만든 확인 정보가 있어야만 보낸다: 관리자(또는 매일 자동 — refresh 의 cron 비밀키 확인 뒤) · 카페24 자동 진열 중인 분류 아님(그때 다시 읽음, 못 읽으면 안 보냄) ·
//      넣는 상품은 그 분류의 일반상품 목록에 이미 있는 것 · 빼는 상품은 지금 추천 영역에 있는 것 · 3분 안
//   ④ 보낼 때마다 c24p_log 에 기록. tools/check_cafe24_product_writes.sh ⑨ 가 이 모양을 배포 전에 검사한다.
//   DELETE 는 이 통로의 '추천 영역에서 빼기' 하나뿐 — 상품도 분류 소속도 지우지 않는다.
const REC_GROUP = 2;
const REC_SHOP = 1;
const REC_GUARDS = new WeakSet<RecGuard>();
async function recList(catNo: number, group: 1 | 2 | 3): Promise<RecRow[]> {
  if (!Number.isInteger(catNo) || catNo <= 0 || ![1, 2, 3].includes(group)) throw new Error("분류 번호 오류");
  const b = await c24Get(`/admin/categories/${catNo}/products?shop_no=${REC_SHOP}&display_group=${group}&limit=1000&${sortNonce()}`);
  const rows = (b.products ?? []) as Record<string, unknown>[];
  if (rows.length >= 1000) throw new Error("상품이 1000개 이상인 분류는 다루지 않아요");
  return rows.map((p) => ({ product_no: Number(p.product_no), sequence_no: Number(p.sequence_no) || 0, auto_sort: p.auto_sort === true, fixed_sort: p.fixed_sort === true, sold_out: p.sold_out === true, not_for_sale: p.not_for_sale === true }));
}
// 막을 분류 = 카페24 자동 진열 목록(분류의 추천상품 영역에 걸린 것)을 지금 읽은 것. 상품 수·집계 일수는 autodisp_config 'rule'
async function adExcluded(): Promise<AdExcluded> {
  const r = await sb(`autodisp_config?k=eq.rule&select=v`);
  if (!r.ok) throw new Error("자동 진열 설정을 읽지 못했어요");
  const v = ((await r.json())[0]?.v ?? {}) as Record<string, unknown>;
  const count = Math.min(20, Math.max(1, Math.round(Number(v.count)) || 10));
  const days = Math.min(30, Math.max(1, Math.round(Number(v.days)) || 7));
  let live: number[] = [], liveError: string | null = null;
  try {
    const b = await c24Get(`/admin/autodisplay?shop_no=${REC_SHOP}&limit=100&${sortNonce()}`);
    live = ((b.autodisplay ?? []) as Record<string, unknown>[])
      .filter((x) => Number(x.display_group) === REC_GROUP && x.use_main !== "T")
      .map((x) => Number(x.category_no)).filter((n) => Number.isInteger(n) && n > 0);
  } catch (e) { liveError = userMsg(e).slice(0, 200); }
  return { live, liveError, count, days };
}
async function recGuard(catNo: number, user: AdUser): Promise<RecGuard> {
  if (user.role !== "admin" || user.id === "npm") throw new Error("관리자만 실행할 수 있습니다");
  if (!Number.isInteger(catNo) || catNo <= 0) throw new Error("분류 번호 오류");
  const ex = await adExcluded();
  if (ex.liveError) throw new Error("카페24 자동 진열 목록을 읽지 못해 실행하지 않았어요");
  if (ex.live.includes(catNo)) throw new Error("카페24 자동 진열 중인 분류라 바꾸지 않습니다");
  const [g1, g2] = await Promise.all([recList(catNo, 1), recList(catNo, REC_GROUP)]);
  const g: RecGuard = { catNo, role: user.role, members: new Set(g1.map((p) => p.product_no)), current: new Set(g2.map((p) => p.product_no)), at: Date.now() };
  REC_GUARDS.add(g);
  return g;
}
async function c24pRecWrite(op: "add" | "remove", catNo: number, productNo: number, guard: RecGuard, who: { name: string }): Promise<void> {
  if (!REC_GUARDS.has(guard) || guard.catNo !== catNo || guard.role !== "admin" || Date.now() - guard.at > 3 * 60e3) throw new Error("허용되지 않은 추천상품 쓰기(확인 정보 없음)");
  if (!Number.isInteger(catNo) || catNo <= 0 || !Number.isInteger(productNo) || productNo <= 0) throw new Error("허용되지 않은 추천상품 쓰기(번호)");
  let path: string, method: "POST" | "DELETE", payload: string | undefined;
  if (op === "add") {
    if (!guard.members.has(productNo)) throw new Error(`이 분류의 일반상품 목록에 없는 상품은 추천 영역에 넣지 않습니다 (상품번호 ${productNo})`);
    path = `/admin/categories/${catNo}/products`; method = "POST";
    payload = JSON.stringify({ shop_no: REC_SHOP, request: { display_group: REC_GROUP, product_no: [productNo] } });
  } else if (op === "remove") {
    if (!guard.current.has(productNo)) throw new Error(`지금 추천 영역에 없는 상품은 빼지 않습니다 (상품번호 ${productNo})`);
    path = `/admin/categories/${catNo}/products/${productNo}?display_group=${REC_GROUP}&shop_no=${REC_SHOP}`; method = "DELETE";
  } else throw new Error("허용되지 않은 추천상품 쓰기(종류)");
  let tok = await accessToken();
  let last: Response | null = null;
  for (let i = 0; i < 6; i++) {
    try {
      last = await fetch(`${API_BASE}${path}`, { method, headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", "X-Cafe24-Api-Version": API_VERSION }, body: payload });
    } catch {
      await writeLog({ by_name: who.name, npm_id: null, method, path, status: 0, ok: false, note: "자동 진열 — 연결 끊김(응답 없음)" });
      throw new Error(NET_MSG);
    }
    if (last.status === 401 && i === 0) { tok = await accessToken(true); continue; }
    if (last.status === 429) { await sleep(Number(last.headers.get("Retry-After")) * 1000 || 1000 * 2 ** i); continue; }
    break;
  }
  const res = last!;
  const out = await res.json().catch(() => ({})) as Record<string, unknown>;
  await writeLog({ by_name: who.name, npm_id: null, method, path, status: res.status, ok: res.ok, note: res.ok ? "자동 진열" : "자동 진열 — " + JSON.stringify(out.error ?? out).slice(0, 460) });
  if (!res.ok) throw new Error(`카페24 ${res.status}: ${JSON.stringify(out.error ?? out).slice(0, 300)}`);
}
const AD_DEPS: AdDeps = { get: c24Get, sb, recList, recGuard, recWrite: c24pRecWrite, excluded: adExcluded };

// ═══ 중분류 자동 넣기 — 다섯 번째 쓰기 통로: 기획 대분류 바로 아래 중분류의 '분류 소속' (2026-12-16 대표 요청서로 승인) ═══
//   대분류에는 있는데 중분류에 없는 상품을 맞는 중분류에 넣고, 대분류에서 빠진 상품은 중분류에서도 뺀다. 무엇을 어디에 넣을지는 subcat.ts.
//   ① 주소는 PUT /admin/products/{상품} 하나, 한 번에 상품 1개, 한국몰(shop_no 1) 고정
//   ② 보내는 칸은 둘뿐: add_category_no · delete_category_no, 분류 번호는 확인 정보의 중분류 하나 — 이름·가격·진열·판매·요약설명·대분류 소속은 보낼 수 없다
//   ③ subGuard 가 만든 확인 정보가 있어야만: 관리자(또는 매일 자동 — refresh 의 cron 비밀키 확인 뒤) · 대분류가 SUB_PARENTS 에 있음 · 그 중분류가 카페24에서 그 대분류 바로 아래임(그때 다시 읽음) · 3분 안
//   ④ 넣기는 '대분류에 있고 그 중분류에 없는 상품'만, 빼기는 '그 중분류에 있고 대분류에 없는 상품'만(둘 다 확인 정보를 만들 때 읽은 목록 기준)
//   ⑤ 보낼 때마다 c24p_log 에 기록. tools/check_cafe24_product_writes.sh ⑩ 이 이 모양을 배포 전에 검사한다.
const SUB_PARENTS = [49, 64, 76, 99, 116];   // 임산부 추천 · 오늘출발 · MADE · SIZE PICK · 연말룩 추천
const SUB_SHOP = 1;
const SUB_GUARDS = new WeakSet<SubGuard>();
async function subGuard(parent: number, sub: number, user: SubUser): Promise<SubGuard> {
  if (user.role !== "admin" || user.id === "npm") throw new Error("관리자만 실행할 수 있습니다");
  if (!SUB_PARENTS.includes(parent) || !Number.isInteger(sub) || sub <= 0 || SUB_PARENTS.includes(sub)) throw new Error("대상이 아닌 분류");
  const c = ((await c24Get(`/admin/categories/${sub}?shop_no=${SUB_SHOP}&${sortNonce()}`)).category ?? {}) as Record<string, unknown>;
  if (Number(c.category_no) !== sub || Number(c.parent_category_no) !== parent) throw new Error("그 대분류 바로 아래 중분류가 아니라 건드리지 않았어요");
  const [p, s] = await Promise.all([recList(parent, 1), recList(sub, 1)]);
  if (!p.length) throw new Error("대분류 상품 목록이 비어 있어 건드리지 않았어요");
  const g: SubGuard = { parent, sub, role: user.role, inParent: new Set(p.map((x) => x.product_no)), inSub: new Set(s.map((x) => x.product_no)), at: Date.now() };
  SUB_GUARDS.add(g);
  return g;
}
async function c24pSubWrite(op: "add" | "remove", productNo: number, guard: SubGuard, who: { name: string }): Promise<void> {
  if (!SUB_GUARDS.has(guard) || !SUB_PARENTS.includes(guard.parent) || guard.role !== "admin" || Date.now() - guard.at > 3 * 60e3) throw new Error("허용되지 않은 중분류 쓰기(확인 정보 없음)");
  if (!Number.isInteger(productNo) || productNo <= 0) throw new Error("허용되지 않은 중분류 쓰기(번호)");
  const request: { add_category_no?: { category_no: number; recommend: "F"; new: "F" }[]; delete_category_no?: number[] } = {};
  if (op === "add") {
    if (!guard.inParent.has(productNo) || guard.inSub.has(productNo)) throw new Error(`대분류에 없거나 이미 그 중분류에 있는 상품은 넣지 않습니다 (상품번호 ${productNo})`);
    request.add_category_no = [{ category_no: guard.sub, recommend: "F", new: "F" }];
  } else if (op === "remove") {
    if (!guard.inSub.has(productNo) || guard.inParent.has(productNo)) throw new Error(`그 중분류에 없거나 대분류에 아직 있는 상품은 빼지 않습니다 (상품번호 ${productNo})`);
    request.delete_category_no = [guard.sub];
  } else throw new Error("허용되지 않은 중분류 쓰기(종류)");
  const path = `/admin/products/${productNo}`;
  const payload = JSON.stringify({ shop_no: SUB_SHOP, request });
  const note = `중분류 자동 넣기 — 대분류 ${guard.parent}의 중분류 ${guard.sub}${op === "add" ? "에 넣기" : "에서 빼기"}`;
  let tok = await accessToken();
  let last: Response | null = null;
  let net = 0;
  for (let i = 0; i < 8; i++) {
    try {
      last = await fetch(`${API_BASE}${path}`, { method: "PUT", headers: { Authorization: `Bearer ${tok}`, "Content-Type": "application/json", "X-Cafe24-Api-Version": API_VERSION }, body: payload });
    } catch {
      if (net++ < 2) { await sleep(1000 * net); i--; continue; }   // 같은 값을 다시 보내는 것이라 안전
      await writeLog({ by_name: who.name, npm_id: null, method: "PUT", path, status: 0, ok: false, note: `연결 끊김 · ${note}` });
      throw new Error(NET_MSG);
    }
    if (last.status === 401 && i === 0) { tok = await accessToken(true); continue; }
    if (last.status === 429) { await sleep(Number(last.headers.get("Retry-After")) * 1000 || Math.min(1000 * 2 ** i, 8000)); continue; }
    break;
  }
  const res = last!;
  const out = await res.json().catch(() => ({})) as Record<string, unknown>;
  await writeLog({ by_name: who.name, npm_id: null, method: "PUT", path, status: res.status, ok: res.ok, note: res.ok ? note : `${note} : ${JSON.stringify(out.error ?? out)}`.slice(0, 500) });
  if (!res.ok) throw new Error(`카페24 ${res.status} (상품번호 ${productNo}): ${JSON.stringify(out.error ?? out).slice(0, 300)}`);
}
const SUB_DEPS: SubDeps = { get: c24Get, sb, list: recList, parents: SUB_PARENTS, guard: subGuard, write: c24pSubWrite };
// 응답을 기다리게 하지 않고 뒤에서 끝까지 돌린다(예약 호출은 몇 초 뒤 끊기므로). 그 기능이 없는 환경이면 그냥 기다린다
async function inBackground(p: Promise<unknown>): Promise<void> {
  const er = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime;
  if (er?.waitUntil) er.waitUntil(p); else await p;
}

// ═══ 3단계: 구글 드라이브 사진 → 상세설명·대표이미지 (2026-11-25) ═══
// 드라이브 읽기는 상품관리 서버가 한다(구글 서비스 계정 키가 그쪽 Vercel에 있음) — 여기는 받은 사진을 카페24에 넣기만.
// 허용 형식(Map — 객체 프로토타입 키로 우회되지 않게, 보안 검토 2026-11-25) + 앞 바이트 + 카페24가 돌려준 확장자
const IMG_MIME = new Map<string, { sig: (b: Uint8Array) => boolean; ext: RegExp }>([
  ["image/jpeg", { sig: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff, ext: /\.jpe?g$/i }],
  ["image/png", { sig: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47, ext: /\.png$/i }],
  ["image/gif", { sig: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38, ext: /\.gif$/i }],
  ["image/webp", { sig: (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50, ext: /\.webp$/i }],
]);
const MAX_IMG = 10 * 1024 * 1024;   // 카페24 관리자 화면 안내 '10M 이하'
function checkImage(data: string, mime: string): void {
  const t = IMG_MIME.get(mime);
  if (!t) throw new Error("사진 형식이 아니에요 — jpg·png·gif·webp만");
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new Error("사진 데이터 형식 오류");
  const bytes = data.length / 4 * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);   // 정확한 디코딩 크기
  if (bytes > MAX_IMG) throw new Error("사진 한 장이 10MB를 넘어요");
  if (bytes < 64) throw new Error("사진이 너무 작아요(깨진 파일)");
  const head = Uint8Array.from(atob(data.slice(0, 24)), (c) => c.charCodeAt(0));
  if (!t.sig(head)) throw new Error("파일 내용이 사진 형식과 달라요");
  // 사진 내용 자체(다른 파일이 섞인 것 등)는 카페24가 받아서 다시 검사·저장한다 — 여기서는 형식·크기·앞 바이트까지
}
// 상세 본문 사진 주소는 카페24가 돌려준 에디터 업로드 주소만 (따옴표·스크립트가 끼어들 수 없게)
//   점(.)은 확장자에만 — '..' 경로가 끼어들 수 없게(보안 검토 2026-11-25)
const DETAIL_URL_RE = /^https:\/\/(danarobe\.com|www\.danarobe\.com|wnqka5000\.cafe24\.com)\/web\/upload\/NNEditor\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\.(jpe?g|png|gif|webp)$/i;
async function ourProductNo(npm_id: string): Promise<number> {
  if (!/^[0-9a-f-]{36}$/.test(npm_id)) throw new Error("상품 번호 형식 오류");
  const row = await regGet(npm_id);
  const no = Number(row?.product_no ?? 0);
  if (!no) throw new Error("이 시스템으로 카페24에 등록한 상품이 아니에요 — 먼저 '카페24에 숨김 등록'을 해 주세요");
  return no;
}

// ═══ 2단계: 숨김 등록 (2026-11-25) ═══
// 엑셀(상품관리 lib/excel-export.ts exportCafe24Upload)과 같은 뜻의 고정값 — 엑셀로 만든 실제 상품(2565·2572)을 읽어 맞춤.
//   진열·판매는 c24pWrite 가 F로 덮어쓴다. 배송기간·공급사·요약설명 등 엑셀에 없거나 사람이 따로 넣는 칸은 보내지 않는다.
const FIXED = {
  product_condition: "N", retail_price: 0, tax_type: "A",
  origin_classification: "F", origin_place_no: 1798, made_in_code: "KR",
  product_shipping_type: "C", shipping_scope: "A",
  minimum_quantity: 1, maximum_quantity: 0, order_quantity_limit_type: "O",
  adult_certification: "F", exposure_limit_type: "A",
  use_naverpay: "T", naverpay_type: "C", image_upload_type: "A",
} as const;
// 엑셀로 만든 상품과 비교할 설정 칸(상품마다 다른 이름·가격·사진·분류는 뺌)
const COMPARE_KEYS = [
  "product_condition", "retail_price", "tax_type", "tax_rate", "origin_classification", "origin_place_no", "made_in_code",
  "product_shipping_type", "shipping_scope", "shipping_fee_by_product", "shipping_calculation", "minimum_quantity", "maximum_quantity",
  "order_quantity_limit_type", "buy_unit", "buy_unit_type", "buy_limit_by_product", "adult_certification", "exposure_limit_type",
  "use_naverpay", "naverpay_type", "points_by_product", "except_member_points", "separated_mobile_description", "image_upload_type",
  "has_option", "option_type", "manufacturer_code", "brand_code", "trend_code", "single_purchase", "repurchase_restriction",
  "select_one_by_option", "product_weight", "classification_code",
];

type RegIn = {
  npm_id: string; product_name: string; supply_product_name: string; internal_product_name: string;
  price: number; supply_price: number; colors: { name: string; code: string }[]; sizes: string[];
  categories: number[]; mains: number[]; icons: string[]; icon_start: string; icon_days: number;
};
const nfc = (v: unknown) => String(v ?? "").normalize("NFC").trim();
const kstToday = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
function addDays(d: string, n: number): string {
  const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10);
}

// 입력 검사 — 모자라거나 이상하면 카페24로 아무것도 보내지 않는다
async function checkRegInput(b: Record<string, unknown>): Promise<RegIn> {
  const bad = (m: string) => { throw new Error(m); };
  const npm_id = nfc(b.npm_id);
  if (!/^[0-9a-f-]{36}$/.test(npm_id)) bad("상품 번호(npm_id) 형식 오류");
  const product_name = nfc(b.product_name), supply_product_name = nfc(b.supply_product_name), internal_product_name = nfc(b.internal_product_name);
  if (!product_name || product_name.length > 250) bad("판매 상품명이 비었거나 250자를 넘어요");
  if (supply_product_name.length > 250) bad("공급사 상품명이 250자를 넘어요");
  if (internal_product_name.length > 50) bad("상품명(관리용)이 50자를 넘어요");
  const price = Number(b.price), supply_price = Number(b.supply_price);
  if (!Number.isInteger(price) || price < 1000 || price > 10_000_000) bad("판매가가 비었거나 범위(1,000~10,000,000원) 밖이에요");
  if (price % 10 !== 0) bad("판매가는 10원 단위여야 해요");
  if (!Number.isInteger(supply_price) || supply_price < 0) bad("공급가(원가)가 올바르지 않아요");
  if (supply_price >= price) bad("공급가가 판매가보다 크거나 같아요 — 가격을 확인해 주세요");
  const colors = (Array.isArray(b.colors) ? b.colors : []).map((c) => ({ name: nfc((c as Record<string, unknown>).name), code: nfc((c as Record<string, unknown>).code) }));
  if (colors.length > 30) bad("색상이 30개를 넘어요");
  for (const c of colors) {
    if (!c.name || c.name.length > 50) bad("색상 이름이 비었거나 너무 길어요");
    if (!/^#[0-9A-Fa-f]{6}$/.test(c.code)) bad(`색상 '${c.name}'의 색상 코드가 없어요 — 상품관리 색상 목록에 있는 이름인지 확인해 주세요`);
  }
  const sizes = (Array.isArray(b.sizes) ? b.sizes : []).map(nfc).filter(Boolean);
  if (sizes.length > 20 || sizes.some((x) => x.length > 30)) bad("사이즈가 너무 많거나 길어요");
  if (new Set(colors.map((c) => c.name)).size !== colors.length || new Set(sizes).size !== sizes.length) bad("같은 색상·사이즈가 두 번 있어요");
  const nums = (v: unknown) => (Array.isArray(v) ? v : []).map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0);
  const categories = [...new Set(nums(b.categories))], mains = [...new Set(nums(b.mains))];
  // 분류·메인 진열·아이콘은 비워도 된다 — 간편 등록 모드(2026-11-25 사용자 요청): 그 칸은 카페24에서 사람이 고른다
  if (categories.length > 10 || mains.length > 5) bad("분류는 10개, 메인 진열은 5개까지예요");
  const icons = [...new Set((Array.isArray(b.icons) ? b.icons : []).map(nfc))];
  if (icons.length > 5 || icons.some((x) => !/^icon_global_\d{2}$/.test(x))) bad("아이콘 형식 오류(최대 5개)");
  const icon_start = nfc(b.icon_start) || kstToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(icon_start)) bad("아이콘 표시 시작일 형식 오류");
  const icon_days = Number(b.icon_days ?? 4);
  if (!Number.isInteger(icon_days) || icon_days < 1 || icon_days > 30) bad("아이콘 표시 기간은 1~30일이에요");
  // 분류·메인 진열은 쇼핑몰에 실제로 있는 번호만 (고른 게 있을 때만 확인)
  if (categories.length || mains.length) {
    const [cb, mb] = await Promise.all([c24Get(`/admin/categories?limit=100&fields=category_no`), c24Get(`/admin/mains`)]);
    const catSet = new Set(((cb.categories ?? []) as Record<string, unknown>[]).map((c) => Number(c.category_no)));
    const mainSet = new Set(((mb.mains ?? []) as Record<string, unknown>[]).map((m) => Number(m.display_group)));
    const noCat = categories.filter((c) => !catSet.has(c)), noMain = mains.filter((m) => !mainSet.has(m));
    if (noCat.length) bad(`쇼핑몰에 없는 분류 번호: ${noCat.join(", ")}`);
    if (noMain.length) bad(`쇼핑몰에 없는 메인 진열 번호: ${noMain.join(", ")}`);
  }
  return { npm_id, product_name, supply_product_name, internal_product_name, price, supply_price, colors, sizes, categories, mains, icons, icon_start, icon_days };
}

async function regGet(npm_id: string): Promise<Record<string, unknown> | null> {
  const r = await sb(`c24p_registry?npm_id=eq.${encodeURIComponent(npm_id)}&select=*`);
  if (!r.ok) throw new Error("등록 기록을 읽지 못했어요");
  return (await r.json())[0] ?? null;
}
async function regPatch(npm_id: string, patch: Record<string, unknown>): Promise<void> {
  const r = await sb(`c24p_registry?npm_id=eq.${encodeURIComponent(npm_id)}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() }) });
  if (!r.ok) throw new Error("등록 기록 저장 실패");
}

// 같은 이름 상품이 이미 있는지 (엑셀로 이미 올렸을 때 두 번 만들지 않게)
async function sameNameProducts(name: string): Promise<number[]> {
  const b = await c24Get(`/admin/products?limit=100&fields=product_no,product_name&product_name=${encodeURIComponent(name)}`);
  return ((b.products ?? []) as Record<string, unknown>[]).filter((p) => nfc(p.product_name) === name).map((p) => Number(p.product_no));
}

// 카페24에 그 상품번호가 더는 없는지(사람이 지웠는지) — 읽기만. 카페24는 없는 번호에도 200 + 빈 product 를 돌려준다(2026-11-27 실측)
//   → 한 건 읽기가 비어 있고, 목록 검색에도 없을 때만 '없음'. 읽기가 실패하면 그대로 오류(없다고 단정하지 않음)
async function productGone(no: number): Promise<boolean> {
  let one: Record<string, unknown> = {};
  try { one = ((await c24Get(`/admin/products/${no}?fields=product_no`)).product ?? {}) as Record<string, unknown>; }
  catch (e) { if (!/^카페24 404/.test((e as Error).message)) throw e; }
  if (Number(one.product_no) === no) return false;
  const list = ((await c24Get(`/admin/products?product_no=${no}&fields=product_no&limit=10`)).products ?? []) as Record<string, unknown>[];
  return !list.some((p) => Number(p.product_no) === no);
}

// 같은 상품을 동시에 두 번 처리하지 않게 잠금 — UPDATE 한 문장(WHERE에 잠금 조건)이라 두 요청 중 하나만 잡는다.
//   잠금 시간 10분 = 엣지 함수 한 번의 최대 실행 시간보다 길다(함수가 먼저 끝나므로 실행 중에 잠금이 풀리지 않음).
//   잠근 요청만 풀고(lock_by 토큰), 상품 만들기 직전에 토큰·상품번호를 다시 확인한다(보안 검토 2026-11-25).
const LOCK_MS = 10 * 60e3;
async function regLock(npm_id: string, token: string): Promise<Record<string, unknown> | null> {
  const now = new Date().toISOString(), until = new Date(Date.now() + LOCK_MS).toISOString();
  const q = `npm_id=eq.${encodeURIComponent(npm_id)}&or=(lock_until.is.null,lock_until.lt.${encodeURIComponent(now)})`;
  const r = await sb(`c24p_registry?${q}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ lock_until: until, lock_by: token }) });
  if (!r.ok) throw new Error("등록 기록을 잠그지 못했어요");
  return (await r.json())[0] ?? null;
}
async function regUnlock(npm_id: string, token: string): Promise<void> {
  await sb(`c24p_registry?npm_id=eq.${encodeURIComponent(npm_id)}&lock_by=eq.${token}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ lock_until: null, lock_by: null }) });
}
// 아직 내가 잠금을 갖고 있는지 + 그 사이 상품번호가 생겼는지 (상품 만들기 직전)
async function regStillMine(npm_id: string, token: string): Promise<Record<string, unknown> | null> {
  const r = await sb(`c24p_registry?npm_id=eq.${encodeURIComponent(npm_id)}&lock_by=eq.${token}&lock_until=gt.${encodeURIComponent(new Date().toISOString())}&select=product_no`);
  if (!r.ok) return null;
  return (await r.json())[0] ?? null;
}

async function registerProduct(inp: RegIn, by: string): Promise<Record<string, unknown>> {
  // ① 기록 줄을 만들고(이미 있으면 그대로) → 잠금. 잠금을 못 잡으면 다른 요청이 진행 중
  const ins = await sb(`c24p_registry?on_conflict=npm_id`, { method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" }, body: JSON.stringify({ npm_id: inp.npm_id, state: "pending", by_name: by }) });
  if (!ins.ok) throw new Error("등록 기록을 만들지 못했어요");
  const token = crypto.randomUUID();
  const row = await regLock(inp.npm_id, token);
  if (!row) throw Object.assign(new Error("이 상품 등록이 이미 진행 중이에요 — 잠시 뒤 다시 눌러 주세요"), { status: 409 });
  try {
    return await registerSteps(inp, by, row, token);
  } finally {
    await regUnlock(inp.npm_id, token);
  }
}

async function registerSteps(inp: RegIn, by: string, row: Record<string, unknown>, token: string): Promise<Record<string, unknown>> {
  const steps: Record<string, unknown> = { ...((row?.steps ?? {}) as Record<string, unknown>) };
  await regPatch(inp.npm_id, { state: row?.product_no ? "created" : "pending", by_name: by });
  let no = row?.product_no ? Number(row.product_no) : 0;
  const who = { name: by, npm_id: inp.npm_id };

  // ② 상품 만들기 (한 번만) — 직전에 잠금·상품번호를 다시 확인
  if (!no) {
    const mine = await regStillMine(inp.npm_id, token);
    if (!mine) throw Object.assign(new Error("등록 잠금을 잃었어요 — 잠시 뒤 다시 눌러 주세요"), { status: 409 });
    if (mine.product_no) no = Number(mine.product_no);
  }
  if (!no) {
    const same = await sameNameProducts(inp.product_name);
    if (same.length) {
      await regPatch(inp.npm_id, { state: "failed", steps: { ...steps, create: { ok: false, error: "같은 이름 상품 있음", product_nos: same } } });
      throw Object.assign(new Error(`카페24에 같은 이름의 상품이 이미 있어요(상품번호 ${same.join(", ")}) — 엑셀로 이미 올린 상품이면 새로 만들지 않아요`), { status: 409, product_nos: same });
    }
    const out = await c24pWrite("POST", "/admin/products", {
      shop_no: 1,
      request: {
        ...FIXED,
        product_name: inp.product_name, supply_product_name: inp.supply_product_name, internal_product_name: inp.internal_product_name,
        price: inp.price, supply_price: inp.supply_price, has_option: "F",
        // 간편 등록(비운 칸)은 아예 보내지 않는다
        ...(inp.categories.length ? { add_category_no: inp.categories.map((c) => ({ category_no: c, recommend: "F", new: "F" })) } : {}),
        ...(inp.mains.length ? { main: inp.mains.map(String) } : {}),
        ...(inp.icons.length ? { icon: inp.icons } : {}),
      },
    }, who);
    no = Number((out.product as Record<string, unknown> | undefined)?.product_no);
    if (!no) throw new Error("카페24가 상품번호를 돌려주지 않았어요");
    steps.create = { ok: true, at: new Date().toISOString() };
    await regPatch(inp.npm_id, { product_no: no, state: "created", steps });
  }

  // ③ 옵션 (조합형 · 분리선택 · 컬러칩) — 엑셀 AK·AN열과 같은 뜻
  if (!(steps.options as Record<string, unknown> | undefined)?.ok && (inp.colors.length || inp.sizes.length)) {
    try {
      const options: Record<string, unknown>[] = [];
      if (inp.colors.length) options.push({ option_name: "컬러", option_value: inp.colors.map((c) => ({ option_text: c.name, option_color: c.code })) });
      if (inp.sizes.length) options.push({ option_name: "사이즈", option_value: inp.sizes.map((x) => ({ option_text: x })) });
      await c24pWrite("POST", `/admin/products/${no}/options`, { shop_no: 1, request: { has_option: "T", option_type: "T", option_list_type: "S", options } }, who);
      steps.options = { ok: true };
    } catch (e) { steps.options = { ok: false, error: String(e).slice(0, 300) }; }
    await regPatch(inp.npm_id, { steps });
  }

  // ④ 아이콘 표시 기간
  if (inp.icons.length && !(steps.icons as Record<string, unknown> | undefined)?.ok) {
    try {
      const end = addDays(inp.icon_start, inp.icon_days);
      await c24pWrite("PUT", `/admin/products/${no}/icons`, { shop_no: 1, request: {
        use_show_date: "T", show_start_date: `${inp.icon_start}T00:00:00+09:00`, show_end_date: `${end}T00:00:00+09:00`,
        image_list: inp.icons.map((code) => ({ code })),
      } }, who);
      steps.icons = { ok: true, start: inp.icon_start, end };
    } catch (e) { steps.icons = { ok: false, error: String(e).slice(0, 300) }; }
    await regPatch(inp.npm_id, { steps });
  }

  // ⑤ 다시 읽어 맞는지 스스로 확인
  const p = ((await c24Get(`/admin/products/${no}?embed=options`)).product ?? {}) as Record<string, unknown>;
  const opt = (p.options ?? {}) as Record<string, unknown>;
  const optList = (opt.options ?? []) as Record<string, unknown>[];
  const texts = (name: string) => (optList.find((o) => o.option_name === name)?.option_value as Record<string, unknown>[] | undefined ?? []);
  const colorOk = inp.colors.every((c) => texts("컬러").some((v) => v.option_text === c.name && String(v.option_color ?? "").toLowerCase() === c.code.toLowerCase())) && texts("컬러").length === inp.colors.length;
  const sizeOk = inp.sizes.every((x) => texts("사이즈").some((v) => v.option_text === x)) && texts("사이즈").length === inp.sizes.length;
  const cats = ((p.category ?? []) as Record<string, unknown>[]).map((c) => Number(c.category_no));
  const mainsGot = ((p.main ?? []) as unknown[]).map(Number);
  const iconsGot = ((p.icon ?? []) as unknown[]).map(String);
  const period = (p.icon_show_period ?? {}) as Record<string, unknown>;
  const checks = [
    { key: "hidden", label: "숨김·판매 안 함", ok: p.display === "F" && p.selling === "F" },
    { key: "name", label: "판매 상품명", ok: nfc(p.product_name) === inp.product_name },
    { key: "price", label: "판매가·공급가", ok: Number(p.price) === inp.price && Number(p.supply_price) === inp.supply_price },
    { key: "options", label: "옵션(컬러·사이즈)", ok: (inp.colors.length || inp.sizes.length) ? (opt.has_option === "T" && colorOk && sizeOk) : true },
    { key: "categories", label: "상품 분류", ok: inp.categories.every((c) => cats.includes(c)) },
    { key: "mains", label: "메인 진열", ok: inp.mains.every((m) => mainsGot.includes(m)) },
    { key: "icons", label: "아이콘·표시 기간", ok: inp.icons.every((i) => iconsGot.includes(i)) && (!inp.icons.length || String(period.start_date ?? "").startsWith(inp.icon_start)) },
  ];
  const allOk = checks.every((c) => c.ok);
  steps.verify = { ok: allOk, at: new Date().toISOString(), checks };
  await regPatch(inp.npm_id, { steps, state: "created" });
  return { ok: allOk, product_no: no, product_code: p.product_code ?? null, steps, checks };
}

Deno.serve(async (req) => {
  const opt = handleOptions(req);
  if (opt) return opt;
  const url = new URL(req.url);
  const action = url.searchParams.get("action");

  try {
    if (!MALL_ID || !CLIENT_ID || !CLIENT_SECRET) return json({ error: "상품 등록용 앱 설정(secrets)이 비어 있습니다" }, 500);

    // ① 카페24가 돌아옴 (redirect_uri) — 로그인 헤더가 없으므로 서명된 state로 확인
    const code = url.searchParams.get("code");
    if (code) {
      const who = await readState(url.searchParams.get("state") ?? "");
      if (!who) return textResponse("연동 요청이 만료됐거나 올바르지 않습니다. 워크스페이스에서 '상품 등록용 연동'을 다시 눌러 주세요.", 400);
      const body = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: selfUrl() });
      await persist(body);
      await stateSet("connected", { by_id: who.uid, by_name: who.name });
      const dash = Deno.env.get("DASHBOARD_URL");
      if (dash) return Response.redirect(`${dash}${dash.includes("?") ? "&" : "?"}cafe24p=connected`, 302);
      return textResponse("✅ 상품 등록용 카페24 연동 완료! 이 창을 닫으세요.");
    }
    const oauthErr = url.searchParams.get("error");
    if (oauthErr) {
      // 주소에 실려 온 값은 그대로 되돌려 보여 주지 않는다(보안 검토 2026-11-25) — 짧은 오류 코드만
      const codeTxt = /^[a-z_]{1,40}$/.test(oauthErr) ? oauthErr : "unknown";
      const hint = /scope/.test(codeTxt) ? " → 개발자센터의 상품 등록용 앱 권한(상품 읽기·쓰기, 상품분류 읽기, 디자인 읽기)이 저장됐는지 확인한 뒤 다시 연동하세요." : " → 워크스페이스에서 '상품 등록용 연동'을 다시 눌러 주세요.";
      return textResponse(`상품 등록용 카페24 연동 실패 (${codeTxt})${hint}`, 400);
    }

    // ② 매일 자동 갱신 (pg_cron c24p-refresh-daily)
    if (action === "refresh") {
      const secret = Deno.env.get("CRON_SECRET") ?? "";
      if (!secret || !safeEqual(req.headers.get("x-cron-secret") ?? "", secret)) return json({ error: "권한 없음" }, 403);
      const t = await getToken(PROVIDER);
      if (!t?.refresh_token) return json({ ok: false, skipped: "미연동" });
      try {
        await accessToken(true);
        const n = await getToken(PROVIDER);
        await stateSet("refresh", { ok: true, refresh_expires_at: n?.refresh_expires_at ?? null });
        // 자동 진열 '매일 자동'(2026-12-16): 이 예약(매일 03:10 KST)이 토큰을 갱신한 뒤 이어서 돌린다 — 고른 분류가 없으면 아무것도 안 함. 결과는 autodisp_config 'daily_last'
        // 중분류 자동 넣기(2026-12-16)도 그 뒤에 이어서 — 결과는 autodisp_config 'sub_last'
        await inBackground(runDaily(AD_DEPS, req).catch(() => null).then(() => runSubDaily(SUB_DEPS).catch(() => null)));
        return json({ ok: true });
      } catch (e) {
        await stateSet("refresh", { ok: false, error: String(e).slice(0, 300) });
        return json({ ok: false, error: String(e) }, 500);
      }
    }

    // ③ 상품관리 서버(x-sync-secret) 또는 관리자 로그인
    const syncSecret = Deno.env.get("CAFE24P_SYNC_SECRET") ?? "";
    const viaSync = !!syncSecret && safeEqual(req.headers.get("x-sync-secret") ?? "", syncSecret);
    let user: { id: string; name: string; role: string } | null = null;
    if (viaSync) {
      if (!["lookups", "register", "reg_list", "compare", "upload_image", "set_photos", "forget"].includes(action ?? "")) return json({ error: "권한 없음" }, 403);
      user = { id: "npm", name: "상품관리", role: "admin" };
    } else {
      const u = await verifyAuthToken(req);
      if (!u) return json({ error: "로그인이 필요합니다" }, 401);
      if (u.role !== "admin") {
        // 예외 하나: CS팀은 오늘출발 자동화의 보기·실행 요청만(2026-12-16 대표 요청) — 쇼핑몰 쓰기·설정·되돌리기는 관리자
        if (action && TODAY_CS_ACTIONS.includes(action) && await isCsTeam(u)) {
          try { return await handleTodayCs(action, req, u, TODAY_DEPS); } catch (e) { return json({ error: userMsg(e) }, 500); }
        }
        // 예외 둘: CS팀이 자기 PC에서 직접 실행(대표 맥 없이) — 역할 이름 'cs-today' 는 여기서만 붙고, 쓰기 통로는 이 역할에 오늘출발(64)만 허용한다
        if (action && TODAY_PC_ACTIONS.includes(action) && await isCsTeam(u)) {
          try { return await handleTodayPc(action, req, { id: u.id, name: u.name, role: "cs-today" }, TODAY_DEPS); } catch (e) { return json({ error: userMsg(e) }, 500); }
        }
        // 예외 셋: MD/컨텐츠(staff)는 카테고리별 진열(sort_*)만(2026-12-22 대표 요청) — 설정 저장·오늘출발 분류(64)는 관리자. 자동 진열·오늘출발·상품 등록은 그대로 관리자만
        //   + 허용 목록(disp_users)에 있는 CS팀·물류팀 직원도 MD/컨텐츠와 같은 범위로(2026-12-28 대표 요청) — 역할 이름 staff 로 넘겨 같은 규칙을 탄다
        if (action && action.startsWith("sort_") && (u.role === "staff" || await dispUserAllowed(u))) return await handleCatsort(action, req, url, { id: u.id, name: u.name, role: "staff" }, SORT_DEPS);
        return json({ error: "관리자만 쓸 수 있습니다" }, 403);
      }
      user = u;
    }

    // 카테고리별 진열(2026-12-15) — 관리자 로그인(MD/컨텐츠는 위 예외 셋으로 들어온다. 상품관리 서버 비밀키로는 못 부른다). 내용은 catsort.ts
    if (action && action.startsWith("sort_")) {
      if (viaSync || user.id === "npm") return json({ error: "권한 없음" }, 403);
      return await handleCatsort(action, req, url, user, SORT_DEPS);
    }
    // 자동 진열(2026-12-08, 2026-12-16 되살림) — 관리자 로그인만(상품관리 서버 비밀키로는 못 부른다). 내용은 autodisp.ts
    if (action && action.startsWith("autod_")) {
      if (viaSync || user.id === "npm") return json({ error: "권한 없음" }, 403);
      if (action.startsWith("autod_sub_")) { try { return await handleSubcat(action, req, user, SUB_DEPS); } catch (e) { return json({ error: userMsg(e) }, 500); } }
      return await handleAutodisp(action, req, url, user, AD_DEPS);
    }
    // 오늘출발 자동화(2026-12-16) — 관리자 로그인만. 내용은 today.ts
    if (action && action.startsWith("today_")) {
      if (viaSync || user.id === "npm") return json({ error: "권한 없음" }, 403);
      try { return TODAY_PC_ACTIONS.includes(action) ? await handleTodayPc(action, req, user, TODAY_DEPS) : await handleToday(action, req, url, user, TODAY_DEPS); }
      catch (e) { return json({ error: userMsg(e) }, 500); }
    }

    if (action === "start_url") {
      const authorize = `${API_BASE}/oauth/authorize?response_type=code` +
        `&client_id=${encodeURIComponent(CLIENT_ID)}` +
        `&state=${encodeURIComponent(await makeState(user.id, user.name))}` +
        `&redirect_uri=${encodeURIComponent(selfUrl())}` +
        `&scope=${encodeURIComponent(SCOPE)}`;
      return json({ url: authorize });
    }

    if (action === "status") {
      const t = await getToken(PROVIDER);
      if (!t?.refresh_token) return json({ connected: false });
      const refreshValid = !t.refresh_expires_at || new Date(t.refresh_expires_at) > new Date();
      const [scopes, refresh, conn] = await Promise.all([stateGet("scopes"), stateGet("refresh"), stateGet("connected")]);
      const out: Record<string, unknown> = {
        connected: refreshValid,
        refresh_expires_at: t.refresh_expires_at,
        scopes: (scopes?.scopes as string[] | undefined) ?? null,
        last_refresh: refresh,
        connected_by: conn ? { name: conn.by_name, at: conn.at } : null,
      };
      if (refreshValid && url.searchParams.get("live") === "1") {
        // 실제로 읽어 보고 권한이 살아 있는지 확인 (상품 수 · 분류 수 · 아이콘 수)
        const probe = async (p: string, pick: (b: Record<string, unknown>) => unknown) => {
          try { return { ok: true, value: pick(await c24Get(p)) }; } catch (e) { return { ok: false, error: String(e).slice(0, 200) }; }
        };
        out.live = {
          products: await probe(`/admin/products/count`, (b) => b.count),
          categories: await probe(`/admin/categories/count`, (b) => b.count),
          icons: await probe(`/admin/icons`, (b) => (b.icons as unknown[] | undefined)?.length ?? 0),
        };
      }
      return json(out);
    }

    if (action === "register") {
      if (req.method !== "POST") return json({ error: "POST만" }, 405);
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;
      const by = viaSync ? (nfc(body.by_name).slice(0, 30) || "상품관리") : user.name;
      let inp: RegIn;
      try { inp = await checkRegInput(body); } catch (e) { return json({ ok: false, error: (e as Error).message }, 400); }
      try { return json(await registerProduct(inp, by)); } catch (e) {
        const err = e as Error & { status?: number; product_nos?: number[] };
        return json({ ok: false, error: userMsg(err), product_nos: err.product_nos ?? null }, err.status ?? 500);
      }
    }

    if (action === "upload_image") {
      if (req.method !== "POST") return json({ error: "POST만" }, 405);
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;
      try {
        const npm_id = nfc(body.npm_id), data = String(body.data ?? ""), mime = String(body.mime ?? "");
        const no = await ourProductNo(npm_id);
        checkImage(data, mime);
        const out = await c24pWrite("POST", "/admin/products/images", { requests: [{ image: data }] }, { name: viaSync ? (nfc(body.by_name).slice(0, 30) || "상품관리") : user.name, npm_id });
        const errs = (out.errors ?? []) as Record<string, unknown>[];
        const path = String(((out.images ?? []) as Record<string, unknown>[])[0]?.path ?? "");
        if (!path || errs.length) return json({ ok: false, error: `카페24가 사진을 받지 않았어요: ${JSON.stringify(errs[0] ?? out).slice(0, 200)}` }, 502);
        if (!DETAIL_URL_RE.test(path) || !IMG_MIME.get(mime)!.ext.test(path)) return json({ ok: false, error: `카페24가 예상과 다른 주소를 돌려줬어요: ${path.slice(0, 120)}` }, 502);
        // 이 상품에 올린 주소를 기록 — set_photos 는 여기 있는 주소만 받는다(화면이 보낸 주소를 그대로 믿지 않게)
        const row = await regGet(npm_id);
        const steps = { ...((row?.steps ?? {}) as Record<string, unknown>) };
        const ups = ((steps.uploads ?? []) as string[]).filter((u) => u !== path);
        steps.uploads = [...ups, path].slice(-300);
        await regPatch(npm_id, { steps });
        return json({ ok: true, url: path, product_no: no });
      } catch (e) { return json({ ok: false, error: userMsg(e) }, 400); }
    }

    if (action === "set_photos") {
      if (req.method !== "POST") return json({ error: "POST만" }, 405);
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;
      const npm_id = nfc(body.npm_id);
      const who = { name: viaSync ? (nfc(body.by_name).slice(0, 30) || "상품관리") : user.name, npm_id };
      try {
        const no = await ourProductNo(npm_id);
        const urls = (Array.isArray(body.urls) ? body.urls : []).map((u) => String(u));
        if (!urls.length || urls.length > 60) throw new Error("상세 사진은 1~60장이에요");
        const uploaded = new Set((((await regGet(npm_id))?.steps as Record<string, unknown> | undefined)?.uploads ?? []) as string[]);
        const badUrl = urls.find((u) => !DETAIL_URL_RE.test(u) || !uploaded.has(u));
        if (badUrl) throw new Error(`이 상품에 올린 사진 주소가 아니에요: ${badUrl.slice(0, 100)}`);
        const thumb = String(body.thumb ?? "");
        const m = thumb.match(/^data:(image\/gif);base64,(.+)$/);
        if (!m) throw new Error("대표 이미지는 gif여야 해요");
        checkImage(m[2], m[1]);
        // 기존 상품과 같은 모양: 사진마다 가운데 정렬 블록 + 끝에 줄바꿈, 모바일은 같은 내용(분리 안 함)
        const html = urls.map((u) => `<img src="${u}" style="display: block; vertical-align: top; margin: 0px auto; text-align: center;">`).join("") + "<br>";
        const steps: Record<string, unknown> = { ...(((await regGet(npm_id))?.steps ?? {}) as Record<string, unknown>) };
        await c24pWrite("PUT", `/admin/products/${no}`, { shop_no: 1, request: { description: html, separated_mobile_description: "F" } }, who);
        await c24pWrite("POST", `/admin/products/${no}/images`, { shop_no: 1, request: { detail_image: thumb, image_upload_type: "A" } }, who);
        // 다시 읽어 확인
        const p = ((await c24Get(`/admin/products/${no}`)).product ?? {}) as Record<string, unknown>;
        const got = (String(p.description ?? "").match(/<img\b/gi) ?? []).length;
        const checks = [
          { key: "detail", label: `상세설명 사진 ${urls.length}장`, ok: got === urls.length && urls.every((u) => String(p.description ?? "").includes(u)) },
          { key: "thumb", label: "대표 이미지(목록·작은목록·축소 포함)", ok: !!p.detail_image && !!p.list_image && !!p.tiny_image && !!p.small_image },
        ];
        steps.photos = { ok: checks.every((c) => c.ok), at: new Date().toISOString(), count: urls.length, checks };
        await regPatch(npm_id, { steps });
        return json({ ok: checks.every((c) => c.ok), product_no: no, checks, detail_image: p.detail_image ?? null });
      } catch (e) { return json({ ok: false, error: userMsg(e) }, 400); }
    }

    if (action === "forget") {
      // 사람이 카페24에서 지운 상품을 다시 등록할 수 있게 등록 기록을 비운다(2026-11-27 사용자 요청).
      //   카페24에 그 번호가 아직 있으면 거부 — 살아 있는 상품의 기록을 지우면 같은 상품이 두 번 만들어질 수 있다.
      if (req.method !== "POST") return json({ error: "POST만" }, 405);
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;
      const npm_id = nfc(body.npm_id);
      if (!/^[0-9a-f-]{36}$/.test(npm_id)) return json({ ok: false, error: "npm_id 형식 오류" }, 400);
      const by = viaSync ? (nfc(body.by_name).slice(0, 30) || "상품관리") : user.name;
      const name = nfc(body.product_name).trim().slice(0, 250);
      const cur = await regGet(npm_id);
      if (!cur?.product_no) return json({ ok: true, cleared: false, same_name: name ? await sameNameProducts(name) : [] });
      const token = crypto.randomUUID();
      const row = await regLock(npm_id, token);
      if (!row) return json({ ok: false, error: "이 상품 등록이 진행 중이에요 — 잠시 뒤 다시 눌러 주세요" }, 409);
      try {
        const no = Number(row.product_no);
        if (!no) return json({ ok: true, cleared: false, same_name: name ? await sameNameProducts(name) : [] });
        if (!(await productGone(no))) return json({ ok: false, exists: true, product_no: no, error: `카페24에 상품번호 ${no}이(가) 아직 있어요 — 카페24에서 지운 상품만 다시 등록할 수 있어요` }, 409);
        // dry: 확인만 하고 아무것도 바꾸지 않는다(배포 뒤 점검용)
        if (body.dry === true) return json({ ok: true, cleared: false, dry: true, gone: true, product_no: no, same_name: name ? await sameNameProducts(name) : [] });
        const old = (row.steps ?? {}) as Record<string, unknown>;
        const history = [...((old.history ?? []) as unknown[]), { product_no: no, created_at: (old.create as Record<string, unknown> | undefined)?.at ?? null, forgot_at: new Date().toISOString(), by }].slice(-10);
        await regPatch(npm_id, { product_no: null, state: "pending", steps: { history }, by_name: by });
        await writeLog({ by_name: by, npm_id, method: "FORGET", path: `/admin/products/${no}`, status: 0, ok: true, note: "카페24에서 지워진 상품 — 등록 기록 비움(카페24로 보낸 요청 없음)" });
        return json({ ok: true, cleared: true, product_no: no, same_name: name ? await sameNameProducts(name) : [] });
      } finally { await regUnlock(npm_id, token); }
    }

    if (action === "reg_list") {
      const body = await req.json().catch(() => ({})) as Record<string, unknown>;
      const ids = (Array.isArray(body.npm_ids) ? body.npm_ids : []).map(nfc).filter((x) => /^[0-9a-f-]{36}$/.test(x)).slice(0, 200);
      if (!ids.length) return json({ rows: [] });
      const r = await sb(`c24p_registry?npm_id=in.(${ids.join(",")})&select=npm_id,product_no,state,steps,by_name,created_at,updated_at`);
      return json({ rows: r.ok ? await r.json() : [] });
    }

    if (action === "compare") {
      // 우리가 만든 상품(product_no)과 엑셀로 만든 상품(ref)의 설정 칸이 같은지 — 다른 칸만 돌려줌
      const no = Number(url.searchParams.get("product_no")), ref = Number(url.searchParams.get("ref"));
      if (!no || !ref) return json({ error: "product_no·ref 필요" }, 400);
      const [a, b] = await Promise.all([c24Get(`/admin/products/${no}?embed=options`), c24Get(`/admin/products/${ref}?embed=options`)]);
      const pa = (a.product ?? {}) as Record<string, unknown>, pb = (b.product ?? {}) as Record<string, unknown>;
      const pick = (p: Record<string, unknown>, k: string) => k === "option_type" ? ((p.options as Record<string, unknown> | undefined)?.option_type ?? null) : (p[k] ?? null);
      const diffs = COMPARE_KEYS.map((k) => ({ key: k, ours: pick(pa, k), ref: pick(pb, k) })).filter((d) => JSON.stringify(d.ours) !== JSON.stringify(d.ref));
      return json({ product_no: no, ref, compared: COMPARE_KEYS.length, diffs });
    }

    if (action === "lookups") {
      const cats: Record<string, unknown>[] = [];
      for (let off = 0; off < 2000; off += 100) {
        const b = await c24Get(`/admin/categories?limit=100&offset=${off}&fields=category_no,category_name,category_depth,parent_category_no,display_type`);
        const rows = (b.categories ?? []) as Record<string, unknown>[];
        cats.push(...rows);
        if (rows.length < 100) break;
      }
      const mains = ((await c24Get(`/admin/mains`)).mains ?? []) as unknown[];
      // 최근 60일 등록 상품에서 아이콘·메인 진열·분류를 얼마나 썼는지 (기본값·자주 쓰는 것 표시용)
      const today = kstToday(), from = addDays(today, -60);
      const recent = ((await c24Get(`/admin/products?limit=100&created_start_date=${from}&created_end_date=${today}`)).products ?? []) as Record<string, unknown>[];
      const count = (pick: (p: Record<string, unknown>) => unknown[]) => {
        const m = new Map<string, number>();
        for (const p of recent) for (const v of pick(p)) m.set(String(v), (m.get(String(v)) ?? 0) + 1);
        return [...m.entries()].sort((x, y) => y[1] - x[1]).map(([k, n]) => ({ k, n }));
      };
      const periods = recent.map((p) => (p.icon_show_period ?? {}) as Record<string, unknown>).filter((x) => x.start_date && x.end_date)
        .map((x) => Math.round((new Date(String(x.end_date)).getTime() - new Date(String(x.start_date)).getTime()) / 86400e3));
      return json({
        categories: cats, mains,
        usage: {
          products: recent.length,
          icons: count((p) => (p.icon ?? []) as unknown[]),
          mains: count((p) => (p.main ?? []) as unknown[]),
          icon_days: [...periods.reduce((m, d) => m.set(d, (m.get(d) ?? 0) + 1), new Map<number, number>()).entries()].sort((x, y) => y[1] - x[1]).map(([k, n]) => ({ k, n })),
        },
        icon_url: "https://img.echosting.cafe24.com/icon/product/global/{code}.gif",
      });
    }

    return json({ error: "unknown action" }, 400);
  } catch (e) {
    return json({ error: NET_RE.test(String(e)) ? userMsg(e) : String(e) }, 500);
  }
});
