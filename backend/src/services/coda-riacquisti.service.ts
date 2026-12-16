/**
 * Coda amministrativa dei riacquisti (Sprint 2B).
 *
 * Una riga per pratica in riacquisto, con cio' che serve a chi tiene
 * l'amministrazione: quanto deve pagare il cliente, fino a quando, che cosa e'
 * successo all'ultima richiesta di pagamento e se l'incasso c'e'.
 *
 * Non calcola nulla di suo: l'importo e' quello di importiRiacquisto (lo stesso
 * dell'area cliente, della mail e del checkout), il termine e' quello
 * effettivo di terminePagamentoPratica (deroga compresa, come il giro e il
 * checkout), gli esiti sono quelli salvati nello storico.
 */
import { prisma } from '../lib/db.js';
import { termineRaggiunto } from '../lib/scadenze-eol.js';
import { importiRiacquisto } from './pricing.service.js';
import { TIPI_INVITO_PAGAMENTO } from './scheduler-piano.service.js';
import { terminePagamentoPratica } from './termine-scelta.service.js';

/**
 * Pratiche con una decisione di acquisto ma senza il pagamento: le stesse che
 * il riquadro "scadenza Grenke" della dashboard conta come da incassare.
 */
export const STATI_DA_INCASSARE = [
  'DECISIONE_RIACQUISTO',
  'DECISIONE_RIACQUISTO_IN_CORSO',
  'RIACQUISTO_IN_ATTESA_CHIAMATA',
];

/**
 * Chi puo' vedere la coda: e' uno strumento dell'amministrazione, con importi,
 * esiti delle richieste di pagamento e incassi di tutte le pratiche. Gli stessi
 * ruoli che possono agire dalla scheda (registrare il pagamento, deroghe,
 * riemissione del link). La rete commerciale continua a vedere le pratiche
 * dalla lista e dalla scheda, come prima.
 */
export const RUOLI_CODA_RIACQUISTI = ['BACKOFFICE_INTERNO', 'ADMIN'];

/** La coda: da incassare piu' quelle gia' pagate, come il riquadro della dashboard. */
export const STATI_CODA_RIACQUISTI = [...STATI_DA_INCASSARE, 'RIACQUISTO_PAGATO'];

/**
 * Stato dell'incasso:
 *  - INCASSO_REGISTRATO: pagamento COMPLETATO (carta confermata da Stripe o
 *    bonifico registrato dal backoffice), o pratica gia' RIACQUISTO_PAGATO;
 *  - BONIFICO_DA_VERIFICARE: il cliente ha dichiarato il bonifico, nessuno ha
 *    ancora registrato l'accredito (stesso criterio del giro notturno);
 *  - NESSUN_INCASSO: niente di registrato. Un checkout avviato o una carta
 *    rifiutata non sono un incasso.
 */
export type StatoIncasso = 'INCASSO_REGISTRATO' | 'BONIFICO_DA_VERIFICARE' | 'NESSUN_INCASSO';

/** Filtro della coda sull'incasso: i tre stati, piu' «nessun incasso a termine scaduto». */
export const FILTRI_INCASSO = ['INCASSO_REGISTRATO', 'BONIFICO_DA_VERIFICARE', 'NESSUN_INCASSO', 'VERIFICARE_ACCREDITO'] as const;
export type FiltroIncasso = (typeof FILTRI_INCASSO)[number];

/** Filtro sull'ultima richiesta di pagamento: un esito dello storico, o nessuna richiesta. */
export const FILTRI_ESITO_RICHIESTA = ['NESSUNA', 'INVIATO', 'RIFIUTATO', 'INCERTO', 'ERRORE'] as const;

export interface RigaCodaRiacquisti {
  id: string;
  contratto_nsm: string;
  contratto_grenke: string;
  cliente: string;
  stato: string;
  agente: string | null;
  data_scadenza: string | null;
  importo_atteso: {
    netto: number;
    iva: number;
    /** IVA inclusa: quanto il cliente deve versare. */
    totale: number;
    /** Sconto per nuovo noleggio applicato (firma confermata in tempo). */
    sconto_nuovo_noleggio: boolean;
    /** Prezzo fissato a mano dal backoffice (riacquisto parziale o deroga sul prezzo). */
    prezzo_concordato: boolean;
  };
  /** Termine effettivo per pagare, ora di Roma fino a fine giornata. */
  termine_pagamento: { ultimo_giorno: string; deroga: boolean; scaduto: boolean } | null;
  /** Ultima richiesta di pagamento (invito o promemoria, giro notturno o a mano). */
  ultima_richiesta: { tipo: 'INVITO' | 'PROMEMORIA'; esito: string; data: string } | null;
  incasso: {
    stato: StatoIncasso;
    /** Nessun incasso registrato e termine scaduto: controllare gli accrediti in banca. */
    verificare_accredito: boolean;
    metodo: string | null;
    importo: number | null;
    /** Data del pagamento completato o della dichiarazione del bonifico. */
    data: string | null;
  };
}

type PagamentoMinimo = {
  stato: string; metodo: string; importo_totale: unknown; data_iniziato: Date; data_completato: Date | null;
};

/** Stato dell'incasso dai pagamenti registrati. `scaduto`: termine effettivo trascorso. */
export function statoIncasso(
  pratica: { stato: string },
  pagamenti: PagamentoMinimo[],
  scaduto: boolean,
): RigaCodaRiacquisti['incasso'] {
  const recente = (xs: PagamentoMinimo[], data: (p: PagamentoMinimo) => Date) =>
    xs.reduce<PagamentoMinimo | null>((a, b) => (!a || data(b) > data(a) ? b : a), null);
  const completato = recente(pagamenti.filter(p => p.stato === 'COMPLETATO'), p => p.data_completato ?? p.data_iniziato);
  if (completato || pratica.stato === 'RIACQUISTO_PAGATO') {
    return {
      stato: 'INCASSO_REGISTRATO', verificare_accredito: false,
      metodo: completato?.metodo ?? null,
      importo: completato ? Number(completato.importo_totale) : null,
      data: (completato?.data_completato ?? completato?.data_iniziato)?.toISOString() ?? null,
    };
  }
  const dichiarato = recente(pagamenti.filter(p => p.stato === 'DICHIARATO' && p.metodo === 'BONIFICO'), p => p.data_iniziato);
  if (dichiarato) {
    return {
      stato: 'BONIFICO_DA_VERIFICARE', verificare_accredito: false,
      metodo: dichiarato.metodo, importo: Number(dichiarato.importo_totale), data: dichiarato.data_iniziato.toISOString(),
    };
  }
  return { stato: 'NESSUN_INCASSO', verificare_accredito: scaduto, metodo: null, importo: null, data: null };
}

export function corrispondeFiltroIncasso(incasso: RigaCodaRiacquisti['incasso'], filtro: FiltroIncasso): boolean {
  return filtro === 'VERIFICARE_ACCREDITO' ? incasso.verificare_accredito : incasso.stato === filtro;
}

/** Le righe della coda per le pratiche che rispettano `where` (gia' ristretto all'ambiente). */
export async function righeCodaRiacquisti(where: Record<string, unknown>, ora = new Date()): Promise<RigaCodaRiacquisti[]> {
  const pratiche = await prisma.contratto_EOL.findMany({
    where: { ...where, stato: (where.stato as object | undefined) ?? { in: STATI_CODA_RIACQUISTI } },
    include: {
      cliente: { select: { ragione_sociale: true } },
      agente_assegnato: { select: { nome: true, cognome: true } },
      pagamenti: { select: { stato: true, metodo: true, importo_totale: true, data_iniziato: true, data_completato: true } },
      comunicazioni: {
        where: { tipo: { in: TIPI_INVITO_PAGAMENTO } },
        orderBy: { data_invio: 'desc' },
        take: 1,
        select: { tipo: true, esito_invio: true, data_invio: true },
      },
    },
  });

  const righe: RigaCodaRiacquisti[] = [];
  for (const p of pratiche) {
    const importi = await importiRiacquisto(p);
    const termine = await terminePagamentoPratica(p);
    const scaduto = termine ? termineRaggiunto(termine, ora) : false;
    const ultima = p.comunicazioni[0];
    righe.push({
      id: p.id,
      contratto_nsm: p.contratto_nsm_id,
      contratto_grenke: p.contratto_grenke_id,
      cliente: p.cliente.ragione_sociale,
      stato: p.stato,
      agente: p.agente_assegnato ? `${p.agente_assegnato.nome} ${p.agente_assegnato.cognome}` : null,
      data_scadenza: p.data_scadenza?.toISOString() ?? null,
      importo_atteso: {
        netto: importi.importo_netto,
        iva: importi.importo_iva,
        totale: importi.importo_totale,
        sconto_nuovo_noleggio: importi.sconto_euro > 0,
        prezzo_concordato: importi.prezzo_concordato,
      },
      termine_pagamento: termine
        ? { ultimo_giorno: termine.ultimoGiorno, deroga: Boolean(p.deroga_termine_pagamento_giorno), scaduto }
        : null,
      ultima_richiesta: ultima
        ? {
            tipo: ultima.tipo === 'INVITO_PAGAMENTO_PROMEMORIA' ? 'PROMEMORIA' : 'INVITO',
            esito: ultima.esito_invio,
            data: ultima.data_invio.toISOString(),
          }
        : null,
      incasso: statoIncasso(p, p.pagamenti, scaduto),
    });
  }
  return righe;
}
