/**
 * Porta la riga DB `email.comunicazione_iniziale` al nuovo layout della prima
 * comunicazione (layout del mockup: contratto, scadenza, termine per la
 * scelta e pulsante unico in alto; riquadro dedicato all'agevolazione).
 *
 * Il template vivo e' la riga nel database, non il file: finche' non si
 * aggiorna quella, la produzione continua a mandare il layout di prima.
 *
 *   npx tsx --env-file=backend/.env backend/scripts/aggiorna-template-prima-email.ts              # prova a vuoto
 *   npx tsx --env-file=backend/.env backend/scripts/aggiorna-template-prima-email.ts --esegui     # scrive
 *   npx tsx --env-file=backend/.env backend/scripts/aggiorna-template-prima-email.ts --ripristina # torna al layout di prima
 *
 * Attenzione: in locale backend/.env punta alla PRODUZIONE.
 *
 * Regole:
 *  - scrive solo se la riga e' IDENTICA al template di prima
 *    (templates/email/storico/comunicazione_iniziale-fino-al-2026-12.html):
 *    se qualcuno l'ha ritoccata dal pannello Impostazioni, rifiuta e non
 *    cancella il suo lavoro;
 *  - aggiorna anche valore_default, cosi' il pulsante «Default» del pannello
 *    rimette il nuovo layout e non quello vecchio;
 *  - --ripristina fa il contrario, solo se la riga e' identica al nuovo file;
 *  - una sola riga, una sola transazione; il server la legge entro 60 secondi
 *    (cache delle impostazioni).
 *
 * Ordine di rilascio: prima il deploy del codice, poi questo script. Il
 * template nuovo usa il logo frontend/public/logo-email.png, che il sito serve
 * solo dopo il deploy, e variabili aggiunte dal codice (importi IVA inclusa,
 * elenco dei beni, titolo dell'agevolazione) che degradano senza: con il
 * codice di prima mostra il solo «+ IVA», i beni in una riga e un titolo
 * dell'agevolazione senza percentuale. Il codice nuovo con il template di prima
 * funziona come oggi (cambia solo l'oggetto dell'email).
 */
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { prisma } from '../src/lib/db.js';

const CHIAVE = 'email.comunicazione_iniziale';
const radice = resolve(dirname(fileURLToPath(import.meta.url)), '../../templates/email');
const NUOVO = readFileSync(resolve(radice, 'comunicazione_iniziale.html'), 'utf-8');
const PRECEDENTE = readFileSync(resolve(radice, 'storico/comunicazione_iniziale-fino-al-2026-12.html'), 'utf-8');

/** Prima riga in cui due testi differiscono (1-based), per orientarsi senza stampare il template. */
function primaRigaDiversa(a: string, b: string): number {
  const ra = a.split('\n'); const rb = b.split('\n');
  for (let i = 0; i < Math.max(ra.length, rb.length); i++) if (ra[i] !== rb[i]) return i + 1;
  return 0;
}

export async function aggiornaTemplatePrimaEmail(modo: 'prova' | 'esegui' | 'ripristina'): Promise<{ esito: string; codice: number }> {
  const [da, a, verso] = modo === 'ripristina'
    ? [NUOVO, PRECEDENTE, 'layout di prima']
    : [PRECEDENTE, NUOVO, 'nuovo layout'];
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT chiave FROM "Impostazione" WHERE chiave = ${CHIAVE} FOR UPDATE`;
    const riga = await tx.impostazione.findUnique({ where: { chiave: CHIAVE } });
    if (!riga) return { esito: `Impostazione ${CHIAVE} assente: niente da aggiornare (il codice usera' il file).`, codice: 1 };
    if (riga.valore === a) {
      const def = riga.valore_default === a ? '' : ' (valore_default diverso: lo riallineo solo con --esegui/--ripristina)';
      if (modo !== 'prova' && riga.valore_default !== a) {
        await tx.impostazione.update({ where: { chiave: CHIAVE }, data: { valore_default: a } });
        return { esito: `La riga e' gia' sul ${verso}; valore_default riallineato.`, codice: 0 };
      }
      return { esito: `La riga e' gia' sul ${verso}: niente da fare${def}.`, codice: 0 };
    }
    if (riga.valore !== da) {
      return {
        esito: `RIFIUTATO: la riga differisce dal template atteso (personalizzata dal pannello?). `
          + `Caratteri: DB ${riga.valore.length}, atteso ${da.length}; prima riga diversa: ${primaRigaDiversa(riga.valore, da)}. `
          + 'Non sovrascrivo: confronta la riga con il file e decidi a mano.',
        codice: 2,
      };
    }
    if (modo === 'prova') {
      return { esito: `Prova a vuoto: la riga e' il template atteso (${da.length} caratteri) e passerebbe al ${verso} (${a.length}). Aggiungi --esegui per scrivere.`, codice: 0 };
    }
    const r = await tx.impostazione.updateMany({ where: { chiave: CHIAVE, valore: da }, data: { valore: a, valore_default: a } });
    if (r.count !== 1) return { esito: 'La riga e\' cambiata durante l\'aggiornamento: nulla scritto, riprova.', codice: 3 };
    return { esito: `Riga aggiornata al ${verso} (${da.length} -> ${a.length} caratteri), valore_default compreso. Il server la legge entro 60 secondi.`, codice: 0 };
  });
}

const eseguito = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (eseguito) {
  const modo = process.argv.includes('--ripristina') ? 'ripristina' : process.argv.includes('--esegui') ? 'esegui' : 'prova';
  if (process.argv.includes('--ripristina') && process.argv.includes('--esegui')) {
    console.error('Usa --esegui oppure --ripristina, non entrambi.');
    process.exit(1);
  }
  const host = (() => { try { return new URL(process.env.DATABASE_URL ?? '').hostname; } catch { return '?'; } })();
  console.log(`Database: ${host} — modo: ${modo}`);
  aggiornaTemplatePrimaEmail(modo)
    .then(r => { console.log(r.esito); process.exitCode = r.codice; })
    .catch(e => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
}
