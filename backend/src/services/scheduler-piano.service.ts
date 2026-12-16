/**
 * Il piano del giro notturno (Sprint 1C): che cosa farebbe lo scheduler a una
 * data e ora di riferimento.
 *
 * Qui si DECIDE e basta: nessuna scrittura, nessun invio, nessun token firmato.
 * Il giro vero (runScheduler) prima chiede il piano a queste funzioni e poi lo
 * esegue; l'anteprima chiede lo stesso piano e si ferma. Cosi' le regole sono
 * scritte una volta sola, comprese le scadenze in ora di Roma (Sprint 1A) e i
 * controlli sugli inviti al pagamento (Sprint 1B).
 *
 * Le letture passano dal client `db` di chi chiama: l'anteprima usa una
 * transazione READ ONLY, cosi' una scrittura sfuggita verrebbe rifiutata dal
 * database. Le impostazioni si leggono con config.service (solo letture).
 */
import type { Prisma } from '@prisma/client';
import jwt from 'jsonwebtoken';
import * as configService from './config.service.js';
import { termineRaggiunto, type TermineScelta } from '../lib/scadenze-eol.js';
import { formatGiornoIt, termineDellaPratica } from '../lib/termine-scelta.js';
import {
  MOTIVO_NUOVO_NOLEGGIO_IN_VERIFICA, nuovoNoleggioInVerifica, scadenzaLinkPratica, STATO_SILENZIO, terminePagamentoPratica,
} from './termine-scelta.service.js';

const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-production';

/** Un client Prisma o una transazione: il piano legge solo attraverso questo. */
export type Db = Prisma.TransactionClient;

// ─── Giorni ───────────────────────────────────────────────────────────────
// Invariati dal giro di sempre: giorni di calendario nel fuso del processo
// (UTC sul server). Le scadenze vere (termine della scelta, termine per
// pagare, link) sono invece in ora di Roma e passano da termineRaggiunto.

export function startOfDay(d: Date): Date {
  const result = new Date(d);
  result.setHours(0, 0, 0, 0);
  return result;
}

export function diffDays(scadenza: Date, oggi: Date): number {
  const diffMs = startOfDay(scadenza).getTime() - startOfDay(oggi).getTime();
  return Math.round(diffMs / (24 * 60 * 60 * 1000));
}

// ─── Regole ───────────────────────────────────────────────────────────────

export interface SollecitoDef { tipo: string; emailKey: string; timelineKey: string; numero: number }
export interface EscalationDef { tipo: string; scriptKey: string; timelineKey: string }

export const SOLLECITO_DEFS: SollecitoDef[] = [
  { tipo: 'SOLLECITO_1', emailKey: 'email.sollecito_1', timelineKey: 'timeline.sollecito_email_1', numero: 1 },
  { tipo: 'SOLLECITO_2', emailKey: 'email.sollecito_2', timelineKey: 'timeline.sollecito_email_2', numero: 2 },
  { tipo: 'SOLLECITO_3', emailKey: 'email.sollecito_3', timelineKey: 'timeline.sollecito_email_3', numero: 3 },
  { tipo: 'SOLLECITO_4', emailKey: 'email.sollecito_4', timelineKey: 'timeline.sollecito_email_4', numero: 4 },
];

export const ESCALATION_DEFS: EscalationDef[] = [
  { tipo: 'T_50', scriptKey: 'script.t50', timelineKey: 'timeline.escalation_telefonica_1' },
  { tipo: 'T_40', scriptKey: 'script.t40', timelineKey: 'timeline.escalation_telefonica_2' },
  { tipo: 'T_35', scriptKey: 'script.t35', timelineKey: 'timeline.escalation_telefonica_3' },
];

export interface RegoleGiro {
  /** Giorni a scadenza → sollecito di quel giorno. */
  solleciti: Map<number, SollecitoDef>;
  /** Giorni a scadenza → escalation di quel giorno. */
  escalation: Map<number, EscalationDef>;
  /**
   * Soglia TEMPORANEA in giorni (timeline.deadline_decisione, portata a 20 in
   * produzione il 10/12/2026). Non e' la regola: la regola e' il termine
   * salvato sulla pratica. Resta come freno aggiuntivo e separato: il silenzio
   * richiede termine raggiunto E giorni a scadenza <= soglia. Con 30 non frena
   * mai (ogni termine e' al piu' T-30).
   */
  sogliaSilenzioGiorni: number;
  /** Primo invito al pagamento (T-26). */
  giorniInvito: number;
  /** Promemoria del pagamento (T-23). */
  giorniPromemoria: number;
}

export async function leggiRegoleGiro(): Promise<RegoleGiro> {
  const solleciti = new Map<number, SollecitoDef>();
  for (const def of SOLLECITO_DEFS) solleciti.set(await configService.getNumero(def.timelineKey), def);
  const escalation = new Map<number, EscalationDef>();
  for (const def of ESCALATION_DEFS) escalation.set(await configService.getNumero(def.timelineKey), def);
  return {
    solleciti,
    escalation,
    sogliaSilenzioGiorni: await configService.getNumero('timeline.deadline_decisione', 30),
    giorniInvito: await configService.getNumero('timeline.pagamento_riacquisto', 26),
    giorniPromemoria: await configService.getNumero('timeline.invito_pagamento_promemoria', 23),
  };
}

// ─── Il piano ─────────────────────────────────────────────────────────────

export type FaseGiro = 'SILENZIO' | 'INVITO_PAGAMENTO' | 'PROMEMORIA_PAGAMENTO' | 'SOLLECITO' | 'ESCALATION';

/** Il contatore del resoconto del giro vero a cui l'azione saltata appartiene. */
export type ContatoreSalto =
  | 'solleciti_skippati'
  | 'escalation_skippati'
  | 'silenzio_sospesi_termine_da_verificare'
  | 'silenzio_evitati_scelta_arrivata'
  | 'silenzio_sospesi_nuovo_noleggio'
  | 'inviti_pagamento_saltati'
  | 'inviti_pagamento_sospesi_esito_incerto'
  | 'inviti_pagamento_da_verificare';

export interface AzioneSaltata<P> {
  fase: FaseGiro;
  pratica: P;
  /** Il sollecito o l'escalation che sarebbe toccato (SOLLECITO_2, T_50...). */
  tipo?: string;
  motivo: string;
  /** null = informazione solo per l'anteprima, il giro vero non la conta. */
  contatore: ContatoreSalto | null;
}

const includeSenzaScelta = {
  cliente: true,
  agente_assegnato: true,
  decisioni: true,
  comunicazioni: { orderBy: { data_invio: 'desc' } },
} satisfies Prisma.Contratto_EOLInclude;

export type PraticaSenzaScelta = Prisma.Contratto_EOLGetPayload<{ include: typeof includeSenzaScelta }>;
export type PraticaRiacquisto = Prisma.Contratto_EOLGetPayload<{ include: { cliente: true } }>;

export interface Assegnatario { id: string; nome: string; email: string; ruolo: string }

/**
 * Piano di una sola pratica (Sprint 1D): l'anteprima di una modifica alle
 * scadenze chiede al piano che cosa farebbe il giro con la pratica com'e' e
 * con la modifica applicata. `ritocca` cambia i campi della pratica letta, in
 * memoria: nel database non si scrive niente.
 */
export interface FiltroPiano {
  id: string;
  ritocca?: <T extends object>(p: T) => T;
}

export interface PianoSenzaScelta {
  pratiche: PraticaSenzaScelta[];
  solleciti: { pratica: PraticaSenzaScelta; def: SollecitoDef; termine: TermineScelta; giorni: number }[];
  escalation: {
    pratica: PraticaSenzaScelta;
    def: EscalationDef;
    giorni: number;
    /** null: nessun agente, il giro vero registrerebbe un errore. */
    assegnatario: Assegnatario | null;
    /** La pratica passerebbe da COMUNICAZIONE_INVIATA a IN_ATTESA_DECISIONE. */
    cambiaStato: boolean;
  }[];
  silenzio: { pratica: PraticaSenzaScelta; termine: TermineScelta; giorni: number }[];
  saltate: AzioneSaltata<PraticaSenzaScelta>[];
}

export type StatoLink =
  | { valido: true; finoA: Date; /** il token salvato sulla pratica va gia' bene */ esistente: boolean }
  | { valido: false; motivo: string };

export interface PianoPagamenti {
  pratiche: PraticaRiacquisto[];
  invii: {
    pratica: PraticaRiacquisto;
    promemoria: boolean;
    giorni: number;
    terminePagamento: TermineScelta;
    /** Previsione all'istante di riferimento; il giro vero ricontrolla all'invio. */
    link: StatoLink;
  }[];
  saltate: AzioneSaltata<PraticaRiacquisto>[];
}

/**
 * Pratiche comunicate e ancora senza scelta: solleciti, escalation telefoniche
 * e silenzio. Stesse condizioni, nello stesso ordine, del giro di sempre.
 */
export async function pianificaPraticheSenzaScelta(
  oggi: Date, regole: RegoleGiro, db: Db, filtro?: FiltroPiano,
): Promise<PianoSenzaScelta> {
  const inizioGiornata = startOfDay(oggi);
  const lette = await db.contratto_EOL.findMany({
    where: { stato: { in: ['COMUNICAZIONE_INVIATA', 'IN_ATTESA_DECISIONE'] }, ...(filtro ? { id: filtro.id } : {}) },
    include: includeSenzaScelta,
  });
  const pratiche = filtro?.ritocca ? lette.map(p => filtro.ritocca!(p)) : lette;

  const piano: PianoSenzaScelta = { pratiche, solleciti: [], escalation: [], silenzio: [], saltate: [] };

  for (const pratica of pratiche) {
    if (!pratica.data_scadenza) continue;
    const giorni = diffDays(pratica.data_scadenza, oggi);
    const termine = termineDellaPratica(pratica);

    // --- Solleciti email ---
    const sollecito = regole.solleciti.get(giorni);
    if (sollecito) {
      const salta = (motivo: string) =>
        piano.saltate.push({ fase: 'SOLLECITO', pratica, tipo: sollecito.tipo, motivo, contatore: 'solleciti_skippati' });
      if (!termine || termineRaggiunto(termine, oggi)) {
        // Un sollecito ripete il termine: non si manda con un giorno incerto
        // ne' con uno gia' passato.
        salta(termine ? 'termine della scelta trascorso' : 'termine della scelta da verificare');
      } else if (pratica.cliente.opt_out_comunicazioni) {
        salta('opt-out del cliente');
      } else if (await db.comunicazione.findFirst({
        where: { contratto_eol_id: pratica.id, tipo: sollecito.tipo, data_invio: { gte: inizioGiornata } },
        select: { id: true },
      })) {
        salta('gia\' inviato oggi');
      } else {
        piano.solleciti.push({ pratica, def: sollecito, termine, giorni });
      }
    }

    // --- Escalation telefonica ---
    const escalation = regole.escalation.get(giorni);
    if (escalation) {
      if (await db.task_Escalation.findFirst({
        where: { contratto_eol_id: pratica.id, tipo: escalation.tipo },
        select: { id: true },
      })) {
        piano.saltate.push({ fase: 'ESCALATION', pratica, tipo: escalation.tipo, motivo: 'task gia\' esistente', contatore: 'escalation_skippati' });
      } else {
        piano.escalation.push({
          pratica,
          def: escalation,
          giorni,
          assegnatario: await assegnatarioEscalation(pratica, escalation.tipo, db),
          cambiaStato: pratica.stato === 'COMUNICAZIONE_INVIATA',
        });
      }
    }

    // --- Termine della scelta → silenzio ---
    // Solo a termine raggiunto (mezzanotte di Roma dopo l'ultimo giorno) e
    // solo se la pratica e' ancora senza scelta.
    if (!termine) {
      if (pratica.decisioni.length === 0) {
        piano.saltate.push({
          fase: 'SILENZIO', pratica, motivo: 'termine della scelta da verificare: niente silenzio automatico',
          contatore: 'silenzio_sospesi_termine_da_verificare',
        });
      }
    } else if (termineRaggiunto(termine, oggi) && pratica.stato !== STATO_SILENZIO) {
      if (pratica.decisioni.length > 0) {
        const scelte = [...new Set(pratica.decisioni.map(d => d.opzione_scelta))].join(', ');
        piano.saltate.push({ fase: 'SILENZIO', pratica, motivo: `scelta registrata (${scelte})`, contatore: null });
      } else if (nuovoNoleggioInVerifica(pratica)) {
        // Sprint 1E: il cliente ha dichiarato un nuovo noleggio e la firma non
        // e' ancora confermata. Prima della soglia, perche' il motivo resti
        // visibile anche nei giorni in cui la soglia sospenderebbe comunque.
        piano.saltate.push({
          fase: 'SILENZIO', pratica, motivo: MOTIVO_NUOVO_NOLEGGIO_IN_VERIFICA,
          contatore: 'silenzio_sospesi_nuovo_noleggio',
        });
      } else if (giorni > regole.sogliaSilenzioGiorni) {
        piano.saltate.push({
          fase: 'SILENZIO', pratica, contatore: null,
          motivo: `soglia temporanea: ${giorni} giorni a scadenza, il silenzio parte da ${regole.sogliaSilenzioGiorni}`,
        });
      } else if (await db.richiesta_Contatto.findFirst({
        // La stessa condizione dell'UPDATE di marcaSilenzioSeAncoraSenzaScelta
        where: { contratto_eol_id: pratica.id, origine: 'STEP_PRE_PAGAMENTO' },
        select: { id: true },
      })) {
        piano.saltate.push({
          fase: 'SILENZIO', pratica, motivo: 'richiesta di contatto prima del pagamento',
          contatore: 'silenzio_evitati_scelta_arrivata',
        });
      } else {
        piano.silenzio.push({ pratica, termine, giorni });
      }
    }
  }

  return piano;
}

// ─── Inviti al pagamento: a che punto e' la pratica ──────────────────────

/** Tipi di comunicazione dell'invito al pagamento e del suo promemoria. */
export const TIPI_INVITO_PAGAMENTO = ['INVITO_PAGAMENTO', 'INVITO_PAGAMENTO_PROMEMORIA'];

export interface TentativoInvito { tipo: string; esito_invio: string; data_invio: Date }

/**
 * A che punto sono gli inviti al pagamento di una pratica, letti dallo storico.
 * Unico punto di decisione per il giro notturno, la sua anteprima e
 * «Prossimi invii».
 *
 * Esiti delle comunicazioni (Sprint 2A):
 *  - INVIATO: accettato dal provider;
 *  - RIFIUTATO: rifiuto esplicito documentato (risposta 4xx/5xx del server
 *    di posta, 4xx di Resend): la mail non e' partita e si puo' riprovare;
 *  - INCERTO: eccezione, rete caduta, timeout, errore del server: la mail
 *    potrebbe essere arrivata;
 *  - ERRORE (e ogni altro valore): tentativo registrato prima che si
 *    distinguesse il rifiuto dal timeout; non si sa se e' arrivata.
 *
 * Regole: si passa al promemoria solo dopo un primo invito INVIATO. Un
 * tentativo che potrebbe essere arrivato (INCERTO o ERRORE storico) sospende
 * sia il reinvio sia il promemoria: decide il backoffice, dopo aver sentito il
 * cliente, con «Richiesta di pagamento» (un invio accettato sblocca il giro).
 * Solo i rifiuti documentati si riprovano in automatico.
 */
export type StatoInvitiPagamento =
  | { fase: 'PRIMO_INVITO'; rifiutati: number }
  | { fase: 'PROMEMORIA'; primoInvitoIl: Date }
  | { fase: 'COMPLETATO' }
  | {
      fase: 'SOSPESO';
      /** L'invio che resta fermo. */
      invio: 'INVITO' | 'PROMEMORIA';
      causa: 'ESITO_INCERTO' | 'ERRORE_DA_VERIFICARE';
      motivo: string;
    };

const giornoIt = (d: Date) => d.toLocaleDateString('it-IT', { timeZone: 'Europe/Rome', day: '2-digit', month: '2-digit', year: 'numeric' });

function sospensione(invio: 'INVITO' | 'PROMEMORIA', tentativi: TentativoInvito[]): StatoInvitiPagamento | null {
  const cosa = invio === 'INVITO' ? 'Primo invito al pagamento' : 'Promemoria di pagamento';
  const ultimo = (xs: TentativoInvito[]) => xs.reduce((a, b) => (b.data_invio > a.data_invio ? b : a));
  const incerti = tentativi.filter(t => t.esito_invio === 'INCERTO');
  if (incerti.length) {
    return {
      fase: 'SOSPESO', invio, causa: 'ESITO_INCERTO',
      motivo: `${cosa} con esito incerto il ${giornoIt(ultimo(incerti).data_invio)}: il servizio di posta non ha risposto e la mail potrebbe essere arrivata. `
        + 'Sospesi reinvio e promemoria: verifica con il cliente, poi «Richiesta di pagamento»',
    };
  }
  const storici = tentativi.filter(t => !['INVIATO', 'RIFIUTATO', 'INCERTO'].includes(t.esito_invio));
  if (storici.length) {
    return {
      fase: 'SOSPESO', invio, causa: 'ERRORE_DA_VERIFICARE',
      motivo: `${cosa} in errore il ${giornoIt(ultimo(storici).data_invio)}, senza causa registrata: non si sa se il servizio di posta l'ha rifiutato o se e' andato in timeout. `
        + 'Da verificare: sentito il cliente, «Richiesta di pagamento»',
    };
  }
  return null;
}

export function statoInvitiPagamento(storico: TentativoInvito[]): StatoInvitiPagamento {
  const inviti = storico.filter(c => c.tipo === 'INVITO_PAGAMENTO');
  const promemoria = storico.filter(c => c.tipo === 'INVITO_PAGAMENTO_PROMEMORIA');
  const invitiAccettati = inviti.filter(c => c.esito_invio === 'INVIATO');
  if (invitiAccettati.length === 0) {
    return sospensione('INVITO', inviti)
      ?? { fase: 'PRIMO_INVITO', rifiutati: inviti.filter(c => c.esito_invio === 'RIFIUTATO').length };
  }
  if (promemoria.some(c => c.esito_invio === 'INVIATO')) return { fase: 'COMPLETATO' };
  return sospensione('PROMEMORIA', promemoria) ?? {
    fase: 'PROMEMORIA',
    primoInvitoIl: invitiAccettati.reduce((a, b) => (b.data_invio > a.data_invio ? b : a)).data_invio,
  };
}

/** Lo storico che serve a statoInvitiPagamento, per una pratica. */
export async function leggiTentativiInvito(db: Db, contrattoId: string): Promise<TentativoInvito[]> {
  return db.comunicazione.findMany({
    where: { contratto_eol_id: contrattoId, tipo: { in: TIPI_INVITO_PAGAMENTO } },
    select: { tipo: true, esito_invio: true, data_invio: true },
  });
}

/**
 * Riacquisti: primo invito al pagamento (dal T-26) e promemoria (dal T-23),
 * con il controllo dello Sprint 1B uguale per entrambi.
 */
export async function pianificaPagamenti(
  oggi: Date, regole: RegoleGiro, db: Db, filtro?: FiltroPiano,
): Promise<PianoPagamenti> {
  const inizioGiornata = startOfDay(oggi);
  // DECISIONE_RIACQUISTO_IN_CORSO lo imposta il flusso cliente; quando la
  // decisione la registra il backoffice lo stato resta DECISIONE_RIACQUISTO.
  const lette = await db.contratto_EOL.findMany({
    where: { stato: { in: ['DECISIONE_RIACQUISTO', 'DECISIONE_RIACQUISTO_IN_CORSO'] }, ...(filtro ? { id: filtro.id } : {}) },
    include: { cliente: true },
  });
  const pratiche = filtro?.ritocca ? lette.map(p => filtro.ritocca!(p)) : lette;

  const piano: PianoPagamenti = { pratiche, invii: [], saltate: [] };

  for (const pratica of pratiche) {
    if (!pratica.data_scadenza) continue;
    const giorni = diffDays(pratica.data_scadenza, oggi);
    if (giorni > regole.giorniInvito) continue;

    // Quale invio toccherebbe oggi: il primo invito (dal T-26) oppure il
    // promemoria (dal T-23), mai lo stesso giorno del primo invito accettato.
    const stato = statoInvitiPagamento(await leggiTentativiInvito(db, pratica.id));
    if (stato.fase === 'COMPLETATO') continue;
    const promemoria = stato.fase === 'PROMEMORIA' || (stato.fase === 'SOSPESO' && stato.invio === 'PROMEMORIA');
    // Il promemoria (o la sua sospensione) conta solo dal T-23
    if (promemoria && giorni > regole.giorniPromemoria) continue;
    if (stato.fase === 'PROMEMORIA' && stato.primoInvitoIl >= inizioGiornata) continue;
    const fase: FaseGiro = promemoria ? 'PROMEMORIA_PAGAMENTO' : 'INVITO_PAGAMENTO';

    const motivo = await motivoPerNonInvitare(pratica, oggi, db);
    if (motivo) {
      piano.saltate.push({ fase, pratica, motivo, contatore: 'inviti_pagamento_saltati' });
      continue;
    }
    // Termine, bonifico e pagamento vengono prima: se non si manderebbe
    // comunque nulla, la sospensione non e' il motivo.
    if (stato.fase === 'SOSPESO') {
      piano.saltate.push({
        fase, pratica, motivo: stato.motivo,
        contatore: stato.causa === 'ESITO_INCERTO' ? 'inviti_pagamento_sospesi_esito_incerto' : 'inviti_pagamento_da_verificare',
      });
      continue;
    }

    piano.invii.push({
      pratica,
      promemoria,
      giorni,
      terminePagamento: (await terminePagamentoPratica(pratica))!,
      link: await statoLinkCliente(pratica, oggi),
    });
  }

  return piano;
}

/**
 * Perche' l'invito (o il promemoria) al pagamento non va spedito, o null se va
 * spedito. Stesso controllo per il primo invito e per il promemoria:
 *  - l'ultimo giorno utile per pagare e' trascorso (ora di Roma): il termine e'
 *    quello dello Sprint 1A, lo stesso scritto nella mail e a cui arriva il link,
 *    o la deroga del backoffice se c'e' (Sprint 1D);
 *  - il cliente ha gia' dichiarato un bonifico, in attesa di verifica;
 *  - il pagamento risulta completato.
 */
export async function motivoPerNonInvitare(
  pratica: { id: string; data_scadenza: Date | null; deroga_termine_pagamento_giorno: string | null },
  ora: Date,
  db: Db,
): Promise<string | null> {
  const termine = await terminePagamentoPratica(pratica);
  if (!termine) return 'la pratica non ha una data di scadenza';
  if (termineRaggiunto(termine, ora)) {
    return `termine per pagare trascorso (ultimo giorno ${formatGiornoIt(termine.ultimoGiorno)})`;
  }
  const pagamento = await db.pagamento.findFirst({
    where: {
      contratto_eol_id: pratica.id,
      OR: [{ stato: 'COMPLETATO' }, { stato: 'DICHIARATO', metodo: 'BONIFICO' }],
    },
    orderBy: { stato: 'asc' }, // COMPLETATO prima di DICHIARATO
    select: { stato: true },
  });
  if (pagamento?.stato === 'COMPLETATO') return 'pagamento completato';
  if (pagamento) return 'bonifico dichiarato, in attesa di verifica';
  return null;
}

// ─── Link del cliente ─────────────────────────────────────────────────────

type PraticaConLink = {
  id: string;
  data_scadenza: Date | null;
  token_accesso_cliente: string | null;
  termine_scelta_giorno: string | null;
  termine_scelta_fonte: string | null;
  deroga_termine_scelta_giorno: string | null;
  deroga_termine_pagamento_giorno: string | null;
};

/**
 * Fin quando puo' valere un link alla pratica (secondi interi, come l'exp del
 * JWT): il piu' tardi fra fine del giorno di scelta e fine dell'ultimo giorno
 * per pagare, ora di Roma. null senza data di scadenza.
 */
export async function scadenzaLinkSecondi(pratica: PraticaConLink): Promise<number | null> {
  if (!pratica.data_scadenza) return null;
  const fine = await scadenzaLinkPratica(
    new Date(pratica.data_scadenza), termineDellaPratica(pratica), pratica.deroga_termine_pagamento_giorno,
  );
  return Math.floor(fine.getTime() / 1000);
}

/**
 * Il token salvato sulla pratica si puo' riusare: e' di questa pratica e dura
 * almeno quanto deve. Solo verifica, nessuna firma.
 */
export function tokenSalvatoRiusabile(pratica: PraticaConLink, expAtteso: number, ora: Date): boolean {
  if (!pratica.token_accesso_cliente) return false;
  try {
    const salvato = jwt.verify(pratica.token_accesso_cliente, JWT_SECRET, {
      clockTimestamp: Math.floor(ora.getTime() / 1000),
    }) as { contratto_eol_id?: string; exp?: number };
    return salvato.contratto_eol_id === pratica.id && (salvato.exp ?? 0) >= expAtteso;
  } catch {
    return false;
  }
}

/** Previsione del link all'istante `ora`, senza generare nulla. */
export async function statoLinkCliente(pratica: PraticaConLink, ora: Date): Promise<StatoLink> {
  const exp = await scadenzaLinkSecondi(pratica);
  if (exp === null) return { valido: false, motivo: 'la pratica non ha una data di scadenza' };
  if (exp * 1000 <= ora.getTime()) {
    return { valido: false, motivo: `la finestra del link e' chiusa (fino a ${new Date(exp * 1000).toISOString()})` };
  }
  return { valido: true, finoA: new Date(exp * 1000), esistente: tokenSalvatoRiusabile(pratica, exp, ora) };
}

// ─── Escalation ───────────────────────────────────────────────────────────

/**
 * A chi andrebbe il task: all'agente della pratica; al T-35 con monte canoni
 * da 5.000 euro in su, al capo area se ce n'e' uno attivo.
 */
export async function assegnatarioEscalation(
  pratica: { monte_canoni: unknown; agente_assegnato_id: string | null; agente_assegnato: { nome: string; cognome: string; email: string; ruolo: string } | null },
  tipo: string,
  db: Db,
): Promise<Assegnatario | null> {
  if (tipo === 'T_35' && Number(pratica.monte_canoni) >= 5000) {
    const capoArea = await db.utente_NSM.findFirst({ where: { ruolo: 'CAPO_AREA', attivo: true } });
    if (capoArea) {
      return { id: capoArea.id, nome: `${capoArea.nome} ${capoArea.cognome}`, email: capoArea.email, ruolo: capoArea.ruolo };
    }
  }
  if (!pratica.agente_assegnato_id) return null;
  const a = pratica.agente_assegnato;
  return {
    id: pratica.agente_assegnato_id,
    nome: a ? `${a.nome} ${a.cognome}` : 'N/D',
    email: a?.email || '',
    ruolo: a?.ruolo ?? '',
  };
}
