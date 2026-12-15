// Il termine della scelta applicato alle richieste del cliente e alla
// marcatura del silenzio (Sprint 1A).
//
// Una scelta e la marcatura del silenzio non devono poter vincere entrambe.
// Tutte e due passano dal lucchetto sulla riga della pratica:
//  - la scelta apre una transazione, blocca la riga (SELECT ... FOR UPDATE),
//    ricontrolla termine e stato e scrive decisione e nuovo stato insieme;
//  - il silenzio e' un UPDATE condizionato allo stato "ancora senza scelta".
// Se arriva prima la scelta, l'UPDATE del silenzio aspetta il lucchetto e poi
// non trova piu' la pratica nello stato richiesto. Se arriva prima il
// silenzio, la scelta trova la pratica in SILENZIO e viene rifiutata.

import type { NextFunction, Response } from 'express';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/db.js';
import { termineDaGiornoComunicato, termineRaggiunto, type TermineScelta } from '../lib/scadenze-eol.js';
import {
  FONTE_TERMINE, TIPI_CON_TERMINE, formatGiornoIt, scadenzaLinkCliente, termineDellaPratica, ultimoGiornoPagamento,
} from '../lib/termine-scelta.js';
import type { ClienteAuthenticatedRequest } from '../middleware/cliente.middleware.js';

/**
 * Giorni prima della scadenza entro cui il cliente deve pagare
 * (timeline.termine_accredito_bonifico): la stessa chiave che scrive la data
 * nella mail di invito al pagamento.
 */
export async function giorniTerminePagamento(): Promise<number> {
  const { getNumero } = await import('./config.service.js');
  return getNumero('timeline.termine_accredito_bonifico', 21);
}

/**
 * La scadenza di un link cliente emesso adesso, con il termine di pagamento in
 * vigore. `derogaPagamento` e' obbligatorio anche quando e' null: chi emette
 * un link deve dire se la pratica ha una deroga al termine di pagamento.
 */
export async function scadenzaLinkPratica(
  dataScadenza: Date,
  termine: TermineScelta | null,
  derogaPagamento: string | null,
): Promise<Date> {
  return scadenzaLinkCliente(dataScadenza, termine, await giorniTerminePagamento(), derogaPagamento);
}

/** I campi da cui si ricava il termine per pagare. */
export interface CampiPagamento {
  data_scadenza: Date | null;
  deroga_termine_pagamento_giorno: string | null;
}

/** L'ultimo giorno per pagare calcolato dalla regola, senza deroghe. null senza scadenza. */
export async function ultimoGiornoPagamentoCalcolato(dataScadenza: Date | null): Promise<string | null> {
  if (!dataScadenza) return null;
  return ultimoGiornoPagamento(new Date(dataScadenza), await giorniTerminePagamento());
}

/**
 * Il termine per pagare (Sprint 1B): ultimo giorno = scadenza meno
 * timeline.termine_accredito_bonifico, valido fino a fine giornata ora di Roma;
 * con una deroga del backoffice (Sprint 1D) vale il giorno della deroga.
 * E' lo stesso giorno scritto nella mail di invito ("Termine per il
 * pagamento"), quello a cui arriva il link (scadenzaLinkPratica) e quello oltre
 * il quale l'area cliente non apre piu' un pagamento online.
 * null solo senza scadenza e senza deroga.
 */
export async function terminePagamentoPratica(p: CampiPagamento): Promise<TermineScelta | null> {
  const giorno = p.deroga_termine_pagamento_giorno || await ultimoGiornoPagamentoCalcolato(p.data_scadenza);
  return giorno ? termineDaGiornoComunicato(giorno) : null;
}

export const STATO_SILENZIO = 'SILENZIO_PERDITA_DEFINITIVA';
/** Gli stati in cui la pratica e' comunicata e ancora senza scelta. */
export const STATI_SENZA_SCELTA = ['COMUNICAZIONE_INVIATA', 'IN_ATTESA_DECISIONE'];

// ─── Nuovo noleggio dichiarato, firma da verificare (Sprint 1E) ───────────
//
// Il cliente dichiara dall'area riservata che attivera' un nuovo noleggio
// (nuovo_noleggio_richiesto_il, scritto una volta sola). Non e' una scelta:
// niente Decisione_Cliente, niente cambio di stato. La verifica la chiude il
// backoffice confermando la firma (nuovo_noleggio_spedito_il), oppure
// registrando una decisione, che porta la pratica fuori dagli stati senza
// scelta. "Revoca lo sconto" toglie la conferma: la dichiarazione torna da
// verificare. Finche' la verifica e' in corso il giro non marca il silenzio.
// La dichiarazione, da sola, non tocca scadenze, firme o stati.

export const MOTIVO_NUOVO_NOLEGGIO_IN_VERIFICA = 'Nuovo noleggio dichiarato, verifica in corso';

/** Stati in cui una dichiarazione non ha piu' nulla da verificare: pratica conclusa o gia' persa. */
export const STATI_CONCLUSI_NUOVO_NOLEGGIO = ['RIACQUISTO_PAGATO', STATO_SILENZIO, 'CHIUSA', 'FLEX_ATTIVO'];

export function nuovoNoleggioInVerifica(p: {
  nuovo_noleggio_richiesto_il: Date | null;
  nuovo_noleggio_spedito_il: Date | null;
}): boolean {
  return p.nuovo_noleggio_richiesto_il != null && p.nuovo_noleggio_spedito_il == null;
}

/**
 * Pratiche con una dichiarazione di nuovo noleggio ancora da verificare. Stessa
 * condizione per lista pratiche e dashboard; il giro la applica alle sole
 * pratiche senza scelta, le uniche che potrebbe mettere in silenzio.
 */
export function whereNuovoNoleggioDaVerificare(): Prisma.Contratto_EOLWhereInput {
  return {
    nuovo_noleggio_richiesto_il: { not: null },
    nuovo_noleggio_spedito_il: null,
    stato: { notIn: STATI_CONCLUSI_NUOVO_NOLEGGIO },
  };
}
const RECAPITO = 'Per assistenza contatta Noleggio Su Misura allo 011 4557949.';

export type MotivoRifiuto = 'TERMINE_SCELTA_SCADUTO' | 'PRATICA_IN_SILENZIO' | 'DECISIONE_GIA_REGISTRATA';

export class SceltaRifiutata extends Error {
  constructor(public codice: MotivoRifiuto, messaggio: string) {
    super(messaggio);
  }
}

interface PraticaPerTermine {
  id: string;
  stato: string;
  termine_scelta_giorno: string | null;
  termine_scelta_fonte: string | null;
  deroga_termine_scelta_giorno: string | null;
  decisioni: { opzione_scelta: string }[];
  richieste_contatto: { created_at: Date }[];
}

const selezionePerTermine = {
  id: true,
  stato: true,
  termine_scelta_giorno: true,
  termine_scelta_fonte: true,
  deroga_termine_scelta_giorno: true,
  decisioni: { select: { opzione_scelta: true } },
  // "Contattatemi prima di pagare" nel flusso di riacquisto: la scelta di
  // acquistare c'e' gia', manca solo la telefonata.
  richieste_contatto: { where: { origine: 'STEP_PRE_PAGAMENTO' }, select: { created_at: true } },
} satisfies Prisma.Contratto_EOLSelect;

export interface OpzioniTermine {
  /**
   * Flusso di riacquisto: chi ha gia' scelto di acquistare (decisione
   * registrata, anche dal backoffice, o richiesta di contatto prima del
   * pagamento fatta entro il termine) sta completando quella scelta, non ne
   * fa una nuova, e il termine non lo ferma.
   */
  riacquistoGiaAvviato?: boolean;
}

function riacquistoAvviatoEntro(p: PraticaPerTermine, termine: TermineScelta): boolean {
  if (p.stato === 'DECISIONE_RIACQUISTO') return true;
  if (p.decisioni.some(d => d.opzione_scelta === 'RIACQUISTO')) return true;
  return p.richieste_contatto.some(r => r.created_at.getTime() < termine.chiusuraEsclusiva.getTime());
}

function messaggioTermine(giorno: string): string {
  return `Il termine per comunicare la scelta era il ${formatGiornoIt(giorno)} e non è più possibile registrarla online. ${RECAPITO}`;
}

/**
 * Controlla il termine su una pratica gia' letta. Lancia SceltaRifiutata se la
 * scelta non e' piu' ammessa adesso.
 *
 * Un termine sconosciuto (pratica storica non ancora verificata) non blocca il
 * cliente: la nostra incertezza non deve togliergli la scelta. Lo ferma
 * comunque la scadenza scritta nel suo link.
 */
export function controllaTermine(p: PraticaPerTermine, ora: Date, opts: OpzioniTermine = {}): void {
  const termine = termineDellaPratica(p);
  if (!termine || !termineRaggiunto(termine, ora)) return;
  if (opts.riacquistoGiaAvviato && riacquistoAvviatoEntro(p, termine)) return;
  throw new SceltaRifiutata('TERMINE_SCELTA_SCADUTO', messaggioTermine(termine.ultimoGiorno));
}

/** Risposta HTTP per una scelta rifiutata. */
export function rispondiRifiuto(res: Response, err: SceltaRifiutata): void {
  const status = err.codice === 'DECISIONE_GIA_REGISTRATA' ? 409 : 403;
  res.status(status).json({ codice: err.codice, errore: err.message });
}

/**
 * Middleware per le rotte con cui il cliente avvia o conferma una scelta.
 * Va dopo verifyClienteToken. Il controllo definitivo, sotto lucchetto, lo
 * rifa' registraSceltaEntroTermine al momento della scrittura.
 */
export function richiediTermineAperto(opts: OpzioniTermine = {}) {
  return async (req: ClienteAuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const p = req.contrattoEolId
        ? await prisma.contratto_EOL.findUnique({ where: { id: req.contrattoEolId }, select: selezionePerTermine })
        : null;
      if (!p) {
        res.status(404).json({ errore: 'Contratto non trovato' });
        return;
      }
      controllaTermine(p, new Date(), opts);
      next();
    } catch (err) {
      if (err instanceof SceltaRifiutata) {
        rispondiRifiuto(res, err);
        return;
      }
      next(err);
    }
  };
}

export interface OpzioniRegistrazione extends OpzioniTermine {
  /** Il riacquisto storicamente ammette una seconda decisione (pagamento dopo inserimento manuale). */
  ammettiDecisioneEsistente?: boolean;
}

/**
 * Registra una scelta del cliente solo se e' ancora ammessa, con la riga della
 * pratica bloccata per tutta la scrittura.
 *
 * `scrivi` deve creare la decisione E aggiornare lo stato della pratica dentro
 * `tx`: e' il nuovo stato, scritto sotto lucchetto, che impedisce al silenzio
 * di passare dopo.
 */
export async function registraSceltaEntroTermine<T>(
  contrattoId: string,
  opts: OpzioniRegistrazione,
  scrivi: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "Contratto_EOL" WHERE "id" = ${contrattoId} FOR UPDATE`;
    const p = await tx.contratto_EOL.findUniqueOrThrow({ where: { id: contrattoId }, select: selezionePerTermine });

    if (p.stato === STATO_SILENZIO) {
      throw new SceltaRifiutata(
        'PRATICA_IN_SILENZIO',
        `Non è più possibile registrare la scelta online: il termine è trascorso senza una scelta. ${RECAPITO}`,
      );
    }
    controllaTermine(p, new Date(), opts);
    if (!opts.ammettiDecisioneEsistente && p.decisioni.length > 0) {
      throw new SceltaRifiutata('DECISIONE_GIA_REGISTRATA', 'Decisione già registrata per questa pratica');
    }
    return scrivi(tx);
  });
}

/**
 * Marca il silenzio solo se la pratica e' ancora senza scelta, in un'unica
 * istruzione condizionata. Restituisce false se nel frattempo e' arrivata una
 * scelta, una dichiarazione di nuovo noleggio da verificare (Sprint 1E) o la
 * pratica e' cambiata: in quel caso non si fa nient'altro.
 *
 * `giornoTermine` e' il termine su cui il giro ha deciso. Se nel frattempo il
 * backoffice ha impostato o tolto una deroga (Sprint 1D) e il termine che vale
 * e' cambiato, l'UPDATE non trova la riga: il salvataggio della deroga blocca
 * la riga, e l'UPDATE rivaluta la condizione sulla versione aggiornata.
 */
export async function marcaSilenzioSeAncoraSenzaScelta(contrattoId: string, giornoTermine: string): Promise<boolean> {
  // Una sola istruzione SQL, scritta a mano: tutte le condizioni stanno nel
  // WHERE dello stesso UPDATE. Se una scelta tiene il lucchetto sulla riga,
  // l'UPDATE la aspetta e poi rivaluta lo stato sulla versione aggiornata.
  const count = await prisma.$executeRaw`
    UPDATE "Contratto_EOL" AS c
       SET "stato" = ${STATO_SILENZIO}, "updated_at" = NOW()
     WHERE c."id" = ${contrattoId}
       AND c."stato" IN ('COMUNICAZIONE_INVIATA', 'IN_ATTESA_DECISIONE')
       AND COALESCE(c."deroga_termine_scelta_giorno", c."termine_scelta_giorno") = ${giornoTermine}
       AND NOT EXISTS (SELECT 1 FROM "Decisione_Cliente" d WHERE d."contratto_eol_id" = c."id")
       AND NOT EXISTS (
         SELECT 1 FROM "Richiesta_Contatto" r
          WHERE r."contratto_eol_id" = c."id" AND r."origine" = 'STEP_PRE_PAGAMENTO'
       )
       -- Sprint 1E: una dichiarazione di nuovo noleggio arrivata dopo il piano
       -- ferma il silenzio (stessa condizione di nuovoNoleggioInVerifica).
       AND (c."nuovo_noleggio_richiesto_il" IS NULL OR c."nuovo_noleggio_spedito_il" IS NOT NULL)`;
  return count === 1;
}

/**
 * Pratiche che il backoffice deve verificare: gia' comunicate, ancora senza
 * scelta, e senza un termine confermato (evidenza mancante o in conflitto, o
 * ricostruzione non ancora eseguita). Per loro lo scheduler non marca il
 * silenzio. Stessa condizione per lista pratiche e dashboard.
 */
export function whereTermineDaVerificare(): Prisma.Contratto_EOLWhereInput {
  return {
    stato: { in: STATI_SENZA_SCELTA },
    decisioni: { none: {} },
    // Con una deroga il termine che vale e' deciso: niente da verificare.
    deroga_termine_scelta_giorno: null,
    OR: [
      { termine_scelta_fonte: FONTE_TERMINE.DA_VERIFICARE },
      { termine_scelta_fonte: null },
      { termine_scelta_giorno: null },
    ],
    comunicazioni: { some: { tipo: { in: TIPI_CON_TERMINE }, esito_invio: 'INVIATO' } },
  };
}

/** Il termine come lo vede il backoffice nella scheda pratica. */
export function terminePerBackoffice(
  p: {
    stato: string;
    termine_scelta_giorno: string | null;
    termine_scelta_fonte: string | null;
    termine_scelta_nota: string | null;
    termine_scelta_fissato_il: Date | null;
    deroga_termine_scelta_giorno: string | null;
  },
  comunicata: boolean,
  ora: Date,
) {
  const termine = termineDellaPratica(p);
  return {
    // Il giorno che vale (deroga o comunicato); il comunicato resta a parte.
    giorno: termine?.ultimoGiorno ?? p.termine_scelta_giorno,
    giorno_comunicato: p.termine_scelta_giorno,
    deroga: p.deroga_termine_scelta_giorno,
    fonte: p.termine_scelta_fonte,
    nota: p.termine_scelta_nota,
    fissato_il: p.termine_scelta_fissato_il?.toISOString() ?? null,
    chiusura: termine?.chiusuraEsclusiva.toISOString() ?? null,
    scaduto: termine ? termineRaggiunto(termine, ora) : false,
    // Comunicata e senza termine confermato: lo scheduler non la mette in
    // silenzio finche' qualcuno non conferma il giorno.
    da_verificare: comunicata && !termine,
  };
}

// ─── Ricostruzione dei termini storici ──────────────────────────────────

export interface RigaRicostruzione {
  id: string;
  contratto_nsm_id: string;
  ambiente: string;
  stato: string;
  giorno: string | null;
  fonte: string;
  nota: string;
  /** Il link salvato scade prima della fine del giorno di scelta: candidato alla riemissione. */
  link_troppo_corto: boolean;
  link_scade: string | null;
  /** In SILENZIO ma il termine comunicato non era ancora trascorso: da riesaminare a mano. */
  silenzio_prima_del_termine: boolean;
}

export interface ReportRicostruzione {
  applicato: boolean;
  esaminate: number;
  storiche: number;
  da_verificare: number;
  righe: RigaRicostruzione[];
}

/**
 * Fissa il termine delle pratiche gia' comunicate che non ne hanno uno,
 * leggendolo nelle comunicazioni davvero inviate. Non tocca mai un termine
 * gia' presente (di qualunque fonte) e non ricalcola nulla in T-30.
 *
 * Senza `applica` non scrive: restituisce solo cosa farebbe.
 */
export async function ricostruisciTerminiStorici(opts: {
  applica: boolean;
  ora?: Date;
  ambiente?: 'TEST' | 'LIVE';
}): Promise<ReportRicostruzione> {
  const { ricostruisciTermineStorico } = await import('../lib/termine-scelta.js');
  const { registraEvento } = await import('./audit.service.js');
  const jwt = (await import('jsonwebtoken')).default;
  const ora = opts.ora ?? new Date();

  const pratiche = await prisma.contratto_EOL.findMany({
    where: {
      ...(opts.ambiente ? { ambiente: opts.ambiente } : {}),
      termine_scelta_fonte: null,
      comunicazioni: { some: { tipo: { in: TIPI_CON_TERMINE }, esito_invio: 'INVIATO' } },
    },
    select: {
      id: true, contratto_nsm_id: true, ambiente: true, stato: true, data_scadenza: true,
      token_accesso_cliente: true, deroga_termine_scelta_giorno: true, deroga_termine_pagamento_giorno: true,
      comunicazioni: {
        where: { tipo: { in: TIPI_CON_TERMINE } },
        select: { id: true, tipo: true, canale: true, esito_invio: true, data_invio: true, corpo_html: true },
      },
    },
    orderBy: { data_scadenza: 'asc' },
  });

  const giorniPagamento = await giorniTerminePagamento();
  const report: ReportRicostruzione = { applicato: opts.applica, esaminate: pratiche.length, storiche: 0, da_verificare: 0, righe: [] };

  for (const p of pratiche) {
    const esito = ricostruisciTermineStorico(p.comunicazioni, p.data_scadenza);
    if (!esito) continue;
    if (esito.fonte === FONTE_TERMINE.STORICA) report.storiche++; else report.da_verificare++;

    const termine = esito.fonte === FONTE_TERMINE.STORICA && esito.giorno
      ? termineDellaPratica({
        termine_scelta_giorno: esito.giorno, termine_scelta_fonte: esito.fonte,
        deroga_termine_scelta_giorno: p.deroga_termine_scelta_giorno,
      })
      : null;
    const decodificato = p.token_accesso_cliente ? jwt.decode(p.token_accesso_cliente) : null;
    const expLink = decodificato && typeof decodificato === 'object' && typeof decodificato.exp === 'number'
      ? new Date(decodificato.exp * 1000) : null;
    const serve = termine && p.data_scadenza
      ? scadenzaLinkCliente(p.data_scadenza, termine, giorniPagamento, p.deroga_termine_pagamento_giorno)
      : null;

    report.righe.push({
      id: p.id,
      contratto_nsm_id: p.contratto_nsm_id,
      ambiente: p.ambiente,
      stato: p.stato,
      giorno: esito.giorno,
      fonte: esito.fonte,
      nota: esito.nota,
      link_troppo_corto: !!(serve && expLink && expLink.getTime() < serve.getTime() && serve.getTime() > ora.getTime()),
      link_scade: expLink?.toISOString() ?? null,
      silenzio_prima_del_termine: p.stato === STATO_SILENZIO && !!termine && !termineRaggiunto(termine, ora),
    });

    if (opts.applica) {
      // Condizionato: se nel frattempo un invio o il backoffice hanno fissato
      // il termine, quello resta.
      const { count } = await prisma.contratto_EOL.updateMany({
        where: { id: p.id, termine_scelta_fonte: null },
        data: {
          termine_scelta_giorno: esito.giorno,
          termine_scelta_fonte: esito.fonte,
          termine_scelta_nota: esito.nota,
          termine_scelta_fissato_il: new Date(),
        },
      });
      if (count === 1) {
        await registraEvento(p.id, 'SISTEMA', 'RICOSTRUZIONE_TERMINI', 'TERMINE_SCELTA_RICOSTRUITO', {
          giorno: esito.giorno, fonte: esito.fonte, nota: esito.nota,
        });
      }
    }
  }

  return report;
}
