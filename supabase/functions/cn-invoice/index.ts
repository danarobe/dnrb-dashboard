// ═══════════════════════════════════════════════
// 중국 사입/제작 관리 › 입고 비용 — 물류비 청구서 사진 (2026-12-04 사용자 요청)
//   POST { action: "read", img }                      → { invoice, checks }   청구서 사진을 읽어 항목·금액을 돌려준다(저장하지 않음)
//   POST { action: "img_save", shipment_id, img, w, h, invoice_no? } → { ok }  그 입고 건의 청구서 사진을 저장(한 장 — 다시 넣으면 바뀜)
//   POST { action: "img_get", shipment_id }           → { img, w, h, by, at } | { img: null }
//   POST { action: "img_list" }                       → { rows: [{ shipment_id, invoice_no, by, at }] }
//   POST { action: "img_del", shipment_id }           → { ok }
// 관리자만(입고 비용 탭과 같은 권한 — 비용 금액이 든 사진).
// 읽은 값을 비용 항목(물류비·검품비·DOC …)에 나누는 규칙과 저장은 화면이 한다(저장 = cafe24-analytics cn_ship {costs}, 예전 그대로).
// 여기서는 사진에 적힌 그대로 옮겨 적고, 소계·합계가 맞는지만 서버가 다시 계산해 알려 준다(checks).
// 필요 secrets: ANTHROPIC_API_KEY
// ═══════════════════════════════════════════════
import Anthropic from "npm:@anthropic-ai/sdk";
import { z } from "npm:zod";
import { zodOutputFormat } from "npm:@anthropic-ai/sdk/helpers/zod";
import { cacheGet, cacheSet, handleOptions, json, verifyAuthToken } from "../_shared/util.ts";

const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const MODEL = "claude-opus-5-5";
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = (Deno.env.get("SB_SERVICE_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"))!;
const IMG_MAX = 2_400_000;      // data URL 글자 수(약 1.8MB 사진)
const READ_PER_HOUR = 40;       // 한 사람이 한 시간에 읽힐 수 있는 횟수(AI 호출 비용)

async function rest(path: string, init: RequestInit = {}): Promise<Response> {
  return await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
}

// 사진 = 브라우저가 줄여 보낸 JPEG data URL만(앞 바이트까지 확인)
function jpegOf(v: unknown): { data: string } | null {
  const s = typeof v === "string" ? v : "";
  const head = "data:image/jpeg;base64,";
  if (!s.startsWith(head) || s.length > IMG_MAX) return null;
  const data = s.slice(head.length);
  if (data.length < 200 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return null;
  try { const b = atob(data.slice(0, 8)); if (b.charCodeAt(0) !== 0xff || b.charCodeAt(1) !== 0xd8 || b.charCodeAt(2) !== 0xff) return null; } catch { return null; }
  return { data };
}
const shipId = (v: unknown): number | null => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

const Section = z.enum(["logistics", "tax", "other"]);
const Out = z.object({
  is_freight_invoice: z.boolean(),
  issuer: z.string(),
  invoice_no: z.string(),
  issued_date: z.string(),
  due_date: z.string(),
  bill_to: z.string(),
  bl_no: z.string(),
  boxes: z.number().nullable(),
  cbm: z.number().nullable(),
  weight_kg: z.number().nullable(),
  pickup_date: z.string(),
  arrival_date: z.string(),
  lines: z.array(z.object({ section: Section, name: z.string(), amount: z.number() })),
  subtotals: z.array(z.object({ section: Section, name: z.string(), amount: z.number() })),
  total: z.number().nullable(),
  unclear: z.array(z.string()),
});

const SYSTEM = `You transcribe Korean freight-forwarder invoices (물류비 청구서 / FREIGHT INVOICE) from a photo or screenshot into structured data for a small importer's cost ledger. The numbers go straight into accounting, so accuracy matters more than completeness: copy what is printed, never calculate, correct or guess.

What to return:
- is_freight_invoice: true only if the image is a freight / customs-clearance charge invoice with itemised amounts. If it is anything else, return false with empty lines.
- issuer: the forwarder's company name as printed. invoice_no: 청구번호. bill_to: 청구 대상. bl_no: 화주명·B/L value.
- issued_date (발행일), due_date (입금 기한), pickup_date (픽업일 / 중국 출고), arrival_date (도착일 / 입항): as YYYY-MM-DD, or "" when not printed.
- boxes (박스수, CTNS), cbm, weight_kg (중량, KGS): the number only, or null when not printed.
- lines: every charge row, in printed order. name = the row label exactly as printed (Korean or English, e.g. "해상물류비", "FTA 발급비용", "DOC", "HDC", "택배비용", "배차비용", "추가비용", "관세", "부가세", "통관비용"). amount = the KRW amount as a plain number without commas. section = "logistics" for rows under the freight/물류비 group, "tax" for rows under the tax-advance/세금 대납 group (관세·부가세·통관비용), "other" if the invoice has no such grouping or the row is outside both groups.
- subtotals: the subtotal rows (물류비 소계, 세금 대납 소계 …) with the section they close. Do not put subtotal or grand-total rows in lines.
- total: the grand total (청구 합계), or null when not printed.
- unclear: one short Korean sentence for each value you could not read with confidence (blurred digit, cut-off row, glare). Leave it empty when everything is legible. If a row's amount is illegible, still list the row in lines with your best reading and describe the doubt here.

Ignore the bank-account and payment-instruction block; do not transcribe account numbers.`;

Deno.serve(async (req) => {
  const opt = handleOptions(req);
  if (opt) return opt;
  const me = await verifyAuthToken(req);
  if (!me) return json({ error: "로그인이 필요합니다" }, 401);
  if (me.role !== "admin" || ["sales-agent", "cron", "npm-sync"].includes(me.id)) return json({ error: "입고 비용은 관리자만 다룰 수 있어요" }, 403);
  if (req.method !== "POST") return json({ error: "POST로 호출해주세요" }, 405);
  const b = await req.json().catch(() => ({})) as Record<string, unknown>;
  const action = String(b.action ?? "");

  if (action === "read") {
    const img = jpegOf(b.img);
    if (!img) return json({ error: "사진을 읽지 못했어요 — JPG로 줄인 사진만 받을 수 있어요" }, 400);
    if (!ANTHROPIC_API_KEY) return json({ error: "AI 키(ANTHROPIC_API_KEY)가 서버에 없어요" }, 503);
    // 한 사람 한 시간 READ_PER_HOUR번까지
    const rlKey = `cninv:rl:${me.id}`, now = Date.now();
    const rl = (await cacheGet(rlKey, 3600_000)) as { t0?: number; n?: number } | null;
    const win = rl && typeof rl.t0 === "number" && now - rl.t0 < 3600_000 ? { t0: rl.t0, n: Number(rl.n) || 0 } : { t0: now, n: 0 };
    if (win.n >= READ_PER_HOUR) return json({ error: "청구서 읽기를 너무 많이 했어요 — 한 시간쯤 뒤에 다시 해 주세요" }, 429);
    await cacheSet(rlKey, { t0: win.t0, n: win.n + 1 });
    try {
      const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
      const res = await client.messages.parse({
        model: MODEL,
        max_tokens: 16000,
        system: SYSTEM,
        messages: [{
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: img.data } },
            { type: "text", text: "Transcribe this invoice." },
          ],
        }],
        output_config: { effort: "high", format: zodOutputFormat(Out) },
      });
      if (res.stop_reason === "refusal") return json({ error: "AI가 이 사진 읽기를 거절했어요 — 비용을 직접 넣어 주세요" }, 502);
      if (res.stop_reason === "max_tokens") return json({ error: "청구서가 너무 길어 끝까지 읽지 못했어요" }, 502);
      const o = res.parsed_output;
      if (!o) return json({ error: "AI가 읽은 결과를 알아볼 수 없어요 — 다시 해 주세요" }, 502);
      const t = (s: string, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
      const dateOf = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(String(s ?? "").trim()) ? String(s).trim() : "";
      const numOf = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : null;
      const rows = (a: { section: string; name: string; amount: number }[]) =>
        a.slice(0, 60).map((x) => ({ section: x.section, name: t(x.name, 60), amount: numOf(x.amount) })).filter((x) => x.name && x.amount != null) as { section: string; name: string; amount: number }[];
      const invoice = {
        is_freight_invoice: !!o.is_freight_invoice,
        issuer: t(o.issuer, 80), invoice_no: t(o.invoice_no, 60), bill_to: t(o.bill_to, 80), bl_no: t(o.bl_no, 60),
        issued_date: dateOf(o.issued_date), due_date: dateOf(o.due_date), pickup_date: dateOf(o.pickup_date), arrival_date: dateOf(o.arrival_date),
        boxes: numOf(o.boxes), cbm: numOf(o.cbm), weight_kg: numOf(o.weight_kg),
        lines: rows(o.lines), subtotals: rows(o.subtotals), total: numOf(o.total),
        unclear: o.unclear.slice(0, 20).map((s) => t(s, 200)).filter(Boolean),
      };
      // 검산 — 사진에 적힌 소계·합계와 항목을 더한 값이 같은지(읽기 실수를 잡는 용도, 화면이 그대로 보여 준다)
      const sumOf = (sec?: string) => invoice.lines.filter((x) => !sec || x.section === sec).reduce((n, x) => n + x.amount, 0);
      const checks = {
        lines_sum: sumOf(),
        total_ok: invoice.total != null ? Math.abs(sumOf() - invoice.total) < 1 : null,
        subtotals: invoice.subtotals.map((s) => ({ name: s.name, printed: s.amount, sum: sumOf(s.section), ok: Math.abs(sumOf(s.section) - s.amount) < 1 })),
      };
      return json({ invoice, checks });
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) return json({ error: "AI 키가 맞지 않아요" }, 502);
      if (e instanceof Anthropic.RateLimitError) return json({ error: "AI가 잠시 막혔어요(요청이 많음) — 조금 뒤에 다시 해 주세요" }, 502);
      if (e instanceof Anthropic.APIError) return json({ error: `청구서 읽기 실패 (${e.status ?? ""} ${String(e.message).slice(0, 120)})` }, 502);
      return json({ error: `청구서 읽기 실패 (${String((e as Error)?.message ?? e).slice(0, 120)})` }, 502);
    }
  }

  if (action === "img_list") {
    const res = await rest("cn_cost_imgs?select=shipment_id,invoice_no,by_name,at&order=shipment_id.asc&limit=1000");
    if (!res.ok) return json({ error: "청구서 사진 목록을 읽지 못했어요" }, 502);
    const rows = (await res.json()) as Record<string, unknown>[];
    return json({ rows: rows.map((r) => ({ shipment_id: Number(r.shipment_id), invoice_no: r.invoice_no ?? null, by: r.by_name ?? null, at: r.at ?? null })) });
  }

  const sid = shipId(b.shipment_id);
  if (action === "img_get" || action === "img_save" || action === "img_del") {
    if (sid == null) return json({ error: "입고 건 번호가 올바르지 않아요" }, 400);
  }
  if (action === "img_get") {
    const res = await rest(`cn_cost_imgs?shipment_id=eq.${sid}&select=img,w,h,invoice_no,by_name,at`);
    if (!res.ok) return json({ error: "청구서 사진을 읽지 못했어요" }, 502);
    const r = ((await res.json()) as Record<string, unknown>[])[0];
    return json(r ? { img: r.img, w: r.w, h: r.h, invoice_no: r.invoice_no ?? null, by: r.by_name ?? null, at: r.at } : { img: null });
  }
  if (action === "img_save") {
    const img = jpegOf(b.img);
    if (!img) return json({ error: "사진을 저장하지 못했어요 — JPG로 줄인 사진만 받을 수 있어요" }, 400);
    const sh = await rest(`cn_shipments?id=eq.${sid}&select=id`);
    if (!sh.ok) return json({ error: "입고 건을 확인하지 못했어요" }, 502);
    if (!((await sh.json()) as unknown[]).length) return json({ error: "없는 입고 건이에요" }, 404);
    const dim = (v: unknown) => { const n = Number(v); return Number.isInteger(n) && n > 0 && n < 20000 ? n : null; };
    const res = await rest("cn_cost_imgs?on_conflict=shipment_id", {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ shipment_id: sid, img: `data:image/jpeg;base64,${img.data}`, w: dim(b.w), h: dim(b.h), invoice_no: String(b.invoice_no ?? "").replace(/\s+/g, " ").trim().slice(0, 60) || null, by_id: me.id, by_name: me.name, at: new Date().toISOString() }),
    });
    if (!res.ok) return json({ error: "사진을 저장하지 못했어요" }, 502);
    return json({ ok: true });
  }
  if (action === "img_del") {
    const res = await rest(`cn_cost_imgs?shipment_id=eq.${sid}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
    if (!res.ok) return json({ error: "사진을 지우지 못했어요" }, 502);
    return json({ ok: true });
  }
  return json({ error: "알 수 없는 요청입니다" }, 400);
});
