// 화면·서버 코드 문법 검사 (2026-12-14 — 공동 개발 안전장치 ①: GitHub 자동 검사와 내 컴퓨터에서 같은 것을 돌린다)
//   node tools/check_js_syntax.mjs   → 문제없으면 OK, 있으면 파일·줄과 함께 실패(1)
//   ① html 파일 안의 <script>(src 없는 것 — index.html·kiosk.html·gif/*.html)  ② 따로 있는 .js(gif/vendor 제외)
//   ③ supabase/functions 의 .ts(문법만 — Node가 타입을 떼고 읽는다. 타입 오류는 안 본다: 배포도 타입 검사를 안 함)
// 실행은 하지 않고 읽기만 한다(node --check). Node 24 이상.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
process.removeAllListeners('warning'); process.on('warning', w => { if (w.name !== 'ExperimentalWarning') console.warn(w); });

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dnrb-syntax-')));
const rel = p => path.relative(ROOT, p);
const walk = (dir, out = []) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) { if (!['vendor', 'node_modules', '.git'].includes(e.name)) walk(p, out); } else out.push(p); } return out; };
const check = (file, args = []) => { const r = spawnSync(process.execPath, [...args, '--check', file], { encoding: 'utf8' }); return r.status === 0 ? null : (r.stderr || r.stdout || '알 수 없는 오류'); };

let bad = 0, n = { html: 0, script: 0, js: 0, ts: 0 };
const fail = (where, msg) => { bad++; console.log(`✗ ${where}\n${String(msg).split('\n').filter(Boolean).slice(0, 6).map(l => '    ' + l).join('\n')}`); };

// ① html 안의 스크립트 — 블록마다 따로 검사하고, 오류 줄을 html 줄 번호로 바꿔 알려 준다
const htmls = [path.join(ROOT, 'index.html'), path.join(ROOT, 'kiosk.html'), ...walk(path.join(ROOT, 'gif')).filter(p => p.endsWith('.html'))].filter(p => fs.existsSync(p));
for (const file of htmls) {
  n.html++;
  const src = fs.readFileSync(file, 'utf8');
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m, i = 0;
  while ((m = re.exec(src))) {
    const attrs = m[1], code = m[2];
    if (/\bsrc\s*=/.test(attrs) || !code.trim()) continue;
    const type = (/\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs) || [])[1] || '';
    if (type && !/^(text\/javascript|application\/javascript|module)$/i.test(type)) continue;   // JSON·템플릿 등은 건너뜀
    n.script++;
    const startLine = src.slice(0, m.index + m[0].indexOf(code)).split('\n').length;
    const tmp = path.join(TMP, `s${n.script}.${type.toLowerCase() === 'module' ? 'mjs' : 'js'}`);
    fs.writeFileSync(tmp, code);
    const err = check(tmp);
    if (err) { const ln = Number((/:(\d+)\n/.exec(err) || [])[1]) || 1; fail(`${rel(file)} ${startLine + ln - 1}번째 줄 근처 (${++i}번째 오류 블록)`, err.replace(tmp, rel(file))); }
  }
}
// ② 따로 있는 .js
for (const file of [path.join(ROOT, 'sw.js'), path.join(ROOT, 'config.js'), ...walk(path.join(ROOT, 'gif')).filter(p => /\.m?js$/.test(p)), ...walk(path.join(ROOT, 'tools')).filter(p => /\.m?js$/.test(p))].filter(p => fs.existsSync(p))) {
  n.js++;
  const err = check(file); if (err) fail(rel(file), err);
}
// ③ 서버 함수 .ts
for (const file of walk(path.join(ROOT, 'supabase', 'functions')).filter(p => p.endsWith('.ts'))) {
  n.ts++;
  // node --check 는 import가 없는 .ts(pii.ts 등)에서 타입을 안 떼고 읽어 틀린 오류를 낸다 → 타입을 직접 뗀 뒤(줄 번호는 그대로 남음) 검사
  let js;
  try { js = stripTypeScriptTypes(fs.readFileSync(file, 'utf8')); } catch (e) { fail(rel(file), e && e.message || String(e)); continue; }
  const tmp = path.join(TMP, `t${n.ts}.mjs`); fs.writeFileSync(tmp, js);
  const err = check(tmp); if (err) fail(rel(file), err.replace(tmp, rel(file)));
}
fs.rmSync(TMP, { recursive: true, force: true });
if (bad) { console.log(`\n문법 오류 ${bad}곳 — 위 파일을 고친 뒤 다시 올려 주세요.`); process.exit(1); }
console.log(`OK — 문법 이상 없음 · html ${n.html}개(스크립트 ${n.script}블록) · js ${n.js}개 · 서버 ts ${n.ts}개`);
