// ═══════════════════════════════════════════════
// 카페24 OAuth 인증 함수
//   POST ?action=start_url (관리자 로그인) → 카페24 동의 화면 주소 {url} — state는 서명·10분 만료
//   GET ?code=…&state=…   → 카페24가 돌아오는 redirect_uri — 서명된 state가 맞을 때만 토큰 교환·저장
//   GET ?action=status    (로그인) → 현재 토큰 상태 확인
//   ⚠ 보안 점검 2026-12-21: 예전에는 로그인 없이 start·status를 부를 수 있었고 state가 고정 글자('dnrb')라 확인하지 않았다.
//     이제 cafe24-product 와 같은 방식(관리자만 시작 · 서명된 state · 주소에 실려 온 글자는 되돌려 보여 주지 않음).
//
// 필요 환경변수 (supabase secrets set):
//   CAFE24_MALL_ID, CAFE24_CLIENT_ID, CAFE24_CLIENT_SECRET
// ═══════════════════════════════════════════════
import { handleOptions, json, getToken, saveToken, verifyAuthToken, safeEqual } from "../_shared/util.ts";

const MALL_ID = Deno.env.get("CAFE24_MALL_ID")!;
const CLIENT_ID = Deno.env.get("CAFE24_CLIENT_ID")!;
const CLIENT_SECRET = Deno.env.get("CAFE24_CLIENT_SECRET")!;
// mall.read_promotion(2026-09-12): 상품 전략 에이전트의 혜택(1+1·기간할인) 조회용 — 개발자센터 앱 권한에도 켜져 있어야 인증이 통과함
// mall.read_community (2026-09-18): 광고 소재 담당이 상품 후기 게시판(board 4, 알파리뷰가 동기화)을 읽는다.
//   ⚠ 개발자센터에서 UzeJXo 앱에 '게시판 읽기' 권한을 먼저 추가한 뒤 재연동해야 한다(권한 없는 상태로 재연동하면 invalid_scope).
// mall.write_order (2026-09-28): 반품 스캔의 '수거 완료' 처리(PUT orders/{id}/return|exchange/{claim_code} pickup_completed=T).
//   개발자센터 앱 권한에 '주문 쓰기'를 켠 뒤 '카페24 연동'으로 재연동해야 토큰에 반영된다. 권한을 켜기 전에 재연동하면 invalid_scope.
// ⚠ mall.write_product(상품 쓰기)는 넣지 않는다 (2026-09-29 사용자 결정 — 상품 삭제까지 포함하는 넓은 권한). 품절 재고 점검은 읽기만.
// mall.read_customer (2026-10-20): 고액 반품 관리의 '불량회원 · 특별 관리' 소메뉴 — 회원 조회(customers?member_id=)로 불량회원 설정 여부를 읽는다(읽기만).
//   개발자센터 UzeJXo 앱에 '회원(Customer) 읽기권한'을 켠 뒤 '카페24 연동'으로 재연동(사용자가 2026-10-20 밤에 켬).
// ⚠ mall.read_privacy(개인정보 읽기 — 특별관리회원 목록 customersprivacy?member_type=vip)는 **넣지 않는다**: 개발자센터 권한 목록에 '개인정보(Privacy)'가 없어(카페24가 사업자등록·개인정보 서약서 심사 뒤에만 열어 줌)
//   넣으면 재연동이 invalid_scope로 실패한다(2026-10-20 실측). 카페24 승인을 받아 권한이 생기면 그때 SCOPE에 더하고 재연동 — 서버 bigret_special은 권한이 생기면 자동으로 특별관리회원 모드.
const SCOPE = "mall.read_order,mall.write_order,mall.read_analytics,mall.read_category,mall.read_product,mall.read_promotion,mall.read_community,mall.read_customer";

const API_BASE = `https://${MALL_ID}.cafe24api.com/api/v2`;

// 연동 완료 응답
// 주의: Supabase 게이트웨이가 text/html 응답을 text/plain으로 강제 변환하므로
// HTML 페이지 대신 대시보드 리다이렉트(DASHBOARD_URL 설정 시) 또는
// UTF-8 BOM을 붙인 일반 텍스트(charset 헤더가 제거돼도 브라우저가 UTF-8로 인식)를 쓴다.
function doneResponse(): Response {
  const dash = Deno.env.get("DASHBOARD_URL");
  if (dash) return Response.redirect(`${dash}${dash.includes("?") ? "&" : "?"}cafe24=connected`, 302);
  return new Response(
    "\uFEFF✅ 카페24 연동 완료!\n\n이 창을 닫고 대시보드로 돌아가세요.",
    { headers: { "Content-Type": "text/plain; charset=utf-8" } },
  );
}

// ── state 서명: 연동 시작을 관리자 로그인으로만 열고, 돌아온 요청이 우리가 보낸 것인지 확인한다 ──
const b64u = (x: string) => btoa(x).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (x: string) => atob(x.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((x.length + 3) % 4));
async function stateHmac(data: string): Promise<string> {
  const secret = Deno.env.get("AUTH_SECRET") ?? "";
  if (!secret) throw new Error("AUTH_SECRET 미설정");
  // 로그인 토큰·상품 등록용 state와 섞이지 않게 파생 키 사용
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret + "|cafe24-oauth-state"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return b64u(String.fromCharCode(...new Uint8Array(sig)));
}
async function makeState(uid: string): Promise<string> {
  const body = b64u(unescape(encodeURIComponent(JSON.stringify({ uid, exp: Date.now() + 10 * 60 * 1000 }))));
  return `${body}.${await stateHmac(body)}`;
}
async function readState(st: string): Promise<{ uid: string } | null> {
  const [body, sig] = String(st || "").split(".");
  if (!body || !sig || !safeEqual(sig, await stateHmac(body))) return null;
  try {
    const o = JSON.parse(decodeURIComponent(escape(unb64u(body))));
    if (!o.exp || o.exp < Date.now()) return null;
    return { uid: String(o.uid) };
  } catch { return null; }
}
// 게이트웨이가 text/html을 text/plain으로 바꾸므로 BOM 붙인 일반 텍스트. 내용 추측(sniff)으로 HTML처럼 읽히지 않게 nosniff.
function textResponse(msg: string, status = 200): Response {
  return new Response(`\uFEFF${msg}`, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" } });
}

function selfUrl(_req: Request): string {
  // 이 함수 자신의 공개 URL (redirect_uri로 사용)
  // 주의: 엣지 런타임의 req.url은 프록시 내부 주소라 /functions/v1 경로와 https가 빠짐
  return `${Deno.env.get("SUPABASE_URL")!}/functions/v1/cafe24-oauth`;
}

async function exchangeToken(params: Record<string, string>): Promise<Record<string, unknown>> {
  const basic = btoa(`${CLIENT_ID}:${CLIENT_SECRET}`);
  const res = await fetch(`${API_BASE}/oauth/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(params),
  });
  const body = await res.json();
  if (!res.ok) {
    // 카페24가 준 오류 본문은 서버 기록에만 남긴다(부른 쪽에는 돌려주지 않음 — 보안 점검 2026-12-21)
    console.error("cafe24 token error", res.status, JSON.stringify(body).slice(0, 300));
    throw new Error(`cafe24 token error ${res.status}`);
  }
  return body;
}

async function persistToken(body: Record<string, unknown>): Promise<void> {
  // 카페24 응답: access_token(2시간), refresh_token(2주), expires_at, refresh_token_expires_at
  const now = Date.now();
  await saveToken({
    provider: "cafe24",
    access_token: String(body.access_token ?? ""),
    refresh_token: String(body.refresh_token ?? ""),
    expires_at: body.expires_at
      ? new Date(String(body.expires_at)).toISOString()
      : new Date(now + 2 * 3600 * 1000).toISOString(),
    refresh_expires_at: body.refresh_token_expires_at
      ? new Date(String(body.refresh_token_expires_at)).toISOString()
      : new Date(now + 14 * 24 * 3600 * 1000).toISOString(),
  });
}

Deno.serve(async (req) => {
  const opt = handleOptions(req);
  if (opt) return opt;

  const url = new URL(req.url);
  const action = url.searchParams.get("action");
  const code = url.searchParams.get("code");

  try {
    // ① 인증 시작 — 관리자 로그인으로만. 화면이 받은 주소를 새 창에서 연다.
    if (action === "start_url") {
      const me = await verifyAuthToken(req);
      if (!me) return json({ error: "로그인이 필요합니다" }, 401);
      if (me.role !== "admin") return json({ error: "카페24 연동은 관리자만 할 수 있습니다" }, 403);
      const authorize =
        `${API_BASE}/oauth/authorize?response_type=code` +
        `&client_id=${encodeURIComponent(CLIENT_ID)}` +
        `&state=${encodeURIComponent(await makeState(me.id))}` +
        `&redirect_uri=${encodeURIComponent(selfUrl(req))}` +
        `&scope=${encodeURIComponent(SCOPE)}`;
      return json({ url: authorize });
    }
    if (action === "start") {   // 옛 주소(로그인 없이 열리던 길) — 닫음
      return textResponse("카페24 연동은 워크스페이스에 관리자로 로그인한 뒤 [카페24 연동] 버튼으로 시작해 주세요.", 400);
    }

    // ② 카페24가 code를 들고 돌아옴 → 우리가 서명해 보낸 state일 때만 토큰 교환
    if (code) {
      const who = await readState(url.searchParams.get("state") ?? "");
      if (!who) return textResponse("연동 요청이 만료됐거나 올바르지 않습니다. 워크스페이스에서 [카페24 연동]을 다시 눌러 주세요.", 400);
      const body = await exchangeToken({
        grant_type: "authorization_code",
        code,
        redirect_uri: selfUrl(req),
      });
      await persistToken(body);
      return doneResponse();
    }

    // ③ 토큰 상태 확인 — 로그인한 사람만(화면 맨 위 '카페24: 연동됨' 표시용)
    if (action === "status") {
      const me = await verifyAuthToken(req);
      if (!me) return json({ error: "로그인이 필요합니다" }, 401);
      const t = await getToken("cafe24");
      if (!t?.refresh_token) return json({ connected: false });
      const refreshValid = !t.refresh_expires_at || new Date(t.refresh_expires_at) > new Date();
      return json({
        connected: refreshValid,
        expires_at: t.expires_at,
        refresh_expires_at: t.refresh_expires_at,
      });
    }

    // ④ 카페24가 오류를 들고 돌아온 경우 (권한 미승인·스코프 불일치·사용자 취소 등) — 주소에 실려 온 글자는 그대로 되돌려 보여 주지 않고 짧은 오류 코드만
    const oauthErr = url.searchParams.get("error");
    if (oauthErr) {
      const codeTxt = /^[a-z_]{1,40}$/.test(oauthErr) ? oauthErr : "unknown";
      const hint = /scope/.test(codeTxt)
        ? " → 개발자센터 앱의 권한 설정에 요청한 권한(프로모션 읽기 등)이 켜져 있고 저장됐는지 확인한 뒤 다시 연동하세요."
        : " → 워크스페이스에서 [카페24 연동]을 다시 눌러 주세요.";
      return textResponse(`카페24 연동 실패 (${codeTxt})${hint}`, 400);
    }
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    console.error("cafe24-oauth 오류", String(e).slice(0, 300));   // 자세한 내용은 서버 기록에만
    return json({ error: "서버에서 오류가 났어요 — 잠시 뒤 다시 시도해주세요" }, 500);
  }
});
