// Supabase Edge Function "lookup"
// Zoekt een productnaam bij een EAN-barcode via Google (SerpApi) en onthoudt het resultaat
// in de tabel barcode_cache, zodat elke barcode maar één keer een zoekopdracht kost.
//
// Nodig: secret SERPAPI_KEY (Supabase → Edge Functions → Secrets).
// SUPABASE_URL en SUPABASE_SERVICE_ROLE_KEY zijn automatisch beschikbaar.
// Laat "Verify JWT" AAN: alleen ingelogde gebruikers van de app kunnen deze functie gebruiken.

import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// Winkel- en sitenamen die we uit zoekresultaat-titels verwijderen.
const SHOP_WORDS = [
  "bol.com", "bol", "amazon", "amazon.nl", "amazon.de", "amazon.com", "amazon.fr", "ebay", "kruidvat", "action",
  "douglas", "ici paris xl", "ici paris", "trekpleister", "etos", "hema", "zalando", "notino", "lookfantastic",
  "nailshop", "nail shop", "nagelstudio", "beautyshop", "webshop", "online kopen", "kopen", "bestellen",
  "gratis verzending", "goedkoop", "aanbieding", "barcode", "ean", "gtin", "upc", "price", "prijs", "review",
];
const SEP = /\s+[|–—·•»]\s+|\s+-\s+|\s*::\s*/;

function cleanTitle(title: string, ean: string): string {
  let t = String(title || "")
    .replace(new RegExp(ean, "g"), " ")
    .replace(/\b(EAN|GTIN|UPC|SKU|Art(?:ikel)?\.?\s*nr\.?)\s*[:#]?\s*\d*/gi, " ")
    .replace(/\.\.\.|…/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Kies het langste deel dat geen winkelnaam is.
  const parts = t.split(SEP).map((p) => p.replace(/^[\s,:;|–—-]+|[\s,:;|–—-]+$/g, "").trim()).filter(Boolean);
  const good = parts.filter((p) => {
    const l = p.toLowerCase();
    return p.length > 2 && !SHOP_WORDS.some((w) => l === w || l.startsWith(w + " ") && l.length < w.length + 12)
      && !/^www\.|\.(com|nl|be|de|fr|co\.uk)$/i.test(p);
  });
  // Delen samenvoegen: "Merk - Product - Kleur" wordt "Merk Product Kleur".
  t = good.join(" ");
  t = t.replace(/^[\s,:;|–—-]+|[\s,:;|–—-]+$/g, "")
    .replace(/^(koop|buy|bestel|shop)\s+/i, "")
    .replace(/\s+(online\s+)?(kopen|bestellen|online|shop)$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return t;
}

const tokens = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1);

// Kies de naam waar de meeste zoekresultaten het over eens zijn.
function pickConsensus(cands: string[]): { name: string; alternatives: string[] } {
  const uniq: string[] = [];
  for (const c of cands) if (c && c.length >= 3 && !uniq.some((u) => u.toLowerCase() === c.toLowerCase())) uniq.push(c);
  if (!uniq.length) return { name: "", alternatives: [] };
  const sets = uniq.map((c) => new Set(tokens(c)));
  const scores = uniq.map((c, i) => {
    let s = 0;
    sets.forEach((o, j) => {
      if (i === j) return;
      const inter = [...sets[i]].filter((w) => o.has(w)).length;
      s += inter / Math.max(1, Math.min(sets[i].size, o.size));
    });
    const len = c.length;
    const lenPenalty = len > 90 ? 0.5 : len < 8 ? 0.5 : 0; // te lang of te kort
    return s - lenPenalty - i * 0.05; // lichte voorkeur voor hogere zoekresultaten
  });
  const order = uniq.map((c, i) => i).sort((a, b) => scores[b] - scores[a]);
  return { name: uniq[order[0]], alternatives: order.map((i) => uniq[i]).slice(0, 6) };
}

// Merk raden: het woord(en) aan het begin dat in de meeste kandidaten terugkomt.
function guessBrand(cands: string[]): string {
  const counts = new Map<string, number>();
  for (const c of cands) {
    const w = c.split(/\s+/);
    for (const n of [2, 1]) {
      if (w.length > n) {
        const k = w.slice(0, n).join(" ");
        if (/^[\p{L}][\p{L}\p{N}&'.-]*( [\p{L}\p{N}&'.-]+)?$/u.test(k)) counts.set(k.toLowerCase() + "|" + k, (counts.get(k.toLowerCase() + "|" + k) || 0) + 1);
      }
    }
  }
  const byLower = new Map<string, { label: string; n: number }>();
  for (const [key, n] of counts) {
    const [low, label] = key.split("|");
    const cur = byLower.get(low);
    byLower.set(low, { label: cur?.label || label, n: (cur?.n || 0) + n });
  }
  const best = [...byLower.values()].filter((x) => x.n >= 2).sort((a, b) => b.n - a.n || b.label.length - a.label.length)[0];
  return best?.label || "";
}

async function serpLookup(ean: string, key: string) {
  const url = new URL("https://serpapi.com/search.json");
  url.search = new URLSearchParams({ engine: "google", q: ean, gl: "be", hl: "nl", num: "10", api_key: key }).toString();
  const r = await fetch(url);
  if (!r.ok) throw new Error("Zoekdienst gaf fout " + r.status);
  const d = await r.json();
  const cands: string[] = [];
  let image = "";
  if (d.knowledge_graph?.title) cands.push(cleanTitle(d.knowledge_graph.title, ean));
  for (const s of d.shopping_results || []) { cands.push(cleanTitle(s.title, ean)); image ||= s.thumbnail || ""; }
  for (const s of d.immersive_products || []) { cands.push(cleanTitle(s.title, ean)); image ||= s.thumbnail || ""; }
  for (const o of (d.organic_results || []).slice(0, 8)) { cands.push(cleanTitle(o.title, ean)); image ||= o.thumbnail || ""; }
  image ||= d.inline_images?.[0]?.thumbnail || d.knowledge_graph?.header_images?.[0]?.image || "";
  const { name, alternatives } = pickConsensus(cands);
  if (!name) return null;
  return { source: "Google", name, brand: guessBrand(alternatives), image, alternatives };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const { barcode } = await req.json();
    const ean = String(barcode || "").trim();
    if (!/^\d{6,14}$/.test(ean)) return json({ error: "Ongeldige barcode" }, 400);

    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const { data: cached } = await admin.from("barcode_cache").select("data").eq("barcode", ean).maybeSingle();
    if (cached?.data) return json({ ...cached.data, cached: true });

    const key = Deno.env.get("SERPAPI_KEY");
    if (!key) return json({ error: "SERPAPI_KEY ontbreekt in de Supabase secrets" }, 500);

    const result = await serpLookup(ean, key);
    if (result) await admin.from("barcode_cache").upsert({ barcode: ean, data: result });
    return json(result || { notFound: true });
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
