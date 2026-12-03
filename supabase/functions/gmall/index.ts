// ═══════════════════════════════════════════════
// 해외몰 관리 (2026-12-03) — 일문몰·영문몰을 국문몰에 맞추는 메뉴(#gmall)의 서버 쪽
//   POST { action: "translate", items: [{ kind, ko, context? }], glossary? } → { items: [{ ja, en }] }
//     · glossary(선택, 12,000자까지): 일본어 의류 용어 표 같은 참고 글 — 상품 이름 번역 때 맥이 같이 보낸다
//     · 관리자만. 게시판 동기화(대표 맥의 ~/daily-ops boardsync)가 사전·규칙으로 못 바꾼 짧은 말만 보낸다(출고일 안내의 옵션·출고예정일 등).
//     · 카페24에는 아무것도 보내지 않는다(번역만 돌려준다 — 올리는 일은 맥이 한다).
// 필요 secrets: ANTHROPIC_API_KEY
// ═══════════════════════════════════════════════
import Anthropic from "npm:@anthropic-ai/sdk";
import { z } from "npm:zod";
import { zodOutputFormat } from "npm:@anthropic-ai/sdk/helpers/zod";
import { handleOptions, json, verifyAuthToken } from "../_shared/util.ts";

const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const MODEL = "claude-opus-5-5";
const MAX_ITEMS = 80, MAX_LEN = 300;

const Out = z.object({ items: z.array(z.object({ ja: z.string(), en: z.string() })) });

const SYSTEM = `You translate short Korean strings from a Korean women's fashion online shop (Danarobe) into Japanese and English for its Japanese and English storefronts.
Write the way Japanese and English-language online apparel shops actually write: natural, concise, shop-floor wording — not literal word-for-word translation. Never leave Korean characters in the output.

Each input has a "kind":
- "상품명": a product name. Translate it the way a shop would list it. Keep parenthesised tags such as "(2 colors)" and keep made-up item names (e.g. 르메, 멜빈) as transliterations (ルメ / Leme).
- "옵션 이름": the label of an option group (컬러 = カラー / Color, 사이즈 = サイズ / Size, 기장 = 着丈 / Length, 버전 = バージョン / Version).
- "옵션": an option value (colour, size, length). Keep it as short as a dropdown entry. Notes in parentheses are translated too, briefly (안감있음 = 裏地あり / lined, 당일발송 = 即日発送 / same-day shipping, 키155이하추천 = 身長155cm以下におすすめ / recommended for 155 cm and under). Denim washes: 진청 = 濃紺 / Dark wash, 중청 = ミドルブルー / Mid wash, 연청 = ライトブルー / Light wash, 흑청 = ブラックデニム / Black denim. 먹색 = 墨黒 / Ink black. 메란지 = 杢グレー / Heather gray. Different Korean values must get different translations. Colours use the usual shop names (차콜 = チャコール / Charcoal, 소라 = スカイブルー / Sky blue, 연베이지 = ライトベージュ / Light beige).
- "출고예정일": when a delayed item will ship. "제목" / "기준 줄": the title or heading line of the daily shipping-delay notice.

Conventions:
- 출고 = 発送 / ships. 일부 출고 = 一部発送 / partially shipping. 순차 출고 = 順次発送 / shipping in order. 입고 = 入荷 / restock. 미정 = 未定 / to be confirmed.
- Dates written like 12/8 stay "12/8" in Japanese and become "Dec 8" in English. "12월 중순" = 12月中旬 / Mid-Dec.
- 기모 = 裏起毛 / fleece-lined. 밴딩 = ウエストゴム / elastic waist. 맨투맨 = スウェット / sweatshirt. 원피스 = ワンピース / dress. 니트 = ニット / knit.
- Korean women's sizes such as 55, 66, 77 are written 韓国サイズ55〜66 / KR 55-66. "N사이즈" = Nサイズ / Size N. 롱버전 = ロング丈 / Long ver. 숏버전 = ショート丈 / Short ver.

Return one object per input, in the same order.`;

Deno.serve(async (req) => {
  const opt = handleOptions(req);
  if (opt) return opt;
  const me = await verifyAuthToken(req);
  if (!me) return json({ error: "로그인이 필요합니다" }, 401);
  if (me.role !== "admin") return json({ error: "접근 권한이 없습니다" }, 403);
  if (req.method !== "POST") return json({ error: "POST로 호출해주세요" }, 405);
  const body = await req.json().catch(() => ({})) as Record<string, unknown>;

  if (body.action === "translate") {
    const raw = Array.isArray(body.items) ? body.items : [];
    const items = raw.slice(0, MAX_ITEMS).map((x) => {
      const r = (x ?? {}) as Record<string, unknown>;
      return { kind: String(r.kind ?? "").slice(0, 20), ko: String(r.ko ?? "").slice(0, MAX_LEN), ...(r.context ? { context: String(r.context).slice(0, MAX_LEN) } : {}) };
    }).filter((x) => x.ko);
    if (!items.length || items.length !== raw.length) return json({ error: `번역할 말은 1~${MAX_ITEMS}개, 한 개에 ${MAX_LEN}자까지예요` }, 400);
    if (!ANTHROPIC_API_KEY) return json({ error: "AI 번역 키(ANTHROPIC_API_KEY)가 서버에 없어요" }, 503);
    const glossary = String(body.glossary ?? "").slice(0, 12000);
    try {
      const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
      const res = await client.messages.parse({
        model: MODEL,
        max_tokens: 16000,
        system: SYSTEM,
        messages: [{ role: "user", content: `${glossary ? `Reference glossary (Korean → wording Japanese apparel shops actually use; follow it for Japanese):\n${glossary}\n\n` : ""}Translate these ${items.length} inputs:\n${JSON.stringify(items)}` }],
        output_config: { effort: "low", format: zodOutputFormat(Out) },
      });
      if (res.stop_reason === "refusal") return json({ error: "AI가 번역을 거절했어요" }, 502);
      const out = res.parsed_output?.items;
      if (!out || out.length !== items.length) return json({ error: "AI 번역 결과의 개수가 맞지 않아요" }, 502);
      return json({ items: out.map((x) => ({ ja: x.ja.trim(), en: x.en.trim() })) });
    } catch (e) {
      if (e instanceof Anthropic.AuthenticationError) return json({ error: "AI 번역 키가 맞지 않아요" }, 502);
      if (e instanceof Anthropic.RateLimitError) return json({ error: "AI 번역이 잠시 막혔어요(요청이 많음) — 조금 뒤에 다시 눌러 주세요" }, 502);
      if (e instanceof Anthropic.APIError) return json({ error: `AI 번역 실패 (${e.status ?? ""} ${String(e.message).slice(0, 120)})` }, 502);
      return json({ error: `AI 번역 실패 (${String((e as Error)?.message ?? e).slice(0, 120)})` }, 502);
    }
  }
  return json({ error: "알 수 없는 요청입니다" }, 400);
});
