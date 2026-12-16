// ═══════════════════════════════════════════════
// 중분류 자동 넣기 (2026-12-16 대표 요청 — "새 상품 중분류에 자동으로 들어가게")
//   기획 대분류(임산부 추천 49 · 오늘출발 64 · MADE 76 · SIZE PICK 99 · 연말룩 추천 116)에는 있는데
//   그 아래 중분류(OUTER·TOP·ONE-PIECE·BOTTOM·ACC·SET) 어디에도 없는 상품을 맞는 중분류에 넣고,
//   대분류에서 빠진 상품은 중분류에서도 뺀다. 매일 03:10(자동 진열 '매일 자동' 바로 뒤) + [지금 실행].
//   ① 넣을 곳 = 상품이 원래 속한 종류(OUTER 24 · TOP 25 · ONE-PIECE 32 · BOTTOM 26 · ACC 27 과 그 아래 분류)와 이름이 같은 중분류. 두 종류면 양쪽
//   ② 이름이 "[SET" 으로 시작하고 그 대분류에 SET 중분류가 있으면 SET 에만
//   ③ 맞는 중분류가 없거나 종류가 없는 상품은 넣지 않고 '직접 넣어야 할 상품'으로 알린다
//   ④ 이미 어느 중분류에든 들어 있는 상품은 건드리지 않는다(사람이 고른 자리 존중). 순서도 안 바꾼다 — 새 상품은 카페24 설정대로 맨 위
//   대분류 상품·순서, 추천상품 영역(Best Sellers)은 건드리지 않는다.
//
// 이 파일은 카페24에 직접 요청하지 않는다 — 읽기·쓰기는 index.ts 가 넘겨준 함수(deps)로만. 쓰기 통로 = index.ts 의 c24pSubWrite.
//
// 액션 (관리자 로그인)
//   GET  ?action=autod_sub_state     대상 대분류 + 마지막 실행 결과
//   GET  ?action=autod_sub_preview   지금 넣을·뺄 상품 계산만 (카페24 읽기만)
//   POST ?action=autod_sub_run       실행 → 결과(autodisp_config 'sub_last' 에도 저장)
// ═══════════════════════════════════════════════
import { json } from "../_shared/util.ts";

export type SubUser = { id: string; name: string; role: string };
export type SubGuard = { parent: number; sub: number; role: string; inParent: Set<number>; inSub: Set<number>; at: number };
export type SubDeps = {
  get(path: string): Promise<Record<string, unknown>>;
  sb(path: string, init?: RequestInit): Promise<Response>;
  list(catNo: number, group: 1 | 2 | 3): Promise<{ product_no: number }[]>;
  parents: number[];
  guard(parent: number, sub: number, user: SubUser): Promise<SubGuard>;
  write(op: "add" | "remove", productNo: number, guard: SubGuard, who: { name: string }): Promise<void>;
};

export const BASE: Record<number, string> = { 24: "OUTER", 25: "TOP", 32: "ONE-PIECE", 26: "BOTTOM", 27: "ACC" };
export type Cat = { no: number; name: string; parent: number };
export type Sub = { no: number; name: string; members: number[] };
export type Info = { name: string; cats: number[] };
export type Op = { op: "add" | "remove"; no: number; parent: number; sub: number; sub_name: string };
export type Unplaced = { no: number; parent: number; reason: string };
const DAILY_USER: SubUser = { id: "cron", name: "매일 자동", role: "admin" };
const MAX_MS = 90e3;   // 한 번 실행에 쓰는 시간
const MAX_READ = 80;   // 한 번에 분류를 읽어 볼 상품 수 — 넘으면 나머지는 다음 실행에
const nonce = () => `_=${Date.now()}${Math.floor(Math.random() * 1000)}`;

// 상품이 속한 분류들 → 종류 이름들(그 분류나 윗분류가 OUTER·TOP·ONE-PIECE·BOTTOM·ACC 대분류인 것)
//   종류 대분류에 아예 없는 상품(실측 2026-12-16: MADE·SIZE PICK 에만 등록된 원피스)은 이미 들어 있는 다른 기획 분류의 중분류 이름(예: MADE › ONE-PIECE)으로 본다
const BASE_NAMES = new Set(Object.values(BASE));
export function typesOf(catNos: number[], cats: Map<number, Cat>): Set<string> {
  const out = new Set<string>();
  for (let c of catNos) {
    for (let i = 0; i < 5 && c > 1; i++) { if (BASE[c]) { out.add(BASE[c]); break; } c = cats.get(c)?.parent ?? 0; }
  }
  if (!out.size) for (const c of catNos) { const nm = (cats.get(c)?.name ?? "").trim().toUpperCase(); if (BASE_NAMES.has(nm)) out.add(nm); }
  return out;
}
// 대분류에는 있는데 어느 중분류에도 없는 상품
export function missingOf(inParent: number[], subs: Sub[]): number[] {
  const any = new Set(subs.flatMap((s) => s.members));
  return inParent.filter((n) => !any.has(n));
}
// 한 대분류의 할 일(계산만). info = 빠진 상품의 이름·속한 분류(못 읽은 상품은 없음)
export function planParent(parent: number, inParent: number[], subs: Sub[], info: Map<number, Info>, cats: Map<number, Cat>): { ops: Op[]; unplaced: Unplaced[] } {
  if (!inParent.length) throw new Error("대분류 상품 목록이 비어 있어 건드리지 않았어요");
  const ops: Op[] = [], unplaced: Unplaced[] = [];
  const byName = new Map(subs.map((s) => [s.name.trim().toUpperCase(), s]));
  const set = byName.get("SET");
  for (const no of missingOf(inParent, subs)) {
    const i = info.get(no);
    if (!i) { unplaced.push({ no, parent, reason: "상품 정보를 읽지 못함(다음 실행에 다시 봄)" }); continue; }
    if (set && i.name.trim().startsWith("[SET")) { ops.push({ op: "add", no, parent, sub: set.no, sub_name: set.name }); continue; }
    const types = typesOf(i.cats, cats);
    const to = [...types].map((t) => byName.get(t)).filter((s): s is Sub => !!s);
    if (!to.length) unplaced.push({ no, parent, reason: types.size ? `${[...types].join("·")} 중분류가 없음` : "OUTER·TOP·ONE-PIECE·BOTTOM·ACC 어디에도 없는 상품" });
    for (const s of to) ops.push({ op: "add", no, parent, sub: s.no, sub_name: s.name });
  }
  const pset = new Set(inParent);
  const rem: Op[] = [];
  for (const s of subs) for (const no of s.members) if (!pset.has(no)) rem.push({ op: "remove", no, parent, sub: s.no, sub_name: s.name });
  // 목록을 잘못 읽었을 때 한꺼번에 빠지는 사고 막기
  const total = subs.reduce((a, s) => a + s.members.length, 0);
  if (rem.length > 10 && rem.length > total / 2) throw new Error(`중분류에서 빠질 상품이 너무 많아(${rem.length}개) 건드리지 않았어요 — 대분류 목록을 확인해 주세요`);
  return { ops: [...ops, ...rem], unplaced };
}

async function allCats(deps: SubDeps): Promise<Map<number, Cat>> {
  const out = new Map<number, Cat>();
  for (let off = 0; off < 2000; off += 100) {
    const b = await deps.get(`/admin/categories?shop_no=1&limit=100&offset=${off}&fields=category_no,category_name,parent_category_no&${nonce()}`);
    const rows = (b.categories ?? []) as Record<string, unknown>[];
    for (const c of rows) out.set(Number(c.category_no), { no: Number(c.category_no), name: String(c.category_name ?? "").trim(), parent: Number(c.parent_category_no) });
    if (rows.length < 100) break;
  }
  if (!out.size) throw new Error("카페24 분류 목록을 읽지 못했어요");
  return out;
}
type Plan = { ops: Op[]; unplaced: Unplaced[]; errors: { parent: number; message: string }[]; parents: { no: number; name: string; products: number; subs: { no: number; name: string; products: number }[] }[]; names: Record<string, string> };
async function makePlan(deps: SubDeps): Promise<Plan> {
  const cats = await allCats(deps);
  const read: { parent: number; inParent: number[]; subs: Sub[] }[] = [];
  const plan: Plan = { ops: [], unplaced: [], errors: [], parents: [], names: {} };
  for (const parent of deps.parents) {
    try {
      const kids = [...cats.values()].filter((c) => c.parent === parent);
      if (!cats.has(parent) || !kids.length) throw new Error("카페24에 없는 분류이거나 중분류가 없어요");
      const [p, ...ss] = await Promise.all([deps.list(parent, 1), ...kids.map((k) => deps.list(k.no, 1))]);
      const subs = kids.map((k, i) => ({ no: k.no, name: k.name, members: ss[i].map((r) => r.product_no) }));
      read.push({ parent, inParent: p.map((r) => r.product_no), subs });
      plan.parents.push({ no: parent, name: cats.get(parent)!.name, products: p.length, subs: subs.map((s) => ({ no: s.no, name: s.name, products: s.members.length })) });
    } catch (e) { plan.errors.push({ parent, message: String((e as Error)?.message ?? e).slice(0, 200) }); }
  }
  // 빠진 상품만 하나씩 읽는다(이름 + 속한 분류)
  const info = new Map<number, Info>();
  const need = [...new Set(read.flatMap((r) => missingOf(r.inParent, r.subs)))].slice(0, MAX_READ);
  for (const no of need) {
    try {
      const p = ((await deps.get(`/admin/products/${no}?shop_no=1&${nonce()}`)).product ?? {}) as Record<string, unknown>;
      const cs = Array.isArray(p.category) ? (p.category as Record<string, unknown>[]).map((c) => Number(c.category_no)).filter((n) => Number.isInteger(n) && n > 0) : null;
      if (cs && Number(p.product_no) === no) { info.set(no, { name: String(p.product_name ?? ""), cats: cs }); plan.names[no] = String(p.product_name ?? ""); }
    } catch { /* 못 읽은 상품은 '직접 넣어야 할 상품'으로 */ }
  }
  for (const r of read) {
    try { const out = planParent(r.parent, r.inParent, r.subs, info, cats); plan.ops.push(...out.ops); plan.unplaced.push(...out.unplaced); }
    catch (e) { plan.errors.push({ parent: r.parent, message: String((e as Error)?.message ?? e).slice(0, 200) }); }
  }
  // 빼는 상품 이름(화면 표시용) — 못 읽어도 실행에는 상관없다
  const rest = [...new Set(plan.ops.map((o) => o.no).filter((n) => !(n in plan.names)))].slice(0, 100);
  if (rest.length) {
    try {
      const b = await deps.get(`/admin/products?shop_no=1&product_no=${rest.join(",")}&fields=product_no,product_name&limit=100&${nonce()}`);
      for (const p of (b.products ?? []) as Record<string, unknown>[]) plan.names[Number(p.product_no)] = String(p.product_name ?? "");
    } catch { /* 이름 없이 번호만 */ }
  }
  return plan;
}

export async function runSub(deps: SubDeps, user: SubUser): Promise<Record<string, unknown>> {
  const at = new Date().toISOString();
  const t0 = Date.now();
  let v: Record<string, unknown>;
  try {
    const plan = await makePlan(deps);
    const done: Op[] = [], failed: (Op & { message: string })[] = [];
    const groups = new Map<string, Op[]>();
    for (const o of plan.ops) { const k = `${o.parent}:${o.sub}`; groups.set(k, [...(groups.get(k) ?? []), o]); }
    for (const list of groups.values()) {
      // ponytail: 한 번 실행은 90초까지만 쓰고 남은 것은 다음 실행(다음 날 새벽 또는 [지금 실행])이 이어서 한다 — 한 번에 수백 개를 옮길 일이 생기면 나눠 돌리기로
      if (Date.now() - t0 > MAX_MS) { for (const o of list) failed.push({ ...o, message: "시간이 모자라 다음 실행으로 미뤘어요" }); continue; }
      let guard: SubGuard | null = null, gerr = "";
      try { guard = await deps.guard(list[0].parent, list[0].sub, user); } catch (e) { gerr = String((e as Error)?.message ?? e).slice(0, 200); }
      for (const o of list) {
        if (!guard) { failed.push({ ...o, message: gerr }); continue; }
        try { await deps.write(o.op, o.no, guard, { name: user.name }); done.push(o); }
        catch (e) { failed.push({ ...o, message: String((e as Error)?.message ?? e).slice(0, 200) }); }
      }
    }
    // 카페24는 넣고 뺀 것이 분류 목록에 30~60초 늦게 나타난다(오늘출발 자동화 실측) — 그래서 바로 다시 읽어 확인하지 않는다. 남은 것은 [미리보기]로
    v = { at, by: user.name, ok: !failed.length && !plan.errors.length, added: done.filter((o) => o.op === "add"), removed: done.filter((o) => o.op === "remove"), failed, unplaced: plan.unplaced, errors: plan.errors, names: plan.names, parents: plan.parents };
  } catch (e) { v = { at, by: user.name, ok: false, error: String((e as Error)?.message ?? e).slice(0, 240) }; }
  try { await deps.sb(`autodisp_config?on_conflict=k`, { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ k: "sub_last", v, at, by_name: user.name }) }); } catch { /* 기록 실패는 결과를 바꾸지 않음 */ }
  return v;
}
export const runSubDaily = (deps: SubDeps) => runSub(deps, DAILY_USER);

export async function handleSubcat(action: string, req: Request, user: SubUser, deps: SubDeps): Promise<Response> {
  if (user.role !== "admin") return json({ error: "관리자만 쓸 수 있습니다" }, 403);
  if (action === "autod_sub_state") {
    const r = await deps.sb(`autodisp_config?k=eq.sub_last&select=v`);
    return json({ parents: deps.parents, last: r.ok ? ((await r.json())[0]?.v ?? null) : null });
  }
  if (action === "autod_sub_preview") return json(await makePlan(deps));
  if (action === "autod_sub_run") {
    if (req.method !== "POST") return json({ error: "POST 로 보내 주세요" }, 405);
    return json(await runSub(deps, user));
  }
  return json({ error: "알 수 없는 요청" }, 400);
}
