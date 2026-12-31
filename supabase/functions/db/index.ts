// ═══════════════════════════════════════════════
// 아카이브·회의록 테이블 접근 프록시
//   POST { path, method, body?, prefer? }
//   → 로그인 토큰 검증(DB 실계정 확인) 후 service_role로 PostgREST 대행
//
// 테이블 anon 정책을 제거하고 이 함수로만 접근한다 (외부 직접 접근 차단).
// path는 PostgREST 경로 그대로 (예: "cr_archive?select=*&order=created_at.desc")
// ═══════════════════════════════════════════════
import { handleOptions, json, verifyAuthToken, CORS_HEADERS, safeEqual } from "../_shared/util.ts";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = (Deno.env.get("SB_SERVICE_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"))!;

// 테이블별 접근 가능 역할 (회의 보드용 topics는 이 대시보드 소관이 아니므로 미포함)
const TABLE_ROLES: Record<string, string[]> = {
  cr_archive: ["admin"],
  perf_archive: ["admin", "staff"],
  adv_archive: ["admin", "staff"],
  ad_meeting_topics: ["admin", "staff"],
  ad_meeting_notes: ["admin", "staff"],
  ad_note_comments: ["admin", "staff"],   // 공유 회의 기록 댓글
  ad_note_likes: ["admin", "staff"],      // 공유 회의 기록 좋아요
  disp_season_out: ["admin", "staff", "cs"],   // 진열 시즌 제외 목록 (카테고리별 진열 — 관리자 + MD/컨텐츠, 2026-12-22 대표 요청)
  return_watch: ["admin", "staff"],   // 반품 관리 상품 (관리자 + MD)
  ad_test_state: ["admin", "staff"],  // 테스트 소재 숨김·추가소재권장·메모 (2026-08-27 다시 admin+staff — 광고관리자에서 MD·마케터에게 테스트 소재 탭만 열어줌)
  best_ads: ["admin", "staff"],   // 베스트소재 모음 — 광고세트 단위. MD·마케터도 열람·제거 가능 (2026-08-28 사용자 지정 — 담기는 광고세트 탭이 admin 전용이라 admin만)
  profit_archive: ["admin"],    // 순익 시나리오 기간별 기록
  profit_fixed_costs: ["admin"],   // 순익 시나리오 월 고정비 항목표 (2026-10-21, migrations/0058)
  profit_fee_rates: ["admin"],     // 순익 시나리오 결제 수수료율 (2026-10-21, migrations/0059)
  profit_settings: ["admin"],      // 순익 시나리오 세율·요율·단가 가정 (2026-10-21, migrations/0060)
  project_tasks: ["admin"],     // 프로젝트 관리 업무 (관리자 전용 — 사용자 결정 2026-08-19)
  board_topics: ["admin"],      // 대표 회의보드 안건 (관리자 전용 — 사용자 결정 2026-08-19, 대표끼리 서로 수정 가능이라 AUTHOR_FIELDS 미적용)
  made_products: ["admin", "staff", "cs"],   // cs(물류·CS팀)는 읽기만(아래 규칙) — 입고 검수의 '입고 등록용 엑셀'이 셀메이트 옵션 짝을 계산할 때 읽음 (2026-12-01)
  made_item_flags: ["admin", "staff", "cs"],   // cs = 물류팀만 읽기(아래 규칙 — 2026-12-15)
  // ↑ 원래 설명:   // 주문 점검 — 상품별 '남은 수량 소진 후 품절'·최소 주문 수량(기입 날짜) (2026-11-20, migrations/0086)
  shipeta_matches: ["admin", "staff", "cs"],   // 발송예정일 업데이트 › [매칭하기] — 출고예정일 표의 상품명·옵션 ↔ 주문(카페24) 상품명·옵션 (2026-12-31, 팀 공용. 읽기·추가·풀기 전원, 아래 규칙)
  rscan_naver: ["admin", "staff", "cs"],      // 반품 송장 스캔 — 네이버페이센터 엑셀에서 만든 수거 송장 표 (2026-09-22, 물류팀 포함)
  rscan_settings: ["admin", "staff", "cs"],   // 반품 송장 스캔 — 경고 사유 설정 (읽기 전원, 쓰기 admin은 커스텀 규칙)
  rscan_done: ["admin", "staff", "cs"],       // 반품 스캔 '불량·오배송 처리' 체크 상태 (2026-09-22, 전원 읽기·쓰기)
  rscan_memo: ["admin", "staff", "cs"],       // 반품 스캔 '불량·오배송 처리' 주문 줄 메모 (2026-10-06, 전원 읽기·쓰기 — 팀 공유)
  rscan_actions: ["admin"],                   // 수거 완료 처리 기록 (2026-09-28) — 관리자 읽기 전용(아래 규칙), 쓰기는 cafe24-analytics만
  agent_users: ["admin", "staff", "cs"],      // AI 에이전트 접근 허용 목록 (2026-09-28) — 관리자 전체 읽기·쓰기, 그 외는 본인 행 읽기만(아래 규칙)
  alba_leave_approvers: ["admin"],            // 알바 휴가 승인 담당 목록 (2026-11-13) — 관리자만 읽기·쓰기(직원은 서버 wm-me가 판단)
  disp_users: ["admin", "staff", "cs"],       // 카테고리별 진열 사용 허용 목록 (2026-12-28) — 관리자 전체 읽기·쓰기, 그 외는 본인 행 읽기만(아래 규칙). 진짜 차단은 cafe24-product 함수가 같은 표로
  gif_users: ["admin", "staff", "cs"],        // GIF 메이커 사용 허용 목록 (2026-12-04) — 관리자 전체 읽기·쓰기, 그 외는 본인 행 읽기만(아래 규칙). 진짜 차단은 gif 함수가 같은 표로
  npm_users: ["admin", "staff", "cs"],        // 상품 관리 메뉴 보기 허용 목록 (2026-11-30) — 관리자 전체 읽기·쓰기, 그 외는 본인 행 읽기만(아래 규칙). 메뉴 표시만 정함(권한은 상품 관리 시스템의 역할)
  hire_users: ["admin", "staff", "cs"],       // 알바 채용·면접비 접근 허용 목록 (2026-10-14) — 관리자 전체 읽기·쓰기, 그 외는 본인 행 읽기만(아래 규칙). 서버 wm-hire가 같은 표로 강제
  cxl_users: ["admin", "staff", "cs"],        // 취소·반품 접수 접근 허용 목록 (2026-10-08) — 관리자 전체 읽기·쓰기, 그 외는 본인 행 읽기만(아래 규칙)
  stable_apply_log: ["admin"],                // 안정재고 → 셀메이트 반영 기록 (2026-09-28) — 관리자 읽기·추가만(수정·삭제 불가, 처리자는 서버가 기입)
  soldout_fix_log: ["admin", "cs"],           // 품절 재고 점검 → 셀메이트 변경 기록 (2026-09-29) — 관리자 + 물류팀(cs 중 원래 역할 logistics만, 아래 규칙) 읽기·추가만
  made_check_files: ["admin", "staff", "cs"],   // 자체제작 재고·입고 점검 — 셀메이트 CSV·이지픽 엑셀 파싱 결과 공유 저장 (2026-09-21)
  made_watch_products: ["admin", "staff", "cs"],   // cs = 물류팀만 읽기(아래 규칙 — 2026-12-15)
  // ↑ 원래 설명:  // 자체제작 외 함께 점검할 지정 상품 (2026-09-21)   // 자체제작 주문 점검 — 제작처(중국/국내)·리드타임 태그. 읽기·쓰기 admin+MD (2026-09-03 사용자 요청으로 MD에도 지정 권한)
  purchase_requests: ["admin", "staff", "cs"],   // 직원 구매요청 (2026-08-31) — 등록 전원, 상태·입금·확인은 아래 커스텀 규칙
  purchase_managers: ["admin", "staff", "cs"],   // 구매요청 상태 변경 담당자 목록 — 읽기 전원(화면 분기용), 쓰기는 admin만(커스텀 규칙)
  ad_dashboard_users: ["admin", "staff", "cs"],  // 친구 광고 대시보드 접근 허용 목록 (2026-09-11) — 읽기 전원(메뉴 분기용), 쓰기는 admin만(커스텀 규칙)
  notifications: ["admin", "staff", "cs"],  // @멘션 알림 (2026-08-20). 남을 수신자로 POST해야 하므로 AUTHOR_FIELDS 미적용 — 읽기는 클라이언트가 본인 필터(내부 신뢰 전제, 비공개 회의기록과 동일 수준)
  push_subscriptions: ["admin", "staff", "cs"],  // 웹 푸시 구독 (기기별, 2026-08-20) — AUTHOR_FIELDS로 본인 것만
  push_diag: ["admin", "staff", "cs"],   // 휴대폰 알림 켜기 진단 (2026-11-13, migrations/0085) — 직원은 본인 명의 추가만, 읽기는 관리자만
  agent_reports: ["admin"],   // 매출 분석 에이전트 리포트 (2026-09-10) — 매출 절대액이 들어 있어 관리자만. 쓰기는 sales-agent 함수(service_role)
  agent_actions: ["admin"],   // 에이전트 할 일 완료 체크 (2026-09-11, ~/dnrb-agents) — 관리자가 읽고 씀(upsert on_conflict=agent,action_id)
  detail_reviews: ["admin"],  // 상세페이지 점검 결과 (2026-09-13, ~/dnrb-agents) — 읽기만(쓰기는 detail-agent 함수 service_role)
  gmall_detail: ["admin"],   // 해외몰 관리 › 상세 번역할 상품 체크 목록 (2026-12-03, migrations/0099) — 관리자가 체크, 맥(대표 계정)이 '번역됨' 표시. 누가 바꿨는지는 서버가 적음
  automation_runs: ["admin", "staff", "cs"],   // cs = 물류팀만 읽기(아래 규칙 — 2026-12-15)
  // ↑ 원래 설명:      // 매일 작업 자동화 실행 요청·진행·결과 (2026-11-02, ~/daily-ops, migrations/0076) — 요청·갱신은 대표 계정(admin)만(맥 대기 프로그램도 그 계정), 다른 관리자·MD는 보기만(아래 규칙, 2026-12-02)
  automation_workers: ["admin", "staff", "cs"],   // cs = 물류팀만 읽기(아래 규칙 — 2026-12-15)
  // ↑ 원래 설명:   // 맥 대기 프로그램 생존 신호 (2026-11-02) — 화면은 읽기, 맥이 upsert. 대표 계정 외에는 이름·마지막 신호 시각만 읽기
};
// 본인 것만 쓰기·수정·삭제 가능한 테이블과 작성자 컬럼 (클라이언트 규칙을 서버에서 강제)
const AUTHOR_FIELDS: Record<string, string> = {
  ad_meeting_notes: "author_id",
  ad_note_comments: "author_id",
  ad_note_likes: "user_id",
  push_subscriptions: "user_id",   // 푸시 구독은 본인 것만 등록·삭제
};
const METHODS = new Set(["GET", "POST", "PATCH", "DELETE"]);

Deno.serve(async (req) => {
  const opt = handleOptions(req);
  if (opt) return opt;

  let me = await verifyAuthToken(req);

  try {
    let { path, method, body, prefer } = await req.json().catch(() => ({}));
    const p = String(path ?? "");
    const m = String(method ?? "GET").toUpperCase();
    const table = p.split("?")[0];
    // made_products만 상품관리 시스템(newproduct-manager) 서버의 NPM_SYNC_SECRET 인증 허용
    // (2026-09-03 사용자 요청 — 자체제작 주문 점검 제작처 태그를 양쪽에서 공유)
    if (!me && table === "made_products") {
      const syncSecret = Deno.env.get("NPM_SYNC_SECRET") ?? "";
      if (syncSecret && safeEqual(req.headers.get("x-sync-secret") ?? "", syncSecret)) {
        me = { id: "npm-sync", name: "상품관리 연동", role: "staff", exp: 0 };
      }
    }
    if (!me) return json({ error: "로그인이 필요합니다" }, 401);
    if (!METHODS.has(m)) return json({ error: "잘못된 요청" }, 400);
    // 아래 검사들이 본 조건과 DB API가 실제로 읽는 조건이 같아야 한다(보안 점검 2026-12-02):
    //   '?'가 둘 이상이면 검사는 두 번째 '?' 앞까지만 보고, ';'는 DB API가 '&'처럼 나눌 수 있고, '#' 뒤는 전달되지 않는다 → 이런 글자가 날것으로 든 주소는 거절
    //   (화면은 값을 encodeURIComponent 로 넣으므로 %3F·%3B·%23 으로 가고, 그것은 양쪽이 같은 뜻으로 읽는다)
    if (p.indexOf("?") !== p.lastIndexOf("?") || p.includes("#") || p.includes(";")) return json({ error: "잘못된 요청" }, 400);
    //   탭·줄바꿈 같은 제어 글자도 거절 — 주소로 보낼 때 조용히 빠져서 'col<탭>umns' 가 검사는 지나고 DB API에는 'columns' 로 간다
    // deno-lint-ignore no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(p)) return json({ error: "잘못된 요청" }, 400);
    if (!/^[a-z_]+$/.test(table) || !TABLE_ROLES[table]) return json({ error: "허용되지 않은 테이블" }, 403);
    // AI 에이전트 표(보고서·할 일·상세 점검)는 관리자 + 허용 목록(agent_users)의 직원 (2026-09-28 사용자 요청)
    const AGENT_TABLES = new Set(["agent_reports", "agent_actions", "detail_reviews"]);
    let agentAllowed = false;
    if (AGENT_TABLES.has(table) && me.role !== "admin") {
      const ar = await fetch(`${SB_URL}/rest/v1/agent_users?user_id=eq.${encodeURIComponent(me.id)}&select=user_id`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` } });
      agentAllowed = ar.ok && ((await ar.json()) as unknown[]).length > 0;
    }
    if (!TABLE_ROLES[table].includes(me.role) && !agentAllowed) return json({ error: "접근 권한이 없습니다" }, 403);
    if (table === "soldout_fix_log" && me.role !== "admin") {   // 물류팀만 (CS팀 제외) — 서버 역할은 logistics→cs로 합쳐져 있어 원래 역할을 다시 본다
      const rr = await fetch(`${SB_URL}/rest/v1/app_users?id=eq.${encodeURIComponent(me.id)}&select=role`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` } });
      const raw = rr.ok ? String(((await rr.json()) as Record<string, unknown>[])[0]?.role ?? "") : "";
      if (raw !== "logistics") return json({ error: "접근 권한이 없습니다" }, 403);
    }
    // 물류·CS팀(cs)은 주문 점검 자료를 읽기만 — 재고 파일은 셀메이트 재고(kind=cell)만 (2026-12-01 입고 등록용 엑셀의 바코드)
    //   + 2026-12-15 사용자 요청 "주문 점검을 물류팀도 MD와 동일하게 볼 수 있게": 서버 역할 cs 가운데 **원래 역할이 logistics(물류팀)** 인 계정은
    //   주문 점검이 읽는 표(재고·이지픽 파일 전부, 소진 후 품절·최소 주문 수량, 지정 상품, 자동화 진행·결과)를 **읽기만**. 쓰기는 전부 403.
    //   CS팀(진짜 cs)은 예전 그대로 — made_products 읽기 + 셀메이트 재고 파일(kind=eq.cell) 읽기뿐. 자동화 표는 아래 규칙(대표 계정 아니면 정해진 주소만)도 그대로 탄다.
    if (["made_products", "made_check_files", "made_item_flags", "made_watch_products", "automation_runs", "automation_workers"].includes(table) && me.role === "cs") {
      if (m !== "GET") return json({ error: "접근 권한이 없습니다" }, 403);
      const qs0 = new URLSearchParams(p.split("?")[1] ?? "");
      const csOk = table === "made_products" || (table === "made_check_files" && qs0.get("kind") === "eq.cell");
      if (!csOk) {
        const rr = await fetch(`${SB_URL}/rest/v1/app_users?id=eq.${encodeURIComponent(me.id)}&select=role`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` } });
        const raw = rr.ok ? String(((await rr.json()) as Record<string, unknown>[])[0]?.role ?? "") : "";
        if (raw !== "logistics") return json({ error: "접근 권한이 없습니다" }, 403);
      }
    }
    // 상세 번역 체크 목록 — 누가 마지막으로 바꿨는지는 서버가 적는다(화면이 보낸 이름은 버림), 지우기는 없음
    if (table === "gmall_detail" && m !== "GET") {
      if (m === "DELETE" || !body || typeof body !== "object") return json({ error: "잘못된 요청" }, 400);
      for (const r of (Array.isArray(body) ? body : [body]) as Record<string, unknown>[]) {
        if (!r || typeof r !== "object") return json({ error: "잘못된 요청" }, 400);
        r.updated_by = String(me.name ?? "").slice(0, 60); r.updated_at = new Date().toISOString();
      }
    }
    // 자동화 실행(2026-12-02 사용자 요청) — 누르는 것(요청)·진행 갱신은 대표 계정(id admin) 하나만. 다른 관리자·MD/컨텐츠는 진행·결과를 보기만 한다
    if ((table === "automation_runs" || table === "automation_workers") && me.id !== "admin") {
      if (m !== "GET") return json({ error: "자동화 실행은 대표 계정만 할 수 있어요" }, 403);
      // 맥 이름(host)은 안 보냄 — 주소 전체가 화면이 쓰는 그 한 가지일 때만(보안 점검 2026-12-02: select 를 두 번 적거나 host 조건으로 떠보는 길을 막음)
      if (table === "automation_workers" && p !== "automation_workers?name=eq.mac&select=name,last_seen") return json({ error: "접근 권한이 없습니다" }, 403);
    }
    // 진열 시즌 제외 목록 — CS팀·물류팀은 카테고리별 진열 허용 목록(disp_users)에 있을 때만(2026-12-28). 못 읽으면 막음
    if (table === "disp_season_out" && me.role === "cs") {
      const rr = await fetch(`${SB_URL}/rest/v1/disp_users?user_id=eq.${encodeURIComponent(me.id)}&select=user_id`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` } });
      if (!(rr.ok && ((await rr.json()) as unknown[]).length > 0)) return json({ error: "접근 권한이 없습니다" }, 403);
    }
    if ((table === "agent_users" || table === "cxl_users" || table === "hire_users" || table === "npm_users" || table === "gif_users" || table === "disp_users") && me.role !== "admin") {   // 직원은 자기 행만 읽기(메뉴 표시용)
      const own = new URLSearchParams(p.split("?")[1] ?? "").get("user_id") === `eq.${me.id}`;
      if (m !== "GET" || !own) return json({ error: "접근 권한이 없습니다" }, 403);
    }
    // ── 보안 점검(2026-09-22) — 쿼리스트링 제한 ──
    const qsAll = new URLSearchParams(p.split("?")[1] ?? "");
    // ① 리소스 임베딩(select=*,app_users(*) 같은 FK 따라가기) 금지 — 화이트리스트 밖 테이블(app_users 비밀번호 해시 등)이 읽히는 통로
    if (qsAll.getAll("select").some((v) => /\(/.test(v)) || [...qsAll.keys()].some((k) => k.includes("."))) return json({ error: "허용되지 않은 조회" }, 400);
    // ①-1 조건이 아닌 예약 항목을 두 번 적는 것 금지 — 검사는 첫 값을, DB API는 다른 값을 쓸 수 있다(보안 점검 2026-12-02)
    for (const k of ["select", "columns", "on_conflict", "order", "limit", "offset"]) if (qsAll.getAll(k).length > 1) return json({ error: "허용되지 않은 조회" }, 400);
    // ② 조건 없는 PATCH/DELETE 금지 — 표 전체를 지우거나 바꾸는 요청 차단
    // ①-2 쓰기 요청의 columns=(넣을 칸 고르기) 금지 — 서버가 본문에 덮어쓴 처리자·작성자 칸(updated_by·by_name·requester_name·user_id 등)이 빠져
    //   남의 이름으로 남거나 비게 되는 길을 모든 표에서 막는다(보안 점검 2026-12-02 — 화면·연동 어디서도 쓰지 않는 기능)
    if (m !== "GET" && qsAll.has("columns")) return json({ error: "허용되지 않은 요청" }, 400);
    const FILTER_FREE = new Set(["select", "order", "limit", "offset", "columns", "on_conflict"]);
    if ((m === "PATCH" || m === "DELETE") && ![...qsAll.keys()].some((k) => !FILTER_FREE.has(k))) return json({ error: "조건 없는 수정·삭제는 허용되지 않습니다" }, 400);
    // ③ Prefer 헤더는 알려진 값만
    if (prefer !== undefined && prefer !== null && !/^[A-Za-z0-9=,\- ]{0,80}$/.test(String(prefer))) return json({ error: "잘못된 요청" }, 400);
    // ④ 본문 크기 상한 (배열 1,000행 · 4MB)
    if (body !== undefined && body !== null) {
      if (Array.isArray(body) && body.length > 1000) return json({ error: "한 번에 1,000행까지만 보낼 수 있어요" }, 413);
      if (JSON.stringify(body).length > 4_000_000) return json({ error: "요청 본문이 너무 큽니다" }, 413);
    }
    // ⑤ 반품 스캔 바로가기 주소 형식은 https 만 (화면에서도 검사하지만 서버가 최종)
    if (table === "rscan_settings" && m !== "GET" && body && typeof body === "object" && !Array.isArray(body)) {
      const st = (body as Record<string, unknown>).settings as Record<string, unknown> | undefined;
      for (const k of ["cafe24_url", "naver_url"]) { const v = st?.[k]; if (v && !/^https:\/\//i.test(String(v))) return json({ error: "바로가기 주소는 https:// 로 시작해야 해요" }, 400); }
    }

    // 발송예정일 업데이트 › 직접 매칭(2026-12-31) — 추가는 한 줄씩·정해진 칸만(누가 짝지었는지는 서버가 적음), 고치기는 없음(풀고 다시), 풀기는 번호 하나씩
    if (table === "shipeta_matches" && m !== "GET") {
      if (m === "PATCH") return json({ error: "매칭은 고칠 수 없어요 — 풀고 다시 매칭해 주세요" }, 403);
      if (m === "POST") {
        if (qsAll.toString() !== "" || /merge-duplicates|resolution/i.test(String(prefer ?? ""))) return json({ error: "허용되지 않은 요청" }, 400);
        if (Array.isArray(body) || !body || typeof body !== "object") return json({ error: "매칭은 한 줄씩만 보낼 수 있어요" }, 400);
        const src = body as Record<string, unknown>;
        const txt = (v: unknown) => (typeof v === "string" && v.length >= 1 && v.length <= 300 ? v : null);
        // 옵션 = 나눈 값의 JSON 배열 글자(예: ["블랙","M"]) 또는 null(상품명 매칭). 모양이 다르면 undefined
        const optOf = (v: unknown): string | null | undefined => {
          if (v === null || v === undefined) return null;
          if (typeof v !== "string" || v.length > 600) return undefined;
          try { const a = JSON.parse(v); return Array.isArray(a) && a.length <= 20 && a.every((x) => typeof x === "string") ? JSON.stringify(a) : undefined; } catch { return undefined; }
        };
        const hn = txt(src.h_name), cn = txt(src.c_name), ho = optOf(src.h_opt), co = optOf(src.c_opt);
        if (!hn || !cn || ho === undefined || co === undefined || (ho === null) !== (co === null)) return json({ error: "매칭 내용이 올바르지 않아요" }, 400);
        body = { h_name: hn, h_opt: ho, c_name: cn, c_opt: co, by_id: me.id, by_name: String(me.name ?? "").slice(0, 60) };
      }
      if (m === "DELETE") {
        const keys = [...qsAll.keys()];
        if (keys.length !== 1 || keys[0] !== "id" || !/^eq\.\d{1,12}$/.test(qsAll.get("id") ?? "")) return json({ error: "매칭은 번호 하나씩만 풀 수 있어요" }, 400);
      }
    }
    if (table === "rscan_actions" && m !== "GET") return json({ error: "처리 기록은 수정할 수 없습니다" }, 403);   // 감사 기록 — 읽기 전용
    if (table === "push_diag") {   // 진단 기록 — 직원은 추가만(본인 명의), 읽기·수정·삭제는 관리자만
      if (m !== "POST" && me.role !== "admin") return json({ error: "관리자만 볼 수 있습니다" }, 403);
      if (m === "PATCH") return json({ error: "진단 기록은 수정할 수 없습니다" }, 403);
      if (m === "POST") {   // 한 번에 한 줄, 정해진 칸만, 글자 길이 제한 (보안 점검 2026-11-13)
        if (Array.isArray(body) || !body || typeof body !== "object") return json({ error: "진단 기록은 한 줄씩만 보낼 수 있습니다" }, 400);
        const src = body as Record<string, unknown>;
        const TXT: Record<string, number> = { step: 40, err_name: 60, err_msg: 300, perm_before: 20, perm_after: 20, method: 20, ua: 300 };
        for (const k of Object.keys(src)) if (!(k in TXT) && k !== "ok" && k !== "standalone") return json({ error: `알 수 없는 칸: ${k}` }, 400);
        const row: Record<string, unknown> = { user_id: me.id, ok: src.ok === true, standalone: src.standalone === true };
        for (const [k, n] of Object.entries(TXT)) row[k] = src[k] == null ? null : String(src[k]).slice(0, n);
        body = row;
      }
    }
    // 주문 점검의 소진 후 품절·최소 주문 수량·각각/통합(2026-12-02 사용자 요청) — 누가 마지막으로 적었는지는 서버가 기록한다:
    // 화면이 보낸 날짜·이름 칸은 버리고 updated_by 를 로그인 계정 이름으로 덮어쓴다 → DB 트리거(migrations/0098)가 값이 바뀐 칸에만 날짜·이름을 찍는다. 지우기는 관리자만
    if (table === "made_item_flags" && m !== "GET") {
      if (m === "DELETE" && me.role !== "admin") return json({ error: "기록은 관리자만 지울 수 있습니다" }, 403);
      if (m !== "DELETE") {
        if (!body || typeof body !== "object") return json({ error: "잘못된 요청" }, 400);
        for (const r of (Array.isArray(body) ? body : [body]) as Record<string, unknown>[]) {
          if (!r || typeof r !== "object") return json({ error: "잘못된 요청" }, 400);
          for (const k of ["eol_at", "eol_by", "moq_at", "moq_by", "mode_at", "mode_by", "updated_at"]) delete r[k];
          r.updated_by = String(me.name ?? "").slice(0, 60);
        }
      }
    }
    if (table === "stable_apply_log" || table === "soldout_fix_log") {   // 반영·변경 기록 — 추가만 가능, 처리자 이름은 로그인 계정으로 서버가 덮어쓴다
      if (m !== "GET" && m !== "POST") return json({ error: "반영 기록은 수정·삭제할 수 없습니다" }, 403);
      if (m === "POST") for (const r of (Array.isArray(body) ? body : [body]) as Record<string, unknown>[]) { r.by_id = me.id; r.by_name = me.name; delete r.id; delete r.created_at; }
    }
    // ── 직원 구매요청 커스텀 규칙 (2026-08-31 사용자 지정) ──
    // 등록(POST)은 전원(본인 명의 강제) · 상태/입금/확인 변경은 admin 또는 구매 담당자(purchase_managers)만 ·
    // 일반 직원의 PATCH는 본인 행 + 내용 필드만 · DELETE는 본인 행만(admin은 전체) · 담당자 목록 쓰기는 admin만.
    if ((table === "purchase_managers" || table === "ad_dashboard_users" || table === "rscan_settings") && m !== "GET" && me.role !== "admin") {
      return json({ error: "담당자 지정은 관리자만 가능합니다" }, 403);
    }
    if (table === "purchase_requests") {
      const qs = new URLSearchParams(p.split("?")[1] ?? "");
      if (m === "POST") {
        const rows = Array.isArray(body) ? body : [body];
        if (rows.some((r) => String((r as Record<string, unknown>)?.requester_id) !== me.id)) {
          return json({ error: "본인 명의로만 등록할 수 있습니다" }, 400);
        }
        // 담당자(requester_name)는 로그인 계정 이름으로 서버가 덮어쓴다 — 클라이언트가 바꿀 수 없음 (2026-09-10 사용자 요청: 담당자/주문자 분리,
        // 주문자 orderer_name은 알바 등 타인 이름 입력 가능, 비우면 담당자 이름)
        // 등록은 새 줄 추가만 — 덮어쓰기(upsert) 금지, 상태·입금 확정 같은 담당자 칸과 번호·시각은 서버 기본값으로(보안 점검 2026-12-21:
        //   예전엔 등록 요청에 id·status·paid 를 실어 남의 줄을 덮어쓰거나 처음부터 '입금 확정'으로 넣을 수 있었다)
        if (qsAll.has("on_conflict") || /merge-duplicates/i.test(String(prefer ?? ""))) return json({ error: "허용되지 않은 요청" }, 400);
        for (const r of rows as Record<string, unknown>[]) {
          for (const k of ["id", "status", "paid", "confirmed_by", "confirmed_at", "created_at"]) delete r[k];
          r.requester_name = me.name;
          const on = String(r.orderer_name ?? "").trim().slice(0, 40);
          r.orderer_name = on || me.name;
        }
      }
      if (m === "PATCH" || m === "DELETE") {
        let isMgr = me.role === "admin";
        if (!isMgr) {
          const mres = await fetch(`${SB_URL}/rest/v1/purchase_managers?user_id=eq.${encodeURIComponent(me.id)}&select=user_id`, {
            headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` },
          });
          isMgr = mres.ok && ((await mres.json()) as unknown[]).length > 0;
        }
        if (m === "DELETE" && me.role !== "admin" && qs.get("requester_id") !== `eq.${me.id}`) {
          return json({ error: "본인 요청만 삭제할 수 있습니다" }, 403);
        }
        if (m === "PATCH" && !isMgr) {
          if (qs.get("requester_id") !== `eq.${me.id}`) return json({ error: "본인 요청만 수정할 수 있습니다" }, 403);
          // paid_req = 직원의 '입금완료/확인요청' 표기 (2026-08-31 사용자 요청) — 본인 행에서만, 확정(paid)은 여전히 담당자만
          const allowed = new Set(["req_date", "vendor", "item_name", "option_txt", "qty", "price", "paid_req", "paid_req_by", "updated_at"]);
          const bad = Object.keys((body ?? {}) as Record<string, unknown>).filter((k) => !allowed.has(k));
          if (bad.length) return json({ error: "상태·입금 확정 변경은 담당자만 가능합니다" }, 403);
        }
      }
    }

    const authorField = AUTHOR_FIELDS[table];
    if (authorField) {
      // 관리자는 공유 회의 기록(ad_meeting_notes)을 남의 것도 수정 가능 (2026-08-28 사용자 지정 — PATCH만, 삭제·공유토글은 계속 본인만)
      const adminNoteEdit = table === "ad_meeting_notes" && m === "PATCH" && me.role === "admin";
      if ((m === "PATCH" || m === "DELETE") && !adminNoteEdit) {
        const qs = new URLSearchParams(p.split("?")[1] ?? "");
        if (qs.get(authorField) !== `eq.${me.id}`) return json({ error: "본인 것만 수정·삭제할 수 있습니다" }, 403);
      }
      if (m === "POST" && body && String((body as Record<string, unknown>)[authorField]) !== me.id) {
        return json({ error: "작성자 정보가 올바르지 않습니다" }, 400);
      }
      // 작성자 테이블은 upsert 금지 — on_conflict로 남의 행을 덮어쓰는 우회 차단 (보안 점검 2026-09-22)
      if (m === "POST" && (qsAll.has("on_conflict") || /merge-duplicates/i.test(String(prefer ?? "")))) return json({ error: "허용되지 않은 요청" }, 400);
    }

    const headers: Record<string, string> = {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      "Content-Type": "application/json",
    };
    if (prefer) headers["Prefer"] = String(prefer);
    // 검사한 조건을 다시 적어서 보낸다(받은 글자를 그대로 넘기지 않음) — 위에서 본 것과 DB API가 읽는 것이 늘 같도록(보안 점검 2026-12-02)
    const fwdQs = qsAll.toString();
    const upstream = await fetch(`${SB_URL}/rest/v1/${table}${fwdQs ? "?" + fwdQs : ""}`, {
      method: m,
      headers,
      body: m === "GET" ? undefined : (body !== undefined ? JSON.stringify(body) : undefined),
    });
    const text = await upstream.text();
    if (upstream.status === 204 || !text) {
      return new Response(null, { status: upstream.status === 204 ? 204 : upstream.status, headers: CORS_HEADERS });
    }
    return new Response(text, {
      status: upstream.status,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
