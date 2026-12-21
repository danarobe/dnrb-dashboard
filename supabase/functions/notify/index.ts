// ═══════════════════════════════════════════════
// @멘션 알림 생성 + 웹 푸시 발송 (2026-08-20)
//   POST { targets: [user_id...], actor_name, message, link_menu, title? }  — title(2026-09-21): 푸시 제목 지정(출장 여비 등 멘션이 아닌 알림용)
//   1) notifications 테이블에 수신자별 행 삽입 (앱 내 종 아이콘용)
//   2) 수신자의 push_subscriptions 전 기기로 웹 푸시 발송 (휴대폰 알림)
//      — 만료된 구독(404/410)은 자동 삭제
// 필요 secrets: VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT
// ═══════════════════════════════════════════════
import webpush from "npm:web-push@3.6.7";
import { handleOptions, json, verifyAuthToken, cacheGet, cacheSet } from "../_shared/util.ts";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = (Deno.env.get("SB_SERVICE_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"))!;

const rest = (path: string, init: RequestInit = {}) =>
  fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`,
      "Content-Type": "application/json", ...(init.headers ?? {}),
    },
  });

// 알려진 브라우저 푸시 서버(크롬·엣지·파이어폭스·사파리·윈도우)
const PUSH_HOSTS = [/(^|\.)googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];
function pushHostOk(endpoint: string): boolean {
  try { const u = new URL(String(endpoint)); return u.protocol === "https:" && PUSH_HOSTS.some((re) => re.test(u.hostname)); } catch { return false; }
}

Deno.serve(async (req) => {
  const opt = handleOptions(req);
  if (opt) return opt;

  const me = await verifyAuthToken(req);
  if (!me) return json({ error: "로그인이 필요합니다" }, 401);

  try {
    const { targets, actor_name, message, link_menu, title } = await req.json().catch(() => ({}));
    // 아이디 모양(영문·숫자·_ . @ -)만 받는다 — 아래 in.(…) 조건에 다른 글자가 섞여 받는 사람이 넓어지지 않게(보안 점검 2026-12-21)
    const ids = [...new Set((Array.isArray(targets) ? targets : []).map((t: unknown) => String(t)).filter((t: string) => /^[A-Za-z0-9_.@-]{1,64}$/.test(t)))].slice(0, 20) as string[];
    const msg = String(message ?? "").slice(0, 200);
    if (!ids.length || !msg) return json({ error: "targets, message 필수" }, 400);
    void actor_name;   // 클라이언트가 보낸 이름은 무시 — 사칭 방지 (보안 점검 2026-09-22)
    const actor = String(me.name || me.id).slice(0, 40);
    // 사용자별 시간당 60건 제한
    const rk = `notifyrate:${me.id}`;
    const rn = Number(((await cacheGet(rk, 60 * 60 * 1000)) as { n?: number } | null)?.n ?? 0);
    if (rn >= 60) return json({ error: "알림을 너무 많이 보냈어요 — 잠시 뒤 다시 시도해주세요" }, 429);
    await cacheSet(rk, { n: rn + 1 });
    const link = String(link_menu ?? "").slice(0, 20);

    // 1) 앱 내 알림 행 삽입
    const ins = await rest("notifications", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(ids.map((user_id) => ({ user_id, actor_name: actor, message: msg, link_menu: link }))),
    });
    if (!ins.ok) throw new Error("알림 저장 실패 " + ins.status);

    // 2) 웹 푸시 — 구독 기기가 있는 수신자에게만
    const pub = Deno.env.get("VAPID_PUBLIC_KEY") ?? "";
    const priv = Deno.env.get("VAPID_PRIVATE_KEY") ?? "";
    let pushed = 0, removed = 0;
    if (pub && priv) {
      webpush.setVapidDetails(Deno.env.get("VAPID_SUBJECT") ?? "mailto:admin@example.com", pub, priv);
      const subsRes = await rest(`push_subscriptions?user_id=in.(${ids.map((i) => `"${i}"`).join(",")})`);
      const subs = subsRes.ok ? await subsRes.json() : [];
      const payload = JSON.stringify({
        title: title ? String(title).slice(0, 60) : `${actor}님이 나를 언급했어요`,
        body: msg,
        url: `https://danarobe.github.io/dnrb-dashboard/${link ? "#" + link : ""}`,
      });
      await Promise.all(subs.map(async (s: { endpoint: string; p256dh: string; auth: string }) => {
        // 푸시 주소는 직원 기기가 등록한 값이라, 브라우저 회사의 푸시 서버(https)일 때만 보낸다 — 서버가 엉뚱한 주소로 요청하지 않게(보안 점검 2026-12-21)
        if (!pushHostOk(s.endpoint)) { console.error("push 주소 건너뜀"); return; }
        try {
          await webpush.sendNotification(
            { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload);
          pushed++;
        } catch (e) {
          const code = (e as { statusCode?: number }).statusCode ?? 0;
          if (code === 404 || code === 410) {   // 만료된 구독 정리
            await rest(`push_subscriptions?endpoint=eq.${encodeURIComponent(s.endpoint)}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
            removed++;
          } else console.error("push 실패", code, String(e).slice(0, 120));
        }
      }));
    }
    return json({ ok: true, saved: ids.length, pushed, removed });
  } catch (e) {
    console.error("notify 오류", String(e).slice(0, 300));
    return json({ error: "알림을 보내지 못했어요 — 잠시 뒤 다시 시도해주세요" }, 500);
  }
});
