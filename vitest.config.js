import { defineConfig } from 'vitest/config';
import { cloudflareTest } from '@cloudflare/vitest-pool-workers';

/* Testy běží ve workerd s lokálním R2 (Miniflare). Cloudflare API, stažení exportu i Resend
   se v testech podvrhují přes fetch — nic se nedotkne skutečného účtu. */
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        bindings: {
          CF_API_TOKEN: 'test-cf-token', RESEND_API_KEY: 'test-resend', SPRAVA_TOKEN: 'test-sprava',
          /* Částečnou zálohu a zálohu dotazy si testy nastavují samy, výsledky tak nezávisí
             na wrangler.toml (repa PLEGI a osobní se v něm liší). */
          CASTECNA_ZALOHA: {},
          ZALOHA_DOTAZY: [],
        },
        /* Zdroj: databáze, kterou podvržené API čte (s fulltextem / částečná záloha / odkaz na
           později založenou tabulku / velká databáze / kusy proudu / limit odpovědi); cíl:
           obnova ze zálohy. */
        d1Databases: [
          'ZDROJ', 'CIL', 'ZDROJ_CASTECNA', 'CIL_CASTECNA', 'ZDROJ_PORADI', 'CIL_PORADI', 'CIL_SKRIPT', 'CIL_PRESKLADANA',
          'ZDROJ_SIROKA', 'CIL_SIROKA', 'ZDROJ_VELKA', 'CIL_VELKA', 'ZDROJ_KUSY', 'ZDROJ_LIMIT', 'CIL_LIMIT', 'ZDROJ_OBRI',
        ],
      },
    }),
  ],
});
