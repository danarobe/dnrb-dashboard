// DB 변경 파일 검사 (2026-12-15 — 공동 개발 안전장치 ③). tools/ci_check.sh 가 부른다. DB에는 접속하지 않는다(파일과 git만 본다).
//   ① 이름 규칙: 예전 파일은 0001~0107(네 자리 번호 — 더 만들지 않음), 새 파일은 `연월일시분초_이름.sql`(14자리 — bash tools/new_migration.sh 이름)
//      두 사람이 같은 번호를 쓰는 일이 없게 번호 대신 만든 시각을 쓴다.
//   ② 같은 번호(버전)가 두 번 나오면 안 됨
//   ③ 이미 main에 올라간 파일은 고치거나 이름을 바꾸지 못함 — 적용은 파일마다 한 번뿐이라, 고쳐도 DB에는 반영되지 않고 기록만 어긋난다. 바꿀 게 있으면 새 파일로.
//      (지우는 것은 됨 — 적용에 실패한 파일을 빼고 고친 새 파일로 바꿀 때)
//   ④ 파일 안에 begin/commit/rollback 문장·`concurrently`가 있으면 안 됨 — 파일 하나를 한 묶음으로 적용하는 것이 깨진다
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'supabase', 'migrations');
const LEGACY_MAX = 107;   // 네 자리 번호는 여기까지(2026-12-13의 0107) — 그 뒤는 시각 이름만
const bad = [], warn = [];
const files = fs.readdirSync(DIR).filter(f => !f.startsWith('.')).sort();
const seen = new Map();
for (const f of files) {
  const m = /^(\d{4}|\d{14})_([A-Za-z0-9_]+)\.sql$/.exec(f);
  if (!m) { bad.push(`이름이 규칙에 안 맞아요: ${f} — 새 파일은 'bash tools/new_migration.sh 이름' 으로 만들어 주세요`); continue; }
  if (m[1].length === 4 && Number(m[1]) > LEGACY_MAX) bad.push(`네 자리 번호 파일은 더 만들지 않아요: ${f} — 'bash tools/new_migration.sh ${m[2]}' 로 다시 만들어 주세요(번호가 서로 겹치지 않게 만든 시각을 써요)`);
  if (m[1].length === 14 && !/^20\d\d(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])([01]\d|2[0-3])[0-5]\d[0-5]\d$/.test(m[1])) bad.push(`시각이 올바르지 않아요: ${f}`);
  if (seen.has(m[1])) bad.push(`같은 번호가 두 번 있어요: ${seen.get(m[1])} · ${f}`); else seen.set(m[1], f);
  if (m[1].length === 14) {
    const sql = fs.readFileSync(path.join(DIR, f), 'utf8').replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
    if (/(^|;)\s*(begin|commit|rollback|start\s+transaction)\s*(;|$)/im.test(sql)) bad.push(`${f}: begin·commit·rollback 문장은 넣지 마세요 — 파일 하나가 통째로 한 묶음으로 적용돼요`);
    if (/\bconcurrently\b/i.test(sql)) bad.push(`${f}: 'concurrently' 는 한 묶음 안에서 못 돌아요 — 빼 주세요`);
    if (/\b(drop\s+table|drop\s+schema|truncate)\b/i.test(sql) || /\bdelete\s+from\s+[\w."]+\s*(;|$)/im.test(sql)) warn.push(`${f}: 표를 지우거나 비우는 문장이 있어요 — 정말 맞는지 한 번 더 봐 주세요(되돌릴 수 없어요)`);
  }
}
// ③ main에 이미 있는 파일을 고쳤는지 (origin/main 과 비교 — 없으면 건너뜀)
const git = (...a) => spawnSync('git', a, { cwd: ROOT, encoding: 'utf8' });
if (git('rev-parse', '--verify', '--quiet', 'origin/main').status === 0) {
  const base = git('merge-base', 'origin/main', 'HEAD').stdout.trim();
  if (base) {
    const d = git('diff', '--name-status', '--no-renames', base, '--', 'supabase/migrations');   // 커밋하지 않은 수정도 같이 본다
    for (const line of d.stdout.split('\n').filter(Boolean)) {
      const [st, file] = line.split('\t');
      if (st === 'M') bad.push(`이미 올라간 DB 변경 파일을 고쳤어요: ${file} — 고친 내용은 DB에 반영되지 않아요. 원래대로 돌리고, 바꿀 내용은 새 파일로 만들어 주세요(bash tools/new_migration.sh 이름)`);
      if (st === 'D') warn.push(`DB 변경 파일을 지웠어요: ${file} — 적용에 실패한 파일을 새 파일로 바꾸는 경우가 아니면 지우지 마세요`);
    }
  }
} else warn.push('origin/main 을 찾지 못해 "이미 올라간 파일을 고쳤는지"는 검사하지 못했어요');
for (const w of warn) console.log('⚠ ' + w);
if (bad.length) { for (const b of bad) console.log('✗ ' + b); process.exit(1); }
console.log(`OK — DB 변경 파일 ${files.length}개 · 이름·번호 겹침·고친 흔적 이상 없음`);
