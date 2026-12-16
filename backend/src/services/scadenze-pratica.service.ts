/**
 * Scadenze di una pratica e deroghe del backoffice (Sprint 1D).
 *
 * Una sola sezione della scheda pratica, cinque azioni distinte:
 *  - DEROGA / REVOCA: un giorno diverso dalla regola, per questa sola pratica,
 *    per il termine di scelta, il termine di pagamento o la data limite dello
 *    sconto per nuovo noleggio. Il valore della regola resta salvato accanto.
 *  - CONFERMA_TERMINE: il comando "Conferma/Correggi termine" dello Sprint 1A,
 *    che registra il giorno davvero COMUNICATO (pratiche storiche).
 *  - RETTIFICA_SCADENZA: la scadenza Grenke era sbagliata. Sposta le date che
 *    ne derivano, non il termine di scelta gia' comunicato.
 *  - RIEMISSIONE_LINK: un link cliente nuovo che arrivi fino alla finestra
 *    effettiva. Restituisce il link, non lo spedisce.
 *
 * Ogni azione si guarda prima in anteprima (sola lettura, transazione READ
 * ONLY) e poi si salva con una motivazione. Il salvataggio controlla che la
 * pratica sia ancora quella dell'anteprima, scrive una riga di storia e un
 * evento di audit nella stessa transazione, e non fa nient'altro: non spedisce
 * messaggi, non cambia lo stato della pratica, non tocca scelte e pagamenti.
 *
 * I valori effettivi (deroga ?? regola) non sono calcolati qui per l'uso
 * corrente: li calcolano termineDellaPratica, terminePagamentoPratica,
 * scadenzaLinkPratica e dataLimiteScontoPratica, che leggono le colonne di
 * deroga e sono gli stessi usati da area cliente, email e scheduler. Questo
 * modulo li raccoglie per mostrarli, prima e dopo una modifica.
 */
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/db.js';
import { giornoRoma, termineDaGiornoComunicato, termineRaggiunto, type TermineScelta } from '../lib/scadenze-eol.js';
import {
  FONTE_TERMINE, TIPI_CON_TERMINE, formatGiornoIt, giorniTerminePagamentoNelTesto, giorniTermineNelTesto,
  termineComunicato, termineDellaPratica,
} from '../lib/termine-scelta.js';
import * as configService from './config.service.js';
import { registraEventoInTransazione, type AzioneAudit } from './audit.service.js';
import { chiusuraLimiteSconto, dataLimiteScontoPratica } from './pricing.service.js';
import {
  nuovoNoleggioInVerifica, STATI_SENZA_SCELTA, STATO_SILENZIO, terminePagamentoPratica, ultimoGiornoPagamentoCalcolato,
} from './termine-scelta.service.js';
import {
  leggiRegoleGiro, pianificaPagamenti, pianificaPraticheSenzaScelta, scadenzaLinkSecondi, tokenSalvatoRiusabile,
  type Db, type FiltroPiano,
} from './scheduler-piano.service.js';

const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-production';

export const RUOLI_SCADENZE = ['BACKOFFICE_INTERNO', 'ADMIN'];

// ─── Richieste ────────────────────────────────────────────────────────────

export const VOCI_DEROGA = ['TERMINE_SCELTA', 'TERMINE_PAGAMENTO', 'LIMITE_SCONTO_NUOVO_NOLEGGIO'] as const;
export type VoceDeroga = (typeof VOCI_DEROGA)[number];

const COLONNA_DEROGA = {
  TERMINE_SCELTA: 'deroga_termine_scelta_giorno',
  TERMINE_PAGAMENTO: 'deroga_termine_pagamento_giorno',
  LIMITE_SCONTO_NUOVO_NOLEGGIO: 'deroga_limite_sconto_giorno',
} as const satisfies Record<VoceDeroga, string>;

const ETICHETTA: Record<string, string> = {
  TERMINE_SCELTA: 'Termine per la scelta',
  TERMINE_PAGAMENTO: 'Termine per il pagamento',
  LIMITE_SCONTO_NUOVO_NOLEGGIO: 'Data limite sconto nuovo noleggio',
  SCADENZA_GRENKE: 'Scadenza Grenke',
  TERMINE_SCELTA_COMUNICATO: 'Termine di scelta comunicato',
  LINK_CLIENTE: 'Link del cliente',
};

export type RichiestaModifica =
  | { azione: 'DEROGA'; voce: VoceDeroga; giorno: string }
  | { azione: 'REVOCA'; voce: VoceDeroga }
  | { azione: 'RETTIFICA_SCADENZA'; giorno: string }
  | { azione: 'CONFERMA_TERMINE'; giorno: string }
  | { azione: 'RIEMISSIONE_LINK' };

/** Un errore da restituire a chi chiama, con il suo codice HTTP. */
export class ModificaRifiutata extends Error {
  constructor(public status: 400 | 404 | 409, messaggio: string) {
    super(messaggio);
  }
}

function giornoValido(giorno: unknown): giorno is string {
  if (typeof giorno !== 'string') return false;
  try {
    termineDaGiornoComunicato(giorno);
  } catch {
    return false;
  }
  return giorno >= '2020-01-01' && giorno <= '2100-12-31';
}

/** Legge e valida la forma della richiesta (non la confronta con la pratica). */
export function leggiRichiesta(body: unknown): RichiestaModifica {
  const b = (body ?? {}) as Record<string, unknown>;
  const voce = b.voce as VoceDeroga;
  const serveGiorno = () => {
    if (!giornoValido(b.giorno)) throw new ModificaRifiutata(400, 'Giorno non valido: formato AAAA-MM-GG');
    return b.giorno as string;
  };
  switch (b.azione) {
    case 'DEROGA':
      if (!VOCI_DEROGA.includes(voce)) throw new ModificaRifiutata(400, `Voce non valida: una fra ${VOCI_DEROGA.join(', ')}`);
      return { azione: 'DEROGA', voce, giorno: serveGiorno() };
    case 'REVOCA':
      if (!VOCI_DEROGA.includes(voce)) throw new ModificaRifiutata(400, `Voce non valida: una fra ${VOCI_DEROGA.join(', ')}`);
      return { azione: 'REVOCA', voce };
    case 'RETTIFICA_SCADENZA':
      return { azione: 'RETTIFICA_SCADENZA', giorno: serveGiorno() };
    case 'CONFERMA_TERMINE':
      return { azione: 'CONFERMA_TERMINE', giorno: serveGiorno() };
    case 'RIEMISSIONE_LINK':
      return { azione: 'RIEMISSIONE_LINK' };
    default:
      throw new ModificaRifiutata(400, 'Azione non valida: DEROGA, REVOCA, RETTIFICA_SCADENZA, CONFERMA_TERMINE o RIEMISSIONE_LINK');
  }
}

export function leggiMotivazione(motivazione: unknown): string {
  if (typeof motivazione !== 'string' || motivazione.trim().length < 5) {
    throw new ModificaRifiutata(400, 'Serve una motivazione (almeno 5 caratteri)');
  }
  if (motivazione.trim().length > 2000) throw new ModificaRifiutata(400, 'Motivazione troppo lunga (massimo 2000 caratteri)');
  return motivazione.trim();
}

// ─── La pratica ───────────────────────────────────────────────────────────

const selezioneScadenze = {
  id: true,
  ambiente: true,
  stato: true,
  cliente_id: true,
  data_scadenza: true,
  termine_scelta_giorno: true,
  termine_scelta_fonte: true,
  termine_scelta_nota: true,
  termine_scelta_fissato_il: true,
  deroga_termine_scelta_giorno: true,
  deroga_termine_pagamento_giorno: true,
  deroga_limite_sconto_giorno: true,
  token_accesso_cliente: true,
  pagamento_anticipato_il: true,
  nuovo_noleggio_richiesto_il: true,
  nuovo_noleggio_spedito_il: true,
  decisioni: { select: { opzione_scelta: true } },
  pagamenti: { where: { stato: { in: ['COMPLETATO', 'DICHIARATO'] } }, select: { stato: true, metodo: true } },
  _count: { select: { comunicazioni: { where: { tipo: { in: TIPI_CON_TERMINE }, esito_invio: 'INVIATO' } } } },
} satisfies Prisma.Contratto_EOLSelect;

export type PraticaScadenze = Prisma.Contratto_EOLGetPayload<{ select: typeof selezioneScadenze }>;

async function leggiPratica(db: Db, id: string): Promise<PraticaScadenze> {
  const p = await db.contratto_EOL.findUnique({ where: { id }, select: selezioneScadenze });
  if (!p) throw new ModificaRifiutata(404, 'Pratica non trovata');
  return p;
}

/** Scadenza del token salvato sulla pratica (solo lettura del campo exp, nessuna firma). */
function expTokenSalvato(token: string | null): Date | null {
  if (!token) return null;
  const d = jwt.decode(token);
  return d && typeof d === 'object' && typeof d.exp === 'number' ? new Date(d.exp * 1000) : null;
}

/**
 * Impronta dei campi che un'anteprima mostra. Il salvataggio la ricalcola:
 * se nel frattempo qualcosa e' cambiato, l'operatore deve rivedere l'anteprima.
 */
export function improntaPratica(p: PraticaScadenze): string {
  const campi = [
    p.stato, p.data_scadenza?.toISOString() ?? null, p.termine_scelta_giorno, p.termine_scelta_fonte,
    p.deroga_termine_scelta_giorno, p.deroga_termine_pagamento_giorno, p.deroga_limite_sconto_giorno,
    expTokenSalvato(p.token_accesso_cliente)?.toISOString() ?? null, p.decisioni.length, p.pagamenti.length,
    // Sprint 1E: la dichiarazione cambia cio' che il giro farebbe
    p.nuovo_noleggio_richiesto_il?.toISOString() ?? null, p.nuovo_noleggio_spedito_il?.toISOString() ?? null,
  ];
  return crypto.createHash('sha256').update(JSON.stringify(campi)).digest('hex').slice(0, 16);
}

/** La pratica con la modifica applicata, solo in memoria. */
function applicaInMemoria<T extends PraticaScadenze>(p: T, r: RichiestaModifica, nuovoTokenExp?: Date): T {
  switch (r.azione) {
    case 'DEROGA':
      return { ...p, [COLONNA_DEROGA[r.voce]]: r.giorno };
    case 'REVOCA':
      return { ...p, [COLONNA_DEROGA[r.voce]]: null };
    case 'RETTIFICA_SCADENZA':
      return { ...p, data_scadenza: dataScadenzaDaGiorno(r.giorno) };
    case 'CONFERMA_TERMINE':
      return { ...p, termine_scelta_giorno: r.giorno, termine_scelta_fonte: FONTE_TERMINE.BACKOFFICE };
    case 'RIEMISSIONE_LINK':
      // In anteprima il token non esiste e non si firma: basta un segnaposto
      // senza firma, che porta solo la scadenza e non apre nessuna pratica.
      return nuovoTokenExp ? { ...p, token_accesso_cliente: segnapostoSenzaFirma(nuovoTokenExp) } : p;
  }
}

function segnapostoSenzaFirma(exp: Date): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ anteprima: true, exp: Math.floor(exp.getTime() / 1000) })}.`;
}

/** La scadenza Grenke come la salva l'import: mezzanotte UTC del giorno. */
function dataScadenzaDaGiorno(giorno: string): Date {
  return new Date(`${giorno}T00:00:00.000Z`);
}

// ─── Valori effettivi ─────────────────────────────────────────────────────

export interface ScadenzeEffettive {
  scadenza_grenke: string | null;
  termine_scelta: {
    comunicato: string | null;
    fonte: string | null;
    deroga: string | null;
    effettivo: string | null;
    chiusura: string | null;
    trascorso: boolean;
    da_verificare: boolean;
  };
  termine_pagamento: {
    calcolato: string | null;
    deroga: string | null;
    effettivo: string | null;
    chiusura: string | null;
    trascorso: boolean;
  };
  limite_sconto: {
    calcolato: string | null; deroga: string | null; effettivo: string | null;
    chiusura: string | null; trascorso: boolean;
  };
  apertura_pagamento: { dal_giorno: string | null; anticipata_il: string | null };
  link: {
    attuale_fino_a: string | null;
    finestra_fino_a: string | null;
    finestra_chiusa: boolean;
    /** Il link salvato non arriva alla fine della finestra effettiva. */
    piu_corto_della_finestra: boolean;
  };
  /** Sprint 1E: dichiarazione del cliente e conferma della firma. */
  nuovo_noleggio: {
    dichiarato_il: string | null;
    firma_confermata_il: string | null;
    /** Dichiarato e firma non confermata. */
    verifica_in_corso: boolean;
    /** Verifica in corso su una pratica ancora senza scelta: il giro non la mette in silenzio. */
    silenzio_sospeso: boolean;
  };
}

function giornoUtc(d: Date | null): string | null {
  return d ? d.toISOString().slice(0, 10) : null;
}

export async function scadenzeEffettive(p: PraticaScadenze, ora: Date): Promise<ScadenzeEffettive> {
  const termine = termineDellaPratica(p);
  const comunicato = termineComunicato(p);
  const pagamento = await terminePagamentoPratica(p);
  const limiteCalcolato = await dataLimiteScontoPratica({ data_scadenza: p.data_scadenza });
  const limite = await dataLimiteScontoPratica(p);
  const giorniApertura = await configService.getNumero('timeline.pagamento_riacquisto', 26);
  const exp = await scadenzaLinkSecondi(p);
  const finestra = exp !== null ? new Date(exp * 1000) : null;
  const attuale = expTokenSalvato(p.token_accesso_cliente);
  const comunicata = p._count.comunicazioni > 0;

  return {
    scadenza_grenke: p.data_scadenza ? giornoRoma(new Date(p.data_scadenza)) : null,
    termine_scelta: {
      comunicato: p.termine_scelta_giorno,
      fonte: p.termine_scelta_fonte,
      deroga: p.deroga_termine_scelta_giorno,
      effettivo: termine?.ultimoGiorno ?? null,
      chiusura: termine?.chiusuraEsclusiva.toISOString() ?? null,
      trascorso: termine ? termineRaggiunto(termine, ora) : false,
      da_verificare: comunicata && !termine && !comunicato,
    },
    termine_pagamento: {
      calcolato: await ultimoGiornoPagamentoCalcolato(p.data_scadenza),
      deroga: p.deroga_termine_pagamento_giorno,
      effettivo: pagamento?.ultimoGiorno ?? null,
      chiusura: pagamento?.chiusuraEsclusiva.toISOString() ?? null,
      trascorso: pagamento ? termineRaggiunto(pagamento, ora) : false,
    },
    limite_sconto: {
      calcolato: giornoUtc(limiteCalcolato),
      deroga: p.deroga_limite_sconto_giorno,
      effettivo: giornoUtc(limite),
      // Valida per tutto il giorno, fino alla mezzanotte di Roma che lo segue
      chiusura: limite ? chiusuraLimiteSconto(limite).toISOString() : null,
      trascorso: limite ? ora.getTime() >= chiusuraLimiteSconto(limite).getTime() : false,
    },
    apertura_pagamento: {
      dal_giorno: p.data_scadenza
        ? giornoRoma(new Date(new Date(p.data_scadenza).getTime() - giorniApertura * 86_400_000))
        : null,
      anticipata_il: p.pagamento_anticipato_il?.toISOString() ?? null,
    },
    link: {
      attuale_fino_a: attuale?.toISOString() ?? null,
      finestra_fino_a: finestra?.toISOString() ?? null,
      finestra_chiusa: !finestra || finestra.getTime() <= ora.getTime(),
      piu_corto_della_finestra: !!finestra && finestra.getTime() > ora.getTime()
        && (!attuale || attuale.getTime() < finestra.getTime()),
    },
    nuovo_noleggio: {
      dichiarato_il: p.nuovo_noleggio_richiesto_il?.toISOString() ?? null,
      firma_confermata_il: p.nuovo_noleggio_spedito_il?.toISOString() ?? null,
      verifica_in_corso: nuovoNoleggioInVerifica(p),
      silenzio_sospeso: nuovoNoleggioInVerifica(p) && STATI_SENZA_SCELTA.includes(p.stato) && p.decisioni.length === 0,
    },
  };
}

// ─── Controlli sulla pratica ──────────────────────────────────────────────

const STATI_RIACQUISTO = ['DECISIONE_RIACQUISTO', 'DECISIONE_RIACQUISTO_IN_CORSO', 'RIACQUISTO_IN_ATTESA_CHIAMATA'];
/** Gli stati in cui il cliente puo' pagare online: gli stessi della «Richiesta di pagamento» e del checkout. */
const STATI_PAGAMENTO = ['DECISIONE_RIACQUISTO', 'DECISIONE_RIACQUISTO_IN_CORSO'];

function controllaAmmissibile(p: PraticaScadenze, r: RichiestaModifica): void {
  const comunicata = p._count.comunicazioni > 0;
  switch (r.azione) {
    case 'DEROGA': {
      if (r.voce === 'TERMINE_SCELTA' && !comunicata) {
        throw new ModificaRifiutata(409, 'La pratica non e\' ancora stata comunicata: il termine si fissa al primo invio (T-30). La deroga si imposta dopo.');
      }
      if (r.voce !== 'TERMINE_SCELTA' && !p.data_scadenza) {
        throw new ModificaRifiutata(409, 'La pratica non ha una scadenza Grenke: rettificala prima di derogare alle date che ne derivano');
      }
      if (p[COLONNA_DEROGA[r.voce]] === r.giorno) {
        throw new ModificaRifiutata(409, `La deroga e' gia' ${formatGiornoIt(r.giorno)}: nessuna modifica`);
      }
      return;
    }
    case 'REVOCA':
      if (!p[COLONNA_DEROGA[r.voce]]) throw new ModificaRifiutata(409, 'Nessuna deroga da revocare per questa voce');
      return;
    case 'RETTIFICA_SCADENZA':
      if (p.data_scadenza && giornoRoma(new Date(p.data_scadenza)) === r.giorno) {
        throw new ModificaRifiutata(409, `La scadenza Grenke e' gia' ${formatGiornoIt(r.giorno)}: nessuna modifica`);
      }
      return;
    case 'CONFERMA_TERMINE':
      if (!comunicata) {
        throw new ModificaRifiutata(409, 'La pratica non e\' ancora stata comunicata: il termine si fissa al primo invio (T-30)');
      }
      if (p.termine_scelta_fonte === FONTE_TERMINE.NUOVO_INVIO) {
        throw new ModificaRifiutata(409, 'Il termine e\' stato fissato dal sistema al primo invio (T-30) ed e\' quello comunicato: non si modifica. Per un giorno diverso usa una deroga.');
      }
      return;
    case 'RIEMISSIONE_LINK':
      if (!p.data_scadenza) throw new ModificaRifiutata(409, 'La pratica non ha una scadenza Grenke: il link non si puo\' emettere');
      return;
  }
}

// ─── Anteprima ────────────────────────────────────────────────────────────

/** Il prossimo giro del cron (0 2 * * *, ora del processo) dopo `ora`. */
export function prossimoGiro(ora: Date): Date {
  const d = new Date(ora);
  d.setHours(2, 0, 0, 0);
  if (d.getTime() <= ora.getTime()) d.setDate(d.getDate() + 1);
  return d;
}

export interface AzionePrevista {
  fase: string;
  tipo?: string;
  esito: 'ESEGUITA' | 'SALTATA' | 'BLOCCATA';
  dettaglio: string;
}

async function azioniDelGiro(riferimento: Date, db: Db, filtro: FiltroPiano): Promise<AzionePrevista[]> {
  const regole = await leggiRegoleGiro();
  const senza = await pianificaPraticheSenzaScelta(riferimento, regole, db, filtro);
  const pag = await pianificaPagamenti(riferimento, regole, db, filtro);
  const azioni: AzionePrevista[] = [];
  for (const s of senza.solleciti) {
    azioni.push({ fase: 'SOLLECITO', tipo: s.def.tipo, esito: 'ESEGUITA', dettaglio: `riporta il termine ${formatGiornoIt(s.termine.ultimoGiorno)}` });
  }
  for (const e of senza.escalation) {
    azioni.push({ fase: 'ESCALATION', tipo: e.def.tipo, esito: 'ESEGUITA', dettaglio: e.assegnatario ? `task a ${e.assegnatario.ruolo}` : 'nessun agente: errore' });
  }
  for (const s of senza.silenzio) {
    azioni.push({ fase: 'SILENZIO', esito: 'ESEGUITA', dettaglio: `termine ${formatGiornoIt(s.termine.ultimoGiorno)} trascorso senza scelta` });
  }
  for (const i of pag.invii) {
    azioni.push({
      fase: i.promemoria ? 'PROMEMORIA_PAGAMENTO' : 'INVITO_PAGAMENTO',
      esito: i.link.valido ? 'ESEGUITA' : 'BLOCCATA',
      dettaglio: i.link.valido
        ? `riporta il termine per pagare ${formatGiornoIt(i.terminePagamento.ultimoGiorno)}`
        : `non partirebbe: ${i.link.motivo}`,
    });
  }
  for (const s of [...senza.saltate, ...pag.saltate]) {
    azioni.push({ fase: s.fase, ...(s.tipo ? { tipo: s.tipo } : {}), esito: 'SALTATA', dettaglio: s.motivo });
  }
  return azioni;
}

export interface Anteprima {
  azione: RichiestaModifica['azione'];
  voce: string;
  impronta: string;
  ora: string;
  prima: ScadenzeEffettive;
  dopo: ScadenzeEffettive;
  differenze: { voce: string; prima: string | null; dopo: string | null }[];
  effetti: string[];
  avvisi: string[];
  scheduler: { prossimo_giro: string; prima: AzionePrevista[]; dopo: AzionePrevista[] };
}

function voceDellaRichiesta(r: RichiestaModifica): string {
  if (r.azione === 'DEROGA' || r.azione === 'REVOCA') return r.voce;
  if (r.azione === 'RETTIFICA_SCADENZA') return 'SCADENZA_GRENKE';
  if (r.azione === 'CONFERMA_TERMINE') return 'TERMINE_SCELTA_COMUNICATO';
  return 'LINK_CLIENTE';
}

const g = (giorno: string | null) => (giorno ? formatGiornoIt(giorno) : '—');
const istanteIt = (iso: string | null) => (iso
  ? new Date(iso).toLocaleString('it-IT', { timeZone: 'Europe/Rome', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
  : '—');

function differenze(a: ScadenzeEffettive, b: ScadenzeEffettive) {
  const righe: Anteprima['differenze'] = [];
  const confronta = (voce: string, x: string | null, y: string | null, fmt: (v: string | null) => string = g) => {
    if (x !== y) righe.push({ voce, prima: x === null ? null : fmt(x), dopo: y === null ? null : fmt(y) });
  };
  confronta('Scadenza Grenke', a.scadenza_grenke, b.scadenza_grenke);
  confronta('Termine di scelta comunicato', a.termine_scelta.comunicato, b.termine_scelta.comunicato);
  confronta('Termine per la scelta (effettivo)', a.termine_scelta.effettivo, b.termine_scelta.effettivo);
  confronta('Termine per il pagamento (effettivo)', a.termine_pagamento.effettivo, b.termine_pagamento.effettivo);
  confronta('Data limite sconto nuovo noleggio', a.limite_sconto.effettivo, b.limite_sconto.effettivo);
  confronta('Apertura del pagamento (T-26)', a.apertura_pagamento.dal_giorno, b.apertura_pagamento.dal_giorno);
  confronta('Finestra del link', a.link.finestra_fino_a, b.link.finestra_fino_a, istanteIt);
  confronta('Link in mano al cliente', a.link.attuale_fino_a, b.link.attuale_fino_a, istanteIt);
  return righe;
}

function effettiEAvvisi(p: PraticaScadenze, r: RichiestaModifica, prima: ScadenzeEffettive, dopo: ScadenzeEffettive, ora: Date) {
  const effetti: string[] = [];
  const avvisi: string[] = [];
  const voce = voceDellaRichiesta(r);
  const inRiacquisto = STATI_RIACQUISTO.includes(p.stato);
  const scelta = [...new Set(p.decisioni.map(d => d.opzione_scelta))];

  if (prima.termine_scelta.effettivo !== dopo.termine_scelta.effettivo) {
    effetti.push(dopo.termine_scelta.effettivo
      ? `Area cliente: la scelta online e' possibile fino al ${g(dopo.termine_scelta.effettivo)} incluso, ora di Roma${dopo.termine_scelta.trascorso ? ' (gia\' trascorso)' : ''}.`
      : 'Area cliente: nessun termine di scelta da mostrare (da verificare).');
    effetti.push(`Email: solleciti e reinvii riporteranno il termine ${g(dopo.termine_scelta.effettivo)}; lo scheduler valuta il silenzio su questo giorno.`);
  }
  if (prima.termine_pagamento.effettivo !== dopo.termine_pagamento.effettivo) {
    effetti.push(`Area cliente: il pagamento online e' possibile fino al ${g(dopo.termine_pagamento.effettivo)} incluso, ora di Roma${dopo.termine_pagamento.trascorso ? ' (gia\' trascorso)' : ''}.`);
    effetti.push(`Email: inviti e promemoria di pagamento riporteranno il termine ${g(dopo.termine_pagamento.effettivo)}; lo scheduler salta gli inviti dopo questo giorno.`);
  }
  if (prima.limite_sconto.effettivo !== dopo.limite_sconto.effettivo) {
    effetti.push(`Sconto nuovo noleggio: data limite ${g(dopo.limite_sconto.effettivo)} (entro fine giornata, ora di Roma) in area cliente, email e scheda pratica.`);
  }

  if (r.azione === 'RIEMISSIONE_LINK') {
    if (prima.link.finestra_chiusa) {
      avvisi.push('La finestra del link e\' chiusa: un link nuovo scadrebbe subito. Prima serve una deroga che la riapra.');
    } else if (!prima.link.piu_corto_della_finestra) {
      effetti.push(`Il link salvato arriva gia' alla fine della finestra (${istanteIt(prima.link.finestra_fino_a)}): si riusa, senza firmarne uno nuovo.`);
    } else {
      effetti.push(`Nuovo link valido fino al ${istanteIt(dopo.link.finestra_fino_a)}. Il precedente resta valido fino alla sua scadenza (${istanteIt(prima.link.attuale_fino_a)}).`);
    }
    effetti.push('Il link si copia dalla scheda e si consegna a mano: il salvataggio non lo spedisce.');
  } else if (!dopo.link.finestra_chiusa && dopo.link.piu_corto_della_finestra
    && prima.link.finestra_fino_a !== dopo.link.finestra_fino_a) {
    avvisi.push(`Il link in mano al cliente scade ${istanteIt(dopo.link.attuale_fino_a)}, prima della nuova finestra (${istanteIt(dopo.link.finestra_fino_a)}): per usarla serve «Riemetti link», azione separata che non invia nulla.`);
  }

  if (r.azione === 'DEROGA' && termineRaggiunto(termineDaGiornoComunicato(r.giorno), ora)) {
    avvisi.push(`Il ${g(r.giorno)} e' gia' trascorso: la deroga non apre nulla.`);
  }
  if (voce === 'TERMINE_SCELTA' || voce === 'TERMINE_SCELTA_COMUNICATO') {
    if (p.stato === STATO_SILENZIO) avvisi.push('La pratica e\' in silenzio: la modifica non la riapre, e la scelta online resta bloccata.');
    if (prima.nuovo_noleggio.silenzio_sospeso) {
      avvisi.push('Nuovo noleggio dichiarato, verifica in corso: finche\' la firma non e\' confermata (o non si registra una decisione) il giro non mette la pratica in silenzio, con qualunque termine.');
    }
    if (scelta.length > 0) avvisi.push(`Scelta gia' registrata (${scelta.join(', ')}): la modifica non la cambia.`);
    if (voce === 'TERMINE_SCELTA_COMUNICATO' && prima.termine_scelta.deroga) {
      avvisi.push(`C'e' una deroga al ${g(prima.termine_scelta.deroga)}: continua a valere lei, il giorno comunicato resta come storia.`);
    }
  }
  const sceltaOltrePagamento = dopo.termine_scelta.effettivo && dopo.termine_pagamento.effettivo
    && dopo.termine_scelta.effettivo > dopo.termine_pagamento.effettivo;
  if (sceltaOltrePagamento && (voce === 'TERMINE_SCELTA' || voce === 'TERMINE_PAGAMENTO' || voce === 'SCADENZA_GRENKE')) {
    avvisi.push(`Il termine di scelta (${g(dopo.termine_scelta.effettivo)}) va oltre quello di pagamento (${g(dopo.termine_pagamento.effettivo)}): chi sceglie il riacquisto dopo il ${g(dopo.termine_pagamento.effettivo)} non potra' pagare online.`);
  }
  if (voce === 'TERMINE_PAGAMENTO') {
    if (!inRiacquisto) avvisi.push(`La pratica e' in ${p.stato}, non in riacquisto: la deroga varra' se il cliente scegliera' di acquistare.`);
    if (p.pagamenti.some(x => x.stato === 'COMPLETATO')) avvisi.push('Pagamento gia\' completato: la deroga non lo tocca.');
    else if (p.pagamenti.some(x => x.stato === 'DICHIARATO')) avvisi.push('Bonifico gia\' dichiarato: la deroga non lo tocca.');
  }
  if (r.azione === 'RETTIFICA_SCADENZA') {
    avvisi.push(`Il termine di scelta comunicato (${g(prima.termine_scelta.comunicato)}) non cambia: se va spostato, usa una deroga al termine per la scelta.`);
    avvisi.push('Cambiano invece il termine per pagare calcolato, la data limite dello sconto, l\'apertura del pagamento e i giorni di solleciti ed escalation.');
  }
  if (r.azione === 'CONFERMA_TERMINE') {
    effetti.push(`Il giorno ${g(r.giorno)} diventa il termine comunicato verificato (fonte: backoffice).`);
  }
  avvisi.push('Il salvataggio non invia messaggi, non cambia lo stato della pratica e non tocca scelte e pagamenti.');
  return { effetti, avvisi };
}

/**
 * Che cosa cambierebbe salvando `r`. Legge dentro una transazione READ ONLY,
 * quindi non puo' scrivere nulla: niente token firmati, niente audit, niente
 * invii. Il piano dello scheduler e' quello vero, calcolato per questa sola
 * pratica al prossimo giro, con e senza la modifica (applicata in memoria).
 */
export async function anteprimaModifica(id: string, r: RichiestaModifica, ora = new Date()): Promise<Anteprima> {
  const riferimento = prossimoGiro(ora);
  return prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    const p = await leggiPratica(tx, id);
    controllaAmmissibile(p, r);

    const prima = await scadenzeEffettive(p, ora);
    let nuovoExp: Date | undefined;
    if (r.azione === 'RIEMISSIONE_LINK' && !prima.link.finestra_chiusa && prima.link.piu_corto_della_finestra) {
      nuovoExp = new Date(prima.link.finestra_fino_a!);
    }
    const dopoPratica = applicaInMemoria(p, r, nuovoExp);
    const dopo = await scadenzeEffettive(dopoPratica, ora);
    const ritocco = <T extends object>(x: T): T => applicaInMemoria(x as unknown as PraticaScadenze, r, nuovoExp) as unknown as T;

    return {
      azione: r.azione,
      voce: voceDellaRichiesta(r),
      impronta: improntaPratica(p),
      ora: ora.toISOString(),
      prima,
      dopo,
      differenze: differenze(prima, dopo),
      ...effettiEAvvisi(p, r, prima, dopo, ora),
      scheduler: {
        prossimo_giro: riferimento.toISOString(),
        prima: await azioniDelGiro(riferimento, tx, { id }),
        dopo: await azioniDelGiro(riferimento, tx, { id, ritocca: ritocco }),
      },
    };
  }, { maxWait: 15_000, timeout: 60_000 });
}

// ─── Salvataggio ──────────────────────────────────────────────────────────

export interface Operatore { id: string; ruolo: string }

export interface EsitoModifica {
  messaggio: string;
  modifica_id: string;
  prima: ScadenzeEffettive;
  dopo: ScadenzeEffettive;
  /** Solo per RIEMISSIONE_LINK: il link da consegnare a mano. */
  link?: string;
  riemesso?: boolean;
}

const EVENTO: Record<RichiestaModifica['azione'], AzioneAudit> = {
  DEROGA: 'DEROGA_SCADENZA_IMPOSTATA',
  REVOCA: 'DEROGA_SCADENZA_REVOCATA',
  RETTIFICA_SCADENZA: 'SCADENZA_GRENKE_RETTIFICATA',
  CONFERMA_TERMINE: 'TERMINE_SCELTA_VERIFICATO',
  RIEMISSIONE_LINK: 'LINK_CLIENTE_RIEMESSO',
};

/** Valore grezzo ed effettivo della voce toccata, per storia e audit. */
function valoriDellaVoce(r: RichiestaModifica, p: PraticaScadenze, s: ScadenzeEffettive): { valore: string | null; effettivo: string | null } {
  switch (r.azione) {
    case 'DEROGA':
    case 'REVOCA': {
      const effettivo = r.voce === 'TERMINE_SCELTA' ? s.termine_scelta.effettivo
        : r.voce === 'TERMINE_PAGAMENTO' ? s.termine_pagamento.effettivo : s.limite_sconto.effettivo;
      return { valore: p[COLONNA_DEROGA[r.voce]], effettivo };
    }
    case 'RETTIFICA_SCADENZA':
      return { valore: s.scadenza_grenke, effettivo: s.scadenza_grenke };
    case 'CONFERMA_TERMINE':
      return { valore: p.termine_scelta_giorno, effettivo: s.termine_scelta.effettivo };
    case 'RIEMISSIONE_LINK':
      return { valore: s.link.attuale_fino_a, effettivo: s.link.attuale_fino_a };
  }
}

/**
 * Salva una modifica gia' vista in anteprima.
 *
 * `impronta` e' quella restituita dall'anteprima: se la pratica e' cambiata
 * nel frattempo la modifica si rifiuta (409) e va rivista. Solo la rotta
 * storica "termine-scelta" dello Sprint 1A la omette.
 *
 * Riga bloccata (FOR UPDATE) per tutta la scrittura: il silenzio dello
 * scheduler, che e' un UPDATE condizionato al termine, aspetta e poi rivaluta.
 */
export async function applicaModifica(
  id: string,
  r: RichiestaModifica,
  motivazione: string,
  operatore: Operatore,
  impronta: string | undefined,
  ora = new Date(),
): Promise<EsitoModifica> {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "Contratto_EOL" WHERE "id" = ${id} FOR UPDATE`;
    const p = await leggiPratica(tx, id);
    if (impronta !== undefined && impronta !== improntaPratica(p)) {
      throw new ModificaRifiutata(409, 'La pratica e\' cambiata dopo l\'anteprima: rivedi l\'anteprima prima di salvare');
    }
    controllaAmmissibile(p, r);
    const prima = await scadenzeEffettive(p, ora);

    let link: string | undefined;
    let riemesso: boolean | undefined;
    let dopoPratica: PraticaScadenze;

    switch (r.azione) {
      case 'DEROGA':
      case 'REVOCA': {
        const valore = r.azione === 'DEROGA' ? r.giorno : null;
        await tx.contratto_EOL.update({ where: { id }, data: { [COLONNA_DEROGA[r.voce]]: valore } });
        dopoPratica = applicaInMemoria(p, r);
        break;
      }
      case 'RETTIFICA_SCADENZA':
        await tx.contratto_EOL.update({ where: { id }, data: { data_scadenza: dataScadenzaDaGiorno(r.giorno) } });
        dopoPratica = applicaInMemoria(p, r);
        break;
      case 'CONFERMA_TERMINE':
        await tx.contratto_EOL.update({
          where: { id },
          data: {
            termine_scelta_giorno: r.giorno,
            termine_scelta_fonte: FONTE_TERMINE.BACKOFFICE,
            termine_scelta_nota: motivazione,
            termine_scelta_fissato_il: ora,
          },
        });
        dopoPratica = applicaInMemoria(p, r);
        break;
      case 'RIEMISSIONE_LINK': {
        const exp = await scadenzaLinkSecondi(p);
        if (exp === null || exp * 1000 <= ora.getTime()) {
          throw new ModificaRifiutata(409, 'La finestra del link e\' chiusa: un link nuovo scadrebbe subito. Prima serve una deroga che la riapra.');
        }
        let token = p.token_accesso_cliente;
        riemesso = !tokenSalvatoRiusabile(p, exp, ora);
        if (riemesso) {
          token = jwt.sign({ contratto_eol_id: p.id, cliente_id: p.cliente_id, exp }, JWT_SECRET);
          await tx.contratto_EOL.update({ where: { id }, data: { token_accesso_cliente: token } });
        }
        dopoPratica = { ...p, token_accesso_cliente: token };
        // Riacquisto scelto: la pagina di pagamento, come la mail di invito e il
        // «Link di pagamento» della scheda (Sprint 2A). Prima portava all'area
        // con le quattro opzioni e il termine di scelta in rosso.
        link = `${process.env.FRONTEND_URL || 'http://localhost:5173'}/pratica/${token}`
          + (STATI_PAGAMENTO.includes(p.stato) ? '/riacquisto' : '');
        break;
      }
    }

    const dopo = await scadenzeEffettive(dopoPratica, ora);
    const da = valoriDellaVoce(r, p, prima);
    const a = valoriDellaVoce(r, dopoPratica, dopo);
    const voce = voceDellaRichiesta(r);
    const azioneStoria = r.azione === 'RETTIFICA_SCADENZA' ? 'RETTIFICA'
      : r.azione === 'CONFERMA_TERMINE' ? 'CONFERMA'
        : r.azione === 'RIEMISSIONE_LINK' ? 'RIEMISSIONE' : r.azione;

    const modifica = await tx.scadenza_Modifica.create({
      data: {
        contratto_eol_id: id,
        voce,
        azione: azioneStoria,
        valore_precedente: da.valore,
        valore_nuovo: a.valore,
        effettivo_precedente: da.effettivo,
        effettivo_nuovo: a.effettivo,
        motivazione,
        operatore_id: operatore.id,
        operatore_ruolo: operatore.ruolo,
        created_at: ora,
      },
    });

    await registraEventoInTransazione(tx, id, 'BACKOFFICE', operatore.id, EVENTO[r.azione], {
      voce,
      azione: azioneStoria,
      valore_precedente: da.valore,
      valore_nuovo: a.valore,
      effettivo_precedente: da.effettivo,
      effettivo_nuovo: a.effettivo,
      motivazione,
      operatore_id: operatore.id,
      operatore_ruolo: operatore.ruolo,
      ora: ora.toISOString(),
      modifica_id: modifica.id,
      nessun_invio: true,
      // Campi dello Sprint 1A, per chi legge l'audit della conferma come prima
      ...(r.azione === 'CONFERMA_TERMINE'
        ? { giorno: r.giorno, precedente_giorno: p.termine_scelta_giorno, precedente_fonte: p.termine_scelta_fonte }
        : {}),
      ...(r.azione === 'RIEMISSIONE_LINK' ? { riemesso } : {}),
    });

    const etichetta = ETICHETTA[voce] ?? voce;
    const messaggio = r.azione === 'DEROGA' ? `${etichetta}: deroga al ${g(r.giorno)}`
      : r.azione === 'REVOCA' ? `${etichetta}: deroga revocata, torna ${g(a.effettivo)}`
        : r.azione === 'RETTIFICA_SCADENZA' ? `Scadenza Grenke rettificata: ${g(r.giorno)}`
          : r.azione === 'CONFERMA_TERMINE' ? `Termine confermato: ${g(r.giorno)}`
            : riemesso ? `Nuovo link valido fino al ${istanteIt(dopo.link.attuale_fino_a)}` : `Il link attuale vale gia' fino al ${istanteIt(dopo.link.attuale_fino_a)}`;

    return { messaggio, modifica_id: modifica.id, prima, dopo, ...(link ? { link, riemesso } : {}) };
  }, { maxWait: 15_000, timeout: 30_000 });
}

// ─── Storia ───────────────────────────────────────────────────────────────

export interface StoriaScadenze {
  /** Le date che il cliente ha davvero letto, dalle comunicazioni inviate. */
  date_comunicate: {
    data_invio: string;
    tipo: string;
    canale: string;
    termine_scelta: string[];
    termine_pagamento: string[];
  }[];
  modifiche: {
    id: string; voce: string; azione: string; valore_precedente: string | null; valore_nuovo: string | null;
    effettivo_precedente: string | null; effettivo_nuovo: string | null; motivazione: string;
    operatore: string; operatore_ruolo: string; created_at: string;
  }[];
}

export async function storiaScadenze(id: string): Promise<StoriaScadenze> {
  const comunicazioni = await prisma.comunicazione.findMany({
    where: {
      contratto_eol_id: id,
      esito_invio: 'INVIATO',
      tipo: { in: [...TIPI_CON_TERMINE, 'INVITO_PAGAMENTO', 'INVITO_PAGAMENTO_PROMEMORIA'] },
    },
    select: { tipo: true, canale: true, data_invio: true, corpo_html: true },
    orderBy: { data_invio: 'asc' },
  });
  const modifiche = await prisma.scadenza_Modifica.findMany({ where: { contratto_eol_id: id }, orderBy: { created_at: 'asc' } });
  const operatori = new Map(
    (await prisma.utente_NSM.findMany({
      where: { id: { in: [...new Set(modifiche.map(m => m.operatore_id))] } },
      select: { id: true, nome: true, cognome: true },
    })).map(u => [u.id, `${u.nome} ${u.cognome}`]),
  );
  return {
    date_comunicate: comunicazioni.map(c => ({
      data_invio: c.data_invio.toISOString(),
      tipo: c.tipo,
      canale: c.canale,
      termine_scelta: TIPI_CON_TERMINE.includes(c.tipo) ? giorniTermineNelTesto(c.corpo_html) : [],
      termine_pagamento: c.tipo.startsWith('INVITO_PAGAMENTO') ? giorniTerminePagamentoNelTesto(c.corpo_html) : [],
    })),
    modifiche: modifiche.map(m => ({
      id: m.id, voce: m.voce, azione: m.azione, valore_precedente: m.valore_precedente, valore_nuovo: m.valore_nuovo,
      effettivo_precedente: m.effettivo_precedente, effettivo_nuovo: m.effettivo_nuovo, motivazione: m.motivazione,
      operatore: operatori.get(m.operatore_id) ?? m.operatore_id, operatore_ruolo: m.operatore_ruolo,
      created_at: m.created_at.toISOString(),
    })),
  };
}

/** Le scadenze correnti della pratica, per la sezione della scheda. */
export async function scadenzeCorrenti(id: string, ora = new Date()): Promise<ScadenzeEffettive & { impronta: string }> {
  const p = await leggiPratica(prisma, id);
  return { ...(await scadenzeEffettive(p, ora)), impronta: improntaPratica(p) };
}

export type { TermineScelta };
