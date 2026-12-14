// DB 변경 자동 적용 (2026-12-15 — 공동 개발 안전장치 ③)
//
//   supabase/migrations/*.sql 가운데 아직 적용하지 않은 파일을 이름 순서로 DB에 적용하고, 적용한 파일을 기록한다.
//   main에 합쳐지면 GitHub(.github/workflows/ci.yml)가 서버 함수 배포 **전에** 이것을 돌린다 — 손으로 적용하지 않는다.
//
//     node tools/db_migrate.mjs            아직 안 한 것 적용 (GitHub가 돌림)
//     node tools/db_migrate.mjs --status   무엇이 적용됐고 무엇이 남았는지 보기만 (아무것도 안 바꿈)
//     node tools/db_migrate.mjs --dry      남은 파일을 DB에 돌려 보고 **전부 취소**(오류가 나는지만 미리 확인 — 올리기 전에)
//     node tools/db_migrate.mjs --baseline 지금 있는 파일을 전부 '적용됨'으로 기록만 (SQL은 안 돌림 — 처음 한 번, 2026-12-15에 함)
//
//   기록하는 곳: supabase_migrations.schema_migrations (version = 파일 이름의 첫 밑줄 앞, Supabase 도구와 같은 표 이름)
//   파일 하나 = 한 번의 요청 = 한 묶음(트랜잭션): 그 파일의 SQL과 '적용됨' 기록이 같이 성공하거나 같이 취소된다.
//   하나가 실패하면 거기서 멈춘다(뒤 파일은 적용 안 함, 서버 함수도 배포 안 됨) — 고친 **새 파일**을 올려야 한다(이미 올린 파일은 못 고침).
//   필요한 것: 환경변수 SUPABASE_ACCESS_TOKEN (Database 권한이 있는 Supabase 토큰). 값은 어디에도 출력하지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'supabase', 'migrations');
const REF = process.env.SUPABASE_PROJECT_REF || 'eeffmbusaqaadeojjlnc';
const TOKEN = (process.env.SUPABASE_ACCESS_TOKEN || '').trim();
const mode = process.argv.includes('--status') ? 'status' : process.argv.includes('--baseline') ? 'baseline' : process.argv.includes('--dry') ? 'dry' : 'apply';
const NAME_RE = /^(\d{4}|\d{14})_([A-Za-z0-9_]+)\.sql$/;

if (!TOKEN) { console.log('❌ SUPABASE_ACCESS_TOKEN 이 없어요 — DB 변경을 적용할 수 없어요'); process.exit(1); }

async function sql(query) {
  const res = await fetch(`https://api.supabase.com/v1/projects/${REF}/database/query`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
  const text = await res.text();
  if (!res.ok) {
    let msg = text; try { msg = JSON.parse(text).message || text; } catch {}
    const e = new Error(String(msg).slice(0, 1200)); e.status = res.status; throw e;
  }
  try { return JSON.parse(text); } catch { return []; }
}
const lit = v => `'${String(v).replace(/'/g, "''")}'`;

const files = fs.readdirSync(DIR).filter(f => f.endsWith('.sql')).sort();
const bad = files.filter(f => !NAME_RE.test(f));
if (bad.length) { console.log('❌ 이름이 규칙에 안 맞는 DB 변경 파일: ' + bad.join(', ')); process.exit(1); }
const items = files.map(f => { const m = NAME_RE.exec(f); return { file: f, version: m[1], name: m[2] }; });

try {
  await sql(`create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
alter table supabase_migrations.schema_migrations add column if not exists applied_at timestamptz default now();
alter table supabase_migrations.schema_migrations add column if not exists applied_by text;
revoke all on schema supabase_migrations from anon, authenticated;
revoke all on all tables in schema supabase_migrations from anon, authenticated;`);
} catch (e) {
  console.log(`❌ DB에 연결하지 못했어요 (${e.status || ''}) — 토큰에 Database 권한이 있는지 확인해 주세요\n   ${e.message}`); process.exit(1);
}
const done = new Set((await sql('select version from supabase_migrations.schema_migrations')).map(r => String(r.version)));
const pending = items.filter(x => !done.has(x.version));
const by = process.env.GITHUB_ACTOR ? `github:${process.env.GITHUB_ACTOR}` : 'local';

if (mode === 'status') {
  console.log(`DB 변경 파일 ${items.length}개 · 적용됨 ${items.length - pending.length}개 · 남음 ${pending.length}개`);
  for (const x of pending) console.log('  남음: ' + x.file);
  const gone = [...done].filter(v => !items.some(x => x.version === v));
  if (gone.length) console.log('  ⚠ 기록에는 있는데 파일이 없는 것: ' + gone.join(', '));
  process.exit(0);
}
if (mode === 'baseline') {
  if (!pending.length) { console.log('이미 전부 기록돼 있어요'); process.exit(0); }
  await sql(`insert into supabase_migrations.schema_migrations (version, name, applied_by) values ${pending.map(x => `(${lit(x.version)}, ${lit(x.name)}, 'baseline')`).join(', ')} on conflict (version) do nothing`);
  console.log(`'적용됨'으로 기록만 했어요(SQL은 안 돌림): ${pending.length}개 — ${pending[0].file} … ${pending[pending.length - 1].file}`);
  process.exit(0);
}
if (!pending.length) { console.log('적용할 DB 변경이 없어요'); process.exit(0); }
if (mode === 'dry') {   // 남은 파일을 차례로 한 묶음 안에서 돌려 보고 전부 취소 — DB에는 아무것도 남지 않는다
  console.log(`미리 돌려 보기(전부 취소됨) ${pending.length}개: ${pending.map(x => x.file).join(', ')}`);
  try { await sql(`begin;\n${pending.map(x => fs.readFileSync(path.join(DIR, x.file), 'utf8')).join('\n;\n')}\n;\nrollback;`); console.log('✅ 오류 없이 돌았어요(취소했으니 DB는 그대로예요)'); process.exit(0); }
  catch (e) { try { await sql('rollback;'); } catch {} console.log(`❌ 오류가 나요 — 올리기 전에 고쳐 주세요\n   ${e.message}`); process.exit(1); }
}
console.log(`적용할 DB 변경 ${pending.length}개: ${pending.map(x => x.file).join(', ')}`);
for (const x of pending) {
  const body = fs.readFileSync(path.join(DIR, x.file), 'utf8');
  process.stdout.write(`── ${x.file} … `);
  try {
    // 파일의 SQL과 기록을 한 요청으로 — 여러 문장을 한 번에 보내면 DB가 한 묶음으로 처리해, 중간에 실패하면 전부 취소된다
    await sql(`${body}\n;\ninsert into supabase_migrations.schema_migrations (version, name, applied_by) values (${lit(x.version)}, ${lit(x.name)}, ${lit(by)});`);
    console.log('적용됨');
  } catch (e) {
    console.log(`실패\n❌ ${x.file} 적용 실패 — 이 파일의 변경은 전부 취소됐고, 뒤 파일은 적용하지 않았어요\n   ${e.message}`);
    console.log('   고치는 법: 이 파일을 지우고, 고친 내용으로 새 파일을 만들어(bash tools/new_migration.sh 이름) 같이 올려 주세요.');
    process.exit(1);
  }
}
console.log(`✅ DB 변경 ${pending.length}개 적용 끝`);
