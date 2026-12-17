// ═══════════════════════════════════════════════
// 오늘출발 자동화 (2026-12-16 대표 요청 — CS팀 오전 업무)
//   ① 셀메이트 가용재고(현재재고 − 미발송)가 기준(기본 7개) 이상인 옵션이 있는 상품을 '오늘출발'(64) 분류에 넣고,
//      요약설명에 '15시 이전 단독 주문 시 당일 출고 (그 옵션들)'을 적는다. 다른 문구("1+1할인 /" 등)는 글자 그대로 둔다
//   ② 기준 아래로 떨어진 상품은 분류에서 빼고 그 문장만 지운다
//   ③ 마지막에 오늘출발 목록을 최근 7일(오늘 포함 7일 전 ~ 오늘) 주문수량 많은 순으로 세운다
//   국문몰(shop 1)만. 재고는 대표 맥(~/daily-ops)이 셀메이트 주문관리 STEP1~2 를 끝낸 뒤 받아 올린 made_check_files(kind=cell).
//
// 계산은 todaylogic.ts(네트워크 없음), 이 파일은 카페24에 직접 요청하지 않는다 — 읽기·쓰기는 index.ts 가 넘겨준 함수(deps)로만.
//   쓰기 통로 = index.ts 의 c24pTodayWrite(요약설명의 그 문장 + 오늘출발 분류 소속만) 와 카테고리별 진열의 c24pSortWrite(순서 번호만).
//
// 액션 (관리자 로그인 — 위의 네 개는 CS팀도)
//   GET  ?action=today_status                       맥이 켜져 있는지·마지막 실행(진행 단계)
//   POST ?action=today_request                      실행 요청(automation_runs 한 줄) → 대표 맥이 받아서 돌림. 이미 도는 중이거나 맥이 꺼져 있으면 409
//   GET  ?action=today_state                        설정·최근 기록·재고 파일 정보
//   GET  ?action=today_preview                      지금 올라와 있는 재고로 계산만 (카페24 읽기만)
//   POST ?action=today_start {file_name?, force?, only?[]}   계산해서 실행 시작 → {run_id,…}. 재고 파일이 3시간 넘었거나 이상하면 409
//   POST ?action=today_revert_start {run_id}        가장 최근 실행을 되돌리기 시작(문장·분류 소속·순서)
//   POST ?action=today_step {run_id}                다음 몇 개 보내기 → {done, phase, progress, total[, result]}
//   POST ?action=today_config {min_qty?, excluded?, links?}
//   GET  ?action=today_find&q=                      셀메이트 상품 이름 찾기(직접 연결용)
//   GET  ?action=today_detail&run_id=               기록 하나 자세히
//   POST ?action=today_pc_*                         직원 PC에서 직접 실행(관리자·CS팀) — 아래 handleTodayPc 설명
// ═══════════════════════════════════════════════
import { json } from "../_shared/util.ts";
import type { SortDeps, SortGuard, SortRow, SortUser } from "./catsort.ts";
import { pcAddStop, applySentence, type CellRow, type CProduct, extractSentence, makePlan, type Plan, planStop, stripSentence } from "./todaylogic.ts";

export type TodayOp = { no: number; summary?: string; member?: "add" | "remove" };
export type TodayGuard = { role: string; ops: Map<number, TodayOp>; before: Map<number, string>; at: number };
export type TodayDeps = SortDeps & {
  cat64: number;
  todayGuard(ops: TodayOp[], before: Map<number, string>, user: SortUser): TodayGuard;
  todayWrite(op: TodayOp, guard: TodayGuard, who: { name: string }): Promise<void>;
  pause?: (ms: number) => Promise<unknown>;
};
type Rule = { min_qty: number; excluded: number[]; links: Record<string, string> };
type Snap = { name: string; price: string; display: string; selling: string; sold_out: string };
type RunOp = { no: number; name: string; member: "add" | "remove" | null; sentence: string | null; before: string; after: string; snap: Snap | null; restore?: string };
type Run = Record<string, unknown> & { id: number; kind: "apply" | "revert"; by_id: string; status: string; ops: RunOp[]; before_order: number[]; sales: Record<string, [number, number]>; sort_target: number[] | null; op_done: number; sort_done: number; note: string | null; info: Record<string, unknown> | null };

const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const OP_STEP = 25, SORT_STEP = 40, STALE = 3 * 60e3, FILE_MAX = 3 * 3600e3, SALES_DAYS = 7;
const FIELDS = "product_no,product_name,summary_description,supply_product_name,display,selling,sold_out,price,list_image";
const nonce = () => `_=${Date.now()}${Math.floor(Math.random() * 1000)}`;
const kstToday = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
const addDays = (d: string, n: number) => { const t = new Date(d + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const tierOf = (r: SortRow) => r.sold_out ? (r.not_for_sale ? 3 : 2) : r.not_for_sale ? 1 : 0;   // 카페24가 화면에서 다시 세우는 묶음(catsort.ts 와 같음)
const tiered = (order: number[], rows: SortRow[]) => { const t = new Map(rows.map((r) => [r.product_no, tierOf(r)])); return order.map((n, i) => ({ n, i })).sort((a, b) => (t.get(a.n) ?? 0) - (t.get(b.n) ?? 0) || a.i - b.i).map((x) => x.n); };
const sameSet = (a: number[], b: number[]) => a.length === b.length && new Set([...a, ...b]).size === a.length;
const snapOf = (p: Record<string, unknown>): Snap => ({ name: String(p.product_name ?? ""), price: String(p.price ?? ""), display: String(p.display ?? ""), selling: String(p.selling ?? ""), sold_out: String(p.sold_out ?? "") });

async function loadRule(deps: TodayDeps): Promise<Rule> {
  const r = await deps.sb(`today_config?k=eq.rule&select=v`);
  if (!r.ok) throw new Error("오늘출발 설정을 읽지 못했어요");
  const v = ((await r.json())[0]?.v ?? {}) as Record<string, unknown>;
  const q = Number(v.min_qty);
  return { min_qty: Number.isInteger(q) && q >= 1 ? q : 7, excluded: (Array.isArray(v.excluded) ? v.excluded : []).map(Number).filter((n) => Number.isInteger(n) && n > 0), links: (v.links && typeof v.links === "object" ? v.links : {}) as Record<string, string> };
}
async function loadCell(deps: TodayDeps): Promise<{ file_name: string; uploaded_at: string; rows: CellRow[] }> {
  const r = await deps.sb(`made_check_files?kind=eq.cell&select=file_name,uploaded_at,rows`);
  const x = r.ok ? (await r.json())[0] : null;
  if (!x || !Array.isArray(x.rows)) throw new Error("셀메이트 재고 파일이 없어요 — 자동화를 실행하거나 주문 점검에 재고 파일을 올려 주세요");
  return x;
}
const toProduct = (p: Record<string, unknown>): CProduct => ({
  product_no: Number(p.product_no), product_name: String(p.product_name ?? ""), summary_description: String(p.summary_description ?? ""), supply_product_name: String(p.supply_product_name ?? ""),
  display: String(p.display ?? ""), selling: String(p.selling ?? ""), sold_out: String(p.sold_out ?? ""), img: String(p.list_image ?? ""),
  variants: ((p.variants ?? []) as Record<string, unknown>[]).map((v) => ({ display: String(v.display ?? ""), selling: String(v.selling ?? ""), values: ((v.options ?? []) as Record<string, unknown>[]).map((o) => String(o.value ?? "")) })),
});
// 진열·판매 중인 상품 전부(옵션 포함) + 오늘출발에 있는데 그 목록에 없는 상품(진열·판매를 끈 것)
async function loadProducts(deps: TodayDeps, inCat: number[]): Promise<{ list: CProduct[]; raw: Map<number, Record<string, unknown>> }> {
  const raw = new Map<number, Record<string, unknown>>();
  for (let off = 0; off < 5000; off += 100) {
    const b = await deps.get(`/admin/products?shop_no=1&display=T&selling=T&limit=100&offset=${off}&embed=variants&fields=${FIELDS},variants&${nonce()}`);
    const L = (b.products ?? []) as Record<string, unknown>[];
    for (const p of L) raw.set(Number(p.product_no), p);
    if (L.length < 100) break;
  }
  const rest = inCat.filter((n) => !raw.has(n));
  for (let i = 0; i < rest.length; i += 100) {
    const b = await deps.get(`/admin/products?shop_no=1&product_no=${rest.slice(i, i + 100).join(",")}&limit=100&embed=variants&fields=${FIELDS},variants&${nonce()}`);
    for (const p of (b.products ?? []) as Record<string, unknown>[]) raw.set(Number(p.product_no), p);
  }
  return { list: [...raw.values()].map(toProduct), raw };
}
async function readNow(deps: TodayDeps, list: number[]): Promise<Map<number, Record<string, unknown>>> {
  const m = new Map<number, Record<string, unknown>>();
  for (let i = 0; i < list.length; i += 100) {
    const b = await deps.get(`/admin/products?shop_no=1&product_no=${list.slice(i, i + 100).join(",")}&limit=100&fields=${FIELDS}&${nonce()}`);
    for (const p of (b.products ?? []) as Record<string, unknown>[]) m.set(Number(p.product_no), p);
  }
  return m;
}
async function sales(req: Request): Promise<{ map: Record<string, [number, number]>; start: string; end: string }> {
  const end = kstToday(), start = addDays(end, -SALES_DAYS);
  let res: Response;
  try {
    res = await fetch(`${SB_URL}/functions/v1/cafe24-analytics?action=summary&start_date=${start}&end_date=${end}`, { headers: { apikey: req.headers.get("apikey") ?? "", Authorization: req.headers.get("authorization") ?? "", "x-auth-token": req.headers.get("x-auth-token") ?? "" } });
  } catch { throw new Error("최근 7일 주문수량을 읽지 못했어요 — 잠시 뒤 다시 눌러 주세요"); }
  const b = await res.json().catch(() => ({})) as Record<string, unknown>;
  if (!res.ok || !Array.isArray(b.rows)) throw new Error("최근 7일 주문수량을 읽지 못했어요 — " + String(b.error ?? res.status).slice(0, 160));
  const map: Record<string, [number, number]> = {};
  for (const r of b.rows as Record<string, unknown>[]) map[String(r.product_no)] = [Number(r.order_qty) || 0, Number(r.order_count) || 0];
  return { map, start, end };
}
const bySales = (s: Record<string, [number, number]>) => (a: number, b: number) => (s[b]?.[0] ?? 0) - (s[a]?.[0] ?? 0) || (s[b]?.[1] ?? 0) - (s[a]?.[1] ?? 0) || b - a;

type Calc = { rule: Rule; cell: { file_name: string; uploaded_at: string; rows: CellRow[] }; g1: SortRow[]; plan: Plan; raw: Map<number, Record<string, unknown>>; sales: { map: Record<string, [number, number]>; start: string; end: string }; stop: { hard: string | null; soft: string | null }; products: number };
async function calc(deps: TodayDeps, req: Request): Promise<Calc> {
  const cat = await deps.cat(deps.cat64);
  if (!cat || !/오늘\s*출발/.test(cat.name)) throw new Error("카페24에서 '오늘출발' 분류를 찾지 못했어요 — 분류 번호나 이름이 바뀐 것 같아요");
  const [rule, cell, g1, sl] = await Promise.all([loadRule(deps), loadCell(deps), deps.list(deps.cat64, 1), sales(req)]);
  const inCat = g1.map((r) => r.product_no), { list, raw } = await loadProducts(deps, inCat);
  const plan = makePlan(list, cell.rows, new Set(inCat), rule);
  const stop = planStop(plan, cell.rows.length, list.length);
  if (!cat.ok) stop.hard = "오늘출발 분류의 진열방식이 '사용자지정'이 아니라서 순서를 세울 수 없어요 — 카페24에서 바꿔 주세요";
  return { rule, cell, g1, plan, raw, sales: sl, stop, products: list.length };
}
async function runPatch(deps: TodayDeps, id: number, patch: Record<string, unknown>): Promise<void> {
  const r = await deps.sb(`today_runs?id=eq.${id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() }) });
  if (!r.ok) throw new Error("오늘출발 기록을 저장하지 못했어요");
}
async function busy(deps: TodayDeps): Promise<string | null> {
  const r = await deps.sb(`today_runs?status=eq.running&select=id,updated_at,by_name`);
  if (!r.ok) throw new Error("오늘출발 기록을 읽지 못했어요");
  for (const x of await r.json() as { id: number; updated_at: string; by_name: string }[]) {
    if (Date.now() - new Date(x.updated_at).getTime() < STALE) return x.by_name || "다른 사람";
    await runPatch(deps, x.id, { status: "failed", ok: false, done_at: new Date().toISOString(), note: "중간에 끊김 — 일부만 바뀌었을 수 있어요. 다시 실행하면 이어서 맞춰져요" });
  }
  return null;
}
const LAST = `today_runs?or=(op_done.gt.0,sort_done.gt.0)&order=id.desc&limit=1`;   // 카페24로 한 번이라도 보낸 가장 최근 기록
const fileInfo = (c: { file_name: string; uploaded_at: string }) => ({ name: c.file_name, at: c.uploaded_at, age_min: Math.round((Date.now() - new Date(c.uploaded_at).getTime()) / 60e3), fresh: Date.now() - new Date(c.uploaded_at).getTime() <= FILE_MAX });

// ── 관리자와 CS팀이 같이 쓰는 것: 보기(today_state·today_status·today_preview)와 실행 요청(today_request). 쇼핑몰에 쓰는 것·설정은 여기 없다
const WORKER_ALIVE = 2 * 60e3, RUN_STUCK = 60 * 60e3, REQ_STUCK = 10 * 60e3, PC_STUCK = 5 * 60e3;
// 아직 도는 중인 실행이 있으면 안내, 오래 멈춘 것이면 '실패'로 정리하고 null
async function clearStuck(deps: TodayDeps, r: Record<string, unknown> | null): Promise<string | null> {
  if (!r || (r.status !== "requested" && r.status !== "running")) return null;
  const pc = r.runner === "pc", age = Date.now() - new Date(String((pc ? r.beat_at : null) ?? r.started_at ?? r.requested_at)).getTime();
  if (age < (pc ? PC_STUCK : r.status === "running" ? RUN_STUCK : REQ_STUCK)) return `${r.requested_by_name || "다른 사람"}님이 누른 자동화가 이미 실행 중이에요 — 끝나면 결과가 나와요`;
  await deps.sb(`automation_runs?id=eq.${r.id}&status=in.(requested,running)`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "failed", finished_at: new Date().toISOString(), step: null, error: pc ? "실행하던 PC의 창이 닫혀 끝나지 않았어요" : "맥이 중간에 꺼져 끝나지 않았어요" }) });
  return null;
}
async function runStatus(deps: TodayDeps): Promise<{ alive: boolean; run: Record<string, unknown> | null; other: boolean }> {
  const [w, r, o] = await Promise.all([deps.sb(`automation_workers?name=eq.mac&select=last_seen`), deps.sb(`automation_runs?kind=eq.today_ship&order=id.desc&limit=1&select=id,status,requested_by,requested_by_name,requested_at,started_at,finished_at,step,steps,result,error,runner,beat_at`),
    deps.sb(`automation_runs?kind=neq.today_ship&status=in.(requested,running)&requested_at=gt.${new Date(Date.now() - RUN_STUCK).toISOString()}&select=id&limit=1`)]);
  if (!w.ok || !r.ok || !o.ok) throw new Error("실행 상태를 읽지 못했어요");
  const last = (await w.json())[0]?.last_seen;
  return { alive: !!last && Date.now() - new Date(last).getTime() < WORKER_ALIVE, run: (await r.json())[0] ?? null, other: (await o.json()).length > 0 };
}
async function viewToday(action: string, req: Request, user: SortUser, deps: TodayDeps): Promise<Response | null> {
  if (action === "today_status") return json(await runStatus(deps));
  if (action === "today_request") {
    if (req.method !== "POST") return json({ error: "POST만" }, 405);
    const st = await runStatus(deps), on = await clearStuck(deps, st.run);
    if (on) return json({ error: on, busy: true }, 409);
    if (!st.alive) return json({ error: "대표님 맥이 꺼져 있거나 인터넷이 끊겨 있어요 — 맥이 켜지면 1분 안에 다시 누를 수 있어요" }, 409);
    const x = await deps.sb(`automation_runs`, { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ kind: "today_ship", status: "requested", requested_by: user.id, requested_by_name: user.name }) });
    if (x.status === 409) return json({ error: "방금 다른 사람이 눌렀어요 — 끝나면 결과가 나와요", busy: true }, 409);
    if (!x.ok) throw new Error("실행을 요청하지 못했어요 — 잠시 뒤 다시 눌러 주세요");
    return json({ ok: true, id: Number((await x.json())[0].id) });
  }
  if (action === "today_state") {
    const [rule, fr, rr, lr] = await Promise.all([loadRule(deps), deps.sb(`made_check_files?kind=eq.cell&select=file_name,uploaded_at,row_count`),
      deps.sb(`today_runs?select=id,kind,by_name,at,done_at,status,file_name,file_at,min_qty,op_done,sort_done,ok,checks,info,note&order=id.desc&limit=20`), deps.sb(`${LAST}&select=id,kind,at,by_name`)]);
    const f = fr.ok ? (await fr.json())[0] : null;
    let names: Record<string, string> = {};
    const ids = [...new Set([...rule.excluded, ...Object.keys(rule.links).map(Number)])];
    if (ids.length) names = Object.fromEntries([...(await readNow(deps, ids))].map(([n, p]) => [String(n), String(p.product_name ?? "")]));
    return json({ rule, names, file: f ? fileInfo(f) : null, runs: rr.ok ? await rr.json() : [], last: lr.ok ? ((await lr.json())[0] ?? null) : null });
  }

  if (action === "today_preview") {
    const c = await calc(deps, req);
    return json({
      rule: c.rule, file: fileInfo(c.cell), counts: c.plan.counts, stop: c.stop, products: c.products, period: { start: c.sales.start, end: c.sales.end },
      items: c.plan.items.map((x) => ({ ...x, qty: c.sales.map[x.no]?.[0] ?? 0 })).sort((a, b) => Number(b.want) - Number(a.want) || bySales(c.sales.map)(a.no, b.no)), unmatched: c.plan.unmatched,
    });
  }
  return null;
}
// ── 쇼핑몰 적용 시작·한 걸음 — 관리자(today_start·today_step)와 직원 PC 실행(today_pc_apply·today_pc_step)이 같이 쓴다
async function startApply(deps: TodayDeps, req: Request, user: SortUser, body: Record<string, unknown>): Promise<Response> {
  const who = await busy(deps);
  if (who) return json({ error: `지금 ${who}님이 오늘출발을 맞추는 중이에요 — 끝난 뒤 다시 눌러 주세요` }, 409);
  const c = await calc(deps, req);
  const fi = fileInfo(c.cell);
  if (!fi.fresh) return json({ error: `셀메이트 재고가 ${Math.floor(fi.age_min / 60)}시간 전 것이라 쓰지 않았어요 — [오늘출발 자동화]로 최신 재고를 받아 주세요`, stale: true }, 409);
  if (body.file_name && String(body.file_name) !== c.cell.file_name) return json({ error: "방금 받은 재고 파일이 아닌 다른 파일이 올라와 있어요 — 다시 실행해 주세요" }, 409);
  if (c.stop.hard) return json({ error: c.stop.hard }, 409);
  if (c.stop.soft && body.force !== true) return json({ error: c.stop.soft + " — 아무것도 바꾸지 않았어요. 미리보기에서 확인한 뒤 적용해 주세요", need_force: true }, 409);
  // 직원 PC 실행은 PC가 보낸 재고로 쓰므로 한 번에 넣는 수도 막는다(평소 10~20개) — 넘으면 대표님 확인
  const pcStop = user.role === "cs-today" ? pcAddStop(c.plan.counts) : null;
  if (pcStop) return json({ error: pcStop }, 409);
  const only = Array.isArray(body.only) ? new Set(body.only.map(Number)) : null;   // 일부 상품만(처음 시험용)
  const ops: RunOp[] = c.plan.items.filter((x) => (x.member || x.before !== x.after) && (!only || only.has(x.no)))
    .map((x) => ({ no: x.no, name: x.name, member: x.member, sentence: x.sentence, before: x.before, after: x.after, snap: snapOf(c.raw.get(x.no) ?? {}) }));
  const row = {
    kind: "apply", by_id: user.id, by_name: user.name, file_name: c.cell.file_name, file_at: c.cell.uploaded_at, min_qty: c.rule.min_qty, ops, before_order: c.g1.map((r) => r.product_no), sales: c.sales.map,
    info: { counts: c.plan.counts, unmatched: c.plan.unmatched, only: only ? [...only] : null, period: { start: c.sales.start, end: c.sales.end } },
  };
  const r = await deps.sb(`today_runs`, { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
  if (!r.ok) throw new Error("기록을 만들지 못해 시작하지 않았어요");
  return json({ run_id: Number((await r.json())[0].id), ops: ops.length, counts: c.plan.counts, unmatched: c.plan.unmatched });
}
async function stepApply(deps: TodayDeps, user: SortUser, id: number): Promise<Response> {
  if (!Number.isInteger(id) || id <= 0) return json({ error: "기록 번호 오류" }, 400);
  const rr = await deps.sb(`today_runs?id=eq.${id}&select=*`), run = rr.ok ? (await rr.json())[0] as Run | undefined : undefined;
  if (!run) return json({ error: "없는 기록이에요" }, 404);
  if (run.by_id !== user.id) return json({ error: "다른 사람이 시작한 실행이에요" }, 403);
  if (run.status !== "running") return json({ error: "이미 끝났거나 멈춘 실행이에요" }, 409);
  const fail = async (msg: string, patch: Record<string, unknown> = {}) => {
    await deps.flush();
    await runPatch(deps, id, { ...patch, status: "failed", ok: false, done_at: new Date().toISOString(), note: [run.note, `중간에 멈춤: ${msg}`].filter(Boolean).join(" · ").slice(0, 600) });
    return json({ error: msg, failed: true }, 500);
  };

  // 1단계: 상품마다 요약설명·분류 소속 (한 상품 = 요청 한 번)
  if (run.op_done < run.ops.length) {
    const part = run.ops.slice(run.op_done, run.op_done + OP_STEP);
    let done = run.op_done;
    try {
      // 보내기 직전에 다시 읽어 그 사이 사람이 고친 문구를 덮지 않는다
      const [now, g1] = await Promise.all([readNow(deps, part.map((o) => o.no)), deps.list(deps.cat64, 1)]);
      const inNow = new Set(g1.map((r) => r.product_no)), before = new Map<number, string>(), send: (TodayOp | null)[] = [];
      for (const o of part) {
        const p = now.get(o.no); if (!p) { send.push(null); continue; }
        const cur = String(p.summary_description ?? ""); before.set(o.no, cur);
        const next = o.restore !== undefined && stripSentence(cur) === stripSentence(o.restore) ? o.restore : applySentence(cur, o.sentence);
        const op: TodayOp = { no: o.no };
        if (next !== cur) op.summary = next;
        if (o.member === "add" && !inNow.has(o.no)) op.member = "add";
        if (o.member === "remove" && inNow.has(o.no)) op.member = "remove";
        send.push(op.summary !== undefined || op.member ? op : null);
      }
      const guard = deps.todayGuard(send.filter((x): x is TodayOp => !!x), before, user);
      for (const op of send) { if (op) await deps.todayWrite(op, guard, { name: user.name }); done++; }
    } catch (e) { return await fail(String((e as Error)?.message ?? e).slice(0, 300), { op_done: done }); }
    await deps.flush();
    await runPatch(deps, id, { op_done: done });
    return json({ done: false, phase: "products", progress: done, total: run.ops.length });
  }

  // 2단계: 순서 — 최근 7일 주문수량 많은 순(되돌리기는 예전 순서)
  //   카페24는 상품을 넣고 뺀 것이 분류 목록에 조금 늦게 나타난다(2026-12-16 첫 시험: 방금 뺀 상품이 목록에 남아 있어 순서 쓰기가 422로 멈춤)
  //   → 넣은 것은 있고 뺀 것은 없는 목록이 **두 번 이어서** 나올 때까지 기다린다(한 요청에 약 20초, 열두 번까지 — 실측 30~60초)
  const pause = deps.pause ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const adds = run.ops.filter((o) => o.member === "add").map((o) => o.no), dels = run.ops.filter((o) => o.member === "remove").map((o) => o.no);
  const settled = (rows: SortRow[]) => { const s = new Set(rows.map((r) => r.product_no)); return adds.every((n) => s.has(n)) && dels.every((n) => !s.has(n)); };
  const waitMore = async () => {
    const w = (Number(run.info?.waits) || 0) + 1;
    if (w > 12) return await fail("카페24 분류 목록에 넣고 뺀 상품이 4분 넘게 반영되지 않았어요 — 잠시 뒤 다시 실행해 주세요");
    await runPatch(deps, id, { info: { ...(run.info ?? {}), waits: w } });
    return json({ done: false, phase: "order", progress: run.sort_done, total: run.sort_target?.length ?? 0, waiting: true });
  };
  let g1 = await deps.list(deps.cat64, 1);
  if (!run.sort_target && adds.length + dels.length) {
    let ok = 0;
    for (let i = 0; i < 9 && ok < 2; i++) { if (i) { await pause(2000); g1 = await deps.list(deps.cat64, 1); } ok = settled(g1) ? ok + 1 : 0; }
    if (ok < 2) return await waitMore();
  }
  const cur = g1.map((r) => r.product_no);
  let target = run.sort_target;
  if (!target) {
    if (run.kind === "apply") target = tiered([...cur].sort(bySales(run.sales)), g1);
    else { const old = ((run.info?.order ?? []) as number[]).map(Number); target = tiered([...cur.filter((n) => !old.includes(n)), ...old.filter((n) => cur.includes(n))], g1); }
    await runPatch(deps, id, { sort_target: target });
  }
  if (!sameSet(target, cur)) return !settled(g1) ? await waitMore() : await fail("순서를 세우는 사이 오늘출발의 상품이 바뀌었어요 — 다시 실행해 주세요");
  if (run.sort_done < target.length) {
    let done = run.sort_done, guard: SortGuard;
    try {
      guard = await deps.guard(deps.cat64, user);
      if (!sameSet(target, [...guard.members])) return await waitMore();   // 확인용으로 다시 읽은 목록이 아직 옛것
      for (let i = run.sort_done; i < Math.min(target.length, run.sort_done + SORT_STEP); i++) { await deps.write(deps.cat64, target[i], i + 1, guard, { name: user.name }); done = i + 1; }
    } catch (e) { return await fail(String((e as Error)?.message ?? e).slice(0, 300), { sort_done: done }); }
    await deps.flush();
    await runPatch(deps, id, { sort_done: done });
    return json({ done: false, phase: "order", progress: done, total: target.length });
  }

  // 3단계: 카페24에서 다시 읽어 확인
  const now = await readNow(deps, run.ops.map((o) => o.no)), inNow = new Set(cur), bad: { no: number; name: string; why: string }[] = [];
  for (const o of run.ops) {
    const p = now.get(o.no); if (!p) { bad.push({ no: o.no, name: o.name, why: "상품을 읽지 못함" }); continue; }
    const got = String(p.summary_description ?? "");
    if (o.restore !== undefined ? extractSentence(got) !== extractSentence(o.restore) : extractSentence(got) !== o.sentence) bad.push({ no: o.no, name: o.name, why: "요약설명이 다름" });
    if (o.member === "add" && !inNow.has(o.no)) bad.push({ no: o.no, name: o.name, why: "분류에 안 들어감" });
    if (o.member === "remove" && inNow.has(o.no)) bad.push({ no: o.no, name: o.name, why: "분류에서 안 빠짐" });
    const s = snapOf(p); if (o.snap && (s.name !== o.snap.name || s.price !== o.snap.price || s.display !== o.snap.display || s.selling !== o.snap.selling)) bad.push({ no: o.no, name: o.name, why: "이름·가격·진열·판매 상태가 시작할 때와 다름(그 사이 바뀌었을 수 있음)" });
  }
  const expect = tiered(target, g1), untouched = run.before_order.filter((n) => !run.ops.some((o) => o.no === n && o.member === "remove") && !inNow.has(n));
  const checks = { texts_members_ok: !bad.length, bad: bad.slice(0, 30), order_ok: expect.every((n, i) => cur[i] === n), others_kept: !untouched.length, lost: untouched.slice(0, 20), count: cur.length };
  const ok = checks.texts_members_ok && checks.order_ok && checks.others_kept;
  await runPatch(deps, id, { status: "done", ok, done_at: new Date().toISOString(), checks });
  const n = (f: (o: RunOp) => boolean) => run.ops.filter(f).length;
  return json({ done: true, result: { ok, run_id: id, kind: run.kind, checks, added: n((o) => o.member === "add"), removed: n((o) => o.member === "remove"), texts: n((o) => o.before !== o.after), count: cur.length, unmatched: (run.info?.unmatched ?? []) as unknown[] } });
}

// ── 직원 PC에서 직접 실행(2026-12-16 대표 요청 — 대표 맥이 꺼져 있어도 되게)
//   셀메이트 일(주문관리 STEP 1~2·재고 엑셀)은 그 PC의 연결 프로그램(danarobe-sellmate-today.user.js, 공개 저장소에 없음)이 하고, 여기는 기록·재고 저장·쇼핑몰 적용만 한다.
//   관리자·CS팀. CS팀은 **자기가 시작해서 지금 도는 PC 실행** 안에서만 적용할 수 있고(pcRun), 많이 빠질 때의 강행·일부만·되돌리기·설정은 못 한다.
//   today_pc_start → today_pc_beat … → today_pc_apply {id, file_name, rows} → today_pc_step … (끝나면 여기서 기록을 닫음) / 실패하면 today_pc_fail
export const TODAY_PC_ACTIONS = ["today_pc_start", "today_pc_beat", "today_pc_apply", "today_pc_step", "today_pc_fail"];
type PcRun = { id: number; status: string; requested_by: string; runner: string | null; steps: unknown[]; beat_at: string };
async function pcRun(deps: TodayDeps, user: SortUser, id: number): Promise<PcRun | null> {
  if (!Number.isInteger(id) || id <= 0) return null;
  const r = await deps.sb(`automation_runs?id=eq.${id}&kind=eq.today_ship&runner=eq.pc&status=eq.running&requested_by=eq.${encodeURIComponent(user.id)}&select=id,status,requested_by,runner,steps,beat_at`);
  return r.ok ? (await r.json())[0] ?? null : null;
}
async function pcPatch(deps: TodayDeps, id: number, patch: Record<string, unknown>): Promise<void> {
  const r = await deps.sb(`automation_runs?id=eq.${id}&runner=eq.pc&status=eq.running`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ ...patch, beat_at: new Date().toISOString() }) });
  if (!r.ok) throw new Error("진행 상황을 저장하지 못했어요");
}
const pcSteps = (x: unknown) => (Array.isArray(x) ? x : []).slice(0, 20).map((s) => { const o = (s ?? {}) as Record<string, unknown>; return { name: String(o.name ?? "").slice(0, 60), at: String(o.at ?? "").slice(0, 30), ...(o.note ? { note: String(o.note).slice(0, 160) } : {}) }; });
// 받은 재고 줄을 정해진 칸·꼴로만 다시 만든다(화면이 보낸 것을 그대로 저장하지 않음)
function cleanRows(x: unknown): CellRow[] | null {
  if (!Array.isArray(x) || x.length < 1000 || x.length > 30000) return null;
  const out: CellRow[] = [], t = (v: unknown, n: number) => String(v ?? "").slice(0, n), q = (v: unknown) => { const n = Number(v); return Number.isFinite(n) && Math.abs(n) < 1e6 ? n : NaN; };
  for (const r of x as Record<string, unknown>[]) {
    const stock = q(r?.stock), unshipped = q(r?.unshipped), safe = r?.safe === null || r?.safe === undefined ? null : q(r.safe);
    if (!r || typeof r !== "object" || !t(r.name, 300) || Number.isNaN(stock) || Number.isNaN(unshipped) || Number.isNaN(safe as number)) return null;
    const cost = r?.cost === null || r?.cost === undefined || r?.cost === "" ? null : q(r.cost);   // 공급처·원가(2026-12-17 — 주문 점검 제작 상품 엑셀) — 보낸 경우에만
    out.push({ name: t(r.name, 300), opt: t(r.opt, 200), code: t(r.code, 40), stock, unshipped, safe, sname: t(r.sname, 300), soldout: r.soldout === true, ...(r.supplier != null ? { supplier: t(r.supplier, 100) } : {}), ...(cost !== null && !Number.isNaN(cost) ? { cost } : {}) } as CellRow);
  }
  return out;
}
export async function handleTodayPc(action: string, req: Request, user: SortUser, deps: TodayDeps): Promise<Response> {
  if (!TODAY_PC_ACTIONS.includes(action) || (user.role !== "admin" && user.role !== "cs-today")) return json({ error: "권한 없음" }, 403);
  if (req.method !== "POST") return json({ error: "POST만" }, 405);
  const body = await req.json().catch(() => ({})) as Record<string, unknown>;
  if (action === "today_pc_start") {
    const st = await runStatus(deps), on = await clearStuck(deps, st.run);
    if (on) return json({ error: on, busy: true }, 409);
    if (st.other && st.alive) return json({ error: "대표님 맥에서 다른 자동화가 도는 중이에요 — 끝나면 다시 눌러 주세요(같은 셀메이트를 동시에 만지지 않게)" }, 409);
    const now = new Date().toISOString(), x = await deps.sb(`automation_runs`, { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ kind: "today_ship", status: "running", runner: "pc", requested_by: user.id, requested_by_name: user.name, started_at: now, beat_at: now, step: "셀메이트 여는 중" }) });
    if (x.status === 409) return json({ error: "방금 다른 사람이 눌렀어요 — 끝나면 결과가 나와요", busy: true }, 409);
    if (!x.ok) throw new Error("실행을 시작하지 못했어요 — 잠시 뒤 다시 눌러 주세요");
    return json({ ok: true, id: Number((await x.json())[0].id) });
  }
  const id = Number(body.id), run = await pcRun(deps, user, id);
  if (!run) return json({ error: "이 PC에서 도는 실행이 아니에요(이미 끝났거나 멈춤)", gone: true }, 409);
  if (action === "today_pc_beat") {
    await pcPatch(deps, id, { step: String(body.step ?? "").slice(0, 120) || null, ...(body.steps !== undefined ? { steps: pcSteps(body.steps) } : {}) });
    return json({ ok: true });
  }
  const end = (ok: boolean, msg: string, steps?: unknown) => pcPatch(deps, id, { status: ok ? "done" : "failed", finished_at: new Date().toISOString(), step: null, result: ok ? msg.slice(0, 1500) : null, error: ok ? null : msg.slice(0, 600), ...(steps ? { steps } : {}) });
  if (action === "today_pc_fail") { await end(false, String(body.error ?? "멈춤")); return json({ ok: true }); }
  if (action === "today_pc_apply") {
    const rows = cleanRows(body.rows), name = String(body.file_name ?? "");
    if (!rows || !/^stk_stockList_[\d_]+\.csv$/.test(name)) return json({ error: "재고 파일의 모양이 달라요 — 쇼핑몰은 바꾸지 않았어요" }, 400);
    const pr = await deps.sb(`made_check_files?kind=eq.cell&select=row_count`), prev = pr.ok ? Number((await pr.json())[0]?.row_count) || 0 : 0;
    if (prev && rows.length < prev * 0.8) return json({ error: `재고가 ${rows.length}줄로 지난번(${prev}줄)보다 많이 적어요 — 파일이 잘못된 것 같아 멈췄어요` }, 409);
    const w = await deps.sb(`made_check_files?on_conflict=kind`, { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ kind: "cell", file_name: name, uploaded_by: user.name, uploaded_at: new Date().toISOString(), row_count: rows.length, rows }) });
    if (!w.ok) throw new Error("재고를 저장하지 못했어요");
    await pcPatch(deps, id, { step: "오늘출발 계산" });
    return await startApply(deps, req, user, { file_name: name });   // force·only 는 넘기지 않는다
  }
  // today_pc_step
  const res = await stepApply(deps, user, Number(body.run_id)), b = await res.clone().json() as Record<string, unknown>;
  if (b.done) {
    const x = b.result as { ok: boolean; added: number; removed: number; texts: number; count: number; unmatched: { name: string }[]; checks: { bad?: { name: string; why: string }[] } }, un = x.unmatched ?? [];
    const line = `오늘출발 ${x.count}개 (넣음 ${x.added} · 뺌 ${x.removed} · 문구 바꿈 ${x.texts}) · ${user.name}님 PC에서 실행${body.note ? " · " + String(body.note).slice(0, 200) : ""}${un.length ? ` · 셀메이트와 못 맞춘 상품 ${un.length}개는 그대로 둠: ${un.slice(0, 5).map((u) => u.name).join(", ")}` : ""}`;
    await end(x.ok, x.ok ? line : `적용한 뒤 다시 읽어 보니 다른 곳이 있어요 — ${(x.checks.bad ?? []).slice(0, 5).map((u) => `${u.name}(${u.why})`).join(", ") || "순서"}`);
  } else if (b.error) await end(false, String(b.error));
  else await pcPatch(deps, id, { step: b.phase === "products" ? `카페24 분류·요약설명 ${b.progress}/${b.total}` : `카페24 순서 ${b.progress}/${b.total}` });
  return res;
}

// CS팀(2026-12-16 대표 요청 "CS 직원 PC에서도 누를 수 있게") — 보기와 실행 요청만. 누가 CS팀인지는 index.ts 가 원래 역할(app_users.role)로 확인한다
export const TODAY_CS_ACTIONS = ["today_status", "today_request", "today_state", "today_preview"];
export async function handleTodayCs(action: string, req: Request, user: SortUser, deps: TodayDeps): Promise<Response> {
  if (!TODAY_CS_ACTIONS.includes(action)) return json({ error: "관리자만 쓸 수 있습니다" }, 403);
  return await viewToday(action, req, user, deps) ?? json({ error: "unknown action" }, 400);
}

export async function handleToday(action: string, req: Request, url: URL, user: SortUser, deps: TodayDeps): Promise<Response> {
  if (user.role !== "admin") return json({ error: "관리자만 쓸 수 있습니다" }, 403);
  const body = req.method === "POST" ? await req.json().catch(() => ({})) as Record<string, unknown> : {};

  const seen = await viewToday(action, req, user, deps);   // 보기·실행 요청(CS팀과 같은 길)
  if (seen) return seen;

  if (action === "today_start") return req.method === "POST" ? await startApply(deps, req, user, body) : json({ error: "POST만" }, 405);

  if (action === "today_revert_start") {
    if (req.method !== "POST") return json({ error: "POST만" }, 405);
    const who = await busy(deps);
    if (who) return json({ error: `지금 ${who}님이 오늘출발을 맞추는 중이에요 — 끝난 뒤 다시 눌러 주세요` }, 409);
    const lr = await deps.sb(`${LAST}&select=*`), last = lr.ok ? (await lr.json())[0] as Run | undefined : undefined;
    if (!last) return json({ error: "되돌릴 실행 기록이 없어요" }, 409);
    if (Number(body.run_id) !== Number(last.id)) return json({ error: "그 사이 다른 실행이 있었어요 — 화면을 새로 고친 뒤 다시 눌러 주세요" }, 409);
    const done = last.ops.slice(0, last.op_done), now = await readNow(deps, done.map((o) => o.no)), g1 = await deps.list(deps.cat64, 1), inNow = new Set(g1.map((r) => r.product_no));
    const ops: RunOp[] = [];
    for (const o of done) {
      const p = now.get(o.no); if (!p) continue;   // 그 사이 지워진 상품
      const cur = String(p.summary_description ?? ""), was = last.before_order.includes(o.no);
      // 다른 문구가 그대로면 그때 글자 그대로, 사람이 그 사이 고쳤으면 당일 출고 문장만 예전 것으로
      const back = stripSentence(cur) === stripSentence(o.before) ? o.before : applySentence(cur, extractSentence(o.before));
      const member = was && !inNow.has(o.no) ? "add" : !was && inNow.has(o.no) ? "remove" : null;
      if (member || back !== cur) ops.push({ no: o.no, name: o.name, member, sentence: extractSentence(o.before), before: cur, after: back, restore: back, snap: snapOf(p) });
    }
    const row = { kind: "revert", by_id: user.id, by_name: user.name, ops, before_order: g1.map((r) => r.product_no), sales: {}, info: { of: last.id, order: last.before_order }, note: `기록 #${last.id} 되돌리기` };
    const r = await deps.sb(`today_runs`, { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
    if (!r.ok) throw new Error("기록을 만들지 못해 시작하지 않았어요");
    return json({ run_id: Number((await r.json())[0].id), ops: ops.length });
  }

  if (action === "today_step") return req.method === "POST" ? await stepApply(deps, user, Number(body.run_id)) : json({ error: "POST만" }, 405);

  if (action === "today_config") {
    if (req.method !== "POST") return json({ error: "POST만" }, 405);
    const rule = await loadRule(deps);
    if (body.min_qty !== undefined) { const n = Number(body.min_qty); if (!Number.isInteger(n) || n < 1 || n > 1000) return json({ error: "기준 수량은 1~1000으로 적어 주세요" }, 400); rule.min_qty = n; }
    if (body.excluded !== undefined) { const a = Array.isArray(body.excluded) ? body.excluded.map(Number) : []; if (a.length > 500 || a.some((n) => !Number.isInteger(n) || n <= 0)) return json({ error: "제외 상품 번호가 올바르지 않아요" }, 400); rule.excluded = [...new Set(a)]; }
    if (body.link !== undefined) {
      const l = (body.link ?? {}) as Record<string, unknown>, no = Number(l.no), cell = String(l.cell ?? "").trim().slice(0, 200);
      if (!Number.isInteger(no) || no <= 0) return json({ error: "상품 번호가 올바르지 않아요" }, 400);
      if (!cell) delete rule.links[String(no)];
      else { if (!(await loadCell(deps)).rows.some((r) => r.name === cell)) return json({ error: "셀메이트 재고 파일에 없는 이름이에요" }, 400); rule.links[String(no)] = cell; }
    }
    const r = await deps.sb(`today_config?on_conflict=k`, { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ k: "rule", v: rule, at: new Date().toISOString(), by_name: user.name }) });
    if (!r.ok) return json({ error: "설정을 저장하지 못했어요" }, 500);
    return json({ ok: true, rule });
  }
  if (action === "today_find") {
    const q = (url.searchParams.get("q") ?? "").replace(/\s+/g, "").toLowerCase();
    if (q.length < 2) return json({ rows: [] });
    const m = new Map<string, { opts: number; avail: number; sname: string }>();
    for (const r of (await loadCell(deps)).rows) {
      if (!`${r.name}${r.sname ?? ""}`.replace(/\s+/g, "").toLowerCase().includes(q)) continue;
      const x = m.get(r.name) ?? { opts: 0, avail: 0, sname: r.sname ?? "" }; x.opts++; x.avail += (Number(r.stock) || 0) - (Number(r.unshipped) || 0); m.set(r.name, x);
    }
    return json({ rows: [...m].slice(0, 30).map(([name, x]) => ({ name, ...x })) });
  }
  if (action === "today_detail") {
    const id = Number(url.searchParams.get("run_id"));
    if (!Number.isInteger(id) || id <= 0) return json({ error: "기록 번호 오류" }, 400);
    const r = await deps.sb(`today_runs?id=eq.${id}&select=id,kind,ops,op_done,checks,info,note`), row = r.ok ? (await r.json())[0] : null;
    if (!row) return json({ error: "없는 기록이에요" }, 404);
    return json(row);
  }
  return json({ error: "unknown action" }, 400);
}
