/* Záloha dotazy přes API: databáze, kterou D1 export neumí (virtuální tabulka, fulltext FTS5),
   databáze, jejíž export by nešel nahrát (odkaz na později založenou tabulku, viz odkazyDopredu),
   databáze z ZALOHA_DOTAZY, kterou by export blokoval na minuty, a částečná záloha
   (CASTECNA_ZALOHA), ve které vybrané tabulky zůstanou bez dat.
   Skládá se SQL jako u sqlite3 .dump: schéma ze sqlite_master, data tabulek po stránkách,
   hodnoty přes quote() (texty, čísla i bloby přesně, bez převodu přes JSON). Nejdřív se
   založí všechny tabulky a teprve pak jdou data, tabulka, na kterou se odkazuje, dřív než ta,
   která na ni odkazuje. Virtuální tabulka se v záloze založí znovu (stínové tabulky …_data,
   …_idx si SQLite při obnově vytvoří samo) a naplní: FTS5 s vlastním obsahem řádky,
   s externím obsahem příkazem 'rebuild'. Fulltext bez obsahu (content='') naplnit nejde, to musí po obnově udělat
   aplikace. Indexy, triggery a pohledy jdou až za data, aby triggery při obnově nezapisovaly
   podruhé. Na rozdíl od exportu to není snímek jednoho okamžiku, tabulky se čtou postupně. */

const ident = (nazev) => `"${String(nazev).replaceAll('"', '""')}"`;
const INTERNI = /^(sqlite_|_cf_)/;
/* Cílová velikost jedné stránky dat (znaků hodnot) — počet řádků se podle ní upravuje, aby se
   do paměti Workeru (128 MB) vešly i tabulky s dlouhými texty. Strop řádků je vysoký kvůli
   tabulkám s miliony krátkých řádků: k2-tas-db má 8,7 milionu řádků a po 1000 by to bylo 8700
   dotazů, ty se do 14 minut běhu ani do limitu API (1200 dotazů za 5 minut) nevejdou. Stránka
   20 000 řádků tam v D1 trvá kolem 0,1 s (prosinec 2026).
   Velikost další stránky se odhaduje z předchozí, a ta o dalších řádcích nic neříká:
   v zmeny_promennych v k2-tas-db je po krátkých řádcích shluk tisíce řádků po 40–80 kB. Stránka
   24 724 řádků tam měla 45 MB a 2. 12. 2026 s ní záloha přetekla paměť Workeru (158 MB ze
   128 MB). Počet řádků proto mezi stránkami nejvýš zečtyřnásobí a odpověď větší než
   MAX_ODPOVED (zaloha.js) se načte znovu s osminou řádků. */
const STRANKA_ZNAKU = 2_000_000;
export const STRANKA_RADKU = 50_000;
const RUST_STRANKY = 4;
/* Do proudu jde stránka po kusech kolem 1 MB, ne jedním textem: SQL stránky je i s INSERT INTO
   a názvy sloupců dvakrát větší než odpověď API a jedním textem by bylo v paměti několikrát
   (text, zakódované bajty, fronta proudu a gzip). Kus po řádcích by zase u milionů řádků
   znamenal miliony kusů proudu a gzipu, a to stojí CPU. */
export const KUS_ZNAKU = 1_000_000;

/* Hodnoty řádku spojené čárkou do jednoho textu. Ne řetězem quote(a)||','||quote(b)||…: D1
   dovolí výraz hloubky nejvýš 100 a řetěz je hluboký dvakrát tolik, kolik má tabulka sloupců
   (reservations v awam-rezervace-db s 68 sloupci skončila 25. 11. 2026 „Expression tree is too
   large“). Vyvážený strom v závorkách je hluboký jen podle logaritmu počtu sloupců. */
export function spojHodnoty(casti) {
  if (casti.length <= 1) return casti[0];
  const pul = Math.ceil(casti.length / 2);
  return `(${spojHodnoty(casti.slice(0, pul))}||','||${spojHodnoty(casti.slice(pul))})`;
}

/* Řádky tabulky jako příkazy INSERT po stránkách. Stránkuje se podle klíče (rowid, u tabulky
   WITHOUT ROWID primární klíč), ne OFFSETem: ten každou stránkou čte znovu všechny předchozí
   řádky, u promenne v k2-tas-db průměrně 1,5 milionu řádků na stránku. Poslední klíč jde do
   dalšího dotazu jako literál z quote(), takže sedí typ, velká čísla i bloby. */
async function* radky(dotaz, nazev, { bezRowid, sRowid }) {
  const info = await dotaz(`PRAGMA table_info(${ident(nazev)})`);
  const sloupce = info.map((s) => s.name);
  const hodnoty = spojHodnoty(sloupce.map((s) => `quote(${ident(s)})`));
  const klic = bezRowid ? info.filter((s) => s.pk > 0).sort((a, b) => a.pk - b.pk).map((s) => ident(s.name)) : ['rowid'];
  if (!klic.length) throw new Error(`Tabulka ${nazev} nemá primární klíč, podle kterého by šlo stránkovat.`);
  const poradi = klic.join(', ');
  const vyber = klic.map((k, i) => `quote(${k}) AS k${i}`).join(', ');
  const zacatek = `INSERT INTO ${ident(nazev)}(${sRowid ? 'rowid,' : ''}${sloupce.map(ident).join(',')}) VALUES(`;
  let limit = 100;
  let posledni = null;
  for (;;) {
    const za = !posledni ? '' : klic.length === 1 ? ` WHERE ${klic[0]} > ${posledni[0]}` : ` WHERE (${poradi}) > (${posledni.join(', ')})`;
    let strana;
    try {
      strana = await dotaz(`SELECT ${vyber}, ${hodnoty} AS v FROM ${ident(nazev)}${za} ORDER BY ${poradi} LIMIT ${limit}`);
    } catch (err) {
      if (!err?.prilisVelka || limit === 1) throw err;
      limit = Math.max(1, Math.floor(limit / 8));
      continue;
    }
    let znaku = 0;
    let kus = [];
    let delka = 0;
    for (const r of strana) {
      const prikaz = `${zacatek}${sRowid ? `${r.k0},` : ''}${r.v});\n`;
      znaku += r.v.length;
      kus.push(prikaz);
      delka += prikaz.length;
      if (delka >= KUS_ZNAKU) {
        yield kus.join('');
        kus = [];
        delka = 0;
      }
    }
    if (kus.length) yield kus.join('');
    if (strana.length < limit) return;
    posledni = klic.map((_, i) => strana.at(-1)[`k${i}`]);
    limit = Math.max(1, Math.min(STRANKA_RADKU, limit * RUST_STRANKY, Math.floor((limit * STRANKA_ZNAKU) / Math.max(znaku, 1))));
  }
}

/* Tabulky, na které CREATE TABLE odkazuje cizím klíčem (REFERENCES …), malými písmeny – SQLite
   v názvech tabulek velikost písmen nerozlišuje. */
const ODKAZ = /\bREFERENCES\s+(?:"((?:[^"]|"")+)"|`([^`]+)`|\[([^\]]+)\]|'((?:[^']|'')+)'|([^\s"'`[(),;]+))/gi;
export const odkazy = (sql) =>
  [...String(sql ?? '').matchAll(ODKAZ)].map((m) =>
    (m[1]?.replaceAll('""', '"') ?? m[2] ?? m[3] ?? m[4]?.replaceAll("''", "'") ?? m[5]).toLowerCase(),
  );

/* Odkazy na tabulku, která je v sqlite_master až za odkazující tabulkou (sloupec přidaný přes
   ALTER TABLE … REFERENCES, přestavěná tabulka). Záloha v pořadí sqlite_master, jak ji dělá
   i D1 export, by šla nahrát jen po přeskládání: zápis do odkazující tabulky skončí „no such
   table“ (k2-bi-db zakazky → objekty, listopad 2026). `tabulky` [{ name, sql }] v pořadí rowid. */
export function odkazyDopredu(tabulky) {
  const poradi = new Map(tabulky.map((t, i) => [t.name.toLowerCase(), i]));
  return [...new Set(tabulky.flatMap((t, i) => odkazy(t.sql).filter((r) => (poradi.get(r) ?? -1) > i).map((r) => `${t.name} → ${r}`)))];
}

/* Pořadí dat: tabulka, na kterou se odkazuje, před tabulkou, která na ni odkazuje, jinak pořadí
   sqlite_master. Cizí klíče tak sedí i při obnově po částech (D1 Console), kde odložená kontrola
   na konci nepomůže. Kruhové odkazy zůstanou v pořadí, v jakém na ně přijde řada. */
function poradiDat(tabulky) {
  const podleNazvu = new Map(tabulky.map((t) => [t.name.toLowerCase(), t]));
  const hotove = new Set();
  const rozpracovane = new Set();
  const vysledek = [];
  const navstiv = (t) => {
    if (hotove.has(t) || rozpracovane.has(t)) return;
    rozpracovane.add(t);
    for (const r of odkazy(t.sql)) {
      const rodic = podleNazvu.get(r);
      if (rodic && rodic !== t) navstiv(rodic);
    }
    rozpracovane.delete(t);
    hotove.add(t);
    vysledek.push(t);
  };
  tabulky.forEach(navstiv);
  return vysledek;
}

/* `dotaz(sql, params)` vrací řádky jako objekty; `seznam` je výsledek PRAGMA table_list.
   Tabulky z `bezDat` se v záloze založí, ale zůstanou prázdné. */
export async function* sqlDotazy(dotaz, seznam, { bezDat = [] } = {}) {
  const druh = new Map(seznam.filter((t) => t.schema === 'main').map((t) => [t.name, t]));
  const vynechat = (nazev) => INTERNI.test(nazev) || druh.get(nazev)?.type === 'shadow';
  const schema = await dotaz('SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid');
  const tabulky = schema.filter((o) => o.type === 'table' && !vynechat(o.name));
  const jeVirtualni = (o) => druh.get(o.name)?.type === 'virtual';
  const bezne = tabulky.filter((o) => !jeVirtualni(o));
  const prazdne = new Set(bezDat);
  const bezDatVDb = tabulky.filter((o) => prazdne.has(o.name)).map((o) => o.name);
  const dopredu = odkazyDopredu(bezne);

  if (bezDatVDb.length) {
    yield `-- Částečná záloha: celé schéma, ale tabulky ${bezDatVDb.join(', ')} jsou bez dat ` +
      '(jdou znovu načíst nebo dopočítat, postup obnovy je v README zálohovače).\n';
  }
  if (tabulky.some(jeVirtualni)) yield '-- Záloha dotazy: databáze má virtuální tabulku (fulltext), kterou D1 export neumí.\n';
  if (dopredu.length) {
    yield `-- Záloha dotazy: tabulka odkazuje na tabulku založenou až po ní (${dopredu.join(', ')}), ` +
      'export by šel nahrát jen po přeskládání.\n';
  }
  yield 'PRAGMA defer_foreign_keys=TRUE;\n';
  /* Nejdřív všechny tabulky, pak data: zápis do tabulky, která odkazuje na ještě nezaloženou
     tabulku, by při obnově skončil „no such table“. */
  for (const t of bezne) yield `${t.sql};\n`;
  for (const t of poradiDat(bezne)) {
    if (!prazdne.has(t.name)) yield* radky(dotaz, t.name, { bezRowid: druh.get(t.name)?.wr === 1, sRowid: false });
  }
  if (druh.has('sqlite_sequence')) {
    const citace = await dotaz('SELECT quote(name) AS n, quote(seq) AS s FROM sqlite_sequence');
    if (citace.length) yield 'DELETE FROM sqlite_sequence;\n';
    for (const c of citace) yield `INSERT INTO sqlite_sequence VALUES(${c.n},${c.s});\n`;
  }
  for (const t of tabulky.filter(jeVirtualni)) {
    yield `${t.sql};\n`;
    if (prazdne.has(t.name)) continue;
    const obsah = t.sql.match(/\bcontent\s*=\s*(?:'([^']*)'|"([^"]*)"|([^\s,)]+))/i);
    const externi = obsah ? (obsah[1] ?? obsah[2] ?? obsah[3]) : null;
    if (externi === '') yield `-- ${t.name}: fulltext bez obsahu (content=''), po obnově ho musí naplnit aplikace.\n`;
    else if (externi) yield `INSERT INTO ${ident(t.name)}(${ident(t.name)}) VALUES('rebuild');\n`;
    else yield* radky(dotaz, t.name, { bezRowid: false, sRowid: true });
  }
  for (const o of schema) {
    if (o.type !== 'table' && !vynechat(o.tbl_name)) yield `${o.sql};\n`;
  }
}

/* Proud bajtů z asynchronního generátoru textu; další kus se načte, až o něj čtenář požádá. */
export function proudZTextu(texty) {
  const kodovani = new TextEncoder();
  return new ReadableStream({
    async pull(ovladac) {
      const { value, done } = await texty.next();
      if (done) ovladac.close();
      else ovladac.enqueue(kodovani.encode(value));
    },
    async cancel(duvod) {
      await texty.return?.(duvod);
    },
  });
}
