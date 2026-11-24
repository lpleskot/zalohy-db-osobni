/* Přeskládá zálohu před obnovou, aby šla nahrát jedním importem (README, Obnova):
     node scripts/preskladej-zalohu.mjs <záloha.sql.gz nebo .sql> [výstup.sql]
   Výstup je rozbalené SQL pro `wrangler d1 execute <databáze> --remote --file <výstup.sql>`.
   Celá záloha se načte do paměti, stačí na zálohy do stovek MB. */
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { preskladej } from './preskladani.js';

const [vstup, vystup = `${(vstup ?? '').replace(/\.sql(\.gz)?$/, '')}-obnova.sql`] = process.argv.slice(2);
if (!vstup) {
  console.error('Použití: node scripts/preskladej-zalohu.mjs <záloha.sql.gz nebo .sql> [výstup.sql]');
  process.exit(1);
}
let text;
try {
  const data = readFileSync(vstup);
  text = (vstup.endsWith('.gz') ? gunzipSync(data) : data).toString('utf8');
} catch (err) {
  console.error(`Zálohu ${vstup} nejde načíst: ${err.message}`);
  process.exit(1);
}
const { sql, tabulek, prikazu } = preskladej(text);
writeFileSync(vystup, sql);
console.log(`Hotovo: ${vystup} (${prikazu} příkazů, ${tabulek} tabulek přesunutých na začátek).`);
