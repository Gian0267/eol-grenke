import cron from 'node-cron';
import Handlebars from 'handlebars';
import jwt from 'jsonwebtoken';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { emailProviderPerAmbiente, type SendResult } from '../providers/notification/email.provider.js';
import { registraEvento } from './audit.service.js';
import { monitorTick } from './mail-monitor.service.js';
import { prisma } from '../lib/db.js';
import { formatBeniLista, formatBeniInclusi, beniEsclusi, formatBene, isRiacquistoParziale } from '../lib/beni.js';
import { variabiliSconto } from '../lib/sconto-nuovo-noleggio.js';
import * as configService from './config.service.js';
import { importiRiacquisto, ivaSuNetto, prezzoRiacquisto } from './pricing.service.js';
import { pagamentoOnlineAttivo as pagamentoOnlineAttivoPer } from './payment.service.js';
import { termineRaggiunto, type TermineScelta } from '../lib/scadenze-eol.js';
import { formatGiornoIt, termineDellaPratica } from '../lib/termine-scelta.js';
import {
  marcaSilenzioSeAncoraSenzaScelta, MOTIVO_NUOVO_NOLEGGIO_IN_VERIFICA, nuovoNoleggioInVerifica, STATI_SENZA_SCELTA, STATO_SILENZIO,
  terminePagamentoPratica,
} from './termine-scelta.service.js';
import {
  ESCALATION_DEFS, SOLLECITO_DEFS, assegnatarioEscalation, diffDays, leggiRegoleGiro, motivoPerNonInvitare, pianificaPagamenti,
  pianificaPraticheSenzaScelta, scadenzaLinkSecondi, statoLinkCliente, tokenSalvatoRiusabile, type AzioneSaltata, type RegoleGiro,
} from './scheduler-piano.service.js';
import { sorgenteTemplateEmail } from './template-email.service.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-production';
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
// L'opt-out e' una rotta del backend, che in produzione serve anche il
// frontend sullo stesso origin; in sviluppo Vite fa da proxy su /api. Usare
// FRONTEND_URL evita il localhost cablato, che rendeva il link inutilizzabile
// per il destinatario (43 comunicazioni cosi' fino al 01/09/2026).
const BACKEND_URL = FRONTEND_URL;

/**
 * Il testo del template che si usera': la riga DB se c'e', altrimenti il file
 * di riserva. Per i solleciti dipende dall'ambiente della pratica
 * (template-email.service): TEST il layout nuovo, LIVE riga o copia storica.
 */
async function sorgenteTemplate(chiaveEmail: string, ambiente?: string): Promise<string> {
  return sorgenteTemplateEmail(chiaveEmail, ambiente);
}

async function loadTemplateFromDb(chiaveEmail: string): Promise<HandlebarsTemplateDelegate> {
  return Handlebars.compile(await sorgenteTemplate(chiaveEmail));
}

/**
 * I template dei solleciti del layout di dicembre 2026 portano questo
 * marcatore nell'<head>. L'oggetto segue il template davvero selezionato:
 * con il marcatore quello nuovo, senza (riga storica, ripristinata o
 * personalizzata dal pannello prima dell'aggiornamento) quello di prima.
 * Nessuna dipendenza dalla cronologia Git all'invio.
 */
const MARCATORE_SOLLECITI_2026_12 = /<meta\s+name="eol-oggetto"\s+content="solleciti-2026-12"\s*\/?>/i;

export type LayoutSollecito = 'SOLLECITI_2026_12' | 'PRECEDENTE';

export function layoutSollecito(sorgente: string): LayoutSollecito {
  return MARCATORE_SOLLECITI_2026_12.test(sorgente) ? 'SOLLECITI_2026_12' : 'PRECEDENTE';
}

interface TemplateSollecito { compila: HandlebarsTemplateDelegate; layout: LayoutSollecito }

type AmbienteTemplate = 'TEST' | 'LIVE';
const ambienteTemplate = (ambiente: string | null | undefined): AmbienteTemplate => (ambiente === 'TEST' ? 'TEST' : 'LIVE');
const chiaveSollecito = (ambiente: AmbienteTemplate, tipo: string) => `${ambiente}:${tipo}`;

async function caricaTemplateSollecito(chiaveEmail: string, ambiente: AmbienteTemplate): Promise<TemplateSollecito> {
  const sorgente = await sorgenteTemplate(chiaveEmail, ambiente);
  return { compila: Handlebars.compile(sorgente), layout: layoutSollecito(sorgente) };
}

async function loadScriptFromDb(chiaveScript: string): Promise<string> {
  const text = await configService.getTesto(chiaveScript);
  if (text) return text;
  const name = chiaveScript.replace('script.', 'script_escalation_');
  const scriptPath = resolve(__dirname, `../../../templates/script/${name}.md`);
  return readFileSync(scriptPath, 'utf-8');
}

function formatEur(n: number): string {
  return n.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatDate(d: Date): string {
  return d.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

export interface SchedulerReport {
  data_esecuzione: string;
  pratiche_analizzate: number;
  solleciti_inviati: number;
  solleciti_skippati: number;
  escalation_creati: number;
  escalation_skippati: number;
  silenzio_marcati: number;
  /** Termine raggiunto ma, al momento di scrivere, la pratica aveva gia' una scelta. */
  silenzio_evitati_scelta_arrivata: number;
  /** Pratiche comunicate senza termine confermato: niente silenzio automatico. */
  silenzio_sospesi_termine_da_verificare: number;
  /** Sprint 1E: termine raggiunto, ma il cliente ha dichiarato un nuovo noleggio e la firma e' da verificare. */
  silenzio_sospesi_nuovo_noleggio: number;
  /** Sprint 1E: come sopra, ma la dichiarazione e' arrivata fra il piano e la scrittura. */
  silenzio_evitati_nuovo_noleggio: number;
  /** Inviti e promemoria accettati dal provider. Solo questi contano come spediti. */
  inviti_pagamento_inviati: number;
  /** Rifiutati dal provider (esito RIFIUTATO): non partiti, il giro successivo li riprova nelle stesse finestre. */
  inviti_pagamento_rifiutati: number;
  /**
   * Esito incerto (rete caduta, timeout, errore del server): il provider
   * potrebbe averli accettati. Restano nello storico con esito INCERTO.
   */
  inviti_pagamento_esito_incerto: number;
  /** Fermi per un tentativo precedente con esito incerto: ne' reinvio ne' promemoria finche' il backoffice non decide. */
  inviti_pagamento_sospesi_esito_incerto: number;
  /** Fermi per un tentativo storico in ERRORE senza causa (rifiuto o timeout?): da verificare. */
  inviti_pagamento_da_verificare: number;
  /** Inviti e promemoria non spediti: termine per pagare trascorso, bonifico dichiarato o pagamento completato. */
  inviti_pagamento_saltati: number;
  /** Inviti non spediti perche' manca un link valido alla pratica: segnalati al backoffice. */
  inviti_pagamento_senza_link: number;
  codici_sconto_scaduti: number;
  errori: string[];
}

/** Solo per i test: un punto fra il piano e la sua esecuzione. */
export interface OpzioniGiro {
  traPianoEdEsecuzione?: (fase: 'SENZA_SCELTA' | 'PAGAMENTI') => Promise<void>;
}

const STATI_RIACQUISTO = ['DECISIONE_RIACQUISTO', 'DECISIONE_RIACQUISTO_IN_CORSO'];

/**
 * Rilettura al momento di agire. Il piano e' stato fatto per tutte le pratiche
 * all'inizio della fase: nel frattempo il cliente puo' aver scelto. null = si
 * procede, altrimenti il motivo per cui l'azione pianificata si scarta.
 */
async function sceltaNelFrattempo(contrattoId: string): Promise<string | null> {
  const p = await prisma.contratto_EOL.findUnique({
    where: { id: contrattoId },
    select: { stato: true, _count: { select: { decisioni: true } } },
  });
  if (!p) return "pratica non piu' presente";
  if (!STATI_SENZA_SCELTA.includes(p.stato)) return `nel frattempo la pratica e' passata in ${p.stato}`;
  if (p._count.decisioni > 0) return "nel frattempo e' arrivata una scelta";
  return null;
}

/**
 * Solo per il resoconto: il silenzio non e' stato scritto perche' la pratica,
 * ancora senza scelta, ha nel frattempo una dichiarazione di nuovo noleggio da
 * verificare (Sprint 1E)? Altrimenti a fermarlo e' stata una scelta.
 */
async function nuovoNoleggioNelFrattempo(contrattoId: string): Promise<boolean> {
  const p = await prisma.contratto_EOL.findUnique({
    where: { id: contrattoId },
    select: { stato: true, nuovo_noleggio_richiesto_il: true, nuovo_noleggio_spedito_il: true, _count: { select: { decisioni: true } } },
  });
  return !!p && STATI_SENZA_SCELTA.includes(p.stato) && p._count.decisioni === 0 && nuovoNoleggioInVerifica(p);
}

/**
 * Come sopra per gli inviti al pagamento: stato, bonifico dichiarato, incasso,
 * termine. Scadenza e deroga al termine di pagamento si rileggono anch'esse:
 * una rettifica o una deroga salvate dopo il piano valgono gia' qui.
 */
async function pagamentoNelFrattempo(pratica: { id: string }, oggi: Date): Promise<string | null> {
  const p = await prisma.contratto_EOL.findUnique({
    where: { id: pratica.id },
    select: { id: true, stato: true, data_scadenza: true, deroga_termine_pagamento_giorno: true },
  });
  if (!p) return "pratica non piu' presente";
  if (!STATI_RIACQUISTO.includes(p.stato)) return `nel frattempo la pratica e' passata in ${p.stato}`;
  const motivo = await motivoPerNonInvitare(p, oggi, prisma);
  return motivo ? `nel frattempo: ${motivo}` : null;
}

/**
 * Il termine della scelta da scrivere in un sollecito, riletto all'invio: se
 * nel frattempo il backoffice ha impostato o tolto una deroga (Sprint 1D), il
 * sollecito riporta il giorno che vale adesso. null = non si manda (termine
 * diventato incerto o gia' trascorso).
 */
async function termineAlMomentoDelSollecito(contrattoId: string, ora: Date): Promise<TermineScelta | null> {
  const p = await prisma.contratto_EOL.findUnique({
    where: { id: contrattoId },
    select: { termine_scelta_giorno: true, termine_scelta_fonte: true, deroga_termine_scelta_giorno: true },
  });
  const termine = p ? termineDellaPratica(p) : null;
  return termine && !termineRaggiunto(termine, ora) ? termine : null;
}

export async function runScheduler(referenceDate?: Date, opzioni: OpzioniGiro = {}): Promise<SchedulerReport> {
  const oggi = referenceDate || new Date();

  const report: SchedulerReport = {
    data_esecuzione: oggi.toISOString(),
    pratiche_analizzate: 0,
    solleciti_inviati: 0,
    solleciti_skippati: 0,
    escalation_creati: 0,
    escalation_skippati: 0,
    silenzio_marcati: 0,
    silenzio_evitati_scelta_arrivata: 0,
    silenzio_sospesi_termine_da_verificare: 0,
    silenzio_sospesi_nuovo_noleggio: 0,
    silenzio_evitati_nuovo_noleggio: 0,
    inviti_pagamento_inviati: 0,
    inviti_pagamento_rifiutati: 0,
    inviti_pagamento_esito_incerto: 0,
    inviti_pagamento_sospesi_esito_incerto: 0,
    inviti_pagamento_da_verificare: 0,
    inviti_pagamento_saltati: 0,
    inviti_pagamento_senza_link: 0,
    codici_sconto_scaduti: 0,
    errori: [],
  };

  // Le decisioni le prende il piano (scheduler-piano.service), lo stesso che
  // mostra l'anteprima; qui si caricano i testi e si esegue.
  let regole: RegoleGiro;
  const templateSolleciti = new Map<string, TemplateSollecito>();
  const scriptEscalation = new Map<string, string>();
  let notificaAgenteTemplate: HandlebarsTemplateDelegate;
  try {
    // Un template per ambiente: le pratiche TEST provano il layout nuovo, le LIVE restano su quello in servizio.
    for (const def of SOLLECITO_DEFS) {
      for (const amb of ['LIVE', 'TEST'] as const) {
        templateSolleciti.set(chiaveSollecito(amb, def.tipo), await caricaTemplateSollecito(def.emailKey, amb));
      }
    }
    notificaAgenteTemplate = await loadTemplateFromDb('email.notifica_agente_escalation');
    for (const def of ESCALATION_DEFS) scriptEscalation.set(def.tipo, await loadScriptFromDb(def.scriptKey));
    regole = await leggiRegoleGiro();
  } catch (err) {
    const msg = `Errore caricamento template: ${err instanceof Error ? err.message : String(err)}`;
    report.errori.push(msg);
    console.error(`[Scheduler] ${msg}`);
    return report;
  }

  const contaSaltate = (saltate: AzioneSaltata<{ contratto_nsm_id: string }>[]) => {
    for (const s of saltate) {
      if (s.contatore) report[s.contatore]++;
      console.log(`[Scheduler] Skip ${s.fase}${s.tipo ? ` ${s.tipo}` : ''} per ${s.pratica.contratto_nsm_id}: ${s.motivo}`);
    }
  };

  const piano = await pianificaPraticheSenzaScelta(oggi, regole, prisma);
  report.pratiche_analizzate = piano.pratiche.length;
  console.log(`[Scheduler] ${piano.pratiche.length} pratiche da analizzare (data di riferimento: ${formatDate(oggi)})`);
  for (const pratica of piano.pratiche) {
    if (!pratica.data_scadenza) continue;
    console.log(`[Scheduler] Pratica ${pratica.contratto_nsm_id}: ${diffDays(pratica.data_scadenza, oggi)} giorni a scadenza, termine scelta ${termineDellaPratica(pratica)?.ultimoGiorno ?? 'da verificare'}`);
  }
  contaSaltate(piano.saltate);
  await opzioni.traPianoEdEsecuzione?.('SENZA_SCELTA');

  // --- SOLLECITI EMAIL ---
  for (const { pratica, def, termine } of piano.solleciti) {
    try {
      const cambiato = await sceltaNelFrattempo(pratica.id);
      if (cambiato) {
        report.solleciti_skippati++;
        console.log(`[Scheduler] Skip SOLLECITO ${def.tipo} per ${pratica.contratto_nsm_id}: ${cambiato}`);
        continue;
      }
      const termineAttuale = await termineAlMomentoDelSollecito(pratica.id, oggi);
      if (!termineAttuale) {
        report.solleciti_skippati++;
        console.log(`[Scheduler] Skip SOLLECITO ${def.tipo} per ${pratica.contratto_nsm_id}: nel frattempo il termine della scelta e' cambiato e non e' piu' aperto`);
        continue;
      }
      if (termineAttuale.ultimoGiorno !== termine.ultimoGiorno) {
        console.log(`[Scheduler] SOLLECITO ${def.tipo} per ${pratica.contratto_nsm_id}: termine cambiato nel frattempo (${termine.ultimoGiorno} -> ${termineAttuale.ultimoGiorno}), si comunica quello nuovo`);
      }
      await inviaSollecito(pratica, termineAttuale, { tipo: def.tipo, template: def.emailKey, numero: def.numero }, templateSolleciti.get(chiaveSollecito(ambienteTemplate(pratica.ambiente), def.tipo))!);
      report.solleciti_inviati++;
    } catch (err) {
      const msg = `Errore sollecito ${def.tipo} per ${pratica.contratto_nsm_id}: ${err instanceof Error ? err.message : String(err)}`;
      report.errori.push(msg);
      console.error(`[Scheduler] ${msg}`);
    }
  }

  // --- ESCALATION TELEFONICA ---
  for (const { pratica, def, assegnatario } of piano.escalation) {
    try {
      const cambiato = await sceltaNelFrattempo(pratica.id);
      if (cambiato) {
        report.escalation_skippati++;
        console.log(`[Scheduler] Skip ESCALATION ${def.tipo} per ${pratica.contratto_nsm_id}: ${cambiato}`);
        continue;
      }
      await creaEscalation(pratica, { tipo: def.tipo, script: def.scriptKey }, scriptEscalation.get(def.tipo)!, notificaAgenteTemplate!, assegnatario);
      report.escalation_creati++;
    } catch (err) {
      const msg = `Errore escalation ${def.tipo} per ${pratica.contratto_nsm_id}: ${err instanceof Error ? err.message : String(err)}`;
      report.errori.push(msg);
      console.error(`[Scheduler] ${msg}`);
    }
  }

  // --- TERMINE SCELTA → SILENZIO ---
  // La scrittura resta condizionata: se nel frattempo e' arrivata una scelta
  // non si marca nulla.
  for (const { pratica, termine } of piano.silenzio) {
    try {
      if (await marcaSilenzio(pratica, termine)) {
        report.silenzio_marcati++;
      } else if (await nuovoNoleggioNelFrattempo(pratica.id)) {
        console.log(`[Scheduler] Silenzio NON marcato per ${pratica.contratto_nsm_id}: ${MOTIVO_NUOVO_NOLEGGIO_IN_VERIFICA.toLowerCase()}`);
        report.silenzio_evitati_nuovo_noleggio++;
      } else {
        console.log(`[Scheduler] Silenzio NON marcato per ${pratica.contratto_nsm_id}: nel frattempo e' arrivata una scelta`);
        report.silenzio_evitati_scelta_arrivata++;
      }
    } catch (err) {
      const msg = `Errore silenzio per ${pratica.contratto_nsm_id}: ${err instanceof Error ? err.message : String(err)}`;
      report.errori.push(msg);
      console.error(`[Scheduler] ${msg}`);
    }
  }

  // --- INVITI PAGAMENTO RIACQUISTO (invito a T-26, promemoria a T-23) ---
  try {
    const pianoPagamenti = await pianificaPagamenti(oggi, regole, prisma);
    contaSaltate(pianoPagamenti.saltate);
    await opzioni.traPianoEdEsecuzione?.('PAGAMENTI');

    for (const { pratica, promemoria } of pianoPagamenti.invii) {
      const che = promemoria ? 'promemoria' : 'invito';
      try {
        const cambiato = await pagamentoNelFrattempo(pratica, oggi);
        if (cambiato) {
          report.inviti_pagamento_saltati++;
          console.log(`[Scheduler] Skip ${che} pagamento per ${pratica.contratto_nsm_id}: ${cambiato}`);
          continue;
        }
        // Il link si ricontrolla qui, all'ora vera dell'invio: il piano lo
        // prevede all'istante di riferimento.
        const esito = await inviaInvitoPagamento(pratica, { promemoria });
        if (esito.inviato) {
          // Conta come spedito solo cio' che il provider ha accettato
          if (esito.esito === 'INVIATO') report.inviti_pagamento_inviati++;
          else if (esito.esito === 'RIFIUTATO') report.inviti_pagamento_rifiutati++;
          else report.inviti_pagamento_esito_incerto++;
        } else {
          report.inviti_pagamento_senza_link++;
          console.warn(`[Scheduler] ${che} pagamento NON inviato per ${pratica.contratto_nsm_id}: ${esito.motivo}`);
          await segnalaInvitoBloccato(pratica, esito.motivo, promemoria);
        }
      } catch (err) {
        const msg = `Errore ${che} pagamento per ${pratica.contratto_nsm_id}: ${err instanceof Error ? err.message : String(err)}`;
        report.errori.push(msg);
        console.error(`[Scheduler] ${msg}`);
      }
    }
  } catch (err) {
    const msg = `Errore fase inviti pagamento: ${err instanceof Error ? err.message : String(err)}`;
    report.errori.push(msg);
    console.error(`[Scheduler] ${msg}`);
  }

  // Scadenza automatica codici Sconto Bronze (idempotente: filtra su stato GENERATO)
  try {
  } catch (err) {
    const msg = `Errore scadenza codici sconto: ${err instanceof Error ? err.message : String(err)}`;
    report.errori.push(msg);
    console.error(`[Scheduler] ${msg}`);
  }

  console.log(`[Scheduler] Completato: ${report.solleciti_inviati} solleciti, ${report.escalation_creati} escalation, ${report.silenzio_marcati} silenzio, ${report.inviti_pagamento_inviati} inviti pagamento (${report.inviti_pagamento_rifiutati} rifiutati, ${report.inviti_pagamento_esito_incerto} esito incerto, ${report.inviti_pagamento_sospesi_esito_incerto + report.inviti_pagamento_da_verificare} sospesi, ${report.inviti_pagamento_saltati} saltati, ${report.inviti_pagamento_senza_link} senza link), ${report.codici_sconto_scaduti} codici sconto scaduti, ${report.errori.length} errori`);
  return report;
}


/**
 * Restituisce un token di accesso cliente valido, rigenerandolo se quello
 * salvato e' scaduto.
 *
 * Serve perche' il token nasce con scadenza T-JWT_EXPIRES_OFFSET_DAYS al
 * momento della comunicazione iniziale, mesi prima: se nel frattempo e'
 * scaduto, ogni link successivo porterebbe il cliente alla pagina "Termini di
 * gestione scaduti" invece che alla sua pratica.
 *
 * Non estende mai oltre la finestra di gestione (il piu' tardi fra scadenza
 * meno JWT_EXPIRES_OFFSET_DAYS e fine del giorno di scelta): se e' gia'
 * passata restituisce null, perche' a quel punto un link non deve funzionare.
 */
async function tokenClienteValido(pratica: any): Promise<string | null> {
  const exp = await scadenzaLinkSecondi(pratica);
  if (exp === null || exp * 1000 <= Date.now()) return null;

  // Si riusa solo se e' di questa pratica e dura quanto deve: un link
  // storico che muore prima della fine del giorno di scelta (il T-21
  // scadeva all'01:00 dell'ultimo giorno) viene sostituito. Il vecchio
  // resta valido fino alla sua scadenza: nessun link gia' consegnato cambia.
  if (tokenSalvatoRiusabile(pratica, exp, new Date())) return pratica.token_accesso_cliente;

  const token = jwt.sign(
    { contratto_eol_id: pratica.id, cliente_id: pratica.cliente_id, exp },
    JWT_SECRET,
  );
  await prisma.contratto_EOL.update({
    where: { id: pratica.id },
    data: { token_accesso_cliente: token },
  });
  pratica.token_accesso_cliente = token;
  console.log(`[Scheduler] Token cliente rigenerato per ${pratica.contratto_nsm_id} (scade ${new Date(exp * 1000).toISOString().slice(0, 10)})`);
  return token;
}

/**
 * Oggetto del sollecito. Con il layout di dicembre 2026 cambia per ogni
 * momento e riporta il termine che il messaggio comunica (gg/mm/aaaa); con un
 * template di prima resta quello di sempre, uguale per i quattro.
 */
export function oggettoSollecito(
  layout: LayoutSollecito,
  numero: number,
  v: { contrattoGrenke: string; termine: string; scadenza: string },
): string {
  if (layout === 'PRECEDENTE') return `Promemoria: contratto n. ${v.contrattoGrenke} in scadenza il ${v.scadenza}`;
  switch (numero) {
    case 1: return `Contratto ${v.contrattoGrenke} — promemoria per la scelta entro il ${v.termine}`;
    case 2: return `Contratto ${v.contrattoGrenke} — siamo in attesa della Sua scelta`;
    case 3: return `Contratto ${v.contrattoGrenke} — si avvicina il termine del ${v.termine}`;
    default: return `Contratto ${v.contrattoGrenke} — ultimo promemoria, scelta entro il ${v.termine}`;
  }
}

async function inviaSollecito(
  pratica: any,
  termine: TermineScelta,
  cfg: { tipo: string; template: string; numero: number },
  template: TemplateSollecito,
): Promise<void> {
  const dataScadenza = new Date(pratica.data_scadenza);

  const optOutToken = jwt.sign(
    { cliente_id: pratica.cliente_id, action: 'opt-out' },
    JWT_SECRET,
    { expiresIn: '365d' },
  );

  const beniFormatted = formatBeniLista(pratica.beni_json);
  const riacquistoParziale = isRiacquistoParziale(pratica.beni_esclusi_json);
  const beniRiacquisto = formatBeniInclusi(pratica.beni_json, pratica.beni_esclusi_json);
  const beniDaRestituire = beniEsclusi(pratica.beni_json, pratica.beni_esclusi_json).map(formatBene).join(', ');

  const tokenValido = await tokenClienteValido(pratica);
  const linkAreaCliente = tokenValido
    ? `${FRONTEND_URL}/pratica/${tokenValido}`
    : FRONTEND_URL;

  // Flag "Opzione Rinnovo attiva": quando è OFF i solleciti nascondono la riga rinnovo.
  const opzioneRinnovoAttiva = await configService.getBooleano('flags.abilita_opzione_rinnovo', true);


  const sconto = await variabiliSconto(pratica);
  // Totale IVA inclusa del prezzo di acquisto: lo stesso conto al centesimo di
  // importiRiacquisto (e della prima comunicazione).
  const prezzoIvato = await ivaSuNetto(Number(pratica.pricing_riacquisto));
  const ivaPercentuale = await configService.getNumero('pricing.iva_percentuale', 22);
  const deadline = formatGiornoIt(termine.ultimoGiorno);

  const templateVars = {
    ...sconto,
    opzione_rinnovo_attiva: opzioneRinnovoAttiva,
    num_opzione_nuovo_noleggio: opzioneRinnovoAttiva ? 5 : 4,
    num_opzione_riacquisto: opzioneRinnovoAttiva ? 2 : 1,
    num_opzione_contatto: opzioneRinnovoAttiva ? 3 : 2,
    num_opzione_restituzione: opzioneRinnovoAttiva ? 4 : 3,
    ragione_sociale: pratica.cliente.ragione_sociale,
    numero_contratto_nsm: pratica.contratto_nsm_id,
    numero_contratto_grenke: pratica.contratto_grenke_id,
    data_scadenza: formatDate(dataScadenza),
    beni: beniFormatted,
    riacquisto_parziale: riacquistoParziale,
    beni_riacquisto: beniRiacquisto,
    beni_da_restituire: beniDaRestituire,
    monte_canoni: formatEur(Number(pratica.monte_canoni)),
    pricing_riacquisto: formatEur(Number(pratica.pricing_riacquisto)),
    pricing_riacquisto_ivato: formatEur(prezzoIvato.importo_totale),
    iva_percentuale: ivaPercentuale.toLocaleString('it-IT'),
    valore_gift_card: formatEur(Number(pratica.valore_gift_card)),
    valore_sconto_bronze: formatEur(Number(pratica.valore_gift_card)),
    link_area_cliente: linkAreaCliente,
    // Lo stesso giorno della comunicazione iniziale, letto dalla pratica.
    deadline_decisione: deadline,
    link_opt_out: `${BACKEND_URL}/api/clienti/opt-out?token=${optOutToken}`,
  };

  const html = template.compila(templateVars);
  const oggetto = oggettoSollecito(template.layout, cfg.numero, {
    contrattoGrenke: pratica.contratto_grenke_id, termine: deadline, scadenza: formatDate(dataScadenza),
  });

  const sendResult = await emailProviderPerAmbiente(pratica.ambiente).send(pratica.cliente.email, oggetto, html);

  await prisma.comunicazione.create({
    data: {
      contratto_eol_id: pratica.id,
      tipo: cfg.tipo,
      canale: 'EMAIL',
      destinatario: pratica.cliente.email,
      oggetto,
      corpo_html: html,
      data_invio: new Date(),
      esito_invio: sendResult.success ? 'INVIATO' : 'ERRORE',
    },
  });

  await registraEvento(pratica.id, 'SISTEMA', 'SCHEDULER', 'COMUNICAZIONE_INVIATA', {
    tipo: cfg.tipo,
    canale: 'EMAIL',
    destinatario: pratica.cliente.email,
    esito: sendResult.success ? 'INVIATO' : 'ERRORE',
  });

  if (sendResult.success) {
    console.log(`[Scheduler] Sollecito ${cfg.tipo} inviato a ${pratica.cliente.email} per ${pratica.contratto_nsm_id}`);
  } else {
    console.warn(`[Scheduler] Sollecito ${cfg.tipo} ERRORE SMTP per ${pratica.contratto_nsm_id}: ${sendResult.error}`);
  }
}

async function creaEscalation(
  pratica: any,
  cfg: { tipo: string; script: string },
  scriptText: string,
  notificaTemplate: HandlebarsTemplateDelegate,
  assegnatario?: Awaited<ReturnType<typeof assegnatarioEscalation>>,
): Promise<void> {
  const monteCanoni = Number(pratica.monte_canoni);
  // Chi riceve il task lo decide il piano (agente, o capo area al T-35 sopra
  // i 5.000 euro); chiamata da sola, lo si ricalcola con la stessa regola.
  const scelto = assegnatario !== undefined ? assegnatario : await assegnatarioEscalation(pratica, cfg.tipo, prisma);
  if (!scelto) {
    throw new Error(`Nessun agente assegnato per pratica ${pratica.contratto_nsm_id}`);
  }
  const assegnatoAId = scelto.id;
  const nomeAgente = scelto.nome;
  const emailAgente = scelto.email;

  const task = await prisma.task_Escalation.create({
    data: {
      contratto_eol_id: pratica.id,
      tipo: cfg.tipo,
      assegnato_a_id: assegnatoAId,
      stato: 'DA_CHIAMARE',
    },
  });

  await registraEvento(pratica.id, 'SISTEMA', 'SCHEDULER', 'TASK_ESCALATION_CREATO', {
    tipo: cfg.tipo,
    task_id: task.id,
    assegnato_a: nomeAgente,
  });

  console.log(`[Scheduler] Task_Escalation ${cfg.tipo} creato per ${pratica.contratto_nsm_id}, assegnato a ${nomeAgente}`);

  // Condizionato sullo stato attuale, non su quello letto all'inizio del
  // giro: una scelta arrivata nel frattempo non va riportata indietro.
  await prisma.contratto_EOL.updateMany({
    where: { id: pratica.id, stato: 'COMUNICAZIONE_INVIATA' },
    data: { stato: 'IN_ATTESA_DECISIONE' },
  });

  const colorMap: Record<string, { bg: string; fg: string; label: string }> = {
    T_50: { bg: '#f0fdf4', fg: '#16a34a', label: 'PRIORITÀ NORMALE' },
    T_40: { bg: '#fefce8', fg: '#ca8a04', label: 'PRIORITÀ MEDIA' },
    T_35: { bg: '#fef2f2', fg: '#dc2626', label: 'PRIORITÀ ALTA' },
  };
  const color = colorMap[cfg.tipo] ?? colorMap['T_50']!;

  const beniFormatted = formatBeniLista(pratica.beni_json);
  const riacquistoParziale = isRiacquistoParziale(pratica.beni_esclusi_json);
  const beniRiacquisto = formatBeniInclusi(pratica.beni_json, pratica.beni_esclusi_json);
  const beniDaRestituire = beniEsclusi(pratica.beni_json, pratica.beni_esclusi_json).map(formatBene).join(', ');

  const storico = pratica.comunicazioni.map((c: any) => ({
    data: formatDate(new Date(c.data_invio)),
    tipo: c.tipo,
    esito: c.esito_invio,
  }));

  const scriptInline = scriptText
    .replace(/\[NOME AGENTE\]/g, nomeAgente)
    .replace(/\[NOME\]/g, nomeAgente)
    .replace(/\[CONTRATTO_NSM\]/g, pratica.contratto_nsm_id)
    .replace(/\[BENI\]/g, beniFormatted)
    .replace(/\[DATA_SCADENZA\]/g, formatDate(new Date(pratica.data_scadenza)))
    .replace(/\[DEADLINE\]/g, (() => {
      const t = termineDellaPratica(pratica);
      return t ? formatGiornoIt(t.ultimoGiorno) : 'da verificare in scheda pratica';
    })())
    .replace(/\[VALORE_GIFT_CARD\]/g, formatEur(Number(pratica.valore_gift_card)))
    .replace(/\[PRICING_RIACQUISTO\]/g, formatEur(Number(pratica.pricing_riacquisto)))
    .replace(/\[EMAIL\]/g, pratica.cliente.email)
    .replace(/\[CANONE_MENSILE\]/g, formatEur(Number(pratica.canone_mensile)))
    .replace(/\[CANONE_6_MESI\]/g, formatEur(Number(pratica.canone_mensile) * 6))
    .replace(/^# .+$/gm, '')
    .replace(/^## /gm, '')
    .replace(/\*\*/g, '')
    .replace(/^- /gm, '• ')
    .trim();

  const templateVars = {
    nome_agente: nomeAgente,
    ragione_sociale: pratica.cliente.ragione_sociale,
    referente_nome: pratica.cliente.referente_nome || pratica.cliente.ragione_sociale,
    telefono: pratica.cliente.telefono || 'N/D',
    email_cliente: pratica.cliente.email,
    numero_contratto_nsm: pratica.contratto_nsm_id,
    numero_contratto_grenke: pratica.contratto_grenke_id,
    data_scadenza: formatDate(new Date(pratica.data_scadenza)),
    monte_canoni: formatEur(monteCanoni),
    beni: beniFormatted,
    riacquisto_parziale: riacquistoParziale,
    beni_riacquisto: beniRiacquisto,
    beni_da_restituire: beniDaRestituire,
    storico_comunicazioni: storico,
    tipo_escalation: `Tentativo ${cfg.tipo.replace('T_', 'T-')}`,
    colore_priorita: color.fg,
    colore_priorita_bg: color.bg,
    etichetta_priorita: color.label,
    script_chiamata: scriptInline,
    link_task: `${FRONTEND_URL}/backoffice/task-escalation`,
  };

  const html = notificaTemplate(templateVars);
  const oggetto = `[${color.label}] Escalation telefonica ${cfg.tipo.replace('T_', 'T-')} — ${pratica.cliente.ragione_sociale} (${pratica.contratto_nsm_id})`;

  const sendResult = await emailProviderPerAmbiente(pratica.ambiente).send(emailAgente, oggetto, html);

  if (sendResult.success) {
    console.log(`[Scheduler] Notifica escalation inviata a ${emailAgente}`);
  } else {
    console.warn(`[Scheduler] Errore invio notifica escalation a ${emailAgente}: ${sendResult.error}`);
  }
}

async function marcaSilenzio(pratica: any, termine: TermineScelta): Promise<boolean> {
  // Scrittura condizionata: se nel frattempo e' arrivata una scelta non si
  // marca nulla, e non partono ne' audit ne' avvisi.
  if (!(await marcaSilenzioSeAncoraSenzaScelta(pratica.id, termine.ultimoGiorno))) return false;

  await registraEvento(pratica.id, 'SISTEMA', 'SCHEDULER', 'SILENZIO_DEFINITO', {
    stato_precedente: pratica.stato,
    stato_nuovo: STATO_SILENZIO,
    motivo: `Nessuna scelta entro il termine del ${formatGiornoIt(termine.ultimoGiorno)} (chiuso alle ${termine.chiusuraEsclusiva.toISOString()})`,
    termine_scelta_giorno: termine.ultimoGiorno,
    termine_scelta_fonte: pratica.termine_scelta_fonte,
  });

  const backofficeUsers = await prisma.utente_NSM.findMany({
    where: { ruolo: { in: ['BACKOFFICE_INTERNO', 'ADMIN'] }, attivo: true },
  });

  for (const user of backofficeUsers) {
    const html = `
      <h2>Pratica marcata come SILENZIO — Perdita definitiva</h2>
      <p><strong>Contratto:</strong> ${pratica.contratto_nsm_id} (${pratica.contratto_grenke_id})</p>
      <p><strong>Cliente:</strong> ${pratica.cliente.ragione_sociale} (P.IVA ${pratica.cliente.piva})</p>
      <p><strong>Scadenza:</strong> ${formatDate(new Date(pratica.data_scadenza))}</p>
      <p><strong>Monte canoni:</strong> €${formatEur(Number(pratica.monte_canoni))}</p>
      <p><strong>Termine della scelta:</strong> ${formatGiornoIt(termine.ultimoGiorno)}</p>
      <p>Il cliente non ha comunicato alcuna decisione entro il termine. Il contratto proseguirà in proroga automatica Grenke.</p>
    `;
    await emailProviderPerAmbiente(pratica.ambiente).send(
      user.email,
      `[SILENZIO] Pratica ${pratica.contratto_nsm_id} — Perdita definitiva`,
      html,
    );
  }

  console.log(`[Scheduler] Pratica ${pratica.contratto_nsm_id} marcata SILENZIO_PERDITA_DEFINITIVA`);
  return true;
}

/**
 * Invito non spedito per mancanza di un link valido: lo si dice al backoffice
 * (audit sulla pratica + mail interna), una volta sola per pratica, invece di
 * mandare al cliente un pulsante che porta alla homepage.
 */
async function segnalaInvitoBloccato(pratica: any, motivo: string, promemoria: boolean): Promise<void> {
  const giaSegnalato = await prisma.audit_Event.findFirst({
    where: { contratto_eol_id: pratica.id, azione: 'INVITO_PAGAMENTO_BLOCCATO' },
    select: { id: true },
  });
  if (giaSegnalato) return;

  await registraEvento(pratica.id, 'SISTEMA', 'SCHEDULER', 'INVITO_PAGAMENTO_BLOCCATO', {
    tipo: promemoria ? 'INVITO_PAGAMENTO_PROMEMORIA' : 'INVITO_PAGAMENTO',
    motivo,
  });

  const backofficeUsers = await prisma.utente_NSM.findMany({
    where: { ruolo: { in: ['BACKOFFICE_INTERNO', 'ADMIN'] }, attivo: true },
  });
  const html = `
    <h2>Invito al pagamento NON inviato</h2>
    <p><strong>Pratica:</strong> ${pratica.contratto_nsm_id} (${pratica.contratto_grenke_id})</p>
    <p><strong>Motivo:</strong> ${motivo}</p>
    <p>Il cliente ha scelto il riacquisto ma il sistema non ha un link valido alla sua pratica:
    l'invito non e' partito, per non mandarlo a una pagina generica. Verifica la pratica dal backoffice.</p>
  `;
  for (const user of backofficeUsers) {
    await emailProviderPerAmbiente(pratica.ambiente).send(
      user.email,
      `[PAGAMENTO] Invito non inviato — pratica ${pratica.contratto_nsm_id}`,
      html,
      { cc: null },
    );
  }
}

/**
 * `inviato`: la mail e' stata passata al provider e il tentativo e' registrato
 * (comunicazione e audit). `esito` e' quello scritto nella comunicazione:
 *  - INVIATO: il provider l'ha accettata;
 *  - RIFIUTATO: rifiuto esplicito documentato, la mail non e' partita (prima
 *    del Sprint 2A un invio fallito era ERRORE, senza distinguere il timeout);
 *  - INCERTO: eccezione, rete caduta, timeout o errore del server; il
 *    provider potrebbe averla accettata.
 * Solo INVIATO e' un invio riuscito.
 */
export type EsitoInvioProvider = 'INVIATO' | 'RIFIUTATO' | 'INCERTO';
type EsitoInvito =
  | { inviato: true; esito: EsitoInvioProvider }
  | { inviato: false; motivo: string };

async function inviaInvitoPagamento(pratica: any, opts?: {
  promemoria?: boolean;
  /** Link gia' pronto e tracciato da chi chiama («Richiesta di pagamento»). Senza, lo trova o lo firma tokenClienteValido. */
  token?: string;
}): Promise<EsitoInvito> {
  const promemoria = opts?.promemoria === true;

  // Prima di tutto il link: senza un link valido alla pratica non si spedisce
  // (prima si ripiegava sulla homepage, cioe' su un pulsante che non porta a pagare).
  const tokenPagamento = opts?.token ?? await tokenClienteValido(pratica);
  if (!tokenPagamento) {
    return {
      inviato: false,
      motivo: 'nessun link valido alla pratica (la finestra del link e\' chiusa o la pratica non ha una data di scadenza)',
    };
  }
  const linkPagamento = `${FRONTEND_URL}/pratica/${tokenPagamento}/riacquisto`;

  const invitoPagamentoTemplate = await loadTemplateFromDb('email.invito_pagamento');

  const beniFormatted = formatBeniLista(pratica.beni_json);
  const riacquistoParziale = isRiacquistoParziale(pratica.beni_esclusi_json);
  const beniRiacquisto = formatBeniInclusi(pratica.beni_json, pratica.beni_esclusi_json);
  const beniDaRestituire = beniEsclusi(pratica.beni_json, pratica.beni_esclusi_json).map(formatBene).join(', ');

  // Importi dal punto unico: sono gli stessi che il cliente trova nell'area
  // riservata e che gli verranno addebitati, sconto compreso. Qui c'era una
  // copia della moltiplicazione per l'IVA.
  const importi = await importiRiacquisto(pratica);
  const netto = importi.importo_netto;
  const iva = importi.importo_iva;
  const totale = importi.importo_totale;

  // Carta non disponibile per QUESTA pratica (flag spento, o chiave Stripe di
  // modalita' diversa dall'ambiente della pratica) → la mail include le
  // coordinate per il bonifico. Stessa regola della guardia del checkout.
  const pagamentoOnlineAttivo = await pagamentoOnlineAttivoPer('STRIPE', pratica.ambiente);

  // Termine per l'accredito (T-21): oltre questa data scatta la proroga Grenke di 6 mesi.
  // Stesso calcolo del controllo prima dell'invio e della validita' del link.
  // Con una deroga del backoffice (Sprint 1D) e' il giorno della deroga.
  const giornoTermine = (await terminePagamentoPratica(pratica))!.ultimoGiorno;

  const templateVars = {
    data_termine_bonifico: formatGiornoIt(giornoTermine),
    ragione_sociale: pratica.cliente.ragione_sociale,
    numero_contratto_nsm: pratica.contratto_nsm_id,
    numero_contratto_grenke: pratica.contratto_grenke_id,
    data_scadenza: formatDate(new Date(pratica.data_scadenza)),
    beni: beniFormatted,
    riacquisto_parziale: riacquistoParziale,
    beni_riacquisto: beniRiacquisto,
    beni_da_restituire: beniDaRestituire,
    pricing_netto: formatEur(netto),
    pricing_iva: formatEur(iva),
    pricing_totale: formatEur(totale),
    link_pagamento: linkPagamento,
    pagamento_online_attivo: pagamentoOnlineAttivo,
    pagamento_intestatario: await configService.getTesto('pagamenti.intestatario', 'Integra Systems S.r.l.'),
    pagamento_iban: await configService.getTesto('pagamenti.iban', 'IT96S0853001002000000267119'),
    pagamento_banca: await configService.getTesto('pagamenti.banca', 'Banca d\'Alba'),
    promemoria,
  };

  const html = invitoPagamentoTemplate(templateVars);
  const oggetto = promemoria
    ? `Promemoria: pagamento riacquisto beni (contratto ${pratica.contratto_grenke_id})`
    : `Riacquisto beni — Procedi con il pagamento (contratto ${pratica.contratto_grenke_id})`;

  // Un'eccezione del provider e' un esito incerto: la mail potrebbe essere
  // stata accettata prima che la risposta si perdesse. Si registra come tale,
  // sia nel giro notturno sia per «Richiesta di pagamento»: prima, nel giro,
  // diventava un errore del giro senza traccia nello storico, e la notte dopo
  // il primo invito ripartiva (possibile doppione).
  let sendResult: SendResult;
  try {
    sendResult = await emailProviderPerAmbiente(pratica.ambiente).send(pratica.cliente.email, oggetto, html);
  } catch (err) {
    // Il testo dell'errore resta nel log del server, non nell'audit ne' all'operatore
    console.warn(`[Scheduler] Eccezione del provider email per ${pratica.contratto_nsm_id}: ${err instanceof Error ? err.message : String(err)}`);
    sendResult = { success: false, error: 'eccezione del provider', esitoIncerto: true };
  }
  const esito: EsitoInvioProvider = sendResult.success ? 'INVIATO' : sendResult.esitoIncerto ? 'INCERTO' : 'RIFIUTATO';

  await prisma.comunicazione.create({
    data: {
      contratto_eol_id: pratica.id,
      tipo: promemoria ? 'INVITO_PAGAMENTO_PROMEMORIA' : 'INVITO_PAGAMENTO',
      canale: 'EMAIL',
      destinatario: pratica.cliente.email,
      oggetto,
      corpo_html: html,
      data_invio: new Date(),
      esito_invio: esito,
    },
  });

  await registraEvento(pratica.id, 'SISTEMA', 'SCHEDULER', promemoria ? 'PROMEMORIA_PAGAMENTO_INVIATO' : 'INVITO_PAGAMENTO_INVIATO', {
    canale: 'EMAIL',
    destinatario: pratica.cliente.email,
    esito,
    ...(esito === 'INVIATO' ? {} : { causa: esito === 'INCERTO' ? 'ECCEZIONE_PROVIDER' : 'RIFIUTO_PROVIDER' }),
  });

  if (esito === 'INVIATO') {
    console.log(`[Scheduler] Invito pagamento inviato a ${pratica.cliente.email} per ${pratica.contratto_nsm_id}`);
  } else if (esito === 'INCERTO') {
    console.warn(`[Scheduler] Invito pagamento ESITO INCERTO per ${pratica.contratto_nsm_id}: ${sendResult.error}`);
  } else {
    console.warn(`[Scheduler] Invito pagamento RIFIUTATO per ${pratica.contratto_nsm_id}: ${sendResult.error}`);
  }
  return { inviato: true, esito };
}

export function startSchedulerCron(): void {
  // Monitor casella info@: polling IMAP (sola lettura) + digest mattutino
  cron.schedule('*/15 * * * *', async () => {
    try {
      await monitorTick();
    } catch (err) {
      console.error('[Monitor] Errore tick:', err);
    }
  });
  console.log('[Scheduler] Monitor casella info@ registrato: ogni 15 minuti');

  cron.schedule('0 2 * * *', async () => {
    console.log(`[Scheduler] Esecuzione programmata alle ${new Date().toISOString()}`);
    try {
      await runScheduler();
    } catch (err) {
      console.error('[Scheduler] Errore esecuzione programmata:', err);
    }
  });
  console.log('[Scheduler] Cron job registrato: 0 2 * * * (ogni giorno alle 02:00)');
}

/**
 * Manda l'invito al pagamento di una pratica su richiesta dell'operatore,
 * senza aspettare il T-26.
 *
 * E' la STESSA funzione che usa lo scheduler, cosi' cio' che parte a mano e'
 * identico a cio' che parte da solo — link di pagamento compreso.
 *
 * Vale anche in ambiente LIVE: in quel caso sta chiedendo dei soldi a
 * un'azienda vera, quindi chi chiama deve avere chiesto esplicitamente questa
 * cosa. I controlli qui sotto restano l'ultima difesa contro l'invio a
 * qualcuno che non ha scelto il riacquisto.
 *
 * Esito (Sprint 2A): `ok` solo se il provider ha accettato la mail. Un rifiuto
 * o un'eccezione del provider danno `invio_fallito`, con il tentativo
 * registrato nello storico (comunicazione con esito RIFIUTATO se rifiutata,
 * INCERTO se il provider potrebbe averla accettata) e nell'audit.
 * Se serviva un link nuovo, e' gia' salvato e tracciato prima dell'invio e
 * resta disponibile; il precedente vale fino alla sua scadenza.
 */
export async function inviaRichiestaPagamento(
  contrattoId: string,
  opts?: { promemoria?: boolean; operatoreId?: string; operatoreRuolo?: string; forza?: boolean },
): Promise<
  | { ok: true; ambiente: string; link_riemesso: boolean }
  | { ok: false; errore: string; invio_fallito?: true; link_riemesso?: boolean }
> {
  const pratica = await prisma.contratto_EOL.findUnique({
    where: { id: contrattoId },
    include: { cliente: true },
  });
  if (!pratica) return { ok: false, errore: 'Pratica non trovata' };

  if (!['DECISIONE_RIACQUISTO', 'DECISIONE_RIACQUISTO_IN_CORSO'].includes(pratica.stato)) {
    return {
      ok: false,
      errore: `Stato "${pratica.stato}": l'invito al pagamento si manda a chi ha scelto il riacquisto. Registra prima la decisione.`,
    };
  }
  if (!pratica.data_scadenza) {
    return { ok: false, errore: 'La pratica non ha una data di scadenza: il link di pagamento non puo\' essere generato' };
  }

  // Stesso controllo del giro notturno (Sprint 2A): termine per pagare
  // effettivo, deroga del backoffice compresa; bonifico gia' dichiarato;
  // pagamento completato. Prima qui si guardava solo la finestra del link, che
  // segue anche il termine di scelta: con quello prorogato, o con un bonifico
  // dichiarato, la mail chiedeva di pagare e l'area cliente il pagamento lo
  // rifiutava.
  const ora = new Date();
  const motivo = await motivoPerNonInvitare(pratica, ora, prisma);
  if (motivo) {
    const termine = await terminePagamentoPratica(pratica);
    if (termine && termineRaggiunto(termine, ora)) {
      return {
        ok: false,
        errore: `Il termine per il pagamento era il ${formatGiornoIt(termine.ultimoGiorno)}`
          + `${pratica.deroga_termine_pagamento_giorno ? ' (deroga del backoffice)' : ''}, fino a fine giornata ora di Roma: `
          + 'il cliente non puo\' piu\' pagare online e la richiesta non parte. Per riaprirlo serve una deroga al termine per il pagamento, '
          + 'dalla sezione "Scadenze e deroghe".',
      };
    }
    return { ok: false, errore: `Richiesta non inviata: ${motivo}.` };
  }
  // Solo lettura: una richiesta rifiutata non deve firmare link. Il link si
  // firma, se serve, soltanto quando la mail parte davvero (inviaInvitoPagamento).
  const link = await statoLinkCliente(pratica, ora);
  if (!link.valido) {
    return { ok: false, errore: `Il link di pagamento non sarebbe valido: ${link.motivo}` };
  }

  // Chi ha dichiarato che attivera' un nuovo noleggio e ha ancora tempo non va
  // messo a pagare: pagherebbe il prezzo pieno e poi, a contratto firmato,
  // avremmo incassato piu' del dovuto. Si puo' forzare, ma consapevolmente.
  if (nuovoNoleggioInVerifica(pratica) && !opts?.forza) {
    const { prezzoRiacquisto: __pr, scontoAncoraInTempo } = await import('./pricing.service.js');
    const limite = (await __pr(pratica)).data_limite;
    if (limite && scontoAncoraInTempo(limite)) {
      return {
        ok: false,
        errore: `Il cliente ha dichiarato che attivera' un nuovo noleggio e ha tempo fino al ${limite.toLocaleDateString('it-IT')}: chiedendo il pagamento ora pagherebbe il prezzo pieno. Conferma prima la firma del nuovo contratto, oppure forza l'invio.`,
      };
    }
  }

  // Link: se quello salvato non arriva alla fine della finestra se ne emette
  // uno nuovo PRIMA dell'invio, con la tracciabilita' di «Riemetti link»
  // (Sprint 1D): token salvato, riga nello storico delle scadenze ed evento
  // LINK_CLIENTE_RIEMESSO nella stessa transazione, senza il token nell'audit.
  // Se poi la mail fallisce il link nuovo resta li' (scheda, «Link di
  // pagamento»), il precedente vale fino alla sua scadenza, e un nuovo
  // tentativo lo riusa senza un'altra riemissione.
  let token: string | null = pratica.token_accesso_cliente;
  let linkRiemesso = false;
  if (!link.esistente) {
    const { applicaModifica, ModificaRifiutata } = await import('./scadenze-pratica.service.js');
    try {
      const riemissione = await applicaModifica(
        pratica.id,
        { azione: 'RIEMISSIONE_LINK' },
        `Link nuovo per la ${opts?.promemoria ? 'richiesta di pagamento (promemoria)' : 'richiesta di pagamento'}: quello salvato non arrivava alla fine della finestra`,
        { id: opts?.operatoreId ?? 'system', ruolo: opts?.operatoreRuolo ?? 'BACKOFFICE' },
        undefined,
        ora,
      );
      linkRiemesso = riemissione.riemesso === true;
    } catch (err) {
      if (err instanceof ModificaRifiutata) return { ok: false, errore: err.message };
      throw err;
    }
    token = (await prisma.contratto_EOL.findUniqueOrThrow({
      where: { id: pratica.id }, select: { token_accesso_cliente: true },
    })).token_accesso_cliente;
  }
  if (!token) return { ok: false, errore: 'La pratica non ha un link valido: riemettilo dalla sezione "Scadenze e deroghe"' };

  // Finestra di pagamento: da qui il cliente puo' pagare online anche prima
  // del T-26 (l'area cliente la legge in finestraPagamentoAperta). Dice che il
  // pagamento e' possibile, NON che la mail sia arrivata: quello lo dicono
  // l'esito della comunicazione e l'audit dell'invio. Resta aperta anche se
  // la mail fallisce, perche' il link si puo' dare al telefono. Si segna solo
  // la prima volta, per conservare la data in cui e' stata davvero aperta.
  if (!pratica.pagamento_anticipato_il) {
    await prisma.contratto_EOL.update({
      where: { id: pratica.id },
      data: { pagamento_anticipato_il: new Date() },
    });
  }

  const esito = await inviaInvitoPagamento(pratica, { promemoria: opts?.promemoria, token });
  if (!esito.inviato) return { ok: false, errore: `Invito non inviato: ${esito.motivo}`, link_riemesso: linkRiemesso };

  await registraEvento(pratica.id, 'BACKOFFICE', opts?.operatoreId ?? 'system', 'MODIFICA_BACKOFFICE', {
    sotto_azione: opts?.promemoria ? 'PROMEMORIA_PAGAMENTO_MANUALE' : 'INVITO_PAGAMENTO_MANUALE',
    ambiente: pratica.ambiente,
    destinatario: pratica.cliente.email,
    esito_invio: esito.esito,
    ...(esito.esito === 'INVIATO' ? {} : { causa: esito.esito === 'INCERTO' ? 'ECCEZIONE_PROVIDER' : 'RIFIUTO_PROVIDER' }),
    link_riemesso: linkRiemesso,
    // Il pagamento online e' aperto per il cliente; non e' una prova d'invio (vedi esito_invio)
    finestra_pagamento_aperta: true,
  });

  if (esito.esito !== 'INVIATO') {
    const dove = linkRiemesso
      ? 'Il link di pagamento nuovo e\' gia\' pronto in «Link di pagamento»'
      : 'Il link di pagamento resta quello in «Link di pagamento»';
    return {
      ok: false,
      invio_fallito: true,
      link_riemesso: linkRiemesso,
      errore: esito.esito === 'INCERTO'
        // Il provider potrebbe averla accettata: riprovare puo' dare un doppione
        ? 'Non e\' certo che la mail sia partita: il servizio di posta non ha dato una risposta. '
          + 'Il tentativo e\' registrato nello storico della pratica come esito incerto. '
          + `${dove}: prima di riprovare chiedi al cliente se l'ha ricevuta, altrimenti potrebbe arrivargli due volte.`
        : 'La mail non e\' partita: il servizio di posta ha rifiutato l\'invio. '
          + 'Il tentativo e\' registrato nello storico della pratica. '
          + `${dove}: puoi riprovare piu' tardi o darlo al cliente al telefono.`,
    };
  }
  return { ok: true, ambiente: pratica.ambiente, link_riemesso: linkRiemesso };
}

/**
 * Il link di pagamento della pratica, da dare al cliente a voce o per messaggio.
 *
 * E' lo stesso indirizzo che finisce nella mail di invito, ricavato dallo
 * stesso token: cosi' l'operatore al telefono non detta qualcosa di diverso da
 * quello che il cliente si ritrova in casella.
 *
 * Solo lettura (Sprint 1D): restituisce il link SALVATO, con la sua scadenza
 * vera, e non firma mai nulla. Prima, se il token salvato durava meno della
 * finestra, lo riemetteva e lo salvava senza anteprima, motivazione o audit;
 * ora la riemissione e' un'azione distinta della sezione "Scadenze e deroghe".
 * `piu_corto` segnala un link che chiude prima della finestra (per esempio
 * dopo una deroga): funziona, ma va riemesso se serve che duri di piu'.
 */
export async function linkPagamentoPratica(
  contrattoId: string,
  ora: Date = new Date(),
): Promise<
  | { ok: true; link: string; scade: string; finestra_fino_a: string; piu_corto: boolean }
  | { ok: false; errore: string; da_riemettere?: boolean }
> {
  const pratica = await prisma.contratto_EOL.findUnique({ where: { id: contrattoId } });
  if (!pratica) return { ok: false, errore: 'Pratica non trovata' };
  if (!pratica.data_scadenza) return { ok: false, errore: 'La pratica non ha una data di scadenza' };

  const exp = await scadenzaLinkSecondi(pratica);
  if (exp === null || exp * 1000 <= ora.getTime()) {
    return {
      ok: false,
      errore: 'Il contratto e\' troppo vicino alla scadenza (o gia\' scaduto): non e\' piu\' possibile dare un link valido',
    };
  }

  let expSalvato: number | null = null;
  if (pratica.token_accesso_cliente) {
    try {
      const salvato = jwt.verify(pratica.token_accesso_cliente, JWT_SECRET, {
        clockTimestamp: Math.floor(ora.getTime() / 1000),
      }) as { contratto_eol_id?: string; exp?: number };
      if (salvato.contratto_eol_id === pratica.id && typeof salvato.exp === 'number') expSalvato = salvato.exp;
    } catch { /* scaduto o non valido: si tratta come assente */ }
  }
  if (expSalvato === null) {
    return {
      ok: false,
      da_riemettere: true,
      errore: 'Il link salvato non e\' piu\' valido. Riemettilo dalla sezione "Scadenze e deroghe" (con anteprima e motivazione).',
    };
  }

  return {
    ok: true,
    link: `${FRONTEND_URL}/pratica/${pratica.token_accesso_cliente}/riacquisto`,
    scade: new Date(expSalvato * 1000).toISOString(),
    finestra_fino_a: new Date(exp * 1000).toISOString(),
    piu_corto: expSalvato < exp,
  };
}
