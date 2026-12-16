// ═══════════════════════════════════════════════
// 자동 진열 (2026-12-08 대표 요청서 → 12-14 걷어냄 → 2026-12-16 되살림 + 매일 자동) — 분류의 추천상품 영역(Best Sellers)을 '최근 7일 주문 수 상위 10개'로
//
// 왜: 카페24 '상품 자동 진열'은 계정 전체 30개가 한도라, 못 넣은 분류는 Best Sellers가 갱신되지 않는다.
//     그 분류를 워크스페이스가 갱신한다 — 버튼(관리자) + **매일 한 번 자동**(runDaily — '매일 자동 분류'로 고른 분류만).
//     매일 자동은 index.ts 의 refresh(pg_cron c24p-refresh-daily, 매일 03:10 KST)가 토큰을 갱신한 뒤 이어서 부른다 — 새 예약을 만들지 않았다.
// 규칙(카페24 자동 진열 설정과 같게): 영역 = 추천상품(display_group 2) · 한국몰(shop_no 1) · 10개 · 주문 수 많은 순 ·
//     집계 = 오늘 포함 7일 전부터 오늘까지(카페24 자동 진열 결과와 대조해 맞춘 구간 — 2026-12-08 실측) ·
//     대상 = 그 분류의 일반상품 목록에 있고 진열함·판매함인 상품 가운데 그 기간에 주문이 1건 이상인 것.
// 건드리지 않는 것: 일반상품 목록(1)·신상품 영역(3)·분류의 진열방식·상품의 진열/판매/분류 소속·다른 몰.
//
// 이 파일은 카페24에 직접 요청하지 않는다 — 읽기·쓰기는 index.ts 가 넘겨준 함수(deps)로만 한다.
//   쓰기 통로는 index.ts 의 c24pRecWrite 하나(주소·영역·몰 고정, 제외 분류·관리자 확인은 recGuard 가 다시 검사).
//   주문 수는 cafe24-analytics 의 summary 를 그대로 쓴다(새로 집계하지 않음) — 부른 사람의 로그인 토큰(매일 자동은 x-cron-secret)을 그대로 넘긴다.
//
// 액션 (모두 관리자 로그인만)
//   GET  ?action=autod_state                  분류 목록·설정·카페24 자동 진열 목록·분류별 마지막 실행
//   POST ?action=autod_preview {category_no}  지금 추천상품 vs 새로 진열될 상품 (읽기만)
//   POST ?action=autod_run {category_no, expect[]}   진열 실행 — expect(미리보기에서 본 목록)와 다시 계산한 목록이 다르면 409
//   POST ?action=autod_revert {category_no, run_id}  직전 목록으로 되돌리기 — run_id(화면이 본 마지막 기록)가 최신이 아니면 409
//   GET  ?action=autod_log[&category_no=]     실행 기록
//   POST ?action=autod_config {targets[]}     매일 자동으로 바꿀 분류 저장(카페24 자동 진열 중인 분류는 못 넣음)
// 제외 분류: 예전의 '제외 분류 설정'은 없앴다 — 카페24 자동 진열 목록을 실행 때마다 다시 읽어 그 분류만 막는다(못 읽으면 실행 안 함).
// ═══════════════════════════════════════════════
import { json } from "../_shared/util.ts";

export type RecRow = { product_no: number; sequence_no: number; auto_sort: boolean; fixed_sort: boolean; sold_out: boolean; not_for_sale: boolean };
export type RecGuard = { catNo: number; role: string; members: Set<number>; current: Set<number>; at: number };
export type AdUser = { id: string; name: string; role: string };
export type AdExcluded = { live: number[]; liveError: string | null; count: number; days: number };
export type AdDeps = {
  get(path: string): Promise<Record<string, unknown>>;
  sb(path: string, init?: RequestInit): Promise<Response>;
  recList(catNo: number, group: 1 | 2 | 3): Promise<RecRow[]>;
  recGuard(catNo: number, user: AdUser): Promise<RecGuard>;
  recWrite(op: "add" | "remove", catNo: number, productNo: number, guard: RecGuard, who: { name: string }): Promise<void>;
  excluded(): Promise<AdExcluded>;
};

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const nonce = () => `_=${Date.now()}${Math.floor(Math.random() * 1000)}`;   // 카페24 읽기 저장본(캐시) 피하기 — 같은 주소는 몇 분 전 결과가 나온다(실측)
const kstToday = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
function addDays(d: string, n: number): string {
  const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10);
}
const nos = (rows: RecRow[]) => rows.map((r) => r.product_no);
const sameList = <T>(a: T[], b: T[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const slim = (rows: RecRow[]) => rows.map((r) => `${r.product_no}:${r.sequence_no}:${r.auto_sort ? 1 : 0}${r.fixed_sort ? 1 : 0}${r.sold_out ? 1 : 0}${r.not_for_sale ? 1 : 0}`);

type Info = { name: string; display: string; selling: string; img: string };
async function productInfo(deps: AdDeps, list: number[]): Promise<Map<number, Info>> {
  const out = new Map<number, Info>();
  const uniq = [...new Set(list)];
  for (let i = 0; i < uniq.length; i += 100) {
    const b = await deps.get(`/admin/products?shop_no=1&product_no=${uniq.slice(i, i + 100).join(",")}&fields=product_no,product_name,display,selling,list_image&limit=100&${nonce()}`);
    for (const p of (b.products ?? []) as Record<string, unknown>[]) {
      out.set(Number(p.product_no), { name: String(p.product_name ?? ""), display: String(p.display ?? ""), selling: String(p.selling ?? ""), img: String(p.list_image ?? "") });
    }
  }
  return out;
}

// 주문 수 = cafe24-analytics summary 결과 그대로 (요청서 6절). 부른 관리자의 로그인 토큰으로 부른다(매일 자동은 x-cron-secret — 저쪽 viaCron 에 summary 추가).
const MIN_ROWS = 30;   // 집계가 이보다 적으면 비정상으로 보고 아무것도 바꾸지 않는다(8일치면 보통 수백 개)
async function orderCounts(req: Request, start: string, end: string): Promise<Map<number, { orders: number; qty: number }>> {
  let res: Response;
  try {
    res = await fetch(`${SB_URL}/functions/v1/cafe24-analytics?action=summary&start_date=${start}&end_date=${end}`, {
      headers: { apikey: req.headers.get("apikey") ?? "", Authorization: req.headers.get("authorization") ?? "", "x-auth-token": req.headers.get("x-auth-token") ?? "", "x-cron-secret": req.headers.get("x-cron-secret") ?? "" },
    });
  } catch { throw new Error("주문 수 집계를 읽지 못했어요 — 잠시 뒤 다시 눌러 주세요"); }
  const body = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok || !Array.isArray(body.rows)) throw new Error("주문 수 집계를 읽지 못했어요 — " + String(body.error ?? res.status).slice(0, 160));
  const m = new Map<number, { orders: number; qty: number }>();
  for (const r of body.rows as Record<string, unknown>[]) m.set(Number(r.product_no), { orders: Number(r.order_count) || 0, qty: Number(r.order_qty) || 0 });
  if (m.size < MIN_ROWS) throw new Error(`주문 수 집계가 비정상적으로 적어요(${m.size}개) — 바꾸지 않았어요`);
  return m;
}

async function categoryOf(deps: AdDeps, catNo: number): Promise<Record<string, unknown> | null> {
  try {
    const b = await deps.get(`/admin/categories/${catNo}?shop_no=1&fields=category_no,category_name,category_depth,parent_category_no,use_display,full_category_name&${nonce()}`);
    const c = b.category as Record<string, unknown> | undefined;
    return c && Number(c.category_no) === catNo ? c : null;
  } catch (e) {
    if (/카페24 404/.test(String(e))) return null;
    throw e;
  }
}
function fullName(c: Record<string, unknown>): string {
  const f = (c.full_category_name ?? {}) as Record<string, unknown>;
  const parts = ["1", "2", "3", "4"].map((k) => String(f[k] ?? "").trim()).filter(Boolean);
  return parts.length ? parts.join(" › ") : String(c.category_name ?? "").trim();
}

type Plan = {
  category: { no: number; name: string; full_name: string; use_display: boolean };
  blocked: { reason: string; message: string } | null;
  period: { start: string; end: string; days: number };
  rule: { count: number; days: number };
  general_count: number; eligible_count: number; with_orders_count: number;
  current: { no: number; name: string; img: string; orders: number; in_general: boolean; on_sale: boolean }[];
  next: { no: number; name: string; img: string; orders: number; qty: number; rank: number; in_current: boolean }[];
  same: boolean;
  g1: RecRow[]; g2: RecRow[];
  counts: Map<number, { orders: number; qty: number }>; info: Map<number, Info>;   // 내부용(응답에 안 실음) — 전·후 비교에 사진·주문 수를 붙일 때 씀
};

async function makePlan(deps: AdDeps, req: Request, catNo: number): Promise<Plan | null> {
  const cat = await categoryOf(deps, catNo);
  if (!cat) return null;
  const ex = await deps.excluded();
  const blocked = ex.live.includes(catNo)
    ? { reason: "cafe24_auto", message: "카페24 자동 진열 중인 분류예요 — 카페24가 2시간마다 알아서 바꾸고 있어 여기서는 바꾸지 않아요." }
    : ex.liveError
      ? { reason: "live_unknown", message: "카페24 자동 진열 목록을 읽지 못해 실행할 수 없어요 — 잠시 뒤 다시 눌러 주세요." }
      : null;
  const today = kstToday();
  const period = { start: addDays(today, -ex.days), end: today, days: ex.days };
  const [g1, g2, counts] = await Promise.all([deps.recList(catNo, 1), deps.recList(catNo, 2), orderCounts(req, period.start, period.end)]);
  const info = await productInfo(deps, [...nos(g1), ...nos(g2)]);
  const general = new Set(nos(g1));
  const onSale = (n: number) => info.get(n)?.display === "T" && info.get(n)?.selling === "T";
  const eligible = [...general].filter(onSale);
  const ranked = eligible
    .map((n) => ({ no: n, orders: counts.get(n)?.orders ?? 0, qty: counts.get(n)?.qty ?? 0 }))
    .filter((r) => r.orders > 0)
    .sort((a, b) => b.orders - a.orders || b.qty - a.qty || b.no - a.no);
  const cur = nos(g2);
  const next = ranked.slice(0, ex.count).map((r, i) => ({ ...r, name: info.get(r.no)?.name ?? "", img: info.get(r.no)?.img ?? "", rank: i + 1, in_current: cur.includes(r.no) }));
  return {
    category: { no: catNo, name: String(cat.category_name ?? "").trim(), full_name: fullName(cat), use_display: cat.use_display === "T" },
    blocked, period, rule: { count: ex.count, days: ex.days },
    general_count: g1.length, eligible_count: eligible.length, with_orders_count: ranked.length,
    current: cur.map((n) => ({ no: n, name: info.get(n)?.name ?? "", img: info.get(n)?.img ?? "", orders: counts.get(n)?.orders ?? 0, in_general: general.has(n), on_sale: onSale(n) })),
    next,
    // 추천 영역이 카페24 '자동정렬'이면 영역 안 순서는 카페24가 정한다(2026-12-16 연말룩 추천 116 실측 — 넣은 순서와 달리 최근 등록순) → 상품만 같으면 같은 목록으로 본다(매일 빼고 다시 넣지 않게)
    same: sameList(cur, next.map((r) => r.no)) || (g2.some((r) => r.auto_sort) && cur.length === next.length && next.every((r) => cur.includes(r.no))),
    g1, g2, counts, info,
  };
}
const planOut = (p: Plan) => { const { g1: _a, g2: _b, counts: _c, info: _d, ...rest } = p; return rest; };

// ── 실행 중 잠금(같은 분류를 두 사람이 동시에 누르는 일 막기) ──
async function lockTake(deps: AdDeps, catNo: number, by: string, again = true): Promise<boolean> {
  const k = `lock:${catNo}`;
  const r = await deps.sb(`autodisp_config?on_conflict=k`, { method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=representation" }, body: JSON.stringify({ k, v: { by }, at: new Date().toISOString(), by_name: by }) });
  if (r.ok && (await r.json()).length) return true;
  const cur = await deps.sb(`autodisp_config?k=eq.${encodeURIComponent(k)}&select=at`);
  const row = cur.ok ? (await cur.json())[0] : null;
  if (again && row && Date.now() - new Date(row.at).getTime() > 3 * 60e3) {   // 3분 넘은 잠금 = 끊긴 실행
    await deps.sb(`autodisp_config?k=eq.${encodeURIComponent(k)}&at=eq.${encodeURIComponent(row.at)}`, { method: "DELETE" });
    return await lockTake(deps, catNo, by, false);
  }
  return false;
}
async function lockFree(deps: AdDeps, catNo: number): Promise<void> {
  try { await deps.sb(`autodisp_config?k=eq.${encodeURIComponent(`lock:${catNo}`)}`, { method: "DELETE" }); } catch { /* 3분 뒤 저절로 풀림 */ }
}

// ── 추천 영역을 target 순서 그대로 만들기 ──
//   지금 있는 것을 모두 빼고 → 하나씩 넣는다. 카페24가 새로 넣은 상품을 목록의 어느 쪽에 두는지에 따라 넣는 순서가 달라서(add_order),
//   다시 읽은 결과가 정확히 거꾸로면 순서를 바꿔 한 번 더 한다. 중간에 끊기면 한 번 더 시도한다. 끝나면 항상 카페24에서 다시 읽어 돌려준다.
type AddOrder = "forward" | "reverse";
async function applyOnce(deps: AdDeps, catNo: number, user: AdUser, target: number[], order: AddOrder): Promise<{ after: RecRow[]; error: string | null }> {
  let error: string | null = null;
  try {
    const guard = await deps.recGuard(catNo, user);
    for (const n of guard.current) await deps.recWrite("remove", catNo, n, guard, { name: user.name });
    for (const n of order === "reverse" ? [...target].reverse() : target) await deps.recWrite("add", catNo, n, guard, { name: user.name });
  } catch (e) { error = String((e as Error)?.message ?? e).slice(0, 300); }
  return { after: await deps.recList(catNo, 2), error };
}
async function applyTarget(deps: AdDeps, catNo: number, user: AdUser, target: number[]): Promise<{ after: RecRow[]; error: string | null; attempts: number; order: AddOrder }> {
  const saved = await deps.sb(`autodisp_config?k=eq.add_order&select=v`);
  let order: AddOrder = saved.ok && (await saved.json())[0]?.v?.order === "forward" ? "forward" : "reverse";
  let res = await applyOnce(deps, catNo, user, target, order);
  let attempts = 1;
  if (!sameList(nos(res.after), target)) {
    const flipped = !res.error && target.length > 1 && sameList(nos(res.after), [...target].reverse());
    if (flipped) order = order === "reverse" ? "forward" : "reverse";
    if (flipped || res.error) { res = await applyOnce(deps, catNo, user, target, order); attempts = 2; }
    if (flipped && sameList(nos(res.after), target)) {
      await deps.sb(`autodisp_config?on_conflict=k`, { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ k: "add_order", v: { order }, at: new Date().toISOString(), by_name: "자동" }) });
    }
  }
  return { ...res, attempts, order };
}

type Item = { no: number; name: string; img: string; orders: number | null };
// 전·후 목록 = 번호·이름·사진·주문 수(그 실행의 집계 기간) — 화면의 '적용 전 / 후' 비교와 실행 기록에 쓴다(2026-12-09 대표 요청)
async function itemsOf(deps: AdDeps, list: number[], plan: Plan): Promise<Item[]> {
  const miss = list.filter((n) => !plan.info.has(n));
  if (miss.length) { try { for (const [n, i] of await productInfo(deps, miss)) plan.info.set(n, i); } catch { /* 이름·사진은 없어도 됨 */ } }
  return list.map((n) => ({ no: n, name: plan.info.get(n)?.name ?? "", img: plan.info.get(n)?.img ?? "", orders: plan.counts.get(n)?.orders ?? 0 }));
}

// 실행·되돌리기 공통: 앞뒤 목록 저장 → 바꾸기 → 다시 읽어 확인 → 기록
async function execute(deps: AdDeps, user: AdUser, kind: "run" | "revert", cat: { no: number; name: string }, target: number[], plan: Plan, note0: string): Promise<Record<string, unknown>> {
  const period = plan.period;
  const planned = await itemsOf(deps, target, plan);
  const [b1, b2, b3] = await Promise.all([deps.recList(cat.no, 1), deps.recList(cat.no, 2), deps.recList(cat.no, 3)]);
  const before = await itemsOf(deps, nos(b2), plan);
  let res: { after: RecRow[]; error: string | null; attempts: number; order: AddOrder };
  if (sameList(nos(b2), target)) res = { after: b2, error: null, attempts: 0, order: "reverse" };
  else res = await applyTarget(deps, cat.no, user, target);
  const [a1, a3] = await Promise.all([deps.recList(cat.no, 1), deps.recList(cat.no, 3)]);
  const afterNos = nos(res.after);
  const b1set = new Set(nos(b1)), a1set = new Set(nos(a1));
  const checks = {
    rec_match: sameList(afterNos, target),                                   // 추천상품이 예정 목록·순서 그대로
    rec_set_match: afterNos.length === target.length && target.every((n) => afterNos.includes(n)),   // 순서는 달라도 상품은 같음
    general_same: sameList(slim(b1), slim(a1)),          // 일반상품 목록(상품·순서·설정) 그대로
    general_before: b1.length, general_after: a1.length,
    general_added: [...a1set].filter((n) => !b1set.has(n)), general_removed: [...b1set].filter((n) => !a1set.has(n)),
    new_same: sameList(slim(b3), slim(a3)), new_before: b3.length, new_after: a3.length,
    attempts: res.attempts, add_order: res.order, changed: res.attempts > 0,
    // 분류의 진열방식이 '자동정렬'이면(목록 줄의 auto_sort) 추천 영역 안의 순서는 카페24 설정이 정한다 — 넣는 순서로 바꿀 수 없으므로 상품만 맞으면 정상으로 본다
    auto_sorted: res.after.some((r) => r.auto_sort),
  };
  const ok = (checks.rec_match || (checks.rec_set_match && checks.auto_sorted)) && checks.general_same && checks.new_same;
  const after = await itemsOf(deps, afterNos, plan);
  const note = [note0, res.attempts === 0 ? "이미 같은 목록이라 바꾼 것 없음" : "", res.error ? `중간 오류: ${res.error}` : ""].filter(Boolean).join(" · ") || null;
  const row = {
    category_no: cat.no, category_name: cat.name, kind, by_id: user.id, by_name: user.name,
    period_start: period?.start ?? null, period_end: period?.end ?? null,
    before_list: before, planned, after_list: after, ok, checks, note,
  };
  let runId: number | null = null, logged = true;
  try {
    const r = await deps.sb(`autodisp_runs`, { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
    if (r.ok) runId = Number((await r.json())[0]?.id) || null; else logged = false;
  } catch { logged = false; }
  return { ok, run_id: runId, logged, kind, category: cat, before, planned, after, checks, error: res.error, note };
}

// ── 매일 자동(2026-12-16) ──
//   대상 = autodisp_config k='daily' {targets[]}. 분류 하나가 실패해도 다음 분류는 계속. 결과는 k='daily_last' {at, results[]} 에 덮어쓴다(화면 맨 위에 보임).
//   바꾸지 않는 경우: 카페24 자동 진열 중 · 조건에 맞는 상품 0개 · 이미 같은 목록 · 주문 수 집계를 못 읽음 · 다른 실행이 진행 중.
const DAILY_USER: AdUser = { id: "cron", name: "매일 자동", role: "admin" };
async function loadTargets(deps: AdDeps): Promise<number[]> {
  const r = await deps.sb(`autodisp_config?k=eq.daily&select=v`);
  if (!r.ok) throw new Error("매일 자동 분류 설정을 읽지 못했어요");
  const t = (await r.json())[0]?.v?.targets;
  return (Array.isArray(t) ? t : []).map((n: unknown) => Number(n)).filter((n: number) => Number.isInteger(n) && n > 0 && n < 1e7);
}
export async function runDaily(deps: AdDeps, req: Request): Promise<Record<string, unknown>> {
  const at = new Date().toISOString(), t0 = Date.now();
  const results: Record<string, unknown>[] = [];
  let error: string | null = null;
  try {
    for (const catNo of await loadTargets(deps)) {
      let r: Record<string, unknown>;
      if (Date.now() - t0 > 100e3) r = { status: "skipped", message: "시간이 모자라 건너뜀" };
      else if (!(await lockTake(deps, catNo, DAILY_USER.name))) r = { status: "skipped", message: "다른 실행이 진행 중이라 건너뜀" };
      else {
        try {
          const plan = await makePlan(deps, req, catNo);
          if (!plan) r = { status: "failed", message: "카페24에 없는 분류" };
          else if (plan.blocked) r = { status: "skipped", name: plan.category.full_name, message: plan.blocked.message };
          else if (!plan.next.length) r = { status: "skipped", name: plan.category.full_name, message: "조건에 맞는 상품이 없어 그대로 둠" };
          else if (plan.same) r = { status: "same", name: plan.category.full_name, message: "이미 같은 목록" };
          else {
            const out = await execute(deps, DAILY_USER, "run", { no: catNo, name: plan.category.full_name }, plan.next.map((x) => x.no), plan, "매일 자동");
            r = { status: out.ok ? "done" : "failed", name: plan.category.full_name, run_id: out.run_id, message: out.ok ? `${plan.next.length}개 진열` : String(out.error ?? "실행 뒤 확인이 맞지 않음") };
          }
        } catch (e) { r = { status: "failed", message: String((e as Error)?.message ?? e).slice(0, 240) }; }
        finally { await lockFree(deps, catNo); }
      }
      results.push({ category_no: catNo, ...r });
    }
  } catch (e) { error = String((e as Error)?.message ?? e).slice(0, 240); }
  const v = { at, results, error };
  try { await deps.sb(`autodisp_config?on_conflict=k`, { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ k: "daily_last", v, at, by_name: DAILY_USER.name }) }); } catch { /* 기록 실패는 결과를 바꾸지 않음 */ }
  return v;
}

export async function handleAutodisp(action: string, req: Request, url: URL, user: AdUser, deps: AdDeps): Promise<Response> {
  if (user.role !== "admin") return json({ error: "관리자만 쓸 수 있습니다" }, 403);
  const body = req.method === "POST" ? await req.json().catch(() => ({})) as Record<string, unknown> : {};
  const catNo = Number(body.category_no ?? url.searchParams.get("category_no") ?? 0);
  const needCat = () => Number.isInteger(catNo) && catNo > 0 && catNo < 1e7;

  if (action === "autod_state") {
    const cats: Record<string, unknown>[] = [];
    for (let off = 0; off < 2000; off += 100) {
      const b = await deps.get(`/admin/categories?shop_no=1&limit=100&offset=${off}&fields=category_no,category_name,category_depth,parent_category_no,use_display&${nonce()}`);
      const rows = (b.categories ?? []) as Record<string, unknown>[];
      cats.push(...rows);
      if (rows.length < 100) break;
    }
    const ex = await deps.excluded();
    const lr = await deps.sb(`autodisp_runs?select=id,category_no,category_name,kind,by_name,at,ok&order=at.desc&limit=500`);
    const last: Record<string, unknown> = {};
    if (lr.ok) for (const r of await lr.json() as Record<string, unknown>[]) { const k = String(r.category_no); if (!last[k]) last[k] = r; }
    const dl = await deps.sb(`autodisp_config?k=eq.daily_last&select=v`);
    return json({
      categories: cats.map((c) => ({ no: Number(c.category_no), name: String(c.category_name ?? "").trim(), depth: Number(c.category_depth), parent: Number(c.parent_category_no), use_display: c.use_display === "T" })),
      targets: await loadTargets(deps), daily_last: dl.ok ? ((await dl.json())[0]?.v ?? null) : null,
      auto_live: ex.live, auto_live_error: ex.liveError, rule: { count: ex.count, days: ex.days }, last,
    });
  }

  if (action === "autod_preview") {
    if (!needCat()) return json({ error: "분류를 골라 주세요" }, 400);
    const plan = await makePlan(deps, req, catNo);
    if (!plan) return json({ error: "카페24에 없는 분류예요" }, 404);
    const lr = await deps.sb(`autodisp_runs?category_no=eq.${catNo}&select=id,kind,by_name,at,ok,before_list,note&order=at.desc&limit=1`);
    return json({ ...planOut(plan), last: lr.ok ? ((await lr.json())[0] ?? null) : null });
  }

  if (action === "autod_run" || action === "autod_revert") {
    if (req.method !== "POST") return json({ error: "POST만" }, 405);
    if (!needCat()) return json({ error: "분류를 골라 주세요" }, 400);
    if (!(await lockTake(deps, catNo, user.name))) return json({ error: "이 분류는 지금 다른 실행이 진행 중이에요 — 잠시 뒤 다시 눌러 주세요" }, 409);
    try {
      const plan = await makePlan(deps, req, catNo);
      if (!plan) return json({ error: "카페24에 없는 분류예요" }, 404);
      if (plan.blocked) return json({ error: plan.blocked.message, blocked: plan.blocked }, 409);
      const cat = { no: catNo, name: plan.category.full_name };
      if (action === "autod_run") {
        if (!plan.next.length) return json({ error: "조건에 맞는 상품이 없어 실행하지 않았어요(진열함·판매함이면서 최근 주문이 있는 상품 0개)", empty: true }, 409);
        const expect = Array.isArray(body.expect) ? body.expect.map((n) => Number(n)) : null;
        const target = plan.next.map((r) => r.no);
        if (!expect || !sameList(expect, target)) return json({ error: "미리보기 뒤에 순위가 바뀌었어요 — 새 목록을 확인하고 다시 눌러 주세요", changed: true, plan: planOut(plan) }, 409);
        const out = await execute(deps, user, "run", cat, target, plan, "");
        return json(out);
      }
      // 되돌리기 = 이 분류의 가장 최근 기록의 '바뀌기 전 목록'으로
      const lr = await deps.sb(`autodisp_runs?category_no=eq.${catNo}&select=id,before_list&order=at.desc&limit=1`);
      const lastRow = lr.ok ? (await lr.json())[0] : null;
      if (!lastRow) return json({ error: "이 분류는 실행 기록이 없어 되돌릴 목록이 없어요" }, 409);
      if (Number(body.run_id) !== Number(lastRow.id)) return json({ error: "그 사이 다른 실행이 있었어요 — 미리보기를 다시 눌러 직전 목록을 확인해 주세요", changed: true }, 409);
      const prev = ((lastRow.before_list ?? []) as { no: number; name: string }[]).filter((p) => Number.isInteger(Number(p.no)) && Number(p.no) > 0);
      const general = new Set(nos(plan.g1));
      const keep = prev.filter((p) => general.has(Number(p.no)));
      const dropped = prev.filter((p) => !general.has(Number(p.no)));
      const out = await execute(deps, user, "revert", cat, keep.map((p) => Number(p.no)), plan,
        `기록 #${lastRow.id}의 바뀌기 전 목록으로` + (dropped.length ? ` · 지금은 이 분류에 없는 상품 ${dropped.length}개는 뺌(${dropped.map((p) => p.no).join(",")})` : ""));
      return json({ ...out, dropped });
    } finally { await lockFree(deps, catNo); }
  }

  if (action === "autod_log") {
    const lim = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 30));
    const q = needCat() ? `category_no=eq.${catNo}&` : "";
    const r = await deps.sb(`autodisp_runs?${q}select=id,category_no,category_name,kind,by_name,at,period_start,period_end,before_list,planned,after_list,ok,checks,note&order=at.desc&limit=${lim}`);
    if (!r.ok) return json({ error: "실행 기록을 읽지 못했어요" }, 500);
    return json({ rows: await r.json() });
  }

  if (action === "autod_config") {
    if (req.method !== "POST") return json({ error: "POST만" }, 405);
    const raw = body.targets;
    if (!Array.isArray(raw) || raw.length > 30) return json({ error: "매일 자동 분류는 30개까지 고를 수 있어요" }, 400);
    const list = [...new Set(raw.map((n) => Number(n)))];
    if (list.some((n) => !Number.isInteger(n) || n <= 0 || n >= 1e7)) return json({ error: "분류 번호는 숫자만 적어 주세요" }, 400);
    const ex = await deps.excluded();
    if (ex.liveError) return json({ error: "카페24 자동 진열 목록을 읽지 못해 저장하지 않았어요 — 잠시 뒤 다시 눌러 주세요" }, 409);
    const dup = list.filter((n) => ex.live.includes(n));
    if (dup.length) return json({ error: `카페24 자동 진열 중인 분류는 넣을 수 없어요 (분류 번호 ${dup.join(", ")})` }, 409);
    const r = await deps.sb(`autodisp_config?on_conflict=k`, { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ k: "daily", v: { targets: list }, at: new Date().toISOString(), by_name: user.name }) });
    if (!r.ok) return json({ error: "설정을 저장하지 못했어요" }, 500);
    return json({ ok: true, targets: list });
  }

  return json({ error: "unknown action" }, 400);
}
