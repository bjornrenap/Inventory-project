# 📦 Inventaris

Een web-app om met **barcode-scanning** een inventaris bij te houden van je collecties:
bordspellen 🎲, voeding 🥫, gellak 💅 of iets anders 📦. Deelbaar met je partner, met live updates.

## Wat kan het?

- **Collecties** aanmaken per soort (bordspellen, voeding, gellak, anders).
- **Scannen met de camera** van je gsm (EAN/UPC/QR). Of de barcode intypen.
- **Automatisch opzoeken** van productnaam, merk en foto via Open Food Facts, Open Beauty Facts,
  Open Products Facts en UPCitemdb.
- Al in je collectie? → **+1** met één tik. Met *doorlopend scannen* scan je een hele kast vlot na elkaar.
- Extra velden per soort:
  - Voeding: houdbaarheidsdatum (met waarschuwing als iets bijna/al vervallen is), locatie, inhoud
  - Gellak: kleurnaam, kleur (staaltje), kleurnummer, afwerking
  - Bordspellen: aantal spelers, speelduur, leeftijd, uitgeleend aan
- Eigen foto nemen, zoeken, sorteren, aantallen +/−, export naar CSV (Excel), back-up in JSON.
- **Delen**: jullie werken allebei in dezelfde database; wijzigingen verschijnen meteen op beide toestellen.
- Te installeren als app op je beginscherm (Safari: Deel → *Zet op beginscherm*; Chrome: *App installeren*).

Zonder koppeling werkt de app **lokaal** (alleen op dat toestel). Handig om eerst te proberen.

## Installatie in 3 stappen

### 1. Online zetten (hosting)

De camera werkt alleen via **https**, dus de app moet online staan. Het zijn gewoon statische bestanden.

**Optie A – GitHub Pages** (gratis als de repository publiek is, of met GitHub Pro):
1. Merge naar `main`.
2. Repository → *Settings* → *Pages* → *Source*: **GitHub Actions**.
3. De workflow in `.github/workflows/pages.yml` publiceert de app op
   `https://<gebruikersnaam>.github.io/inventory-project/`.

> Het is veilig om de repository publiek te maken: er staan geen geheimen in de code.

**Optie B – Netlify of Cloudflare Pages** (gratis, werkt ook met een privé repository):
koppel de repository, laat *build command* leeg en zet *publish directory* op `/`.

### 2. Gedeelde database (Supabase, gratis)

1. Maak een account en een nieuw project op [supabase.com](https://supabase.com).
2. Ga naar **SQL Editor** → *New query*, plak de inhoud van [`supabase/schema.sql`](supabase/schema.sql) en klik **Run**.
3. Ga naar **Project Settings → API** (of *Data API*) en kopieer de **Project URL** en de **anon public key**.
4. Vul die in de app in via ⚙︎ **Instellingen → Supabase koppelen** (of zet ze in `config.js`, dan
   hoeft niemand iets in te vullen).
5. Optioneel: onder **Authentication → Sign In / Providers → Email** kun je *Confirm email* uitzetten,
   dan hoef je je e-mailadres niet te bevestigen.

### 3. Delen met je partner

1. Maak in de app je eigen account aan (*Account aanmaken*).
2. Ga naar ⚙︎ **Instellingen → Deel-link kopiëren** en stuur die link door (WhatsApp, mail, ...).
3. Je partner opent de link, tikt op *Account aanmaken* en ziet meteen dezelfde collecties.
4. **Belangrijk:** zet daarna in Supabase onder **Authentication → Sign In / Providers**
   *Allow new users to sign up* **uit**. Zo kan niemand anders nog een account maken.

## Tips

- Probeerde je eerst lokaal? Exporteer dan via Instellingen → *Alles exporteren (JSON)*, koppel Supabase,
  log in en kies *Importeren*.
- Bordspellen staan niet altijd in de online databanken; vul dan zelf de naam in en neem een foto.
  Bij een volgende scan van dezelfde barcode herkent de app het spel wel.
- UPCitemdb (gebruikt voor bordspellen) heeft een gratis limiet van ongeveer 100 opzoekingen per dag.

## Technisch

Pure HTML/CSS/JavaScript zonder build-stap. Bibliotheken staan in `vendor/`:
[html5-qrcode](https://github.com/mebjas/html5-qrcode) (scanner) en
[supabase-js](https://github.com/supabase/supabase-js) (database, login, realtime).
Data staat in twee tabellen (`collections`, `items`) met Row Level Security:
alleen ingelogde gebruikers hebben toegang.
