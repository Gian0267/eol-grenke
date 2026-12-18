/**
 * Porta le righe DB `email.sollecito_1` ... `email.sollecito_4` al nuovo layout
 * dei solleciti (mockup di dicembre 2026: contratto e scadenza, termine per la
 * scelta in evidenza con un solo pulsante, opzioni in una riga, riquadro del
 * momento: agevolazione, proroga, ultimo promemoria).
 *
 * Come per la prima comunicazione, il template vivo e' la riga nel database,
 * non il file: finche' non si aggiorna quella, lo scheduler continua a mandare
 * il layout di prima, con l'oggetto di prima. L'oggetto segue il template
 * selezionato all'invio: i nuovi portano nell'<head> il marcatore
 * <meta name="eol-oggetto" content="solleciti-2026-12"> (layoutSollecito in
 * scheduler.service); una riga senza (storica, ripristinata, personalizzata e
 * saltata da questo script) tiene l'oggetto di prima.
 *
 *   npx tsx --env-file=backend/.env backend/scripts/aggiorna-template-solleciti.ts                # prova a vuoto, tutti e quattro
 *   npx tsx --env-file=backend/.env backend/scripts/aggiorna-template-solleciti.ts --esegui       # scrive
 *   npx tsx --env-file=backend/.env backend/scripts/aggiorna-template-solleciti.ts --ripristina   # torna al layout di prima
 *   ... --solo=2,4                                                                                # solo alcuni solleciti
 *
 * Attenzione: in locale backend/.env punta alla PRODUZIONE.
 *
 * Regole (per ogni sollecito, in una transazione sua, riga bloccata):
 *  - scrive solo se la riga e' una versione STANDARD del template: la copia di
 *    templates/email/storico/sollecito_N-fino-al-2026-12.html (il template di
 *    main prima di questo layout) oppure una qualsiasi versione committata del
 *    file (copia rimasta indietro, come in allinea-template-email.ts). Se non
 *    combacia con nessuna, l'ha riscritta una persona dal pannello Impostazioni:
 *    la lascia com'e', lo dice, e prosegue con gli altri (codice di uscita 2);
 *  - aggiorna anche valore_default, cosi' il pulsante «Default» del pannello
 *    rimette il layout nuovo;
 *  - --ripristina scrive la copia storica, solo se la riga e' identica al
 *    nuovo file: una riga ritoccata dopo l'aggiornamento non si tocca;
 *  - riga assente: non la crea (lo scheduler usa il file, quindi il layout del
 *    codice in servizio).
 * Il server rilegge le righe entro 60 secondi (cache delle impostazioni).
 *
 * Ordine di rilascio: prima il deploy del codice, poi questo script. Il
 * template nuovo usa il logo frontend/public/logo-email.png (servito solo dopo
 * il deploy) e i totali IVA inclusa che il codice nuovo calcola; senza, mostra
 * il solo «+ IVA» e l'oggetto di prima. Il codice nuovo con le righe di prima
 * funziona come oggi, oggetto compreso.
 */
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { prisma } from '../src/lib/db.js';

export const NUMERI_SOLLECITI = [1, 2, 3, 4] as const;
const radiceTemplate = resolve(dirname(fileURLToPath(import.meta.url)), '../../templates/email');
const radiceRepo = resolve(radiceTemplate, '../..');

const nuovo = (n: number) => readFileSync(resolve(radiceTemplate, `sollecito_${n}.html`), 'utf-8');
const precedente = (n: number) => readFileSync(resolve(radiceTemplate, `storico/sollecito_${n}-fino-al-2026-12.html`), 'utf-8');

/** Le versioni committate del file (se git c'e'): copie rimaste indietro, non personalizzazioni. */
function versioniCommittate(n: number): string[] {
  const path = `templates/email/sollecito_${n}.html`;
  try {
    const sha = execFileSync('git', ['log', '--format=%H', '--', path], { cwd: radiceRepo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\n').filter(Boolean);
    return sha.flatMap(h => {
      try {
        return [execFileSync('git', ['show', `${h}:${path}`], { cwd: radiceRepo, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] })];
      } catch { return []; }
    });
  } catch {
    return [];
  }
}

/** Prima riga in cui due testi differiscono (1-based), per orientarsi senza stampare il template. */
function primaRigaDiversa(a: string, b: string): number {
  const ra = a.split('\n'); const rb = b.split('\n');
  for (let i = 0; i < Math.max(ra.length, rb.length); i++) if (ra[i] !== rb[i]) return i + 1;
  return 0;
}

export type Modo = 'prova' | 'esegui' | 'ripristina';
export interface EsitoSollecito { chiave: string; esito: string; codice: number }

async function aggiornaUno(n: number, modo: Modo, standard: Set<string>): Promise<EsitoSollecito> {
  const chiave = `email.sollecito_${n}`;
  const NUOVO = nuovo(n);
  const PRECEDENTE = precedente(n);
  const [ammessi, a, verso] = modo === 'ripristina'
    ? [new Set([NUOVO]), PRECEDENTE, 'layout di prima']
    : [standard, NUOVO, 'nuovo layout'];
  const esito = (testo: string, codice: number): EsitoSollecito => ({ chiave, esito: testo, codice });

  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT chiave FROM "Impostazione" WHERE chiave = ${chiave} FOR UPDATE`;
    const riga = await tx.impostazione.findUnique({ where: { chiave } });
    if (!riga) return esito('riga assente: niente da aggiornare (lo scheduler usa il file).', 1);
    if (riga.valore === a) {
      if (modo !== 'prova' && riga.valore_default !== a) {
        await tx.impostazione.update({ where: { chiave }, data: { valore_default: a } });
        return esito(`gia' sul ${verso}; valore_default riallineato.`, 0);
      }
      const def = riga.valore_default === a ? '' : ' (valore_default diverso: lo riallineo con --esegui/--ripristina)';
      return esito(`gia' sul ${verso}: niente da fare${def}.`, 0);
    }
    if (!ammessi.has(riga.valore)) {
      return esito(
        `RIFIUTATO: la riga non e' ${modo === 'ripristina' ? 'il nuovo layout' : 'una versione standard del template'} `
        + `(personalizzata dal pannello?). Caratteri: DB ${riga.valore.length}, `
        + `${modo === 'ripristina' ? 'nuovo' : 'storico'} ${(modo === 'ripristina' ? NUOVO : PRECEDENTE).length}; `
        + `prima riga diversa: ${primaRigaDiversa(riga.valore, modo === 'ripristina' ? NUOVO : PRECEDENTE)}. Non la sovrascrivo.`,
        2,
      );
    }
    const quale = riga.valore === PRECEDENTE ? 'il template di prima' : riga.valore === NUOVO ? 'il nuovo layout' : 'una versione standard piu\' vecchia';
    if (modo === 'prova') {
      return esito(`prova a vuoto: la riga e' ${quale} (${riga.valore.length} caratteri) e passerebbe al ${verso} (${a.length}). Aggiungi --esegui per scrivere.`, 0);
    }
    const r = await tx.impostazione.updateMany({ where: { chiave, valore: riga.valore }, data: { valore: a, valore_default: a } });
    if (r.count !== 1) return esito('la riga e\' cambiata durante l\'aggiornamento: nulla scritto, riprova.', 3);
    return esito(`aggiornata al ${verso} (era ${quale}; ${riga.valore.length} -> ${a.length} caratteri), valore_default compreso.`, 0);
  });
}

/**
 * Aggiorna (o ripristina) i solleciti indicati, uno per volta: un sollecito
 * personalizzato non ferma gli altri. Codice: il peggiore dei singoli esiti.
 */
export async function aggiornaTemplateSolleciti(
  modo: Modo, numeri: readonly number[] = NUMERI_SOLLECITI,
): Promise<{ esiti: EsitoSollecito[]; codice: number }> {
  const esiti: EsitoSollecito[] = [];
  for (const n of numeri) {
    const standard = new Set([precedente(n), ...versioniCommittate(n)]);
    standard.delete(nuovo(n)); // il nuovo e' il punto d'arrivo, non un "di prima"
    esiti.push(await aggiornaUno(n, modo, standard));
  }
  return { esiti, codice: Math.max(0, ...esiti.map(e => e.codice)) };
}

const eseguito = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (eseguito) {
  const modo: Modo = process.argv.includes('--ripristina') ? 'ripristina' : process.argv.includes('--esegui') ? 'esegui' : 'prova';
  if (process.argv.includes('--ripristina') && process.argv.includes('--esegui')) {
    console.error('Usa --esegui oppure --ripristina, non entrambi.');
    process.exit(1);
  }
  const solo = process.argv.find(a => a.startsWith('--solo='))?.slice(7);
  const numeri = solo ? solo.split(',').map(x => Number(x.trim())) : [...NUMERI_SOLLECITI];
  if (numeri.some(x => !NUMERI_SOLLECITI.includes(x as 1))) {
    console.error('--solo accetta numeri da 1 a 4, separati da virgola.');
    process.exit(1);
  }
  const host = (() => { try { return new URL(process.env.DATABASE_URL ?? '').hostname; } catch { return '?'; } })();
  console.log(`Database: ${host} — modo: ${modo} — solleciti: ${numeri.join(', ')}`);
  aggiornaTemplateSolleciti(modo, numeri)
    .then(r => { for (const e of r.esiti) console.log(`${e.chiave}: ${e.esito}`); process.exitCode = r.codice; })
    .catch(e => { console.error(e instanceof Error ? e.message : e); process.exitCode = 1; })
    .finally(() => prisma.$disconnect());
}
