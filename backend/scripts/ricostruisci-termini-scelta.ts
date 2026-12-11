/**
 * Sprint 1A — ricostruisce il termine della scelta delle pratiche gia'
 * comunicate, leggendolo nelle email/PEC davvero inviate (Comunicazione.corpo_html).
 *
 * Non ricalcola niente in T-30 e non tocca le pratiche che hanno gia' un
 * termine. Le pratiche con evidenza mancante o in conflitto diventano
 * DA_VERIFICARE: lo scheduler non le mette in silenzio e il backoffice le
 * trova in Dashboard e in Lista pratiche (filtro "Termine da verificare").
 *
 * Uso:
 *   npx tsx --env-file=backend/.env backend/scripts/ricostruisci-termini-scelta.ts            # prova, non scrive
 *   npx tsx --env-file=backend/.env backend/scripts/ricostruisci-termini-scelta.ts --json out.json
 *   TERMINI_CONFERMA_HOST=<host del DATABASE_URL> npx tsx --env-file=backend/.env \
 *     backend/scripts/ricostruisci-termini-scelta.ts --applica                                  # scrive
 *
 * ATTENZIONE: backend/.env punta al database di PRODUZIONE. Senza --applica lo
 * script legge soltanto. Con --applica scrive solo se TERMINI_CONFERMA_HOST
 * coincide con l'host del DATABASE_URL: conferma esplicita di dove si scrive.
 */
import { writeFileSync } from 'fs';

const args = process.argv.slice(2);
const applica = args.includes('--applica');
const iJson = args.indexOf('--json');
const fileJson = iJson >= 0 ? args[iJson + 1] : null;
const ambiente = args.includes('--solo-live') ? 'LIVE' : args.includes('--solo-test') ? 'TEST' : undefined;

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL mancante');
  process.exit(2);
}
const host = new URL(url).hostname;
console.log(`Database: ${host} — ${applica ? 'SCRITTURA' : 'sola lettura (prova)'}${ambiente ? ` — solo ${ambiente}` : ''}`);
if (applica && process.env.TERMINI_CONFERMA_HOST !== host) {
  console.error(`Per scrivere imposta TERMINI_CONFERMA_HOST=${host}`);
  process.exit(2);
}

const { ricostruisciTerminiStorici } = await import('../src/services/termine-scelta.service.js');
const { prisma } = await import('../src/lib/db.js');
try {
  const r = await ricostruisciTerminiStorici({ applica, ambiente });
  console.log(`Pratiche esaminate: ${r.esaminate} — ricostruite: ${r.storiche} — da verificare: ${r.da_verificare}`);
  for (const riga of r.righe) {
    const segni = [
      riga.fonte === 'DA_VERIFICARE' ? 'DA VERIFICARE' : '',
      riga.link_troppo_corto ? `link scade ${riga.link_scade}` : '',
      riga.silenzio_prima_del_termine ? 'SILENZIO PRIMA DEL TERMINE' : '',
    ].filter(Boolean).join(' | ');
    console.log(`${riga.ambiente} ${riga.contratto_nsm_id} [${riga.stato}] ${riga.giorno ?? '—'} ${segni ? `→ ${segni}` : ''}\n    ${riga.nota}`);
  }
  if (fileJson) writeFileSync(fileJson, JSON.stringify(r, null, 2));
  if (!applica) console.log('\nProva: nessuna modifica scritta. Rilancia con --applica per salvare.');
} finally {
  await prisma.$disconnect();
}
