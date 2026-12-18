import { readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import * as configService from './config.service.js';

/**
 * Template email per AMBIENTE della pratica, per i cinque del layout di
 * dicembre 2026 (prima comunicazione e quattro solleciti).
 *
 * Le righe Impostazione sono una per chiave, condivise da TEST e LIVE: per
 * provare il layout nuovo in TEST senza toccare i clienti veri la scelta sta
 * qui, nell'applicazione.
 *  - Pratiche TEST: sempre il file del repository (layout nuovo), anche se la
 *    riga DB c'e'.
 *  - Pratiche LIVE: la riga DB, come sempre; senza riga la copia storica
 *    (templates/email/storico/<nome>-fino-al-2026-12.html), cioe' il layout di
 *    prima: il deploy non cambia nulla ai LIVE.
 * Rilascio ai LIVE: gli script aggiorna-template-prima-email / -solleciti
 * portano le righe al layout nuovo (dopo il deploy). Oggetto: segue il
 * marcatore <meta name="eol-oggetto"> del template selezionato.
 *
 * Per tutte le altre chiavi nulla cambia: riga DB, altrimenti il file.
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
const CARTELLA = resolve(__dirname, '../../../templates/email');

export const CHIAVI_LAYOUT_2026_12: ReadonlySet<string> = new Set([
  'email.comunicazione_iniziale',
  'email.sollecito_1',
  'email.sollecito_2',
  'email.sollecito_3',
  'email.sollecito_4',
]);

const leggiFile = (relativo: string) => readFileSync(resolve(CARTELLA, relativo), 'utf-8');

export async function sorgenteTemplateEmail(chiave: string, ambiente?: string | null): Promise<string> {
  const nome = chiave.replace(/^email\./, '');
  if (CHIAVI_LAYOUT_2026_12.has(chiave)) {
    if (ambiente === 'TEST') return leggiFile(`${nome}.html`);
    return (await configService.getHtml(chiave)) || leggiFile(`storico/${nome}-fino-al-2026-12.html`);
  }
  return (await configService.getHtml(chiave)) || leggiFile(`${nome}.html`);
}
