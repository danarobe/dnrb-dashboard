// ═══════════════════════════════════════════════
// Meta(페이스북·인스타그램) 광고관리자 연동 함수 — 관리자 전용
//   GET ?action=summary&start_date&end_date → 기간 광고비·구매전환값·구매수·meta ROAS
//   GET ?action=topads&start_date&end_date  → 지출 상위 10개 소재 (광고명/지출/구매당비용/구매수/전환값/ROAS/빈도)
//   GET ?action=dateads&start_date&end_date → 광고명 YYMMDD가 기간 내인 활성 광고 (사내 등록일 규칙)
//   GET ?action=activeads                    → 활성 광고 전체 + 시작~어제 누적 성과 (판매 성과 ON 광고 열)
//   GET ?action=adstats&ad_id=...           → 소재 기간별 지출·ROAS (오늘/어제/최근3일/최근7일/이전7일/최근14일/최근30일)
//   GET ?action=preview&ad_id=...           → 소재 미리보기(iframe HTML) + 썸네일
//   GET ?action=hierarchy&preset=...        → 광고관리자 메뉴: 캠페인/세트/광고 전체 현황 (60초 캐시)
//   GET ?action=testads                      → 테스트 소재: 세트명에 test(대소문자 무시) 포함 광고 전체 + 등록 이후 누적 성과
//
// 필요 secrets: META_ACCESS_TOKEN (비즈니스 설정 > 시스템 사용자 토큰, ads_read 권한),
//               META_AD_ACCOUNT_ID (act_ 제외 숫자만 또는 act_숫자)
// ═══════════════════════════════════════════════
import { cacheGet, cacheSet, handleOptions, json, verifyAuthToken, safeEqual } from "../_shared/util.ts";

const GRAPH = "https://graph.facebook.com/v23.0";

function creds(): { token: string; account: string } | null {
  const token = Deno.env.get("META_ACCESS_TOKEN") ?? "";
  let account = Deno.env.get("META_AD_ACCOUNT_ID") ?? "";
  if (!token || !account) return null;
  if (!account.startsWith("act_")) account = "act_" + account;
  return { token, account };
}

async function graphGet(path: string, params: Record<string, string>, token: string): Promise<Record<string, unknown>> {
  const qs = new URLSearchParams({ ...params, access_token: token });
  const res = await fetch(`${GRAPH}/${path}?${qs}`);
  const body = await res.json();
  if (!res.ok) {
    const msg = (body?.error?.message ?? JSON.stringify(body)).slice(0, 300);
    throw new Error(`Meta API ${res.status}: ${msg}`);
  }
  return body;
}

// paging.next를 따라 전부 수집 — Meta의 limit 500 한도(잘림 사고 전력)를 페이지네이션으로 우회.
// maxPages는 폭주 방지 상한 (500×8=4,000행이면 이 계정 규모에 충분).
async function graphGetAll(
  path: string,
  params: Record<string, string>,
  token: string,
  maxPages = 8,
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  let body = await graphGet(path, params, token);
  for (let i = 0; i < maxPages; i++) {
    rows.push(...((body.data ?? []) as Record<string, unknown>[]));
    const next = (body.paging as Record<string, unknown> | undefined)?.next as string | undefined;
    if (!next) break;
    const res = await fetch(next);
    const nb = await res.json();
    if (!res.ok) break;
    body = nb;
  }
  return rows;
}

const num = (v: unknown) => {
  const n = parseFloat(String(v ?? "0"));
  return isFinite(n) ? n : 0;
};

// 광고계정 시간대(한국) 기준 오늘 — Meta의 date_preset도 계정 시간대로 계산되므로 UTC를 쓰면 하루 어긋난다
function seoulToday(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(new Date());
}

// YYYY-MM-DD ± 일수 (UTC 정오 기준이라 서머타임·경계 영향 없음)
function addDays(ymd: string, d: number): string {
  const t = new Date(`${ymd}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + d);
  return t.toISOString().slice(0, 10);
}

// actions/action_values 배열에서 구매 항목 추출 (픽셀 설정에 따라 purchase 또는 omni_purchase)
function pickPurchase(arr: unknown): number {
  const list = (arr ?? []) as { action_type?: string; value?: unknown }[];
  for (const t of ["omni_purchase", "purchase", "offsite_conversion.fb_pixel_purchase"]) {
    const hit = list.find((a) => a.action_type === t);
    if (hit) return num(hit.value);
  }
  return 0;
}

// 인사이트 행 → 표준 광고 행 (topads·dateads 공용)
function mapAdRow(r: Record<string, unknown>) {
  const spend = num(r.spend);
  const purchases = pickPurchase(r.actions);
  const purchaseValue = pickPurchase(r.action_values);
  const roasArr = (r.purchase_roas ?? []) as { value?: unknown }[];
  return {
    ad_id: String(r.ad_id ?? ""),
    ad_name: String(r.ad_name ?? ""),
    spend,
    cost_per_purchase: pickPurchase(r.cost_per_action_type) || (purchases > 0 ? spend / purchases : 0),
    purchases,
    purchase_value: purchaseValue,
    roas: roasArr.length ? num(roasArr[0].value) : (spend > 0 ? purchaseValue / spend : 0),
    frequency: num(r.frequency),
  };
}

Deno.serve(async (req) => {
  const opt = handleOptions(req);
  if (opt) return opt;

  const url = new URL(req.url);
  const action = url.searchParams.get("action") ?? "summary";

  // ── 서버 간 연동 syncexport (2026-08-28) — 상품관리 시스템(newproduct-manager)이 읽어가는 창구 ──
  // 사용자 토큰 대신 NPM_SYNC_SECRET(secret) 헤더로 인증. 이 액션만, 읽기 전용:
  // 테스트 세트(이름 test)의 광고 전체 + ad_test_state 판정(verdict)·숨김을 합쳐서 반환.
  // 상품관리는 이걸로 ①업로드완료→광고테스트 자동 진입 ②우수/OFF/애매 평가 자동 반영을 한다.
  if (action === "syncexport") {
    const secret = Deno.env.get("NPM_SYNC_SECRET") ?? "";
    if (!secret || !safeEqual(req.headers.get("x-sync-secret") ?? "", secret)) return json({ error: "접근 권한이 없습니다" }, 403);
    const c2 = creds();
    if (!c2) return json({ error: "not_connected" }, 200);
    try {
      const cacheKey = `meta:syncexport:${seoulToday()}`;
      const hit = await cacheGet(cacheKey, 60 * 1000);
      if (hit) return json(hit);

      const allSets = await graphGetAll(`${c2.account}/adsets`, { fields: "id,name", limit: "500" }, c2.token);
      const testSets = allSets.filter((r) => /test/i.test(String(r.name ?? "")));
      const setName = new Map(testSets.map((r) => [String(r.id), String(r.name ?? "")]));
      const setIds = [...setName.keys()];   // 200개 상한 제거(2026-09-15) — 100개씩 나눠 전부 (testads와 동일)

      const adRows: Record<string, unknown>[] = [];
      for (let i = 0; i < setIds.length; i += 100) {
        const adsetFilter = JSON.stringify([{ field: "adset.id", operator: "IN", value: setIds.slice(i, i + 100) }]);
        adRows.push(...await graphGetAll(`${c2.account}/ads`, {
          fields: "id,name,status,effective_status,created_time,adset_id",
          filtering: adsetFilter,
          limit: "500",
        }, c2.token));
      }

      // ad_test_state 판정 합치기 (service_role 직접 조회 — RLS 통과)
      const stRes = await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/ad_test_state?select=ad_id,verdict,hidden`, {
        headers: {
          apikey: (Deno.env.get("SB_SERVICE_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"))!,
          Authorization: `Bearer ${(Deno.env.get("SB_SERVICE_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"))!}`,
        },
      });
      const stRows = stRes.ok ? (await stRes.json()) as { ad_id: string; verdict: string | null; hidden: boolean }[] : [];
      const st = new Map(stRows.map((r) => [r.ad_id, r]));
      const regDate = (ct: string) => {
        const d = new Date(ct);
        return isNaN(d.getTime()) ? "" : new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(d);
      };
      const body = {
        fetched_at: new Date().toISOString(),
        truncated: setName.size > setIds.length,
        ads: adRows.map((a) => {
          const id = String(a.id ?? "");
          const meta = st.get(id);
          return {
            id,
            name: String(a.name ?? ""),
            adset_id: String(a.adset_id ?? ""),
            adset_name: setName.get(String(a.adset_id ?? "")) ?? "",
            status: String(a.status ?? ""),
            effective_status: String(a.effective_status ?? ""),
            reg_date: regDate(String(a.created_time ?? "")),
            verdict: meta?.verdict ?? null,
            hidden: !!meta?.hidden,
          };
        }),
      };
      await cacheSet(cacheKey, body);
      return json(body);
    } catch (e) {
      return json({ error: String((e as Error)?.message ?? e) }, 500);
    }
  }

  // 관리자 + MD(staff) 허용 — MD는 UI에서 광고비·전환값·총매출 블러 (CS는 차단)
  // 매출 분석 에이전트(sales-agent)는 AGENT_SECRET으로 admin 권한 호출 (2026-09-10) — summary만 쓴다
  const agentSecret = Deno.env.get("AGENT_SECRET") ?? "";
  const viaAgent = !!agentSecret && safeEqual(req.headers.get("x-agent-secret") ?? "", agentSecret);
  const authed = viaAgent ? { id: "sales-agent", name: "매출 분석 에이전트", role: "admin", exp: 0 } : await verifyAuthToken(req);
  if (!authed || !["admin", "staff"].includes(authed.role)) return json({ error: "접근 권한이 없습니다" }, 403);

  const c = creds();
  if (!c) return json({ error: "not_connected", message: "Meta 연동이 설정되지 않았습니다 (META_ACCESS_TOKEN / META_AD_ACCOUNT_ID)" }, 200);

  // 광고관리자(#admgr) 메뉴 전용 액션은 관리자만 (2026-08-26 사용자 지정 — 대표 3인 = admin 전원).
  // 단 **testads(테스트 소재)·offsets(기존광고 중 OFF)·creatives(베스트소재)는 MD·마케터도 허용**
  // (testads 2026-08-27, offsets·creatives 2026-08-28 사용자 지정). hierarchy/budgethistory/hourlystats는 계속 admin 전용.
  if (["hierarchy", "budgethistory", "hourlystats"].includes(action) && authed.role !== "admin") {
    return json({ error: "접근 권한이 없습니다" }, 403);
  }

  try {
    // ── 계정 일별 합계 (2026-12-04 대표 — "Meta ROAS는 2일이 지나도 집계가 늘어서 그래프는 매번 새로 읽어 그려야"):
    //   에이전트 앱 광고 운영 보고서의 '전체 흐름' 그래프가 열 때마다 부름. 호출 1번(time_increment=1), 최대 31일, 10분 저장. 읽기 전용
    if (action === "daily_totals") {
      const s = url.searchParams.get("start_date") ?? "", e = url.searchParams.get("end_date") ?? "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e) || s > e) return json({ error: "start_date, end_date 필수 (YYYY-MM-DD)" }, 400);
      const ps = Date.parse(`${s}T00:00:00Z`), pe = Date.parse(`${e}T00:00:00Z`);   // 보안 검토: 없는 날짜(2026-13-45)는 NaN이라 기간 검사를 지나므로 되돌려 확인
      if (!Number.isFinite(ps) || !Number.isFinite(pe) || new Date(ps).toISOString().slice(0, 10) !== s || new Date(pe).toISOString().slice(0, 10) !== e) return json({ error: "올바른 날짜가 아니에요" }, 400);
      if ((pe - ps) / 86400000 > 31) return json({ error: "기간은 31일까지" }, 400);
      const cacheKey = `meta:daily_totals:${s}:${e}`;
      const hit = await cacheGet(cacheKey, 10 * 60 * 1000);
      if (hit) return json(hit);
      const body = await graphGet(`${c.account}/insights`, {
        time_range: JSON.stringify({ since: s, until: e }), time_increment: "1", limit: "100",
        fields: "date_start,spend,actions,action_values",
      }, c.token);
      const days = ((body.data ?? []) as Record<string, unknown>[]).map((r) => ({
        date: String(r.date_start ?? "").slice(0, 10), spend: num(r.spend), purchases: pickPurchase(r.actions), purchase_value: pickPurchase(r.action_values),
      })).filter((r) => r.date);
      const out = { period: { start: s, end: e }, days, read_at: new Date().toISOString() };
      await cacheSet(cacheKey, out);
      return json(out);
    }

    if (action === "summary" || action === "topads") {
      const s = url.searchParams.get("start_date");
      const e = url.searchParams.get("end_date");
      if (!s || !e) return json({ error: "start_date, end_date 필수 (YYYY-MM-DD)" }, 400);
      const timeRange = JSON.stringify({ since: s, until: e });

      if (action === "summary") {
        const body = await graphGet(`${c.account}/insights`, {
          time_range: timeRange,
          fields: "spend,actions,action_values,purchase_roas",
        }, c.token);
        const row = ((body.data ?? []) as Record<string, unknown>[])[0] ?? {};
        const spend = num(row.spend);
        const purchases = pickPurchase(row.actions);
        const purchaseValue = pickPurchase(row.action_values);
        const roasArr = (row.purchase_roas ?? []) as { value?: unknown }[];
        const metaRoas = roasArr.length ? num(roasArr[0].value) : (spend > 0 ? purchaseValue / spend : 0);
        return json({ period: { start: s, end: e }, spend, purchases, purchase_value: purchaseValue, meta_roas: metaRoas });
      }

      // topads — 소재(광고) 단위, 지출 내림차순 상위 30
      const body = await graphGet(`${c.account}/insights`, {
        time_range: timeRange,
        level: "ad",
        fields: "ad_id,ad_name,spend,actions,action_values,purchase_roas,frequency,cost_per_action_type",
        sort: "spend_descending",
        limit: "30",
      }, c.token);
      const ads = ((body.data ?? []) as Record<string, unknown>[]).map(mapAdRow);
      return json({ period: { start: s, end: e }, ads });
    }

    // 활성 광고 전체 + '광고 시작~어제' 누적 성과 — 판매 성과의 'ON 광고' 열용.
    // 호출 2번으로 끝낸다: ① 활성 광고 이름 목록(지출 0인 것 포함) ② 어제까지 누적 인사이트.
    // 상품별로 따로 묻지 않는다(상품 300개 × 호출 = 재앙). 매칭은 브라우저가 한다.
    // ── 광고 카드 (2026-09-12, 상품 전략 에이전트): 광고 id 목록 → 세트·소재(썸네일·문구·영상 여부)·기간 성과(지출·구매·ROAS·CTR·빈도) ──
    //   GET ?action=adcards&ad_ids=1,2,3&start_date&end_date  (최대 60개)
    if (action === "adcards") {
      const ids = (url.searchParams.get("ad_ids") ?? "").split(",").map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).slice(0, 60);
      const s = url.searchParams.get("start_date"), e = url.searchParams.get("end_date");
      if (!ids.length || !s || !e) return json({ error: "ad_ids, start_date, end_date 필수" }, 400);
      const cacheKey = `meta:adcards2:${s}~${e}:${[...ids].sort().join(",")}`;
      const hit = await cacheGet(cacheKey, 10 * 60 * 1000);
      if (hit) return json(hit);
      const idFilter = JSON.stringify([{ field: "ad.id", operator: "IN", value: ids }]);
      let meta: Record<string, unknown>[] = [];
      try {
        meta = await graphGetAll(`${c.account}/ads`, {
          filtering: JSON.stringify([{ field: "id", operator: "IN", value: ids }]), limit: "100",
          fields: "id,name,adset{id,name},campaign{name},effective_status,created_time,creative.thumbnail_width(320).thumbnail_height(320){thumbnail_url,image_url,object_type,video_id,body,title}",   // 320px — 에이전트가 base64로 첨부하므로 작게(600px는 함수 자원 한도 초과 사례)
        }, c.token);
      } catch {
        meta = await graphGetAll(`${c.account}/ads`, {
          filtering: JSON.stringify([{ field: "id", operator: "IN", value: ids }]), limit: "100",
          fields: "id,name,adset{id,name},campaign{name},effective_status,created_time,creative{thumbnail_url,image_url,object_type,video_id,body,title}",
        }, c.token);
      }
      const ins = await graphGetAll(`${c.account}/insights`, {
        time_range: JSON.stringify({ since: s, until: e }), level: "ad", filtering: idFilter, limit: "100",
        fields: "ad_id,spend,impressions,clicks,ctr,actions,action_values,purchase_roas,frequency,cost_per_action_type",
      }, c.token);
      const perf = new Map(ins.map((r) => [String(r.ad_id ?? ""), { ...mapAdRow(r), impressions: num(r.impressions), clicks: num(r.clicks), ctr: num(r.ctr) }]));
      const body = {
        period: { start: s, end: e },
        ads: meta.map((a) => {
          const cr = (a.creative ?? {}) as Record<string, unknown>;
          const set = (a.adset ?? {}) as Record<string, unknown>, camp = (a.campaign ?? {}) as Record<string, unknown>;
          const p = perf.get(String(a.id ?? "")) ?? null;
          return {
            ad_id: String(a.id ?? ""), name: String(a.name ?? ""), adset_id: String(set.id ?? ""), adset_name: String(set.name ?? ""), campaign_name: String(camp.name ?? ""),
            effective_status: String(a.effective_status ?? ""), created_time: String(a.created_time ?? "").slice(0, 10),
            is_video: !!cr.video_id || String(cr.object_type ?? "") === "VIDEO",
            thumb: String(cr.thumbnail_url ?? ""), image: String(cr.image_url ?? ""),
            body: String(cr.body ?? "").slice(0, 300), title: String(cr.title ?? "").slice(0, 120),
            period: p,
          };
        }),
      };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    // ── 광고별 기간 성과 + 클릭·노출 (2026-09-18, 광고 소재 담당): 어떤 소재 유형이 CTR·CPC·구매당 비용이 좋은지 근거용 ──
    //   GET ?action=adperf[&days=30] → { period, ads:[{ad_id, ad_name, spend, impressions, clicks, ctr, cpc, purchases, purchase_value, roas, cost_per_purchase}] }
    //   지출이 있었던 광고 전부(꺼진 것 포함 — 실패한 훅도 근거다). 30일이 거부되면 14일로 재시도. 30분 캐시.
    if (action === "adperf") {
      const yesterday = addDays(seoulToday(), -1);
      const days = Math.max(7, Math.min(60, Number(url.searchParams.get("days") ?? 30)));
      const cacheKey = `meta:adperf:${days}:${yesterday}`;
      const hit = await cacheGet(cacheKey, 30 * 60 * 1000);
      if (hit) return json(hit);
      const fetchRange = (d: number) => graphGetAll(`${c.account}/insights`, {
        time_range: JSON.stringify({ since: addDays(yesterday, -(d - 1)), until: yesterday }), level: "ad",
        fields: "ad_id,ad_name,spend,impressions,inline_link_clicks,clicks,actions,action_values,purchase_roas,cost_per_action_type",
        sort: "spend_descending", limit: "250",
      }, c.token, 6);
      let used = days, rowsRaw: Record<string, unknown>[];
      try { rowsRaw = await fetchRange(days); } catch { used = 14; rowsRaw = await fetchRange(14); }
      const ads = rowsRaw.map((r) => {
        const m = mapAdRow(r);
        const imp = num(r.impressions), clk = num(r.inline_link_clicks) || num(r.clicks);
        return { ad_id: m.ad_id, ad_name: m.ad_name.normalize("NFC"), spend: Math.round(m.spend), impressions: imp, clicks: clk,
          ctr: imp > 0 ? Math.round(clk / imp * 10000) / 100 : 0, cpc: clk > 0 ? Math.round(m.spend / clk) : 0,
          purchases: m.purchases, purchase_value: Math.round(m.purchase_value), roas: Math.round(m.roas * 100) / 100, cost_per_purchase: Math.round(m.cost_per_purchase) };
      }).filter((a) => a.spend > 0);
      const body = { period: { start: addDays(yesterday, -(used - 1)), end: yesterday, days: used }, count: ads.length, ads };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    // 꺼진 광고 목록 (2026-10-27, 광고 운영 담당 '다시 켜기' 판단용): effective_status가 PAUSED·ADSET_PAUSED·CAMPAIGN_PAUSED이고 최근 90일 안에 바뀐 광고.
    //   이름·상태·마지막 변경일만 — 성과는 담당자가 adcards로 따로 받는다. 10분 캐시.
    // 소재별 일별 성과 (2026-10-28, 광고 운영 담당 자체 발행용): 기간 안에 지출이 있던 광고 전부의 날짜별 지출·클릭·노출·빈도·구매·구매액.
    //   계정 일별 합(지출·ROAS·CPC·CPA)과 소재별 흐름(치고 올라오는·하락·테스트 n일차)을 한 번에 만든다. 14일 × ~200개 ≈ 3,000행(500행 × 최대 12쪽). 10분 캐시.
    if (action === "addaily") {
      const s = url.searchParams.get("start_date") ?? "", e = url.searchParams.get("end_date") ?? "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e)) return json({ error: "start_date, end_date 필수 (YYYY-MM-DD)" }, 400);
      const cacheKey = `meta:addaily:${s}:${e}`;
      const hit = url.searchParams.get("nocache") ? null : await cacheGet(cacheKey, 10 * 60 * 1000);
      if (hit) return json(hit);
      // ⚠ 2026-10-28 실사례: graphGetAll은 중간 페이지가 503이면 조용히 멈춰 **앞쪽 날짜만 든 반쪽 자료**를 돌려주고 그게 10분 캐시에 남아
      //   광고 운영 보고서가 "어제 지출 0원"으로 나갔다. → 페이지마다 3회 재시도(2·4초), 끝내 실패하면 오류(반쪽 자료를 내보내지 않음)·캐시 안 함.
      const rows: Record<string, unknown>[] = [];
      let cur = await graphGet(`${c.account}/insights`, {
        time_range: JSON.stringify({ since: s, until: e }), time_increment: "1", level: "ad", limit: "500",
        fields: "date_start,ad_id,ad_name,adset_id,adset_name,campaign_name,spend,impressions,clicks,frequency,actions,action_values",
      }, c.token).catch((err) => { throw new Error(`소재 일별 성과: ${(err as Error).message}`); });
      for (let page = 0; page < 12; page++) {
        rows.push(...((cur.data ?? []) as Record<string, unknown>[]));
        const next = (cur.paging as Record<string, unknown> | undefined)?.next as string | undefined;
        if (!next) break;
        if (page === 11) throw new Error("소재 일별 성과: 12쪽을 넘어 잘림 — 기간을 줄이세요");
        let nb: Record<string, unknown> | null = null, lastErr = "";
        for (let tries = 0; tries < 3 && !nb; tries++) {
          if (tries) await new Promise((r) => setTimeout(r, tries * 2000));
          // 오류 문구에 주소·토큰이 섞이지 않게: 상태 코드와 Meta 메시지만(access_token은 지움)
          try { const res = await fetch(next); const j = await res.json(); if (res.ok) nb = j; else lastErr = `HTTP ${res.status} ${String(j?.error?.message ?? "").replace(/access_token=[^&\s)]+/g, "access_token=***").slice(0, 120)}`; } catch (err) { lastErr = err instanceof TypeError ? "network error" : "request failed"; }
        }
        if (!nb) throw new Error(`소재 일별 성과: ${page + 2}쪽에서 실패(${lastErr}) — 반쪽 자료는 내보내지 않음`);
        cur = nb;
      }
      const out = rows.map((r) => ({
        date: String(r.date_start ?? "").slice(0, 10), ad_id: String(r.ad_id ?? ""), ad_name: String(r.ad_name ?? ""), adset_id: String(r.adset_id ?? ""), adset_name: String(r.adset_name ?? ""), campaign_name: String(r.campaign_name ?? ""),
        spend: num(r.spend), impressions: num(r.impressions), clicks: num(r.clicks), frequency: num(r.frequency), purchases: pickPurchase(r.actions), purchase_value: pickPurchase(r.action_values),
      })).filter((r) => r.date && (r.spend > 0 || r.purchases > 0));
      const body = { period: { start: s, end: e }, rows: out.length, truncated: false, items: out };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    // ── 광고별 '실제로 돈 날' 수 (2026-11-11, 에이전트 앱 '오늘 할 일' 광고 착수 카드 — 사용자 "5일 이상 ON됐던 광고가 몇 개인지 봐야 새로 만들지 기존 소재를 켤지 판단") ──
    //   GET ?action=adhistory&ad_ids=1,2,3(최대 60)&start_date&end_date → 광고마다 지출이 있던 날 수·첫날·마지막 날·합계 지출·구매·구매액.
    //   읽기 전용. 페이지마다 3회 재시도, 끝내 실패하면 오류(반쪽 자료를 내보내지 않음 — addaily와 같은 이유). 30분 캐시.
    if (action === "adhistory") {
      const ids = (url.searchParams.get("ad_ids") ?? "").split(",").map((x) => x.trim()).filter((x) => /^\d+$/.test(x)).slice(0, 60);
      const s = url.searchParams.get("start_date") ?? "", e = url.searchParams.get("end_date") ?? "";
      if (!ids.length || !/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e) || s > e) return json({ error: "ad_ids, start_date, end_date 필수" }, 400);
      const cacheKey = `meta:adhistory:${s}~${e}:${[...ids].sort().join(",")}`;
      const hit = await cacheGet(cacheKey, 30 * 60 * 1000);
      if (hit) return json(hit);
      const rows: Record<string, unknown>[] = [];
      let cur = await graphGet(`${c.account}/insights`, {
        time_range: JSON.stringify({ since: s, until: e }), time_increment: "1", level: "ad", limit: "500",
        filtering: JSON.stringify([{ field: "ad.id", operator: "IN", value: ids }]),
        fields: "date_start,ad_id,spend,actions,action_values",
      }, c.token).catch((err) => { throw new Error(`광고 이력: ${(err as Error).message}`); });
      for (let page = 0; page < 20; page++) {
        rows.push(...((cur.data ?? []) as Record<string, unknown>[]));
        const next = (cur.paging as Record<string, unknown> | undefined)?.next as string | undefined;
        if (!next) break;
        if (page === 19) throw new Error("광고 이력: 20쪽을 넘어 잘림 — 광고 수를 줄이세요");
        let nb: Record<string, unknown> | null = null, lastErr = "";
        for (let tries = 0; tries < 3 && !nb; tries++) {
          if (tries) await new Promise((r) => setTimeout(r, tries * 2000));
          try { const res = await fetch(next); const j = await res.json(); if (res.ok) nb = j; else lastErr = `HTTP ${res.status} ${String(j?.error?.message ?? "").replace(/access_token=[^&\s)]+/g, "access_token=***").slice(0, 120)}`; } catch (err) { lastErr = err instanceof TypeError ? "network error" : "request failed"; }
        }
        if (!nb) throw new Error(`광고 이력: ${page + 2}쪽에서 실패(${lastErr}) — 반쪽 자료는 내보내지 않음`);
        cur = nb;
      }
      const agg = new Map<string, { ad_id: string; days: number; first: string; last: string; spend: number; purchases: number; purchase_value: number }>();
      for (const r of rows) {
        const id = String(r.ad_id ?? ""), d = String(r.date_start ?? "").slice(0, 10), sp = num(r.spend);
        if (!id || !d || sp <= 0) continue;
        const a = agg.get(id) ?? { ad_id: id, days: 0, first: d, last: d, spend: 0, purchases: 0, purchase_value: 0 };
        a.days++; if (d < a.first) a.first = d; if (d > a.last) a.last = d;
        a.spend += sp; a.purchases += pickPurchase(r.actions); a.purchase_value += pickPurchase(r.action_values);
        agg.set(id, a);
      }
      const body = { period: { start: s, end: e }, ads: [...agg.values()].map((a) => ({ ...a, spend: Math.round(a.spend), purchase_value: Math.round(a.purchase_value) })) };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    if (action === "pausedads") {
      const cacheKey = `meta:pausedads:${seoulToday()}`;
      const hit = await cacheGet(cacheKey, 10 * 60 * 1000);
      if (hit) return json(hit);
      const since = Math.floor((Date.now() - 90 * 86400_000) / 1000);
      const rows = await graphGetAll(`${c.account}/ads`, {
        fields: "id,name,effective_status,updated_time,adset{name}",
        filtering: JSON.stringify([{ field: "effective_status", operator: "IN", value: ["PAUSED", "ADSET_PAUSED", "CAMPAIGN_PAUSED"] }, { field: "updated_time", operator: "GREATER_THAN", value: since }]),
        limit: "500",
      }, c.token).catch((e) => { throw new Error(`꺼진 광고 목록: ${(e as Error).message}`); });
      const ads = rows.map((a) => ({ ad_id: String(a.id ?? ""), ad_name: String(a.name ?? ""), effective_status: String(a.effective_status ?? ""), updated: String(a.updated_time ?? "").slice(0, 10), adset_name: String(((a.adset ?? {}) as Record<string, unknown>).name ?? "") }));
      const body = { count: ads.length, truncated: rows.length >= 500 * 8, since_days: 90, ads };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    if (action === "activeads") {
      const yesterday = addDays(seoulToday(), -1);
      // 10분 캐시 — 판매 성과를 여러 명이 반복 조회해도 Meta 호출은 10분에 2번.
      // (오늘 실측: 검증 중 반복 호출로 Meta "User request limit reached" 발생 → 캐시로 예방)
      const cacheKey = `meta:activeads:${yesterday}`;
      const hit = await cacheGet(cacheKey, 10 * 60 * 1000);
      if (hit) return json(hit);
      // 페이지 끝까지 받는다(2026-09-15) — 활성 광고가 500개를 넘어도 잘리지 않게(계정 세트 총 4,193개 규모).
      const listRows = await graphGetAll(`${c.account}/ads`, {
        fields: "id,name",
        filtering: JSON.stringify([{ field: "effective_status", operator: "IN", value: ["ACTIVE"] }]),
        limit: "500",
      }, c.token).catch((e) => { throw new Error(`활성 광고 목록: ${(e as Error).message}`); });
      const activeIds = new Set(listRows.map((a) => String(a.id ?? "")));
      // ⚠ 2026-09-23 실측: effective_status=ACTIVE 목록(130개)에 **오늘 지출 중인 광고 83개가 빠져 있었다**(계층 현황의 인사이트에는 있음 —
      //   9/14~17 등록 _test 소재들). Meta 목록 필터를 믿지 않고, **어제·오늘 지출이 있는 광고를 인사이트로 받아 목록에 없으면 활성으로 합친다**
      //   ('돈이 나가고 있다 = 돌고 있다'). 이름은 인사이트의 ad_name.
      let recovered = 0;
      try {
        const spent = await graphGetAll(`${c.account}/insights`, {
          time_range: JSON.stringify({ since: yesterday, until: seoulToday() }), level: "ad", fields: "ad_id,ad_name,spend", limit: "500",
        }, c.token);
        for (const r of spent) {
          const id = String(r.ad_id ?? "");
          if (id && num(r.spend) > 0 && !activeIds.has(id)) { listRows.push({ id, name: r.ad_name }); activeIds.add(id); recovered++; }
        }
      } catch { /* 보조 경로 실패는 무시 — 목록만으로 진행 */ }
      // (2026-09-15 조사 기록) 목록에서 "빠진" 것처럼 보였던 우디 니트 테스트 소재 4개는 실제로는 목록에 있었다 — 광고명이 NFD(자모 분해)로 저장돼
      //   NFC 문자열 포함 검사(그리고 Meta의 name CONTAIN 필터)에 안 걸렸을 뿐. 이름으로 광고를 찾을 때는 양쪽을 NFC로 정규화할 것.
      const list = { data: listRows };
      const INS_FIELDS = "ad_id,ad_name,spend,actions,action_values,purchase_roas,frequency,cost_per_action_type";
      // ⚠ 2026-09-15 실사례: 긴 기간(2024-01-01~어제) + ad.effective_status 필터 조합을 Meta가 갑자기 'Invalid parameter'로 거부
      //   (광고 목록 호출·짧은 기간 필터 호출·긴 기간 무필터 호출(30개)은 정상, 긴 기간 무필터 전량은 "reduce the amount of data").
      //   그날 상품 전략 보고서가 "광고 0개"로 오판했고 판매 성과 'ON 광고' 열도 비었음.
      //   → 필터 호출이 실패하면 **활성 광고 id를 50개씩 ad.id IN 필터로 나눠 받는다**(활성 223개 → 5회). 응답 source로 경로를 남긴다.
      let insRows: Record<string, unknown>[] = [], source = "filtered";
      const insQ = (extra: Record<string, string>) => ({ time_range: JSON.stringify({ since: "2024-01-01", until: yesterday }), level: "ad", fields: INS_FIELDS, limit: "500", ...extra });
      try {
        const ins = await graphGet(`${c.account}/insights`, insQ({ filtering: JSON.stringify([{ field: "ad.effective_status", operator: "IN", value: ["ACTIVE"] }]) }), c.token);
        insRows = (ins.data ?? []) as Record<string, unknown>[];
      } catch (e1) {
        source = "by_ids";
        const ids = [...activeIds].filter(Boolean);
        const chunks: string[][] = [];
        for (let i = 0; i < ids.length; i += 50) chunks.push(ids.slice(i, i + 50));
        try {
          for (const ch of chunks) {
            const ins = await graphGet(`${c.account}/insights`, insQ({ filtering: JSON.stringify([{ field: "ad.id", operator: "IN", value: ch }]) }), c.token);
            insRows.push(...((ins.data ?? []) as Record<string, unknown>[]));
          }
        } catch (e2) {
          throw new Error(`활성 광고 인사이트: ${(e1 as Error).message} / id 묶음: ${(e2 as Error).message}`);
        }
      }
      const metric = new Map(insRows.map((r) => [String(r.ad_id ?? ""), mapAdRow(r)]));
      const rows = ((list.data ?? []) as Record<string, unknown>[]).map((a) => {
        const id = String(a.id ?? "");
        const m = metric.get(id);
        return m ? { ...m, ad_name: String(a.name ?? m.ad_name) } : {
          ad_id: id, ad_name: String(a.name ?? ""), spend: 0, cost_per_purchase: 0,
          purchases: 0, purchase_value: 0, roas: 0, frequency: 0,
        };
      });
      const truncated = listRows.length >= 500 * 8;   // graphGetAll 상한(8페이지)
      const body = { until: yesterday, count: rows.length, truncated, source, recovered_from_spend: recovered, ads: rows };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    // ── 기간 광고비(2026-10-26 사용자 요청 — 종합 판매 데이터 'ON 광고' 아래에 고른 기간의 누적 지출) ──
    //   GET ?action=periodads&start_date&end_date → 그 기간에 지출이 있는 광고 전부(지금 꺼진 광고 포함)의 이름·지출. 상품 매칭은 브라우저(paPickBest)가 한다.
    //   호출 = insights(level=ad) 페이지 끝까지 한 번. 30분 캐시(같은 기간을 여러 명이 봐도 Meta는 30분에 한 번).
    //   광고마다 Meta 구매·구매 전환값도(2026-10-30 사용자 요청 — ROAS는 Meta 광고관리자 기준 = 구매 전환값 ÷ 지출).
    if (action === "periodads") {
      const s = url.searchParams.get("start_date") ?? "", e = url.searchParams.get("end_date") ?? "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e) || s > e) return json({ error: "start_date, end_date 필수 (YYYY-MM-DD)" }, 400);
      const cacheKey = `meta:periodads3:${s}:${e}`;
      const hit = await cacheGet(cacheKey, 30 * 60 * 1000);
      if (hit) return json(hit);
      const rows = await graphGetAll(`${c.account}/insights`, { time_range: JSON.stringify({ since: s, until: e }), level: "ad", fields: "ad_id,ad_name,spend,actions,action_values", limit: "500" }, c.token);
      const ads = rows.map((r) => ({ ad_id: String(r.ad_id ?? ""), ad_name: String(r.ad_name ?? ""), spend: num(r.spend), purchases: pickPurchase(r.actions), purchase_value: pickPurchase(r.action_values) })).filter((a) => a.spend > 0 || a.purchase_value > 0);   // 지출 0인데 전환값만 잡힌 광고(늦게 잡힌 구매)도 넣어 Meta 합계와 맞춤
      const body = { period: { start: s, end: e }, count: ads.length, total_spend: ads.reduce((t, a) => t + a.spend, 0), total_value: ads.reduce((t, a) => t + a.purchase_value, 0), truncated: rows.length >= 500 * 8, ads };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    // 선택 기간 내 '등록된' 활성 광고 — 사내 규칙: 광고명에 등록일 YYMMDD를 기입 (예: 260810)
    // 광고명에서 날짜를 추출해 기간 안에 들어가는 것만 반환. 비활성까지 세면 너무 많아
    // effective_status=ACTIVE 필터를 서버(Meta) 쪽에 건다 (사용자 결정).
    if (action === "dateads") {
      const s = url.searchParams.get("start_date");
      const e = url.searchParams.get("end_date");
      if (!s || !e) return json({ error: "start_date, end_date 필수 (YYYY-MM-DD)" }, 400);
      const body = await graphGet(`${c.account}/insights`, {
        time_range: JSON.stringify({ since: s, until: e }),
        level: "ad",
        fields: "ad_id,ad_name,spend,actions,action_values,purchase_roas,frequency,cost_per_action_type",
        filtering: JSON.stringify([{ field: "ad.effective_status", operator: "IN", value: ["ACTIVE"] }]),
        sort: "spend_descending",
        limit: "250",
      }, c.token);
      // YYMMDD: 연 24~29, 월 01~12, 일 01~31. 앞뒤에 숫자가 붙어 있으면(가격 등 긴 숫자열) 제외.
      const DATE_RE = /(?<!\d)(2[4-9])(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?!\d)/g;
      const rows = ((body.data ?? []) as Record<string, unknown>[]);
      const ads = rows.map((r) => {
        const row = mapAdRow(r);
        const dates = [...row.ad_name.matchAll(DATE_RE)].map((m) => `20${m[1]}-${m[2]}-${m[3]}`);
        const matched = [...new Set(dates.filter((d) => d >= s && d <= e))];
        return { ...row, reg_dates: matched };
      }).filter((r) => r.reg_dates.length > 0);
      return json({ period: { start: s, end: e }, active_count: rows.length, ads });
    }

    // ── 광고관리자 계층 현황 (2026-08-25, 보기 전용 / 2026-08-25b 상향식→하향식 개편) ──
    // 처음엔 /ads(limit 500)에서 거꾸로 조립했더니 광고 500개 한도에 잘린 캠페인이 통째로 누락됨(리타겟팅 등 실사례).
    // 지금은 캠페인·세트 목록을 각각 직접 받아 하향식으로 조립 — 캠페인·세트는 누락 불가.
    // 새로고침 1번 = Meta 호출 4번: /campaigns + /adsets + /ads(활성만) + insights(level=ad).
    // 광고 행 = 활성 광고 전체 ∪ 기간 중 게재된 광고(인사이트 기준 — 중간에 꺼진 광고도 지출이 보임).
    // 60초 서버 캐시 = 새로고침 남발이 호출 한도(실사고 전력)를 못 건드리게 하는 방어선.
    if (action === "hierarchy") {
      const preset = ["today", "yesterday", "last_7d", "last_30d"].includes(url.searchParams.get("preset") ?? "")
        ? url.searchParams.get("preset")! : "today";
      // 실제 날짜 범위(계정 시간대) — last_7d/last_30d는 Meta 표준대로 '오늘 제외, 어제까지'
      const t = seoulToday();
      const range = preset === "today" ? { start: t, end: t }
        : preset === "yesterday" ? { start: addDays(t, -1), end: addDays(t, -1) }
        : preset === "last_7d" ? { start: addDays(t, -7), end: addDays(t, -1) }
        : { start: addDays(t, -30), end: addDays(t, -1) };
      const cacheKey = `meta:hierarchy5:${preset}:${t}`;   // created/updated 추가로 키 갱신 (2026-08-27)
      const hit = await cacheGet(cacheKey, 60 * 1000);
      if (hit) return json(hit);

      type Node = Record<string, unknown>;
      const [camps, adsets, adsAct, ins] = await Promise.all([
        graphGet(`${c.account}/campaigns`, { fields: "id,name,effective_status,daily_budget,lifetime_budget,created_time,updated_time", limit: "200" }, c.token),
        graphGetAll(`${c.account}/adsets`, {
          fields: "id,name,effective_status,daily_budget,lifetime_budget,campaign_id,created_time,updated_time",
          filtering: JSON.stringify([{ field: "effective_status", operator: "IN", value: ["ACTIVE"] }]),
          limit: "500",
        }, c.token).then((data) => ({ data })),   // 활성 필터 — 무필터 500 한도에 활성 세트가 잘려 상태·예산이 비던 버그 수정(2026-08-25c) / 페이지 끝까지(2026-09-15)
        graphGetAll(`${c.account}/ads`, {
          fields: "id,name,effective_status,adset_id,campaign_id,created_time,updated_time",
          filtering: JSON.stringify([{ field: "effective_status", operator: "IN", value: ["ACTIVE"] }]),
          limit: "500",
        }, c.token).then((data) => ({ data })),
        graphGet(`${c.account}/insights`, {
          date_preset: preset, level: "ad",
          fields: "ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,spend,clicks,actions,action_values,purchase_roas",
          limit: "500",
        }, c.token),
      ]);

      // 캠페인/세트 뼈대
      const cMap = new Map<string, Node>();
      for (const r of (camps.data ?? []) as Node[]) {
        cMap.set(String(r.id), { id: String(r.id), name: String(r.name ?? ""), status: String(r.effective_status ?? ""),
          budget: num(r.daily_budget), budget_life: num(r.lifetime_budget),
          created: String(r.created_time ?? ""), updated: String(r.updated_time ?? ""),
          spend: 0, purchases: 0, value: 0, clicks: 0, adsets: new Map<string, Node>() });
      }
      const sMap = new Map<string, Node>();   // adset_id → node (캠페인에도 연결)
      const ensureCamp = (id: string, name = "") => {
        if (!cMap.has(id)) cMap.set(id, { id, name, status: "", budget: 0, created: "", updated: "", spend: 0, purchases: 0, value: 0, clicks: 0, adsets: new Map() });
        return cMap.get(id)!;
      };
      const ensureAdset = (id: string, campId: string, name = "", status = "", budget = 0, budgetLife = 0, created = "", updated = "") => {
        if (!sMap.has(id)) {
          const node: Node = { id, name, status, budget, budget_life: budgetLife, created, updated, spend: 0, purchases: 0, value: 0, clicks: 0, ads: new Map<string, Node>() };
          sMap.set(id, node);
          (ensureCamp(campId).adsets as Map<string, Node>).set(id, node);
        }
        return sMap.get(id)!;
      };
      for (const r of (adsets.data ?? []) as Node[]) {
        ensureAdset(String(r.id), String(r.campaign_id ?? ""), String(r.name ?? ""), String(r.effective_status ?? ""),
          num(r.daily_budget), num(r.lifetime_budget), String(r.created_time ?? ""), String(r.updated_time ?? ""));
      }

      // 광고: 활성 전체 + 기간 중 게재분(인사이트) 합집합
      const ensureAd = (adId: string, adsetId: string, campId: string, name: string, status: string, created = "", updated = "") => {
        const st = ensureAdset(adsetId, campId);
        const ads = st.ads as Map<string, Node>;
        if (!ads.has(adId)) ads.set(adId, { id: adId, name, status, created, updated, spend: 0, purchases: 0, value: 0, clicks: 0, roas: 0 });
        return ads.get(adId)!;
      };
      for (const r of (adsAct.data ?? []) as Node[]) {
        ensureAd(String(r.id), String(r.adset_id ?? ""), String(r.campaign_id ?? ""), String(r.name ?? ""), String(r.effective_status ?? ""),
          String(r.created_time ?? ""), String(r.updated_time ?? ""));
      }
      for (const r of (ins.data ?? []) as Node[]) {
        const m = mapAdRow(r);
        const campId = String(r.campaign_id ?? "");
        const camp = ensureCamp(campId, String(r.campaign_name ?? ""));
        if (!camp.name) camp.name = String(r.campaign_name ?? "");
        const st = ensureAdset(String(r.adset_id ?? ""), campId, String(r.adset_name ?? ""));
        if (!st.name) st.name = String(r.adset_name ?? "");
        const ad = ensureAd(String(r.ad_id ?? ""), String(r.adset_id ?? ""), campId, m.ad_name, "");
        const clicks = num(r.clicks);
        ad.spend = m.spend; ad.purchases = m.purchases; ad.value = m.purchase_value; ad.roas = m.roas; ad.clicks = clicks;
        st.spend = num(st.spend) + m.spend; st.purchases = num(st.purchases) + m.purchases; st.value = num(st.value) + m.purchase_value; st.clicks = num(st.clicks) + clicks;
        camp.spend = num(camp.spend) + m.spend; camp.purchases = num(camp.purchases) + m.purchases; camp.value = num(camp.value) + m.purchase_value; camp.clicks = num(camp.clicks) + clicks;
      }

      const campaigns = [...cMap.values()].map((cRow) => ({
        ...cRow,
        adsets: [...(cRow.adsets as Map<string, Node>).values()].map((st) => ({
          ...st, ads: [...(st.ads as Map<string, Node>).values()],
        })),
      }));
      const truncated = [camps, adsets, adsAct, ins].some((r) => ((r.data ?? []) as unknown[]).length >= 500 * 8);   // 세트·광고는 페이지 끝까지 받음(2026-09-15)
      const body = { preset, range, fetched_at: new Date().toISOString(), truncated, campaigns };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    // ── 테스트 소재 현황 (2026-08-26) — 세트명에 "test"(대소문자 무시) 포함 광고세트의 광고 전체 ──
    // 사내 운영: 소재 등록 → 3일 테스트 → 평가(OFF/유지/증액). 테스트 세트는 이름에 test를 넣는 규칙.
    // ON/생존/OFF 판정은 클라이언트가 reg_date(계정 시간대 등록일)로 계산 — 생존 = 등록일+4일부터(예: 8/22 등록 → 8/26).
    // 숨김·추가소재권장·메모는 ad_test_state 테이블(db 프록시)이 담당, 이 액션은 Meta 현황만 준다.
    // 세트 이름 필터를 Meta에 걸지 않는 이유: CONTAIN은 대소문자 변형(Test/TEST)을 놓칠 수 있어
    // 전체 세트를 페이지네이션으로 받아 서버에서 /test/i 로 거른다. 60초 캐시가 호출 한도 방어선.
    if (action === "testads") {
      const today = seoulToday();
      // kw = 세트명 검색어 (기본 "test", 대소문자 무시) — 명명 규칙이 바뀌면 클라이언트에서 바꿔 쓸 수 있는 안전장치
      const kw = (url.searchParams.get("kw") ?? "test").slice(0, 30);
      const cacheKey = `meta:testads:${kw.toLowerCase()}:${today}`;
      const hit = await cacheGet(cacheKey, 60 * 1000);
      if (hit) return json(hit);

      const kwRe = new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      const allSets = await graphGetAll(`${c.account}/adsets`, { fields: "id,name", limit: "500" }, c.token);
      const testSets = allSets.filter((r) => kwRe.test(String(r.name ?? "")));
      const setName = new Map(testSets.map((r) => [String(r.id), String(r.name ?? "")]));
      // ⚠ 2026-09-15 실사례: 앞 200개 세트만 보던 상한 — 실측 테스트 세트 372개라 172개 세트의 소재가 화면에서 빠지고 있었음(truncated:true).
      //   → 세트 id를 100개씩 나눠(URL 길이 방어) 전부 받는다.
      const setIds = [...setName.keys()];
      if (!setIds.length) {
        const empty = { fetched_at: new Date().toISOString(), until: today, adset_count: 0, truncated: false, ads: [] };
        await cacheSet(cacheKey, empty);
        return json(empty);
      }

      const setChunks: string[][] = [];
      for (let i = 0; i < setIds.length; i += 100) setChunks.push(setIds.slice(i, i + 100));
      const adsetFilterOf = (ids: string[]) => JSON.stringify([{ field: "adset.id", operator: "IN", value: ids }]);
      // 광고 목록(꺼진 것 포함 — 테스트 평가가 목적이라 OFF도 봐야 함) + 등록 이후 누적 성과
      const insParams = {
        time_range: JSON.stringify({ since: "2024-01-01", until: today }),
        level: "ad",
        fields: "ad_id,adset_id,spend,actions,action_values",
        limit: "500",
      };
      const adRows: Record<string, unknown>[] = [], insRows: Record<string, unknown>[] = [];
      for (const ch of setChunks) {
        const [a, i] = await Promise.all([
          graphGetAll(`${c.account}/ads`, {
            fields: "id,name,status,effective_status,created_time,adset_id",
            filtering: adsetFilterOf(ch),
            limit: "500",
          }, c.token),
          // insights의 adset.id IN 필터가 거부되면 무필터 전체를 받아 서버에서 거른다 (성과 누락 방지)
          graphGetAll(`${c.account}/insights`, { ...insParams, filtering: adsetFilterOf(ch) }, c.token)
            .catch(() => graphGetAll(`${c.account}/insights`, insParams, c.token, 12)),
        ]);
        adRows.push(...a); insRows.push(...i);
      }

      const metric = new Map(insRows
        .filter((r) => setName.has(String(r.adset_id ?? "")))
        .map((r) => [String(r.ad_id ?? ""), r]));
      // created_time(오프셋 포함 ISO) → 한국 날짜. Meta date_preset과 같은 계정 시간대 기준.
      const regDate = (ct: string) => {
        const d = new Date(ct);
        return isNaN(d.getTime()) ? "" : new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(d);
      };
      const ads = adRows.map((a) => {
        const id = String(a.id ?? "");
        const m = metric.get(id);
        return {
          id,
          name: String(a.name ?? ""),
          adset_id: String(a.adset_id ?? ""),
          adset_name: setName.get(String(a.adset_id ?? "")) ?? "",
          status: String(a.status ?? ""),                       // 소재 자체 스위치 (ACTIVE/PAUSED)
          effective_status: String(a.effective_status ?? ""),   // 실제 상태 (상위 꺼짐·검토중·거부 포함)
          created_time: String(a.created_time ?? ""),
          reg_date: regDate(String(a.created_time ?? "")),
          spend: m ? num(m.spend) : 0,
          purchases: m ? pickPurchase(m.actions) : 0,
          value: m ? pickPurchase(m.action_values) : 0,
        };
      });
      // ── 테스트 종료 보관 (2026-08-30 사용자 요청) ──
      // 세트명에서 test를 지우면 소재가 소리없이 사라져 MD팀이 확인을 못 하는 문제 방지:
      // 이번에 본 소재를 test_ad_snap에 스냅샷으로 저장하고(성과 포함, 60초 캐시라 분당 최대 1회 쓰기),
      // 전에 봤는데 지금 목록에 없는 소재(이름 변경·삭제)를 gone=true로 함께 반환한다(최근 60일까지).
      // 화면 정리는 기존 '목록에서 제거'(ad_test_state.hidden) 흐름 그대로.
      let goneAds: Record<string, unknown>[] = [];
      try {
        const sbUrl = Deno.env.get("SUPABASE_URL");
        const sbKey = (Deno.env.get("SB_SERVICE_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"))!;
        const snapHeaders = { apikey: sbKey, Authorization: `Bearer ${sbKey}`, "Content-Type": "application/json" };
        if (ads.length) {
          await fetch(`${sbUrl}/rest/v1/test_ad_snap?on_conflict=ad_id`, {
            method: "POST",
            headers: { ...snapHeaders, Prefer: "resolution=merge-duplicates,return=minimal" },
            body: JSON.stringify(ads.map((a) => ({
              ad_id: a.id, name: a.name, adset_id: a.adset_id, adset_name: a.adset_name,
              status: a.status, effective_status: a.effective_status, reg_date: a.reg_date,
              spend: a.spend, purchases: a.purchases, value: a.value,
              last_seen: new Date().toISOString(),   // first_seen은 최초 삽입 때만 (upsert 본문에서 제외)
            }))),
          });
        }
        const cutoff = new Date(Date.now() - 60 * 86400_000).toISOString();
        const res2 = await fetch(`${sbUrl}/rest/v1/test_ad_snap?last_seen=gte.${encodeURIComponent(cutoff)}&select=*`, { headers: snapHeaders });
        const snaps = res2.ok ? (await res2.json()) as Record<string, unknown>[] : [];
        const liveIds = new Set(ads.map((a) => a.id));
        goneAds = snaps
          .filter((s) => !liveIds.has(String(s.ad_id)))
          .map((s) => ({
            id: String(s.ad_id), name: String(s.name ?? ""),
            adset_id: String(s.adset_id ?? ""), adset_name: String(s.adset_name ?? ""),
            status: String(s.status ?? ""), effective_status: String(s.effective_status ?? ""),
            created_time: "", reg_date: String(s.reg_date ?? ""),
            spend: num(s.spend), purchases: num(s.purchases), value: num(s.value),
            gone: true, gone_since: String(s.last_seen ?? ""),   // 마지막으로 목록에서 본 시각
          }));
      } catch { /* 보관 실패해도 본 목록은 정상 반환 */ }

      const body = {
        fetched_at: new Date().toISOString(),
        until: today,
        adset_count: setIds.length,
        truncated: setName.size > setIds.length,
        ads: [...ads, ...goneAds],
      };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    // ── 베스트소재 미리보기 이미지 (2026-08-28) — 선택한 광고세트들의 광고 소재 썸네일 ──
    // creative의 thumbnail_url은 기본 64px라 field 수정자(thumbnail_width/height)로 600px을 요청.
    // 이 문법이 거부되면 기본 creative 필드로 폴백(작은 썸네일이라도 나오게). 10분 캐시.
    if (action === "creatives") {
      const ids = (url.searchParams.get("set_ids") ?? "").split(",").map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).slice(0, 100);
      if (!ids.length) return json({ ads: [] });
      const cacheKey = `meta:creatives5:${[...ids].sort().join(",")}`;   // v5 = video_url 제거 (호버 재생 폐기 — 2026-08-28 사용자 결정)
      const hit = await cacheGet(cacheKey, 10 * 60 * 1000);
      if (hit) return json(hit);
      const setFilter = JSON.stringify([{ field: "adset.id", operator: "IN", value: ids }]);
      const baseParams = { filtering: setFilter, limit: "500" };
      let rows: Record<string, unknown>[];
      try {
        rows = await graphGetAll(`${c.account}/ads`, {
          ...baseParams,
          fields: "id,name,adset_id,status,effective_status,creative.thumbnail_width(600).thumbnail_height(600){thumbnail_url,image_url,object_type,video_id}",
        }, c.token);
      } catch {
        rows = await graphGetAll(`${c.account}/ads`, {
          ...baseParams,
          fields: "id,name,adset_id,status,effective_status,creative{thumbnail_url,image_url,object_type,video_id}",
        }, c.token);
      }
      // (호버 자동재생용 mp4 매칭은 2026-08-28 폐기 — 이 몰 광고는 인스타 게시물 기반이라 원본 접근 불가(#10),
      //  계정 라이브러리 매칭도 0건이었음. 소재 보기는 클릭 시 미리보기 iframe으로 일원화 — 응답도 가벼워짐.)
      const body = {
        fetched_at: new Date().toISOString(),
        ads: rows.map((a) => {
          const cr = (a.creative ?? {}) as Record<string, unknown>;
          return {
            id: String(a.id ?? ""),
            name: String(a.name ?? ""),
            adset_id: String(a.adset_id ?? ""),
            status: String(a.status ?? ""),
            effective_status: String(a.effective_status ?? ""),
            thumb: String(cr.thumbnail_url ?? ""),
            image: String(cr.image_url ?? ""),
            is_video: !!cr.video_id || String(cr.object_type ?? "") === "VIDEO",
          };
        }),
      };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    // ── 기존광고 중 OFF (2026-08-28) — 기간 내 비활성(OFF)으로 바뀐 광고세트 + 등록 이후 누적 성과 ──
    // Meta 활동 로그(약 90일 보관)의 update_ad_set_run_status 이벤트로 잡는다:
    // extra_data.run_status.new_value 1=활성, 그 외(실측 7)=비활성. activities는 최신순이라 세트별 처음 만난 이벤트가 기간 내 마지막 상태.
    // 기간 내 마지막 이벤트가 비활성인 세트만 채택(껐다 다시 켠 세트 제외), 테스트 세트(이름 test)는 제외.
    // 세트 스위치를 직접 끈 것 기준 — 캠페인을 통째로 끈 경우는 세트 이벤트가 없어 안 잡힌다.
    if (action === "offsets") {
      const s = url.searchParams.get("start_date") ?? addDays(seoulToday(), -7);
      const e = url.searchParams.get("end_date") ?? seoulToday();
      const cacheKey = `meta:offsets:${s}:${e}`;
      const hit = await cacheGet(cacheKey, 60 * 1000);
      if (hit) return json(hit);

      const [acts, allSets] = await Promise.all([
        graphGetAll(`${c.account}/activities`, {
          fields: "event_type,event_time,object_id,extra_data",
          since: s,
          until: addDays(e, 1),   // until은 그 날 0시 기준이라 하루 더해 종료일 포함
          limit: "500",
        }, c.token, 8),
        // 세트 상세는 전체 목록으로 (ids 배치 조회는 삭제된 세트가 섞이면 통째로 실패 — 목록엔 삭제분이 안 나와 자연히 걸러짐)
        graphGetAll(`${c.account}/adsets`, { fields: "id,name,status,effective_status,created_time", limit: "500" }, c.token),
      ]);

      // 세트별 기간 내 마지막 run_status 이벤트
      const last = new Map<string, { off: boolean; time: string }>();
      for (const r of acts) {
        if (String(r.event_type ?? "") !== "update_ad_set_run_status") continue;
        const id = String(r.object_id ?? "");
        if (last.has(id)) continue;
        let nv = 0;
        try {
          const raw = r.extra_data;
          const extra = typeof raw === "string" ? JSON.parse(raw) : (raw as Record<string, unknown>) ?? {};
          nv = num(((extra.run_status ?? {}) as Record<string, unknown>).new_value);
        } catch { /* extra_data 없음/비JSON — 건너뜀 */ }
        if (!nv) continue;
        last.set(id, { off: nv !== 1, time: String(r.event_time ?? "") });
      }

      const info = new Map(allSets.map((r) => [String(r.id), r]));
      const offAll = [...last.entries()]
        .filter(([id, v]) => v.off && info.has(id) && !/test/i.test(String(info.get(id)?.name ?? "")))
        .map(([id]) => id);
      const offIds = offAll.slice(0, 200);   // IN 필터 값 개수·URL 길이 방어

      const kstDate = (iso: string) => {
        const d = new Date(iso);
        return isNaN(d.getTime()) ? "" : new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(d);
      };

      let metric = new Map<string, Record<string, unknown>>();
      if (offIds.length) {
        const setFilter = JSON.stringify([{ field: "adset.id", operator: "IN", value: offIds }]);
        const insParams = {
          time_range: JSON.stringify({ since: "2024-01-01", until: seoulToday() }),   // 등록 이후 누적 (테스트 소재와 동일 기준)
          level: "adset",
          fields: "adset_id,spend,actions,action_values",
          limit: "500",
        };
        const insRows = await graphGetAll(`${c.account}/insights`, { ...insParams, filtering: setFilter }, c.token)
          .catch(() => [] as Record<string, unknown>[]);   // 필터 거부 시 성과 없이라도 목록은 반환
        metric = new Map(insRows.map((r) => [String(r.adset_id ?? ""), r]));
      }

      const sets = offIds.map((id) => {
        const d0 = info.get(id) ?? {};
        const ev = last.get(id)!;
        const m = metric.get(id);
        return {
          id,
          name: String(d0.name ?? ""),
          created_time: String(d0.created_time ?? ""),
          reg_date: kstDate(String(d0.created_time ?? "")),
          off_time: ev.time,
          off_date: kstDate(ev.time),
          reactivated: String(d0.effective_status ?? "") === "ACTIVE",   // 기간 내 마지막은 OFF였지만 이후 다시 켜진 세트
          spend: m ? num(m.spend) : 0,
          purchases: m ? pickPurchase(m.actions) : 0,
          value: m ? pickPurchase(m.action_values) : 0,
        };
      });

      const body = {
        fetched_at: new Date().toISOString(),
        period: { start: s, end: e },
        count: sets.length,
        truncated: offAll.length > offIds.length,
        sets,
      };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    // ── 예산 변경 이력 (2026-08-26) — Meta 계정 활동(activities)에서 예산 이벤트만 추출 ──
    // 광고관리자에서 예산을 바꾸면 Meta가 활동 로그에 남긴다(약 90일 보관): 이벤트 시각·대상·old/new 값.
    // 우리가 따로 기록할 필요 없이 실제 변경 시각(분 단위)을 그대로 얻는다. 60초 캐시.
    if (action === "budgethistory") {
      const s = url.searchParams.get("start_date") ?? seoulToday();
      const e = url.searchParams.get("end_date") ?? seoulToday();
      const debug = url.searchParams.get("debug") === "1";
      const cacheKey = `meta:budgethist:${s}:${e}`;
      if (!debug) {
        const hit = await cacheGet(cacheKey, 60 * 1000);
        if (hit) return json(hit);
      }
      const rows = await graphGetAll(`${c.account}/activities`, {
        fields: "event_type,event_time,object_id,object_name,object_type,extra_data",
        since: s,
        until: addDays(e, 1),   // until은 그 날 0시 기준이라 하루 더해 종료일을 포함시킨다
        limit: "500",
      }, c.token, 4);
      if (debug) {   // 이벤트 타입·extra_data 실물 확인용 (검증 후에도 무해하게 유지)
        return json({ count: rows.length, sample: rows.slice(0, 30) });
      }
      // 이벤트 타입 실측(2026-08-26): update_ad_set_budget / update_campaign_budget 두 가지가 금액 변경.
      // (update_campaign_budget_scheduling_state 같은 비금액 budget 이벤트는 제외.)
      // extra_data는 중첩 JSON 문자열: {old_value:{old_value:30000,...}, new_value:{new_value:50000, additional_value:"(일일 기준)"}}
      // object_type은 Meta 옛 명칭이라 헷갈림(CAMPAIGN=광고세트!) — 층 판정은 event_type으로 한다.
      const events = rows
        .filter((r) => /^update_(ad_set|campaign)_budget$/.test(String(r.event_type ?? "")))
        .map((r) => {
          let extra: Record<string, unknown> = {};
          try {
            const raw = r.extra_data;
            extra = typeof raw === "string" ? JSON.parse(raw) : (raw as Record<string, unknown>) ?? {};
          } catch { /* extra_data 없음/비JSON — old/new 없이 반환 */ }
          const ov = (extra.old_value ?? {}) as Record<string, unknown>;
          const nv = (extra.new_value ?? {}) as Record<string, unknown>;
          return {
            time: String(r.event_time ?? ""),
            level: String(r.event_type ?? "").startsWith("update_ad_set") ? "adset" : "campaign",
            object_id: String(r.object_id ?? ""),
            object_name: String(r.object_name ?? ""),
            old_value: num(ov.old_value ?? extra.old_value),
            new_value: num(nv.new_value ?? extra.new_value),
            note: String(nv.additional_value ?? ""),   // "(일일 기준)" 등
          };
        })
        .filter((ev) => ev.old_value > 0 || ev.new_value > 0);
      const body = { period: { start: s, end: e }, count: events.length, events };
      await cacheSet(cacheKey, body);
      return json(body);
    }

    // ── 시간대별 성과 (2026-08-26) — 예산 변경 영향 분석용: 어제~오늘 시간별 지출·구매 ──
    // breakdowns=hourly_stats_...advertiser_time_zone = 광고계정 시간대(한국) 기준 시간 버킷.
    // time_increment=1로 날짜별 분리 → 최대 48행. 5분 캐시.
    if (action === "hourlystats") {
      const objId = url.searchParams.get("object_id");
      if (!objId) return json({ error: "object_id 필수 (광고세트/캠페인 id)" }, 400);
      const t = seoulToday(), y = addDays(t, -1);
      const cacheKey = `meta:hourly:${objId}:${t}`;
      const hit = await cacheGet(cacheKey, 5 * 60 * 1000);
      if (hit) return json(hit);
      const body = await graphGet(`${objId}/insights`, {
        time_range: JSON.stringify({ since: y, until: t }),
        time_increment: "1",
        breakdowns: "hourly_stats_aggregated_by_advertiser_time_zone",
        fields: "spend,actions,action_values",
        limit: "100",
      }, c.token);
      const rows = ((body.data ?? []) as Record<string, unknown>[]).map((r) => ({
        date: String(r.date_start ?? ""),
        hour: parseInt(String(r.hourly_stats_aggregated_by_advertiser_time_zone ?? "0").slice(0, 2), 10) || 0,
        spend: num(r.spend),
        purchases: pickPurchase(r.actions),
        value: pickPurchase(r.action_values),
      }));
      const out = { today: t, yesterday: y, rows };
      await cacheSet(cacheKey, out);
      return json(out);
    }

    // 소재별 기간 통계 — 오늘/어제/최근3일/최근7일/이전7일/최근14일/최근30일의 지출·ROAS
    // (last_7d 등 date_preset은 오늘을 제외하고 어제까지 집계 — Meta 표준)
    // '이전 7일' = 최근 7일 바로 앞 7일. Meta에 해당 프리셋이 없어 time_range로 직접 지정하며,
    // 기준일은 last_7d 응답의 date_start(광고계정 시간대 기준)에서 역산 — 응답이 비면 Asia/Seoul로 폴백.
    if (action === "adstats") {
      const adId = url.searchParams.get("ad_id") ?? "";
      if (!/^\d{1,32}$/.test(adId)) return json({ error: "ad_id 오류" }, 400);   // 그래프 경로 삽입 방지 (보안 점검 2026-09-22)
      const FIELDS = "spend,purchase_roas,action_values,date_start,date_stop";
      const presets = ["today", "yesterday", "last_3d", "last_7d", "last_14d", "last_30d"];
      const results = await Promise.all(presets.map((p) =>
        graphGet(`${adId}/insights`, { date_preset: p, fields: FIELDS }, c.token)
          .catch(() => ({ data: [] }))));
      const rowOf = (r: unknown) =>
        ((((r ?? {}) as Record<string, unknown>).data ?? []) as Record<string, unknown>[])[0] ?? {};

      const last7Start = String(rowOf(results[presets.indexOf("last_7d")]).date_start ?? "") ||
        addDays(seoulToday(), -7);
      const prevRange = { since: addDays(last7Start, -7), until: addDays(last7Start, -1) };
      const prevBody = await graphGet(`${adId}/insights`, {
        time_range: JSON.stringify(prevRange),
        fields: FIELDS,
      }, c.token).catch(() => ({ data: [] }));

      const toStat = (preset: string, r: Record<string, unknown>) => {
        const spend = num(r.spend);
        const roasArr = (r.purchase_roas ?? []) as { value?: unknown }[];
        const pv = pickPurchase(r.action_values);
        return {
          preset,
          spend,
          roas: roasArr.length ? num(roasArr[0].value) : (spend > 0 ? pv / spend : 0),
          start: String(r.date_start ?? ""),
          end: String(r.date_stop ?? ""),
        };
      };
      const byPreset: Record<string, ReturnType<typeof toStat>> = {};
      presets.forEach((p, i) => { byPreset[p] = toStat(p, rowOf(results[i])); });
      // 지출이 0이면 Meta가 빈 응답을 주므로 날짜는 우리가 계산한 범위로 채운다
      const prevStat = { ...toStat("prev_7d", rowOf(prevBody)), start: prevRange.since, end: prevRange.until };

      // 표시 순서: 오늘 → 어제 → 최근3일 → 최근7일 → 이전7일 → 최근14일 → 최근30일
      const stats = [
        byPreset.today, byPreset.yesterday, byPreset.last_3d, byPreset.last_7d,
        prevStat, byPreset.last_14d, byPreset.last_30d,
      ];
      return json({ ad_id: adId, stats });
    }

    // 소재 미리보기 — 실제 게재 형태의 iframe + 썸네일 (이미지·영상 모두 iframe 안에서 재생됨)
    if (action === "preview") {
      const adId = url.searchParams.get("ad_id") ?? "";
      if (!/^\d{1,32}$/.test(adId)) return json({ error: "ad_id 오류" }, 400);   // 그래프 경로 삽입 방지 (보안 점검 2026-09-22)
      // fmt 파라미터(2026-09-01 확장): 릴스 기반 광고는 피드(INSTAGRAM_STANDARD) 미리보기가
      // '지원되는 화면 비율' 안내만 나온다(실사고) — 클라이언트가 형식을 골라 요청한다.
      const FMTS: Record<string, string> = {
        feed: "INSTAGRAM_STANDARD", reels: "INSTAGRAM_REELS",
        story: "INSTAGRAM_STORY", desktop: "DESKTOP_FEED_STANDARD",
      };
      const fmt = FMTS[url.searchParams.get("fmt") ?? ""] ?? "INSTAGRAM_STANDARD";
      const [prev, meta] = await Promise.all([
        graphGet(`${adId}/previews`, { ad_format: fmt }, c.token)
          .catch(() => graphGet(`${adId}/previews`, { ad_format: "INSTAGRAM_STANDARD" }, c.token))
          .catch(() => graphGet(`${adId}/previews`, { ad_format: "DESKTOP_FEED_STANDARD" }, c.token)),
        graphGet(`${adId}`, { fields: "name,creative{thumbnail_url}", thumbnail_width: "512", thumbnail_height: "512" }, c.token)
          .catch(() => ({})),
      ]);
      const iframe = String(((prev.data ?? []) as { body?: string }[])[0]?.body ?? "");
      const creative = (meta as Record<string, Record<string, unknown>>).creative ?? {};
      return json({
        ad_id: adId,
        name: String((meta as Record<string, unknown>).name ?? ""),
        iframe,
        thumbnail: String(creative.thumbnail_url ?? ""),
      });
    }

    return json({ error: "unknown action" }, 400);
  } catch (e) {
    return json({ error: String(e).slice(0, 400) }, 500);
  }
});
