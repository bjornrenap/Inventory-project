// Haalt de productcatalogus van de Pink Gellac-webshop op (naam, kleurnummer, foto, EAN)
// en schrijft catalog/pinkgellac.json. Werkt incrementeel: alleen nieuwe of gewijzigde
// producten worden opnieuw opgevraagd. Gebruik: node scripts/update-pinkgellac.mjs
//
// Faalt nooit hard: bij een netwerkfout blijft de bestaande catalogus behouden.

import fs from "node:fs";
import path from "node:path";

const BASE = "https://pinkgellac.com";
const DIR = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "catalog");
const OUT = path.join(DIR, "pinkgellac.json"); // wat de app laadt: barcode → product
const STATE = path.join(DIR, "pinkgellac-state.json"); // welke producten al opgehaald zijn
const DELAY_MS = 400; // vriendelijk tempo voor hun server
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0 (inventaris-app catalogus)", Accept: "application/json" } });
      if (r.status === 404) return null;
      if (r.status === 429) { await sleep(5000 * (i + 1)); continue; }
      if (!r.ok) throw new Error("HTTP " + r.status);
      return await r.json();
    } catch (e) {
      if (i === tries - 1) throw e;
      await sleep(1500 * (i + 1));
    }
  }
  return null;
}

const smallImage = (src) => {
  if (!src) return "";
  const u = src.startsWith("//") ? "https:" + src : src;
  return u + (u.includes("?") ? "&" : "?") + "width=240";
};

function afwerking(type, title) {
  const t = (type + " " + title).toLowerCase();
  if (t.includes("cat eye")) return "Cat eye";
  if (t.includes("top coat")) return "Top coat";
  if (t.includes("base coat") || t.includes("rubber base") || t.includes("build it base")) return "Base coat";
  if (t.includes("glitter")) return "Glitter";
  if (t.includes("matte") || t.includes(" mat ")) return "Mat";
  return "";
}

async function main() {
  const read = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return {}; } };
  const old = { products: read(STATE).products || {}, items: read(OUT).items || {} };

  // 1. Productlijst (zonder barcodes) – 250 per pagina.
  const list = [];
  for (let page = 1; page < 40; page++) {
    const d = await getJson(`${BASE}/products.json?limit=250&page=${page}`);
    const ps = d?.products || [];
    if (!ps.length) break;
    list.push(...ps);
    await sleep(DELAY_MS);
  }
  if (!list.length) throw new Error("Lege productlijst");

  // 2. Per nieuw/gewijzigd product de details met barcodes ophalen.
  const products = {};
  let fetched = 0;
  for (const p of list) {
    const prev = old.products[p.id];
    // Barcodes veranderen (bijna) nooit: enkel nieuwe producten ophalen.
    if (prev) { products[p.id] = prev; continue; }
    const d = await getJson(`${BASE}/products/${p.handle}.js`);
    await sleep(DELAY_MS);
    fetched++;
    if (!d) { products[p.id] = { v: [], t: p.product_type || "" }; continue; }
    const img = smallImage(d.featured_image || p.images?.[0]?.src);
    products[p.id] = {
      v: (d.variants || []).filter((v) => v.barcode).map((v) => ({
        b: String(v.barcode).trim(),
        n: d.variants.length > 1 && v.title !== "Default Title" ? `${d.title} – ${v.title}` : d.title,
        s: v.sku || "",
        i: smallImage(v.featured_image?.src) || img,
      })),
      t: p.product_type || "",
    };
    if (fetched % 50 === 0) console.log(`  ${fetched} producten opgehaald...`);
  }

  // 3. Index op barcode. Oude items blijven bewaard (kleuren die uit het assortiment gaan).
  const items = { ...old.items };
  for (const p of Object.values(products)) {
    for (const v of p.v) {
      if (!/^\d{8,14}$/.test(v.b)) continue;
      const m = v.n.match(/^(\d{2,4})\s+(.+)$/); // "481 Nutmeg Noir" → nummer + naam
      items[v.b] = {
        n: v.n,
        i: v.i,
        t: p.t,
        ...(m ? { kn: m[1], k: m[2] } : {}),
        ...(afwerking(p.t, v.n) ? { a: afwerking(p.t, v.n) } : {}),
      };
    }
  }

  const out = { brand: "Pink Gellac", source: BASE, updated: new Date().toISOString(), count: Object.keys(items).length, items };
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out));
  fs.writeFileSync(STATE, JSON.stringify({ products }));
  console.log(`Klaar: ${list.length} producten, ${fetched} opnieuw opgehaald, ${out.count} barcodes.`);
}

main().catch((e) => {
  console.error("Catalogus bijwerken mislukt, bestaande catalogus blijft behouden:", e.message);
  process.exit(0);
});
