// ═══════════════════════════════════════════════
// 오늘출발 자동화 — 계산만 하는 부분 (2026-12-16 대표 요청). 네트워크·DB 없음(tools/today_check.mjs 가 그대로 시험한다)
//   가용재고 = 셀메이트 현재재고 − 미발송. 가용재고가 min_qty(기본 7) 이상인 옵션이 하나라도 있으면 '오늘출발' 대상.
//   요약설명에는 '15시 이전 단독 주문 시 당일 출고 (옵션들)' 문장만 넣고 빼고, 그 앞뒤에 사람이 적은 다른 문구는 글자 그대로 둔다.
// ═══════════════════════════════════════════════
export type CellRow = { name: string; opt: string; stock: number; unshipped: number; sname?: string; soldout?: boolean; supplier?: string; cost?: number };
export type CProduct = {
  product_no: number; product_name: string; summary_description: string; supply_product_name: string; display: string; selling: string; sold_out: string; img: string;
  variants: { display: string; selling: string; values: string[] }[];
};
export type OptState = { label: string; values: string[]; avail: number; ok: boolean };

export const SENTENCE = "15시 이전 단독 주문 시 당일 출고";
export const MAX_SUMMARY = 250;

// ── 문장 찾기: '15시 이전 (단독) 주문 시 당일 출고' + 바로 뒤 괄호(안에 괄호가 또 있어도 짝을 맞춰 끝까지)
const SENT_RE = /\d{1,2}시\s*이전\s*(?:단독\s*)?주문\s*시\s*당일\s*출고/g;
export function findSentences(s: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  SENT_RE.lastIndex = 0;
  for (let m = SENT_RE.exec(s); m; m = SENT_RE.exec(s)) {
    let end = m.index + m[0].length, j = end;
    while (j < s.length && /\s/.test(s[j])) j++;
    if (s[j] === "(") {
      let d = 0, k = j;
      for (; k < s.length; k++) { if (s[k] === "(") d++; else if (s[k] === ")") { d--; if (d === 0) break; } }
      end = k < s.length ? k + 1 : s.length;   // 닫는 괄호가 없으면 끝까지를 문장으로 본다
    }
    out.push({ start: m.index, end });
    SENT_RE.lastIndex = end;
  }
  return out;
}
export const extractSentence = (s: string): string | null => { const f = findSentences(s)[0]; return f ? s.slice(f.start, f.end) : null; };
// 문장을 뺀 나머지(사람이 적은 문구) — 앞뒤의 구분자 '/' 하나도 같이 정리
export function stripSentence(s: string): string {
  let t = s;
  for (let f = findSentences(t)[0]; f; f = findSentences(t)[0]) {
    const pre = t.slice(0, f.start).replace(/\s*\/?\s*$/, ""), post = t.slice(f.end).replace(/^\s*\/?\s*/, "");
    t = pre && post ? `${pre} / ${post}` : pre || post;
  }
  return t;
}
// sentence = 넣을 문장, null = 문장만 지움
export function applySentence(old: string, sentence: string | null): string {
  const s = old ?? "", f = findSentences(s);
  if (sentence === null) return f.length ? stripSentence(s) : s;
  if (f.length === 1) return s.slice(0, f[0].start) + sentence + s.slice(f[0].end);   // 앞뒤는 글자 그대로
  const rest = f.length ? stripSentence(s) : s.trimEnd();
  return rest.trim() ? `${rest} / ${sentence}` : sentence;
}

// ── 옵션 이름 줄이기: '1사이즈(55~66)' → '1사이즈'. 괄호를 떼면 다른 옵션과 같아지는 값(블랙 / 블랙 (아담녀 ver.))은 그대로 둔다
const tidy = (v: string) => v.replace(/\s+/g, " ").trim();
const bare = (v: string) => tidy(v.replace(/\([^()]*\)/g, " "));
export function shortValues(all: string[]): Map<string, string> {
  const uniq = [...new Set(all)], n = new Map<string, number>();
  for (const v of uniq) n.set(bare(v), (n.get(bare(v)) ?? 0) + 1);
  const clear = uniq.every((v) => bare(v) && n.get(bare(v)) === 1);   // 하나라도 겹치면 모두 그대로('멜란지 / 멜란지 (기모)'가 있는데 '블랙 (기모)'만 '블랙'으로 줄면 헷갈림)
  return new Map(uniq.map((v) => [v, clear ? bare(v) : tidy(v)]));
}
// ['1사이즈','2사이즈'] → '1,2사이즈' · ['숏버전','롱버전'] → '숏,롱버전' · 그 밖은 sep 로 잇기
export function joinValues(vs: string[], sep: string): string {
  for (const suf of ["사이즈", "버전", "기장"]) {
    if (vs.length > 1 && vs.every((v) => v.endsWith(suf) && v.length > suf.length)) return vs.map((v) => v.slice(0, -suf.length).trim()).join(",") + suf;
  }
  return vs.join(sep);
}
export function makeSentence(okValues: string[][], allValues: string[][]): string {
  const axes = Math.max(0, ...allValues.map((v) => v.length));
  if (!axes) return SENTENCE;   // 옵션 없는 상품
  const short = Array.from({ length: axes }, (_, i) => shortValues(allValues.map((v) => v[i] ?? "")));
  const lab = okValues.map((v) => v.map((x, i) => short[i].get(x) ?? tidy(x)));
  if (axes === 1) return `${SENTENCE} (${joinValues(lab.map((v) => v[0]), ", ")})`;
  const groups = new Map<string, string[]>();
  for (const v of lab) { const k = v.slice(0, -1).join(" "); groups.set(k, [...(groups.get(k) ?? []), v[v.length - 1]]); }
  return `${SENTENCE} (${[...groups].map(([k, vs]) => `${k} ${joinValues(vs, ",")}`).join(" / ")})`;
}

// ── 셀메이트 ↔ 카페24 맞추기
const norm = (s: unknown) => String(s ?? "").replace(/[^0-9a-zA-Z가-힣]/g, "").toLowerCase();
const core = (s: string) => norm(s.replace(/^\s*(?:(?:\([^()]*\)|\[[^\]]*\])\s*)+/, ""));   // 맨 앞 괄호들((made,…) 등)을 뗀 이름
const optKey = (s: string) => s.replace(/\([^()]*\)/g, (m) => m.replace(/[,/]/g, " ")).split(",").map(norm).filter(Boolean).sort().join("|");
export type CellIndex = { byName: Map<string, CellRow[]>; bySname: Map<string, Set<string>>; byCore: Map<string, Set<string>> };
export function indexCell(rows: CellRow[]): CellIndex {
  const byName = new Map<string, CellRow[]>(), bySname = new Map<string, Set<string>>(), byCore = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, k: string, v: string) => { if (!k) return; const s = m.get(k) ?? new Set<string>(); s.add(v); m.set(k, s); };
  for (const r of rows) {
    const k = norm(r.name); if (!k) continue;
    const a = byName.get(k); if (a) a.push(r); else byName.set(k, [r]);
    add(bySname, norm(r.sname), k); add(byCore, core(r.name), k);
  }
  return { byName, bySname, byCore };
}
export type Match = { how: "link" | "name" | "supply" | "core"; cell: string; opts: OptState[] } | { error: string };
// 순서: 직접 연결 → 상품명 → 공급사 상품명(=셀메이트 사입상품명) → 앞 괄호 뗀 이름. 뒤의 둘은 셀메이트 상품이 딱 하나로 정해질 때만
export function matchProduct(p: CProduct, ix: CellIndex, minQty: number, link?: string): Match {
  let key = "", how: "link" | "name" | "supply" | "core" = "name";
  const only = (s?: Set<string>) => s && s.size === 1 ? [...s][0] : "";
  if (link) { key = norm(link); how = "link"; if (!ix.byName.has(key)) return { error: "직접 연결한 셀메이트 상품이 재고 파일에 없어요" }; }
  else if (ix.byName.has(norm(p.product_name))) key = norm(p.product_name);
  else {
    // 옵션까지 모두 맞는 후보만 받아들인다
    for (const [h, k] of [["supply", only(ix.bySname.get(norm(p.supply_product_name)))], ["core", only(ix.byCore.get(core(p.product_name)))]] as ["supply" | "core", string][]) {
      if (k && !("error" in matchOptions(p, ix.byName.get(k)!, minQty))) { key = k; how = h; break; }
    }
    if (!key) return { error: "셀메이트에서 같은 상품을 못 찾았어요" };
  }
  const rows = ix.byName.get(key)!, o = matchOptions(p, rows, minQty);
  return "error" in o ? o : { how, cell: rows[0].name, opts: o.opts };
}
function matchOptions(p: CProduct, rows: CellRow[], minQty: number): { opts: OptState[] } | { error: string } {
  const by = new Map<string, CellRow[]>();
  for (const r of rows) by.set(optKey(r.opt), [...(by.get(optKey(r.opt)) ?? []), r]);
  const vs = p.variants.length ? p.variants : [{ display: "T", selling: "T", values: [] as string[] }];
  const opts: OptState[] = [];
  for (const v of vs) {
    let hit = by.get(v.values.map((x) => optKey(x.replace(/,/g, " "))).sort().join("|")) ?? [];
    if (!hit.length && vs.length === 1 && rows.length === 1 && (!v.values.length || !optKey(rows[0].opt))) hit = rows;   // 한쪽에 옵션 이름이 없는 단일 상품만 — 둘 다 있는데 다르면 못 맞춘 것
    if (!hit.length) return { error: `옵션 '${v.values.join(" / ") || "단일"}'을 셀메이트에서 못 찾았어요` };
    const avail = hit.reduce((t, r) => t + (Number(r.stock) || 0) - (Number(r.unshipped) || 0), 0);
    opts.push({ label: v.values.map(tidy).join(" / ") || "단일", values: v.values, avail, ok: avail >= minQty && v.display === "T" && v.selling === "T" && !hit.some((r) => r.soldout) });
  }
  return { opts };
}

// ── 계획: 상품마다 넣기·빼기·문구
export type Item = {
  no: number; name: string; img: string; in_cat: boolean; want: boolean; member: "add" | "remove" | null;
  before: string; after: string; sentence: string | null; opts: OptState[]; how: string; reason: string;
};
export type Plan = { items: Item[]; unmatched: { no: number; name: string; in_cat: boolean; error: string }[]; counts: Record<"current" | "keep" | "add" | "remove" | "text" | "unmatched" | "want", number> };
export function makePlan(products: CProduct[], cell: CellRow[], inCat: Set<number>, rule: { min_qty: number; excluded: number[]; links: Record<string, string> }): Plan {
  const ix = indexCell(cell), ex = new Set(rule.excluded);
  const items: Item[] = [], unmatched: Plan["unmatched"] = [];
  for (const p of products) {
    const was = inCat.has(p.product_no), before = p.summary_description ?? "", hasSent = findSentences(before).length > 0;
    const off = p.display !== "T" || p.selling !== "T" || p.sold_out === "T";
    let opts: OptState[] = [], how = "", reason = "";
    if (ex.has(p.product_no)) reason = "제외한 상품";
    else if (off) reason = p.sold_out === "T" ? "카페24 품절" : "진열·판매를 끈 상품";
    else {
      const m = matchProduct(p, ix, rule.min_qty, rule.links[String(p.product_no)]);
      if ("error" in m) { unmatched.push({ no: p.product_no, name: p.product_name, in_cat: was, error: m.error }); continue; }   // 못 맞춘 상품은 아무것도 안 바꾼다
      opts = m.opts; how = m.how;
      if (!opts.some((o) => o.ok)) reason = `가용재고 ${rule.min_qty}개 이상인 옵션 없음`;
    }
    const want = !reason;
    if (!want && !was && !hasSent) continue;
    const sentence = want ? makeSentence(opts.filter((o) => o.ok).map((o) => o.values), p.variants.map((v) => v.values)) : null;
    const after = applySentence(before, sentence);
    if (after.length > MAX_SUMMARY) { unmatched.push({ no: p.product_no, name: p.product_name, in_cat: was, error: `요약설명이 ${MAX_SUMMARY}자를 넘어요(${after.length}자)` }); continue; }
    items.push({ no: p.product_no, name: p.product_name, img: p.img, in_cat: was, want, member: want && !was ? "add" : !want && was ? "remove" : null, before, after, sentence, opts, how, reason });
  }
  const n = (f: (x: Item) => boolean) => items.filter(f).length;
  return { items, unmatched, counts: { current: inCat.size, want: n((x) => x.want), keep: n((x) => x.want && x.in_cat), add: n((x) => x.member === "add"), remove: n((x) => x.member === "remove"), text: n((x) => !x.member && x.before !== x.after), unmatched: unmatched.length } };
}
// 안전 멈춤: 재고 파일이 이상하면 아무것도 바꾸지 않는다. hard = 무조건 멈춤, soft = 확인하면 진행
// 직원 PC 실행(PC가 보낸 재고로 씀)은 한 번에 넣는 수도 막는다(평소 10~20개) — 넘으면 대표님 확인. 강행 없음
//   기준은 고정 40개 — 지금 분류 크기에 비례하면 여러 번 눌러 조금씩 늘릴 수 있어서(2026-12-16 보안 검토)
export const PC_ADD_LIMIT = 40;
export function pcAddStop(counts: { add: number; current: number }): string | null {
  const lim = PC_ADD_LIMIT;
  return counts.add > lim ? `한 번에 넣는 상품이 ${counts.add}개로 평소보다 많아요(기준 ${lim}개) — 아무것도 바꾸지 않았어요. 대표님께 확인을 부탁해 주세요` : null;
}
export function planStop(plan: Plan, cellRows: number, products: number): { hard: string | null; soft: string | null } {
  if (cellRows < 1000) return { hard: `셀메이트 재고가 ${cellRows}줄뿐이에요 — 파일이 잘못된 것 같아 멈췄어요`, soft: null };
  if (plan.unmatched.length > products * 0.15) return { hard: `셀메이트와 못 맞춘 상품이 ${plan.unmatched.length}개나 돼요 — 파일이 잘못된 것 같아 멈췄어요`, soft: null };
  if (!plan.counts.want) return { hard: "오늘출발에 넣을 상품이 하나도 없어요 — 재고 파일을 확인해 주세요", soft: null };
  const lim = Math.max(20, Math.round(plan.counts.current * 0.3));
  return { hard: null, soft: plan.counts.remove > lim ? `한 번에 빠지는 상품이 ${plan.counts.remove}개로 평소보다 많아요(기준 ${lim}개)` : null };
}
