// 중국 사입 단가 판정 (2026-12-23 대표 "다른 상품에도 이런 문제가 생기면 절대 안 돼")
//   사고: 12/21 출고 엑셀에 9008의 단가가 다른 품번의 단가로 적혀 와서 공급가가 실제의 1/5로, 마진율이 터무니없이 높게 나옴.
//   규칙: 품번마다 입고를 **올린 순서(입고 번호)** 로 보며 '믿는 단가'를 이어 간다. 새 단가가 그동안 믿은 단가 어느 것과도 10% 넘게 다르면 **의심 단가** —
//         (예전에 믿은 단가로 돌아온 것은 의심하지 않는다 — 한 번 내렸다가 되돌아온 품번이 실제로 있음)
//         관리자가 '맞아요'(cn_price_checks verdict ok)라고 하기 전까지 계산에 쓰지 않고 믿는 단가를 그대로 쓴다. 'typo' = 오타로 확인(계속 안 씀).
//   공급가(종합 판매 데이터·상품 분석·에이전트)·상품 관리 시스템 원가·화면의 단가 미리 채우기가 모두 이 판정 하나를 쓴다.
//   출고일은 사람이 적는 값이라(비었거나 옛 날짜일 수 있음) 믿을지 정하는 데 쓰지 않는다 — 공급가로 쓸 '가장 최근 입고'를 고를 때만 쓴다.
//   낸 돈 계산(cnFxModel의 물건값 합계)은 서류 그대로 — 의심 단가도 실제로 청구된 금액이라 빼지 않는다.
export const CN_PRICE_GAP = 0.1;
type Row = Record<string, any>;
export type CnPriceAlert = { sname: string; price: number; base: number; base_day: string; ship_ids: number[]; day: string; qty: number; line_ids: number[]; verdict: string | null; by_name: string | null; latest: boolean };
export function cnPriceFar(a: number, b: number): boolean { return Math.abs(a / b - 1) > CN_PRICE_GAP + 1e-9; }

export function cnPriceJudge(ships: Row[], lines: Row[], checks: Row[]) {
  const day = new Map((ships ?? []).map((s) => [Number(s.id), String(s.ship_date ?? "").slice(0, 10)]));
  const verdict = new Map((checks ?? []).map((c) => [String(c.sname) + "\u0001" + Number(c.price), c]));
  const bySname = new Map<string, Map<number, Row[]>>();
  for (const l of lines ?? []) {
    const name = String(l.sname ?? ""), y = Number(l.unit_price);
    if (!name || l.unit_price == null || !(y > 0)) continue;
    const m = bySname.get(name) ?? new Map<number, Row[]>(), id = Number(l.shipment_id);
    m.set(id, [...(m.get(id) ?? []), l]); bySname.set(name, m);
  }
  const trusted = new Map<string, number[]>();   // 품번마다 믿은 단가 모두
  const yuanBy = new Map<string, { yuan: number; day: string; once: boolean }>(), bad = new Set<Row>(), alerts: CnPriceAlert[] = [];
  for (const [sname, m] of bySname) {
    const ids = [...m.keys()].sort((a, b) => a - b);
    const later = (a: number, b: number) => ((day.get(a) ?? "").localeCompare(day.get(b) ?? "") || a - b) > 0;   // a가 b보다 나중 출고인지(날짜 없음 = 가장 옛날)
    const lastId = ids.reduce((x, y) => later(y, x) ? y : x);
    let use: { id: number; yuan: number } | null = null;   // 믿는 단가가 있는 입고 중 가장 최근 출고
    const vOf = (p: number) => verdict.get(sname + "\u0001" + p);
    const mine = new Map<number, CnPriceAlert>();
    const seen: number[] = [];
    let base: { yuan: number; day: string } | null = null;
    for (const id of ids) {
      const rows = m.get(id)!, d = day.get(id) ?? "", prices = [...new Set(rows.map((l) => Number(l.unit_price)))];
      const typo = (p: number) => vOf(p)?.verdict === "typo", ok = (p: number) => vOf(p)?.verdict === "ok";
      // 첫 입고는 견줄 단가가 없다 → 그 입고의 가장 높은 단가(오타로 확인된 것은 빼고)를 기준으로
      const ref: { yuan: number; day: string } | null = base ?? (prices.some((p) => !typo(p)) ? { yuan: Math.max(...prices.filter((p) => !typo(p))), day: d } : null);
      const good = prices.filter((p) => !typo(p) && (ok(p) || (ref != null && !cnPriceFar(p, ref.yuan)) || seen.some((t) => !cnPriceFar(p, t))));
      seen.push(...good);
      if (good.length) { base = { yuan: Math.max(...good), day: d }; if (!use || later(id, use.id)) use = { id, yuan: base.yuan }; }   // 한 입고에서 옵션마다 다르면 가장 높은 값(예전 규칙 그대로)
      for (const l of rows) {
        const p = Number(l.unit_price); if (good.includes(p)) continue;
        bad.add(l);
        const a = mine.get(p) ?? { sname, price: p, base: ref?.yuan ?? 0, base_day: ref?.day ?? "", ship_ids: [], day: d, qty: 0, line_ids: [], verdict: vOf(p)?.verdict ?? null, by_name: vOf(p)?.by_name ?? null, latest: false };
        a.day = d; a.latest = id === lastId; a.qty += Number(l.qty_sent) || 0;
        if (ref) { a.base = ref.yuan; a.base_day = ref.day; }
        if (!a.ship_ids.includes(id)) a.ship_ids.push(id);
        if (l.id != null) a.line_ids.push(Number(l.id));
        mine.set(p, a);
      }
    }
    trusted.set(sname, seen);
    if (use) yuanBy.set(sname, { yuan: use.yuan, day: day.get(use.id) ?? "", once: ids.length === 1 });
    alerts.push(...mine.values());
  }
  alerts.sort((a, b) => b.day.localeCompare(a.day) || a.sname.localeCompare(b.sname));
  return { yuanBy, bad, alerts, trusted };
}

// 종합 판매 데이터·상품 분석의 상품 줄에 붙이는 경고 글(없으면 null)
//   ① 가장 최근 입고의 단가가 의심 단가(아직 확인 전)  ② 입고가 한 번뿐이라 견줄 단가가 없는데 카페24 공급가와 30% 넘게 다름
export function cnPriceWarn(snames: string[], judge: ReturnType<typeof cnPriceJudge>, supply: number, supplyC24: number): string | null {
  const a = judge.alerts.find((x) => x.latest && !x.verdict && snames.includes(x.sname));
  if (a) return `${a.day ? `${Number(a.day.slice(5, 7))}/${Number(a.day.slice(8, 10))} 출고 엑셀에 ` : ""}${a.sname} 단가가 ¥${a.price}로 적혀 왔어요 (지난 단가 ¥${a.base}). 확인하기 전까지 지난 단가로 계산해요.`;
  if (supply > 0 && supplyC24 > 0 && snames.length > 0 && snames.every((n) => judge.yuanBy.get(n)?.once !== false) && Math.abs(supply / supplyC24 - 1) > 0.3) {
    return `처음 들어온 상품인데 공급가(${supply.toLocaleString("en-US")}원)가 카페24 공급가(${supplyC24.toLocaleString("en-US")}원)와 많이 달라요. 출고 엑셀의 단가를 확인해 주세요.`;
  }
  return null;
}
