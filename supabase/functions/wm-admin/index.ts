// ═══════════════════════════════════════════════════════════════
// 근무관리 — 관리자 전용 함수 (급여 계산 · 직원/출퇴근/휴가/공휴일 · 키오스크 기기)
//
//   POST { action, ... }  — 로그인 토큰(x-auth-token) 검증 후 role === 'admin'만
//
// 조회·급여 액션 (2단계):
//   salary_all      { year, month }               월 전체 급여
//   salary_one      { employee_id, year, month }  개인 급여
//   labor_total     { start_date, end_date }      기간 인건비 합계 (대시보드 순익 메뉴용)
//   employee_list   {}                            직원 목록 (계좌 포함 — 관리자 전용이므로 OK)
//   attendance_list { year, month }               월 출퇴근 기록
//   edits_pending   {}                            승인 대기 중인 시간 수정 신청
//
// 쓰기 액션 (3단계):
//   attendance_upsert { id?, employee_id, date, clock_in, clock_out?, note? }
//   attendance_delete { id }
//   edit_review       { id, status }              시간 수정 신청 승인/거절 (승인 시 출퇴근 반영)
//   leave_list        { year, month?, status? }
//   leave_create      { employee_id, date, end_date?, type, reason?, skip_offdays?, auto_approve? }
//   leave_review      { id, status }
//   leave_delete      { id }
//   employee_upsert   { id?, ...필드 }            ⚠️ 부분 수정 — 보낸 필드만 갱신 (기존 Express PUT의
//                                                  "일부만 보내면 나머지 초기화" 함정을 의도적으로 제거)
//   employee_active   { id, active }              소프트 삭제/복구 (하드 삭제 없음 — 급여 기록 보존)
//   employee_reveal   { id }                      주민번호 전체 (감사 로그 employee_reveal) — 2026-11-10 인사 명부
//   employee_log      { id }                      그 사람의 변경 기록 최근 50건(감사 로그 읽기만) — 2026-12-23 인사 명부 '변경 기록'
//   (employee_upsert에 phone·rrn 2026-11-10: phone = 010 번호(빈 값 = 지움), rrn = 주민번호(암호화 저장, 빈 값 = 지움, 안 보내면 그대로))
//   employee_hide     { id, hidden }              '삭제' = 직원 관리 목록에서만 숨김(+퇴사 처리). 기록은 그대로. hidden:false = 되살리기
//   set_pin           { employee_id, pin }        4자리 → bcrypt 저장 (4단계 배포용)
//   holiday_create    { date, name, hours? }
//   holiday_delete    { id }
//   payslip_list      { ym }                                   월별 업로드된 급여 명세서 파일 목록 (2026-09-10)
//   payslip_upload    { employee_id, ym, file_name, mime, data_b64, note? }  직원·월당 1개(교체 시 이전 파일 삭제) → 비공개 버킷 wm-payslips
//   payslip_delete    { id }
//   payslip_file      { id }                                   파일 본문(관리자 확인용) — 바이트 스트림 응답
//   trip_list         { status?, year? }                       출장 여비 신청서 목록 + 영수증 메타 (2026-09-17)
//   trip_review       { id, status: confirmed|returned, note? } 관리자 확인/보완 요청 → 직원 알림
//   trip_receipt      { id }                                   영수증 파일 바이트 중계
//   trip_delete       { id }                                   신청서·영수증 삭제
//   doc_request_list  { status? }                              서류 출력 요청 목록 (2026-09-21)
//   doc_request_done  { id, status: printed|cancelled|requested, note? }  처리 → 직원 알림
//   overtime_list     { ym }                                   야근 기록(날짜별 분) — 2026-12-10, 관리자만
//   overtime_set      { employee_id, work_date, minutes, note? }  야근 분 저장(0·빈 값 = 지움)
//   pay_extra_set     { employee_id, ym, overtime_pay }        초과 수당(원) 저장(0·빈 값 = 지움) → 그 달 totalPay에 더해짐
//
// 대시보드가 만들거나 고친 행은 source='admin'(출퇴근) 등으로 표시된다 —
// 병행 동기화(sync.sh)가 이 표시를 보고 기존 JSON 값으로 덮어쓰지 않는다.
//
// 급여 로직은 salary.ts — work-manager salary.js의 축자 이식. 수정 전 그 파일 주석 참조.
// ═══════════════════════════════════════════════════════════════
import bcrypt from 'npm:bcryptjs@2.4.3';
import { CORS_HEADERS, handleOptions, json, verifyAuthToken } from '../_shared/util.ts';
import { piiEnc, piiDec, maskRrn, fmtRrn } from '../_shared/pii.ts';   // 근무자 주민번호(2026-11-10 인사 명부) — 알바 채용과 같은 암호화
import { normPhone, parseRrn } from '../wm-hire/calc.ts';
import {
  calcOne, calcParttime, getExtendedRange, sortEmployees,
  type WmAttendance, type WmEmployee, type WmHoliday, type WmLeave,
} from './salary.ts';

const SB_URL = Deno.env.get('SUPABASE_URL')!;
const SB_KEY = (Deno.env.get("SB_SERVICE_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"))!;

async function rest(path: string, init: RequestInit = {}): Promise<any[]> {
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`,
      'Content-Type': 'application/json', Prefer: 'return=representation',
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) throw new Error(`db ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const text = await res.text();
  return text ? JSON.parse(text) : [];
}

/** KST 현재 시각 'YYYY-MM-DD HH:MM:SS' — Edge Function은 UTC로 돌므로 반드시 이걸 쓸 것.
 *  'sv-SE' 로케일이 정확히 이 형식을 내놓는다. (급여 로직은 시간대 무관 — 거긴 건드리지 말 것) */
function kstNow(): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(new Date());
}

/** attendance_edits.js minutesDiff 그대로 */
function minutesDiff(a: string, b: string): number {
  return Math.floor((new Date(b.replace(' ', 'T')).getTime() - new Date(a.replace(' ', 'T')).getTime()) / 60000);
}

const TS_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const D_RE = /^\d{4}-\d{2}-\d{2}$/;

// ── 급여 명세서 파일 저장소(비공개 버킷 wm-payslips) — 서비스 키로만 접근, 공개·서명 URL을 만들지 않는다 ──
const PAYSLIP_BUCKET = 'wm-payslips';
const PAYSLIP_MIME: Record<string, string> = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const storageHeaders = () => ({ apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` });
async function storagePut(path: string, bytes: Uint8Array, mime: string, bucket = PAYSLIP_BUCKET) {
  const res = await fetch(`${SB_URL}/storage/v1/object/${bucket}/${path}`, {
    method: 'POST', headers: { ...storageHeaders(), 'Content-Type': mime, 'x-upsert': 'false' }, body: bytes,
  });
  if (!res.ok) throw new Error(`storage ${res.status}: ${(await res.text()).slice(0, 200)}`);
}
async function storageDelete(path: string, bucket = PAYSLIP_BUCKET) {
  const res = await fetch(`${SB_URL}/storage/v1/object/${bucket}/${path}`, { method: 'DELETE', headers: storageHeaders() });
  if (!res.ok) throw new Error(`storage delete ${res.status}`);
}
/** 파일 본문을 그대로 중계 — 응답에 CORS 헤더를 붙여 대시보드 fetch → Blob으로 연다 */
async function storageStream(path: string, mime: string, fileName: string, bucket = PAYSLIP_BUCKET): Promise<Response> {
  const res = await fetch(`${SB_URL}/storage/v1/object/${bucket}/${path}`, { headers: storageHeaders() });
  if (!res.ok) return json({ error: `파일을 불러오지 못했습니다 (${res.status})` }, 502);
  return new Response(res.body, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': mime,
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      'Cache-Control': 'private, no-store',
    },
  });
}

async function auditLog(actor: string, action: string, employee_id: number | null, detail: unknown) {
  try {
    await rest('wm_kiosk_log', {
      method: 'POST', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ actor, action, employee_id, detail }),
    });
  } catch (_) { /* 로그 실패가 본 동작을 막으면 안 됨 */ }
}

const ym2 = (y: unknown, m: unknown) => `${y}-${String(m).padStart(2, '0')}`;

/** ym 다음 달의 1일 — 휴가 조회 상한(미만)에 사용.
 *  주의: `${ym}-31`처럼 고정 31일을 쓰면 6월(30일)에서 존재하지 않는 날짜로 400이 난다. */
function nextMonthFirst(ym: string): string {
  let [y, m] = ym.split('-').map(Number);
  if (++m > 12) { m = 1; y++; }
  return `${y}-${String(m).padStart(2, '0')}-01`;
}

/** 급여 계산에 필요한 데이터를 한 번에 로드 (직원별 쿼리 반복 방지) */
async function loadForMonth(ym: string) {
  const { from, to } = getExtendedRange(ym);
  const [employees, attendance, leaves, holidays, extras] = await Promise.all([
    rest('wm_employees?select=id,name,type,hourly_rate,monthly_salary,transport_allowance,annual_leave_total,fixed_clock_in,birthday,bank_name,bank_account,bank_holder,active,last_work_date,pay_cycle') as Promise<WmEmployee[]>,   // pay_cycle = 화면 표시용(주급/월급, 2026-11-05) — 계산엔 안 씀
    // 확장 범위(월 경계 주 포함)만 — salary.js의 getExtendedRecords와 동일 범위
    rest(`wm_attendance?select=id,employee_id,date,clock_in,clock_out,work_minutes&date=gte.${from}&date=lte.${to}&limit=5000`) as Promise<WmAttendance[]>,
    rest(`wm_leaves?select=id,employee_id,date,type,status&date=gte.${ym}-01&date=lt.${nextMonthFirst(ym)}&limit=2000`) as Promise<WmLeave[]>,
    rest('wm_holidays?select=date,name,hours&limit=2000') as Promise<WmHoliday[]>,
    rest(`wm_pay_extras?select=employee_id,overtime_pay&ym=eq.${ym}&limit=2000`) as Promise<{ employee_id: number; overtime_pay: number }[]>,
  ]);
  // 비활성(퇴사) 직원 (2026-10-01 사용자 신고 — 비활성 처리하자 일했던 달 급여에서 사라짐):
  //   예전엔 활성 직원만 불러와, 퇴사 처리하는 순간 그 사람이 일한 달의 급여 표·인건비 합계에서도 빠졌다.
  //   활성 직원은 종전 그대로. 비활성 직원은 **그 달에 근무 기록이 있을 때만** 포함한다.
  //     알바(시급): 확장 범위(월 경계 주 — 주휴수당 이월 때문)에 기록이 있으면 후보 → 계산 결과 지급액 0이면 monthRows에서 제외
  //     정직원(월급): 그 달 안에 출근 기록이 있을 때만(다음 달 확장 범위에 걸린 지난달 기록으로 월급이 또 잡히지 않게)
  //   마지막 근무일(last_work_date, 2026-10-01): 월급제는 마지막 근무일이 이 달 전이면 이 달 급여 없음(활성이어도 제외),
  //     비활성 월급제는 이 달 출근 기록이 있거나 마지막 근무일이 이 달 안일 때 포함. 알바는 마지막 근무일과 무관(근무 기록대로).
  const kept = employees.filter((e) => {
    if (e.type === 'parttime') return e.active !== false || attendance.some((r) => r.employee_id === e.id);
    const lw = e.last_work_date ? String(e.last_work_date).slice(0, 10) : null;
    if (lw && lw < `${ym}-01`) return false;
    if (e.active !== false) return true;
    return attendance.some((r) => r.employee_id === e.id && r.date.startsWith(ym)) || (!!lw && lw.startsWith(ym));
  });
  const otPay = new Map<number, number>(extras.map((x) => [Number(x.employee_id), Number(x.overtime_pay) || 0]));
  return { employees: kept, attendance, leaves, holidays, otPay };
}
/** 주급 알바(pay_cycle = weekly)의 지급일별 지급액 (2026-11-05 사용자 요청 — "주마다 얼마가 지급되어야 하는지").
 *  지급 규칙(사용자 지정 2026-11-05 — "이전 주 월~일 근무분을 돌아오는 주 월요일에"): 그 달의 **월요일**마다 바로 전 주(월~일) 근무분을 준다.
 *  (처음엔 금요일 지급으로 만들었다가 같은 날 월요일로 바꿈.)
 *  주마다 금액 = 그 주 출퇴근 기록만 넣어 calcParttime(급여 계산과 같은 함수, salary.ts는 그대로)을 돌린 값: 기본급(그 주 시간 × 시급, 원 단위 반올림) + 주휴수당 + 식대.
 *  교통비(월 고정)는 그 달 마지막 월요일에 함께. 월 급여 계산(totalPay·명세서)은 달 기준이라, 달 경계 주·반올림 때문에 월요일 지급 합계와 몇 원~주 단위로 다를 수 있다(화면에 표시). */
// deno-lint-ignore no-explicit-any
async function attachWeeklyPay(ym: string, rows: any[]) {
  const targets = rows.filter((r) => r.employee?.type === 'parttime' && r.employee?.pay_cycle === 'weekly');
  if (!targets.length) return;
  const [y, m] = ym.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const day = 864e5, ymd = (t: number) => new Date(t).toISOString().slice(0, 10);
  const mons: string[] = [];   // 그 달의 월요일 = 지급일
  for (let d = 1; d <= last; d++) if (new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 1) mons.push(`${ym}-${String(d).padStart(2, '0')}`);
  const t0 = (f: string) => new Date(f + 'T00:00:00Z').getTime();
  const from = ymd(t0(mons[0]) - 7 * day), to = ymd(t0(mons[mons.length - 1]) - 1 * day);
  const ids = targets.map((r) => Number(r.employee.id)).filter(Number.isInteger);
  const att = await rest(`wm_attendance?select=id,employee_id,date,clock_in,clock_out,work_minutes&employee_id=in.(${ids.join(',')})&date=gte.${from}&date=lte.${to}&limit=5000`) as WmAttendance[];
  for (const r of targets) {
    const e = r.employee, rate = Number(e.hourly_rate) || 0, tr = Number(e.transport_allowance) || 0;
    const days = mons.map((f, i) => {
      const ws = ymd(t0(f) - 7 * day), we = ymd(t0(f) - 1 * day);   // 지급일(월) 바로 전 주 월~일
      const recs = att.filter((a) => a.employee_id === Number(e.id) && a.date >= ws && a.date <= we);
      const c = calcParttime(recs, rate, [], null, 0);
      const transport = i === mons.length - 1 ? tr : 0;   // 교통비(월 고정)는 그 달 마지막 월요일에
      return { pay_date: f, week_start: ws, week_end: we, hours: c.totalHours, base: c.basePay, holiday: c.holidayPay, meal: c.mealAllowance, meal_days: c.mealDays, transport, total: c.basePay + c.holidayPay + c.mealAllowance + transport };
    });
    r.weeklyPay = { rule: 'prev_week', paydays: days, sum: days.reduce((s, d) => s + d.total, 0) };
  }
}
/** 초과 수당(2026-12-10 사용자 요청) — 관리자가 급여 계산에 적은 금액을 계산 결과에 더한다.
 *  salary.ts는 그대로: 계산 값은 totalPayBase로 남기고 totalPay = 계산 값 + 초과 수당. 금액이 없으면 칸도 안 붙고 예전과 같다.
 *  totalPay를 쓰는 곳(명세서·세금·엑셀·인건비 합계 labor_total)에 같이 들어간다. */
// deno-lint-ignore no-explicit-any
function addOvertimePay(r: any, otPay?: Map<number, number>) {
  const v = otPay?.get(Number(r.employee?.id)) || 0;
  if (v > 0) { r.totalPayBase = r.totalPay || 0; r.overtimePay = v; r.totalPay = (r.totalPay || 0) + v; }
  return r;
}
/** 한 달 급여 행 — 비활성 알바는 지급액이 0이면(그 달 지급분 없음) 뺀다. 활성 직원은 종전과 같다. */
function monthRows(ym: string, d: { employees: WmEmployee[]; attendance: WmAttendance[]; leaves: WmLeave[]; holidays: WmHoliday[]; otPay?: Map<number, number> }) {
  return sortEmployees(d.employees)
    .map((emp) => calcOne(emp, ym, d.attendance, d.leaves, d.holidays))
    // deno-lint-ignore no-explicit-any
    .filter((r: any) => r.employee.active !== false || (r.totalPay || 0) !== 0)
    .map((r) => addOvertimePay(r, d.otPay));
}

Deno.serve(async (req) => {
  const opt = handleOptions(req);
  if (opt) return opt;

  const me = await verifyAuthToken(req);
  if (!me) return json({ error: '로그인이 필요합니다' }, 401);
  if (me.role !== 'admin') return json({ error: '접근 권한이 없습니다' }, 403);

  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body.action ?? '');

    if (action === 'salary_all') {
      const ym = ym2(body.year, body.month);
      const rows = monthRows(ym, await loadForMonth(ym));
      await attachWeeklyPay(ym, rows);   // 주급 알바의 월요일별 지급액(2026-11-05) — 월 계산 결과는 그대로, 칸만 덧붙임
      // 그 달 야근 합계(분) — 급여 계산의 '초과 수당' 칸 옆 참고용(2026-12-10)
      const ot = await rest(`wm_overtime?select=employee_id,minutes&work_date=gte.${ym}-01&work_date=lt.${nextMonthFirst(ym)}&limit=5000`) as { employee_id: number; minutes: number }[];
      const otMin = new Map<number, number>();
      for (const o of ot) otMin.set(Number(o.employee_id), (otMin.get(Number(o.employee_id)) || 0) + (Number(o.minutes) || 0));
      // deno-lint-ignore no-explicit-any
      for (const r of rows as any[]) { const v = otMin.get(Number(r.employee?.id)); if (v) r.overtimeMinutes = v; }
      return json(rows);
    }

    if (action === 'salary_one') {
      const ym = ym2(body.year, body.month);
      const empId = Number(body.employee_id);
      const { employees, attendance, leaves, holidays, otPay } = await loadForMonth(ym);
      const emp = employees.find(e => e.id === empId);
      if (!emp) return json({ error: '직원 없음' }, 404);
      return json(addOvertimePay(calcOne(emp, ym, attendance, leaves, holidays), otPay));
    }

    // 대시보드 순익 메뉴의 '근무관리에서 불러오기' — 기간이 걸친 달들의 급여 합계.
    // 예전엔 브라우저가 http://localhost:3001 을 월마다 호출했다(근무관리 켜진 PC에서만 동작).
    if (action === 'labor_total') {
      const s = String(body.start_date ?? ''), e = String(body.end_date ?? '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e)) {
        return json({ error: '기간이 올바르지 않습니다' }, 400);
      }
      const months: string[] = [];
      let [y, m] = [Number(s.slice(0, 4)), Number(s.slice(5, 7))];
      const [ey, em] = [Number(e.slice(0, 4)), Number(e.slice(5, 7))];
      while (y < ey || (y === ey && m <= em)) {
        months.push(`${y}-${String(m).padStart(2, '0')}`);
        if (++m > 12) { m = 1; y++; }
        if (months.length > 36) break;   // 안전장치
      }
      let total = 0, empN = 0;
      const byType = { employee: 0, parttime: 0 };   // 직원(4대보험 대상) / 알바(프리랜서 3.3%) — 순익 시나리오가 나눠 쓴다(2026-10-21)
      const detail: { ym: string; total: number; employee: number; parttime: number }[] = [];
      for (const ym of months) {
        const rows = monthRows(ym, await loadForMonth(ym));
        let sub = 0, se = 0, sp = 0;
        for (const r of rows as any[]) { const v = r.totalPay || 0; sub += v; if (r.employee?.type === 'parttime') sp += v; else se += v; }
        total += sub; empN = rows.length; byType.employee += se; byType.parttime += sp;
        detail.push({ ym, total: sub, employee: se, parttime: sp });
      }
      return json({ total, employee_count: empN, months: detail, by_type: byType });
    }

    if (action === 'employee_list') {
      // 관리자 전용 함수이므로 계좌·급여 포함. pin_hash는 절대 내보내지 않는다.
      const year = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 4);
      const [emps, approved, users] = await Promise.all([
        rest('wm_employees?select=id,name,type,hourly_rate,monthly_salary,'
          + 'annual_leave_total,transport_allowance,fixed_clock_in,birthday,hire_date,last_work_date,annual_salary,'
          + 'bank_name,bank_account,bank_holder,active,pin_set_at,app_user_id,hidden,hidden_by_name,hidden_at,pay_cycle,phone,rrn_enc&order=type,name'),
        rest(`wm_leaves?status=eq.approved&date=gte.${year}-01-01&date=lte.${year}-12-31&select=employee_id,type,reason&limit=3000`),
        rest('app_users?select=id,name'),
      ]);
      // 연결된 정직원의 이름은 대시보드 계정이 원본 (2026-08-27) — 계정 이름이 바뀌면 여기서 따라간다
      const uname: Record<string, string> = {};
      for (const u of users as { id: string; name: string }[]) uname[u.id] = u.name;
      for (const e of emps as Record<string, unknown>[]) {
        const uid = String(e.app_user_id ?? '');
        if (uid && uname[uid] && uname[uid] !== e.name) {
          await rest(`wm_employees?id=eq.${e.id}`, { method: 'PATCH', body: JSON.stringify({ name: uname[uid] }) });
          e.name = uname[uid];
        }
      }
      // 올해 사용 연차 — leaves.js /remaining과 동일 규칙 (여름휴가·사유 하계/여름휴가는 미차감)
      const used: Record<number, number> = {};
      for (const l of approved) {
        if (l.type === 'summer' || l.type === 'sick') continue;   // 병가는 무급·연차 미차감 (2026-08-27)
        if (l.reason && (l.reason.includes('하계휴가') || l.reason.includes('여름휴가'))) continue;
        used[l.employee_id] = (used[l.employee_id] || 0) + (l.type === 'annual' ? 1 : 0.5);
      }
      // 퇴사(비활성) 직원의 마지막 출근일 — 화면의 '퇴사일' 표시용(2026-10-08 사용자 요청). 마지막 근무일(last_work_date)을 안 넣은 직원은
      // 이 날짜를 대신 보여 준다(표시만 — 급여 일할 계산은 last_work_date를 넣었을 때만).
      const lastAttend: Record<number, string> = {};
      await Promise.all((emps as any[]).filter((e) => e.active === false).map(async (e) => {
        const [row] = await rest(`wm_attendance?employee_id=eq.${Number(e.id)}&select=date&order=date.desc&limit=1`).catch(() => []);
        if (row?.date) lastAttend[e.id] = String(row.date).slice(0, 10);
      }));
      // 주민번호는 가린 값만(앞 6자리-성별 1자리 ******) — 암호문은 내보내지 않는다. 전체는 employee_reveal(감사 로그)
      const out = await Promise.all((emps as any[]).map(async (e) => {
        const { rrn_enc, ...rest } = e;
        let rrn_mask: string | null = null;
        try { rrn_mask = maskRrn(await piiDec(rrn_enc)); } catch (_) { rrn_mask = rrn_enc ? '(읽기 실패)' : null; }
        return { ...rest, rrn_mask, annual_used: used[e.id] || 0, last_attend_date: lastAttend[e.id] ?? null };
      }));
      return json(out);
    }

    if (action === 'attendance_list') {
      const ym = ym2(body.year, body.month);
      const rows = await rest(`wm_attendance?select=*&date=gte.${ym}-01&date=lt.${nextMonthFirst(ym)}`
        + '&order=date.desc,clock_in.desc&limit=3000');
      return json(rows);
    }

    if (action === 'edits_pending') {
      return json(await rest('wm_attendance_edits?select=*&status=eq.pending&order=created_at.desc&limit=200'));
    }

    // ══════════ 쓰기 액션 (3단계) ══════════

    if (action === 'attendance_upsert') {
      const empId = Number(body.employee_id);
      const { date, clock_in, clock_out, note } = body;
      if (!empId || !D_RE.test(String(date)) || !TS_RE.test(String(clock_in))) {
        return json({ error: '필수 항목 누락 또는 형식 오류 (clock_in은 YYYY-MM-DD HH:MM:SS)' }, 400);
      }
      if (clock_out && !TS_RE.test(String(clock_out))) return json({ error: '퇴근 시각 형식 오류' }, 400);
      const work_minutes = (clock_in && clock_out) ? minutesDiff(clock_in, clock_out) : null;
      if (work_minutes !== null && work_minutes <= 0) return json({ error: '퇴근이 출근보다 빠릅니다' }, 400);

      let row;
      if (body.id) {
        const orig = (await rest(`wm_attendance?id=eq.${Number(body.id)}&select=*`))[0];
        if (!orig) return json({ error: '기록 없음' }, 404);
        [row] = await rest(`wm_attendance?id=eq.${Number(body.id)}`, {
          method: 'PATCH',
          body: JSON.stringify({
            clock_in, clock_out: clock_out || null, work_minutes, note: note || null,
            is_edited: true, edited_at: kstNow(),
            original_clock_in: orig.original_clock_in || orig.clock_in,
            original_clock_out: orig.original_clock_out || orig.clock_out,
            source: 'admin',   // ← 병행 동기화가 이 행을 덮어쓰지 않게 하는 표시
          }),
        });
      } else {
        const dup = await rest(`wm_attendance?employee_id=eq.${empId}&date=eq.${date}&select=id,clock_in,clock_out`);
        if (dup.length) {   // 누구의 어떤 기록인지 알려 준다 (2026-10-14 — 이름이 비슷한 직원을 골라 '이미 있다'고만 떠서 헷갈린 일)
          const [e] = await rest(`wm_employees?id=eq.${empId}&select=name,type`).catch(() => []);
          const hm = (t: unknown) => String(t ?? '').substring(11, 16) || '—';
          return json({ error: `${e ? `${e.name}(${e.type === 'employee' ? '직원' : '알바'})` : '이 직원'}님은 ${date}에 이미 출퇴근 기록이 있어요 (출근 ${hm(dup[0].clock_in)} · 퇴근 ${dup[0].clock_out ? hm(dup[0].clock_out) : '미퇴근'}) — 직원을 맞게 골랐는지 확인하고, 고치려면 출퇴근 조회에서 그 기록의 [수정]을 눌러 주세요` }, 400);
        }
        [row] = await rest('wm_attendance', {
          method: 'POST',
          body: JSON.stringify({
            employee_id: empId, date, clock_in, clock_out: clock_out || null,
            work_minutes, note: note || null, is_edited: true, edited_at: kstNow(), source: 'admin',
          }),
        });
      }
      await auditLog(me.id, body.id ? 'attendance_update' : 'attendance_create', empId, { date, clock_in, clock_out });
      return json(row);
    }

    if (action === 'attendance_delete') {
      const id = Number(body.id);
      const orig = (await rest(`wm_attendance?id=eq.${id}&select=*`))[0];
      if (!orig) return json({ error: '기록 없음' }, 404);
      await rest(`wm_attendance?id=eq.${id}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      await auditLog(me.id, 'attendance_delete', orig.employee_id, orig);
      return json({ ok: true });
    }

    // 시간 수정 신청 승인/거절 — attendance_edits.js PUT /:id/status의 축자 이식
    if (action === 'edit_review') {
      const status = String(body.status);
      if (!['approved', 'rejected'].includes(status)) return json({ error: '유효하지 않은 상태' }, 400);
      const edit = (await rest(`wm_attendance_edits?id=eq.${Number(body.id)}&select=*`))[0];
      if (!edit) return json({ error: '없음' }, 404);
      if (edit.status !== 'pending') return json({ error: '이미 처리된 신청입니다' }, 400);

      await rest(`wm_attendance_edits?id=eq.${edit.id}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ status, reviewed_at: kstNow() }),
      });

      if (status === 'approved') {
        // 원본 버그 수정(계획서 7단계 승인분): 퇴근 미기입 신청 승인 시 기존 퇴근시각으로
        // work_minutes를 재계산한다. 원본은 null로 만들어 근무시간이 사라졌다(2026-07-20 8건).
        if (edit.attendance_id) {
          const orig = (await rest(`wm_attendance?id=eq.${edit.attendance_id}&select=*`))[0];
          const finalOut = edit.requested_clock_out || orig?.clock_out || null;
          const work_minutes = (edit.requested_clock_in && finalOut)
            ? minutesDiff(edit.requested_clock_in, finalOut) : null;
          await rest(`wm_attendance?id=eq.${edit.attendance_id}`, {
            method: 'PATCH', headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({
              clock_in: edit.requested_clock_in,
              clock_out: finalOut,
              work_minutes,
              is_edited: true, edited_at: kstNow(),
              original_clock_in: orig?.original_clock_in || orig?.clock_in || null,
              original_clock_out: orig?.original_clock_out || orig?.clock_out || null,
              source: 'edit_approval',
            }),
          });
        } else {
          const work_minutes = (edit.requested_clock_in && edit.requested_clock_out)
            ? minutesDiff(edit.requested_clock_in, edit.requested_clock_out) : null;
          await rest('wm_attendance', {
            method: 'POST', headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({
              employee_id: edit.employee_id, date: edit.date,
              clock_in: edit.requested_clock_in, clock_out: edit.requested_clock_out || null,
              work_minutes, is_edited: true, edited_at: kstNow(),
              note: `수정 신청 승인 (사유: ${edit.reason})`, source: 'edit_approval',
            }),
          });
        }
      }
      await auditLog(me.id, 'edit_' + status, edit.employee_id, { edit_id: edit.id, date: edit.date });
      return json((await rest(`wm_attendance_edits?id=eq.${edit.id}&select=*`))[0]);
    }

    if (action === 'leave_list') {
      const parts = ['select=*', 'order=date.desc', 'limit=1000'];
      if (body.year && body.month) {
        const ym = ym2(body.year, body.month);
        parts.push(`date=gte.${ym}-01`, `date=lt.${nextMonthFirst(ym)}`);
      } else if (body.year) {
        parts.push(`date=gte.${body.year}-01-01`, `date=lte.${body.year}-12-31`);
      }
      if (body.status) { if (!/^[a-z_]{1,20}$/.test(String(body.status))) return json({ error: "status 값 오류" }, 400); parts.push(`status=eq.${body.status}`); }
      return json(await rest(`wm_leaves?${parts.join('&')}`));
    }

    // 휴가 등록 — leaves.js POST의 이식 (기간 등록·주말공휴일 제외·중복 건너뛰기 포함)
    if (action === 'leave_create') {
      const empId = Number(body.employee_id);
      const { date, end_date, type, reason, skip_offdays, auto_approve } = body;
      if (!empId || !date || !type) return json({ error: '필수 항목 누락' }, 400);
      if (!['annual', 'half', 'summer', 'sick'].includes(type)) return json({ error: '휴가 종류 오류' }, 400);   // sick = 병가(무급, 2026-08-27)
      const status = auto_approve ? 'approved' : 'pending';

      if (end_date && end_date !== date) {
        if (end_date < date) return json({ error: '종료 날짜가 시작 날짜보다 빠릅니다.' }, 400);
        const holidaySet = new Set((await rest('wm_holidays?select=date&limit=2000')).map((h: any) => h.date));
        const dates: string[] = [];
        for (const d = new Date(`${date}T00:00:00`); ; d.setDate(d.getDate() + 1)) {
          const s = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          if (s > end_date) break;
          if (dates.length >= 62) return json({ error: '기간이 너무 깁니다. (최대 2개월)' }, 400);
          if (skip_offdays && (d.getDay() === 0 || d.getDay() === 6 || holidaySet.has(s))) continue;
          dates.push(s);
        }
        if (!dates.length) return json({ error: '기간 내 등록할 날짜가 없습니다. (주말·공휴일 제외)' }, 400);

        const existing = new Set(
          (await rest(`wm_leaves?employee_id=eq.${empId}&status=neq.rejected&select=date`)).map((r: any) => r.date));
        const toInsert = dates.filter(s => !existing.has(s));
        const skipped = dates.filter(s => existing.has(s));
        if (!toInsert.length) return json({ error: '기간 내 모든 날짜에 이미 신청 내역이 있습니다.' }, 400);

        const rows = await rest('wm_leaves', {
          method: 'POST',
          body: JSON.stringify(toInsert.map(s => ({ employee_id: empId, date: s, type, status, reason: reason || null }))),
        });
        await auditLog(me.id, 'leave_create_range', empId, { from: date, to: end_date, type, inserted: rows.length });
        return json({ range: true, inserted: rows.length, skipped, rows });
      }

      const dup = await rest(`wm_leaves?employee_id=eq.${empId}&date=eq.${date}&status=neq.rejected&select=id`);
      if (dup.length) return json({ error: '해당 날짜에 이미 신청 내역이 있습니다.' }, 400);
      const [row] = await rest('wm_leaves', {
        method: 'POST',
        body: JSON.stringify({ employee_id: empId, date, type, status, reason: reason || null }),
      });
      await auditLog(me.id, 'leave_create', empId, { date, type, status });
      return json(row);
    }

    if (action === 'leave_review') {
      const status = String(body.status);
      if (!['approved', 'rejected'].includes(status)) return json({ error: '유효하지 않은 상태' }, 400);
      const [row] = await rest(`wm_leaves?id=eq.${Number(body.id)}`, {
        method: 'PATCH', body: JSON.stringify({ status, reviewed_at: kstNow() }),
      });
      if (!row) return json({ error: '없음' }, 404);
      await auditLog(me.id, 'leave_' + status, row.employee_id, { leave_id: row.id, date: row.date });
      return json(row);
    }

    if (action === 'leave_delete') {
      const id = Number(body.id);
      const orig = (await rest(`wm_leaves?id=eq.${id}&select=*`))[0];
      if (!orig) return json({ error: '없음' }, 404);
      await rest(`wm_leaves?id=eq.${id}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      await auditLog(me.id, 'leave_delete', orig.employee_id, orig);
      return json({ ok: true });
    }

    // 연결 가능한 대시보드 계정 목록 (2026-08-27) — 아직 근무 관리 직원과 연결되지 않은 비관리자 계정
    if (action === 'employee_linkable') {
      const [users, linked] = await Promise.all([
        rest('app_users?select=id,name,role&role=neq.admin&order=name'),
        rest('wm_employees?select=app_user_id&app_user_id=not.is.null'),
      ]);
      const taken = new Set((linked as { app_user_id: string }[]).map((e) => e.app_user_id));
      return json((users as { id: string; role: string }[]).filter((u) => !taken.has(u.id)));
    }

    // 기존 직원 행 ↔ 대시보드 계정 연결 (미연결 정직원용)
    if (action === 'employee_link') {
      const id = Number(body.id);
      const uid = String(body.app_user_id ?? '');
      const [u] = await rest(`app_users?id=eq.${encodeURIComponent(uid)}&select=id,name,role`);
      if (!u) return json({ error: '대시보드 계정을 찾을 수 없습니다' }, 400);
      if (u.role === 'admin') return json({ error: '관리자 계정은 연결할 수 없습니다' }, 400);
      const dup = await rest(`wm_employees?app_user_id=eq.${encodeURIComponent(uid)}&select=id`);
      if (dup.length) return json({ error: '이미 다른 직원과 연결된 계정입니다' }, 400);
      const [row] = await rest(`wm_employees?id=eq.${id}`, {
        method: 'PATCH', body: JSON.stringify({ app_user_id: uid, name: u.name, type: 'employee' }),
      });
      if (!row) return json({ error: '직원 없음' }, 404);
      await auditLog(me.id, 'employee_link', row.id, { app_user_id: uid });
      return json({ ok: true });
    }

    // 직원 등록/수정 — ⚠️ 의도적으로 부분 수정: 보낸 필드만 갱신.
    // (기존 Express PUT은 전체 필드를 다시 써서, 일부만 보내면 월급 등이 0으로 초기화되는
    //  사고가 있었다. 그 함정을 여기서 제거한다.)
    // 신규 등록 규칙 (2026-08-27 사용자 지정): 직접 추가는 **알바만**(type 서버 강제).
    // 정직원은 app_user_id(대시보드 직원 계정) 연결로만 생성 — 이름은 계정에서 오고 계정이 원본.
    if (action === 'employee_upsert') {
      // annual_salary: 계약서상 연봉 — 급여 계산에 쓰는 monthly_salary와 별개(2026-08-27, "급여 1원도
      // 달라지면 안 됨" 규칙 보호). 12로 나눠떨어지지 않는 연봉을 월급×12로 정확히 표시할 수 없어
      // 계약서 원본 금액을 그대로 담아두는 표시 전용 필드 — 실제 지급액(monthly_salary)은 안 건드린다.
      const FIELDS = ['name', 'type', 'hourly_rate', 'monthly_salary', 'annual_salary', 'annual_leave_total',
        'transport_allowance', 'fixed_clock_in', 'birthday', 'hire_date', 'last_work_date', 'bank_name', 'bank_account', 'bank_holder', 'pay_cycle'];
      const patch: Record<string, unknown> = {};
      for (const f of FIELDS) if (f in body) patch[f] = body[f];
      // 연락처·주민번호(2026-11-10 인사 명부) — 주민번호는 암호화해서만 저장, 감사 로그엔 '변경'만
      if ('phone' in body) {
        const raw = String(body.phone ?? '').trim();
        if (!raw) patch.phone = null;
        else { const ph = normPhone(raw); if (!ph) return json({ error: '연락처는 010-1234-5678 형식으로 적어 주세요' }, 400); patch.phone = ph; }
      }
      if ('rrn' in body) {
        const raw = String(body.rrn ?? '').trim();
        if (!raw) patch.rrn_enc = null;
        else { const r = parseRrn(raw); if ('error' in r) return json({ error: r.error }, 400); patch.rrn_enc = await piiEnc(r.digits); }
      }
      if ('hire_date' in patch && patch.hire_date && !/^\d{4}-\d{2}-\d{2}$/.test(String(patch.hire_date))) {
        return json({ error: '입사일은 YYYY-MM-DD 형식' }, 400);
      }
      if ('last_work_date' in patch) {   // 마지막 근무일(퇴사 시) — 비우면 null
        if (!patch.last_work_date) patch.last_work_date = null;
        else if (!/^\d{4}-\d{2}-\d{2}$/.test(String(patch.last_work_date)) || isNaN(new Date(String(patch.last_work_date)).getTime())) {
          return json({ error: '마지막 근무일은 YYYY-MM-DD 형식' }, 400);
        }
      }
      // 지급 주기(2026-11-05): 알바만 주급/월급 — 비우면 월급. 급여 계산엔 영향 없음(표시·관리용)
      if ('pay_cycle' in patch) {
        if (!patch.pay_cycle) patch.pay_cycle = 'monthly';
        else if (!['monthly', 'weekly'].includes(String(patch.pay_cycle))) return json({ error: '지급 주기는 monthly/weekly' }, 400);
      }
      if ('type' in patch && !['employee', 'parttime'].includes(String(patch.type))) {
        return json({ error: '직원 유형 오류' }, 400);
      }
      if ('fixed_clock_in' in patch && patch.fixed_clock_in && !/^\d{2}:\d{2}$/.test(String(patch.fixed_clock_in))) {
        return json({ error: '출근시간 고정은 HH:MM 형식' }, 400);
      }

      let row;
      if (body.id) {
        const [cur] = await rest(`wm_employees?id=eq.${Number(body.id)}&select=app_user_id`);
        if (!cur) return json({ error: '직원 없음' }, 404);
        if (cur.app_user_id) { delete patch.name; delete patch.type; }   // 연결된 정직원의 이름·유형은 계정이 원본
        [row] = await rest(`wm_employees?id=eq.${Number(body.id)}`, { method: 'PATCH', body: JSON.stringify(patch) });
        if (!row) return json({ error: '직원 없음' }, 404);
      } else {
        if (body.app_user_id) {   // 정직원 = 계정 연결 생성
          const uid = String(body.app_user_id);
          const [u] = await rest(`app_users?id=eq.${encodeURIComponent(uid)}&select=id,name,role`);
          if (!u) return json({ error: '대시보드 계정을 찾을 수 없습니다' }, 400);
          if (u.role === 'admin') return json({ error: '관리자 계정은 연결할 수 없습니다' }, 400);
          const dup = await rest(`wm_employees?app_user_id=eq.${encodeURIComponent(uid)}&select=id`);
          if (dup.length) return json({ error: '이미 연결된 계정입니다' }, 400);
          patch.app_user_id = uid;
          patch.type = 'employee';
          patch.name = u.name;
        } else {
          patch.type = 'parttime';   // 직접 추가는 알바 고정 (사용자 지정 — 서버 강제)
          // 새 알바는 출근시간 고정 09:30이 기본(2026-10-20 사용자 요청 — "9:30 이전 출근해도 9:30으로 찍혀야", 기존 알바 정현숙·이혜영 등과 같게). 적어 보낸 값이 있으면 그 값.
          if (!patch.fixed_clock_in) patch.fixed_clock_in = '09:30';
        }
        if (!patch.name) return json({ error: '이름은 필수입니다.' }, 400);
        [row] = await rest('wm_employees', { method: 'POST', body: JSON.stringify(patch) });
      }
      delete row.pin_hash;   // 해시라도 클라이언트로 내보내지 않는다
      const hadRrn = 'rrn_enc' in patch;
      if (hadRrn) patch.rrn_enc = patch.rrn_enc ? '(변경)' : '(지움)';   // 감사 로그에 암호문도 남기지 않음
      try { row.rrn_mask = maskRrn(await piiDec(row.rrn_enc)); } catch (_) { row.rrn_mask = null; }
      delete row.rrn_enc;
      await auditLog(me.id, body.id ? 'employee_update' : 'employee_create', row.id, patch);
      return json(row);
    }

    // 주민번호 전체 보기(2026-11-10 인사 명부) — 관리자 전용 함수 + 매번 감사 로그
    if (action === 'employee_reveal') {
      const id = Number(body.id);
      if (!Number.isInteger(id) || id <= 0) return json({ error: '직원 번호 오류' }, 400);
      const [row] = await rest(`wm_employees?id=eq.${id}&select=id,name,rrn_enc`);
      if (!row) return json({ error: '직원 없음' }, 404);
      await auditLog(me.id, 'employee_reveal', id, { name: row.name });
      return json({ rrn: fmtRrn(await piiDec(row.rrn_enc)) });
    }

    // 변경 기록(2026-12-23 인사 명부) — 이미 쌓이는 감사 로그를 읽기만(쓰기 없음). 관리자 전용 함수라 값 그대로 — 화면이 계좌번호·주민번호는 값 없이 '바뀜'만 보여 준다
    if (action === 'employee_log') {
      const id = Number(body.id);
      if (!Number.isInteger(id) || id <= 0) return json({ error: '직원 번호 오류' }, 400);
      return json(await rest(`wm_kiosk_log?employee_id=eq.${id}&action=in.(employee_create,employee_update,employee_reveal,employee_activate,employee_deactivate,employee_hide,employee_unhide,employee_link,set_pin)&select=actor,action,detail,at&order=at.desc&limit=50`));
    }

    // 소프트 삭제/복구 — 하드 삭제 없음. 기존 Express DELETE는 출퇴근·휴가 기록까지
    // 지워 급여 기록을 파괴했다. 승계 금지.
    if (action === 'employee_active') {
      const [row] = await rest(`wm_employees?id=eq.${Number(body.id)}`, {
        // 복구(재직으로)하면 '삭제(숨김)'도 같이 푼다 — 재직인데 목록에 안 보이는 직원이 생기지 않게
        method: 'PATCH', body: JSON.stringify(body.active ? { active: true, hidden: false, hidden_by_name: null, hidden_at: null } : { active: false }),
      });
      if (!row) return json({ error: '직원 없음' }, 404);
      await auditLog(me.id, body.active ? 'employee_activate' : 'employee_deactivate', row.id, null);
      return json({ ok: true, active: row.active });
    }

    // '삭제' = 직원 관리 목록에서만 숨김 (2026-10-13 사용자 선택). 행과 출퇴근·휴가·명세서 기록은 지우지 않는다(과거 급여 불변).
    // 숨길 때는 퇴사 처리(active=false)도 같이 — 키오스크·이후 급여에서 빠지고, 연결된 계정은 로그인 차단 트리거가 동작한다.
    // 되살리기(hidden:false)는 숨김만 푼다(퇴사 상태로 목록에 다시 보임 — 재직으로는 employee_active).
    if (action === 'employee_hide') {
      const id = Number(body.id);
      if (!Number.isInteger(id) || id <= 0) return json({ error: '직원 번호 오류' }, 400);
      if (typeof body.hidden !== 'boolean') return json({ error: 'hidden은 true/false' }, 400);
      const patch = body.hidden
        ? { hidden: true, active: false, hidden_by_name: me.name, hidden_at: new Date().toISOString() }
        : { hidden: false, hidden_by_name: null, hidden_at: null };
      const [row] = await rest(`wm_employees?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
      if (!row) return json({ error: '직원 없음' }, 404);
      await auditLog(me.id, body.hidden ? 'employee_hide' : 'employee_unhide', row.id, null);
      return json({ ok: true, hidden: row.hidden, active: row.active });
    }

    if (action === 'set_pin') {
      const pin = String(body.pin ?? '');
      if (!/^\d{4}$/.test(pin)) return json({ error: 'PIN은 숫자 4자리여야 합니다.' }, 400);
      const hash = bcrypt.hashSync(pin, 10);
      const [row] = await rest(`wm_employees?id=eq.${Number(body.employee_id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ pin_hash: hash, pin_set_at: kstNow() + '+09', pin_fail_count: 0, pin_locked_until: null }),
      });
      if (!row) return json({ error: '직원 없음' }, 404);
      await auditLog(me.id, 'set_pin', row.id, null);   // PIN 값은 로그에도 남기지 않는다
      return json({ ok: true });
    }

    if (action === 'holiday_create') {
      const { date, name } = body;
      if (!date || !name) return json({ error: '날짜와 이름은 필수입니다.' }, 400);
      if (!D_RE.test(String(date))) return json({ error: '날짜 형식 오류 (YYYY-MM-DD)' }, 400);
      // 원본과 동일하게 날짜 단독 중복을 거부 (프리셋의 겹침 4건은 이관 데이터라 그대로)
      const dup = await rest(`wm_holidays?date=eq.${date}&select=id`);
      if (dup.length) return json({ error: '해당 날짜에 이미 공휴일이 등록되어 있습니다.' }, 400);
      const [row] = await rest('wm_holidays', {
        method: 'POST', body: JSON.stringify({ date, name, hours: Number(body.hours) || 8 }),
      });
      await auditLog(me.id, 'holiday_create', null, { date, name });
      return json(row);
    }

    if (action === 'holiday_delete') {
      const id = Number(body.id);
      const orig = (await rest(`wm_holidays?id=eq.${id}&select=*`))[0];
      if (!orig) return json({ error: '없는 항목입니다.' }, 404);
      await rest(`wm_holidays?id=eq.${id}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      await auditLog(me.id, 'holiday_delete', null, orig);
      return json({ ok: true });
    }

    if (action === 'holiday_list') {
      return json(await rest('wm_holidays?select=*&order=date&limit=2000'));
    }

    // ══════════ 키오스크 기기 관리 (5단계) ══════════

    // 페어링 코드 발급 — 10분 유효, 1회용. 매장 PC 키오스크 화면에 입력해 등록한다.
    if (action === 'device_pair_code') {
      const label = String(body.label ?? '').trim();
      if (!label) return json({ error: '기기 이름을 입력해주세요 (예: 매장 카운터 PC)' }, 400);
      const code = String(Math.floor(10000000 + Math.random() * 90000000));
      const [row] = await rest('wm_devices', {
        method: 'POST',
        body: JSON.stringify({
          label, pairing_code: code,
          pairing_exp: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
        }),
      });
      await auditLog(me.id, 'device_pair_code', null, { device_id: row.id, label });
      return json({ id: row.id, label, pairing_code: code, expires_minutes: 10 });
    }

    if (action === 'device_list') {
      const rows = await rest('wm_devices?select=id,label,active,allowed_ips,enforce_ip,last_seen_at,last_ip,pairing_code,pairing_exp,created_at&order=created_at.desc');
      // 페어링 코드는 발급 응답에서만 보여준다 — 목록에는 대기 여부만
      return json(rows.map((d: any) => ({
        ...d,
        pairing_pending: !!d.pairing_code && !!d.pairing_exp && new Date(d.pairing_exp).getTime() > Date.now(),
        pairing_code: undefined,
      })));
    }

    if (action === 'device_revoke') {
      const [row] = await rest(`wm_devices?id=eq.${body.id}`, {
        method: 'PATCH', body: JSON.stringify({ active: false }),
      });
      if (!row) return json({ error: '기기 없음' }, 404);
      await auditLog(me.id, 'device_revoke', null, { device_id: row.id, label: row.label });
      return json({ ok: true });
    }

    // 매장 IP 승인 — 회선이 바뀌어 키오스크가 거부될 때 대표가 원격에서 한 번 탭해 복구
    if (action === 'device_allow_ip') {
      const ipToAdd = String(body.ip ?? '').trim();
      if (!/^[0-9a-fA-F.:]{3,45}$/.test(ipToAdd)) return json({ error: 'IP 형식 오류' }, 400);
      const [dev] = await rest(`wm_devices?id=eq.${body.id}&select=*`);
      if (!dev) return json({ error: '기기 없음' }, 404);
      const ips: string[] = dev.allowed_ips || [];
      if (!ips.includes(ipToAdd)) ips.push(ipToAdd);
      await rest(`wm_devices?id=eq.${dev.id}`, {
        method: 'PATCH', headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ allowed_ips: ips }),
      });
      await auditLog(me.id, 'device_allow_ip', null, { device_id: dev.id, ip: ipToAdd });
      return json({ ok: true, allowed_ips: ips });
    }

    // ── 급여 명세서 파일 (2026-09-10 사용자 요청: 관리자가 매월 업로드, 직원은 마이페이지에서 본인 것만) ──
    // 파일은 비공개 버킷 wm-payslips에 {employee_id}/{ym}/{uuid}.{ext}. 공개 URL·서명 URL 없이 함수가 바이트를 중계한다.
    if (action === 'payslip_list') {
      const ym = String(body.ym ?? '');
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) return json({ error: '월 형식 오류' }, 400);
      return json(await rest(`wm_payslips?ym=eq.${ym}&select=id,employee_id,ym,file_name,mime,size,note,uploaded_by,uploaded_at&order=employee_id`));
    }
    if (action === 'payslip_upload') {
      const empId = Number(body.employee_id);
      const ym = String(body.ym ?? '');
      const mime = String(body.mime ?? '');
      const fileName = String(body.file_name ?? '').slice(0, 200) || 'payslip';
      const note = body.note ? String(body.note).slice(0, 200) : null;
      if (!Number.isInteger(empId) || empId <= 0) return json({ error: '직원 번호 오류' }, 400);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) return json({ error: '월 형식 오류' }, 400);
      if (!PAYSLIP_MIME[mime]) return json({ error: 'PDF·PNG·JPG·WEBP 파일만 올릴 수 있어요' }, 400);
      const b64 = String(body.data_b64 ?? '');
      if (!b64 || b64.length > 11_500_000) return json({ error: '파일이 너무 큽니다 (최대 8MB)' }, 400);
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      if (bytes.length > 8 * 1024 * 1024) return json({ error: '파일이 너무 큽니다 (최대 8MB)' }, 400);
      const [emp] = await rest(`wm_employees?id=eq.${empId}&select=id,name,app_user_id`);
      if (!emp) return json({ error: '직원 없음' }, 404);
      const path = `${empId}/${ym}/${crypto.randomUUID()}.${PAYSLIP_MIME[mime]}`;
      await storagePut(path, bytes, mime);
      const [prev] = await rest(`wm_payslips?employee_id=eq.${empId}&ym=eq.${ym}&select=id,storage_path`);
      const rowData = { employee_id: empId, ym, file_name: fileName, mime, size: bytes.length, storage_path: path, note, uploaded_by: me.name, uploaded_at: new Date().toISOString() };
      const [row] = prev
        ? await rest(`wm_payslips?id=eq.${prev.id}`, { method: 'PATCH', body: JSON.stringify(rowData) })
        : await rest('wm_payslips', { method: 'POST', body: JSON.stringify(rowData) });
      if (prev) await storageDelete(prev.storage_path).catch(() => {});   // 교체: 이전 파일 정리 (실패해도 새 파일이 원본)
      await auditLog(me.id, prev ? 'payslip_replace' : 'payslip_upload', empId, { ym, file_name: fileName, size: bytes.length });
      // 직원에게 앱 알림 (마이페이지 계정이 연결된 경우만)
      if (emp.app_user_id) {
        try {
          await rest('notifications', {
            method: 'POST', headers: { Prefer: 'return=minimal' },
            body: JSON.stringify([{ user_id: emp.app_user_id, actor_name: me.name, message: `${Number(ym.slice(0, 4))}년 ${Number(ym.slice(5))}월 급여 명세서가 등록되었습니다 — 마이페이지 → 급여 명세서`, link_menu: 'my', read: false }]),
          });
        } catch { /* 알림 실패가 업로드를 막지는 않는다 */ }
      }
      return json({ ok: true, row, replaced: !!prev });
    }
    if (action === 'payslip_delete') {
      const [row] = await rest(`wm_payslips?id=eq.${Number(body.id)}&select=*`);
      if (!row) return json({ error: '파일 없음' }, 404);
      await storageDelete(row.storage_path).catch(() => {});
      await rest(`wm_payslips?id=eq.${row.id}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      await auditLog(me.id, 'payslip_delete', row.employee_id, { ym: row.ym, file_name: row.file_name });
      return json({ ok: true });
    }
    if (action === 'payslip_file') {
      const [row] = await rest(`wm_payslips?id=eq.${Number(body.id)}&select=*`);
      if (!row) return json({ error: '파일 없음' }, 404);
      return await storageStream(row.storage_path, row.mime, row.file_name);
    }

    // ── 출장 여비 신청서 (2026-09-17): 직원이 마이페이지에서 '입력완료'한 건을 확인/보완 요청 ──
    if (action === 'trip_list') {
      const parts = ['select=*', 'order=submitted_at.desc', 'limit=500'];
      if (body.status) { if (!/^[a-z_]{1,20}$/.test(String(body.status))) return json({ error: "status 값 오류" }, 400); parts.push(`status=eq.${String(body.status)}`); }
      if (body.year) parts.push(`start_date=gte.${Number(body.year)}-01-01`, `start_date=lte.${Number(body.year)}-12-31`);
      const rows = await rest(`wm_trip_claims?${parts.join('&')}`);
      const ids = rows.map((r: { id: number }) => r.id);
      const receipts = ids.length ? await rest(`wm_trip_receipts?claim_id=in.(${ids.join(',')})&select=id,claim_id,file_name,mime,size&order=id`) : [];
      // 공휴일 날짜(작년~내년) — 초과 근로 '수식 반영 시간'(근로일만 1.5배·2배) 계산용. 예전에 낸 신청서는 화면이 이 날짜로 다시 계산한다(2026-10-08)
      const y = Number(new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 4));
      const holi = await rest(`wm_holidays?date=gte.${y - 1}-01-01&date=lte.${y + 1}-12-31&select=date&limit=400`).catch(() => []);
      return json({ rows, receipts, holidays: [...new Set((holi as { date: string }[]).map((h) => String(h.date).slice(0, 10)))] });
    }
    if (action === 'trip_review') {
      const id = Number(body.id);
      const status = String(body.status ?? '');
      if (!['confirmed', 'returned', 'submitted'].includes(status)) return json({ error: '상태 오류' }, 400);
      const note = String(body.note ?? '').trim().slice(0, 300);
      const [row] = await rest(`wm_trip_claims?id=eq.${id}`, {
        method: 'PATCH', body: JSON.stringify({ status, review_note: note || null, reviewed_by: status === 'submitted' ? null : me.name, reviewed_at: status === 'submitted' ? null : new Date().toISOString() }),
      });
      if (!row) return json({ error: '신청서 없음' }, 404);
      await auditLog(me.id, 'trip_review', row.employee_id, { id, status, note });
      if (status !== 'submitted') {
        try {
          const [emp] = await rest(`wm_employees?id=eq.${row.employee_id}&select=app_user_id`);
          if (emp?.app_user_id) {
            const label = status === 'confirmed' ? '확인 완료' : '보완 요청';
            const message = `출장 여비 신청서(${row.start_date}~${row.end_date} ${row.place}) ${label}${note ? ` — ${note}` : ''} → 마이페이지 › 서류 발급`;
            // notify 함수(앱 알림 + 웹 푸시)에 관리자 토큰을 넘겨 호출, 실패 시 앱 알림만 (2026-09-21)
            const r = await fetch(`${SB_URL}/functions/v1/notify`, {
              method: 'POST',
              headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json', 'x-auth-token': req.headers.get('x-auth-token') ?? '' },
              body: JSON.stringify({ targets: [emp.app_user_id], actor_name: me.name, message, link_menu: 'my', title: `출장 여비 ${label}` }),
            });
            if (!r.ok) await rest('notifications', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify([{ user_id: emp.app_user_id, actor_name: me.name, message, link_menu: 'my', read: false }]) });
          }
        } catch { /* 알림 실패 무시 */ }
      }
      return json({ ok: true, row });
    }
    if (action === 'trip_receipt') {
      const [row] = await rest(`wm_trip_receipts?id=eq.${Number(body.id)}&select=*`);
      if (!row) return json({ error: '파일 없음' }, 404);
      return await storageStream(row.storage_path, row.mime, row.file_name, 'wm-receipts');
    }
    // ── 서류 출력 요청 (2026-09-21): 직원이 마이페이지에서 요청한 재직증명서·차량 등록 요청서를 관리자 PC에서 인쇄 ──
    if (action === 'doc_request_list') {
      const parts = ['select=*', 'order=requested_at.desc', 'limit=300'];
      if (body.status) { if (!/^[a-z_]{1,20}$/.test(String(body.status))) return json({ error: "status 값 오류" }, 400); parts.push(`status=eq.${String(body.status)}`); }
      return json({ rows: await rest(`wm_doc_requests?${parts.join('&')}`) });
    }
    if (action === 'doc_request_done') {
      const id = Number(body.id);
      const status = String(body.status ?? '');
      if (!['printed', 'cancelled', 'requested'].includes(status)) return json({ error: '상태 오류' }, 400);
      const note = String(body.note ?? '').trim().slice(0, 200);
      const [row] = await rest(`wm_doc_requests?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify({ status, note: note || null, handled_by: status === 'requested' ? null : me.name, handled_at: status === 'requested' ? null : new Date().toISOString() }) });
      if (!row) return json({ error: '요청 없음' }, 404);
      await auditLog(me.id, 'doc_request_' + status, row.employee_id, { id, doc_type: row.doc_type, note });
      if (status === 'printed') {
        try {
          const [emp] = await rest(`wm_employees?id=eq.${row.employee_id}&select=app_user_id`);
          if (emp?.app_user_id) {
            const label = row.doc_type === 'cert' ? '재직증명서' : '차량 등록 요청서';
            const message = `${label} 출력 완료 — 관리자에게 받아가세요${note ? ` (${note})` : ''}`;
            const r = await fetch(`${SB_URL}/functions/v1/notify`, { method: 'POST', headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json', 'x-auth-token': req.headers.get('x-auth-token') ?? '' }, body: JSON.stringify({ targets: [emp.app_user_id], actor_name: me.name, message, link_menu: 'my', title: `${label} 출력 완료` }) });
            if (!r.ok) await rest('notifications', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify([{ user_id: emp.app_user_id, actor_name: me.name, message, link_menu: 'my', read: false }]) });
          }
        } catch { /* 알림 실패 무시 */ }
      }
      return json({ ok: true, row });
    }
    // 77사이즈 촬영 기입(2026-10-27 사용자 요청) — 지정 직원이 키오스크에서 적은 것(wm_shoots)을 관리자가 본다
    if (action === 'shoot_list') {
      const ym = String(body.ym ?? '');
      let q = 'wm_shoots?select=id,employee_id,shoot_date,kind,product,created_at&order=shoot_date.desc,id.desc&limit=2000';
      if (ym) {
        if (!/^\d{4}-\d{2}$/.test(ym)) return json({ error: '월 형식 오류' }, 400);
        q += `&shoot_date=gte.${ym}-01&shoot_date=lt.${nextMonthFirst(ym)}`;
      }
      const [rows, emps] = await Promise.all([
        rest(q),
        rest('wm_employees?select=id,name,type,active,hidden,shoot_log&order=name&limit=500'),
      ]);
      return json({ rows, employees: emps });
    }
    if (action === 'shoot_del') {
      const id = Number(body.id);
      if (!Number.isInteger(id) || id <= 0) return json({ error: '번호 오류' }, 400);
      const [row] = await rest(`wm_shoots?id=eq.${id}`, { method: 'DELETE' });
      if (!row) return json({ error: '기록 없음' }, 404);
      await auditLog(me.id, 'shoot_delete', row.employee_id, { id, date: row.shoot_date, kind: row.kind, product: row.product });
      return json({ ok: true });
    }
    if (action === 'shoot_writer') {
      const id = Number(body.employee_id);
      if (!Number.isInteger(id) || id <= 0) return json({ error: '직원 번호 오류' }, 400);
      if (typeof body.on !== 'boolean') return json({ error: 'on은 true/false' }, 400);
      const [row] = await rest(`wm_employees?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify({ shoot_log: body.on }) });
      if (!row) return json({ error: '직원 없음' }, 404);
      await auditLog(me.id, body.on ? 'shoot_writer_on' : 'shoot_writer_off', id, null);
      return json({ ok: true, shoot_log: row.shoot_log });
    }

    // 야근 기록(2026-12-10 사용자 요청 — 출퇴근 조회 › 야근, 관리자만·직원에게 안 보임)
    if (action === 'overtime_list') {
      const ym = String(body.ym ?? '');
      if (!/^\d{4}-\d{2}$/.test(ym)) return json({ error: '월 형식 오류' }, 400);
      return json(await rest(`wm_overtime?select=id,employee_id,work_date,minutes,note,by_name,at&work_date=gte.${ym}-01&work_date=lt.${nextMonthFirst(ym)}&order=work_date,employee_id&limit=5000`));
    }
    if (action === 'overtime_set') {
      const empId = Number(body.employee_id), date = String(body.work_date ?? '');
      if (!Number.isInteger(empId) || empId <= 0) return json({ error: '직원 번호 오류' }, 400);
      const dt = new Date(date + 'T00:00:00Z');
      if (!D_RE.test(date) || isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== date) return json({ error: '날짜 형식 오류' }, 400);   // 2027-02-30 같은 없는 날도 거절
      const raw = body.minutes === '' || body.minutes == null ? 0 : Number(body.minutes);
      if (!Number.isInteger(raw) || raw < 0 || raw > 1440) return json({ error: '야근 분은 0~1440 사이 정수로 적어 주세요' }, 400);
      const note = body.note === undefined ? undefined : (body.note == null ? null : String(body.note).trim().slice(0, 200) || null);   // 안 보내면 예전 메모 그대로
      const [emp] = await rest(`wm_employees?id=eq.${empId}&select=id`);
      if (!emp) return json({ error: '직원 없음' }, 404);
      if (raw === 0) {
        const del = await rest(`wm_overtime?employee_id=eq.${empId}&work_date=eq.${date}`, { method: 'DELETE' });
        if (del.length) await auditLog(me.id, 'overtime_delete', empId, { date, minutes: del[0].minutes });
        return json({ ok: true, row: null });
      }
      const [row] = await rest('wm_overtime?on_conflict=employee_id,work_date', {
        method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify({ employee_id: empId, work_date: date, minutes: raw, ...(note !== undefined ? { note } : {}), by_name: me.name || me.id, at: new Date().toISOString() }),
      });
      await auditLog(me.id, 'overtime_set', empId, { date, minutes: raw });
      return json({ ok: true, row });
    }
    // 초과 수당(원) — 급여 계산의 '초과 수당' 칸. 그 달 totalPay·명세서에 더해진다(addOvertimePay)
    if (action === 'pay_extra_set') {
      const empId = Number(body.employee_id), ym = String(body.ym ?? '');
      if (!Number.isInteger(empId) || empId <= 0) return json({ error: '직원 번호 오류' }, 400);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) return json({ error: '월 형식 오류' }, 400);
      const v = body.overtime_pay === '' || body.overtime_pay == null ? 0 : Number(body.overtime_pay);
      if (!Number.isInteger(v) || v < 0 || v > 100000000) return json({ error: '초과 수당은 0원 이상 정수(원)로 적어 주세요' }, 400);
      const [emp] = await rest(`wm_employees?id=eq.${empId}&select=id`);
      if (!emp) return json({ error: '직원 없음' }, 404);
      if (v === 0) {
        const del = await rest(`wm_pay_extras?employee_id=eq.${empId}&ym=eq.${ym}`, { method: 'DELETE' });
        if (del.length) await auditLog(me.id, 'overtime_pay_delete', empId, { ym, overtime_pay: del[0].overtime_pay });
        return json({ ok: true, overtime_pay: 0 });
      }
      await rest('wm_pay_extras?on_conflict=employee_id,ym', {
        method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify({ employee_id: empId, ym, overtime_pay: v, by_name: me.name || me.id, at: new Date().toISOString() }),
      });
      await auditLog(me.id, 'overtime_pay_set', empId, { ym, overtime_pay: v });
      return json({ ok: true, overtime_pay: v });
    }

    if (action === 'trip_delete') {
      const id = Number(body.id);
      const [row] = await rest(`wm_trip_claims?id=eq.${id}&select=id,employee_id,place`);
      if (!row) return json({ error: '신청서 없음' }, 404);
      const rs = await rest(`wm_trip_receipts?claim_id=eq.${id}&select=id,storage_path`);
      for (const r of rs as { id: number; storage_path: string }[]) await storageDelete(r.storage_path, 'wm-receipts').catch(() => {});
      await rest(`wm_trip_receipts?claim_id=eq.${id}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      await rest(`wm_trip_claims?id=eq.${id}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
      await auditLog(me.id, 'trip_delete', row.employee_id, { id, place: row.place });
      return json({ ok: true });
    }

    return json({ error: 'unknown action' }, 400);
  } catch (err) {
    return json({ error: String(err).slice(0, 400) }, 500);
  }
});
