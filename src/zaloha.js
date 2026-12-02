/* Jeden běh zálohy: výpis všech D1 databází účtu přes Cloudflare API, export každé, která
   ještě nemá dnešní zálohu, uložení do R2 jako <databáze>/<YYYY-MM-DD>.sql.gz, retence
   a stav do _stav.json. Nová databáze na účtu se tak zálohuje sama od první noci. */
import { datumPraha, posunDen, kSmazani } from './retence.js';
import { nahrajProud } from './nahrani.js';
import { sqlDotazy, proudZTextu, odkazyDopredu } from './dotazy.js';

const API = 'https://api.cloudflare.com/client/v4';
export const STAV_KLIC = '_stav.json';
/* Průběh dnešních pokusů: kterou databázi běh právě zálohuje a při kterých dnes skončil. Běh,
   který Cloudflare ukončí (limit času, CPU nebo paměti), nestihne zapsat stav ani poslat e-mail,
   tenhle soubor po něm ale zůstane (k2-bi-db přes 3 GB, listopad 2026). */
export const PRUBEH_KLIC = '_prubeh.json';
/* Cron smí běžet 15 min, pak ho Cloudflare bez varování ukončí. Záloha, která do té doby
   nedoběhne, se proto přeruší sama a běh stihne zapsat stav a poslat e-mail. */
const CAS_BEHU_MS = 14 * 60_000;
/* Největší odpověď na dotaz do databáze, kterou záloha dotazy načte. Text odpovědi a z něj
   rozparsované řádky zaberou v paměti zhruba čtyřnásobek, větší stránka se proto načte znovu
   s méně řádky (src/dotazy.js). Běžná stránka má do 4 MB, v k2-tas-db ale jedna měla 45 MB
   a 2. 12. 2026 s ní záloha přetekla paměť Workeru (158 MB ze 128 MB). */
const MAX_ODPOVED = 6_000_000;
/* U chyby velké databáze se připíše i její velikost — příčinou bývá ona. U částečné zálohy ne,
   ta na velikosti databáze nezávisí. */
const VELKA_DB = 1e9;
const PRERUSENO = 'Při záloze této databáze dnes už Cloudflare ukončil běh (limit Workeru), dnes se proto znovu nezkouší.';
/* Jen soubory záloh — cokoliv jiného ve složce retence nechá být. Nekomprimované .sql jsou
   starší zálohy osobního účtu (dřív je dělal worker todo); retence na ně navazuje. */
const ZALOHA = /^(.+)\/(\d{4}-\d{2}-\d{2})\.sql(\.gz)?$/;

/* Signál jednoho volání: vyprší po `ms`, nebo dřív s koncem běhu. */
const sLimitem = (konecBehu, ms) => (konecBehu ? AbortSignal.any([konecBehu, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));

const sVelikosti = (chyba, db, castecna) =>
  db.file_size >= VELKA_DB && !castecna ? `${chyba} Databáze má ${(db.file_size / 1e9).toFixed(2).replace('.', ',')} GB.` : chyba;
const sekundy = (ms) => `${(ms / 1000).toFixed(1).replace('.', ',')} s`;
const veta = (text) => (/[.!?]$/.test(text) ? text : `${text}.`);

/* Databáze z ZALOHA_DOTAZY (wrangler.toml) jdou vždy dotazy, ne exportem: velké databáze
   s provozem i v noci, které by export blokoval na minuty. U k2-tas-db (1,17 GB, úlohy každou
   minutu) export D1 1. 12. 2026 zrušil ve všech třech nočních pokusech. */
const vzdyDotazy = (env, nazev) => Array.isArray(env.ZALOHA_DOTAZY) && env.ZALOHA_DOTAZY.includes(nazev);

/* Částečná záloha (var CASTECNA_ZALOHA ve wrangler.toml): celé schéma, ale tabulky z `bezDat`
   bez dat. Jsou to kopie dat z jiného systému nebo výpočty, které jde kdykoli znovu načíst.
   Jde dotazy, ne exportem: export databázi po celou dobu blokuje a celá se do limitů nevejde
   (k2-bi-db přes 3 GB, listopad 2026). Chybné nastavení databázi nezazálohuje vůbec, aby se
   místo částečné zálohy nespustil celý export. `maxGz`: větší záloha přijde v e-mailu. */
function castecna(env, nazev) {
  const nastaveni = env.CASTECNA_ZALOHA?.[nazev];
  if (!nastaveni) return null;
  const { bezDat, maxGzMB } = nastaveni;
  if (!Array.isArray(bezDat) || !bezDat.length || bezDat.some((t) => typeof t !== 'string' || !t)) {
    return { chyba: 'Chybné nastavení CASTECNA_ZALOHA ve wrangler.toml: chybí seznam tabulek bez dat (bezDat).' };
  }
  return { bezDat, ...(maxGzMB > 0 && { maxGz: maxGzMB * 1e6 }) };
}

/* JSON odpovědi nejvýš `maxBajtu` bajtů. Čte se po kusech a při překročení se čtení zastaví,
   takže se velká odpověď do paměti vůbec nenačte; chyba má `prilisVelka`. Kusy se před
   parsováním uvolní, v paměti je tak naráz jen celý text a řádky z něj. */
async function jsonNejvys(res, maxBajtu) {
  if (!res.body) return null;
  const ctenar = res.body.getReader();
  const dekoder = new TextDecoder();
  const casti = [];
  let bajtu = 0;
  for (;;) {
    const { done, value } = await ctenar.read();
    if (done) break;
    bajtu += value.byteLength;
    if (bajtu > maxBajtu) {
      await ctenar.cancel().catch(() => {});
      const mb = String(maxBajtu / 1e6).replace('.', ',');
      throw Object.assign(new Error(`Odpověď API je větší než ${mb} MB.`), { prilisVelka: true });
    }
    casti.push(dekoder.decode(value, { stream: true }));
  }
  casti.push(dekoder.decode());
  const text = casti.join('');
  casti.length = 0;
  return JSON.parse(text);
}

async function cfApi(env, cesta, telo, konecBehu, maxBajtu) {
  const res = await fetch(`${API}/accounts/${env.CF_ACCOUNT_ID}${cesta}`, {
    method: telo === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${env.CF_API_TOKEN}`,
      ...(telo !== undefined && { 'Content-Type': 'application/json' }),
    },
    body: telo === undefined ? undefined : JSON.stringify(telo),
    /* zaseknuté API nesmí držet běh až do limitu cronu */
    signal: sLimitem(konecBehu, 30_000),
  });
  const data = await (maxBajtu ? jsonNejvys(res, maxBajtu) : res.json()).catch((err) => {
    if (err?.prilisVelka) throw err;
    return null;
  });
  if (!res.ok || !data?.success) {
    throw Object.assign(new Error(data?.errors?.[0]?.message ?? `Cloudflare API: HTTP ${res.status}`), { status: res.status });
  }
  return data;
}

export async function seznamDatabazi(env) {
  const vse = [];
  for (let strana = 1; ; strana++) {
    const { result, result_info: info } = await cfApi(env, `/d1/database?per_page=100&page=${strana}`);
    vse.push(...result);
    if (!result.length || vse.length >= (info?.total_count ?? vse.length)) return vse;
  }
}

/* Export běží na straně D1 a databáze po tu dobu neodpovídá na dotazy — proto v noci a jedna
   po druhé. Když na průběh exportu 15 s nepřijde dotaz, D1 ho sám zruší („Cancelled due to no
   poll() received in 15000ms“), takže se čeká tady, ne v dalším běhu. Další dotaz jde nejdřív
   `pauzaMs` po předchozím, po pomalé odpovědi hned (jako wrangler). Vrací odkaz ke stažení SQL
   (platí hodinu). */
async function exportuj(env, uuid, { pauzaMs = 1000, maxMs = 10 * 60_000, konecBehu } = {}) {
  const zacatek = Date.now();
  let telo = { output_format: 'polling' };
  let dotazu = 0;
  let nejdelsi = 0;
  for (;;) {
    const od = Date.now();
    const { result: r } = await cfApi(env, `/d1/database/${uuid}/export`, telo, konecBehu);
    const trvani = Date.now() - od;
    dotazu++;
    nejdelsi = Math.max(nejdelsi, trvani);
    const odkaz = r?.result?.signed_url ?? r?.signed_url;
    if (odkaz) return odkaz;
    if (r?.status === 'error' || r?.error) {
      const chyba = `Export selhal: ${r.error ?? 'bez popisu'}`;
      /* U exportu, který už běžel, i jak často se na průběh ptal: pozná se z toho, jestli byla
         mezera mezi dotazy u nás, nebo export zastavila D1. */
      if (dotazu === 1) throw new Error(chyba);
      throw new Error(`${veta(chyba)} Dotazů na průběh: ${dotazu} za ${Math.round((Date.now() - zacatek) / 1000)} s, nejdelší odpověď ${sekundy(nejdelsi)}.`);
    }
    if (r?.status === 'complete') throw new Error('Export doběhl bez odkazu ke stažení.');
    if (!r?.at_bookmark) throw new Error('Export: API nevrátilo at_bookmark.');
    if (Date.now() - zacatek > maxMs) throw new Error(`Export nedoběhl do ${Math.round(maxMs / 60_000)} min.`);
    telo = { output_format: 'polling', current_bookmark: r.at_bookmark };
    await new Promise((hotovo) => setTimeout(hotovo, Math.max(0, pauzaMs - trvani)));
    konecBehu?.throwIfAborted();
  }
}

/* Jeden dotaz přes API (/query); vrací řádky jako objekty. Když se zasekne nebo skončí chybou
   sítě, serveru či přetížení (429), zkusí se znovu po 1, 2, 4 a 8 s: API občas odpoví až po
   desítkách sekund (45 s při zkoušce zálohy k2-tas-db 1. 12. 2026, v D1 přitom dotaz trval
   desetinu sekundy) a 2. 12. 2026 v 7:05 vrátilo k2-tas-db třikrát za sebou během 3 s HTTP 429
   „internal error“, za chvíli už dotazy procházely. Chyba SQL (HTTP 4xx) se neopakuje, dopadla
   by stejně, a stejně tak odpověď přes `maxOdpoved` — tu záloha dotazy načte znovu po menší
   stránce. */
async function cfDotaz(env, uuid, sql, params = [], { konecBehu, pauzaMs = 1000, maxOdpoved = MAX_ODPOVED } = {}) {
  for (let pokus = 1; ; pokus++) {
    try {
      const { result } = await cfApi(env, `/d1/database/${uuid}/query`, { sql, params }, konecBehu, maxOdpoved);
      return result?.[0]?.results ?? [];
    } catch (err) {
      const docasna = !err?.prilisVelka && !(err?.status >= 400 && err.status < 500 && err.status !== 429);
      if (pokus >= 5 || !docasna || konecBehu?.aborted) throw err;
      await new Promise((hotovo) => setTimeout(hotovo, pauzaMs * 2 ** (pokus - 1)));
    }
  }
}

async function stahniExport(env, uuid, moznosti) {
  const odkaz = await exportuj(env, uuid, moznosti);
  const dump = await fetch(odkaz, { signal: sLimitem(moznosti.konecBehu, 10 * 60_000) });
  if (!dump.ok || !dump.body) throw new Error(`Stažení exportu selhalo (HTTP ${dump.status}).`);
  return dump.body;
}

/* Dotazy (src/dotazy.js) se zálohuje: databáze s virtuální tabulkou (fulltext FTS5), kterou
   D1 export odmítne celou; databáze, ve které tabulka odkazuje na tabulku založenou až po ní,
   protože export ukládá tabulky v pořadí sqlite_master a nešel by nahrát; databáze
   z ZALOHA_DOTAZY a částečná záloha. Ostatní exportem, ten je snímek jednoho okamžiku. */
async function zalohujDatabazi(env, db, klic, { castecna: nastaveni, ...moznosti }) {
  if (nastaveni?.chyba) throw new Error(nastaveni.chyba);
  const dotaz = (sql, params) => cfDotaz(env, db.uuid, sql, params, moznosti);
  const seznam = await dotaz('PRAGMA table_list');
  const dotazy =
    Boolean(nastaveni) ||
    vzdyDotazy(env, db.name) ||
    seznam.some((t) => t.type === 'virtual') ||
    odkazyDopredu(await dotaz("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND sql IS NOT NULL ORDER BY rowid")).length > 0;
  const zdroj = dotazy
    ? proudZTextu(sqlDotazy(dotaz, seznam, { bezDat: nastaveni?.bezDat }))
    : await stahniExport(env, db.uuid, moznosti);
  let sql = 0;
  const pocitadlo = new TransformStream({
    transform(kus, ovladac) { sql += kus.byteLength; ovladac.enqueue(kus); },
  });
  const proud = zdroj.pipeThrough(pocitadlo).pipeThrough(new CompressionStream('gzip'));
  const gz = await nahrajProud(env.ZALOHY, klic, proud, { contentType: 'application/gzip' });
  if (!sql) {
    await env.ZALOHY.delete(klic);
    throw new Error('Export je prázdný.');
  }
  const bezDat = nastaveni?.bezDat.filter((t) => seznam.some((s) => s.schema === 'main' && s.name === t));
  return { sql, gz, ...(dotazy && { dotazy: true }), ...(bezDat && { bezDat }) };
}

async function vypisZaloh(env, prefix) {
  const zalohy = [];
  let cursor;
  do {
    const vypis = await env.ZALOHY.list({ prefix, cursor });
    for (const o of vypis.objects) {
      const m = o.key.match(ZALOHA);
      if (m) zalohy.push({ db: m[1], datum: m[2], klic: o.key, velikost: o.size });
    }
    cursor = vypis.truncated ? vypis.cursor : undefined;
  } while (cursor);
  return zalohy;
}

/* Retence jen u databáze, která se právě úspěšně zazálohovala: selhávající databáze ani složka
   smazané databáze tak nepřijdou o žádnou zálohu. */
async function uklid(env, nazev, dnes) {
  const zalohy = (await vypisZaloh(env, `${nazev}/`)).filter((z) => z.db === nazev);
  const smazat = new Set(kSmazani(zalohy.map((z) => z.datum), dnes));
  const klice = zalohy.filter((z) => smazat.has(z.datum)).map((z) => z.klic);
  if (klice.length) await env.ZALOHY.delete(klice);
  return [...smazat].sort();
}

async function ulozStav(env, dnes, databaze, vysledky) {
  const posledni = new Map();
  for (const z of await vypisZaloh(env)) {
    if (!(posledni.get(z.db)?.datum >= z.datum)) posledni.set(z.db, z);
  }
  const stav = {
    cas: new Date().toISOString(),
    datum: dnes,
    databaze: databaze.map((db) => {
      const v = vysledky.find((x) => x.db === db.name);
      const p = posledni.get(db.name);
      const c = castecna(env, db.name);
      return {
        db: db.name,
        posledni: p?.datum ?? null,
        velikostGz: p?.velikost ?? null,
        velikostDb: db.file_size ?? null,
        ...(c?.bezDat && { castecna: { bezDat: c.bezDat, ...(c.maxGz && { maxGz: c.maxGz }) } }),
        ...(v && !v.ok && { chyba: v.chyba }),
      };
    }),
  };
  await ulozJson(env, STAV_KLIC, stav);
  return stav;
}

async function nactiJson(env, klic) {
  try {
    return (await (await env.ZALOHY.get(klic))?.json()) ?? null;
  } catch {
    return null;
  }
}

function ulozJson(env, klic, data) {
  return env.ZALOHY.put(klic, JSON.stringify(data, null, 2), { httpMetadata: { contentType: 'application/json' } });
}

export const nactiStav = (env) => nactiJson(env, STAV_KLIC);
export const nactiPrubeh = (env) => nactiJson(env, PRUBEH_KLIC);

/* Dnešní průběh: databáze, při kterých dnes Cloudflare ukončil běh. Zůstalo-li po předchozím
   pokusu `zpracovava`, skončil uprostřed téhle databáze. */
function dnesniPrubeh(ulozeny, dnes) {
  if (ulozeny?.datum !== dnes) return { datum: dnes, preruseno: [] };
  const preruseno = [...(ulozeny.preruseno ?? [])];
  const db = ulozeny.zpracovava?.db;
  if (db && !preruseno.includes(db)) preruseno.push(db);
  return { datum: dnes, preruseno };
}

/* Celý běh selhal (např. neplatný token) a e-mail poslal poslední pokus sám — ranní kontrola
   ho pak už neopakuje. */
export async function zapisChybuBehu(env, ted, chyba) {
  const dnes = datumPraha(ted);
  await ulozJson(env, PRUBEH_KLIC, { ...dnesniPrubeh(await nactiPrubeh(env), dnes), chyba });
}

/* `znovu` přepíše i dnešní zálohy, které už existují (ruční spuštění), `jen` zálohuje jen
   vyjmenované databáze. Databáze jdou od nejmenší, takže velká databáze, která se do běhu
   nevejde, nezdrží ostatní. Částečná záloha je malá i u velké databáze, jde proto mezi první.
   Po `limitMs` se další záloha nezačne a rozpracovaná se po `casMs` přeruší (cron má limit
   15 min) — zbytek dorovná další noční pokus. `pauzaMs` a `maxOdpoved` jen pro testy.
   `nadLimitem`: dnešní částečné zálohy větší než jejich `maxGz` (nejspíš v databázi přibyla
   velká tabulka). */
export async function zalohujVse(env, { ted = new Date(), znovu = false, jen, pauzaMs, maxOdpoved, limitMs = 12 * 60_000, casMs = CAS_BEHU_MS } = {}) {
  if (!env.CF_API_TOKEN || !env.CF_ACCOUNT_ID) throw new Error('Chybí CF_API_TOKEN (secret) nebo CF_ACCOUNT_ID (var).');
  const zacatek = Date.now();
  const konecBehu = AbortSignal.timeout(casMs);
  const dnes = datumPraha(ted);
  const poradi = (db) => (castecna(env, db.name) ? 0 : db.file_size ?? 0);
  const databaze = (await seznamDatabazi(env)).sort((a, b) => poradi(a) - poradi(b));
  const nezname = (jen ?? []).filter((nazev) => !databaze.some((db) => db.name === nazev));
  if (nezname.length) throw new Error(`Na účtu není databáze ${nezname.join(', ')}.`);
  const prubeh = dnesniPrubeh(await nactiPrubeh(env), dnes);
  const vysledky = [];
  for (const db of jen ? databaze.filter((d) => jen.includes(d.name)) : databaze) {
    const klic = `${db.name}/${dnes}.sql.gz`;
    const nastaveni = castecna(env, db.name);
    if (!znovu && (await env.ZALOHY.head(klic))) {
      vysledky.push({ db: db.name, ok: true, uzBylo: true });
      continue;
    }
    if (!znovu && prubeh.preruseno.includes(db.name)) {
      vysledky.push({ db: db.name, ok: false, chyba: sVelikosti(PRERUSENO, db, nastaveni) });
      continue;
    }
    if (konecBehu.aborted || Date.now() - zacatek > limitMs) {
      vysledky.push({ db: db.name, ok: false, chyba: 'Nestihlo se v tomto běhu, zkusí se v dalším.' });
      continue;
    }
    await ulozJson(env, PRUBEH_KLIC, { ...prubeh, zpracovava: { db: db.name, od: new Date().toISOString() } });
    try {
      const zaloha = await zalohujDatabazi(env, db, klic, { pauzaMs, maxOdpoved, konecBehu, castecna: nastaveni });
      const smazano = await uklid(env, db.name, dnes);
      vysledky.push({ db: db.name, ok: true, klic, ...zaloha, smazano });
    } catch (err) {
      const chyba = konecBehu.aborted
        ? `Záloha nedoběhla do limitu běhu (${Math.round(casMs / 60_000)} min) a přerušila se.`
        : String(err?.message ?? err);
      vysledky.push({ db: db.name, ok: false, chyba: sVelikosti(chyba, db, nastaveni) });
    }
  }
  await ulozJson(env, PRUBEH_KLIC, prubeh);
  const stav = await ulozStav(env, dnes, databaze, vysledky);
  const nadLimitem = stav.databaze
    .filter((d) => d.posledni === dnes && d.castecna?.maxGz && d.velikostGz > d.castecna.maxGz)
    .map((d) => ({ db: d.db, velikostGz: d.velikostGz, maxGz: d.castecna.maxGz }));
  return { datum: dnes, databazi: databaze.length, vysledky, stav, nadLimitem };
}

/* Stav pro monitoring (status.plegi.cz): v pořádku, když poslední běh není starší než 26 h,
   každá databáze má zálohu nejpozději ze včerejška (pražské datum) a žádný běh neskončil
   uprostřed zálohy (`nedobehl`: Cloudflare ho ukončil dřív, než zapsal stav). */
export function vyhodnotStav(stav, ted = new Date(), prubeh = null) {
  const od = prubeh?.zpracovava?.od;
  /* běh trvá nejvýš 15 min, rozpracovaná záloha starší než 20 min znamená ukončený běh */
  const nedobehl = od && ted.getTime() - Date.parse(od) > 20 * 60_000 ? { nedobehl: prubeh.zpracovava } : {};
  if (!stav?.cas) return { ok: false, cronNebezi: true, posledniBeh: null, databazi: 0, problemy: [], ...nedobehl };
  const cronNebezi = ted.getTime() - new Date(stav.cas).getTime() > 26 * 3600_000;
  const vcera = posunDen(datumPraha(ted), -1);
  const problemy = (stav.databaze ?? []).filter((d) => !d.posledni || d.posledni < vcera);
  return {
    ok: !cronNebezi && !problemy.length && !nedobehl.nedobehl,
    cronNebezi,
    posledniBeh: stav.cas,
    databazi: stav.databaze?.length ?? 0,
    problemy,
    ...nedobehl,
  };
}

/* Ranní kontrola po nočních pokusech. Běh, který Cloudflare ukončil, sám nic nepošle — pozná
   se podle toho, že dnes žádný běh nezapsal stav, nebo že poslední skončil uprostřed zálohy.
   Vrací podklad pro e-mail, když je problém, jinak null. */
export async function kontrolaBehu(env, ted = new Date()) {
  const dnes = datumPraha(ted);
  const [stav, prubeh] = await Promise.all([nactiStav(env), nactiPrubeh(env)]);
  const dnesni = prubeh?.datum === dnes ? prubeh : null;
  const zpracovava = dnesni?.zpracovava ?? null;
  if (!zpracovava && (stav?.datum === dnes || dnesni?.chyba)) return null;
  return { datum: dnes, posledniBeh: stav?.cas ?? null, zpracovava };
}
