// Inventaris – barcode-inventaris voor collecties (bordspellen, voeding, gellak, ...)
// Werkt lokaal (localStorage) of gedeeld via Supabase (zie README.md).

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : "id-" + Date.now().toString(36) + Math.random().toString(36).slice(2));
const nowIso = () => new Date().toISOString();

// ---------------------------------------------------------------- types
const TYPES = {
  bordspel: {
    label: "Bordspellen", emoji: "🎲",
    fields: [
      { k: "spelers", label: "Aantal spelers", ph: "2-4" },
      { k: "speelduur", label: "Speelduur", ph: "45 min" },
      { k: "leeftijd", label: "Leeftijd", ph: "10+" },
      { k: "uitgeleend", label: "Uitgeleend aan", ph: "Naam" },
    ],
    lookup: ["upc", "opf", "off"],
  },
  voeding: {
    label: "Voeding", emoji: "🥫",
    fields: [
      { k: "houdbaar", label: "Houdbaar tot", type: "date" },
      { k: "locatie", label: "Locatie", type: "select", options: ["", "Voorraadkast", "Koelkast", "Diepvries", "Kelder", "Garage"] },
      { k: "inhoud", label: "Inhoud", ph: "500 g" },
    ],
    lookup: ["off", "obf", "opf", "upc"],
  },
  gellak: {
    label: "Gellak", emoji: "💅",
    fields: [
      { k: "kleur", label: "Kleurnaam", ph: "Ruby red" },
      { k: "kleurhex", label: "Kleur", type: "color" },
      { k: "kleurnummer", label: "Kleurnummer", ph: "123" },
      { k: "afwerking", label: "Afwerking", type: "select", options: ["", "Glans", "Mat", "Glitter", "Shimmer", "Cat eye", "Base coat", "Top coat"] },
    ],
    lookup: ["obf", "upc", "off", "opf"],
  },
  anders: {
    label: "Anders", emoji: "📦",
    fields: [{ k: "locatie", label: "Locatie", ph: "Kast, zolder..." }],
    lookup: ["off", "obf", "opf", "upc"],
  },
};
const typeOf = (c) => TYPES[c?.type] || TYPES.anders;

// ---------------------------------------------------------------- config
// Houd enkel https://xxxx.supabase.co over (zonder /rest/v1/ of andere paden).
function cleanUrl(u) {
  u = (u || "").trim();
  try { return new URL(u).origin; } catch { return u.replace(/\/+$/, ""); }
}
function getConfig() {
  const file = window.INVENTARIS_CONFIG || {};
  let local = {};
  try { local = JSON.parse(localStorage.getItem("inv_config") || "{}"); } catch {}
  const url = cleanUrl(local.supabaseUrl || file.supabaseUrl);
  const key = (local.supabaseAnonKey || file.supabaseAnonKey || "").trim();
  return { supabaseUrl: url, supabaseAnonKey: key, fromFile: !!(file.supabaseUrl && !local.supabaseUrl) };
}
function consumeSetupHash() {
  const m = location.hash.match(/^#setup=(.+)$/);
  if (!m) return;
  try {
    const cfg = JSON.parse(decodeURIComponent(escape(atob(decodeURIComponent(m[1])))));
    if (cfg.supabaseUrl && cfg.supabaseAnonKey) {
      localStorage.setItem("inv_config", JSON.stringify({ supabaseUrl: cfg.supabaseUrl, supabaseAnonKey: cfg.supabaseAnonKey }));
    }
  } catch (e) { console.warn("Ongeldige setup-link", e); }
  history.replaceState(null, "", location.pathname + location.search);
}

// ---------------------------------------------------------------- stores
class LocalStore {
  constructor() {
    this.kind = "local";
    this.listeners = [];
    window.addEventListener("storage", (e) => { if (e.key === "inv_data") this.emit(); });
  }
  read() {
    try { return JSON.parse(localStorage.getItem("inv_data")) || { collections: [], items: [] }; }
    catch { return { collections: [], items: [] }; }
  }
  write(d) { localStorage.setItem("inv_data", JSON.stringify(d)); this.emit(); }
  emit() { this.listeners.forEach((f) => f()); }
  subscribe(f) { this.listeners.push(f); }
  async loadAll() { return this.read(); }
  async upsertCollection(c) { const d = this.read(); const i = d.collections.findIndex((x) => x.id === c.id); i >= 0 ? (d.collections[i] = c) : d.collections.push(c); this.write(d); }
  async deleteCollection(id) { const d = this.read(); d.collections = d.collections.filter((x) => x.id !== id); d.items = d.items.filter((x) => x.collection_id !== id); this.write(d); }
  async upsertItem(it) { const d = this.read(); const i = d.items.findIndex((x) => x.id === it.id); i >= 0 ? (d.items[i] = it) : d.items.push(it); this.write(d); }
  async deleteItem(id) { const d = this.read(); d.items = d.items.filter((x) => x.id !== id); this.write(d); }
  async bulkImport(data) { const d = this.read(); for (const c of data.collections || []) { const i = d.collections.findIndex((x) => x.id === c.id); i >= 0 ? (d.collections[i] = c) : d.collections.push(c); } for (const it of data.items || []) { const i = d.items.findIndex((x) => x.id === it.id); i >= 0 ? (d.items[i] = it) : d.items.push(it); } this.write(d); }
}

class SupaStore {
  constructor(client) { this.kind = "supabase"; this.client = client; this.channel = null; }
  check({ error }) { if (error) throw new Error(error.message); }
  async loadAll() {
    const [c, i] = await Promise.all([
      this.client.from("collections").select("*"),
      this.client.from("items").select("*"),
    ]);
    this.check(c); this.check(i);
    return { collections: c.data, items: i.data };
  }
  subscribe(f) {
    if (this.channel) this.client.removeChannel(this.channel);
    this.channel = this.client.channel("inventaris")
      .on("postgres_changes", { event: "*", schema: "public", table: "collections" }, f)
      .on("postgres_changes", { event: "*", schema: "public", table: "items" }, f)
      .subscribe((status) => setSync(status === "SUBSCRIBED" ? "live" : status === "CHANNEL_ERROR" ? "offline" : null));
  }
  async upsertCollection(c) { this.check(await this.client.from("collections").upsert(c)); }
  async deleteCollection(id) { this.check(await this.client.from("collections").delete().eq("id", id)); }
  async upsertItem(it) { this.check(await this.client.from("items").upsert(it)); }
  async deleteItem(id) { this.check(await this.client.from("items").delete().eq("id", id)); }
  async bulkImport(data) {
    if (data.collections?.length) this.check(await this.client.from("collections").upsert(data.collections));
    if (data.items?.length) this.check(await this.client.from("items").upsert(data.items));
  }
}

// ---------------------------------------------------------------- state
const state = {
  store: null,
  client: null,
  user: null,
  collections: [],
  items: [],
  search: "",
  sort: "naam",
};
let scanner = null;
const pendingCodes = new Set();

function setSync(s) {
  const b = $("#syncBadge");
  if (!state.store || state.store.kind === "local") { b.textContent = "lokaal"; return; }
  if (s === "live") b.textContent = "● gedeeld";
  else if (s === "offline") b.textContent = "offline";
}

async function refresh() {
  try {
    const d = await state.store.loadAll();
    state.collections = d.collections || [];
    state.items = d.items || [];
    render();
  } catch (e) {
    toast("Laden mislukt: " + e.message);
  }
}
let refreshTimer;
const refreshSoon = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 250); };

// ---------------------------------------------------------------- ui helpers
function toast(msg, ms = 2600) {
  const t = $("#toast");
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), ms);
}
function openModal(html) {
  $("#modalCard").innerHTML = html;
  $("#modal").hidden = false;
  return $("#modalCard");
}
async function closeModal() {
  await stopScanner();
  $("#modal").hidden = true;
  $("#modalCard").innerHTML = "";
}
$("#modal").addEventListener("click", (e) => { if (e.target.id === "modal") closeModal(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#modal").hidden) closeModal(); });

function confirmBox(text, okLabel = "Verwijderen") {
  return new Promise((resolve) => {
    const m = openModal(`<h2>Zeker?</h2><p>${esc(text)}</p>
      <div class="actions"><button class="btn" data-a="no">Annuleren</button><button class="btn primary" data-a="yes">${esc(okLabel)}</button></div>`);
    $('[data-a="no"]', m).onclick = () => { closeModal(); resolve(false); };
    $('[data-a="yes"]', m).onclick = () => { closeModal(); resolve(true); };
  });
}
async function run(fn) {
  try { await fn(); } catch (e) { console.error(e); toast("Fout: " + e.message, 4000); }
}

// ---------------------------------------------------------------- routing
function currentRoute() {
  const m = location.hash.match(/^#\/c\/(.+)$/);
  return m ? { view: "collection", id: decodeURIComponent(m[1]) } : { view: "home" };
}
window.addEventListener("hashchange", () => { closeModal(); render(); });
$("#backBtn").onclick = () => { location.hash = ""; };
$("#settingsBtn").onclick = () => openSettings();

function render() {
  if (!state.store) return;
  const r = currentRoute();
  const col = r.view === "collection" ? state.collections.find((c) => c.id === r.id) : null;
  if (r.view === "collection" && col) renderCollection(col);
  else renderHome();
}

// ---------------------------------------------------------------- home
function renderHome() {
  $("#title").textContent = "Inventaris";
  $("#backBtn").hidden = true;
  const cols = [...state.collections].sort((a, b) => a.name.localeCompare(b.name, "nl"));
  const v = $("#view");
  v.innerHTML = `
    ${state.store.kind === "local" ? `<div class="card muted">Je gebruikt de app nu <b>lokaal</b> (alleen op dit toestel). Om de inventaris met je partner te delen: ⚙︎ Instellingen → Supabase koppelen.</div>` : ""}
    <div class="grid">
      ${cols.map((c) => {
        const its = state.items.filter((i) => i.collection_id === c.id);
        const qty = its.reduce((s, i) => s + (Number(i.quantity) || 0), 0);
        return `<button class="coll" data-id="${esc(c.id)}">
          <span class="emoji">${typeOf(c).emoji}</span>
          <span class="name">${esc(c.name)}</span>
          <span class="meta">${typeOf(c).label} · ${its.length} items · ${qty} stuks</span>
        </button>`;
      }).join("")}
      <button class="coll add" id="addColl">+ Nieuwe collectie</button>
    </div>`;
  $$(".coll[data-id]", v).forEach((b) => (b.onclick = () => (location.hash = "#/c/" + encodeURIComponent(b.dataset.id))));
  $("#addColl").onclick = () => editCollection();
}

function editCollection(col) {
  const isNew = !col;
  col = col || { id: uid(), name: "", type: null, created_at: nowIso() };
  let type = col.type;
  const m = openModal(`
    <h2>${isNew ? "Nieuwe collectie" : "Collectie bewerken"}</h2>
    <label>Naam</label>
    <input id="cName" value="${esc(col.name)}" placeholder="bv. Voorraadkast, Gellak van mama...">
    <label>Soort artikelen <b style="color:var(--danger)">*</b></label>
    ${isNew ? `<p class="muted" style="margin:0 0 6px">Kies wat voor artikelen in deze lijst komen. Zo zoekt de app bij het scannen in de juiste databank en krijg je de juiste velden.</p>` : ""}
    <div class="seg" id="cType">
      ${Object.entries(TYPES).map(([k, t]) => `<button type="button" data-t="${k}" class="${k === type ? "on" : ""}">${t.emoji} ${t.label}</button>`).join("")}
    </div>
    <div class="actions">
      ${isNew ? "" : `<button class="btn danger" id="cDel">Verwijderen</button><span class="spacer"></span>`}
      <button class="btn" id="cCancel">Annuleren</button>
      <button class="btn primary" id="cSave" ${type ? "" : "disabled"}>Opslaan</button>
    </div>`);
  $$("#cType button", m).forEach((b) => (b.onclick = () => {
    type = b.dataset.t;
    $$("#cType button", m).forEach((x) => x.classList.toggle("on", x === b));
    $("#cSave").disabled = false;
    if (!$("#cName").value.trim() && isNew) $("#cName").placeholder = "bv. " + TYPES[type].label;
  }));
  $("#cCancel").onclick = closeModal;
  $("#cSave").onclick = () => run(async () => {
    if (!TYPES[type]) return toast("Kies eerst de soort artikelen.");
    const name = $("#cName").value.trim() || TYPES[type].label;
    const c = { ...col, name, type };
    await state.store.upsertCollection(c);
    await closeModal();
    await refresh();
    if (isNew) location.hash = "#/c/" + encodeURIComponent(c.id);
  });
  if (!isNew) $("#cDel").onclick = async () => {
    const n = state.items.filter((i) => i.collection_id === col.id).length;
    if (await confirmBox(`Collectie "${col.name}" en alle ${n} items verwijderen?`)) run(async () => {
      await state.store.deleteCollection(col.id);
      location.hash = "";
      await refresh();
    });
  };
  setTimeout(() => $("#cName")?.focus(), 50);
}

// ---------------------------------------------------------------- collection
function expiryTag(d) {
  if (!d) return "";
  const days = Math.floor((new Date(d + "T00:00:00") - new Date(new Date().toDateString())) / 86400000);
  const nice = new Date(d + "T00:00:00").toLocaleDateString("nl-BE", { day: "numeric", month: "short", year: "numeric" });
  if (days < 0) return `<span class="tag bad">Verlopen ${nice}</span>`;
  if (days <= 14) return `<span class="tag warn">THT ${nice}</span>`;
  return `<span class="tag">THT ${nice}</span>`;
}

function itemSubline(it, col) {
  const x = it.extra || {};
  const parts = [];
  if (it.brand) parts.push(esc(it.brand));
  if (col.type === "gellak") {
    if (x.kleur || x.kleurhex) parts.push(`${x.kleurhex ? `<span class="swatch" style="background:${esc(x.kleurhex)}"></span>` : ""}${esc(x.kleur || "")}${x.kleurnummer ? " #" + esc(x.kleurnummer) : ""}`);
    if (x.afwerking) parts.push(esc(x.afwerking));
  } else if (col.type === "bordspel") {
    if (x.spelers) parts.push(esc(x.spelers) + " spelers");
    if (x.speelduur) parts.push(esc(x.speelduur));
    if (x.uitgeleend) parts.push(`<span class="tag warn">Uitgeleend: ${esc(x.uitgeleend)}</span>`);
  } else if (col.type === "voeding") {
    if (x.inhoud) parts.push(esc(x.inhoud));
    if (x.locatie) parts.push(esc(x.locatie));
    if (x.houdbaar) parts.push(expiryTag(x.houdbaar));
  } else if (x.locatie) parts.push(esc(x.locatie));
  return parts.join(" · ");
}

function renderCollection(col) {
  const T = typeOf(col);
  $("#title").textContent = `${T.emoji} ${col.name}`;
  $("#backBtn").hidden = false;
  const q = state.search.toLowerCase();
  let its = state.items.filter((i) => i.collection_id === col.id);
  const totalQty = its.reduce((s, i) => s + (Number(i.quantity) || 0), 0);
  const totalCount = its.length;
  if (q) its = its.filter((i) => [i.name, i.brand, i.barcode, i.notes, ...Object.values(i.extra || {})].join(" ").toLowerCase().includes(q));
  const sorters = {
    naam: (a, b) => (a.name || "").localeCompare(b.name || "", "nl"),
    recent: (a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""),
    aantal: (a, b) => (b.quantity || 0) - (a.quantity || 0),
    houdbaar: (a, b) => (a.extra?.houdbaar || "9999").localeCompare(b.extra?.houdbaar || "9999"),
  };
  if (state.sort === "houdbaar" && col.type !== "voeding") state.sort = "naam";
  its.sort(sorters[state.sort] || sorters.naam);

  const v = $("#view");
  v.innerHTML = `
    <div class="toolbar">
      <input type="search" id="search" placeholder="Zoeken in ${esc(col.name)}..." value="${esc(state.search)}">
      <select id="sort" style="width:auto">
        <option value="naam">A–Z</option>
        <option value="recent">Recent</option>
        <option value="aantal">Aantal</option>
        ${col.type === "voeding" ? `<option value="houdbaar">Houdbaarheid</option>` : ""}
      </select>
      <button class="btn" id="collMenu" title="Collectie bewerken">⋯</button>
    </div>
    <p class="muted">${totalCount} items · ${totalQty} stuks</p>
    <div id="list">
      ${its.length ? its.map((it) => `
        <div class="item" data-id="${esc(it.id)}">
          ${it.image_url ? `<img src="${esc(it.image_url)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<div class="ph">${T.emoji}</div>`}
          <div class="info" data-a="edit">
            <div class="n">${esc(it.name || "(zonder naam)")}</div>
            <div class="s">${itemSubline(it, col) || `<span class="muted">${esc(it.barcode || "")}</span>`}</div>
          </div>
          <div class="qty">
            <button data-a="dec" aria-label="Eén minder">−</button>
            <span>${Number(it.quantity) || 0}</span>
            <button data-a="inc" aria-label="Eén meer">+</button>
          </div>
        </div>`).join("") : `<div class="empty">${q ? "Niets gevonden." : `Nog leeg. Tik op <b>Scan</b> om een barcode te scannen, of voeg iets handmatig toe.`}</div>`}
    </div>
    <button class="fab fab2" id="addManual">+ Handmatig</button>
    <button class="fab" id="scanBtn">📷 Scan</button>`;

  $("#sort").value = state.sort;
  $("#sort").onchange = (e) => { state.sort = e.target.value; render(); };
  const s = $("#search");
  s.oninput = (e) => {
    state.search = e.target.value;
    const pos = e.target.selectionStart;
    render();
    const ns = $("#search"); ns.focus(); ns.setSelectionRange(pos, pos);
  };
  $("#collMenu").onclick = () => openCollectionMenu(col);
  $("#addManual").onclick = () => openItemForm(col, null);
  $("#scanBtn").onclick = () => openScanner(col);
  $$("#list .item").forEach((row) => {
    const it = state.items.find((i) => i.id === row.dataset.id);
    $('[data-a="edit"]', row).onclick = () => openItemForm(col, it);
    $('[data-a="inc"]', row).onclick = () => changeQty(it, +1);
    $('[data-a="dec"]', row).onclick = () => changeQty(it, -1);
  });
}

function openCollectionMenu(col) {
  const m = openModal(`
    <h2>${esc(col.name)}</h2>
    <div class="actions" style="justify-content:stretch;flex-direction:column">
      <button class="btn" id="mEdit">✏️ Naam / soort wijzigen</button>
      <button class="btn" id="mCsv">⬇️ Exporteren als CSV (Excel)</button>
      <button class="btn" id="mClose">Sluiten</button>
    </div>`);
  $("#mEdit", m).onclick = () => editCollection(col);
  $("#mCsv", m).onclick = () => { exportCsv(col); closeModal(); };
  $("#mClose", m).onclick = closeModal;
}

async function changeQty(it, delta) {
  const q = Math.max(0, (Number(it.quantity) || 0) + delta);
  if (q === 0 && delta < 0) {
    if (!(await confirmBox(`"${it.name}" staat op 0. Helemaal verwijderen uit de collectie?`, "Verwijderen"))) {
      return run(() => saveItem({ ...it, quantity: 0 }));
    }
    return run(async () => { await state.store.deleteItem(it.id); await refresh(); });
  }
  run(() => saveItem({ ...it, quantity: q }));
}

async function saveItem(it) {
  const full = { ...it, updated_at: nowIso(), updated_by: state.user?.email || "lokaal" };
  // Optimistic update
  const i = state.items.findIndex((x) => x.id === full.id);
  i >= 0 ? (state.items[i] = full) : state.items.push(full);
  render();
  await state.store.upsertItem(full);
}

// ---------------------------------------------------------------- item form
function resizeImage(file, max = 320) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const r = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * r); c.height = Math.round(img.height * r);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL("image/jpeg", 0.75));
    };
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}

function fieldHtml(f, val) {
  const id = "x_" + f.k;
  if (f.type === "select") return `<label for="${id}">${esc(f.label)}</label><select id="${id}" data-k="${f.k}">${f.options.map((o) => `<option ${o === (val || "") ? "selected" : ""} value="${esc(o)}">${esc(o || "—")}</option>`).join("")}</select>`;
  if (f.type === "color") return `<label for="${id}">${esc(f.label)}</label><input type="color" id="${id}" data-k="${f.k}" value="${esc(val || "#cc3366")}" data-touched="${val ? 1 : ""}" style="height:44px;padding:4px">`;
  return `<label for="${id}">${esc(f.label)}</label><input type="${f.type || "text"}" id="${id}" data-k="${f.k}" value="${esc(val || "")}" placeholder="${esc(f.ph || "")}">`;
}

function openItemForm(col, it, prefill = {}) {
  const T = typeOf(col);
  const isNew = !it;
  it = it || { id: uid(), collection_id: col.id, barcode: "", name: "", brand: "", image_url: "", quantity: 1, notes: "", extra: {}, created_at: nowIso(), ...prefill };
  let image = it.image_url || "";
  const m = openModal(`
    <h2>${isNew ? "Toevoegen" : "Bewerken"}</h2>
    <div id="lookupMsg" class="muted"></div>
    <div id="alts" class="alts" hidden></div>
    <img id="fImgPrev" class="preview-img" ${image ? `src="${esc(image)}"` : "hidden"} referrerpolicy="no-referrer" alt="">
    <label for="fName">Naam</label>
    <input id="fName" value="${esc(it.name)}" placeholder="Naam">
    <label for="fBrand">Merk / uitgever</label>
    <input id="fBrand" value="${esc(it.brand)}">
    <div class="row">
      <div><label for="fBarcode">Barcode</label><input id="fBarcode" inputmode="numeric" value="${esc(it.barcode)}"></div>
      <div style="max-width:110px"><label for="fQty">Aantal</label><input id="fQty" type="number" min="0" value="${Number(it.quantity) || 0}"></div>
    </div>
    ${T.fields.map((f) => fieldHtml(f, it.extra?.[f.k])).join("")}
    <label for="fNotes">Notities</label>
    <textarea id="fNotes">${esc(it.notes)}</textarea>
    <label>Foto</label>
    <div class="row">
      <label class="btn small" style="text-align:center;margin:0;color:var(--primary)">📷 Foto nemen / kiezen
        <input type="file" id="fPhoto" accept="image/*" capture="environment" hidden></label>
      <button class="btn small" id="fImgDel" type="button" ${image ? "" : "hidden"}>Foto wissen</button>
    </div>
    ${!isNew && it.updated_by ? `<p class="muted">Laatst gewijzigd door ${esc(it.updated_by)} op ${new Date(it.updated_at).toLocaleString("nl-BE")}</p>` : ""}
    <div class="actions">
      ${isNew ? "" : `<button class="btn danger" id="fDel">Verwijderen</button><span class="spacer"></span>`}
      <button class="btn" id="fCancel">Annuleren</button>
      <button class="btn primary" id="fSave">Opslaan</button>
    </div>`);

  const setImage = (src) => {
    image = src || "";
    const p = $("#fImgPrev");
    if (image) { p.src = image; p.hidden = false; } else { p.removeAttribute("src"); p.hidden = true; }
    $("#fImgDel").hidden = !image;
  };
  $$('input[type="color"]', m).forEach((c) => c.addEventListener("input", () => (c.dataset.touched = "1")));
  $("#fPhoto").onchange = async (e) => { const f = e.target.files[0]; if (f) setImage(await resizeImage(f)); };
  $("#fImgDel").onclick = () => setImage("");
  $("#fCancel").onclick = closeModal;
  $("#fSave").onclick = () => run(async () => {
    const extra = { ...(it.extra || {}) };
    $$("[data-k]", m).forEach((el) => {
      if (el.type === "color" && !el.dataset.touched) return;
      const v = el.value.trim();
      if (v) extra[el.dataset.k] = v; else delete extra[el.dataset.k];
    });
    const item = {
      ...it,
      name: $("#fName").value.trim() || "(zonder naam)",
      brand: $("#fBrand").value.trim(),
      barcode: $("#fBarcode").value.trim(),
      quantity: Math.max(0, parseInt($("#fQty").value, 10) || 0),
      notes: $("#fNotes").value.trim(),
      image_url: image,
      extra,
    };
    await closeModal();
    await saveItem(item);
    toast(isNew ? `“${item.name}” toegevoegd` : "Opgeslagen");
  });
  if (!isNew) $("#fDel").onclick = async () => {
    if (await confirmBox(`"${it.name}" verwijderen?`)) run(async () => { await state.store.deleteItem(it.id); await refresh(); });
  };

  // Auto-lookup for a new scanned barcode
  if (isNew && it.barcode && !prefill.skipLookup) {
    $("#lookupMsg").textContent = "🔎 Product opzoeken...";
    lookupBarcode(it.barcode, col.type).then((p) => {
      if ($("#fBarcode")?.value !== it.barcode || !$("#lookupMsg")) return;
      if (!p) {
        brandByPrefix(it.barcode).then((b) => { if (b && $("#fBrand") && !$("#fBrand").value) $("#fBrand").value = b; });
        $("#lookupMsg").innerHTML = "Product niet gevonden – vul zelf de gegevens in. De app onthoudt het voor een volgende scan." +
          (lookupBarcode.lastError ? `<br><small>Google-opzoeking: ${esc(lookupBarcode.lastError)}</small>` : "") +
          `<br><a href="https://www.google.com/search?q=${encodeURIComponent(it.barcode)}" target="_blank" rel="noopener">Zoek op Google ↗</a> · <a href="https://www.bol.com/nl/nl/s/?searchtext=${encodeURIComponent(it.barcode)}" target="_blank" rel="noopener">Zoek op bol.com ↗</a>`;
        lookupBarcode.lastError = null;
        $("#fName").focus(); return;
      }
      $("#lookupMsg").textContent = `✓ Gevonden via ${p.source}. Controleer en sla op.`;
      if (!$("#fName").value) $("#fName").value = p.name || "";
      if (!$("#fBrand").value) $("#fBrand").value = p.brand || "";
      if (p.image && !image) setImage(p.image);
      const ex = { ...(p.inhoud ? { inhoud: p.inhoud } : {}), ...(p.extra || {}) };
      for (const [k, v] of Object.entries(ex)) { const el = $("#x_" + k); if (el && !el.value) el.value = v; }
      showAlternatives(p.alternatives);
    });
  } else if (isNew) setTimeout(() => $("#fName")?.focus(), 50);
}

// Alleen extra velden bewaren die bij de soort van de collectie horen.
function pickExtra(col, ex) {
  const keys = typeOf(col).fields.map((f) => f.k);
  return Object.fromEntries(Object.entries(ex || {}).filter(([k, v]) => keys.includes(k) && v));
}

function showAlternatives(alts) {
  const box = $("#alts");
  if (!box || !alts || alts.length < 2) return;
  box.innerHTML = `<span class="muted">Andere namen gevonden – tik om te kiezen:</span>` +
    alts.slice(0, 6).map((a) => `<button type="button" class="chip">${esc(a)}</button>`).join("");
  box.hidden = false;
  $$(".chip", box).forEach((b) => (b.onclick = () => { $("#fName").value = b.textContent; $$(".chip", box).forEach((x) => x.classList.toggle("on", x === b)); }));
}

// ---------------------------------------------------------------- barcode lookup
async function fetchJson(url, ms = 7000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; } finally { clearTimeout(t); }
}
const FACTS = {
  off: ["Open Food Facts", "https://world.openfoodfacts.org"],
  obf: ["Open Beauty Facts", "https://world.openbeautyfacts.org"],
  opf: ["Open Products Facts", "https://world.openproductsfacts.org"],
};
async function lookupSource(src, code) {
  if (FACTS[src]) {
    const [label, base] = FACTS[src];
    const j = await fetchJson(`${base}/api/v2/product/${encodeURIComponent(code)}.json?fields=product_name,product_name_nl,generic_name,brands,image_front_small_url,image_front_url,image_url,quantity`);
    const p = j?.status === 1 ? j.product : null;
    const name = p && (p.product_name_nl || p.product_name || p.generic_name);
    if (!name) return null;
    return { source: label, name, brand: (p.brands || "").split(",")[0].trim(), image: p.image_front_small_url || p.image_front_url || p.image_url || "", inhoud: p.quantity || "" };
  }
  if (src === "upc") {
    const j = await fetchJson(`https://api.upcitemdb.com/prod/trial/lookup?upc=${encodeURIComponent(code)}`);
    const p = j?.items?.[0];
    if (!p?.title) return null;
    return { source: "UPCitemdb", name: p.title, brand: p.brand || "", image: (p.images || [])[0] || "", inhoud: p.size || "" };
  }
  return null;
}
// Merkcatalogi die bij de app horen (catalog/*.json).
const CATALOGS = ["catalog/pinkgellac.json"];
let catalogPromise = null;
function loadCatalogs() {
  catalogPromise ||= Promise.all(CATALOGS.map((u) => fetch(u).then((r) => (r.ok ? r.json() : null)).catch(() => null)))
    .then((list) => list.filter(Boolean));
  return catalogPromise;
}
// Merk herkennen aan het bedrijfsdeel van de barcode (eerste 7 cijfers), ook voor
// oude producten die niet meer in de webshop staan.
async function brandByPrefix(code) {
  for (const cat of await loadCatalogs()) {
    cat._prefixes ||= (() => {
      const n = {};
      for (const k of Object.keys(cat.items || {})) n[k.slice(0, 7)] = (n[k.slice(0, 7)] || 0) + 1;
      return new Set(Object.keys(n).filter((k) => n[k] >= 20));
    })();
    if (cat._prefixes.has(code.slice(0, 7))) return cat.brand;
  }
  return "";
}

async function catalogLookup(code) {
  const variants = [code, code.replace(/^0+/, ""), code.length === 12 ? "0" + code : null].filter(Boolean);
  for (const cat of await loadCatalogs()) {
    for (const c of variants) {
      const x = cat.items?.[c];
      if (x) return {
        source: `${cat.brand}-catalogus`, name: x.n, brand: cat.brand, image: x.i || "",
        extra: { ...(x.k ? { kleur: x.k } : {}), ...(x.kn ? { kleurnummer: x.kn } : {}), ...(x.a ? { afwerking: x.a } : {}) },
      };
    }
  }
  return null;
}

async function lookupBarcode(code, type) {
  // 1. Eigen merkcatalogi: snel, gratis en exact.
  const fromCatalog = await catalogLookup(code);
  if (fromCatalog) return fromCatalog;
  const order = (TYPES[type] || TYPES.anders).lookup;
  // Ask all sources at once, take the first useful one in priority order.
  const results = await Promise.all(order.map((s) => lookupSource(s, code).catch(() => null)));
  const free = results.find(Boolean);
  if (free) return free;
  // Niet gevonden in de gratis databanken: zoek via Google (Supabase Edge Function "lookup").
  if (state.client) {
    try {
      const { data, error } = await state.client.functions.invoke("lookup", { body: { barcode: code } });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      if (data?.name) return data;
    } catch (e) {
      console.warn("Google-opzoeking mislukt", e);
      lookupBarcode.lastError = e?.message || String(e);
    }
  }
  return null;
}

// ---------------------------------------------------------------- scanner
function loadScript(src) {
  return new Promise((res, rej) => {
    if ($(`script[src="${src}"]`)) return res();
    const s = document.createElement("script");
    s.src = src; s.onload = res; s.onerror = () => rej(new Error("Kon " + src + " niet laden"));
    document.head.appendChild(s);
  });
}
async function stopScanner() {
  const s = scanner; scanner = null;
  if (s) { try { await s.stop(); } catch {} try { s.clear(); } catch {} }
}

async function openScanner(col) {
  const continuous = localStorage.getItem("inv_continuous") === "1";
  const m = openModal(`
    <h2>Barcode scannen</h2>
    <div id="reader"></div>
    <p id="scanMsg" class="muted">Richt de camera op de barcode.</p>
    <label class="switch"><input type="checkbox" id="cont" ${continuous ? "checked" : ""}> Snel scannen: bekende items krijgen +1, nieuwe items die online gevonden worden, worden meteen toegevoegd</label>
    <label for="manualCode">Of typ de barcode</label>
    <div class="row"><input id="manualCode" inputmode="numeric" placeholder="bv. 5410000000000"><button class="btn" id="manualGo" style="flex:0">OK</button></div>
    <div class="actions"><button class="btn" id="scanClose">Sluiten</button></div>`);
  $("#cont", m).onchange = (e) => localStorage.setItem("inv_continuous", e.target.checked ? "1" : "0");
  $("#scanClose", m).onclick = closeModal;
  const go = () => { const c = $("#manualCode").value.trim(); if (c) handleCode(col, c, true); };
  $("#manualGo", m).onclick = go;
  $("#manualCode", m).onkeydown = (e) => { if (e.key === "Enter") go(); };

  try {
    await loadScript("vendor/html5-qrcode.min.js");
    if (!$("#reader")) return;
    const F = window.Html5QrcodeSupportedFormats;
    const formats = F ? [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.CODE_128, F.CODE_39, F.ITF, F.QR_CODE].filter((x) => x !== undefined) : undefined;
    const s = new window.Html5Qrcode("reader", { formatsToSupport: formats, verbose: false, experimentalFeatures: { useBarCodeDetectorIfSupported: true } });
    scanner = s;
    let last = "", lastAt = 0;
    await s.start(
      { facingMode: "environment" },
      { fps: 12, qrbox: (w, h) => ({ width: Math.min(w * 0.85, 360), height: Math.min(h * 0.5, 160) }), aspectRatio: 1.333 },
      (code) => {
        // Dezelfde code pas opnieuw tellen als die minstens 1,5 s uit beeld is geweest.
        const t = Date.now();
        const same = code === last && t - lastAt < 1500;
        lastAt = t;
        if (same) return;
        last = code;
        navigator.vibrate?.(60);
        handleCode(col, code, false);
      },
      () => {}
    );
    if (scanner !== s) { try { await s.stop(); } catch {} }
  } catch (e) {
    console.warn(e);
    const msg = $("#scanMsg");
    if (msg) msg.innerHTML = `⚠️ Camera niet beschikbaar (${esc(e?.message || e)}). Geef de browser toestemming voor de camera, of typ de barcode hieronder. Let op: de camera werkt alleen via <b>https</b>.`;
  }
}

async function handleCode(col, code, manual) {
  const existing = state.items.find((i) => i.collection_id === col.id && i.barcode === code);
  const continuous = $("#cont")?.checked;
  if (existing && continuous && !manual) {
    await run(() => saveItem({ ...existing, quantity: (Number(existing.quantity) || 0) + 1 }));
    const msg = $("#scanMsg");
    if (msg) msg.innerHTML = `✓ <b>${esc(existing.name)}</b> → ${existing.quantity + 1} stuks. Scan het volgende item.`;
    toast(`+1 ${existing.name}`);
    return;
  }
  if (!existing && continuous && !manual) {
    if (pendingCodes.has(code)) return;
    pendingCodes.add(code);
    const msg = $("#scanMsg");
    if (msg) msg.innerHTML = `🔎 ${esc(code)} opzoeken...`;
    try {
      const other = state.items.find((i) => i.barcode === code);
      const p = other ? { name: other.name, brand: other.brand, image: other.image_url, extra: other.extra } : await lookupBarcode(code, col.type);
      if (p?.name && scanner) {
        const item = {
          id: uid(), collection_id: col.id, barcode: code, name: p.name, brand: p.brand || "", image_url: p.image || "",
          quantity: 1, notes: "", extra: pickExtra(col, { ...(p.inhoud ? { inhoud: p.inhoud } : {}), ...(p.extra || {}) }), created_at: nowIso(),
        };
        await run(() => saveItem(item));
        const m2 = $("#scanMsg");
        if (m2) m2.innerHTML = `✓ Toegevoegd: <b>${esc(item.name)}</b>. Scan het volgende item. <a href="#" id="undoLast">Aanpassen</a>`;
        const u = $("#undoLast");
        if (u) u.onclick = (e) => { e.preventDefault(); stopScanner().then(() => openItemForm(col, state.items.find((i) => i.id === item.id))); };
        toast(`+ ${item.name}`);
        return;
      }
      if (!scanner) return;
    } finally {
      pendingCodes.delete(code);
    }
  }
  await stopScanner();
  if (existing) {
    const m = openModal(`
      <h2>Al in je collectie</h2>
      <div class="item" style="margin-top:10px">
        ${existing.image_url ? `<img src="${esc(existing.image_url)}" alt="" referrerpolicy="no-referrer">` : `<div class="ph">${typeOf(col).emoji}</div>`}
        <div class="info"><div class="n">${esc(existing.name)}</div><div class="s">${itemSubline(existing, col) || esc(code)}</div></div>
        <div class="qty"><span>${Number(existing.quantity) || 0}</span></div>
      </div>
      <div class="actions">
        <button class="btn" id="eEdit">Bewerken</button>
        <button class="btn" id="eAgain">Volgende scannen</button>
        <button class="btn primary" id="eInc">+1 toevoegen</button>
      </div>`);
    $("#eEdit", m).onclick = () => openItemForm(col, existing);
    $("#eAgain", m).onclick = () => openScanner(col);
    $("#eInc", m).onclick = () => run(async () => {
      await saveItem({ ...existing, quantity: (Number(existing.quantity) || 0) + 1 });
      toast(`+1 ${existing.name}`);
      openScanner(col);
    });
    return;
  }
  // Also exists in another collection? Offer to copy details.
  const other = state.items.find((i) => i.barcode === code);
  openItemForm(col, null, other
    ? { barcode: code, name: other.name, brand: other.brand, image_url: other.image_url, skipLookup: true }
    : { barcode: code });
}

// ---------------------------------------------------------------- export / import
function download(name, text, mime) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: mime }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
function exportCsv(col) {
  const T = typeOf(col);
  const its = state.items.filter((i) => i.collection_id === col.id).sort((a, b) => a.name.localeCompare(b.name, "nl"));
  const head = ["Naam", "Merk", "Barcode", "Aantal", ...T.fields.map((f) => f.label), "Notities"];
  const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const rows = its.map((i) => [i.name, i.brand, i.barcode, i.quantity, ...T.fields.map((f) => i.extra?.[f.k]), i.notes].map(q).join(";"));
  download(`${col.name}.csv`, "﻿" + [head.map(q).join(";"), ...rows].join("\r\n"), "text/csv");
}

// ---------------------------------------------------------------- settings
function openSettings() {
  const cfg = getConfig();
  const shared = state.store?.kind === "supabase";
  const m = openModal(`
    <h2>Instellingen</h2>
    <p class="muted">Modus: <b>${shared ? "gedeeld (Supabase)" : "lokaal op dit toestel"}</b>${state.user ? ` · ingelogd als ${esc(state.user.email)}` : ""}</p>
    ${shared ? `
      <div class="card">
        <b>Partner uitnodigen</b>
        <p class="muted">Stuur deze link naar je partner. Daarmee wordt de app meteen aan jullie gedeelde database gekoppeld. Daarna maakt die persoon een eigen account aan (of logt in).</p>
        <button class="btn" id="sCopy">🔗 Deel-link kopiëren</button>
      </div>` : ""}
    <div class="card">
      <b>Supabase koppelen (om te delen)</b>
      <p class="muted">Zie README voor de stappen. ${cfg.fromFile ? "Momenteel ingesteld via config.js." : ""}</p>
      <label>Project URL</label><input id="sUrl" placeholder="https://xxxx.supabase.co" value="${esc(cfg.supabaseUrl)}">
      <label>Anon public key</label><input id="sKey" placeholder="eyJ..." value="${esc(cfg.supabaseAnonKey)}">
      <div class="actions">
        ${cfg.supabaseUrl && !cfg.fromFile ? `<button class="btn danger" id="sClear">Ontkoppelen</button>` : ""}
        <button class="btn primary" id="sSave">Opslaan & herladen</button>
      </div>
    </div>
    <div class="card">
      <b>Back-up</b>
      <div class="actions" style="justify-content:flex-start">
        <button class="btn" id="sExport">⬇️ Alles exporteren (JSON)</button>
        <label class="btn" style="margin:0;color:var(--primary)">⬆️ Importeren<input type="file" id="sImport" accept="application/json,.json" hidden></label>
      </div>
      <p class="muted">Tip: exporteer je lokale gegevens en importeer ze na het koppelen van Supabase om ze te delen.</p>
    </div>
    <div class="actions">
      ${state.user ? `<button class="btn danger" id="sLogout">Uitloggen</button><span class="spacer"></span>` : ""}
      <button class="btn" id="sClose">Sluiten</button>
    </div>`);
  $("#sClose", m).onclick = closeModal;
  $("#sSave", m).onclick = () => {
    const u = cleanUrl($("#sUrl").value), k = $("#sKey").value.trim();
    if ((u && !k) || (!u && k)) return toast("Vul zowel URL als key in.");
    if (u && !/^https:\/\/.+/.test(u)) return toast("De URL moet met https:// beginnen.");
    localStorage.setItem("inv_config", JSON.stringify({ supabaseUrl: u, supabaseAnonKey: k }));
    location.reload();
  };
  $("#sClear", m) && ($("#sClear", m).onclick = () => { localStorage.removeItem("inv_config"); location.reload(); });
  $("#sCopy", m) && ($("#sCopy", m).onclick = async () => {
    const payload = btoa(unescape(encodeURIComponent(JSON.stringify({ supabaseUrl: cfg.supabaseUrl, supabaseAnonKey: cfg.supabaseAnonKey }))));
    const link = location.origin + location.pathname + "#setup=" + encodeURIComponent(payload);
    try {
      if (navigator.share) await navigator.share({ title: "Onze inventaris", url: link });
      else { await navigator.clipboard.writeText(link); toast("Link gekopieerd!"); }
    } catch { prompt("Kopieer deze link:", link); }
  });
  $("#sLogout", m) && ($("#sLogout", m).onclick = async () => { await state.client.auth.signOut(); location.reload(); });
  $("#sExport", m).onclick = () => download(`inventaris-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify({ collections: state.collections, items: state.items }, null, 2), "application/json");
  $("#sImport", m).onchange = (e) => run(async () => {
    const f = e.target.files[0]; if (!f) return;
    const data = JSON.parse(await f.text());
    if (!Array.isArray(data.collections) || !Array.isArray(data.items)) throw new Error("Ongeldig bestand");
    await state.store.bulkImport(data);
    await closeModal(); await refresh();
    toast(`${data.collections.length} collecties en ${data.items.length} items geïmporteerd`);
  });
}

// ---------------------------------------------------------------- auth
function renderLogin(msg = "") {
  $("#title").textContent = "Inventaris";
  $("#backBtn").hidden = true;
  $("#syncBadge").textContent = "";
  $("#view").innerHTML = `
    <div class="card" style="max-width:420px;margin:30px auto">
      <h2 style="margin-top:0">Inloggen</h2>
      <p class="muted">Log in om jullie gedeelde inventaris te openen.</p>
      <form id="loginForm">
        <label for="lEmail">E-mail</label><input id="lEmail" type="email" autocomplete="email" required>
        <label for="lPass">Wachtwoord</label><input id="lPass" type="password" autocomplete="current-password" minlength="6" required>
        <p id="lMsg" class="muted">${esc(msg)}</p>
        <div class="actions">
          <button type="button" class="btn" id="lSignup">Account aanmaken</button>
          <button type="submit" class="btn primary">Inloggen</button>
        </div>
      </form>
    </div>`;
  const creds = () => ({ email: $("#lEmail").value.trim(), password: $("#lPass").value });
  $("#loginForm").onsubmit = async (e) => {
    e.preventDefault();
    const { error } = await state.client.auth.signInWithPassword(creds());
    if (error) $("#lMsg").textContent = "Inloggen mislukt: " + (error.message === "Invalid login credentials" ? "verkeerd e-mailadres of wachtwoord." : error.message);
  };
  $("#lSignup").onclick = async () => {
    if (!$("#loginForm").reportValidity()) return;
    const { data, error } = await state.client.auth.signUp(creds());
    if (error) return ($("#lMsg").textContent = "Registreren mislukt: " + error.message);
    if (!data.session) $("#lMsg").textContent = "Account aangemaakt! Bevestig je e-mailadres via de mail die je kreeg en log daarna in.";
  };
}

// ---------------------------------------------------------------- lokale gegevens veiligstellen
// Zijn er nog gegevens die enkel op dit toestel staan (gemaakt vóór het inloggen)?
// Dan bieden we aan om ze naar de gedeelde database te verplaatsen.
function offerLocalMigration() {
  let local;
  try { local = JSON.parse(localStorage.getItem("inv_data")); } catch { return; }
  if (!local || (!local.collections?.length && !local.items?.length)) return;
  const known = new Set([...state.collections.map((c) => c.id), ...state.items.map((i) => i.id)]);
  const cols = local.collections.filter((c) => !known.has(c.id));
  const its = local.items.filter((i) => !known.has(i.id));
  if (!cols.length && !its.length) { localStorage.removeItem("inv_data"); return; }
  const m = openModal(`
    <h2>Gegevens van dit toestel gevonden</h2>
    <p>Er staan nog <b>${cols.length} collectie(s)</b> en <b>${its.length} item(s)</b> alleen op dit toestel. Als je je browsergegevens wist, zijn ze weg.</p>
    <p>Wil je ze nu overzetten naar de gedeelde database? Dan staan ze veilig en zien jullie allebei ze.</p>
    <div class="actions">
      <button class="btn" id="mLater">Later</button>
      <button class="btn primary" id="mMove">Overzetten</button>
    </div>`);
  $("#mLater", m).onclick = closeModal;
  $("#mMove", m).onclick = () => run(async () => {
    $("#mMove").disabled = true;
    await state.store.bulkImport({ collections: cols, items: its });
    localStorage.setItem("inv_data_backup", localStorage.getItem("inv_data"));
    localStorage.removeItem("inv_data");
    await closeModal(); await refresh();
    toast(`${cols.length} collecties en ${its.length} items overgezet`);
  });
}

// ---------------------------------------------------------------- boot
async function boot() {
  consumeSetupHash();
  const cfg = getConfig();
  if (!cfg.supabaseUrl) {
    state.store = new LocalStore();
    state.store.subscribe(refreshSoon);
    setSync();
    return refresh();
  }
  try {
    await loadScript("vendor/supabase.js");
    state.client = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey);
  } catch (e) {
    $("#view").innerHTML = `<div class="card">Kon de verbinding niet opzetten: ${esc(e.message)}</div>`;
    return;
  }
  let started = false;
  const start = (session) => {
    state.user = session?.user || null;
    if (!state.user) { started = false; state.store = null; return renderLogin(); }
    if (started) return;
    started = true;
    state.store = new SupaStore(state.client);
    state.store.subscribe(refreshSoon);
    refresh().then(offerLocalMigration);
  };
  state.client.auth.onAuthStateChange((_ev, session) => setTimeout(() => start(session), 0));
  const { data } = await state.client.auth.getSession();
  start(data.session);
  // Refresh when coming back to the app (e.g. phone was locked).
  document.addEventListener("visibilitychange", () => { if (!document.hidden && state.store) refreshSoon(); });
}

if ("serviceWorker" in navigator && location.protocol === "https:") {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
boot();
