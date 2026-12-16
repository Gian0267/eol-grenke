/**
 * Anteprima dei controlli prima dell'export Grenke (Sprint 2C).
 *
 * Sola lettura. Per ogni pratica che l'export metterebbe nel file mette a
 * confronto tre cifre:
 *  - quanto doveva pagare il cliente: importiRiacquisto, lo stesso calcolo
 *    dell'area cliente, delle mail di pagamento, del checkout e della coda;
 *  - quanto risulta incassato: i pagamenti COMPLETATO registrati;
 *  - quanto andra' a Grenke: la riga del file (rigaExport), invariata.
 * e segnala gli incassi mancanti, parziali o discordanti con il motivo.
 *
 * Non decide nulla: il file si genera come prima, con le stesse pratiche. Se
 * un'anomalia debba escludere la pratica o fermare l'export non e' scritto da
 * nessuna parte nel codice: e' la regola da confermare (REGOLA_DA_CONFERMARE).
 */
import { prisma } from '../lib/db.js';
import { parseBeni, parseEsclusi } from '../lib/beni.js';
import { rigaExport, whereSelezioneExport } from './grenke-export.service.js';
import { STATI_DA_INCASSARE } from './coda-riacquisti.service.js';
import { importiRiacquisto } from './pricing.service.js';

/** Chi vede l'anteprima: gli stessi ruoli che vedono la voce «Export Grenke». */
export const RUOLI_ANTEPRIMA_EXPORT = ['BACKOFFICE_INTERNO', 'ADMIN'];

export const REGOLA_DA_CONFERMARE =
  "Il codice non stabilisce se una pratica con incasso mancante, parziale o discordante debba restare fuori dal file " +
  "o fermare l'export: oggi entra nel file come le altre. La generazione resta invariata finché la regola non è confermata.";

export type CodiceControllo =
  | 'INCASSO_MANCANTE'       // riacquisto pagato senza alcun incasso registrato
  | 'INCASSO_PARZIALE'       // incassato meno dell'atteso
  | 'INCASSO_DISCORDANTE'    // incassato piu' dell'atteso
  | 'INCASSI_MULTIPLI'       // piu' di un incasso registrato sulla stessa pratica
  | 'NON_PAGATO'             // fuori dal file: riacquisto non ancora pagato
  | 'INCASSO_FUORI_FILE';    // fuori dal file pur avendo un incasso registrato

export interface Controllo { codice: CodiceControllo; motivo: string }

export interface RigaAnteprima {
  contratto_id: string;
  contratto_grenke_id: string;
  contratto_nsm_id: string;
  ragione_sociale: string;
  stato: string;
  data_scadenza: string;
  nel_file: boolean;
  /** Quanto doveva pagare il cliente, IVA inclusa. */
  atteso: { netto: number; iva: number; totale: number; prezzo_concordato: boolean; sconto_nuovo_noleggio: boolean };
  /** Pagamenti COMPLETATO registrati; bonifico_dichiarato se c'e' una dichiarazione ancora da verificare. */
  incasso: { totale: number; numero: number; metodi: string[]; ultima_data: string | null; bonifico_dichiarato: number | null };
  /** La riga del file per Grenke (per le pratiche fuori file: quella che avrebbero). */
  grenke: { netto: number; iva: number; totale: number; note: string };
  riacquisto_parziale: { dispositivi_cliente: number; dispositivi_totali: number } | null;
  controlli: Controllo[];
}

const ETICHETTE_STATO: Record<string, string> = {
  DECISIONE_RIACQUISTO: 'Decisione riacquisto',
  DECISIONE_RIACQUISTO_IN_CORSO: 'Riacquisto in corso',
  RIACQUISTO_IN_ATTESA_CHIAMATA: 'Riacquisto in attesa chiamata',
  RIACQUISTO_PAGATO: 'Riacquisto pagato',
};
const etichettaStato = (s: string) => ETICHETTE_STATO[s] ?? s;
const eur = (n: number) => `€ ${n.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const cent = (n: unknown) => Math.round(Number(n) * 100);

type Pratica = Awaited<ReturnType<typeof leggiPratiche>>[number];

function leggiPratiche(where: Record<string, unknown>) {
  return prisma.contratto_EOL.findMany({
    where,
    include: {
      cliente: { select: { ragione_sociale: true, piva: true } },
      pagamenti: { select: { stato: true, metodo: true, importo_totale: true, data_iniziato: true, data_completato: true } },
    },
    orderBy: { data_scadenza: 'asc' },
  });
}

/** I controlli sugli incassi di una pratica, con il motivo da mostrare a chi esporta. */
export function controlliIncasso(
  nelFile: boolean,
  stato: string,
  attesoCent: number,
  completati: { importo_totale: unknown }[],
  dichiaratoCent: number | null,
): Controllo[] {
  const incassatoCent = completati.reduce((t, p) => t + cent(p.importo_totale), 0);
  const c: Controllo[] = [];
  if (!nelFile) {
    if (completati.length > 0) {
      c.push({
        codice: 'INCASSO_FUORI_FILE',
        motivo: `Risulta un incasso registrato di ${eur(incassatoCent / 100)} ma la pratica è in stato «${etichettaStato(stato)}», non «Riacquisto pagato»: non entra nel file.`,
      });
    } else {
      c.push({
        codice: 'NON_PAGATO',
        motivo: dichiaratoCent != null
          ? `Riacquisto non ancora pagato: il cliente ha dichiarato un bonifico di ${eur(dichiaratoCent / 100)} da verificare. Non entra nel file finché l'accredito non è registrato.`
          : `Riacquisto non ancora pagato (stato «${etichettaStato(stato)}»): nessun incasso registrato, non entra nel file.`,
      });
    }
    return c;
  }
  if (completati.length === 0) {
    c.push({
      codice: 'INCASSO_MANCANTE',
      motivo: `La pratica è in «Riacquisto pagato» ma non ha nessun incasso registrato: atteso ${eur(attesoCent / 100)}. Verificare l'accredito prima di comunicare il riacquisto a Grenke.`,
    });
    return c;
  }
  if (completati.length > 1) {
    c.push({
      codice: 'INCASSI_MULTIPLI',
      motivo: `Risultano ${completati.length} incassi registrati per ${eur(incassatoCent / 100)} complessivi: verificare che non sia un doppio pagamento.`,
    });
  }
  if (incassatoCent < attesoCent) {
    c.push({
      codice: 'INCASSO_PARZIALE',
      motivo: `Incassati ${eur(incassatoCent / 100)} su ${eur(attesoCent / 100)} attesi: mancano ${eur((attesoCent - incassatoCent) / 100)}.`,
    });
  } else if (incassatoCent > attesoCent) {
    c.push({
      codice: 'INCASSO_DISCORDANTE',
      motivo: `Incassati ${eur(incassatoCent / 100)} ma l'importo atteso oggi è ${eur(attesoCent / 100)}: ${eur((incassatoCent - attesoCent) / 100)} in più. ` +
        "Succede se il prezzo è cambiato dopo la dichiarazione del bonifico o il pagamento (riacquisto parziale, sconto, prezzo concordato).",
    });
  }
  return c;
}

async function riga(p: Pratica, nelFile: boolean): Promise<RigaAnteprima> {
  const completati = p.pagamenti.filter(x => x.stato === 'COMPLETATO');
  const ultimo = completati.reduce<Date | null>((d, x) => {
    const t = x.data_completato ?? x.data_iniziato;
    return !d || t > d ? t : d;
  }, null);
  const dichiarato = p.pagamenti.find(x => x.stato === 'DICHIARATO' && x.metodo === 'BONIFICO');
  const importi = await importiRiacquisto(p);
  const attesoCent = Math.round(importi.importo_totale * 100);
  const g = rigaExport(p, completati.length > 0 ? 'COMPLETATO' : 'N/D');
  const esclusi = parseEsclusi(p.beni_esclusi_json).length;
  const totBeni = parseBeni(p.beni_json).length;
  return {
    contratto_id: p.id,
    contratto_grenke_id: p.contratto_grenke_id,
    contratto_nsm_id: p.contratto_nsm_id,
    ragione_sociale: p.cliente.ragione_sociale,
    stato: p.stato,
    data_scadenza: g.data_scadenza,
    nel_file: nelFile,
    atteso: {
      netto: importi.importo_netto,
      iva: importi.importo_iva,
      totale: importi.importo_totale,
      prezzo_concordato: importi.prezzo_concordato,
      sconto_nuovo_noleggio: importi.sconto_euro > 0,
    },
    incasso: {
      totale: completati.reduce((t, x) => t + cent(x.importo_totale), 0) / 100,
      numero: completati.length,
      metodi: [...new Set(completati.map(x => x.metodo))],
      ultima_data: ultimo?.toISOString() ?? null,
      bonifico_dichiarato: dichiarato ? cent(dichiarato.importo_totale) / 100 : null,
    },
    grenke: { netto: g.importo_netto, iva: g.importo_iva, totale: g.importo_totale, note: g.note },
    riacquisto_parziale: esclusi > 0 ? { dispositivi_cliente: totBeni - esclusi, dispositivi_totali: totBeni } : null,
    controlli: controlliIncasso(nelFile, p.stato, attesoCent, completati, dichiarato ? cent(dichiarato.importo_totale) : null),
  };
}

/**
 * Le pratiche del file (stessa selezione dell'export) con i controlli, piu' i
 * riacquisti dello stesso periodo che restano fuori perche' non ancora pagati.
 */
export async function anteprimaExportGrenke(da: string, a: string, ambiente: 'TEST' | 'LIVE') {
  const selezione = whereSelezioneExport(da, a, ambiente);
  const nelFile = await leggiPratiche(selezione);
  const fuori = await leggiPratiche({ ...selezione, stato: { in: STATI_DA_INCASSARE } });

  const candidate: RigaAnteprima[] = [];
  for (const p of nelFile) candidate.push(await riga(p, true));
  const fuoriFile: RigaAnteprima[] = [];
  for (const p of fuori) fuoriFile.push(await riga(p, false));

  const somma = (rs: RigaAnteprima[], f: (r: RigaAnteprima) => number) => Math.round(rs.reduce((t, r) => t + f(r) * 100, 0)) / 100;
  const perCodice: Partial<Record<CodiceControllo, number>> = {};
  for (const r of [...candidate, ...fuoriFile]) for (const c of r.controlli) perCodice[c.codice] = (perCodice[c.codice] ?? 0) + 1;

  return {
    periodo: { da, a },
    ambiente,
    regola_da_confermare: REGOLA_DA_CONFERMARE,
    candidate,
    fuori_file: fuoriFile,
    riepilogo: {
      candidate: candidate.length,
      candidate_con_controlli: candidate.filter(r => r.controlli.length > 0).length,
      fuori_file: fuoriFile.length,
      per_codice: perCodice,
      totale_atteso: somma(candidate, r => r.atteso.totale),
      totale_incassato: somma(candidate, r => r.incasso.totale),
      totale_grenke: somma(candidate, r => r.grenke.totale),
    },
  };
}
