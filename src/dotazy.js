/* Záloha dotazy přes API: databáze, kterou D1 export neumí (virtuální tabulka, fulltext FTS5),
   databáze, jejíž export by nešel nahrát (odkaz na později založenou tabulku, viz odkazyDopredu),
   a částečná záloha (CASTECNA_ZALOHA), ve které vybrané tabulky zůstanou bez dat.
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
/* Cílová velikost jedné stránky dat — počet řádků se podle ní upravuje, aby se do paměti
   Workeru vešly i tabulky s dlouhými texty. */
const STRANKA_ZNAKU = 4_000_000;

/* Hodnoty řádku spojené čárkou do jednoho textu. Ne řetězem quote(a)||','||quote(b)||…: D1
   dovolí výraz hloubky nejvýš 100 a řetěz je hluboký dvakrát tolik, kolik má tabulka sloupců
   (reservations v awam-rezervace-db s 68 sloupci skončila 25. 11. 2026 „Expression tree is too
   large“). Vyvážený strom v závorkách je hluboký jen podle logaritmu počtu sloupců. */
export function spojHodnoty(casti) {
  if (casti.length <= 1) return casti[0];
  const pul = Math.ceil(casti.length / 2);
  return `(${spojHodnoty(casti.slice(0, pul))}||','||${spojHodnoty(casti.slice(pul))})`;
}

async function* radky(dotaz, nazev, { bezRowid, sRowid }) {
  const sloupce = (await dotaz(`PRAGMA table_info(${ident(nazev)})`)).map((s) => s.name);
  const hodnoty = spojHodnoty(sloupce.map((s) => `quote(${ident(s)})`));
  const zacatek = `INSERT INTO ${ident(nazev)}(${sRowid ? 'rowid,' : ''}${sloupce.map(ident).join(',')}) VALUES(`;
  let limit = 100;
  let offset = 0;
  let posledni = null;
  for (;;) {
    const strana = bezRowid
      ? await dotaz(`SELECT ${hodnoty} AS v FROM ${ident(nazev)} LIMIT ${limit} OFFSET ${offset}`)
      : await dotaz(
          `SELECT CAST(rowid AS TEXT) AS r, ${hodnoty} AS v FROM ${ident(nazev)}` +
            `${posledni === null ? '' : ' WHERE rowid > CAST(? AS INTEGER)'} ORDER BY rowid LIMIT ${limit}`,
          posledni === null ? [] : [posledni],
        );
    let znaku = 0;
    for (const r of strana) {
      znaku += r.v.length;
      yield `${zacatek}${sRowid ? `${r.r},` : ''}${r.v});\n`;
    }
    if (strana.length < limit) return;
    offset += strana.length;
    posledni = strana.at(-1).r;
    limit = Math.max(1, Math.min(1000, Math.floor((limit * STRANKA_ZNAKU) / Math.max(znaku, 1))));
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
