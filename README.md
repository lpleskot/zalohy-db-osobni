# zalohy-db-osobni

Centrální noční záloha všech D1 databází **osobního** účtu Cloudflare (lukas.pleskot@chrudim.cz)
do R2. Kopie `plegi-cz/zalohy-db` — liší se jen `wrangler.toml` (účet, bucket `d1-zalohy`)
a tímto README; změny kódu přenášet do obou rep. Worker si každou noc
přes Cloudflare API načte seznam všech databází na účtu a každou vyexportuje do bucketu
`d1-zalohy`. Nová databáze se zálohuje sama od první noci, v projektech se nic nenastavuje.

## Co je v R2

```
d1-zalohy/                         bucket (EEUR)
  _stav.json                       poslední běh a poslední záloha každé databáze
  _prubeh.json                     průběh dnešních pokusů (pro ranní kontrolu)
  awam-rezervace-db/
    2026-03-31.sql.gz … 2026-08-31.sql.gz   konec každého ze 6 uplynulých měsíců
    2026-09-21.sql.gz … 2026-09-27.sql.gz   posledních 7 dní
  omega-web-db/
  …
```

- Složka = název databáze, soubor = pražské datum zálohy, obsah = SQL dump (stejný jako
  `wrangler d1 export`) zabalený gzipem.
- **Retence:** posledních 7 dní a za každý ze 6 uplynulých měsíců jeho poslední záloha, obvykle
  z posledního dne v měsíci. Když se záloha poslední den nepovede, zůstane předchozí den.
  7 nejnovějších záloh se nemaže nikdy, takže když zálohování vypadne, poslední dobré zálohy zůstanou.
- Retence běží jen po úspěšné záloze dané databáze. Databáze, jejíž export selhává, ani složka
  **smazané** databáze tak o nic nepřijdou. Složku smazané databáze je potřeba smazat ručně, až
  nebude potřeba.
- Mažou se jen soubory `RRRR-MM-DD.sql.gz`. Cokoliv jiného ve složce retence nechá být.

## Kdy běží a jak se pozná problém

- Cron **0:17, 1:17 a 2:17 UTC** (v Praze 2:17–4:17 v létě, 1:17–3:17 v zimě). První pokus
  zálohuje všechno, další dva jen dorovnají, co chybí.
- Databáze jdou **od nejmenší po největší**, takže velká databáze nezdrží zálohu ostatních.
  Databáze s částečnou zálohou jdou první, jejich záloha je malá.
- Cron smí běžet 15 minut, pak ho Cloudflare bez varování ukončí. Záloha, která do **14 minut**
  od začátku běhu nedoběhne, se proto přeruší sama a běh stihne zapsat stav i poslat e-mail.
  Po 12 minutách se další záloha už nezačne, zbytek dorovná další pokus.
- Kdyby Cloudflare běh přesto ukončil (limit CPU nebo paměti), zůstane v `_prubeh.json`
  databáze, při které skončil. Další pokusy ji ten den vynechají, aby doběhly ostatní.
- Po posledním pokusu přijde **e-mail** na `EMAIL_TO`, když některé databázi dnešní záloha chybí,
  když selhal celý běh (např. neplatný token), nebo když částečná záloha přerostla svůj limit.
  Když je vše v pořádku, e-mail nechodí.
- **Ranní kontrola ve 3:47 UTC** (v Praze 5:47 v létě, 4:47 v zimě) pošle e-mail „noční běh
  nedoběhl“, když dnes žádný pokus nedoběhl do konce, nebo poslední skončil uprostřed zálohy.
  Běh ukončený Cloudflarem sám nic nepošle (na PLEGI tak 23. 11. 2026 potichu nedoběhla záloha kvůli k2-bi-db s 3 GB).
- `_stav.json` v bucketu a `GET /stav` (pro monitoring, např. status.plegi.cz): `ok`, čas
  posledního běhu a databáze bez zálohy ze dneška nebo včerejška; při problému HTTP 503.
  `nedobehl` je běh, který Cloudflare ukončil uprostřed zálohy. Chybějící secret
  `CF_API_TOKEN` nebo `RESEND_API_KEY` ukáže jako `chybiNastaveni` (bez nich se nezálohuje,
  nebo nepřijde e-mail o chybě). U každé databáze je v `_stav.json` i její velikost v D1
  (`velikostDb`, bajty), u částečné zálohy navíc `castecna` (tabulky bez dat a limit).
- Logy: dashboard → Workers & Pages → zalohy-db-osobni → Logs.
- Během exportu databáze **neodpovídá na dotazy**, u malých databází jde o vteřiny, u databází
  s gigabajty o minuty. Proto se zálohuje v noci, jedna databáze po druhé a v minutě :17, mimo
  crony projektů spouštěné každých 5 minut.
- D1 neumí exportovat databázi s virtuální tabulkou (fulltext FTS5).
  Takovou databázi worker pozná (`PRAGMA table_list`) a zazálohuje ji **dotazy přes API**:
  schéma a data po stránkách, stejné SQL jako `sqlite3 .dump`. Fulltext se v záloze založí
  znovu a naplní a obnovuje se stejně jako ostatní zálohy. Rozdíl je, že se tabulky čtou
  postupně, záloha tedy není snímek jednoho okamžiku (v noci to nevadí). Fulltext bez obsahu
  (`content=''`) zálohovat nejde, po obnově ho musí naplnit aplikace.
- **Tabulka, která odkazuje na tabulku založenou až po ní** (sloupec přidaný přes
  `ALTER TABLE … REFERENCES`, přestavěná tabulka): D1 export ukládá tabulky v pořadí, v jakém je
  eviduje SQLite, každou hned s daty, a import takového exportu skončí `no such table`. Worker
  to pozná ze `sqlite_master` a takovou databázi zazálohuje také **dotazy**. Ty od 24. 11. 2026
  zakládají nejdřív všechny tabulky a data řadí tak, aby tabulka, na kterou se odkazuje, šla
  první. Na osobním účtu se to 24. 11. 2026 netýkalo žádné databáze, na PLEGI 13.
- **Velká databáze s provozem i v noci**: databáze vyjmenované v `ZALOHA_DOTAZY` ve
  `wrangler.toml` se zálohují vždy **dotazy**, ne exportem, který by je na minuty zablokoval.
  Na PLEGI je tam `k2-tas-db` (1,17 GB), jejíž export D1 1. 12. 2026 zrušil ve všech třech
  nočních pokusech. Na osobním účtu žádná taková databáze není. Záloha dotazy není snímek jednoho
  okamžiku, patří sem proto jen databáze bez cizích klíčů nebo bez nočních zápisů. Řádek zapsaný
  během zálohy by jinak mohl odkazovat na řádek, který v ní chybí, a import by neprošel.
- **Paměť Workeru (128 MB):** záloha dotazy drží v paměti jen jednu stránku (nejvýš 50 000 řádků
  a kolem 2 milionů znaků hodnot, odpověď API obvykle do 4 MB) a do proudu ji posílá po kusech
  kolem 1 MB. Velikost stránky se odhaduje z předchozí, počet řádků proto roste nejvýš
  čtyřnásobně a odpověď větší než 6 MB se načte znovu s osminou řádků. Na PLEGI 2. 12. 2026 záloha
  k2-tas-db přetekla paměť na 158 MB a Cloudflare běh ukončil: v tabulce `zmeny_promennych` je po
  krátkých řádcích shluk tisíce řádků po 40–80 kB a stránka odhadnutá z předchozích měla 45 MB.
- Záloha dotazy stránkuje podle klíče (rowid, u tabulek WITHOUT ROWID primární klíč), každá
  stránka tak čte jen svoje řádky. Dotaz, který se zasekne nebo skončí chybou sítě, serveru či
  přetížení (HTTP 429), se zkusí znovu po 1, 2, 4 a 8 s. API občas odpoví až po desítkách sekund
  nebo vrátí „internal error“. Chyba SQL se neopakuje.
- Když D1 zruší export, je v chybě i počet dotazů na průběh a nejdelší odpověď. Dlouhá odpověď
  znamená zdržení u nás nebo v API, samé krátké odpovědi zrušení v D1.

## Částečná záloha

Databázi, která se celá do limitů nevejde a většinu v ní tvoří data, která jde kdykoli znovu
načíst nebo dopočítat, jde zálohovat **částečně**: celé schéma, data všech tabulek kromě
vyjmenovaných. Nastavení je ve `wrangler.toml`:

```toml
[vars.CASTECNA_ZALOHA."nazev-db"]
bezDat = ["velka_tabulka", "log"]   # tabulky v záloze bez dat
maxGzMB = 100                       # větší záloha (v gzipu) přijde v e-mailu
```

Zálohuje se dotazy přes API, ne exportem, a celý export se u takové databáze nespustí nikdy.
Na osobním účtu žádná databáze částečně zálohovaná není, `CASTECNA_ZALOHA` proto ve `wrangler.toml`
chybí. Na PLEGI se tak zálohuje k2-bi-db, podrobnosti a obnova jsou v README repa `plegi-cz/zalohy-db`.

## Založení (jednou)

1. **Bucket:** `d1-zalohy` už existuje, nic se nezakládá.
2. **API token:** Manage Account → Account API Tokens → Create Token → Custom token. Název
   `zalohy-db`, oprávnění **Account → D1 → Edit**, nic dalšího. Account token nepatří
   konkrétnímu člověku, takže přežije i jeho odchod z účtu.
3. **Worker:** Workers & Pages → Create → Import a repository → `lpleskot/zalohy-db-osobni`. Název
   musí zůstat `zalohy-db-osobni` (sedí s `name` ve `wrangler.toml`). Deploy command
   `npx wrangler deploy`, produkční větev `main`.
4. **Secrets:** Worker zalohy-db-osobni → Settings → Variables and Secrets → Add, typ *Secret*:
   - `CF_API_TOKEN`: token z bodu 2,
   - `RESEND_API_KEY`: klíč z Resend (API Keys, stačí *Sending access*),
   - `SPRAVA_TOKEN`: dlouhý náhodný řetězec (např. `openssl rand -hex 32`), chrání ruční
     spuštění a stav.
5. **Odesílatel e-mailů:** `EMAIL_FROM` je `zalohy@plegi.cz`, doména plegi.cz proto musí být
   v Resend ověřená (Domains). Jinak ve `wrangler.toml` změnit `EMAIL_FROM` na adresu
   z ověřené domény.

## Ověření po nasazení

Adresa workeru je v dashboardu: Worker → Settings → Domains & Routes
(`zalohy-db-osobni.<subdoména>.workers.dev`).

```sh
URL=https://zalohy-db-osobni.<subdoména>.workers.dev
T=<SPRAVA_TOKEN>
curl -X POST -H "Authorization: Bearer $T" $URL/test-email   # přijde zkušební e-mail
curl -X POST -H "Authorization: Bearer $T" $URL/zalohovat    # záloha hned, čeká se na doběhnutí
curl -H "Authorization: Bearer $T" $URL/stav                 # {"ok":true, …}
```

`POST /zalohovat?znovu=1` přepíše i dnešní zálohy. `POST /zalohovat?db=awam-rezervace-db&znovu=1`
zazálohuje hned jen vyjmenované databáze (víc oddělit čárkou), třeba před riskantní migrací.
Ruční záloha má stejný limit 14 minut jako noční běh. Token jde místo hlavičky poslat i jako
`?token=`, to se hodí pro monitoring. Pak v R2 zkontrolovat složky a `_stav.json`.

## Obnova

Pro posledních 30 dní je nejrychlejší **D1 Time Travel**, který obnoví databázi k libovolné minutě:

```sh
npx wrangler d1 time-travel restore <databaze> --timestamp=2026-09-27T08:00:00+02:00
```

Pro starší stav nebo smazanou databázi se obnovuje ze zálohy v R2, vždy do **nové** databáze:

1. Stáhnout soubor: R2 → d1-zalohy → složka databáze → soubor → Download, nebo
   `npx wrangler r2 object get d1-zalohy/<databaze>/2026-09-27.sql.gz --remote --file zaloha.sql.gz`.
2. Rozbalit a přeskládat: `cd ~/Projects/zalohy-db-osobni && node scripts/preskladej-zalohu.mjs <cesta>/zaloha.sql.gz`,
   vznikne `zaloha-obnova.sql`. Skript přesune založení všech tabulek na začátek, aby zálohu
   z exportu šlo nahrát, i když v ní tabulka odkazuje na tabulku založenou až po ní (jinak import
   skončí `no such table`). Ostatním zálohám neškodí. Starší nekomprimované `.sql` umí také. Na
   zálohy nad několik set MB nestačí paměť, ty jen rozbalit (`gunzip zaloha.sql.gz`, na Windows 7-Zip).
3. Založit novou databázi a nahrát zálohu. Import, který skončí chybou, nechá databázi beze
   změny, jde zopakovat:
   ```sh
   npx wrangler d1 create <databaze>-obnova
   npx wrangler d1 execute <databaze>-obnova --remote --file zaloha-obnova.sql
   ```
4. Zkontrolovat data. Pak buď přepnout projekt na novou databázi (`database_id` v jeho
   `wrangler.toml`), nebo z ní přenést jen potřebná data.

Obnovu je dobré si občas vyzkoušet do nové databáze, nikdy do produkční.

## Starší zálohy

Dřív zálohy do `d1-zalohy` ukládal worker `todo` jako nekomprimované `.sql`. Retence je počítá
stejně jako nové `.sql.gz` (do posledních 7 dní i měsíčních) a postupně je uklidí.

## Vývoj

```sh
npm install
npm test   # vitest ve workerd s lokálním R2; Cloudflare API, export i Resend jsou podvržené
```

- `src/index.js`: cron (tři pokusy, e-mail po posledním, ranní kontrola) a správa přes HTTP
- `src/zaloha.js`: výpis databází (od nejmenší, částečné zálohy první), export s průběžným
  dotazováním, limit běhu, uložení, retence, `_stav.json` a `_prubeh.json`, nastavení částečné zálohy
  a `ZALOHA_DOTAZY`
- `src/dotazy.js`: záloha dotazy pro databáze s virtuální tabulkou, kterou D1 export neumí,
  s odkazem na později založenou tabulku, pro databáze z `ZALOHA_DOTAZY` a pro částečnou zálohu
  (tabulky z `bezDat` bez dat)
- `scripts/preskladej-zalohu.mjs`, `scripts/preskladani.js`: přeskládání starší zálohy před obnovou
- `src/nahrani.js`: gzip proud do R2 po částech (multipart), bez načtení do paměti
- `src/retence.js`: co smazat, pražské datum
- `src/email.js`: upozornění přes Resend
