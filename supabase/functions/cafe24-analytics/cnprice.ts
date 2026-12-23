// 중국 사입 단가 판정 (2026-12-23 대표 "다른 상품에도 이런 문제가 생기면 절대 안 돼" · 2026-12-24 "단가가 올라간 경우는 무조건 알아야, 내가 승인해서 반영")
//   사고: 12/21 출고 엑셀에 9008의 단가가 다른 품번의 단가로 적혀 와서 공급가가 실제의 1/5로, 마진율이 터무니없이 높게 나옴.
//   규칙: 품번의 입고를 **올린 순서(입고 번호)** 로 보며 **옵션(색상·사이즈)마다** '믿는 단가'를 이어 가고, 새 단가를 그 옵션의 지난 단가와 견준다
//         (한 품번 안에서 색상별로 단가가 따로 움직인 적이 있어 품번끼리만 견주면 한 색만 오른 것을 놓친다).
//         ① 조금이라도 **오름** 또는 ② 어느 쪽이든 **10% 이상** 다름 → 관리자가 승인(cn_price_checks verdict ok)하기 전까지 계산에 쓰지 않고 지난 단가를 쓴다. 'typo' = 엑셀 오타로 확인(계속 안 씀).
//         ③ 10% 미만으로 내린 것은 그대로 쓴다(화면에 파란색으로만 표시).
//   승인·오타 확인은 **그때까지 올라온 입고(upto_ship)** 에만 듣는다 — 나중 입고가 또 오르거나 같은 오타로 다시 오면 다시 묻는다.
//   공급가(종합 판매 데이터·상품 분석·에이전트)·상품 관리 시스템 원가·화면의 단가 미리 채우기가 모두 이 판정 하나를 쓴다.
//   출고일은 사람이 적는 값이라(비었거나 옛 날짜일 수 있음) 믿을지 정하는 데 쓰지 않는다 — 공급가로 쓸 '가장 최근 입고'를 고를 때만 쓴다.
//   낸 돈 계산(cnFxModel의 물건값 합계)은 서류 그대로 — 승인 전 단가도 실제로 청구된 금액이라 빼지 않는다.
export const CN_PRICE_GAP = 0.1;
type Row = Record<string, any>;
export type CnPriceAlert = {
  sname: string; price: number; base: number; base_day: string; ship_ids: number[]; day: string; qty: number; line_ids: number[];
  verdict: string | null; by_name: string | null; at: string | null; upto: number; latest: boolean;
  dir: "up" | "down"; far: boolean; opts: { opt: string; base: number }[];
  yuan_now: number | null; yuan_ok: number | null;   // 공급가로 쓰는 단가 — 지금 / 이 단가를 승인하면
};
export function cnPriceFar(a: number, b: number): boolean { return Math.abs(a / b - 1) >= CN_PRICE_GAP - 1e-9; }
const same = (a: number, b: number) => Math.abs(a - b) < 1e-6;
// 옵션 열쇠 — 색은 한글 부분(없으면 원래 글자), 사이즈 빈칸·F·FREE는 같은 것
const colKey = (v: unknown) => { const raw = String(v ?? "").trim(); return (raw.replace(/\p{Script=Han}/gu, "") || raw).replace(/\s+/g, "").toUpperCase(); };
const sizeKey = (v: unknown) => { const s = String(v ?? "").replace(/\s+/g, "").toUpperCase(); return s === "F" || s === "FREE" ? "" : s; };
const optName = (l: Row) => [l.color, l.size].map((v) => String(v ?? "").trim()).filter(Boolean).join(" / ") || "단일";

type Trust = { yuan: number; day: string };
type One = { use: Trust | null; bad: Row[]; alerts: CnPriceAlert[]; chg: [Row, number][]; known: boolean };
type VerdictOf = (price: number, ship: number) => Row | null;

function judgeOne(sname: string, m: Map<number, Row[]>, day: Map<number, string>, vOf: VerdictOf): One {
  const ids = [...m.keys()].sort((a, b) => a - b);
  const later = (a: number, b: number) => ((day.get(a) ?? "").localeCompare(day.get(b) ?? "") || a - b) > 0;   // a가 b보다 나중 출고인지(날짜 없음 = 가장 옛날)
  const lastId = ids.reduce((x, y) => later(y, x) ? y : x);
  const byOpt = new Map<string, Trust>(), byCol = new Map<string, Trust>();
  let last: Trust[] = [];                               // 가장 최근에 믿은 입고의 단가들 — 처음 온 옵션을 견줄 때
  let use: { id: number; yuan: number } | null = null;   // 믿는 단가가 있는 입고 중 가장 최근 출고
  const mine = new Map<string, CnPriceAlert>(), bad: Row[] = [], chg: [Row, number][] = [];
  for (const id of ids) {
    const rows = m.get(id)!, d = day.get(id) ?? "", first = !last.length;
    const top = Math.max(...rows.map((l) => Number(l.unit_price)));
    const refOf = (l: Row): Trust => {
      const p = Number(l.unit_price), c = colKey(l.color);
      const hit = byOpt.get(c + "\u0001" + sizeKey(l.size)) ?? byCol.get(c);
      if (hit) return hit;
      if (first) return cnPriceFar(p, top) ? { yuan: top, day: "" } : { yuan: p, day: d };   // 첫 입고는 견줄 지난 단가가 없다 — 옵션끼리 10% 이상 다른 것만 묻는다
      const asc = [...last].sort((a, b) => a.yuan - b.yuan);   // 처음 온 옵션: 지난 입고에 같은 단가가 있으면 그대로, 아니면 바로 아래 단가에서 오른 것(더 싼 게 없으면 가장 싼 것에서 내린 것)
      return asc.find((x) => same(x.yuan, p)) ?? asc.filter((x) => x.yuan < p).pop() ?? asc[0];
    };
    const got: { l: Row; good: boolean; eff: number }[] = [];
    for (const l of rows) {
      const p = Number(l.unit_price), ref = refOf(l), up = p > ref.yuan && !same(p, ref.yuan), far = cnPriceFar(p, ref.yuan);
      if (!same(p, ref.yuan) && !first) chg.push([l, ref.yuan]);
      if (!up && !far) { got.push({ l, good: true, eff: p }); continue; }
      const v = vOf(p, id), good = v?.verdict === "ok";
      got.push({ l, good, eff: good ? p : ref.yuan });
      if (!good) bad.push(l);
      const k = p + "\u0001" + (v ? v.upto_ship : "");
      const a: CnPriceAlert = mine.get(k) ?? { sname, price: p, base: ref.yuan, base_day: ref.day, ship_ids: [], day: d, qty: 0, line_ids: [], verdict: v?.verdict ?? null, by_name: v?.by_name ?? null, at: v?.at ?? null,
        upto: v ? Number(v.upto_ship) : id, latest: false, dir: up ? "up" : "down", far: false, opts: [], yuan_now: null, yuan_ok: null };
      // 같은 단가라도 옵션마다 지난 단가가 다를 수 있다 — 대표로는 가장 많이 달라진 것, 하나라도 올랐으면 '인상'
      if ((up && a.dir === "down") || (up === (a.dir === "up") && Math.abs(p / ref.yuan - 1) > Math.abs(p / a.base - 1))) { a.base = ref.yuan; a.base_day = ref.day; }
      if (up) a.dir = "up";
      a.far = a.far || far; a.day = d; a.latest = id === lastId; a.qty += Number(l.qty_sent) || 0;
      if (!v) a.upto = id;
      if (!a.ship_ids.includes(id)) a.ship_ids.push(id);
      if (l.id != null) a.line_ids.push(Number(l.id));
      const on = optName(l); if (!a.opts.some((o) => o.opt === on && same(o.base, ref.yuan))) a.opts.push({ opt: on, base: ref.yuan });
      mine.set(k, a);
    }
    const ok = got.filter((x) => x.good);
    if (!ok.length) continue;
    // 한 입고에서 옵션마다 다르면 가장 높은 값(예전 규칙 그대로). 승인 전 줄은 그 옵션의 지난 단가로 넣는다 — 한 색만 오른 입고에서 공급가가 거꾸로 내려가지 않게
    const yuan = Math.max(...got.map((x) => x.eff));
    if (!use || later(id, use.id)) use = { id, yuan };
    const now = new Map<string, number>(), nowCol = new Map<string, number>();
    for (const { l } of ok) {
      const p = Number(l.unit_price), c = colKey(l.color), k = c + "\u0001" + sizeKey(l.size);
      now.set(k, Math.max(now.get(k) ?? 0, p)); nowCol.set(c, Math.max(nowCol.get(c) ?? 0, p));
    }
    for (const [k, p] of now) byOpt.set(k, { yuan: p, day: d });
    for (const [c, p] of nowCol) byCol.set(c, { yuan: p, day: d });
    last = [...new Set(got.map((x) => x.eff))].map((y) => ({ yuan: y, day: d }));
  }
  return { use: use ? { yuan: use.yuan, day: day.get(use.id) ?? "" } : null, bad, alerts: [...mine.values()], chg, known: !!last.length };
}

export function cnPriceJudge(ships: Row[], lines: Row[], checks: Row[]) {
  const day = new Map((ships ?? []).map((s) => [Number(s.id), String(s.ship_date ?? "").slice(0, 10)]));
  const checkBy = new Map<string, Row[]>();
  for (const c of checks ?? []) { const k = String(c.sname) + "\u0001" + Number(c.price); checkBy.set(k, [...(checkBy.get(k) ?? []), c]); }
  for (const v of checkBy.values()) v.sort((a, b) => Number(a.upto_ship) - Number(b.upto_ship));
  const bySname = new Map<string, Map<number, Row[]>>();
  for (const l of lines ?? []) {
    const name = String(l.sname ?? ""), y = Number(l.unit_price);
    if (!name || l.unit_price == null || !(y > 0)) continue;
    const m = bySname.get(name) ?? new Map<number, Row[]>(), id = Number(l.shipment_id);
    m.set(id, [...(m.get(id) ?? []), l]); bySname.set(name, m);
  }
  const yuanBy = new Map<string, { yuan: number; day: string; once: boolean }>(), bad = new Set<Row>(), alerts: CnPriceAlert[] = [], chg = new Map<Row, number>();
  for (const [sname, m] of bySname) {
    const vOf: VerdictOf = (p, ship) => checkBy.get(sname + "\u0001" + p)?.find((c) => Number(c.upto_ship) >= ship) ?? null;
    const r = judgeOne(sname, m, day, vOf);
    for (const l of r.bad) bad.add(l);
    for (const [l, ref] of r.chg) chg.set(l, ref);
    if (r.use) yuanBy.set(sname, { ...r.use, once: m.size === 1 });
    for (const a of r.alerts) {
      a.yuan_now = r.use?.yuan ?? null;
      if (!a.verdict) a.yuan_ok = judgeOne(sname, m, day, (p, ship) => vOf(p, ship) ?? (same(p, a.price) && ship <= a.upto ? { verdict: "ok", upto_ship: a.upto } : null)).use?.yuan ?? null;
      alerts.push(a);
    }
  }
  // 인상 먼저, 그다음 최근 출고부터
  alerts.sort((a, b) => Number(b.dir === "up") - Number(a.dir === "up") || b.day.localeCompare(a.day) || a.sname.localeCompare(b.sname));
  return { yuanBy, bad, alerts, chg };
}

// 종합 판매 데이터·상품 분석의 상품 줄에 붙이는 경고 글(없으면 null)
//   ① 가장 최근 입고의 단가가 승인 전  ② 입고가 한 번뿐이라 견줄 단가가 없는데 카페24 공급가와 30% 넘게 다름
export function cnPriceWarn(snames: string[], judge: ReturnType<typeof cnPriceJudge>, supply: number, supplyC24: number): string | null {
  const a = judge.alerts.find((x) => x.latest && !x.verdict && snames.includes(x.sname));
  if (a) return `${a.dir === "up" ? "[인상 승인 대기] " : ""}${a.day ? `${Number(a.day.slice(5, 7))}/${Number(a.day.slice(8, 10))} 출고 엑셀에 ` : ""}${a.sname} 단가가 ¥${a.price}로 적혀 왔어요 (지난 단가 ¥${a.base}). 관리자가 승인하기 전까지 지난 단가로 계산해요.`;
  if (supply > 0 && supplyC24 > 0 && snames.length > 0 && snames.every((n) => judge.yuanBy.get(n)?.once !== false) && Math.abs(supply / supplyC24 - 1) > 0.3) {
    return `처음 들어온 상품인데 공급가(${supply.toLocaleString("en-US")}원)가 카페24 공급가(${supplyC24.toLocaleString("en-US")}원)와 많이 달라요. 출고 엑셀의 단가를 확인해 주세요.`;
  }
  return null;
}
