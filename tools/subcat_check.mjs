// 중분류 자동 넣기 점검 (2026-12-16) — 계산(subcat.ts)과 실행 흐름을 가짜 카페24·가짜 DB로 돌려 본다. 네트워크·실서버 없음.
//   node tools/subcat_check.mjs   (ci_check.sh 가 같이 돌림)
globalThis.Deno ??= { env: { get: (k) => (k === 'SUPABASE_URL' ? 'http://fake' : 'x') } };
const S = await import('../supabase/functions/cafe24-product/subcat.ts');
let bad = 0, n = 0;
const eq = (name, got, want) => { n++; if (JSON.stringify(got) !== JSON.stringify(want)) { bad++; console.log(`✗ ${name}\n   나온 값: ${JSON.stringify(got)}\n   맞는 값: ${JSON.stringify(want)}`); } };
const throws = (name, fn, part) => { n++; try { fn(); bad++; console.log(`✗ ${name} — 멈춰야 하는데 지나감`); } catch (e) { if (!String(e.message).includes(part)) { bad++; console.log(`✗ ${name} — 다른 이유로 멈춤: ${e.message}`); } } };

// 분류: 종류 대분류 24 OUTER · 25 TOP(아래 55 knit) · 32 ONE-PIECE · 26 BOTTOM · 27 ACC, 기획 116(SET 130 · OUTER 131 · TOP 132 · ACC 135), 기획 49(TOP 109 · BOTTOM 111)
const cats = new Map([[24, 'OUTER', 1], [25, 'TOP', 1], [55, 'knit', 25], [32, 'ONE-PIECE', 1], [26, 'BOTTOM', 1], [27, 'ACC', 1], [116, '연말룩 추천', 1], [130, 'SET', 116], [131, 'OUTER', 116], [132, 'TOP', 116], [135, 'ACC', 116], [49, '임산부 추천', 1], [109, 'TOP', 49], [111, 'BOTTOM', 49]].map(([no, name, parent]) => [no, { no, name, parent }]));
eq('아래 분류에만 있어도 종류를 찾음', [...S.typesOf([55, 116], cats)], ['TOP']);
eq('두 종류에 걸친 상품', [...S.typesOf([24, 55], cats)].sort(), ['OUTER', 'TOP']);
eq('종류가 없는 상품', [...S.typesOf([116, 49], cats)], []);
eq('종류 대분류에 없으면 다른 기획 분류의 중분류 이름으로', [...S.typesOf([116, 49, 111], cats)], ['BOTTOM']);
eq('종류 대분류에 있으면 그쪽만', [...S.typesOf([55, 111], cats)], ['TOP']);

const subs116 = () => [{ no: 130, name: 'SET', members: [1] }, { no: 131, name: 'OUTER', members: [2] }, { no: 132, name: 'TOP', members: [3, 9] }, { no: 135, name: 'ACC', members: [] }];
const info = new Map([[4, { name: '니트', cats: [55] }], [5, { name: '[SET] 니트 스커트', cats: [55, 26] }], [6, { name: '코트 겸 니트', cats: [24, 55] }], [7, { name: '원피스', cats: [32] }], [8, { name: '이상한 상품', cats: [116] }]]);
{
  const r = S.planParent(116, [1, 2, 3, 4, 5, 6, 7, 8, 10], subs116(), info, cats);
  const add = (no) => r.ops.filter((o) => o.op === 'add' && o.no === no).map((o) => o.sub);
  eq('이미 중분류에 있는 상품은 안 건드림', [add(1), add(2), add(3)], [[], [], []]);
  eq('종류에 맞는 중분류로', add(4), [132]);
  eq('[SET] 은 SET 중분류에만', add(5), [130]);
  eq('두 종류면 양쪽에', add(6).sort(), [131, 132]);
  eq('맞는 중분류가 없으면 직접 넣을 상품으로', [add(7), r.unplaced.find((u) => u.no === 7)?.reason], [[], 'ONE-PIECE 중분류가 없음']);
  eq('종류가 없는 상품', r.unplaced.find((u) => u.no === 8)?.reason, 'OUTER·TOP·ONE-PIECE·BOTTOM·ACC 어디에도 없는 상품');
  eq('정보를 못 읽은 상품은 넣지 않음', [add(10), !!r.unplaced.find((u) => u.no === 10)], [[], true]);
  eq('대분류에서 빠진 상품은 중분류에서 뺌', r.ops.filter((o) => o.op === 'remove').map((o) => [o.no, o.sub]), [[9, 132]]);
}
eq('SET 중분류가 없는 곳의 [SET] 상품은 종류대로', S.planParent(49, [5], [{ no: 109, name: 'TOP', members: [] }, { no: 111, name: 'BOTTOM', members: [] }], info, cats).ops.map((o) => o.sub).sort(), [109, 111]);
throws('대분류 목록이 비면 멈춤', () => S.planParent(116, [], subs116(), info, cats), '비어 있어');
throws('한꺼번에 너무 많이 빠지면 멈춤', () => S.planParent(116, [1], [{ no: 132, name: 'TOP', members: Array.from({ length: 20 }, (_, i) => i + 100) }], info, cats), '너무 많아');

// ── 실행 흐름(가짜 카페24)
const lists = { 116: [1, 2, 3, 4, 5, 6, 7], 130: [1], 131: [2], 132: [3, 9], 135: [], 49: [5], 109: [], 111: [] };
const writes = [], saved = [];
const deps = {
  parents: [49, 116, 999],
  get: async (p) => {
    if (p.startsWith('/admin/categories?')) return { categories: p.includes('offset=0') ? [...cats.values()].map((c) => ({ category_no: c.no, category_name: c.name, parent_category_no: c.parent })) : [] };
    const one = p.match(/^\/admin\/products\/(\d+)\?/);
    if (one) { const i = info.get(Number(one[1])); if (!i) throw new Error('없는 상품'); return { product: { product_no: Number(one[1]), product_name: i.name, category: i.cats.map((c) => ({ category_no: c, recommend: 'F', new: 'F' })) } }; }
    if (p.startsWith('/admin/products?')) return { products: [{ product_no: 9, product_name: '빠질 상품' }] };
    throw new Error('예상 밖 읽기 ' + p);
  },
  sb: async (path, init) => { if (init?.method === 'POST') saved.push(JSON.parse(init.body)); return { ok: true, json: async () => [{ v: saved.at(-1)?.v ?? null }] }; },
  list: async (no) => (lists[no] ?? []).map((product_no) => ({ product_no })),
  guard: async (parent, sub, user) => { if (user.role !== 'admin') throw new Error('관리자만'); if (sub === 131) throw new Error('가드 실패'); return { parent, sub, role: 'admin', inParent: new Set(lists[parent]), inSub: new Set(lists[sub]), at: Date.now() }; },
  write: async (op, no, g) => { writes.push(`${op}:${no}:${g.sub}`); },
};
{
  const r = await S.handleSubcat('autod_sub_preview', { method: 'GET' }, { id: 'a', name: '관리자', role: 'admin' }, deps);
  const p = await r.json();
  eq('미리보기는 쓰지 않음', writes.length, 0);
  eq('미리보기 — 넣을 것·뺄 것', p.ops.map((o) => `${o.op}:${o.no}:${o.sub}`).sort(), ['add:4:132', 'add:5:109', 'add:5:111', 'add:5:130', 'add:6:131', 'add:6:132', 'remove:9:132']);
  eq('없는 대분류는 오류로 알리고 나머지는 계속', p.errors.map((e) => e.parent), [999]);
  eq('직접 넣어야 할 상품', p.unplaced.map((u) => u.no), [7]);
}
{
  const v = await S.runSubDaily(deps);
  eq('실행 — 가드가 실패한 중분류만 빼고 보냄', writes.sort(), ['add:4:132', 'add:5:109', 'add:5:111', 'add:5:130', 'add:6:132', 'remove:9:132']);
  eq('실행 결과', [v.by, v.ok, v.added.length, v.removed.length, v.failed.map((f) => `${f.no}:${f.sub}:${f.message}`)], ['매일 자동', false, 5, 1, ['6:131:가드 실패']]);
  eq('결과를 sub_last 에 저장', [saved.at(-1).k, saved.at(-1).v.added.length], ['sub_last', 5]);
}
eq('관리자가 아니면 거절', (await S.handleSubcat('autod_sub_run', { method: 'POST' }, { id: 'm', name: 'MD', role: 'staff' }, deps)).status, 403);
eq('실행은 POST 만', (await S.handleSubcat('autod_sub_run', { method: 'GET' }, { id: 'a', name: '관리자', role: 'admin' }, deps)).status, 405);

console.log(bad ? `❌ 중분류 자동 넣기 점검 ${n}항목 중 ${bad}개 실패` : `OK — 중분류 자동 넣기 점검 ${n}항목 통과`);
process.exit(bad ? 1 : 0);
