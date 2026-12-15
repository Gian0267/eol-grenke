// Termine per la scelta del cliente, a livello di pratica (Sprint 1A).
//
// Le date in se' le calcola scadenze-eol.ts. Qui sta la regola di prodotto:
// quale giorno vale per una pratica, da dove viene, fin quando vale il link, e
// come si ricostruisce il giorno davvero comunicato a chi ha ricevuto la mail
// prima del 10/12/2026.
//
// Tre date restano distinte e non vanno confuse:
//  - la scadenza del contratto (data_scadenza, decisa da Grenke);
//  - il termine della scelta (questo modulo): fino a fine giornata, ora di Roma;
//  - la validita' del link e la finestra di pagamento, che possono durare di
//    piu' perche' chi ha scelto il riacquisto deve ancora poter pagare.

import {
  giornoRoma,
  spostaGiorno,
  termineDaGiornoComunicato,
  terminePerNuovoInvio,
  type TermineScelta,
} from './scadenze-eol.js';

export const FONTE_TERMINE = {
  /** Calcolato al primo invio: T-30 incluso. */
  NUOVO_INVIO: 'NUOVO_INVIO_T30',
  /** Letto nelle comunicazioni davvero inviate prima della nuova regola. */
  STORICA: 'COMUNICAZIONE_STORICA',
  /** Confermato a mano dal backoffice dopo una verifica. */
  BACKOFFICE: 'VERIFICATO_BACKOFFICE',
  /** Evidenza mancante o in conflitto: niente silenzio automatico. */
  DA_VERIFICARE: 'DA_VERIFICARE',
} as const;

export type FonteTermine = (typeof FONTE_TERMINE)[keyof typeof FONTE_TERMINE];

export interface CampiTermine {
  termine_scelta_giorno: string | null;
  termine_scelta_fonte: string | null;
  /**
   * Deroga del backoffice (Sprint 1D). Obbligatorio nel tipo, anche quando e'
   * null: chi legge il termine con una select ristretta deve includerlo, o
   * il compilatore lo ferma, invece di ignorare la deroga in silenzio.
   */
  deroga_termine_scelta_giorno: string | null;
}

/** Tipi di comunicazione che riportano al cliente il termine della scelta. */
export const TIPI_CON_TERMINE = ['COMUNICAZIONE_INIZIALE', 'SOLLECITO_1', 'SOLLECITO_2', 'SOLLECITO_3', 'SOLLECITO_4'];

/**
 * Il termine che vale per la pratica: la deroga del backoffice se c'e',
 * altrimenti il giorno comunicato. null se manca o e' da verificare.
 *
 * null non vuol dire "scaduto": vuol dire che non si sa, e chi lo riceve deve
 * comportarsi di conseguenza (lo scheduler non marca il silenzio, l'area
 * cliente non mostra una data, i reinvii si fermano).
 *
 * La deroga vale anche su una pratica il cui giorno comunicato e' da
 * verificare: chi la imposta ha deciso il giorno, ed e' quello che conta.
 */
export function termineDellaPratica(p: CampiTermine): TermineScelta | null {
  if (p.deroga_termine_scelta_giorno) {
    try {
      return termineDaGiornoComunicato(p.deroga_termine_scelta_giorno);
    } catch { /* non salvabile dalle rotte; per prudenza vale il comunicato */ }
  }
  return termineComunicato(p);
}

/** Il termine comunicato al cliente, senza deroghe. null se manca o e' da verificare. */
export function termineComunicato(p: Pick<CampiTermine, 'termine_scelta_giorno' | 'termine_scelta_fonte'>): TermineScelta | null {
  if (!p.termine_scelta_giorno || !p.termine_scelta_fonte) return null;
  if (p.termine_scelta_fonte === FONTE_TERMINE.DA_VERIFICARE) return null;
  try {
    return termineDaGiornoComunicato(p.termine_scelta_giorno);
  } catch {
    return null;
  }
}

/** '2026-12-02' → '02/12/2026', senza passare da un istante (niente fuso orario). */
export function formatGiornoIt(giorno: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(giorno);
  if (!m) throw new RangeError('Giorno non valido');
  return `${m[3]}/${m[2]}/${m[1]}`;
}

/** Giorni di validita' del link prima della scadenza contrattuale (finestra di pagamento). */
export function offsetLinkGiorni(): number {
  const n = Number(process.env.JWT_EXPIRES_OFFSET_DAYS || 21);
  return Number.isSafeInteger(n) && n >= 0 ? n : 21;
}

/**
 * L'ultimo giorno per pagare (giorno civile, ora di Roma): scadenza meno
 * `giorni`, cioe' timeline.termine_accredito_bonifico. E' la data scritta
 * nella mail di invito al pagamento come "Termine per il pagamento".
 */
export function ultimoGiornoPagamento(dataScadenza: Date, giorni: number): string {
  return spostaGiorno(giornoRoma(dataScadenza), -giorni);
}

/**
 * Fin quando vale un link cliente emesso adesso: il piu' tardi fra
 *  - la fine dell'ultimo giorno per pagare (ora di Roma). I giorni sono il
 *    minore fra JWT_EXPIRES_OFFSET_DAYS e `giorniPagamento`
 *    (timeline.termine_accredito_bonifico), cosi' il link non muore mai prima
 *    della data che la mail di invito promette;
 *  - la fine del giorno di scelta.
 *
 * Prima il link scadeva all'istante scadenza − 21 giorni, cioe' all'01:00
 * dell'ultimo giorno: il cliente perdeva proprio la giornata promessa, sia
 * per scegliere (pratiche storiche) sia per pagare (pratiche col T-30).
 */
export function scadenzaLinkCliente(
  dataScadenza: Date,
  termine: TermineScelta | null,
  giorniPagamento?: number,
  /** Deroga al termine di pagamento (Sprint 1D): sostituisce il giorno calcolato. */
  derogaPagamento?: string | null,
): Date {
  const offset = offsetLinkGiorni();
  const giorni = giorniPagamento !== undefined && Number.isSafeInteger(giorniPagamento) && giorniPagamento >= 0
    ? Math.min(offset, giorniPagamento)
    : offset;
  const giornoPagamento = derogaPagamento || ultimoGiornoPagamento(dataScadenza, giorni);
  const perPagamento = termineDaGiornoComunicato(giornoPagamento).chiusuraEsclusiva;
  if (termine && termine.chiusuraEsclusiva.getTime() > perPagamento.getTime()) {
    return termine.chiusuraEsclusiva;
  }
  return perPagamento;
}

/** Il termine da comunicare in un primo invio: T-30 dalla scadenza, ora di Roma. */
export function termineNuovoInvio(dataScadenza: Date): TermineScelta {
  return terminePerNuovoInvio(dataScadenza);
}

// ─── Ricostruzione dalle comunicazioni inviate ───────────────────────────

function testoDaHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;|&#xa0;/gi, ' ')
    .replace(/&[a-z]+;|&#x?[0-9a-f]+;/gi, ' ')
    .replace(/\s+/g, ' ');
}

// Solo frasi che nei template introducono il termine della scelta. "entro il"
// da solo non basta: precede anche la data limite dello sconto nuovo noleggio.
const RE_TERMINE = /(?:termine\s+per\s+la\s+scelta|termine\s+ultimo|scelta\s+entro\s+il|dopo\s+il)\s*:?\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/gi;

/**
 * I giorni (AAAA-MM-GG) che una comunicazione presenta come termine della
 * scelta. Vuoto se il testo non ne riporta nessuno in forma riconoscibile.
 */
export function giorniTermineNelTesto(html: string | null | undefined): string[] {
  if (!html) return [];
  const trovati = new Set<string>();
  for (const m of testoDaHtml(html).matchAll(RE_TERMINE)) {
    const giorno = `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
    try {
      termineDaGiornoComunicato(giorno); // scarta date impossibili
      trovati.add(giorno);
    } catch { /* data non valida: non e' un'evidenza */ }
  }
  return [...trovati].sort();
}

const RE_TERMINE_PAGAMENTO = /termine\s+per\s+il\s+pagamento\s*:?\s*(\d{1,2})\/(\d{1,2})\/(\d{4})/gi;

/**
 * I giorni (AAAA-MM-GG) che un invito o promemoria di pagamento presenta come
 * "Termine per il pagamento". Vuoto se il testo non ne riporta uno leggibile.
 */
export function giorniTerminePagamentoNelTesto(html: string | null | undefined): string[] {
  if (!html) return [];
  const trovati = new Set<string>();
  for (const m of testoDaHtml(html).matchAll(RE_TERMINE_PAGAMENTO)) {
    const giorno = `${m[3]}-${m[2]!.padStart(2, '0')}-${m[1]!.padStart(2, '0')}`;
    try {
      termineDaGiornoComunicato(giorno);
      trovati.add(giorno);
    } catch { /* data non valida */ }
  }
  return [...trovati].sort();
}

export interface ComunicazioneInviata {
  id: string;
  tipo: string;
  canale: string;
  esito_invio: string;
  data_invio: Date;
  corpo_html: string | null;
}

export interface EsitoRicostruzione {
  giorno: string | null;
  fonte: typeof FONTE_TERMINE.STORICA | typeof FONTE_TERMINE.DA_VERIFICARE;
  nota: string;
}

/**
 * Il giorno di scelta che la pratica ha davvero comunicato.
 *
 * Restituisce null se la pratica non ha comunicazioni inviate che riportano un
 * termine: allora non c'e' niente da ricostruire, e il termine si fissera' al
 * primo invio con la regola nuova.
 *
 * E' DA_VERIFICARE quando:
 *  - una comunicazione inviata non lascia leggere il termine (corpo assente o
 *    testo diverso dai template noti): non sappiamo cosa ha letto il cliente;
 *  - le comunicazioni riportano giorni diversi tra loro;
 *  - il giorno letto non coincide con il calcolo di allora (scadenza meno
 *    JWT_EXPIRES_OFFSET_DAYS, letta in UTC o in ora di Roma): segno che la
 *    scadenza e' cambiata dopo l'invio, o che il testo e' stato modificato.
 * Il giorno candidato, quando c'e', resta comunque nella nota per chi verifica.
 */
export function ricostruisciTermineStorico(
  comunicazioni: ComunicazioneInviata[],
  dataScadenza: Date | null,
): EsitoRicostruzione | null {
  const inviate = comunicazioni
    .filter(c => TIPI_CON_TERMINE.includes(c.tipo) && c.esito_invio === 'INVIATO')
    .sort((a, b) => a.data_invio.getTime() - b.data_invio.getTime());
  if (inviate.length === 0) return null;

  const perGiorno = new Map<string, string[]>();
  const illeggibili: string[] = [];
  for (const c of inviate) {
    const etichetta = `${c.tipo}/${c.canale} del ${c.data_invio.toISOString().slice(0, 10)}`;
    const giorni = giorniTermineNelTesto(c.corpo_html);
    if (giorni.length === 0) illeggibili.push(etichetta);
    for (const g of giorni) perGiorno.set(g, [...(perGiorno.get(g) ?? []), etichetta]);
  }

  const giorni = [...perGiorno.keys()].sort();
  const elenco = giorni.map(g => `${formatGiornoIt(g)} (${perGiorno.get(g)!.length} invii)`).join(', ');

  if (giorni.length === 0) {
    return {
      giorno: null,
      fonte: FONTE_TERMINE.DA_VERIFICARE,
      nota: `Nessun termine leggibile in ${inviate.length} comunicazioni inviate (${illeggibili.join('; ')})`,
    };
  }
  if (giorni.length > 1) {
    return {
      giorno: null,
      fonte: FONTE_TERMINE.DA_VERIFICARE,
      nota: `Termini diversi nelle comunicazioni inviate: ${elenco}`,
    };
  }

  const giorno = giorni[0]!;
  if (illeggibili.length > 0) {
    return {
      giorno,
      fonte: FONTE_TERMINE.DA_VERIFICARE,
      nota: `Termine ${formatGiornoIt(giorno)} in ${perGiorno.get(giorno)!.length} invii, ma senza termine leggibile: ${illeggibili.join('; ')}`,
    };
  }

  if (dataScadenza) {
    const istanteVecchio = new Date(dataScadenza.getTime() - offsetLinkGiorni() * 86_400_000);
    const attesi = new Set([istanteVecchio.toISOString().slice(0, 10), giornoRoma(istanteVecchio)]);
    if (!attesi.has(giorno)) {
      return {
        giorno,
        fonte: FONTE_TERMINE.DA_VERIFICARE,
        nota: `Termine comunicato ${formatGiornoIt(giorno)}, ma la scadenza attuale (${giornoRoma(dataScadenza)}) porterebbe a ${[...attesi].map(formatGiornoIt).join(' o ')}: scadenza modificata dopo l'invio?`,
      };
    }
  }

  return {
    giorno,
    fonte: FONTE_TERMINE.STORICA,
    nota: `Termine ${formatGiornoIt(giorno)} letto in ${inviate.length} comunicazioni inviate, concordi`,
  };
}

/** Il giorno civile di Roma di un istante, riesportato per i chiamanti. */
export { giornoRoma, spostaGiorno };
