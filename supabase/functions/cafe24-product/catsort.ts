// ═══════════════════════════════════════════════
// 카테고리별 진열 (2026-12-15 대표 결정) — 분류의 '일반상품 목록' 순서를 단순한 규칙으로 정해 버튼으로 적용
//
// 왜: 예전 화면은 점수제(조회당 기대마진·보정 반품률…)와 설정 20여 개, 엑셀 내려받기·올리기라 상품팀이 쓰기 어려웠다.
// 규칙(한 문장으로 말할 수 있게):
//   ① 신상 = 진열·판매를 켠 지 fresh_days(기본 7)일 이하 — 최근에 켠 순서 (판매 재개 상품은 신상 아님)
//   ② 그다음 = 최근 7일(오늘 포함 7일 전 ~ 오늘, Best Sellers 와 같은 구간) 판매 수량 많은 순
//   ③ 판매 없는 상품 = 최근 등록 순(상품번호 큰 순)
//   ④ 시즌 제외로 지정한 상품 = 맨 아래
//   ⑤ Best Sellers(추천상품 영역) 1~best_skip(기본 4)위는 맨 위 줄에 이미 보이므로 아래 목록에서는 **2페이지에 섞어 넣는다**
//      (한 페이지 page_size = 12개 — 쇼핑몰 분류 화면 실측. 2페이지의 2·5·8·11번째 자리처럼 고르게. 2페이지가 안 생기는 작은 분류는 판매 중 상품의 끝에)
//   시즌 제외인데 그 기간에 팔려서 제외를 풀면 1~2페이지에 들 상품은 season_alerts 로 알려 준다(대표 요청 2026-12-15).
//   카페24가 화면에서 '판매 중 → 판매 안 함 → 품절' 묶음으로 다시 세우므로(2026-12-15 MEN 78 실측) 보낼 순서도 그 묶음 순으로 짠다.
//   마진·반품률은 순위에 쓰지 않는다(대표 결정 — '반품 많으면 한 단계 뒤로'는 나중에).
// 건드리지 않는 것: 추천상품(Best Sellers)·신상품 영역, 분류의 진열방식, 상품별 자동정렬·고정 설정, 상품의 진열/판매/분류 소속, 다른 몰.
//
// 이 파일은 카페24에 직접 요청하지 않는다 — 읽기·쓰기는 index.ts 가 넘겨준 함수(deps)로만.
//   쓰기 통로는 index.ts 의 c24pSortWrite 하나(일반상품 목록 순서 번호만, 관리자·사용자지정 분류·분류 소속은 sortGuard 가 다시 검사).
//   판매 수량은 cafe24-analytics 의 summary 를 그대로 쓴다 — 부른 사람의 로그인 토큰을 그대로 넘긴다.
//
// 순서를 적용하는 법(실측): PUT 한 번에 상품 1개, sequence=k 는 'k번째 자리에 끼워 넣기'. 1번 자리부터 끝까지 **전부** 보내야 보낸 순서 그대로 된다
//   (이미 제자리라고 건너뛰면 어긋난다 — 읽어 온 목록은 묶음 정렬 뒤의 화면 순서라 속 순서와 다를 수 있다).
//   상품이 많으면 오래 걸려서(60개 ≈ 14초) 한 요청에 STEP 개씩 나눠 보낸다: sort_start → sort_step … → 마지막 step 이 다시 읽어 확인·기록.
//
// 액션 (모두 관리자 로그인만)
//   GET  ?action=sort_state                         분류 목록(진열방식 포함)·설정·분류별 마지막 적용
//   POST ?action=sort_preview {category_no}         지금 순서 vs 새 순서 (읽기만) + 그 순서의 서명(sig)
//   POST ?action=sort_start {category_no, target[], ts, sig}   미리보기에서 본 순서 그대로 적용 시작 → {run_id, total}
//   POST ?action=sort_revert_start {category_no, run_id}       그 분류 가장 최근 기록의 '바뀌기 전 순서'로 되돌리기 시작
//   POST ?action=sort_step {run_id}                 다음 STEP 개 보내기 → {done, progress, total[, result]}
//   GET  ?action=sort_log                           기록 목록(순서 목록 빼고)   · ?action=sort_log_detail&run_id= 한 건의 전·후 순서
//   POST ?action=sort_config {fresh_days?, page_size?, best_skip?}   설정 저장(신상 기간 · 한 페이지 상품 수 · 2페이지로 보낼 Best 순위 수)
//   POST ?action=sort_pin {category_no, pins:[{product_no, position}]}   상품을 그 순위에 고정(분류별, 풀기 전까지 매번 그 자리)
//   POST ?action=sort_unpin {category_no, product_nos:[]}                 고정 풀기
//
// 고정(2026-12-17 대표 요청): 규칙 순서를 다 만든 뒤 판매 중 묶음에서 고정 상품을 빼고, 고정 순위가 작은 것부터 그 자리에 끼워 넣는다.
//   고정이 규칙보다 앞선다(시즌 제외·Best→2페이지여도 고정 자리). 품절·판매 안 함이면 카페24가 뒤로 보내므로 그동안은 쉰다(pin_off).
// 손으로 옮기기(이번 적용만): 화면에서 위·아래로 옮긴 순서를 sort_start 에 target 으로, 미리보기 순서는 base 로 보낸다.
//   서명은 base(미리보기 순서)로 확인하고, target 은 base 와 같은 상품 묶음인지만 본다(구성은 못 바꾸고 순서만).
// ═══════════════════════════════════════════════
import { json } from "../_shared/util.ts";

export type SortRow = { product_no: number; sequence_no: number; auto_sort: boolean; fixed_sort: boolean; sold_out: boolean; not_for_sale: boolean };
export type SortGuard = { catNo: number; role: string; members: Set<number>; at: number };
export type SortUser = { id: string; name: string; role: string };
export type SortCat = { no: number; name: string; full_name: string; use_display: boolean; type: string; ok: boolean };
export type SortDeps = {
  get(path: string): Promise<Record<string, unknown>>;
  sb(path: string, init?: RequestInit): Promise<Response>;
  list(catNo: number, group: 1 | 2 | 3): Promise<SortRow[]>;
  cat(catNo: number): Promise<SortCat | null>;
  lock(role: string, catNo: number): string | null;   // 이 역할이 이 분류에 적용할 수 없으면 그 까닭(MD/컨텐츠는 오늘출발 분류 불가 — 2026-12-22)
  guard(catNo: number, user: SortUser): Promise<SortGuard>;
  write(catNo: number, productNo: number, sequence: number, guard: SortGuard, who: { name: string }): Promise<void>;
  flush(): Promise<void>;
  sign(data: string): Promise<string>;
};

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const STEP = 40;                       // 한 요청에 보내는 상품 수
const SIG_TTL = 20 * 60e3;             // 미리보기 뒤 이 시간 안에 적용
const STALE = 3 * 60e3;
// 2026-12-28 대표 요청: 이 날 이전에 한 번도 적용한 적 없는 분류(NEW ARRIVALS 등)는 화면에 '적용하지 말아 주세요' 알림.
//   기준 시각을 고정해 둬서, 오늘 이후 누가 적용해도 알림은 그대로 남는다(알림만 — 적용 자체를 막지는 않음).
const TRIED_BEFORE = "2026-12-27T15:00:00Z";   // = 2026-12-28 00:00 한국 시간                // 진행 중인 기록이 이만큼 멈춰 있으면 끊긴 것으로 본다
const nonce = () => `_=${Date.now()}${Math.floor(Math.random() * 1000)}`;   // 카페24 읽기 저장본(캐시) 피하기
const kstToday = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
function addDays(d: string, n: number): string {
  const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10);
}
const nos = (rows: SortRow[]) => rows.map((r) => r.product_no);
const sameList = <T>(a: T[], b: T[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const sameSet = (a: number[], b: number[]) => a.length === b.length && new Set(a).size === a.length && a.every((n) => b.includes(n));
const slim = (rows: SortRow[]) => rows.map((r) => `${r.product_no}:${r.sequence_no}:${r.auto_sort ? 1 : 0}${r.fixed_sort ? 1 : 0}`);
// 카페24가 화면에서 세우는 묶음: 판매 중(0) → 판매 안 함(1) → 품절(2) → 품절이면서 판매 안 함(3)
// (3)은 2026-12-15 OUTER 첫 적용에서 드러남 — 전 분류 55개를 읽어 보니 이런 상품 6개가 모두 품절 묶음 뒤 맨 끝에 있었다
const tierOf = (r: SortRow) => r.sold_out ? (r.not_for_sale ? 3 : 2) : r.not_for_sale ? 1 : 0;
function tierSort(order: number[], rows: SortRow[]): number[] {
  const t = new Map(rows.map((r) => [r.product_no, tierOf(r)]));
  return order.map((n, i) => ({ n, i })).sort((a, b) => (t.get(a.n) ?? 0) - (t.get(b.n) ?? 0) || a.i - b.i).map((x) => x.n);
}

type Info = { name: string; img: string };
async function productInfo(deps: SortDeps, list: number[]): Promise<Map<number, Info>> {
  const out = new Map<number, Info>();
  const uniq = [...new Set(list)];
  for (let i = 0; i < uniq.length; i += 100) {
    const b = await deps.get(`/admin/products?shop_no=1&product_no=${uniq.slice(i, i + 100).join(",")}&fields=product_no,product_name,list_image&limit=100&${nonce()}`);
    for (const p of (b.products ?? []) as Record<string, unknown>[]) out.set(Number(p.product_no), { name: String(p.product_name ?? ""), img: String(p.list_image ?? "") });
  }
  return out;
}
// 판매 수량 = cafe24-analytics summary 결과 그대로. 부른 관리자의 로그인 토큰으로 부른다.
async function salesCounts(req: Request, start: string, end: string): Promise<Map<number, { orders: number; qty: number }>> {
  let res: Response;
  try {
    res = await fetch(`${SB_URL}/functions/v1/cafe24-analytics?action=summary&start_date=${start}&end_date=${end}`, {
      headers: { apikey: req.headers.get("apikey") ?? "", Authorization: req.headers.get("authorization") ?? "", "x-auth-token": req.headers.get("x-auth-token") ?? "" },
    });
  } catch { throw new Error("판매 수량 집계를 읽지 못했어요 — 잠시 뒤 다시 눌러 주세요"); }
  const body = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok || !Array.isArray(body.rows)) throw new Error("판매 수량 집계를 읽지 못했어요 — " + String(body.error ?? res.status).slice(0, 160));
  const m = new Map<number, { orders: number; qty: number }>();
  for (const r of body.rows as Record<string, unknown>[]) m.set(Number(r.product_no), { orders: Number(r.order_count) || 0, qty: Number(r.order_qty) || 0 });
  return m;
}
type Rule = { fresh_days: number; days: number; page_size: number; best_skip: number };
async function loadRule(deps: SortDeps): Promise<Rule> {
  const r = await deps.sb(`catsort_config?k=eq.rule&select=v`);
  if (!r.ok) throw new Error("진열 설정을 읽지 못했어요");
  const v = ((await r.json())[0]?.v ?? {}) as Record<string, unknown>;
  const int = (x: unknown, def: number, lo: number, hi: number) => { const n = Math.round(Number(x)); return Number.isFinite(n) && x !== null && x !== undefined && x !== "" ? Math.min(hi, Math.max(lo, n)) : def; };
  return { fresh_days: int(v.fresh_days, 7, 1, 30), days: int(v.days, 7, 1, 30), page_size: int(v.page_size, 12, 4, 100), best_skip: int(v.best_skip, 4, 0, 10) };
}

type Why = { type: "new" | "sales" | "none" | "season" | "best"; days?: number; best_rank?: number; qty: number; orders: number; qty30?: number };
// 시즌 제외 묶음 안에서 7일 판매가 같으면(대부분 0개) 최근 30일 판매량으로 한 번 더 줄 세운다 (2026-12-16 대표 결정)
const SEASON_DAYS = 30;
type Item = { no: number; name: string; img: string; rank: number; cur_rank: number; why: Why; tier: number; pin: number | null; pin_off?: boolean };
type Plan = {
  category: SortCat;
  blocked: { reason: string; message: string } | null;
  period: { start: string; end: string; days: number };
  rule: Rule;
  total: number;
  counts: { new: number; sales: number; none: number; season: number; best: number; not_for_sale: number; sold_out: number; pinned: number };
  season_alerts: { no: number; name: string; qty: number; would_rank: number; page: number }[];
  moved: number; same: boolean;
  items: Item[];
  g1: SortRow[];
};

async function makePlan(deps: SortDeps, req: Request, catNo: number): Promise<Plan | null> {
  const cat = await deps.cat(catNo);
  if (!cat) return null;
  const rule = await loadRule(deps);
  const today = kstToday();
  const period = { start: addDays(today, -rule.days), end: today, days: rule.days };
  const [g1, g2, counts, seasonRes, pinRes] = await Promise.all([deps.list(catNo, 1), deps.list(catNo, 2), salesCounts(req, period.start, period.end), deps.sb(`disp_season_out?select=product_no`), deps.sb(`catsort_pins?category_no=eq.${catNo}&select=product_no,position`)]);
  if (!seasonRes.ok) throw new Error("시즌 제외 목록을 읽지 못했어요");
  if (!pinRes.ok) throw new Error("고정 순위 목록을 읽지 못했어요");
  const pins = new Map((await pinRes.json() as { product_no: number; position: number }[]).map((r) => [Number(r.product_no), Number(r.position)]));
  const season = new Set((await seasonRes.json() as { product_no: number }[]).map((r) => Number(r.product_no)));
  const members = nos(g1);
  const counts30 = members.some((n) => season.has(n)) ? await salesCounts(req, addDays(today, -SEASON_DAYS), today) : new Map<number, { orders: number; qty: number }>();
  const info = await productInfo(deps, members);
  // 판매 개시 기록(product_live — cafe24-analytics live_scan 이 1시간마다 적음): 처음 진열·판매로 보인 시각, 판매 재개 여부
  const live = new Map<number, { since: number; resumed: boolean }>();
  for (let i = 0; i < members.length; i += 150) {
    const r = await deps.sb(`product_live?product_no=in.(${members.slice(i, i + 150).join(",")})&select=product_no,live_since,resumed`);
    if (!r.ok) throw new Error("판매 개시 기록을 읽지 못했어요");
    for (const x of await r.json() as { product_no: number; live_since: string | null; resumed: boolean | null }[]) {
      if (x.live_since) live.set(Number(x.product_no), { since: new Date(x.live_since).getTime(), resumed: x.resumed === true });
    }
  }
  const now = Date.now();
  const why = (n: number): Why => {
    const c = counts.get(n) ?? { orders: 0, qty: 0 };
    if (season.has(n)) return { type: "season", qty: c.qty, orders: c.orders, qty30: counts30.get(n)?.qty ?? 0 };
    const l = live.get(n);
    if (l && !l.resumed && now - l.since <= rule.fresh_days * 86400e3) return { type: "new", days: Math.floor((now - l.since) / 86400e3) + 1, qty: c.qty, orders: c.orders };
    return { type: c.qty > 0 ? "sales" : "none", qty: c.qty, orders: c.orders };
  };
  const G = { new: 0, sales: 1, none: 2, season: 3, best: 1 };
  const ws = new Map(members.map((n) => [n, why(n)]));
  const ranked = [...members].sort((a, b) => {
    const x = ws.get(a)!, y = ws.get(b)!;
    if (G[x.type] !== G[y.type]) return G[x.type] - G[y.type];
    if (x.type === "new") return (live.get(b)?.since ?? 0) - (live.get(a)?.since ?? 0) || b - a;
    if (x.type === "none") return b - a;
    if (x.type === "season") return y.qty - x.qty || (y.qty30 ?? 0) - (x.qty30 ?? 0) || b - a;
    return y.qty - x.qty || y.orders - x.orders || b - a;
  });
  const tier = new Map(g1.map((r) => [r.product_no, tierOf(r)]));
  // ⑤ Best Sellers 1~best_skip 위 → 판매 중 묶음의 2페이지에 섞어 넣기 (시즌 제외·품절·판매 안 함 상품은 해당 없음)
  const P = rule.page_size;
  const best = nos(g2).slice(0, rule.best_skip).filter((n) => tier.get(n) === 0 && !season.has(n));
  best.forEach((n) => { const w = ws.get(n)!; ws.set(n, { type: "best", best_rank: nos(g2).indexOf(n) + 1, days: w.days, qty: w.qty, orders: w.orders }); });
  const sell = ranked.filter((n) => tier.get(n) === 0);
  const core = sell.filter((n) => !season.has(n) && !best.includes(n));
  let front: number[];
  if (best.length && core.length > P) {
    const page2 = core.slice(P, P + Math.max(0, P - best.length));
    best.forEach((n, k) => page2.splice(Math.min(page2.length, Math.floor((k + 0.5) * P / best.length)), 0, n));
    front = [...core.slice(0, P), ...page2, ...core.slice(P + Math.max(0, P - best.length))];
  } else front = [...core, ...best];
  // ⑥ 고정: 판매 중 묶음에서 고정 상품을 빼고 고정 순위 작은 것부터 그 자리에 끼워 넣기(판매 중 상품 수보다 큰 순위면 판매 중 끝)
  const sellOrder = [...front, ...sell.filter((n) => season.has(n))];
  const pinned = sellOrder.filter((n) => pins.has(n)).sort((a, b) => pins.get(a)! - pins.get(b)! || a - b);
  const placed = sellOrder.filter((n) => !pins.has(n));
  for (const n of pinned) placed.splice(Math.min(placed.length, pins.get(n)! - 1), 0, n);
  const arranged = [...placed, ...ranked.filter((n) => tier.get(n) !== 0)];
  const target = tierSort(arranged, g1);
  const curIdx = new Map(members.map((n, i) => [n, i]));
  // 시즌 제외인데 잘 팔리는 상품: 제외를 풀었다면 판매 중 묶음에서 몇 번째였을지(신상 → 판매량 순) — 2페이지 안이면 알림
  const free = (n: number): Why => { const c = counts.get(n) ?? { orders: 0, qty: 0 }; const l = live.get(n); return l && !l.resumed && now - l.since <= rule.fresh_days * 86400e3 ? { type: "new", qty: c.qty, orders: c.orders } : { type: c.qty > 0 ? "sales" : "none", qty: c.qty, orders: c.orders }; };
  const hypo = members.filter((n) => tier.get(n) === 0).map((n) => ({ n, w: free(n) })).sort((a, b) => {
    if (G[a.w.type as "new" | "sales" | "none"] !== G[b.w.type as "new" | "sales" | "none"]) return G[a.w.type as "new" | "sales" | "none"] - G[b.w.type as "new" | "sales" | "none"];
    if (a.w.type === "new") return (live.get(b.n)?.since ?? 0) - (live.get(a.n)?.since ?? 0) || b.n - a.n;
    if (a.w.type === "none") return b.n - a.n;
    return b.w.qty - a.w.qty || b.w.orders - a.w.orders || b.n - a.n;
  });
  const season_alerts = hypo.map((x, i) => ({ ...x, i })).filter((x) => season.has(x.n) && x.w.qty > 0 && x.i < 2 * P)
    .map((x) => ({ no: x.n, name: info.get(x.n)?.name ?? "", qty: x.w.qty, would_rank: x.i + 1, page: x.i < P ? 1 : 2 }));
  const items: Item[] = target.map((n, i) => ({ no: n, name: info.get(n)?.name ?? "", img: info.get(n)?.img ?? "", rank: i + 1, cur_rank: (curIdx.get(n) ?? 0) + 1, why: ws.get(n)!, tier: tier.get(n) ?? 0, pin: pins.get(n) ?? null, ...(pins.has(n) && (tier.get(n) ?? 0) !== 0 ? { pin_off: true } : {}) }));
  const sellItems = items.filter((x) => x.tier === 0);
  return {
    category: cat,
    blocked: cat.ok ? null : { reason: "auto_sort", message: "이 분류는 카페24 진열방식이 '사용자지정'이 아니라서(자동정렬) 순서를 보내도 카페24가 정한 순서로 보여요. 카페24 관리자에서 이 분류의 진열방식을 '사용자지정'으로 바꾸면 쓸 수 있어요." },
    period, rule, total: members.length,
    counts: {
      new: sellItems.filter((x) => x.why.type === "new").length, sales: sellItems.filter((x) => x.why.type === "sales").length,
      none: sellItems.filter((x) => x.why.type === "none").length, season: sellItems.filter((x) => x.why.type === "season").length,
      best: sellItems.filter((x) => x.why.type === "best").length,
      not_for_sale: items.filter((x) => x.tier === 1).length, sold_out: items.filter((x) => x.tier >= 2).length,
      pinned: items.filter((x) => x.pin !== null).length,
    },
    moved: items.filter((x) => x.rank !== x.cur_rank).length, same: sameList(target, members),
    season_alerts,
    items, g1,
  };
}
const sigData = (catNo: number, uid: string, ts: number, target: number[]) => `${catNo}|${uid}|${ts}|${target.join(",")}`;

type Run = Record<string, unknown> & { id: number; category_no: number; category_name: string; kind: string; by_id: string; status: string; progress: number; total: number; target: { no: number; name: string }[]; before_list: { no: number; name: string }[]; aux: { g2: string[]; g3: string[]; flags: Record<string, string>; retry?: number; fixed?: number[] } | null; updated_at: string };
// 다 보낸 뒤 다시 읽었는데 몇 개가 보낸 자리와 다르면(2026-12-18 TOP 194개 중 3개 — 응답은 전부 200, 같은 시간 다른 쓰기 없음: 카페24 쪽에서 가끔 생김)
// 어긋난 첫 자리부터 끝까지 한 번 더 보낸다. RETRY 번까지.
const RETRY = 2;
async function runPatch(deps: SortDeps, id: number, patch: Record<string, unknown>): Promise<void> {
  const r = await deps.sb(`catsort_runs?id=eq.${id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() }) });
  if (!r.ok) throw new Error("진열 기록을 저장하지 못했어요");
}
// 같은 분류에서 진행 중인 것이 있으면 막는다(멈춘 지 오래된 것은 끊긴 것으로 정리)
async function busy(deps: SortDeps, catNo: number): Promise<string | null> {
  const r = await deps.sb(`catsort_runs?category_no=eq.${catNo}&status=eq.running&select=id,updated_at,by_name`);
  if (!r.ok) throw new Error("진열 기록을 읽지 못했어요");
  for (const x of await r.json() as { id: number; updated_at: string; by_name: string }[]) {
    if (Date.now() - new Date(x.updated_at).getTime() < STALE) return x.by_name || "다른 사람";
    await runPatch(deps, x.id, { status: "failed", ok: false, done_at: new Date().toISOString(), note: "중간에 끊김(화면이 닫혔거나 연결이 끊김) — 일부만 새 순서일 수 있음" });
  }
  return null;
}
async function startRun(deps: SortDeps, user: SortUser, kind: "apply" | "revert", cat: SortCat, target: number[], period: { start: string; end: string } | null, note: string | null): Promise<Record<string, unknown>> {
  const [g1, g2, g3] = await Promise.all([deps.list(cat.no, 1), deps.list(cat.no, 2), deps.list(cat.no, 3)]);
  if (!sameSet(target, nos(g1))) return { error: "그 사이 이 분류의 상품이 바뀌었어요(추가·삭제) — 미리보기를 다시 눌러 주세요", changed: true, status: 409 };
  const info = await productInfo(deps, target);
  const named = (list: number[]) => list.map((n) => ({ no: n, name: info.get(n)?.name ?? "" }));
  const row = {
    category_no: cat.no, category_name: cat.full_name, kind, by_id: user.id, by_name: user.name,
    period_start: period?.start ?? null, period_end: period?.end ?? null, status: "running", progress: 0, total: target.length,
    before_list: named(nos(g1)), target: named(target),
    aux: { g2: slim(g2), g3: slim(g3), flags: Object.fromEntries(g1.map((r) => [String(r.product_no), `${r.auto_sort ? 1 : 0}${r.fixed_sort ? 1 : 0}`])) },
    note,
  };
  const r = await deps.sb(`catsort_runs`, { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
  if (!r.ok) throw new Error("진열 기록을 만들지 못해 시작하지 않았어요");
  return { run_id: Number((await r.json())[0].id), total: target.length, step: STEP, kind, category: { no: cat.no, name: cat.full_name } };
}

export async function handleCatsort(action: string, req: Request, url: URL, user: SortUser, deps: SortDeps): Promise<Response> {
  if (user.role !== "admin" && user.role !== "staff") return json({ error: "관리자·MD만 쓸 수 있습니다" }, 403);   // staff = MD/컨텐츠 (2026-12-22 대표 요청)
  const body = req.method === "POST" ? await req.json().catch(() => ({})) as Record<string, unknown> : {};
  const catNo = Number(body.category_no ?? url.searchParams.get("category_no") ?? 0);
  const needCat = () => Number.isInteger(catNo) && catNo > 0 && catNo < 1e7;

  if (action === "sort_state") {
    const cats: Record<string, unknown>[] = [];
    for (let off = 0; off < 2000; off += 100) {
      const b = await deps.get(`/admin/categories?shop_no=1&limit=100&offset=${off}&fields=category_no,category_name,category_depth,parent_category_no,use_display,product_display_scope,product_display_type,normal_product_display_type&${nonce()}`);
      const rows = (b.categories ?? []) as Record<string, unknown>[];
      cats.push(...rows);
      if (rows.length < 100) break;
    }
    const lr = await deps.sb(`catsort_runs?progress=gt.0&select=id,category_no,category_name,kind,by_name,at,status,ok&order=at.desc&limit=500`);   // 한 개라도 보낸 기록만
    const last: Record<string, unknown> = {};
    if (lr.ok) for (const r of await lr.json() as Record<string, unknown>[]) { const k = String(r.category_no); if (!last[k]) last[k] = r; }
    // 기준 시각 전에 한 개라도 보낸 기록이 있는 분류 — 못 읽으면 null(화면은 알림을 띄우지 않음)
    const tr = await deps.sb(`catsort_runs?progress=gt.0&at=lt.${TRIED_BEFORE}&select=category_no&limit=5000`);
    const tried = tr.ok ? [...new Set((await tr.json() as { category_no: number }[]).map((r) => Number(r.category_no)))] : null;
    return json({
      tried, tried_before: TRIED_BEFORE,
      categories: cats.map((c) => {
        const type = String((c.product_display_scope === "G" ? c.normal_product_display_type : c.product_display_type) ?? "");
        return { no: Number(c.category_no), name: String(c.category_name ?? "").trim(), depth: Number(c.category_depth), parent: Number(c.parent_category_no), use_display: c.use_display === "T", type, ok: type === "U" };
      }),
      rule: await loadRule(deps), last,
      locked: cats.map((c) => Number(c.category_no)).filter((n) => deps.lock(user.role, n) !== null),   // 이 사람이 적용할 수 없는 분류
      can_config: user.role === "admin",
    });
  }

  if (action === "sort_preview") {
    if (!needCat()) return json({ error: "분류를 골라 주세요" }, 400);
    const plan = await makePlan(deps, req, catNo);
    if (!plan) return json({ error: "카페24에 없는 분류예요" }, 404);
    const ts = Date.now();
    const target = plan.items.map((x) => x.no);
    const lr = await deps.sb(`catsort_runs?category_no=eq.${catNo}&progress=gt.0&select=id,kind,by_name,at,status,ok,total,note&order=at.desc&limit=1`);
    const { g1: _g, ...rest } = plan;
    const lock = deps.lock(user.role, catNo);
    if (lock && !rest.blocked) rest.blocked = { reason: "role", message: lock };
    return json({ ...rest, ts, sig: await deps.sign(sigData(catNo, user.id, ts, target)), last: lr.ok ? ((await lr.json())[0] ?? null) : null });
  }

  if (action === "sort_start" || action === "sort_revert_start") {
    if (req.method !== "POST") return json({ error: "POST만" }, 405);
    if (!needCat()) return json({ error: "분류를 골라 주세요" }, 400);
    const lock = deps.lock(user.role, catNo);
    if (lock) return json({ error: lock, blocked: true }, 403);
    const cat = await deps.cat(catNo);
    if (!cat) return json({ error: "카페24에 없는 분류예요" }, 404);
    if (!cat.ok) return json({ error: "이 분류는 카페24 진열방식이 '사용자지정'이 아니라서 적용할 수 없어요", blocked: true }, 409);
    const who = await busy(deps, catNo);
    if (who) return json({ error: `이 분류는 지금 ${who}님이 적용하는 중이에요 — 잠시 뒤 다시 눌러 주세요` }, 409);
    let out: Record<string, unknown>;
    if (action === "sort_start") {
      const target = Array.isArray(body.target) ? body.target.map((n) => Number(n)) : [];
      // base = 미리보기 순서(서명된 것). 화면에서 손으로 옮겼으면 target 이 base 와 순서만 다르다
      const base = Array.isArray(body.base) ? body.base.map((n) => Number(n)) : target;
      const ts = Number(body.ts);
      if (!target.length || target.length > 1000 || target.some((n) => !Number.isInteger(n) || n <= 0)) return json({ error: "보낼 순서가 없어요 — 미리보기를 다시 눌러 주세요" }, 400);
      if (!Number.isFinite(ts) || Date.now() - ts > SIG_TTL || ts > Date.now() + 60e3) return json({ error: "미리보기를 본 지 오래됐어요 — 다시 미리보기를 눌러 주세요", changed: true }, 409);
      if (String(body.sig ?? "") !== await deps.sign(sigData(catNo, user.id, ts, base))) return json({ error: "미리보기와 다른 순서예요 — 다시 미리보기를 눌러 주세요", changed: true }, 409);
      if (!sameSet(target, base)) return json({ error: "미리보기와 상품 구성이 달라요 — 다시 미리보기를 눌러 주세요", changed: true }, 409);
      const hand = target.filter((n, i) => base[i] !== n).length;
      const rule = await loadRule(deps), today = kstToday();
      out = await startRun(deps, user, "apply", cat, target, { start: addDays(today, -rule.days), end: today }, hand ? `손으로 옮긴 순서로 적용(규칙 순서와 다른 자리 ${hand}개)` : null);
    } else {
      // 되돌리기 = 이 분류의 가장 최근 기록의 '바뀌기 전 순서'로. 그 뒤 새로 들어온 상품은 맨 앞에 두고, 빠진 상품은 뺀다
      const lr = await deps.sb(`catsort_runs?category_no=eq.${catNo}&progress=gt.0&select=id,before_list&order=at.desc&limit=1`);   // 시작만 하고 아무것도 못 보낸 기록은 건너뜀
      const lastRow = lr.ok ? (await lr.json())[0] : null;
      if (!lastRow) return json({ error: "이 분류는 적용한 기록이 없어 되돌릴 순서가 없어요" }, 409);
      if (Number(body.run_id) !== Number(lastRow.id)) return json({ error: "그 사이 다른 적용이 있었어요 — 미리보기를 다시 눌러 직전 순서를 확인해 주세요", changed: true }, 409);
      const g1 = await deps.list(catNo, 1);
      const cur = nos(g1), prev = ((lastRow.before_list ?? []) as { no: number }[]).map((p) => Number(p.no));
      const added = cur.filter((n) => !prev.includes(n)), gone = prev.filter((n) => !cur.includes(n));
      const target = tierSort([...added, ...prev.filter((n) => cur.includes(n))], g1);
      out = await startRun(deps, user, "revert", cat, target, null,
        `기록 #${lastRow.id}의 바뀌기 전 순서로` + (added.length ? ` · 그 뒤 새로 들어온 상품 ${added.length}개는 맨 앞` : "") + (gone.length ? ` · 지금은 이 분류에 없는 상품 ${gone.length}개는 뺌` : ""));
    }
    if (out.error) return json(out, Number(out.status) || 409);
    return json(out);
  }

  if (action === "sort_step") {
    if (req.method !== "POST") return json({ error: "POST만" }, 405);
    const id = Number(body.run_id);
    if (!Number.isInteger(id) || id <= 0) return json({ error: "기록 번호 오류" }, 400);
    const rr = await deps.sb(`catsort_runs?id=eq.${id}&select=*`);
    const run = rr.ok ? (await rr.json())[0] as Run | undefined : undefined;
    if (!run) return json({ error: "없는 기록이에요" }, 404);
    if (run.by_id !== user.id) return json({ error: "다른 사람이 시작한 적용이에요" }, 403);
    if (run.status !== "running") return json({ error: "이미 끝났거나 멈춘 적용이에요 — 미리보기를 다시 눌러 주세요", status: run.status }, 409);
    const cat = run.category_no, target = run.target.map((x) => Number(x.no));
    const fail = async (msg: string, code = 500) => {
      await deps.flush();
      await runPatch(deps, id, { status: "failed", ok: false, done_at: new Date().toISOString(), note: [run.note, `중간에 멈춤(${run.progress}/${run.total}): ${msg}`].filter(Boolean).join(" · ").slice(0, 600) });
      return json({ error: msg, failed: true, progress: run.progress, total: run.total }, code);
    };
    let guard: SortGuard;
    try { guard = await deps.guard(cat, user); } catch (e) { return await fail(String((e as Error)?.message ?? e).slice(0, 300), 409); }
    if (!sameSet(target, [...guard.members])) return await fail("적용하는 사이 이 분류의 상품이 바뀌었어요(추가·삭제)", 409);
    const from = run.progress, to = Math.min(run.total, from + STEP);
    let done = from;
    try {
      for (let i = from; i < to; i++) { await deps.write(cat, target[i], i + 1, guard, { name: user.name }); done = i + 1; }
    } catch (e) {
      run.progress = done;
      await runPatch(deps, id, { progress: done }).catch(() => {});
      return await fail(String((e as Error)?.message ?? e).slice(0, 300));
    }
    await deps.flush();
    if (to < run.total) {
      await runPatch(deps, id, { progress: to });
      return json({ done: false, progress: to, total: run.total });
    }
    // 끝 — 카페24에서 다시 읽어 확인
    const [a1, a2, a3] = await Promise.all([deps.list(cat, 1), deps.list(cat, 2), deps.list(cat, 3)]);
    const expected = tierSort(target, a1);   // 그 사이 품절·판매 상태가 바뀐 상품은 카페24가 묶음을 옮긴다
    const aux = run.aux ?? { g2: [], g3: [], flags: {} };
    const flagsNow = Object.fromEntries(a1.map((r) => [String(r.product_no), `${r.auto_sort ? 1 : 0}${r.fixed_sort ? 1 : 0}`]));
    const before = run.before_list.map((x) => Number(x.no)), after = nos(a1);
    const checks = {
      order_match: sameList(after, expected),                         // 다시 읽은 순서가 보낸 순서 그대로
      members_same: sameSet(after, before),                           // 상품 수·구성 그대로
      before_count: before.length, after_count: after.length,
      rec_same: sameList(slim(a2), aux.g2), new_same: sameList(slim(a3), aux.g3),   // 추천·신상품 영역 그대로
      flags_same: Object.keys(aux.flags).every((k) => flagsNow[k] === aux.flags[k]),   // 상품별 자동정렬·고정 설정 그대로
      moved: after.filter((n, i) => before[i] !== n).length,
      first_diff: sameList(after, expected) ? null : after.findIndex((n, i) => expected[i] !== n) + 1,
    };
    // 순서만 어긋났으면(구성·다른 영역·설정은 그대로) 어긋난 첫 자리부터 다시 보낸다 — 화면은 sort_step 을 계속 부르면 된다
    const tries = aux.retry ?? 0;
    if (!checks.order_match && checks.members_same && checks.rec_same && checks.new_same && checks.flags_same && tries < RETRY) {
      const from = Math.max(0, (checks.first_diff ?? 1) - 1);
      const names0 = new Map(run.target.map((x) => [Number(x.no), x.name]));
      await runPatch(deps, id, {
        progress: from, target: expected.map((n) => ({ no: n, name: names0.get(n) ?? "" })),
        aux: { ...aux, retry: tries + 1, fixed: [...(aux.fixed ?? []), checks.first_diff ?? 0] },
      });
      return json({ done: false, progress: from, total: run.total, retry: tries + 1 });
    }
    const ok = checks.order_match && checks.members_same && checks.rec_same && checks.new_same && checks.flags_same;
    const retryNote = tries ? `카페24가 몇 개를 다른 자리에 둬서 ${(aux.fixed ?? []).map((k) => k + "번째").join("·")}부터 다시 보냄(${tries}번)` : null;
    const names = new Map(run.target.map((x) => [Number(x.no), x.name]));
    const afterList = after.map((n) => ({ no: n, name: names.get(n) ?? "" }));
    let logged = true;
    const note = [run.note, retryNote].filter(Boolean).join(" · ") || null;
    try { await runPatch(deps, id, { status: "done", ok, progress: run.total, done_at: new Date().toISOString(), after_list: afterList, checks, note }); } catch { logged = false; }
    return json({ done: true, progress: run.total, total: run.total, result: { ok, logged, run_id: id, kind: run.kind, category: { no: cat, name: run.category_name }, checks, note } });
  }

  if (action === "sort_log") {
    const r = await deps.sb(`catsort_runs?select=id,category_no,category_name,kind,by_name,at,done_at,status,progress,total,ok,checks,note,period_start,period_end&order=at.desc&limit=40`);
    if (!r.ok) return json({ error: "기록을 읽지 못했어요" }, 500);
    return json({ rows: await r.json() });
  }
  if (action === "sort_log_detail") {
    const id = Number(url.searchParams.get("run_id"));
    if (!Number.isInteger(id) || id <= 0) return json({ error: "기록 번호 오류" }, 400);
    const r = await deps.sb(`catsort_runs?id=eq.${id}&select=id,before_list,target,after_list`);
    const row = r.ok ? (await r.json())[0] : null;
    if (!row) return json({ error: "없는 기록이에요" }, 404);
    return json(row);
  }

  if (action === "sort_pin" || action === "sort_unpin") {
    if (req.method !== "POST") return json({ error: "POST만" }, 405);
    if (!needCat()) return json({ error: "분류를 골라 주세요" }, 400);
    const lock = deps.lock(user.role, catNo);
    if (lock) return json({ error: lock, blocked: true }, 403);
    if (action === "sort_unpin") {
      const list = Array.isArray(body.product_nos) ? body.product_nos.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0) : [];
      if (!list.length || list.length > 1000) return json({ error: "고정을 풀 상품을 골라 주세요" }, 400);
      const r = await deps.sb(`catsort_pins?category_no=eq.${catNo}&product_no=in.(${list.join(",")})`, { method: "DELETE", headers: { Prefer: "return=representation" } });
      if (!r.ok) return json({ error: "고정을 풀지 못했어요" }, 500);
      return json({ ok: true, removed: (await r.json() as unknown[]).length });
    }
    const raw = Array.isArray(body.pins) ? body.pins as Record<string, unknown>[] : [];
    const want = raw.map((x) => ({ no: Number(x?.product_no), pos: Number(x?.position) }));
    if (!want.length || want.length > 200 || want.some((x) => !Number.isInteger(x.no) || x.no <= 0 || !Number.isInteger(x.pos) || x.pos < 1)) return json({ error: "고정할 상품과 순위를 확인해 주세요" }, 400);
    if (new Set(want.map((x) => x.no)).size !== want.length || new Set(want.map((x) => x.pos)).size !== want.length) return json({ error: "같은 상품이나 같은 순위가 두 번 들어 있어요" }, 400);
    const g1 = await deps.list(catNo, 1);
    const members = new Set(nos(g1));
    const outside = want.filter((x) => !members.has(x.no));
    if (outside.length) return json({ error: `이 분류에 없는 상품이에요: ${outside.map((x) => x.no).join(", ")}` }, 409);
    const sellCount = g1.filter((r) => tierOf(r) === 0).length;
    const tooFar = want.filter((x) => x.pos > Math.max(1, sellCount));
    if (tooFar.length) return json({ error: `판매 중인 상품이 ${sellCount}개라 ${tooFar[0].pos}위에는 고정할 수 없어요 (1~${sellCount}위)` }, 400);
    // 다른 상품이 이미 그 순위에 고정돼 있으면 막는다(덮어쓰지 않음)
    const cr = await deps.sb(`catsort_pins?category_no=eq.${catNo}&select=product_no,position,product_name`);
    if (!cr.ok) return json({ error: "고정 순위 목록을 읽지 못했어요" }, 500);
    const mine = new Set(want.map((x) => x.no));
    const taken = (await cr.json() as { product_no: number; position: number; product_name: string | null }[]).filter((r) => !mine.has(Number(r.product_no)) && want.some((x) => x.pos === Number(r.position)));
    if (taken.length) return json({ error: `${taken.map((r) => `${r.position}위에는 이미 '${r.product_name || r.product_no}'이(가) 고정돼 있어요`).join(" · ")} — 그 상품의 고정을 먼저 풀어 주세요` }, 409);
    const info = await productInfo(deps, want.map((x) => x.no));
    // 순위를 바꾸는 상품은 지웠다가 다시 넣는다(같은 분류 안 순위 겹침 검사를 깨끗하게)
    const del = await deps.sb(`catsort_pins?category_no=eq.${catNo}&product_no=in.(${want.map((x) => x.no).join(",")})`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
    if (!del.ok) return json({ error: "고정을 저장하지 못했어요" }, 500);
    const at = new Date().toISOString();
    const r = await deps.sb(`catsort_pins`, { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(want.map((x) => ({ category_no: catNo, product_no: x.no, position: x.pos, product_name: info.get(x.no)?.name ?? "", by_name: user.name, at }))) });
    if (!r.ok) return json({ error: "고정을 저장하지 못했어요 — " + (await r.text()).slice(0, 160) }, 500);
    return json({ ok: true, pinned: want.length });
  }

  if (action === "sort_config") {
    if (user.role !== "admin") return json({ error: "설정은 관리자만 바꿀 수 있어요" }, 403);
    if (req.method !== "POST") return json({ error: "POST만" }, 405);
    const rule = await loadRule(deps);
    const pick = (k: "fresh_days" | "page_size" | "best_skip", lo: number, hi: number, msg: string) => {
      if (body[k] === undefined) return;
      const n = Number(body[k]);
      if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(msg);
      rule[k] = n;
    };
    try {
      pick("fresh_days", 1, 30, "신상 기간은 1~30일로 적어 주세요");
      pick("page_size", 4, 100, "한 페이지 상품 수는 4~100개로 적어 주세요");
      pick("best_skip", 0, 10, "2페이지로 보낼 Best Sellers 순위는 0~10으로 적어 주세요");
    } catch (e) { return json({ error: String((e as Error).message) }, 400); }
    const r = await deps.sb(`catsort_config?on_conflict=k`, { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ k: "rule", v: rule, at: new Date().toISOString(), by_name: user.name }) });
    if (!r.ok) return json({ error: "설정을 저장하지 못했어요" }, 500);
    return json({ ok: true, rule });
  }

  return json({ error: "unknown action" }, 400);
}
