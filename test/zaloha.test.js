import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env, createScheduledController } from 'cloudflare:test';
import worker, { POSLEDNI_POKUS, KONTROLA } from '../src/index.js';
import { zalohujVse, STAV_KLIC, PRUBEH_KLIC } from '../src/zaloha.js';
import { posunDen } from '../src/retence.js';
import { VELIKOST_CASTI } from '../src/nahrani.js';
import { upozorneni } from '../src/email.js';
import { odkazy, odkazyDopredu, spojHodnoty, sqlDotazy, KUS_ZNAKU } from '../src/dotazy.js';
import { preskladej, rozdelPrikazy } from '../scripts/preskladani.js';

const DNES = new Date('2026-09-27T00:17:00Z');
const db = (name, file_size = 1000) => ({ uuid: `uuid-${name}`, name, file_size });
const K2_BI = 3_052_683_264; /* k2-bi-db v listopadu 2026 */
/* Prostředí s nastavenou částečnou zálohou (ve vitest.config.js je prázdná, ať testy nezávisí
   na wrangler.toml). defineProperty, ne přiřazení — env je proxy. */
const sCastecnou = (castecna) => Object.create(env, { CASTECNA_ZALOHA: { value: castecna } });

/* Podvržené Cloudflare API, stažení exportu a Resend. `dumpy` a `chyby` podle názvu databáze.
   Export napoprvé hlásí „běží" a hotový je až při dotazu s bookmarkem (jako skutečné API),
   s `hnedHotovo` hned napoprvé. Export databáze z `bezKonce` nedoběhne nikdy, stažení dumpu
   z `pomalyDump` se po prvním kusu zasekne, dokud ho volající nepřeruší. `priExportu(nazev)`
   se zavolá na začátku každého exportu. Dotaz do databáze z `dotazChyby` skončí chybou API.
   Chyba exportu z `chyby` přijde až po `zrusitPo[nazev]` dotazech („běží“), každá odpověď
   na export trvá `zpozdeniExportu` ms. `selzeDotaz(nazev, sql)` vrátí HTTP status, kterým má
   dotaz selhat, jinak nic. `sql`: dotazy do databází v pořadí, jak přišly, i ty neúspěšné. */
function falesnyUcet({
  databaze = [], dumpy = {}, chyby = {}, dotazy = {}, dotazChyby = {}, hnedHotovo = false, vypisChyba,
  bezKonce = [], pomalyDump = [], priExportu, zrusitPo = {}, zpozdeniExportu = 0, selzeDotaz,
} = {}) {
  const volani = { exporty: 0, dotazy: 0, sql: [], emaily: [] };
  const exportu = {};
  const ok = (result, navic = {}, status = 200) => Response.json({ success: true, errors: [], messages: [], result, ...navic }, { status });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (vstup, init = {}) => {
    const url = new URL(typeof vstup === 'string' ? vstup : vstup.url);
    if (url.hostname === 'api.cloudflare.com') {
      expect(init.headers.Authorization).toBe('Bearer test-cf-token');
      const cesta = url.pathname.replace(`/client/v4/accounts/${env.CF_ACCOUNT_ID}`, '');
      if (cesta === '/d1/database') {
        if (vypisChyba) return Response.json({ success: false, errors: [{ code: 10000, message: vypisChyba }] }, { status: 403 });
        return ok(databaze, { result_info: { page: 1, per_page: 100, count: databaze.length, total_count: databaze.length } });
      }
      const dotazNa = cesta.match(/^\/d1\/database\/uuid-(.+)\/query$/)?.[1];
      if (dotazNa) {
        /* Databáze z `dotazy` odpovídá skutečným SQLite (lokální D1), ostatní nemají virtuální tabulku. */
        volani.dotazy++;
        if (dotazChyby[dotazNa]) return Response.json({ success: false, errors: [{ code: 7500, message: dotazChyby[dotazNa] }] }, { status: 500 });
        const { sql, params } = JSON.parse(init.body);
        volani.sql.push({ db: dotazNa, sql });
        const status = selzeDotaz?.(dotazNa, sql);
        if (status) return Response.json({ success: false, errors: [{ code: 7500, message: `chyba ${status}` }] }, { status });
        const results = dotazy[dotazNa] ? (await dotazy[dotazNa].prepare(sql).bind(...(params ?? [])).all()).results : [];
        return ok([{ results, success: true, meta: {} }]);
      }
      const nazev = cesta.match(/^\/d1\/database\/uuid-(.+)\/export$/)?.[1];
      if (nazev) {
        volani.exporty++;
        exportu[nazev] = (exportu[nazev] ?? 0) + 1;
        if (zpozdeniExportu) await new Promise((hotovo) => setTimeout(hotovo, zpozdeniExportu));
        const telo = JSON.parse(init.body);
        expect(telo.output_format).toBe('polling');
        if (!telo.current_bookmark) await priExportu?.(nazev);
        if (chyby[nazev] && exportu[nazev] > (zrusitPo[nazev] ?? 0)) {
          return ok({ type: 'export', at_bookmark: 'b1', status: 'error', error: chyby[nazev] });
        }
        const bezi = ok({ type: 'export', at_bookmark: 'b1', status: 'active', messages: [] }, {}, 202);
        if (bezKonce.includes(nazev) || (!telo.current_bookmark && !hnedHotovo)) return bezi;
        if (telo.current_bookmark) expect(telo.current_bookmark).toBe('b1');
        return ok({ type: 'export', at_bookmark: 'b1', status: 'complete', result: { filename: `${nazev}.sql`, signed_url: `https://export.test/${nazev}.sql` } });
      }
    }
    if (url.hostname === 'export.test') {
      const nazev = url.pathname.slice(1, -4);
      if (!pomalyDump.includes(nazev)) return new Response(dumpy[nazev]);
      return new Response(new ReadableStream({
        start(ovladac) {
          ovladac.enqueue(new TextEncoder().encode('CREATE TABLE x(a);\n'));
          init.signal?.addEventListener('abort', () => ovladac.error(init.signal.reason));
        },
      }));
    }
    if (url.hostname === 'api.resend.com') {
      volani.emaily.push(JSON.parse(init.body));
      return Response.json({ id: 'email-1' });
    }
    throw new Error(`Neočekávaný fetch: ${url}`);
  });
  return volani;
}

async function klice(prefix) {
  const vse = [];
  let cursor;
  do {
    const vypis = await env.ZALOHY.list({ prefix, cursor });
    vse.push(...vypis.objects.map((o) => o.key));
    cursor = vypis.truncated ? vypis.cursor : undefined;
  } while (cursor);
  return vse.sort();
}

async function rozbal(klic) {
  const o = await env.ZALOHY.get(klic);
  return new Uint8Array(await new Response(o.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
}
const text = async (klic) => new TextDecoder().decode(await rozbal(klic));
const json = async (klic) => (await env.ZALOHY.get(klic))?.json();

const denne = (od, doDne) => {
  const data = [];
  for (let d = od; d <= doDne; d = posunDen(d, 1)) data.push(d);
  return data;
};

beforeEach(async () => {
  const vse = await klice();
  if (vse.length) await env.ZALOHY.delete(vse);
});
afterEach(() => vi.restoreAllMocks());

describe('záloha všech databází účtu', () => {
  it('uloží každou databázi do <databáze>/<datum>.sql.gz a zapíše _stav.json', async () => {
    const ucet = falesnyUcet({
      databaze: [db('awam-rezervace-db'), db('omega-web-db')],
      dumpy: { 'awam-rezervace-db': 'CREATE TABLE a(x);\nINSERT INTO a VALUES(1);', 'omega-web-db': 'CREATE TABLE b(y);' },
    });
    const beh = await zalohujVse(env, { ted: DNES, pauzaMs: 0 });

    expect(beh.vysledky.map((v) => v.ok)).toEqual([true, true]);
    expect(ucet.exporty).toBe(4); /* u každé: spuštění + jeden dotaz s bookmarkem */
    expect(await klice()).toEqual(['_prubeh.json', '_stav.json', 'awam-rezervace-db/2026-09-27.sql.gz', 'omega-web-db/2026-09-27.sql.gz']);
    expect(await text('awam-rezervace-db/2026-09-27.sql.gz')).toBe('CREATE TABLE a(x);\nINSERT INTO a VALUES(1);');
    expect(await text('omega-web-db/2026-09-27.sql.gz')).toBe('CREATE TABLE b(y);');
    expect((await env.ZALOHY.head('omega-web-db/2026-09-27.sql.gz')).httpMetadata.contentType).toBe('application/gzip');

    const stav = await (await env.ZALOHY.get(STAV_KLIC)).json();
    expect(stav.datum).toBe('2026-09-27');
    expect(stav.databaze).toEqual([
      { db: 'awam-rezervace-db', posledni: '2026-09-27', velikostGz: expect.any(Number), velikostDb: 1000 },
      { db: 'omega-web-db', posledni: '2026-09-27', velikostGz: expect.any(Number), velikostDb: 1000 },
    ]);
    expect(await json(PRUBEH_KLIC)).toEqual({ datum: '2026-09-27', preruseno: [] });
  });

  it('další pokus téhož dne už hotové zálohy nepřepisuje, ?znovu ano', async () => {
    const ucet = falesnyUcet({ databaze: [db('a-db')], dumpy: { 'a-db': 'SQL' }, hnedHotovo: true });
    await zalohujVse(env, { ted: DNES, pauzaMs: 0 });
    const druhy = await zalohujVse(env, { ted: DNES, pauzaMs: 0 });
    expect(druhy.vysledky).toEqual([{ db: 'a-db', ok: true, uzBylo: true }]);
    expect(ucet.exporty).toBe(1);
    await zalohujVse(env, { ted: DNES, pauzaMs: 0, znovu: true });
    expect(ucet.exporty).toBe(2);
  });

  it('retence po úspěšné záloze; databáze, jejíž export selže, nepřijde o žádnou zálohu', async () => {
    const stare = denne('2026-02-20', '2026-09-26');
    for (const nazev of ['ok-db', 'rozbita-db']) {
      await Promise.all(stare.map((d) => env.ZALOHY.put(`${nazev}/${d}.sql.gz`, 'x')));
    }
    await env.ZALOHY.put('ok-db/poznamka.txt', 'ručně nahraný soubor retence nemaže');
    falesnyUcet({ databaze: [db('ok-db'), db('rozbita-db')], dumpy: { 'ok-db': 'SQL' }, chyby: { 'rozbita-db': 'Database is locked' } });

    const beh = await zalohujVse(env, { ted: DNES, pauzaMs: 0 });

    expect(beh.vysledky[1]).toEqual({ db: 'rozbita-db', ok: false, chyba: 'Export selhal: Database is locked' });
    expect(await klice('ok-db/')).toEqual([
      ...['2026-03-31', '2026-04-30', '2026-05-31', '2026-06-30', '2026-07-31', '2026-08-31'].map((d) => `ok-db/${d}.sql.gz`),
      ...denne('2026-09-21', '2026-09-27').map((d) => `ok-db/${d}.sql.gz`),
      'ok-db/poznamka.txt',
    ]);
    expect(await klice('rozbita-db/')).toHaveLength(stare.length);
    const stav = await (await env.ZALOHY.get(STAV_KLIC)).json();
    expect(stav.databaze[1]).toMatchObject({ db: 'rozbita-db', posledni: '2026-09-26', chyba: 'Export selhal: Database is locked' });
  });

  it('navazuje na starší nekomprimované .sql (osobní účet) a retencí je postupně uklidí', async () => {
    const stare = denne('2026-08-20', '2026-09-26');
    await Promise.all(stare.map((d) => env.ZALOHY.put(`todo-db/${d}.sql`, 'SQL')));
    falesnyUcet({ databaze: [db('todo-db')], dumpy: { 'todo-db': 'SQL' } });
    await zalohujVse(env, { ted: DNES, pauzaMs: 0 });
    expect(await klice('todo-db/')).toEqual([
      'todo-db/2026-08-31.sql',
      ...denne('2026-09-21', '2026-09-26').map((d) => `todo-db/${d}.sql`),
      'todo-db/2026-09-27.sql.gz',
    ]);
  });

  it('složka smazané databáze zůstane beze změny', async () => {
    const stare = denne('2026-01-01', '2026-09-20');
    await Promise.all(stare.map((d) => env.ZALOHY.put(`smazana-db/${d}.sql.gz`, 'x')));
    falesnyUcet({ databaze: [db('a-db')], dumpy: { 'a-db': 'SQL' } });
    await zalohujVse(env, { ted: DNES, pauzaMs: 0 });
    expect(await klice('smazana-db/')).toHaveLength(stare.length);
  });

  it('velký export jde do R2 po částech a rozbalí se na původní obsah', async () => {
    /* ~20 MB „SQL" z 16 náhodných písmen: gzip ho zmenší jen na polovinu → víc než jedna část */
    const velky = new Uint8Array(20 * 1024 * 1024);
    for (let i = 0; i < velky.length; i += 65536) crypto.getRandomValues(velky.subarray(i, i + 65536));
    for (let i = 0; i < velky.length; i++) velky[i] = 97 + (velky[i] & 15);
    falesnyUcet({ databaze: [db('velka-db')], dumpy: { 'velka-db': velky } });

    const beh = await zalohujVse(env, { ted: DNES, pauzaMs: 0 });

    expect(beh.vysledky[0]).toMatchObject({ ok: true, sql: velky.length });
    expect(beh.vysledky[0].gz).toBeGreaterThan(VELIKOST_CASTI);
    const zpet = await rozbal('velka-db/2026-09-27.sql.gz');
    const hash = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].join(',');
    expect(await hash(zpet)).toBe(await hash(velky));
  });

  it('prázdný export je chyba a nezůstane po něm soubor', async () => {
    falesnyUcet({ databaze: [db('prazdna-db')], dumpy: { 'prazdna-db': '' } });
    const beh = await zalohujVse(env, { ted: DNES, pauzaMs: 0 });
    expect(beh.vysledky[0]).toEqual({ db: 'prazdna-db', ok: false, chyba: 'Export je prázdný.' });
    expect(await env.ZALOHY.head('prazdna-db/2026-09-27.sql.gz')).toBeNull();
  });
});

describe('velké databáze a limity Cloudflare', () => {
  it('databáze jdou od nejmenší, stav uvádí i jejich velikost', async () => {
    falesnyUcet({
      databaze: [db('k2-bi-db', K2_BI), db('awam-rezervace-db', 2_035_712), db('google-ads-db', 278_159_360)],
      dumpy: { 'k2-bi-db': 'A', 'awam-rezervace-db': 'B', 'google-ads-db': 'C' },
      hnedHotovo: true,
    });
    const beh = await zalohujVse(env, { ted: DNES, pauzaMs: 0 });
    expect(beh.vysledky.map((v) => [v.db, v.ok])).toEqual([['awam-rezervace-db', true], ['google-ads-db', true], ['k2-bi-db', true]]);
    expect(beh.stav.databaze.map((d) => [d.db, d.velikostDb])).toEqual([
      ['awam-rezervace-db', 2_035_712], ['google-ads-db', 278_159_360], ['k2-bi-db', K2_BI],
    ]);
  });

  it('před každou zálohou zapíše rozpracovanou databázi do _prubeh.json, na konci ji smaže', async () => {
    const rozpracovane = [];
    falesnyUcet({
      databaze: [db('b-db', 2000), db('a-db', 1000)],
      dumpy: { 'a-db': 'A', 'b-db': 'B' },
      hnedHotovo: true,
      priExportu: async () => rozpracovane.push((await json(PRUBEH_KLIC)).zpracovava),
    });
    await zalohujVse(env, { ted: DNES, pauzaMs: 0 });
    expect(rozpracovane).toEqual([{ db: 'a-db', od: expect.any(String) }, { db: 'b-db', od: expect.any(String) }]);
    expect(await json(PRUBEH_KLIC)).toEqual({ datum: '2026-09-27', preruseno: [] });
  });

  it('export, který nedoběhne do limitu běhu, se přeruší a běh stihne zapsat stav', async () => {
    falesnyUcet({ databaze: [db('k2-bi-db', K2_BI), db('a-db')], dumpy: { 'a-db': 'SQL' }, bezKonce: ['k2-bi-db'] });
    const beh = await zalohujVse(env, { ted: DNES, pauzaMs: 5, casMs: 300 });
    expect(beh.vysledky[0]).toMatchObject({ db: 'a-db', ok: true });
    expect(beh.vysledky[1]).toEqual({
      db: 'k2-bi-db', ok: false, chyba: expect.stringMatching(/^Záloha nedoběhla do limitu běhu \(\d+ min\) a přerušila se\. Databáze má 3,05 GB\.$/),
    });
    expect((await json(STAV_KLIC)).databaze[1]).toMatchObject({ db: 'k2-bi-db', posledni: null, chyba: beh.vysledky[1].chyba });
    expect(await json(PRUBEH_KLIC)).toEqual({ datum: '2026-09-27', preruseno: [] });
  });

  it('stažení exportu se s koncem běhu přeruší a v R2 po něm nic nezůstane', async () => {
    falesnyUcet({ databaze: [db('k2-tas-db', 1_159_237_632), db('a-db')], dumpy: { 'a-db': 'SQL' }, pomalyDump: ['k2-tas-db'], hnedHotovo: true });
    const beh = await zalohujVse(env, { ted: DNES, pauzaMs: 0, casMs: 300 });
    expect(beh.vysledky[1]).toMatchObject({ db: 'k2-tas-db', ok: false, chyba: expect.stringMatching(/^Záloha nedoběhla do limitu běhu .* Databáze má 1,16 GB\.$/) });
    expect(await klice()).toEqual(['_prubeh.json', '_stav.json', 'a-db/2026-09-27.sql.gz']);
  });

  it('po limitu běhu se další záloha nezačne', async () => {
    const ucet = falesnyUcet({ databaze: [db('a-db', 1), db('b-db', 2)], dumpy: { 'b-db': 'SQL' }, bezKonce: ['a-db'] });
    const beh = await zalohujVse(env, { ted: DNES, pauzaMs: 5, casMs: 200 });
    expect(beh.vysledky[1]).toEqual({ db: 'b-db', ok: false, chyba: 'Nestihlo se v tomto běhu, zkusí se v dalším.' });
    expect(ucet.exporty).toBeGreaterThan(1);
    expect(await env.ZALOHY.head('b-db/2026-09-27.sql.gz')).toBeNull();
  });

  it('databázi, při které Cloudflare ukončil předchozí pokus, další pokusy ten den vynechají', async () => {
    /* běh v 0:17 skončil uprostřed k2-bi-db: zůstal po něm jen _prubeh.json */
    await env.ZALOHY.put(PRUBEH_KLIC, JSON.stringify({ datum: '2026-09-27', preruseno: [], zpracovava: { db: 'k2-bi-db', od: '2026-09-27T00:24:00Z' } }));
    const ucet = falesnyUcet({ databaze: [db('k2-bi-db', K2_BI), db('a-db')], dumpy: { 'a-db': 'A', 'k2-bi-db': 'K' }, hnedHotovo: true });

    const druhy = await zalohujVse(env, { ted: new Date('2026-09-27T01:17:00Z'), pauzaMs: 0 });
    expect(druhy.vysledky).toEqual([
      expect.objectContaining({ db: 'a-db', ok: true }),
      { db: 'k2-bi-db', ok: false, chyba: expect.stringMatching(/^Při záloze této databáze dnes už Cloudflare ukončil běh .* Databáze má 3,05 GB\.$/) },
    ]);
    expect(ucet.exporty).toBe(1);
    expect(await json(PRUBEH_KLIC)).toEqual({ datum: '2026-09-27', preruseno: ['k2-bi-db'] });

    await zalohujVse(env, { ted: new Date('2026-09-27T02:17:00Z'), pauzaMs: 0 });
    expect(ucet.exporty).toBe(1); /* ani poslední pokus ji nezkouší */
    await zalohujVse(env, { ted: new Date('2026-09-27T02:17:00Z'), pauzaMs: 0, znovu: true });
    expect(ucet.exporty).toBe(3); /* ruční ?znovu=1 ano */
    const zitra = await zalohujVse(env, { ted: new Date('2026-09-28T00:17:00Z'), pauzaMs: 0 });
    expect(zitra.vysledky.map((v) => v.ok)).toEqual([true, true]); /* další den znovu */
  });

  it('?db= zálohuje jen vyjmenované databáze, stav je dál za všechny', async () => {
    const ucet = falesnyUcet({ databaze: [db('a-db'), db('b-db')], dumpy: { 'a-db': 'A', 'b-db': 'B' }, hnedHotovo: true });
    const beh = await zalohujVse(env, { ted: DNES, pauzaMs: 0, jen: ['b-db'] });
    expect(beh.vysledky.map((v) => v.db)).toEqual(['b-db']);
    expect(ucet.exporty).toBe(1);
    expect(beh.stav.databaze.map((d) => [d.db, d.posledni])).toEqual([['a-db', null], ['b-db', '2026-09-27']]);
    await expect(zalohujVse(env, { ted: DNES, pauzaMs: 0, jen: ['b-db', 'preklep-db'] })).rejects.toThrow('Na účtu není databáze preklep-db.');
  });
});

/* Rozdělí SQL zálohy na příkazy jako `wrangler d1 execute --file`: středník mimo řetězce
   a komentáře, u triggeru až za END (lokální D1 exec() dělí jen po řádcích). */
function prikazy(sql) {
  const vysledek = [];
  let zacatek = 0;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'" || c === '"') {
      for (i++; i < sql.length && !(sql[i] === c && sql[i + 1] !== c); i += sql[i] === c ? 2 : 1);
    } else if (c === '-' && sql[i + 1] === '-') {
      i = sql.indexOf('\n', i);
      if (i < 0) break;
    } else if (c === ';') {
      const prikaz = sql.slice(zacatek, i).trim();
      const bezKomentaru = prikaz.replace(/^(--[^\n]*\n\s*)+/, '');
      if (/^CREATE\s+TRIGGER\b/i.test(bezKomentaru) && !/\bEND$/i.test(prikaz)) continue;
      if (bezKomentaru) vysledek.push(prikaz);
      zacatek = i + 1;
    }
  }
  return vysledek;
}

/* Databáze jako jezerka-db: fulltext s vlastním obsahem, fulltext nad tabulkou (externí obsah)
   s triggerem, fulltext bez obsahu, AUTOINCREMENT, WITHOUT ROWID, generovaný sloupec, index,
   pohled a hodnoty, které se přes JSON snadno pokazí (velké celé číslo, desetinné, blob). */
const SCHEMA = [
  `CREATE TABLE autori (id INTEGER PRIMARY KEY AUTOINCREMENT, jmeno TEXT NOT NULL, cislo INTEGER, kurz REAL, data BLOB, poznamka TEXT)`,
  `CREATE TABLE stitky (kod TEXT PRIMARY KEY, nazev TEXT) WITHOUT ROWID`,
  `CREATE TABLE clanky (id INTEGER PRIMARY KEY, autor_id INTEGER REFERENCES autori (id), titulek TEXT, text TEXT,
     delka INTEGER GENERATED ALWAYS AS (length(text)) VIRTUAL)`,
  `CREATE TABLE "objednávky-2026" ("select" TEXT, "a""b" INTEGER)`,
  `CREATE INDEX clanky_autor ON clanky (autor_id)`,
  `CREATE VIRTUAL TABLE hledani USING fts5(titulek, text, zdroj UNINDEXED, tokenize = 'unicode61 remove_diacritics 2')`,
  `CREATE VIRTUAL TABLE clanky_fts USING fts5(titulek, text, content='clanky', content_rowid='id')`,
  `CREATE VIRTUAL TABLE bez_obsahu USING fts5(t, content='')`,
  `CREATE TRIGGER clanky_ai AFTER INSERT ON clanky BEGIN
     INSERT INTO clanky_fts (rowid, titulek, text) VALUES (new.id, new.titulek, new.text);
   END`,
  `CREATE VIEW clanky_autoru AS SELECT a.jmeno, c.titulek FROM clanky c JOIN autori a ON a.id = c.autor_id`,
];

async function naplnZdroj() {
  const d = env.ZDROJ;
  await d.batch(SCHEMA.map((q) => d.prepare(q)));
  await d.batch([
    d.prepare(`INSERT INTO autori (jmeno, cislo, kurz, data, poznamka) VALUES ('Jiří Novák', 9007199254740993, 0.1 + 0.2, X'00FF10', 'O''Brien; řádek
nový')`),
    d.prepare(`INSERT INTO autori (jmeno) VALUES ('Anna')`),
    d.prepare(`INSERT INTO autori (jmeno) VALUES ('smazaný')`),
    d.prepare(`DELETE FROM autori WHERE jmeno = 'smazaný'`),
    d.prepare(`INSERT INTO stitky VALUES ('b', 'Béčko'), ('a', 'Áčko')`),
    d.prepare(`INSERT INTO clanky (id, autor_id, titulek, text) VALUES (1, 1, 'Žlutý kůň', 'úpěl ďábelské ódy'), (2, 2, 'Jezero', 'koupání; "uvozovky"')`),
    d.prepare(`INSERT INTO "objednávky-2026" VALUES ('drop table', 7)`),
    d.prepare(`INSERT INTO bez_obsahu (t) VALUES ('nic se nezálohuje')`),
  ]);
  /* 250 řádků fulltextu: víc stránek čtení */
  const radky = Array.from({ length: 250 }, (_, i) => d.prepare(`INSERT INTO hledani (rowid, titulek, text, zdroj) VALUES (?, ?, ?, ?)`)
    .bind(i * 3 + 1, `Stránka ${i}`, i % 50 === 0 ? 'žlutý kůň na jezeře' : `obsah ${i}`, `page:${i}:cs`));
  await d.batch(radky);
}

const vsechno = async (d, sql) => (await d.prepare(sql).all()).results;

describe('databáze s fulltextem (FTS5), kterou D1 export neumí', () => {
  it('zazálohuje se dotazy a ze zálohy jde obnovit včetně fulltextu', async () => {
    await naplnZdroj();
    const ucet = falesnyUcet({
      databaze: [db('jezerka-db')],
      dotazy: { 'jezerka-db': env.ZDROJ },
      chyby: { 'jezerka-db': 'D1 Export error: cannot export databases with virtual tables (like FTS5)' },
    });

    const beh = await zalohujVse(env, { ted: DNES, pauzaMs: 0 });

    expect(beh.vysledky[0]).toMatchObject({ db: 'jezerka-db', ok: true, dotazy: true });
    expect(ucet.exporty).toBe(0);
    const sql = await text('jezerka-db/2026-09-27.sql.gz');
    expect(sql).not.toMatch(/_cf_|hledani_data|hledani_idx|hledani_content|clanky_fts_data/);

    await env.CIL.batch(prikazy(sql).map((q) => env.CIL.prepare(q)));

    const autori = `SELECT id, jmeno, quote(cislo) AS cislo, quote(kurz) AS kurz, hex(data) AS data, poznamka FROM autori ORDER BY id`;
    expect(await vsechno(env.CIL, autori)).toEqual(await vsechno(env.ZDROJ, autori));
    expect((await vsechno(env.CIL, autori))[0]).toMatchObject({ cislo: '9007199254740993', data: '00FF10', poznamka: "O'Brien; řádek\nnový" });
    for (const dotaz of [
      'SELECT * FROM stitky',
      'SELECT id, autor_id, titulek, text, delka FROM clanky ORDER BY id',
      'SELECT * FROM "objednávky-2026"',
      'SELECT * FROM clanky_autoru ORDER BY titulek',
      'SELECT name, seq FROM sqlite_sequence',
    ]) {
      expect(await vsechno(env.CIL, dotaz)).toEqual(await vsechno(env.ZDROJ, dotaz));
    }

    /* fulltext s vlastním obsahem: všechny řádky i s rowid a funkční hledání bez diakritiky */
    expect(await vsechno(env.CIL, 'SELECT count(*) AS n FROM hledani')).toEqual([{ n: 250 }]);
    const najdi = `SELECT rowid, titulek, zdroj FROM hledani WHERE hledani MATCH 'zluty' ORDER BY rowid`;
    expect(await vsechno(env.CIL, najdi)).toEqual(await vsechno(env.ZDROJ, najdi));
    expect(await vsechno(env.CIL, najdi)).toHaveLength(5);
    /* fulltext nad tabulkou: index přestavěný ('rebuild') a trigger obnovený až po datech */
    const vClancich = `SELECT rowid FROM clanky_fts WHERE clanky_fts MATCH 'upel' ORDER BY rowid`;
    expect(await vsechno(env.CIL, vClancich)).toEqual([{ rowid: 1 }]);
    await env.CIL.prepare(`INSERT INTO clanky (id, autor_id, titulek, text) VALUES (3, 1, 'Nový', 'úpěl znovu')`).run();
    expect(await vsechno(env.CIL, vClancich)).toEqual([{ rowid: 1 }, { rowid: 3 }]);
    /* AUTOINCREMENT pokračuje za smazaným id 3 */
    expect((await env.CIL.prepare(`INSERT INTO autori (jmeno) VALUES ('Nový') RETURNING id`).first()).id).toBe(4);
    /* fulltext bez obsahu se založí prázdný, naplnit ho musí aplikace */
    expect(sql).toContain("-- bez_obsahu: fulltext bez obsahu (content='')");
    expect(await vsechno(env.CIL, 'SELECT count(*) AS n FROM bez_obsahu')).toEqual([{ n: 0 }]);
    expect((await vsechno(env.CIL, `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'clanky_autor'`))).toHaveLength(1);
  });

  it('databáze bez virtuální tabulky dál jde exportem', async () => {
    const ucet = falesnyUcet({ databaze: [db('a-db')], dumpy: { 'a-db': 'SQL' } });
    const beh = await zalohujVse(env, { ted: DNES, pauzaMs: 0 });
    expect(beh.vysledky[0]).toEqual(expect.not.objectContaining({ dotazy: true }));
    expect(ucet.dotazy).toBe(2); /* jen PRAGMA table_list a pořadí tabulek ze sqlite_master */
    expect(ucet.exporty).toBe(2);
  });
});

describe('pořadí tabulek v záloze (odkaz na později založenou tabulku)', () => {
  it('najde odkazy ve všech zápisech REFERENCES a ty, které vedou dopředu', () => {
    expect(odkazy(`CREATE TABLE a (b_id REFERENCES b(id), c INTEGER references "Cé ""x"""(id), d REFERENCES [e f],
      g REFERENCES \`h\`, i REFERENCES j, k TEXT DEFAULT 'bez odkazu')`)).toEqual(['b', 'cé "x"', 'e f', 'h', 'j']);
    expect(odkazyDopredu([
      { name: 'zakazky', sql: 'CREATE TABLE zakazky (id INTEGER PRIMARY KEY, objekt_id REFERENCES Objekty, nadrazena REFERENCES zakazky)' },
      { name: 'Objekty', sql: 'CREATE TABLE Objekty (id INTEGER PRIMARY KEY)' },
      { name: 'polozky', sql: 'CREATE TABLE polozky (zakazka_id REFERENCES zakazky, objekt_id REFERENCES objekty)' },
    ])).toEqual(['zakazky → objekty']);
  });

  it('databázi s odkazem dopředu zazálohuje dotazy, nejdřív tabulky a data rodičů napřed; obnova projde i po příkazech', async () => {
    const zdroj = env.ZDROJ_PORADI;
    /* jako k2-bi-db: sloupec s odkazem na později založenou tabulku přidaný přes ALTER TABLE */
    await zdroj.batch([
      'CREATE TABLE firmy (id INTEGER PRIMARY KEY, nazev TEXT NOT NULL)',
      'CREATE TABLE zakazky (id INTEGER PRIMARY KEY, firma_id INTEGER NOT NULL REFERENCES firmy (id), nazev TEXT)',
      'CREATE TABLE stitky_zakazek (zakazka_id INTEGER NOT NULL REFERENCES zakazky, stitek TEXT NOT NULL REFERENCES "Stitky")',
      'CREATE TABLE objekty (id INTEGER PRIMARY KEY, nazev TEXT NOT NULL)',
      'ALTER TABLE zakazky ADD COLUMN objekt_id INTEGER REFERENCES objekty(id)',
      'CREATE TABLE "Stitky" (kod TEXT PRIMARY KEY) WITHOUT ROWID',
      `INSERT INTO firmy VALUES (1, 'K2'), (2, 'PLEGI')`,
      `INSERT INTO objekty VALUES (5, 'Havlíčkova')`,
      `INSERT INTO "Stitky" VALUES ('a'), ('b')`,
      `INSERT INTO zakazky VALUES (10, 1, 'Oprava; střechy', 5), (11, 2, 'Web', NULL)`,
      `INSERT INTO stitky_zakazek VALUES (10, 'a'), (11, 'b')`,
    ].map((q) => zdroj.prepare(q)));
    const ucet = falesnyUcet({
      databaze: [db('poradi-db')], dotazy: { 'poradi-db': zdroj }, chyby: { 'poradi-db': 'export se tu nemá spustit' },
    });

    const beh = await zalohujVse(env, { ted: DNES, pauzaMs: 0 });

    expect(beh.vysledky[0]).toMatchObject({ db: 'poradi-db', ok: true, dotazy: true });
    expect(ucet.exporty).toBe(0);
    const sql = await text('poradi-db/2026-09-27.sql.gz');
    expect(sql).toMatch(/^-- Záloha dotazy: tabulka odkazuje na tabulku založenou až po ní \(zakazky → objekty, stitky_zakazek → stitky\)/);
    expect(sql.indexOf('INSERT INTO')).toBeGreaterThan(sql.lastIndexOf('CREATE TABLE'));
    const poradiDat = [...new Set([...sql.matchAll(/^INSERT INTO "([^"]+)"/gm)].map((m) => m[1]))];
    expect(poradiDat).toEqual(['firmy', 'objekty', 'zakazky', 'Stitky', 'stitky_zakazek']);

    /* po jednotlivých příkazech (jako po blocích v D1 Console): bez odložené kontroly cizích
       klíčů projde jen tehdy, když data rodičů jdou napřed */
    const cil = env.CIL_PORADI;
    for (const q of prikazy(sql)) await cil.prepare(q).run();
    for (const dotaz of [
      'SELECT * FROM firmy ORDER BY id',
      'SELECT * FROM objekty',
      'SELECT * FROM zakazky ORDER BY id',
      'SELECT * FROM "Stitky" ORDER BY kod',
      'SELECT * FROM stitky_zakazek ORDER BY zakazka_id',
    ]) {
      expect(await vsechno(cil, dotaz)).toEqual(await vsechno(zdroj, dotaz));
    }
    await expect(cil.prepare(`INSERT INTO zakazky VALUES (99, 999, 'bez firmy', NULL)`).run()).rejects.toThrow(/FOREIGN KEY/);
  });

  it('tabulka se 100 sloupci (víc, než unese řetěz ||) se zazálohuje dotazy a obnoví', async () => {
    /* jako reservations v awam-rezervace-db: široká tabulka s odkazem na později založenou tabulku */
    const navic = Array.from({ length: 98 }, (_, i) => `s${i + 1}`);
    const zdroj = env.ZDROJ_SIROKA;
    await zdroj.batch([
      `CREATE TABLE siroka (id INTEGER PRIMARY KEY, typ_id INTEGER REFERENCES typy(id), ${navic.map((s) => `${s} TEXT`).join(', ')})`,
      'CREATE TABLE typy (id INTEGER PRIMARY KEY, nazev TEXT)',
      `INSERT INTO typy VALUES (1, 'A')`,
      `INSERT INTO siroka (id, typ_id, s1, s50, s98) VALUES (1, 1, 'první; ''uvozovka''', 'prostředek', 'poslední'), (2, NULL, NULL, 9007199254740993, X'00FF')`,
    ].map((q) => zdroj.prepare(q)));
    falesnyUcet({ databaze: [db('siroka-db')], dotazy: { 'siroka-db': zdroj } });

    const beh = await zalohujVse(env, { ted: DNES, pauzaMs: 0 });

    expect(beh.vysledky[0]).toMatchObject({ db: 'siroka-db', ok: true, dotazy: true });
    const cil = env.CIL_SIROKA;
    await cil.batch(prikazy(await text('siroka-db/2026-09-27.sql.gz')).map((q) => cil.prepare(q)));
    const vse = `SELECT id, typ_id, s1, quote(s50) AS s50, hex(s98) AS s98, s2 FROM siroka ORDER BY id`;
    expect(await vsechno(cil, vse)).toEqual(await vsechno(zdroj, vse));
    const hex = (s) => [...new TextEncoder().encode(s)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
    expect(await vsechno(cil, vse)).toEqual([
      { id: 1, typ_id: 1, s1: "první; 'uvozovka'", s50: "'prostředek'", s98: hex('poslední'), s2: null },
      { id: 2, typ_id: null, s1: null, s50: "'9007199254740993'", s98: '00FF', s2: null },
    ]);
    /* hloubka výrazu roste s logaritmem počtu sloupců: u 100 sloupců 7 úrovní závorek */
    const hloubka = (vyraz) => [...vyraz].reduce(([max, h], c) => (c === '(' ? [Math.max(max, h + 1), h + 1] : c === ')' ? [max, h - 1] : [max, h]), [0, 0])[0];
    expect(hloubka(spojHodnoty(Array.from({ length: 100 }, (_, i) => `x${i}`)))).toBe(7);
  });

  it('skript před obnovou přeskládá zálohu z D1 exportu tak, aby šla nahrát', async () => {
    /* jako D1 export: tabulky v pořadí sqlite_master, každá hned s daty; texty se středníkem,
       „komentářem“ a příkazem na začátku řádku; trigger s CASE … END uvnitř */
    const zExportu = [
      'PRAGMA defer_foreign_keys=TRUE;',
      'CREATE TABLE zakazky (id INTEGER PRIMARY KEY, nazev TEXT, objekt_id INTEGER REFERENCES objekty(id));',
      `INSERT INTO "zakazky" VALUES(1,'středník; a -- tohle není komentář',5);`,
      `INSERT INTO "zakazky" VALUES(2,'víc řádků\nCREATE TABLE neni_prikaz (x);\nkonec',NULL);`,
      'CREATE TABLE objekty (\n  id INTEGER PRIMARY KEY,\n  nazev TEXT\n);',
      `INSERT INTO "objekty" VALUES(5,'O''Brien');`,
      'CREATE TABLE log (co TEXT);',
      `CREATE TRIGGER zakazky_log AFTER UPDATE ON zakazky BEGIN\n  INSERT INTO log VALUES (CASE WHEN new.nazev IS NULL THEN 'prázdné' ELSE 'změna; ' || new.nazev END);\nEND;`,
    ].join('\n');
    await expect(env.CIL_SKRIPT.batch(prikazy(zExportu).map((q) => env.CIL_SKRIPT.prepare(q)))).rejects.toThrow(/no such table: main\.objekty/);

    const { sql, tabulek, prikazu } = preskladej(zExportu);
    expect({ tabulek, prikazu }).toEqual({ tabulek: 3, prikazu: 8 });
    expect(rozdelPrikazy(sql).map((p) => p.trim().split(/[\s(]/).slice(0, 3).join(' '))).toEqual([
      'PRAGMA defer_foreign_keys=TRUE;', 'CREATE TABLE zakazky', 'CREATE TABLE objekty', 'CREATE TABLE log',
      'INSERT INTO "zakazky"', 'INSERT INTO "zakazky"', 'INSERT INTO "objekty"', 'CREATE TRIGGER zakazky_log',
    ]);
    const cil = env.CIL_PRESKLADANA;
    await cil.batch(prikazy(sql).map((q) => cil.prepare(q)));
    expect(await vsechno(cil, 'SELECT * FROM zakazky ORDER BY id')).toEqual([
      { id: 1, nazev: 'středník; a -- tohle není komentář', objekt_id: 5 },
      { id: 2, nazev: 'víc řádků\nCREATE TABLE neni_prikaz (x);\nkonec', objekt_id: null },
    ]);
    expect(await vsechno(cil, 'SELECT * FROM objekty')).toEqual([{ id: 5, nazev: "O'Brien" }]);
    await cil.prepare(`UPDATE zakazky SET nazev = 'nový' WHERE id = 2`).run();
    expect(await vsechno(cil, 'SELECT co FROM log')).toEqual([{ co: 'změna; nový' }]);
  });
});

/* Databáze jako k2-bi-db: velké tabulky z ABRY (deník, log syncu) jdou do zálohy bez dat, ruční
   data s daty. Ruční tabulka má trigger do auditu, který se při obnově nesmí spustit podruhé;
   nad velkou tabulkou je index a pohled, d1_migrations má data. */
const SCHEMA_K2 = [
  `CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`,
  `CREATE TABLE firmy (id INTEGER PRIMARY KEY, nazev TEXT NOT NULL)`,
  `CREATE TABLE denik (id INTEGER PRIMARY KEY AUTOINCREMENT, firma_id INTEGER NOT NULL REFERENCES firmy (id), castka REAL)`,
  `CREATE TABLE sync_log (id INTEGER PRIMARY KEY, firma_id INTEGER REFERENCES firmy (id), zprava TEXT)`,
  `CREATE TABLE kategorie_rucne (id INTEGER PRIMARY KEY, firma_id INTEGER NOT NULL REFERENCES firmy (id), poznamka TEXT)`,
  `CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, co TEXT NOT NULL)`,
  `CREATE INDEX idx_denik_firma ON denik (firma_id)`,
  `CREATE TRIGGER kategorie_audit AFTER INSERT ON kategorie_rucne BEGIN
     INSERT INTO audit_log (co) VALUES ('kategorie ' || new.id);
   END`,
  `CREATE VIEW denik_firmy AS SELECT f.nazev, d.castka FROM denik d JOIN firmy f ON f.id = d.firma_id`,
];

describe('velká databáze s provozem i v noci (ZALOHA_DOTAZY, k2-tas-db)', () => {
  it('jde dotazy po velkých stránkách podle klíče, export se nespustí; obnova vrátí všechna data', async () => {
    const zdroj = env.ZDROJ_VELKA;
    await zdroj.batch([
      'CREATE TABLE pripady (id INTEGER PRIMARY KEY, vec TEXT NOT NULL)',
      'CREATE TABLE kroky (id INTEGER PRIMARY KEY, pripad_id INTEGER NOT NULL, nazev TEXT, stav TEXT)',
      'CREATE INDEX kroky_pripad ON kroky (pripad_id)',
      /* jako promenne v k2-tas-db: WITHOUT ROWID se složeným klíčem */
      'CREATE TABLE promenne (pripad_id INTEGER NOT NULL, promenna_id TEXT NOT NULL, text TEXT, PRIMARY KEY (pripad_id, promenna_id)) WITHOUT ROWID',
      `INSERT INTO pripady VALUES (1, 'Faktura; ''první'''), (2, 'Smlouva')`,
      `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 30000)
         INSERT INTO kroky SELECT x, x % 2 + 1, 'krok ' || x, CASE WHEN x % 7 = 0 THEN NULL ELSE 'hotovo' END FROM n`,
      `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 250)
         INSERT INTO promenne SELECT x % 3, 'p''' || x, 'hodnota ' || x FROM n`,
      `INSERT INTO promenne VALUES (9007199254740993, 'Žluť', 'velké číslo'), (-1, '', NULL)`,
    ].map((q) => zdroj.prepare(q)));
    /* první stránka kroků čtyřikrát spadne (chyba serveru, přetížení 429), pátý pokus projde */
    let vypadku = 0;
    const ucet = falesnyUcet({
      databaze: [db('a-db'), db('tas-db', 1_165_053_952)],
      dumpy: { 'a-db': 'SQL' },
      dotazy: { 'tas-db': zdroj },
      chyby: { 'tas-db': 'export se tu nemá spustit' },
      hnedHotovo: true,
      selzeDotaz: (nazev, sql) => nazev === 'tas-db' && /FROM "kroky" ORDER BY/.test(sql) && vypadku++ < 4 && (vypadku % 2 ? 503 : 429),
    });
    const prostredi = Object.create(env, { ZALOHA_DOTAZY: { value: ['tas-db'] } });

    const beh = await zalohujVse(prostredi, { ted: DNES, pauzaMs: 0 });

    expect(beh.vysledky.map((v) => [v.db, v.ok, v.dotazy ?? false])).toEqual([['a-db', true, false], ['tas-db', true, true]]);
    expect(ucet.exporty).toBe(1); /* jen a-db */
    const strany = (tabulka) => ucet.sql.filter((d) => d.db === 'tas-db' && d.sql.includes(`FROM "${tabulka}"`) && /LIMIT/.test(d.sql));
    const limity = (tabulka) => strany(tabulka).map((d) => Number(d.sql.match(/LIMIT (\d+)$/)[1]));
    /* 30 000 řádků v pěti stránkách, počet řádků roste nejvýš čtyřnásobně (po 1000 řádcích by
       to bylo 31 stránek), před nimi čtyři neúspěšné pokusy o první */
    expect(limity('kroky')).toEqual([100, 100, 100, 100, 100, 400, 1600, 6400, 25600]);
    expect(strany('promenne')).toHaveLength(2);
    /* další stránka navazuje za posledním klíčem první (100. řádek je (1, 'p''136')) */
    expect(strany('promenne')[1].sql).toContain(`WHERE ("pripad_id", "promenna_id") > (1, 'p''136') ORDER BY "pripad_id", "promenna_id" LIMIT`);
    expect(ucet.sql.some((d) => /OFFSET/.test(d.sql))).toBe(false);
    const sql = await text('tas-db/2026-09-27.sql.gz');
    expect(sql.match(/^INSERT INTO "kroky"/gm)).toHaveLength(30000);

    const cil = env.CIL_VELKA;
    await cil.batch(prikazy(sql).map((q) => cil.prepare(q)));
    for (const dotaz of [
      'SELECT * FROM pripady ORDER BY id',
      'SELECT count(*) AS n, sum(id) AS id, sum(pripad_id) AS pripad, sum(length(nazev)) AS nazev, count(stav) AS stav FROM kroky',
      'SELECT * FROM kroky WHERE id IN (1, 7, 29999, 30000) ORDER BY id',
      'SELECT quote(pripad_id) AS pripad_id, promenna_id, text FROM promenne ORDER BY pripad_id, promenna_id',
      `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'kroky_pripad'`,
    ]) {
      expect(await vsechno(cil, dotaz)).toEqual(await vsechno(zdroj, dotaz));
    }
    expect(await vsechno(cil, 'SELECT count(*) AS n FROM promenne')).toEqual([{ n: 252 }]);
  });

  it('stránka jde do proudu po kusech kolem 1 MB, příkaz se mezi kusy nerozdělí', async () => {
    const zdroj = env.ZDROJ_KUSY;
    await zdroj.batch([
      'CREATE TABLE zpravy (id INTEGER PRIMARY KEY, text TEXT)',
      /* 3000 řádků po tisíci znacích: stránka 1600 řádků má přes 1,6 milionu znaků */
      `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 3000)
         INSERT INTO zpravy SELECT x, 'zpráva ' || x || ' ' || replace(hex(zeroblob(500)), '0', 'ž') FROM n`,
    ].map((q) => zdroj.prepare(q)));
    let stranek = 0;
    const dotaz = async (sql) => {
      if (/LIMIT \d+$/.test(sql)) stranek++;
      return (await zdroj.prepare(sql).all()).results;
    };
    const kusy = [];
    for await (const kus of sqlDotazy(dotaz, await dotaz('PRAGMA table_list'))) kusy.push(kus);

    const data = kusy.filter((k) => k.startsWith('INSERT INTO "zpravy"'));
    expect(data.length).toBeGreaterThan(stranek);
    for (const kus of data) {
      expect(kus.length).toBeLessThan(KUS_ZNAKU + 1100);
      expect(kus.endsWith(');\n')).toBe(true);
    }
    const id = [...data.join('').matchAll(/^INSERT INTO "zpravy"\("id","text"\) VALUES\((\d+),/gm)].map((m) => Number(m[1]));
    expect(id).toEqual(Array.from({ length: 3000 }, (_, i) => i + 1));
  });

  it('odpověď přes limit se načte znovu s osminou řádků; řádek větší než limit je chyba', async () => {
    const zdroj = env.ZDROJ_LIMIT;
    await zdroj.batch([
      'CREATE TABLE prilohy (id INTEGER PRIMARY KEY, obsah TEXT)',
      /* prvních 100 řádků krátkých, další po 3000 znacích: druhá stránka (400 řádků) má 1,2 MB */
      `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 1000)
         INSERT INTO prilohy SELECT x, CASE WHEN x <= 100 THEN 'krátká ' || x ELSE replace(hex(zeroblob(1500)), '0', 'x') END FROM n`,
    ].map((q) => zdroj.prepare(q)));
    const obri = env.ZDROJ_OBRI;
    await obri.batch([
      'CREATE TABLE soubory (id INTEGER PRIMARY KEY, obsah TEXT)',
      `INSERT INTO soubory VALUES (1, replace(hex(zeroblob(300000)), '0', 'x'))`,
    ].map((q) => obri.prepare(q)));
    const ucet = falesnyUcet({ databaze: [db('limit-db'), db('obri-db')], dotazy: { 'limit-db': zdroj, 'obri-db': obri } });
    const prostredi = Object.create(env, { ZALOHA_DOTAZY: { value: ['limit-db', 'obri-db'] } });

    const beh = await zalohujVse(prostredi, { ted: DNES, pauzaMs: 0, maxOdpoved: 500_000 });

    expect(beh.vysledky.map((v) => [v.db, v.ok, v.chyba])).toEqual([
      ['limit-db', true, undefined],
      ['obri-db', false, 'Odpověď API je větší než 0,5 MB.'],
    ]);
    const limity = (tabulka) =>
      ucet.sql.filter((d) => d.sql.includes(`FROM "${tabulka}"`) && /LIMIT/.test(d.sql)).map((d) => Number(d.sql.match(/LIMIT (\d+)$/)[1]));
    /* druhá stránka (400 dlouhých řádků) přes limit, znovu s 50 řádky */
    expect(limity('prilohy').slice(0, 3)).toEqual([100, 400, 50]);
    /* jediný řádek přes limit: 100, 12, 1 řádek a konec, žádné opakování stejného dotazu */
    expect(limity('soubory')).toEqual([100, 12, 1]);
    expect(await env.ZALOHY.head('obri-db/2026-09-27.sql.gz')).toBeNull();

    const cil = env.CIL_LIMIT;
    await cil.batch(prikazy(await text('limit-db/2026-09-27.sql.gz')).map((q) => cil.prepare(q)));
    const kontrola = 'SELECT count(*) AS n, sum(id) AS id, sum(length(obsah)) AS delka, max(obsah) AS posledni FROM prilohy';
    expect(await vsechno(cil, kontrola)).toEqual(await vsechno(zdroj, kontrola));
  });

  it('chyba SQL se neopakuje, záloha databáze skončí chybou', async () => {
    const zdroj = env.ZDROJ_VELKA;
    await zdroj.prepare('CREATE TABLE IF NOT EXISTS kroky (id INTEGER PRIMARY KEY)').run();
    const ucet = falesnyUcet({
      databaze: [db('tas-db')],
      dotazy: { 'tas-db': zdroj },
      selzeDotaz: (nazev, sql) => /FROM "kroky"/.test(sql) && 400,
    });

    const beh = await zalohujVse(Object.create(env, { ZALOHA_DOTAZY: { value: ['tas-db'] } }), { ted: DNES, pauzaMs: 0 });

    expect(beh.vysledky).toEqual([{ db: 'tas-db', ok: false, chyba: 'chyba 400' }]);
    expect(ucet.sql.filter((d) => d.sql.includes('FROM "kroky"'))).toHaveLength(1);
    expect(await env.ZALOHY.head('tas-db/2026-09-27.sql.gz')).toBeNull();
  });

  it('zrušený export: v chybě i dotazy na průběh; po pomalé odpovědi se ptá hned', async () => {
    falesnyUcet({
      databaze: [db('velka-db', 1_165_053_952)],
      bezKonce: ['velka-db'],
      chyby: { 'velka-db': 'Cancelled due to no poll() received in 15000ms.' },
      zrusitPo: { 'velka-db': 3 },
      zpozdeniExportu: 150,
    });

    const od = Date.now();
    const beh = await zalohujVse(env, { ted: DNES, pauzaMs: 150 });

    /* 4 odpovědi po 150 ms bez pauzy navíc; s pauzou 150 ms po každé by to bylo přes 1 s */
    expect(Date.now() - od).toBeLessThan(900);
    expect(beh.vysledky).toEqual([{
      db: 'velka-db',
      ok: false,
      chyba: expect.stringMatching(
        /^Export selhal: Cancelled due to no poll\(\) received in 15000ms\. Dotazů na průběh: 4 za [01] s, nejdelší odpověď 0,[12] s\. Databáze má 1,17 GB\.$/,
      ),
    }]);
  });
});

describe('částečná záloha (CASTECNA_ZALOHA)', () => {
  it('celé schéma, data bez vyjmenovaných tabulek; jde obnovit do prázdné databáze', async () => {
    const zdroj = env.ZDROJ_CASTECNA;
    await zdroj.batch(SCHEMA_K2.map((q) => zdroj.prepare(q)));
    await zdroj.batch([
      zdroj.prepare(`INSERT INTO d1_migrations (name) VALUES ('0001_zaklad.sql'), ('0002_kategorie.sql')`),
      zdroj.prepare(`INSERT INTO firmy VALUES (1, 'K2 invest'), (2, 'Žlutý kůň s.r.o.')`),
      zdroj.prepare(`INSERT INTO denik (firma_id, castka) VALUES (1, 100.5), (2, -20), (1, 0.1)`),
      zdroj.prepare(`INSERT INTO sync_log VALUES (1, 1, 'plný sync'), (2, 2, 'chyba; znovu')`),
      zdroj.prepare(`INSERT INTO kategorie_rucne VALUES (7, 2, 'ručně zařazeno')`),
      zdroj.prepare(`INSERT INTO audit_log (co) VALUES ('nastavení změněno')`),
    ]);
    const ucet = falesnyUcet({
      databaze: [db('a-db'), db('k2-bi-db', K2_BI)],
      dumpy: { 'a-db': 'SQL' },
      dotazy: { 'k2-bi-db': zdroj },
      chyby: { 'k2-bi-db': 'celý export se u částečné zálohy nesmí spustit' },
      hnedHotovo: true,
    });
    const prostredi = sCastecnou({ 'k2-bi-db': { bezDat: ['denik', 'sync_log', 'uz-neexistuje'], maxGzMB: 100 } });

    const beh = await zalohujVse(prostredi, { ted: DNES, pauzaMs: 0 });

    /* částečná záloha je malá, jde první i u největší databáze */
    expect(beh.vysledky.map((v) => v.db)).toEqual(['k2-bi-db', 'a-db']);
    expect(beh.vysledky[0]).toMatchObject({ db: 'k2-bi-db', ok: true, dotazy: true, bezDat: ['denik', 'sync_log'] });
    expect(ucet.exporty).toBe(1); /* jen a-db */
    expect(beh.nadLimitem).toEqual([]);
    const stav = await json(STAV_KLIC);
    expect(stav.databaze[0]).toEqual({
      db: 'k2-bi-db', posledni: '2026-09-27', velikostGz: expect.any(Number), velikostDb: K2_BI,
      castecna: { bezDat: ['denik', 'sync_log', 'uz-neexistuje'], maxGz: 100_000_000 },
    });
    expect(stav.databaze[1]).not.toHaveProperty('castecna');

    const sql = await text('k2-bi-db/2026-09-27.sql.gz');
    expect(sql).toMatch(/^-- Částečná záloha: celé schéma, ale tabulky denik, sync_log jsou bez dat/);
    expect(sql).not.toMatch(/INSERT INTO "(denik|sync_log)"|_cf_/);

    const cil = env.CIL_CASTECNA;
    await cil.batch(prikazy(sql).map((q) => cil.prepare(q)));
    for (const dotaz of [
      'SELECT * FROM d1_migrations ORDER BY id',
      'SELECT * FROM firmy ORDER BY id',
      'SELECT * FROM kategorie_rucne ORDER BY id',
      'SELECT * FROM audit_log ORDER BY id', /* trigger při obnově nepřidal druhý záznam */
      'SELECT name, seq FROM sqlite_sequence ORDER BY name',
      `SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY type, name`,
    ]) {
      expect(await vsechno(cil, dotaz)).toEqual(await vsechno(zdroj, dotaz));
    }
    expect(await vsechno(cil, 'SELECT (SELECT count(*) FROM denik) AS denik, (SELECT count(*) FROM sync_log) AS sync_log')).toEqual([{ denik: 0, sync_log: 0 }]);
    expect(await vsechno(cil, 'SELECT * FROM denik_firmy')).toEqual([]);
    /* po obnově funguje trigger a velká tabulka jde znovu naplnit (číslování pokračuje) */
    await cil.prepare(`INSERT INTO kategorie_rucne VALUES (8, 1, 'nová')`).run();
    expect(await vsechno(cil, 'SELECT co FROM audit_log ORDER BY id DESC LIMIT 1')).toEqual([{ co: 'kategorie 8' }]);
    expect((await cil.prepare(`INSERT INTO denik (firma_id, castka) VALUES (1, 5) RETURNING id`).first()).id).toBe(4);
  });

  it('chybné nastavení databázi nezazálohuje a celý export se nespustí', async () => {
    const ucet = falesnyUcet({ databaze: [db('k2-bi-db', K2_BI)], dumpy: { 'k2-bi-db': 'CELÝ EXPORT' }, hnedHotovo: true });
    for (const spatne of [{}, { bezDat: [] }, { bezDat: 'denik' }, { bezDat: ['denik', ''] }]) {
      const beh = await zalohujVse(sCastecnou({ 'k2-bi-db': spatne }), { ted: DNES, pauzaMs: 0 });
      expect(beh.vysledky).toEqual([
        { db: 'k2-bi-db', ok: false, chyba: 'Chybné nastavení CASTECNA_ZALOHA ve wrangler.toml: chybí seznam tabulek bez dat (bezDat).' },
      ]);
    }
    expect(ucet.exporty).toBe(0);
    expect(ucet.dotazy).toBe(0);
    expect(await env.ZALOHY.head('k2-bi-db/2026-09-27.sql.gz')).toBeNull();
  });

  it('k chybě částečné zálohy se velikost databáze nepřipisuje, ta za ni nemůže', async () => {
    const ucet = falesnyUcet({ databaze: [db('k2-bi-db', K2_BI)], dotazChyby: { 'k2-bi-db': 'D1 je nedostupná' } });
    const beh = await zalohujVse(sCastecnou({ 'k2-bi-db': { bezDat: ['denik'] } }), { ted: DNES, pauzaMs: 0 });
    expect(beh.vysledky).toEqual([{ db: 'k2-bi-db', ok: false, chyba: 'D1 je nedostupná' }]);
    expect(ucet.exporty).toBe(0);
  });
});

describe('noční cron a upozornění', () => {
  const cron = (vyraz, iso) => createScheduledController({ cron: vyraz, scheduledTime: Date.parse(iso) });

  it('e-mail až po posledním pokusu a jen s databázemi, které zálohu pořád nemají', async () => {
    const ucet = falesnyUcet({
      databaze: [db('ok-db'), db('rozbita-db')],
      dumpy: { 'ok-db': 'SQL' },
      chyby: { 'rozbita-db': 'Database is locked' },
      hnedHotovo: true,
    });
    await worker.scheduled(cron('17 0 * * *', '2026-09-27T00:17:00Z'), env);
    await worker.scheduled(cron('17 1 * * *', '2026-09-27T01:17:00Z'), env);
    expect(ucet.emaily).toHaveLength(0);
    expect(ucet.exporty).toBe(3); /* ok-db jen napoprvé, rozbitá při každém pokusu */

    await worker.scheduled(cron(POSLEDNI_POKUS, '2026-09-27T02:17:00Z'), env);
    expect(ucet.emaily).toHaveLength(1);
    const [email] = ucet.emaily;
    expect(email.to).toEqual(['pleskot@plegi.cz']);
    expect(email.from).toBe('Zálohy DB <zalohy@plegi.cz>');
    expect(email.subject).toBe('Záloha DB 2026-09-27: 1 z 2 databází bez zálohy');
    expect(email.text).toContain('- rozbita-db: Export selhal: Database is locked');
    expect(email.text).not.toContain('ok-db');
  });

  it('když vše projde, e-mail nechodí', async () => {
    const ucet = falesnyUcet({ databaze: [db('ok-db')], dumpy: { 'ok-db': 'SQL' }, hnedHotovo: true });
    await worker.scheduled(cron(POSLEDNI_POKUS, '2026-09-27T02:17:00Z'), env);
    expect(ucet.emaily).toHaveLength(0);
  });

  it('když selže celý běh (např. neplatný token), poslední pokus pošle e-mail a skončí chybou', async () => {
    const ucet = falesnyUcet({ vypisChyba: 'Authentication error' });
    await expect(worker.scheduled(cron('17 0 * * *', '2026-09-27T00:17:00Z'), env)).rejects.toThrow('Authentication error');
    expect(ucet.emaily).toHaveLength(0);
    await expect(worker.scheduled(cron(POSLEDNI_POKUS, '2026-09-27T02:17:00Z'), env)).rejects.toThrow('Authentication error');
    expect(ucet.emaily).toHaveLength(1);
    expect(ucet.emaily[0].subject).toBe('Záloha DB neproběhla');
    expect(ucet.emaily[0].text).toContain('Authentication error');
    /* ranní kontrola stejnou chybu podruhé neposílá */
    await worker.scheduled(cron(KONTROLA, '2026-09-27T03:47:00Z'), env);
    expect(ucet.emaily).toHaveLength(1);
  });

  it('ranní kontrola mlčí, když noční běh doběhl (i s chybami, ty poslal poslední pokus)', async () => {
    const ucet = falesnyUcet({ databaze: [db('ok-db'), db('rozbita-db')], dumpy: { 'ok-db': 'SQL' }, chyby: { 'rozbita-db': 'X' }, hnedHotovo: true });
    await worker.scheduled(cron(POSLEDNI_POKUS, '2026-09-27T02:17:00Z'), env);
    expect(ucet.emaily).toHaveLength(1);
    await worker.scheduled(cron(KONTROLA, '2026-09-27T03:47:00Z'), env);
    expect(ucet.emaily).toHaveLength(1);
  });

  it('ranní kontrola pošle e-mail, když Cloudflare ukončil poslední pokus uprostřed zálohy', async () => {
    const ucet = falesnyUcet({ databaze: [db('a-db')], dumpy: { 'a-db': 'SQL' }, hnedHotovo: true });
    await worker.scheduled(cron('17 0 * * *', '2026-09-27T00:17:00Z'), env);
    /* poslední pokus skončil uprostřed k2-bi-db, po kontrole a e-mailu nic nezapsal */
    await env.ZALOHY.put(PRUBEH_KLIC, JSON.stringify({ datum: '2026-09-27', preruseno: [], zpracovava: { db: 'k2-bi-db', od: '2026-09-27T02:18:00Z' } }));
    await worker.scheduled(cron(KONTROLA, '2026-09-27T03:47:00Z'), env);
    expect(ucet.emaily).toHaveLength(1);
    expect(ucet.emaily[0].subject).toBe('Záloha DB 2026-09-27: noční běh nedoběhl');
    expect(ucet.emaily[0].text).toContain('při záloze databáze k2-bi-db, začala 27. 9. 04:18');
    expect(ucet.emaily[0].text).toMatch(/Poslední dokončený běh: \d+\. \d+\. \d\d:\d\d\./);
  });

  it('ranní kontrola pošle e-mail, když dnes žádný běh nedoběhl', async () => {
    const ucet = falesnyUcet({ databaze: [db('a-db')], dumpy: { 'a-db': 'SQL' }, hnedHotovo: true });
    await worker.scheduled(cron('17 0 * * *', '2026-09-26T00:17:00Z'), env);
    await worker.scheduled(cron(KONTROLA, '2026-09-27T03:47:00Z'), env);
    expect(ucet.emaily).toHaveLength(1);
    expect(ucet.emaily[0].subject).toBe('Záloha DB 2026-09-27: noční běh nedoběhl');
    expect(ucet.emaily[0].text).toContain('Dnes žádný pokus nedoběhl do konce');
  });

  it('po posledním pokusu e-mail, když částečná záloha přeroste limit; pod limitem nic', async () => {
    /* podvržené API vrací prázdnou databázi, záloha má v gzipu desítky bajtů */
    const ucet = falesnyUcet({ databaze: [db('k2-bi-db', K2_BI)], hnedHotovo: true });
    await worker.scheduled(cron(POSLEDNI_POKUS, '2026-09-27T02:17:00Z'), sCastecnou({ 'k2-bi-db': { bezDat: ['denik'], maxGzMB: 100 } }));
    expect(ucet.emaily).toHaveLength(0);

    const nadLimitem = sCastecnou({ 'k2-bi-db': { bezDat: ['denik'], maxGzMB: 0.00001 } }); /* 10 bajtů */
    await worker.scheduled(cron('17 0 * * *', '2026-09-28T00:17:00Z'), nadLimitem);
    expect(ucet.emaily).toHaveLength(0); /* až po posledním pokusu, ten zálohu jen najde hotovou */
    await worker.scheduled(cron(POSLEDNI_POKUS, '2026-09-28T02:17:00Z'), nadLimitem);
    expect(ucet.emaily).toHaveLength(1);
    expect(ucet.emaily[0].subject).toBe('Záloha DB 2026-09-28: částečná záloha k2-bi-db je nad limitem');
    expect(ucet.emaily[0].text).toMatch(/^Částečná záloha je větší než její limit\. .*\n\n- k2-bi-db: /);
    expect(ucet.emaily[0].text).toContain('CASTECNA_ZALOHA ve wrangler.toml');
    expect(ucet.emaily[0].text).toContain('Všechny databáze jsou zazálohované.');
    expect(ucet.emaily[0].text).not.toContain('POST /zalohovat');
  });

  it('e-mail s databází bez zálohy i s částečnou zálohou nad limitem', () => {
    const [predmet, text] = upozorneni({
      datum: '2026-11-24',
      databazi: 56,
      vysledky: [{ db: 'a-db', ok: true }, { db: 'rozbita-db', ok: false, chyba: 'Export selhal: X' }],
      nadLimitem: [{ db: 'k2-bi-db', velikostGz: 123_456_789, maxGz: 100_000_000 }],
    });
    expect(predmet).toBe('Záloha DB 2026-11-24: 1 z 56 databází bez zálohy');
    expect(text).toContain('- rozbita-db: Export selhal: X');
    expect(text).toContain('- k2-bi-db: 123,5 MB v gzipu, limit 100 MB');
    expect(text).toContain('Ostatní databáze jsou zazálohované.');
    expect(text).toContain('POST /zalohovat');
  });
});

describe('správa přes HTTP', () => {
  const zavolej = async (cesta, { method = 'GET', token, prostredi = env } = {}) => {
    const res = await worker.fetch(new Request(`https://zalohy-db.test${cesta}`, {
      method, headers: token ? { Authorization: `Bearer ${token}` } : {},
    }), prostredi);
    return { status: res.status, telo: await res.json() };
  };

  it('bez SPRAVA_TOKEN je vypnutá, bez tokenu nebo se špatným 401', async () => {
    /* defineProperty, ne přiřazení — env je proxy a přiřazení přes prototyp by token smazalo i v něm */
    const bezTokenu = Object.create(env, { SPRAVA_TOKEN: { value: undefined } });
    expect((await zavolej('/stav', { prostredi: bezTokenu, token: 'test-sprava' })).status).toBe(404);
    expect((await zavolej('/stav')).status).toBe(401);
    expect((await zavolej('/stav', { token: 'spatny-token' })).status).toBe(401);
    expect((await zavolej('/neexistuje', { token: 'test-sprava' })).status).toBe(404);
  });

  it('POST /zalohovat spustí zálohu, GET /stav ji vyhodnotí (i s ?token=)', async () => {
    falesnyUcet({ databaze: [db('a-db')], dumpy: { 'a-db': 'SQL' }, hnedHotovo: true });
    let r = await zavolej('/stav', { token: 'test-sprava' });
    expect(r.status).toBe(503);
    expect(r.telo.cronNebezi).toBe(true);

    r = await zavolej('/zalohovat', { method: 'POST', token: 'test-sprava' });
    expect(r.status).toBe(200);
    expect(r.telo.vysledky[0]).toMatchObject({ db: 'a-db', ok: true });

    r = await zavolej('/stav?token=test-sprava');
    expect(r.status).toBe(200);
    expect(r.telo).toMatchObject({ ok: true, databazi: 1, problemy: [] });
  });

  it('GET /stav hlásí chybějící secrets, i když je _stav.json v pořádku', async () => {
    falesnyUcet({ databaze: [db('a-db')], dumpy: { 'a-db': 'SQL' }, hnedHotovo: true });
    await zalohujVse(env, { pauzaMs: 0 });
    expect((await zavolej('/stav', { token: 'test-sprava' })).telo).toMatchObject({ ok: true });
    const bez = Object.create(env, { CF_API_TOKEN: { value: undefined }, RESEND_API_KEY: { value: undefined } });
    const r = await zavolej('/stav', { token: 'test-sprava', prostredi: bez });
    expect(r.status).toBe(503);
    expect(r.telo).toMatchObject({ ok: false, chybiNastaveni: ['CF_API_TOKEN', 'RESEND_API_KEY'] });
  });

  it('GET /stav ukáže běh, který Cloudflare ukončil uprostřed zálohy, ale ne běžící zálohu', async () => {
    falesnyUcet({ databaze: [db('a-db')], dumpy: { 'a-db': 'SQL' }, hnedHotovo: true });
    await zalohujVse(env, { pauzaMs: 0 });
    const zpracovava = (pred) => env.ZALOHY.put(PRUBEH_KLIC, JSON.stringify({
      datum: 'x', preruseno: [], zpracovava: { db: 'k2-bi-db', od: new Date(Date.now() - pred).toISOString() },
    }));
    await zpracovava(60_000);
    expect(await zavolej('/stav', { token: 'test-sprava' })).toMatchObject({ status: 200, telo: { ok: true } });
    await zpracovava(3600_000);
    const r = await zavolej('/stav', { token: 'test-sprava' });
    expect(r.status).toBe(503);
    expect(r.telo).toMatchObject({ ok: false, problemy: [], nedobehl: { db: 'k2-bi-db' } });
  });

  it('POST /zalohovat?db= zálohuje jen vyjmenované databáze', async () => {
    falesnyUcet({ databaze: [db('a-db'), db('b-db')], dumpy: { 'a-db': 'A', 'b-db': 'B' }, hnedHotovo: true });
    let r = await zavolej('/zalohovat?db=b-db', { method: 'POST', token: 'test-sprava' });
    expect(r.telo.vysledky).toEqual([expect.objectContaining({ db: 'b-db', ok: true })]);
    r = await zavolej('/zalohovat?db=preklep-db', { method: 'POST', token: 'test-sprava' });
    expect(r).toEqual({ status: 500, telo: { error: 'Na účtu není databáze preklep-db.' } });
  });

  it('ruční POST /zalohovat?db=k2-bi-db&znovu=1 zálohuje částečně, nikdy celým exportem', async () => {
    const ucet = falesnyUcet({ databaze: [db('k2-bi-db', K2_BI)], dumpy: { 'k2-bi-db': 'CELÝ EXPORT' }, hnedHotovo: true });
    const prostredi = sCastecnou({ 'k2-bi-db': { bezDat: ['denik'] } });
    const r = await zavolej('/zalohovat?db=k2-bi-db&znovu=1', { method: 'POST', token: 'test-sprava', prostredi });
    expect(r.telo.vysledky).toEqual([expect.objectContaining({ db: 'k2-bi-db', ok: true, dotazy: true })]);
    expect(ucet.exporty).toBe(0);
  });

  it('POST /test-email pošle zkušební e-mail', async () => {
    const ucet = falesnyUcet();
    const r = await zavolej('/test-email', { method: 'POST', token: 'test-sprava' });
    expect(r).toEqual({ status: 200, telo: { ok: true } });
    expect(ucet.emaily[0].subject).toBe('Záloha DB: testovací e-mail');
  });
});
