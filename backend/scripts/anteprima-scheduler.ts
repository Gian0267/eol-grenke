/**
 * Anteprima dello scheduler da riga di comando (Sprint 1C): che cosa farebbe
 * il giro notturno a una data e ora di riferimento, senza farlo.
 *
 *   npx tsx --env-file=backend/.env backend/scripts/anteprima-scheduler.ts --riferimento=2026-12-12T03:00
 *   ... --json        per l'uscita JSON invece del testo
 *
 * Senza fuso il riferimento e' ora di Roma; senza --riferimento vale adesso.
 * Sola lettura: le letture del piano stanno in una transazione READ ONLY, nessun
 * token, nessun audit, nessun invio. Funziona anche con DISABLE_SCHEDULER=1.
 * Attenzione: il database e' quello di DATABASE_URL (in locale e' la produzione).
 */
import { prisma } from '../src/lib/db.js';
import { anteprimaScheduler, formattaAnteprima, leggiRiferimento } from '../src/services/anteprima-scheduler.service.js';

const arg = (nome: string) => process.argv.find(a => a.startsWith(`--${nome}=`))?.slice(nome.length + 3);

try {
  const anteprima = await anteprimaScheduler(leggiRiferimento(arg('riferimento')));
  process.stdout.write(process.argv.includes('--json') ? JSON.stringify(anteprima, null, 2) + '\n' : formattaAnteprima(anteprima));
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
