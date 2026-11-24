/* Přeskládání SQL zálohy před obnovou: všechny CREATE TABLE na začátek (za úvodní komentáře
   a PRAGMA), ostatní příkazy v původním pořadí. Potřebují ho zálohy, ve kterých tabulka s daty
   odkazuje na tabulku, která je v záloze až za ní: D1 export ukládá tabulky v pořadí
   sqlite_master a import pak skončí „no such table“ (README, Obnova). Jen práce s textem, bez
   Node API, aby šla testovat ve workerd. Příkaz: scripts/preskladej-zalohu.mjs. */

/* Text bez řetězců, identifikátorů a komentářů – pro hledání klíčových slov. */
const bezRetezcu = (sql) =>
  sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');

/* Příkaz bez komentářů a mezer na začátku. */
const jadro = (prikaz) => prikaz.replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/, '');

/* Trigger končí až END, které uzavírá jeho BEGIN; středníky a CASE … END uvnitř ho nekončí. */
function neniHotovyTrigger(prikaz) {
  if (!/^CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(jadro(prikaz))) return false;
  const slova = bezRetezcu(prikaz).toUpperCase().match(/\b(?:BEGIN|CASE|END)\b/g) ?? [];
  const hloubka = slova.reduce((h, s) => h + (s === 'END' ? -1 : 1), 0);
  return !slova.includes('BEGIN') || hloubka > 0;
}

/* Rozdělí SQL na příkazy: středník mimo řetězce, identifikátory a komentáře. Každý příkaz
   i s komentáři před ním a se středníkem, zbytek na konci i bez něj. */
export function rozdelPrikazy(sql) {
  const prikazy = [];
  let zacatek = 0;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === '`') {
      for (i++; i < sql.length && !(sql[i] === c && sql[i + 1] !== c); i += sql[i] === c ? 2 : 1);
    } else if (c === '[') {
      i = sql.indexOf(']', i);
    } else if (c === '-' && sql[i + 1] === '-') {
      i = sql.indexOf('\n', i);
    } else if (c === '/' && sql[i + 1] === '*') {
      i = sql.indexOf('*/', i + 2) + 1;
    } else if (c === ';') {
      const prikaz = sql.slice(zacatek, i + 1);
      if (neniHotovyTrigger(prikaz)) continue;
      prikazy.push(prikaz);
      zacatek = i + 1;
      continue;
    }
    if (i < 0) break; /* neuzavřený komentář nebo identifikátor až do konce */
  }
  const zbytek = sql.slice(zacatek);
  if (zbytek.trim()) prikazy.push(zbytek);
  return prikazy;
}

/* Vrátí přeskládané SQL a počty pro výpis. */
export function preskladej(sql) {
  const uvod = [];
  const tabulky = [];
  const ostatni = [];
  for (const prikaz of rozdelPrikazy(sql)) {
    const j = jadro(prikaz);
    if (!tabulky.length && !ostatni.length && /^PRAGMA\b/i.test(j)) uvod.push(prikaz);
    else if (/^CREATE\s+TABLE\b/i.test(j)) tabulky.push(prikaz);
    else ostatni.push(prikaz);
  }
  return {
    sql: `${[...uvod, ...tabulky, ...ostatni].map((p) => p.trim()).join('\n')}\n`,
    tabulek: tabulky.length,
    prikazu: uvod.length + tabulky.length + ostatni.length,
  };
}
