// 오늘출발 자동화 점검 (2026-12-16) — 계산식(todaylogic.ts)과 실행 흐름(today.ts)을 가짜 카페24·가짜 DB로 돌려 본다. 네트워크·실서버 없음.
//   node tools/today_check.mjs   (ci_check.sh 가 같이 돌림)
globalThis.Deno ??= { env: { get: (k) => (k === 'SUPABASE_URL' ? 'http://fake' : 'x') } };
const L = await import('../supabase/functions/cafe24-product/todaylogic.ts');
const T = await import('../supabase/functions/cafe24-product/today.ts');
let bad = 0, n = 0;
const eq = (name, got, want) => { n++; if (JSON.stringify(got) !== JSON.stringify(want)) { bad++; console.log(`✗ ${name}\n   나온 값: ${JSON.stringify(got)}\n   맞는 값: ${JSON.stringify(want)}`); } };
const S = L.SENTENCE;

// ── 문장 넣고 빼기: 다른 문구는 그대로
eq('빈 칸에 넣기', L.applySentence('', `${S} (블랙)`), `${S} (블랙)`);
eq('다른 문구 뒤에 넣기', L.applySentence('1+1할인', `${S} (블랙)`), `1+1할인 / ${S} (블랙)`);
eq('있던 문장만 바꾸기', L.applySentence(`2천 장 판매 / 15시 이전 단독 주문 시 당일 출고(블랙/차콜)`, `${S} (블랙)`), `2천 장 판매 / ${S} (블랙)`);
eq('띄어쓰기 다른 옛 문장', L.applySentence(`할인✨/ 15시 이전 주문시 당일 출고 (그레이)`, `${S} (블랙)`), `할인✨/ ${S} (블랙)`);
eq('괄호 안 괄호', L.applySentence(`15시 이전 단독 주문 시 당일 출고 (그레이 1사이즈 / (기모ver.)그레이,2사이즈) / 새 컬러`, null), '새 컬러');
eq('가운데 문장 지우기', L.applySentence(`A / ${S} (블랙) / B`, null), 'A / B');
eq('문장만 있으면 빈 칸', L.applySentence(`${S} (블랙)`, null), '');
eq('문장이 없으면 지우기는 그대로', L.applySentence('77사이즈 착용샷 포함 ', null), '77사이즈 착용샷 포함 ');
eq('닫는 괄호 없음', L.applySentence(`A / ${S} (블랙`, null), 'A');
eq('두 번 적힌 문장', L.applySentence(`${S} (블랙) / A / ${S} (차콜)`, `${S} (블루)`), `A / ${S} (블루)`);
// ── 옵션 적기
eq('색상 하나', L.makeSentence([['블랙']], [['블랙'], ['화이트'], ['블루']]), `${S} (블랙)`);
eq('색상+사이즈', L.makeSentence([['블랙', '1사이즈(55~66)'], ['블랙', '2사이즈(77~)'], ['차콜', '1사이즈(55~66)']], [['블랙', '1사이즈(55~66)'], ['블랙', '2사이즈(77~)'], ['차콜', '1사이즈(55~66)'], ['차콜', '2사이즈(77~)']]), `${S} (블랙 1,2사이즈 / 차콜 1사이즈)`);
eq('괄호를 떼면 같아지는 옵션은 그대로', L.makeSentence([['크림 (아담녀 ver.)']], [['크림'], ['크림 (아담녀 ver.)']]), `${S} (크림 (아담녀 ver.))`);
eq('한 옵션이라도 겹치면 모두 그대로', L.makeSentence([['블랙 (기모)'], ['멜란지 (기모)']], [['멜란지'], ['블랙 (기모)'], ['멜란지 (기모)']]), `${S} (블랙 (기모), 멜란지 (기모))`);
eq('옵션 없는 상품', L.makeSentence([[]], [[]]), S);
// ── 계획
const prod = (no, name, opts, extra = {}) => ({ product_no: no, product_name: name, summary_description: '', supply_product_name: '', display: 'T', selling: 'T', sold_out: 'F', img: '', variants: opts.map((v) => ({ display: 'T', selling: 'T', values: Array.isArray(v) ? v : [v] })), ...extra });
const cell = (name, opt, stock, unshipped = 0, x = {}) => ({ name, opt, stock, unshipped, sname: '', soldout: false, ...x });
const rule = { min_qty: 7, excluded: [], links: {} };
{
  const P = [prod(1, '(made) 니트', ['블랙', '화이트']), prod(2, '코트', ['카멜'], { summary_description: `행사 / ${S} (카멜)` }), prod(3, '(new) 치마', ['블랙']), prod(4, '가방', ['블랙']), prod(5, '모자', ['블랙']), prod(6, '양말', ['블랙'], { selling: 'F' }), prod(7, '신발', ['블랙'], { summary_description: `${S} (블랙)` })];
  const C = [cell('(made)니트', '블랙', 10, 3), cell('(made)니트', '화이트', 10, 4), cell('코트', '카멜', 6), cell('(old) 치마', '블랙', 9), cell('가방', '화이트', 50), cell('모자', '블랙', 50), cell('양말', '블랙', 50), cell('신발', '블랙', 7, 1)];
  const r = L.makePlan(P, C, new Set([2, 6]), { ...rule, excluded: [5] }), g = (no) => r.items.find((x) => x.no === no);
  eq('정확히 7개 = 넣음, 6개 옵션은 뺌', [g(1).member, g(1).after], ['add', `${S} (블랙)`]);
  eq('7개 미만 = 빼고 다른 문구는 남김', [g(2).member, g(2).after], ['remove', '행사']);
  eq('앞 괄호만 다른 이름도 찾음', [g(3).member, g(3).how], ['add', 'core']);
  eq('옵션을 못 맞추면 안 건드림', [g(4), r.unmatched.map((x) => x.no)], [undefined, [4]]);
  eq('제외 상품은 안 넣음', g(5), undefined);
  eq('판매 끈 상품은 뺌', g(6).member, 'remove');
  eq('분류 밖인데 남은 문구도 지움', [g(7).member, g(7).after], [null, '']);
}
eq('재고 파일이 작으면 멈춤', !!L.planStop({ unmatched: [], counts: { want: 5, remove: 0, current: 100 } }, 10, 600).hard, true);
eq('많이 빠지면 확인 필요', !!L.planStop({ unmatched: [], counts: { want: 5, remove: 40, current: 100 } }, 6000, 600).soft, true);

// ── 실행 흐름(가짜 카페24)
const mall = new Map(), inCat = [], runs = [];
const seed = () => { mall.clear(); inCat.length = 0; runs.length = 0;
  for (let i = 1; i <= 60; i++) mall.set(i, { product_no: i, product_name: `상품${i}`, summary_description: i % 3 ? `문구${i}` : `문구${i} / ${S} (옛것)`, supply_product_name: '', display: 'T', selling: 'T', sold_out: 'F', price: '10000.00', list_image: '', variants: [{ display: 'T', selling: 'T', options: [{ name: '컬러', value: '블랙' }] }] });
  for (let i = 1; i <= 30; i++) inCat.push(i); };
const cellRows = () => { const a = []; for (let i = 1; i <= 60; i++) a.push(cell(`상품${i}`, '블랙', i >= 11 && i <= 50 ? 20 : 3)); for (let i = 0; i < 1200; i++) a.push(cell(`다른${i}`, '', 0)); return a; };
let fileAt = new Date().toISOString(), writeHook = null, lag = 0, stale = [], macOff = false, pcFile = null; const reqs = [];
const res = (o, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => structuredClone(o) });
globalThis.fetch = async (u) => { if (!String(u).includes('action=summary')) throw new Error('예상 밖 요청 ' + u); return res({ rows: [...mall.keys()].map((i) => ({ product_no: i, order_qty: (i * 7) % 23, order_count: 1 })) }); };
const rowsOf = () => inCat.map((i, k) => ({ product_no: i, sequence_no: k + 1, auto_sort: false, fixed_sort: false, sold_out: mall.get(i).sold_out === 'T', not_for_sale: false }));
const deps = {
  cat64: 64, cat: async () => ({ no: 64, name: '오늘출발', full_name: '오늘출발', use_display: true, type: 'U', ok: true }), list: async () => { if (lag > 0) { lag--; return stale; } return rowsOf(); }, pause: async () => {}, flush: async () => {}, sign: async () => '',
  guard: async () => ({ members: new Set(inCat) }), write: async (_c, no, seq) => { const i = inCat.indexOf(no); inCat.splice(i, 1); inCat.splice(seq - 1, 0, no); },
  get: async (p) => { const q = new URLSearchParams(p.split('?')[1]), ids = q.get('product_no')?.split(',').map(Number), off = Number(q.get('offset') || 0); const all = ids ? ids.map((i) => mall.get(i)).filter(Boolean) : [...mall.values()].slice(off, off + 100); return { products: structuredClone(all) }; },
  todayGuard: (ops, before) => ({ ops, before }),
  todayWrite: async (op) => { writeHook?.(op); const p = mall.get(op.no); if (op.summary !== undefined) p.summary_description = op.summary; if (op.member === 'add') inCat.unshift(op.no); if (op.member === 'remove') inCat.splice(inCat.indexOf(op.no), 1); },
  sb: async (p, init = {}) => {
    const m = init.method || 'GET', b = init.body ? JSON.parse(init.body) : null;
    if (p.startsWith('today_config')) return res([{ v: rule }]);
    if (p.startsWith('automation_workers')) return res([{ last_seen: new Date(Date.now() - (macOff ? 9e5 : 5e3)).toISOString() }]);
    if (p.startsWith('automation_runs')) {
      if (m === 'POST') { if (reqs.some((r) => r.status === 'requested' || r.status === 'running')) return { ok: false, status: 409, json: async () => ({}) }; const r = { id: reqs.length + 1, requested_at: new Date().toISOString(), started_at: null, ...b }; reqs.push(r); return res([r]); }
      if (m === 'PATCH') { Object.assign(reqs.find((r) => r.id === Number(/id=eq\.(\d+)/.exec(p)[1])), b); return res(null); }
      const who = /requested_by=eq\.([^&]+)/.exec(p)?.[1]; if (who) return res(reqs.filter((r) => r.id === Number(/id=eq\.(\d+)/.exec(p)[1]) && r.runner === 'pc' && r.status === 'running' && r.requested_by === who));
      return res(p.includes('kind=neq.') ? [] : reqs.slice(-1));
    }
    if (p.startsWith('made_check_files') && m === 'POST') { pcFile = b; return res(null); }
    if (p.startsWith('made_check_files')) return res([{ ...(pcFile ? { file_name: pcFile.file_name, uploaded_at: pcFile.uploaded_at, row_count: pcFile.row_count, rows: pcFile.rows } : {}), ...(pcFile ? {} : { file_name: 'a.csv', uploaded_at: fileAt, row_count: 1, rows: cellRows() }) }]);
    if (m === 'POST') { const r = { id: runs.length + 1, status: 'running', op_done: 0, sort_done: 0, sort_target: null, note: null, updated_at: new Date().toISOString(), ...b }; runs.push(r); return res([r]); }
    const id = Number(/id=eq\.(\d+)/.exec(p)?.[1]);
    if (m === 'PATCH') { Object.assign(runs.find((r) => r.id === id), b); return res(null); }
    if (id) return res(runs.filter((r) => r.id === id));
    if (p.includes('status=eq.running')) return res(runs.filter((r) => r.status === 'running'));
    if (p.includes('op_done.gt.0')) return res(runs.filter((r) => r.op_done || r.sort_done).slice(-1));
    return res(runs);
  },
};
const admin = { id: 'a', name: '시험', role: 'admin' };
const call = async (action, body, user = admin) => { const r = await T.handleToday(action, new Request('http://x/?action=' + action, body ? { method: 'POST', body: JSON.stringify(body) } : {}), new URL('http://x/?action=' + action), user, deps); return { s: r.status, b: await r.json() }; };
const runAll = async (id) => { let r, k = 0; do { r = await call('today_step', { run_id: id }); } while (r.s === 200 && !r.b.done && k++ < 50); return r; };
{
  seed();
  eq('관리자 아님 403', (await call('today_preview', null, { ...admin, role: 'staff' })).s, 403);
  fileAt = new Date(Date.now() - 4 * 3600e3).toISOString(); eq('4시간 전 재고는 거절', (await call('today_start', {})).s, 409); eq('거절하면 기록도 없음', runs.length, 0); fileAt = new Date().toISOString();
  eq('다른 파일이면 거절', (await call('today_start', { file_name: 'b.csv' })).s, 409);
  const before = structuredClone([...mall.values()].map((p) => p.summary_description)), order0 = [...inCat];
  const st = await call('today_start', { file_name: 'a.csv' }); eq('시작', [st.s, st.b.counts.add, st.b.counts.remove], [200, 20, 10]);
  eq('도는 중에 또 시작하면 거절', (await call('today_start', {})).s, 409);
  const r = await runAll(st.b.run_id);
  eq('끝 확인 통과', [r.b.done, r.b.result?.ok, r.b.result?.checks.bad], [true, true, []]);
  eq('분류 = 11~50번', [...inCat].sort((a, b) => a - b), Array.from({ length: 40 }, (_, i) => i + 11));
  eq('주문수량 많은 순', inCat.every((x, i) => !i || (inCat[i - 1] * 7) % 23 >= (x * 7) % 23), true);
  eq('다른 문구 그대로 + 문장', [mall.get(12).summary_description, mall.get(3).summary_description, mall.get(51).summary_description], [`문구12 / ${S} (블랙)`, '문구3', '문구51']);
  mall.get(20).summary_description = `사람이 고침 / ${S} (블랙)`;
  const rv = await call('today_revert_start', { run_id: st.b.run_id }); eq('되돌리기 시작', rv.s, 200);
  const r2 = await runAll(rv.b.run_id); eq('되돌리기 확인 통과', [r2.b.result?.ok, r2.b.result?.checks.bad], [true, []]);
  eq('순서까지 예전 그대로', inCat, order0);
  const after = [...mall.values()].map((p) => p.summary_description); eq('문구도 예전 그대로(사람이 고친 20번만 다른 문구 유지)', after.map((x, i) => x === before[i] ? 0 : i + 1).filter(Boolean), [20]); eq('20번', mall.get(20).summary_description, '사람이 고침');
}
{
  seed(); const st = await call('today_start', {}); let k = 0; writeHook = () => { if (++k === 5) throw new Error('카페24 500'); };
  const r = await call('today_step', { run_id: st.b.run_id }); writeHook = null;
  eq('중간 실패 = 멈추고 보낸 만큼만 기록', [r.s, runs[0].status, runs[0].op_done], [500, 'failed', 4]);
  const st2 = await call('today_start', {}); const r2 = await runAll(st2.b.run_id); eq('다시 실행하면 이어서 맞춰짐', [r2.b.result?.ok, inCat.length], [true, 40]);
}
{
  seed(); const st = await call('today_start', { only: [11, 1] }); eq('일부만: 두 상품', st.b.ops, 2); const r = await runAll(st.b.run_id); eq('일부만 확인', [r.b.result?.ok, inCat.includes(1), inCat.includes(2), inCat.length], [true, false, true, 29]);
}
{
  // CS팀: 보기·실행 요청만
  seed(); const cs = { id: 'c', name: 'CS직원', role: 'cs' }, cc = async (a, body) => { const r = await T.handleTodayCs(a, new Request('http://x/', body ? { method: 'POST', body: JSON.stringify(body) } : {}), cs, deps); return { s: r.status, b: await r.json() }; };
  for (const a of ['today_start', 'today_step', 'today_revert_start', 'today_config', 'today_find', 'today_detail']) eq('CS ' + a + ' 403', (await cc(a, {})).s, 403);
  eq('CS 보기', [(await cc('today_state')).s, (await cc('today_preview')).s, (await cc('today_status')).b.alive], [200, 200, true]);
  macOff = true; eq('맥이 꺼져 있으면 거절', [(await cc('today_request', {})).s, reqs.length], [409, 0]); macOff = false;
  eq('CS 실행 요청', [(await cc('today_request', {})).s, reqs[0].kind, reqs[0].requested_by_name], [200, 'today_ship', 'CS직원']);
  eq('이미 도는 중이면 거절', (await cc('today_request', {})).s, 409);
  reqs[0].status = 'running'; reqs[0].started_at = new Date(Date.now() - 2 * 3600e3).toISOString();
  eq('두 시간 멈춘 것은 정리하고 새로', [(await cc('today_request', {})).s, reqs.map((r) => r.status)], [200, ['failed', 'requested']]);
  eq('CS가 눌러도 쇼핑몰 기록은 없음', runs.length, 0);
}
{
  // 직원 PC에서 직접 실행
  seed(); reqs.length = 0; macOff = true; const cs = { id: 'c', name: 'CS직원', role: 'cs-today' }, cp = async (a, body, u = cs) => { const r = await T.handleTodayPc(a, new Request('http://x/', { method: 'POST', body: JSON.stringify(body || {}) }), u, deps); return { s: r.status, b: await r.json() }; };
  eq('역할이 다르면 403', [(await cp('today_pc_start', {}, { ...cs, role: 'cs' })).s, (await cp('today_start', {})).s], [403, 403]);
  const st = await cp('today_pc_start'); eq('맥이 꺼져 있어도 시작', [st.s, reqs[0].runner, reqs[0].status], [200, 'pc', 'running']);
  eq('두 번 시작 안 됨', (await cp('today_pc_start')).s, 409);
  { const s0 = (await cp('today_pc_beat', { id: st.b.id }, cs)).s; reqs[0].beat_at = new Date(Date.now() - 4 * 60e3).toISOString(); eq('4분 멈춘 것은 아직 정리 안 함', [s0, (await cp('today_pc_start')).s, reqs[0].status], [200, 409, 'running']); }
  eq('남의 실행은 못 이음', (await cp('today_pc_beat', { id: st.b.id }, { ...cs, id: 'd' })).s, 409);
  eq('신호', [(await cp('today_pc_beat', { id: st.b.id, step: '자동매칭', steps: [{ name: '주문입력 완료', x: 1 }] })).s, reqs[0].step, reqs[0].steps], [200, '자동매칭', [{ name: '주문입력 완료', at: '' }]]);
  eq('이상한 재고는 거절', [(await cp('today_pc_apply', { id: st.b.id, file_name: 'stk_stockList_1.csv', rows: [] })).s, (await cp('today_pc_apply', { id: st.b.id, file_name: 'x.csv', rows: cellRows() })).s, (await cp('today_pc_apply', { id: st.b.id, file_name: 'stk_stockList_1.csv', rows: cellRows().map((r, i) => i ? r : { ...r, stock: 'a' }) })).s, pcFile], [400, 400, 400, null]);
  eq('PC 실행 넣기 상한', [L.pcAddStop({ add: 30, current: 20 }), /31개/.test(L.pcAddStop({ add: 31, current: 20 })), L.pcAddStop({ add: 50, current: 100 }), /51개.*기준 50개/.test(L.pcAddStop({ add: 51, current: 100 }))], [null, true, null, true]);
  const ap = await cp('today_pc_apply', { id: st.b.id, file_name: 'stk_stockList_20261216_1.csv', rows: cellRows(), force: true, only: [1] }); eq('재고 저장 후 적용 시작', [ap.s, ap.b.counts?.add, pcFile.uploaded_by], [200, 20, 'CS직원']);
  let r, k = 0; do { r = await cp('today_pc_step', { id: st.b.id, run_id: ap.b.run_id, note: '중복주문체크 4건' }); } while (r.s === 200 && !r.b.done && k++ < 50);
  eq('끝까지 적용하고 기록을 닫음', [r.b.result?.ok, inCat.length, reqs[0].status, /CS직원님 PC에서 실행 · 중복주문체크 4건/.test(reqs[0].result)], [true, 40, 'done', true]);
  eq('끝난 뒤에는 더 못 보냄', (await cp('today_pc_step', { id: st.b.id, run_id: ap.b.run_id })).s, 409);
  const s2 = await cp('today_pc_start'); await cp('today_pc_fail', { id: s2.b.id, error: '로그인 풀림' }); eq('실패 기록', [reqs[1].status, reqs[1].error], ['failed', '로그인 풀림']);
  const s3 = await cp('today_pc_start'); reqs[2].beat_at = new Date(Date.now() - 6 * 60e3).toISOString(); eq('창을 닫고 6분 지난 것은 정리', [(await cp('today_pc_start')).s, reqs[2].status, s3.s], [200, 'failed', 200]);
  macOff = false; pcFile = null; reqs.length = 0;
}
for (const [late, name, want] of [[6, '목록이 늦게 바뀌어도 기다렸다가 맞춤', [200, true]], [1000, '끝내 안 바뀌면 멈춤', [500, undefined]]]) {
  seed(); const st = await call('today_start', { only: [11, 1] }); stale = rowsOf(); await call('today_step', { run_id: st.b.run_id }); lag = late;
  const r = await runAll(st.b.run_id); lag = 0; eq(name, [r.s, r.b.result?.ok], want);
}
console.log(bad ? `✗ ${n}개 중 ${bad}개 틀림` : `✓ 오늘출발 점검 ${n}개 전부 통과`);
process.exit(bad ? 1 : 0);
