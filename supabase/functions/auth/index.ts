// ═══════════════════════════════════════════════
// 대시보드 사용자 인증/관리 함수
//   POST {action:'login', id, password}
//     → {token, id, name, role, exp}
//   POST {action:'list_users', token}                     — 관리자 전용
//   POST {action:'add_user', token, id, name, password}   — 관리자 전용 (직원 추가)
//   POST {action:'delete_user', token, id}                — 관리자 전용 (직원 삭제)
//   POST {action:'change_password', token, old_password, new_password} — 본인
//   POST ?action=npm_block_sync (x-cron-secret) → 퇴사 처리로 막힌 계정·지워진 계정을 상품관리 시스템에도 맞춤 (2026-12-23, 삭제는 12-24 — DB 트리거 + 10분마다)
//   POST {action:'npm_sso', token}  → {token: SSO 토큰(2분)} — 상품관리 시스템(newproduct-manager) 같은 계정 로그인용 (2026-09-07)
//   POST {action:'sso_issue', token, aud?}  → {code}  — 에이전트 앱(dnrb-agents) 이동용 60초 일회용 코드 (2026-09-10)
//                                            aud:'ad-dashboard'(2026-09-11) = 친구 광고 대시보드용 — 교환 시 **전용 토큰**이 나온다
//   POST {action:'sso_redeem', code}  → {token, id, name, role, exp[, aud]} — 그 코드를 정식 토큰으로 교환 (일회용, 즉시 삭제)
//   POST {action:'verify', token}     → {id, name, role, exp, perms:{menus,actions}} — 외부 앱(친구 광고 대시보드) 서버가 매 요청 검증용 (2026-09-11).
//                                      **aud:'ad-dashboard' 전용 토큰만** 받는다(401 otherwise). 전용 토큰은 파생 키로 서명돼
//                                      우리 함수(db·wm-me 등)에서는 서명 불일치로 거부되므로, 외부 서버가 토큰을 보관해도
//                                      워크스페이스 데이터(급여 명세서 등)에 손댈 수 없다. 시크릿 공유 없음.
//
// app_users 테이블은 anon 정책이 없어 이 함수(service_role)로만 접근 가능.
// 필요 secret: AUTH_SECRET
// ═══════════════════════════════════════════════
import bcrypt from "npm:bcryptjs@2.4.3";
import { handleOptions, json, signAuthToken, verifyAuthTokenString, cacheGet, cacheSet, safeEqual, AUTH_MAX_AGE, authEffectiveExp, authGenOk } from "../_shared/util.ts";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = (Deno.env.get("SB_SERVICE_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"))!;
const TOKEN_TTL = AUTH_MAX_AGE; // 3일 (2026-09-28, 옛 7일) — 새 토큰엔 발급 시각 iat도 싣는다

// ── 외부 앱 전용 토큰 (aud) — AUTH_SECRET에서 파생한 키로 서명. 표준 토큰과 서명 키가 달라 서로 호환되지 않는다.
const AUD_ALLOWED = new Set(["ad-dashboard"]);
async function hmacAud(data: string, aud: string): Promise<string> {
  const base = Deno.env.get("AUTH_SECRET") ?? "";
  if (!base) throw new Error("AUTH_SECRET 미설정 — 토큰 서명·검증 불가");   // 비어 있으면 누구나 아는 키로 서명되므로 실패로 닫는다(보안 점검 2026-12-21)
  const secret = base + "|aud:" + aud;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}
interface AudUser { id: string; name: string; role: string; exp: number; aud: string; iat?: number; gen?: number }
async function signAudToken(user: AudUser): Promise<string> {
  const payload = btoa(unescape(encodeURIComponent(JSON.stringify(user))));
  return `${payload}.${await hmacAud(payload, user.aud)}`;
}
async function verifyAudToken(token: string): Promise<AudUser | null> {
  const dot = token.lastIndexOf(".");
  if (dot < 1) return null;
  const payload = token.slice(0, dot), sig = token.slice(dot + 1);
  let u: AudUser;
  try { u = JSON.parse(decodeURIComponent(escape(atob(payload)))) as AudUser; } catch { return null; }
  if (!u || !u.aud || !AUD_ALLOWED.has(u.aud)) return null;
  if (!safeEqual(await hmacAud(payload, u.aud), sig)) return null;
  if (!u.exp) return null;
  u.exp = authEffectiveExp(u);
  if (u.exp < Date.now()) return null;
  return u;
}

// 친구 광고 대시보드 접근 허용 여부 (2026-09-11 사용자 요청): 관리자는 항상, 그 외는 ad_dashboard_users에 등재된 계정만.
// sso_issue(aud)와 verify 양쪽에서 검사 → 목록에서 빼면 다음 요청부터 즉시 차단.
// 세부 권한(2026-09-11): perms = {menus:[…], actions:[…]} — 친구 앱이 화면 숨김 + 서버 검사에 쓴다. 관리자는 전부.
const AD_MENUS = ["home", "compare", "ptest", "atest", "abest", "admgr", "upload", "perf", "data", "shoot"];   // 친구 앱 실제 키 (2026-09-11 확인: atest 테스트 소재·abest 베스트소재)
const AD_ACTIONS = ["toggle", "budget", "upload", "creative", "delete"];
const AD_DEFAULT_PERMS = { menus: ["home", "compare", "ptest", "atest", "abest"], actions: [] as string[] };
type AdPerms = { menus: string[]; actions: string[] };
function normPerms(raw: unknown): AdPerms {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const pick = (v: unknown, allowed: string[]) => Array.isArray(v) ? v.map(String).filter((k) => allowed.includes(k)) : null;
  return { menus: pick(r.menus, AD_MENUS) ?? AD_DEFAULT_PERMS.menus, actions: pick(r.actions, AD_ACTIONS) ?? AD_DEFAULT_PERMS.actions };
}
async function audAllowed(aud: string, userId: string, role: string): Promise<AdPerms | null> {
  if (aud !== "ad-dashboard") return null;
  if (role === "admin") return { menus: [...AD_MENUS], actions: [...AD_ACTIONS] };
  const res = await usersRest(`ad_dashboard_users?user_id=eq.${encodeURIComponent(userId)}&select=user_id,perms`);
  const row = res.ok ? ((await res.json()) as Record<string, unknown>[])[0] : null;
  return row ? normPerms(row.perms) : null;
}

async function usersRest(path: string, init: RequestInit = {}): Promise<Response> {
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

async function getUser(id: string): Promise<Record<string, unknown> | null> {
  const res = await usersRest(`app_users?id=eq.${encodeURIComponent(id)}&select=*`);
  if (!res.ok) throw new Error("사용자 조회 실패 " + res.status);
  return (await res.json())[0] ?? null;
}

// 퇴사 처리한 직원의 계정(app_users.login_blocked — 근무 관리 비활성, DB 트리거가 맞춰 둠)은 로그인·토큰 발급·확인에서 없는 계정처럼 다룬다 (2026-10-11).
// 관리자 계정은 잠그지 않는다. 계정 관리(목록·역할 변경·삭제)는 getUser를 그대로 써서 차단된 계정도 다룰 수 있다.
// 로그인 세대 번호(app_users.session_gen — 비밀번호를 바꾸면 1 올라감, util authGenOk). 토큰을 만들 때 그 순간의 번호를 싣는다 (2026-11-27)
const genOf = (u: Record<string, unknown> | null) => { const n = Number(u?.session_gen ?? 0); return Number.isInteger(n) ? n : 0; };
// 실패 횟수를 DB에서 한 번에 올린다(보안 점검 2026-12-21 — migrations/…_fail_bump). 읽고 나서 +1 하던 예전 방식은 요청을 한꺼번에 보내면 횟수를 넘겨 시도할 수 있었다.
//   돌려주는 값 = 올린 뒤 횟수. DB 호출이 실패하면 null(로그인 자체를 막지는 않는다 — 그때는 계정 조회도 실패한다).
async function failBump(key: string, windowMs: number, delta = 1): Promise<number | null> {
  try {
    const r = await fetch(`${SB_URL}/rest/v1/rpc/fail_bump`, {
      method: "POST",
      headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ p_key: key, p_window_ms: windowMs, p_delta: delta }),
    });
    if (!r.ok) { console.error("fail_bump 실패", r.status); return null; }
    const n = await r.json();
    return typeof n === "number" ? n : null;
  } catch (e) { console.error("fail_bump 오류", String(e).slice(0, 120)); return null; }
}
async function failClear(key: string): Promise<void> {
  try { await usersRest(`api_cache?cache_key=eq.${encodeURIComponent(key)}`, { method: "DELETE", headers: { Prefer: "return=minimal" } }); } catch { /* 무시 */ }
}

// 새 비밀번호 규칙 (보안 점검 2026-12-21, 옛 4자): 8자 이상 · 아이디와 같거나 너무 흔한 것은 거절. 이미 쓰던 비밀번호로 로그인하는 것은 그대로 된다.
const PW_MIN = 8;
const PW_COMMON = new Set(["12345678", "123456789", "1234567890", "11111111", "00000000", "87654321", "password", "password1", "qwer1234", "qwerty123", "1q2w3e4r", "asdf1234", "abcd1234", "a1234567", "danarobe", "danarobe1", "danarobe1234", "dnrb1234", "admin1234"]);
function pwError(pw: string, id: string): string | null {
  if (pw.length < PW_MIN) return `비밀번호는 ${PW_MIN}자 이상이어야 합니다`;
  if (pw.length > 100) return "비밀번호가 너무 깁니다";
  const low = pw.toLowerCase(), lid = String(id || "").toLowerCase();
  if (/^(.)\1+$/.test(pw) || PW_COMMON.has(low) || (lid && (low === lid || low === lid + lid || (low.startsWith(lid) && /^[0-9!@#]*$/.test(low.slice(lid.length))))))
    return "너무 쉬운 비밀번호예요 — 아이디와 같거나 흔한 비밀번호는 쓸 수 없어요";
  return null;
}

const isBlocked = (u: Record<string, unknown> | null) => !!u && u.login_blocked === true && String(u.role) !== "admin";
async function getActiveUser(id: string): Promise<Record<string, unknown> | null> {
  const u = await getUser(id);
  return isBlocked(u) ? null : u;
}

// ── 퇴사 처리 → 상품관리 시스템 계정도 막기·풀기 (2026-12-23 대표 요청 "워크스페이스에서 퇴사 처리하면 상품관리시스템 계정도 자동으로") ──
//   상품관리 시스템은 계정을 따로 둬서(users.is_active), 여기서 퇴사 처리해도 저쪽에 로그인해 둔 브라우저(쿠키 30일)는 계속 열렸다.
//   이 함수가 '여기 아이디 전부(all) + 그중 로그인이 막힌 아이디(blocked — 관리자 제외, isBlocked 와 같은 기준)'를
//   상품관리 /api/dnrb-block 에 보낸다(연동 비밀키 NPM_SYNC_SECRET). 저쪽이 같은 아이디 계정을 끄거나(퇴사) 다시 켠다(재직으로 돌림).
//   부르는 곳: DB 트리거(app_users.login_blocked 가 바뀐 순간) + pg_cron 10분마다(놓친 것 맞추기) — 둘 다 x-cron-secret 으로만.
//   몇 번을 불러도 결과가 같다(전체 목록을 보내는 방식). 계정 목록을 못 읽으면 아무것도 보내지 않는다(빈 목록으로 한꺼번에 풀리지 않게).
//   알림(관리자에게): 실제로 꺼지거나 켜진 계정이 있을 때 한 번 · 30분 넘게 계속 실패할 때 하루 한 번. 아이디가 qa_ 로 시작하면 알리지 않는다(시험용).
//   계정 삭제(2026-12-24 대표 요청): 지워진 계정은 app_users 에 없어 위 목록만으로는 알 수 없다 → DB 트리거가 지워진 아이디를 표 npm_block_deleted 에
//   적어 두고, 여기서 그 아이디를 all·blocked 에 함께 넣어 보낸다(저쪽은 퇴사와 똑같이 끔). 저쪽이 받으면 그 줄을 지우고, 지워진 아이디를 뺀 목록을
//   한 번 더 보내 '퇴사 처리로 꺼짐' 표시만 뗀다 — 워크스페이스에 계정이 없으니 저쪽 [활성화]가 잠기면 풀 길이 없어서(꺼진 채, 켤지는 사람이 정함).
//   그 줄은 '아직 못 전한 것'만 담는다: 못 전하면 남아 10분 뒤 다시, 같은 아이디로 계정을 다시 만들었으면 끄지 않고 줄만 버린다.
const NPM_URL = (Deno.env.get("NPM_URL") ?? "https://newproduct-manager.vercel.app").replace(/\/+$/, "");
const NPM_BLOCK_FAIL_KEY = "npmblock:fail";
async function npmBlockNotify(rows: Record<string, unknown>[], message: string): Promise<void> {
  const admins = rows.filter((u) => String(u.role) === "admin" && !String(u.id).startsWith("qa_")).map((u) => String(u.id));
  if (!admins.length) return;
  try {
    await usersRest("notifications", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(admins.map((id) => ({ user_id: id, actor_name: "자동 연동", message, link_menu: "users", read: false }))) });
  } catch { /* 알림 실패는 결과를 바꾸지 않는다 */ }
}
async function npmBlockFailed(rows: Record<string, unknown>[], why: string): Promise<void> {
  console.error("npm_block_sync 실패", why.slice(0, 200));
  try {
    const now = Date.now();
    const r = await usersRest(`api_cache?cache_key=eq.${encodeURIComponent(NPM_BLOCK_FAIL_KEY)}&select=payload`);
    const cur = r.ok ? ((await r.json())[0]?.payload as { first?: number; notified?: number } | undefined) : undefined;
    const first = Number(cur?.first) || now, notified = Number(cur?.notified) || 0;
    const tell = now - first >= 30 * 60e3 && now - notified >= 24 * 3600e3;
    await usersRest(`api_cache?on_conflict=cache_key`, { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ cache_key: NPM_BLOCK_FAIL_KEY, payload: { first, notified: tell ? now : notified }, created_at: new Date().toISOString() }) });
    if (tell) await npmBlockNotify(rows, "상품관리시스템에 퇴사·삭제한 계정을 자동으로 막는 연결이 30분 넘게 실패하고 있어요. 그동안 퇴사 처리하거나 삭제한 직원은 상품관리시스템 › 사용자 관리에서 직접 비활성화해 주세요.");
  } catch { /* 무시 */ }
}
async function npmBlockSync(req: Request): Promise<Response> {
  const cron = Deno.env.get("CRON_SECRET") ?? "";
  if (!cron || !safeEqual(req.headers.get("x-cron-secret") ?? "", cron)) return json({ error: "접근 권한이 없습니다" }, 403);
  const secret = Deno.env.get("NPM_SYNC_SECRET") ?? "";
  if (!secret) return json({ error: "연동 키가 설정되지 않았습니다" }, 500);
  const res = await usersRest(`app_users?select=id,name,role,login_blocked&limit=5000`);
  const rows = res.ok ? await res.json() as Record<string, unknown>[] : null;
  if (!Array.isArray(rows) || !rows.length) return json({ error: "계정 목록을 읽지 못했습니다" }, 500);
  const all = rows.map((u) => String(u.id));
  const blocked = rows.filter((u) => isBlocked(u)).map((u) => String(u.id));
  // 지워진 계정(아직 못 전한 것). 이 표를 못 읽어도 퇴사 맞추기는 그대로 한다 — 줄은 남아 있으니 다음 실행이 전한다.
  let gone: { id: string; name: string; deleted_at: string }[] = [];
  let goneRead = true;
  try {
    const g = await usersRest(`npm_block_deleted?select=id,name,deleted_at&order=deleted_at.asc&limit=500`);
    if (g.ok) gone = (await g.json() as Record<string, unknown>[]).map((x) => ({ id: String(x.id), name: String(x.name ?? x.id), deleted_at: String(x.deleted_at) }));
    else goneRead = false;
  } catch { goneRead = false; }
  if (!goneRead) console.error("npm_block_sync 삭제 기록을 읽지 못함");
  const live = new Set(all);
  const goneNew = gone.filter((x) => !live.has(x.id));          // 끌 것 — 같은 아이디가 다시 생겼으면(live) 끄지 않는다
  const goneIds = goneNew.map((x) => x.id);
  const post = (a: string[], b: string[]) => fetch(`${NPM_URL}/api/dnrb-block`, { method: "POST", headers: { "Content-Type": "application/json", "x-sync-secret": secret }, body: JSON.stringify({ all: a, blocked: b }), signal: AbortSignal.timeout(25000) });
  let out: Response;
  try {
    out = await post([...all, ...goneIds], [...blocked, ...goneIds]);
  } catch (e) {
    await npmBlockFailed(rows, "연결 실패 " + String(e));
    return json({ error: "상품관리 시스템에 연결하지 못했습니다" }, 502);
  }
  const d = await out.json().catch(() => ({})) as { ok?: boolean; blocked?: unknown; unblocked?: unknown; cleared?: unknown };
  if (!out.ok || d.ok !== true) {
    await npmBlockFailed(rows, `응답 ${out.status}`);
    return json({ error: "상품관리 시스템이 받지 못했습니다", status: out.status }, 502);
  }
  try { await usersRest(`api_cache?cache_key=eq.${encodeURIComponent(NPM_BLOCK_FAIL_KEY)}`, { method: "DELETE", headers: { Prefer: "return=minimal" } }); } catch { /* 무시 */ }
  // 전한 삭제 기록은 지운다(읽은 그 줄만 — 그 사이 같은 아이디가 또 지워져 새로 적힌 줄은 시각이 달라 남는다). 다시 생긴 아이디의 줄도 버린다.
  let goneLeft = 0;
  for (const x of gone) {
    try {
      const r = await usersRest(`npm_block_deleted?id=eq.${encodeURIComponent(x.id)}&deleted_at=eq.${encodeURIComponent(x.deleted_at)}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
      if (!r.ok) goneLeft++;
    } catch { goneLeft++; }
  }
  // 지워진 아이디를 뺀 목록을 한 번 더 — 저쪽이 방금 끈 계정의 '퇴사 처리로 꺼짐' 표시만 뗀다(꺼진 채). 실패해도 10분 뒤 실행이 같은 일을 한다.
  let flagCleared: number | null = null;
  if (goneIds.length) {
    try {
      const r2 = await post(all, blocked);
      const d2 = await r2.json().catch(() => ({})) as { ok?: boolean; cleared?: unknown };
      if (r2.ok && d2.ok === true) flagCleared = Number(d2.cleared) || 0;
    } catch { /* 다음 실행이 한다 */ }
  }
  const names = new Map(rows.map((u) => [String(u.id), String(u.name ?? u.id)]));
  for (const x of goneNew) names.set(x.id, x.name);
  const goneSet = new Set(goneIds);
  const pick = (v: unknown) => (Array.isArray(v) ? v.map(String) : []).filter((id) => !id.startsWith("qa_"));
  const offAll = Array.isArray(d.blocked) ? d.blocked.map(String) : [];
  const off = pick(offAll.filter((id) => !goneSet.has(id))), offGone = pick(offAll.filter((id) => goneSet.has(id))), on = pick(d.unblocked);
  const label = (ids: string[]) => ids.map((id) => names.get(id) ?? id).join(", ");
  if (off.length) await npmBlockNotify(rows, `퇴사 처리로 상품관리시스템 계정도 자동으로 꺼졌어요: ${label(off)}`);
  if (offGone.length) await npmBlockNotify(rows, `계정 삭제로 상품관리시스템 계정도 자동으로 꺼졌어요: ${label(offGone)}`);
  if (on.length) await npmBlockNotify(rows, `재직으로 바뀌어 상품관리시스템 계정이 다시 켜졌어요: ${label(on)}`);
  return json({
    ok: true, accounts: all.length, blocked_now: blocked.length, turned_off: offAll.length, turned_on: Array.isArray(d.unblocked) ? d.unblocked.length : 0,
    deleted_sent: goneIds.length, deleted_off: offAll.filter((id) => goneSet.has(id)).length, deleted_skipped: gone.length - goneNew.length, deleted_left: goneRead ? goneLeft : null, flag_cleared: flagCleared,
  });
}

Deno.serve(async (req) => {
  const opt = handleOptions(req);
  if (opt) return opt;

  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body.action ?? "");

    // ── 상품관리 시스템 계정 막기·풀기 맞추기 — DB 트리거·예약 작업이 주소의 ?action= 으로 부른다(x-cron-secret 으로만). 내용은 위 npmBlockSync
    if (action === "npm_block_sync" || new URL(req.url).searchParams.get("action") === "npm_block_sync") return await npmBlockSync(req);

    // ── 로그인 ──
    if (action === "login") {
      const id = String(body.id ?? "").trim();
      const password = String(body.password ?? "");
      if (!id || !password) return json({ error: "아이디와 비밀번호를 입력해주세요" }, 400);
      // 무차별 대입 방지 (보안 점검 2026-09-22 → 2026-12-21 고침): 15분 동안
      //   · 같은 곳(IP)에서 같은 아이디로 10번 틀리면 그곳만 잠금 — 남이 일부러 틀려도 다른 곳에서 로그인하는 본인은 안 막힌다
      //   · 한 아이디가 여러 곳에서 합쳐 50번 틀리면 아이디 전체 잠금 · 한 곳에서 30번(아이디 무관) 틀리면 그곳 잠금
      //   횟수는 비밀번호를 보기 **전에** DB에서 한 번에 올린다(fail_bump) — 요청을 한꺼번에 보내도 횟수를 넘길 수 없다. 맞으면 되돌린다.
      //   IP = 게이트웨이가 넣어 주는 값(요청에 x-forwarded-for를 직접 넣어도 바뀌지 않는 것을 2026-12-21 실측).
      const ipRaw = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
      const ip = /^[0-9a-fA-F:.]{3,45}$/.test(ipRaw) ? ipRaw : "noip";
      const LOCK_MS = 15 * 60 * 1000;
      const idKey = id.toLowerCase().slice(0, 64);
      const kIp = `loginfail:ip:${ip}`, kPair = `loginfail:pair:${idKey}|${ip}`, kId = `loginfail:id:${idKey}`;
      const tooMany = () => json({ error: "로그인 시도가 너무 많아요 — 15분 뒤 다시 시도해주세요" }, 429);
      const nIp = await failBump(kIp, LOCK_MS);
      if (nIp !== null && nIp > 30) return tooMany();
      const nPair = await failBump(kPair, LOCK_MS);
      if (nPair !== null && nPair > 10) return tooMany();
      const nId = await failBump(kId, LOCK_MS);
      if (nId !== null && nId > 50) return tooMany();
      const user = await getUser(id);
      if (!user || !bcrypt.compareSync(password, String(user.password_hash))) {
        return json({ error: "아이디 또는 비밀번호가 올바르지 않습니다" }, 401);
      }
      // 맞았으면 이번 시도는 실패가 아니므로 되돌린다(같은 곳·같은 아이디 기록은 지움)
      await Promise.all([failClear(kPair), failBump(kId, LOCK_MS, -1), failBump(kIp, LOCK_MS, -1)]);
      // 비밀번호가 맞을 때만 알려 준다(아이디만으로 퇴사 여부를 알 수 없게)
      if (isBlocked(user)) return json({ error: "퇴사 처리된 계정이라 로그인할 수 없어요 — 관리자에게 문의해주세요", blocked: true }, 403);
      const payload = {
        id: String(user.id), name: String(user.name),
        role: String(user.role), exp: Date.now() + TOKEN_TTL, iat: Date.now(), gen: genOf(user),
      };
      return json({ token: await signAuthToken(payload), ...payload });
    }

    // ── 상품관리 시스템 → 대시보드 로그인 토큰 발급 (2026-09-07, 서버 간): x-sync-secret(NPM_SYNC_SECRET)으로만.
    //    상품관리에 로그인한 사용자가 'DNRB 워크스페이스' 링크를 누르면 저쪽 서버가 그 아이디의 토큰을 요청한다.
    //    여기 없는 아이디(상품관리 전용 계정)면 404 → 저쪽이 로그인 화면으로 보낸다.
    if (action === "issue_for") {
      const secret = Deno.env.get("NPM_SYNC_SECRET") ?? "";
      if (!secret || !safeEqual(req.headers.get("x-sync-secret") ?? "", secret)) return json({ error: "접근 권한이 없습니다" }, 403);
      const user = await getActiveUser(String(body.id ?? "").trim());
      if (!user) return json({ error: "대시보드에 없는 계정" }, 404);
      const payload = { id: String(user.id), name: String(user.name), role: String(user.role), exp: Date.now() + TOKEN_TTL, iat: Date.now(), gen: genOf(user) };
      return json({ token: await signAuthToken(payload), ...payload });
    }

    // ── 에이전트 앱 SSO 코드 교환 (2026-09-10, 보안 검토 반영): 워크스페이스가 sso_issue로 받은 **60초 일회용 코드**를
    //    에이전트 앱이 주소 해시로 받아 여기서 정식 토큰으로 바꾼다. 7일짜리 토큰을 주소에 싣지 않으려는 것 —
    //    공용 PC 브라우저 기록에 남아도 이미 소진된 코드라 쓸모없다. 코드는 api_cache(sso:<code>)에 두고 교환 즉시 지운다.
    if (action === "sso_redeem") {
      const code = String(body.code ?? "");
      if (!/^[A-Za-z0-9_-]{20,80}$/.test(code)) return json({ error: "잘못된 코드" }, 400);
      const res = await usersRest(`api_cache?cache_key=eq.${encodeURIComponent("sso:" + code)}&select=payload,created_at`);
      const row = res.ok ? (await res.json())[0] : null;
      // 읽었으면 성공·실패와 무관하게 먼저 지운다 (일회용)
      if (row) await usersRest(`api_cache?cache_key=eq.${encodeURIComponent("sso:" + code)}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
      if (!row || Date.now() - new Date(row.created_at).getTime() > 60 * 1000) return json({ error: "코드가 만료됐거나 이미 사용됐습니다" }, 401);
      const rp = (row.payload ?? {}) as Record<string, unknown>;
      const user = await getActiveUser(String(rp.id ?? ""));
      if (!user) return json({ error: "로그인이 필요합니다" }, 401);
      const aud = String(rp.aud ?? "");
      if (aud) {   // 외부 앱 전용 토큰 — 우리 함수에서는 못 쓰는 파생 키 서명 (2026-09-11)
        const perms = await audAllowed(aud, String(user.id), String(user.role));
        if (!perms) return json({ error: "이 앱에 대한 접근 권한이 없습니다" }, 403);
        const payload: AudUser = { id: String(user.id), name: String(user.name), role: String(user.role), exp: Date.now() + TOKEN_TTL, iat: Date.now(), aud, gen: genOf(user) };
        return json({ token: await signAudToken(payload), ...payload, perms });
      }
      const payload = { id: String(user.id), name: String(user.name), role: String(user.role), exp: Date.now() + TOKEN_TTL, iat: Date.now(), gen: genOf(user) };
      return json({ token: await signAuthToken(payload), ...payload });
    }

    // ── 외부 앱 토큰 검증 (2026-09-11, 친구 광고 대시보드 서버가 매 요청 호출): aud 전용 토큰만. 계정 삭제·역할 변경 즉시 반영(DB 재조회).
    if (action === "verify") {
      const u = await verifyAudToken(String(body.token ?? ""));
      if (!u) return json({ error: "유효하지 않은 토큰" }, 401);
      const user = await getActiveUser(u.id);
      if (!user) return json({ error: "유효하지 않은 토큰" }, 401);
      if (!authGenOk(u.gen, user.session_gen)) return json({ error: "유효하지 않은 토큰" }, 401);   // 비밀번호를 바꾸기 전 토큰
      const perms = await audAllowed(u.aud, String(user.id), String(user.role));
      if (!perms) return json({ error: "이 앱에 대한 접근 권한이 없습니다" }, 403);
      return json({ id: String(user.id), name: String(user.name), role: String(user.role), exp: u.exp, aud: u.aud, perms });
    }

    // ── 에이전트용 외부 앱 토큰 (2026-10-27, 광고 운영 담당): dnrb-agents 함수가 AGENT_SECRET으로 대표 계정(admin)의 ad-dashboard 전용 토큰을 받아
    //    친구 광고 대시보드의 '어제 광고 보고서'(client-log state_get)를 읽는다. 파생 키 서명이라 우리 함수에선 못 쓰고, 친구 서버는 매 요청 verify로 확인한다.
    if (action === "sso_agent") {
      const agentSecret = Deno.env.get("AGENT_SECRET") ?? "";
      if (!agentSecret || !safeEqual(req.headers.get("x-agent-secret") ?? "", agentSecret)) return json({ error: "접근 권한이 없습니다" }, 403);
      const aud = String(body.aud ?? "");
      if (!AUD_ALLOWED.has(aud)) return json({ error: "알 수 없는 대상 앱" }, 400);
      const user = await getActiveUser(String(body.id ?? "admin").trim());
      if (!user) return json({ error: "대시보드에 없는 계정" }, 404);
      const perms = await audAllowed(aud, String(user.id), String(user.role));
      if (!perms) return json({ error: "이 앱에 대한 접근 권한이 없습니다" }, 403);
      const payload: AudUser = { id: String(user.id), name: String(user.name), role: String(user.role), exp: Date.now() + TOKEN_TTL, iat: Date.now(), aud, gen: genOf(user) };
      return json({ token: await signAudToken(payload), exp: payload.exp, id: payload.id, role: payload.role });
    }

    // ── 이하 액션은 로그인 토큰 필요 ──
    // 서명 검증 후 DB에서 계정 존재·현재 역할 재확인 (삭제된 계정 토큰 즉시 무효화)
    const me = await verifyAuthTokenString(String(body.token ?? ""));
    if (!me) return json({ error: "로그인이 필요합니다" }, 401);
    const meRow = await getActiveUser(me.id);
    if (!meRow) return json({ error: "로그인이 필요합니다" }, 401);
    if (!authGenOk(me.gen, meRow.session_gen)) return json({ error: "로그인이 필요합니다" }, 401);   // 비밀번호를 바꾸기 전 토큰 (2026-11-27)
    me.role = String(meRow.role);

    // ── 토큰 확인 (2026-09-22 보안 점검): 상품관리에서 #sso 해시로 넘어온 토큰을 클라이언트가 그대로 믿지 않고
    //    여기서 서명·만료·계정을 확인한 뒤 DB의 현재 이름·역할과 토큰 만료를 돌려준다.
    if (action === "me") return json({ id: me.id, name: String(meRow.name ?? me.id), role: me.role, exp: me.exp });

    // ── 상품관리 시스템 SSO 토큰 (2026-09-07): 대시보드 로그인 상태로 같은 아이디·이름·역할을 2분짜리 HMAC 토큰에 담아
    //    newproduct-manager /api/sso 로 넘긴다. 서명 키는 두 시스템이 이미 공유하는 NPM_SYNC_SECRET. 역할은 DB 원본값(logistics 구분 필요).
    if (action === "npm_sso") {
      const secret = Deno.env.get("NPM_SYNC_SECRET") ?? "";
      if (!secret) return json({ error: "연동 키가 설정되지 않았습니다" }, 500);
      const payload = JSON.stringify({ id: me.id, name: String(meRow.name ?? me.id), role: me.role, exp: Date.now() + 2 * 60 * 1000, n: crypto.randomUUID() });
      const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const body64 = b64url(new TextEncoder().encode(payload));
      const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const sig = b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body64))));
      return json({ token: `${body64}.${sig}` });
    }

    // ── 에이전트 앱 SSO 코드 발급 (2026-09-10): 로그인 상태에서 60초 일회용 코드. 짝은 위 sso_redeem.
    if (action === "sso_issue") {
      const aud = String(body.aud ?? "");
      if (aud && !AUD_ALLOWED.has(aud)) return json({ error: "알 수 없는 대상 앱" }, 400);
      if (aud && !(await audAllowed(aud, me.id, me.role))) return json({ error: "이 앱에 대한 접근 권한이 없습니다 — 관리자에게 요청하세요" }, 403);
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      const code = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const res = await usersRest(`api_cache?on_conflict=cache_key`, {
        method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({ cache_key: "sso:" + code, payload: aud ? { id: me.id, aud } : { id: me.id }, created_at: new Date().toISOString() }),
      });
      if (!res.ok) return json({ error: "코드 발급 실패 " + res.status }, 500);
      return json({ code, ttl_sec: 60 });
    }

    if (action === "change_password") {
      const user = await getUser(me.id);
      if (!user || !bcrypt.compareSync(String(body.old_password ?? ""), String(user.password_hash))) {
        return json({ error: "현재 비밀번호가 올바르지 않습니다" }, 401);
      }
      const newPw = String(body.new_password ?? "");
      const pwBad = pwError(newPw, me.id);
      if (pwBad) return json({ error: pwBad }, 400);
      const res = await usersRest(`app_users?id=eq.${encodeURIComponent(me.id)}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        // 번호를 1 올려 이 계정으로 이미 로그인된 다른 기기를 로그아웃시킨다 (2026-11-27)
        body: JSON.stringify({ password_hash: bcrypt.hashSync(newPw, 10), session_gen: genOf(user) + 1 }),
      });
      if (!res.ok) throw new Error("비밀번호 변경 실패 " + res.status);
      // 지금 이 기기는 새 번호의 토큰으로 바꿔 줘 로그인이 유지되게 (화면이 받아서 저장한다)
      const payload = { id: me.id, name: String(user.name), role: String(user.role), exp: Date.now() + TOKEN_TTL, iat: Date.now(), gen: genOf(user) + 1 };
      return json({ ok: true, token: await signAuthToken(payload), exp: payload.exp });
    }

    // 이름 목록만 — 로그인한 누구나 (@멘션 대상 찾기용, 2026-08-20. 역할·가입일 미포함)
    if (action === "list_names") {
      const res = await usersRest(`app_users?select=id,name&order=name.asc`);
      if (!res.ok) throw new Error("목록 조회 실패 " + res.status);
      return json({ users: await res.json() });
    }

    // ── 이하 관리자 전용 ──
    if (me.role !== "admin") return json({ error: "접근 권한이 없습니다" }, 403);

    if (action === "list_users") {
      const res = await usersRest(`app_users?select=id,name,role,created_at,birthday,login_blocked&order=created_at.asc`);
      if (!res.ok) throw new Error("목록 조회 실패 " + res.status);
      return json({ users: await res.json() });
    }

    if (action === "add_user") {
      const id = String(body.id ?? "").trim();
      const name = String(body.name ?? "").trim();
      const password = String(body.password ?? "");
      if (!id || !name) return json({ error: "아이디·이름을 입력해주세요" }, 400);
      const pwBad = pwError(password, id);
      if (pwBad) return json({ error: pwBad }, 400);
      if (await getUser(id)) return json({ error: "이미 존재하는 아이디입니다" }, 409);
      const res = await usersRest("app_users", {
        method: "POST",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ id, name, role: "staff", password_hash: bcrypt.hashSync(password, 10) }),
      });
      if (!res.ok) throw new Error("직원 추가 실패 " + res.status);
      return json({ ok: true });
    }

    // 권한 변경 (관리자/직원/CS팀). 본인 권한은 변경 불가 — 마지막 관리자 잠금 방지
    if (action === "set_role") {
      const id = String(body.id ?? "").trim();
      const role = String(body.role ?? "");
      if (!["admin", "staff", "cs", "logistics"].includes(role)) return json({ error: "잘못된 역할입니다" }, 400);   // 2026-11-10 marketer(마케터)는 staff(MD/컨텐츠)로 합침 — 새로 고를 수 없음   // logistics = 물류팀 (2026-08-27, 권한은 CS 동일)
      if (id === me.id) return json({ error: "본인의 권한은 변경할 수 없습니다" }, 400);
      if (!await getUser(id)) return json({ error: "존재하지 않는 아이디입니다" }, 404);
      const res = await usersRest(`app_users?id=eq.${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ role }),
      });
      if (!res.ok) throw new Error("권한 변경 실패 " + res.status);
      return json({ ok: true });
    }

    // 직원 비밀번호 바꿔 주기 (2026-11-02 사용자 요청) — 현재 비밀번호 없이 관리자가 새로 정함.
    // 관리자 계정은 대상에서 뺀다(삭제와 같은 이유 — 관리자끼리 서로 잠그지 못하게, 본인은 change_password).
    if (action === "reset_password") {
      const id = String(body.id ?? "").trim();
      const newPw = String(body.new_password ?? "");
      const target = await getUser(id);
      if (!target) return json({ error: "존재하지 않는 아이디입니다" }, 404);
      if (id === me.id) return json({ error: "본인 비밀번호는 '내 비밀번호 변경'에서 바꿔 주세요" }, 400);
      if (String(target.role) === "admin") return json({ error: "관리자 계정의 비밀번호는 여기서 바꿀 수 없습니다" }, 400);
      const pwBad = pwError(newPw, id);
      if (pwBad) return json({ error: pwBad }, 400);
      const res = await usersRest(`app_users?id=eq.${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        // 번호를 1 올려 그 직원의 기존 로그인을 모두 무효로 (2026-11-27)
        body: JSON.stringify({ password_hash: bcrypt.hashSync(newPw, 10), session_gen: genOf(target) + 1 }),
      });
      if (!res.ok) throw new Error("비밀번호 변경 실패 " + res.status);
      return json({ ok: true });
    }

    if (action === "delete_user") {
      const id = String(body.id ?? "").trim();
      const target = await getUser(id);
      if (!target) return json({ error: "존재하지 않는 아이디입니다" }, 404);
      if (String(target.role) === "admin") return json({ error: "관리자 계정은 삭제할 수 없습니다" }, 400);
      const res = await usersRest(`app_users?id=eq.${encodeURIComponent(id)}`, {
        method: "DELETE", headers: { Prefer: "return=minimal" },
      });
      if (!res.ok) throw new Error("직원 삭제 실패 " + res.status);
      // 권한 부여도 같이 지운다 (2026-10-08 취소·반품 접수, 2026-10-13 AI 에이전트·구매요청 담당자 추가) — 같은 아이디로 계정을 다시 만들었을 때 허용이 따라붙지 않게.
      // 광고 대시보드 허용(ad_dashboard_users)은 계정을 지우면 DB가 같이 지운다(on delete cascade).
      // 상품관리 시스템의 같은 아이디 계정은 DB 트리거(app_users_npm_block_deleted → npm_block_sync)가 끈다(2026-12-24).
      for (const t of ["cxl_users", "agent_users", "purchase_managers", "hire_users", "alba_leave_approvers", "npm_users"]) {
        await usersRest(`${t}?user_id=eq.${encodeURIComponent(id)}`, { method: "DELETE", headers: { Prefer: "return=minimal" } }).catch(() => null);
      }
      return json({ ok: true });
    }

    return json({ error: "unknown action" }, 400);
  } catch (e) {
    console.error("auth 오류", String(e).slice(0, 300));   // 자세한 내용은 서버 기록에만(보안 점검 2026-12-21)
    return json({ error: "서버에서 오류가 났어요 — 잠시 뒤 다시 시도해주세요" }, 500);
  }
});
