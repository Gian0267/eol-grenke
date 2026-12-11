import cron from 'node-cron';
import Handlebars from 'handlebars';
import jwt from 'jsonwebtoken';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { emailProviderPerAmbiente } from '../providers/notification/email.provider.js';
import { registraEvento } from './audit.service.js';
import { monitorTick } from './mail-monitor.service.js';
import { prisma } from '../lib/db.js';
import { formatBeniLista, formatBeniInclusi, beniEsclusi, formatBene, isRiacquistoParziale } from '../lib/beni.js';
import { variabiliSconto } from '../lib/sconto-nuovo-noleggio.js';
import * as configService from './config.service.js';
import { importiRiacquisto, prezzoRiacquisto, dataLimiteSconto } from './pricing.service.js';
import { pagamentoOnlineAttivo as pagamentoOnlineAttivoPer } from './payment.service.js';
import { termineRaggiunto, type TermineScelta } from '../lib/scadenze-eol.js';
import { formatGiornoIt, termineDellaPratica } from '../lib/termine-scelta.js';
import { marcaSilenzioSeAncoraSenzaScelta, scadenzaLinkPratica, STATO_SILENZIO, terminePagamentoPratica } from './termine-scelta.service.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-production';
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
// L'opt-out e' una rotta del backend, che in produzione serve anche il
// frontend sullo stesso origin; in sviluppo Vite fa da proxy su /api. Usare
// FRONTEND_URL evita il localhost cablato, che rendeva il link inutilizzabile
// per il destinatario (43 comunicazioni cosi' fino al 01/09/2026).
const BACKEND_URL = FRONTEND_URL;

async function loadTemplateFromDb(chiaveEmail: string): Promise<HandlebarsTemplateDelegate> {
  const html = await configService.getHtml(chiaveEmail);
  if (html) return Handlebars.compile(html);
  const name = chiaveEmail.replace('email.', '');
  const templatePath = resolve(__dirname, `../../../templates/email/${name}.html`);
  return Handlebars.compile(readFileSync(templatePath, 'utf-8'));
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

function startOfDay(d: Date): Date {
  const result = new Date(d);
  result.setHours(0, 0, 0, 0);
  return result;
}

function diffDays(scadenza: Date, oggi: Date): number {
  const diffMs = startOfDay(scadenza).getTime() - startOfDay(oggi).getTime();
  return Math.round(diffMs / (24 * 60 * 60 * 1000));
}

interface SollecitoEntry { tipo: string; emailKey: string; timelineKey: string; numero: number }
interface EscalationEntry { tipo: string; scriptKey: string; timelineKey: string }

const SOLLECITO_DEFS: SollecitoEntry[] = [
  { tipo: 'SOLLECITO_1', emailKey: 'email.sollecito_1', timelineKey: 'timeline.sollecito_email_1', numero: 1 },
  { tipo: 'SOLLECITO_2', emailKey: 'email.sollecito_2', timelineKey: 'timeline.sollecito_email_2', numero: 2 },
  { tipo: 'SOLLECITO_3', emailKey: 'email.sollecito_3', timelineKey: 'timeline.sollecito_email_3', numero: 3 },
  { tipo: 'SOLLECITO_4', emailKey: 'email.sollecito_4', timelineKey: 'timeline.sollecito_email_4', numero: 4 },
];

const ESCALATION_DEFS: EscalationEntry[] = [
  { tipo: 'T_50', scriptKey: 'script.t50', timelineKey: 'timeline.escalation_telefonica_1' },
  { tipo: 'T_40', scriptKey: 'script.t40', timelineKey: 'timeline.escalation_telefonica_2' },
  { tipo: 'T_35', scriptKey: 'script.t35', timelineKey: 'timeline.escalation_telefonica_3' },
];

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
  inviti_pagamento_inviati: number;
  /** Inviti e promemoria non spediti: termine per pagare trascorso, bonifico dichiarato o pagamento completato. */
  inviti_pagamento_saltati: number;
  /** Inviti non spediti perche' manca un link valido alla pratica: segnalati al backoffice. */
  inviti_pagamento_senza_link: number;
  codici_sconto_scaduti: number;
  errori: string[];
}

export async function runScheduler(referenceDate?: Date): Promise<SchedulerReport> {
  const oggi = referenceDate || new Date();
  const inizioGiornata = startOfDay(oggi);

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
    inviti_pagamento_inviati: 0,
    inviti_pagamento_saltati: 0,
    inviti_pagamento_senza_link: 0,
    codici_sconto_scaduti: 0,
    errori: [],
  };

  const SOLLECITO_MAP = new Map<number, SollecitoEntry & { compiledTemplate: HandlebarsTemplateDelegate }>();
  const ESCALATION_MAP = new Map<number, EscalationEntry & { scriptText: string }>();
  let notificaAgenteTemplate: HandlebarsTemplateDelegate;
  // Soglia TEMPORANEA in giorni (timeline.deadline_decisione, portata a 20 in
  // produzione il 10/12/2026). Non e' piu' la regola: la regola e' il termine
  // salvato sulla pratica. Resta come freno aggiuntivo e separato: il silenzio
  // richiede termine raggiunto E giorni a scadenza <= soglia. Con 30 non frena
  // mai (ogni termine e' al piu' T-30); va riportata a 30 solo dopo aver
  // verificato le date storiche.
  let sogliaSilenzioGiorni: number;

  try {
    for (const def of SOLLECITO_DEFS) {
      const giorni = await configService.getNumero(def.timelineKey);
      const tpl = await loadTemplateFromDb(def.emailKey);
      SOLLECITO_MAP.set(giorni, { ...def, compiledTemplate: tpl });
    }
    notificaAgenteTemplate = await loadTemplateFromDb('email.notifica_agente_escalation');
    for (const def of ESCALATION_DEFS) {
      const giorni = await configService.getNumero(def.timelineKey);
      const scriptText = await loadScriptFromDb(def.scriptKey);
      ESCALATION_MAP.set(giorni, { ...def, scriptText });
    }
    sogliaSilenzioGiorni = await configService.getNumero('timeline.deadline_decisione', 30);
  } catch (err) {
    const msg = `Errore caricamento template: ${err instanceof Error ? err.message : String(err)}`;
    report.errori.push(msg);
    console.error(`[Scheduler] ${msg}`);
    return report;
  }

  const pratiche = await prisma.contratto_EOL.findMany({
    where: {
      stato: { in: ['COMUNICAZIONE_INVIATA', 'IN_ATTESA_DECISIONE'] },
    },
    include: {
      cliente: true,
      agente_assegnato: true,
      decisioni: true,
      comunicazioni: { orderBy: { data_invio: 'desc' } },
    },
  });

  report.pratiche_analizzate = pratiche.length;
  console.log(`[Scheduler] ${pratiche.length} pratiche da analizzare (data di riferimento: ${formatDate(oggi)})`);

  for (const pratica of pratiche) {
    if (!pratica.data_scadenza) continue;
    const giorni = diffDays(pratica.data_scadenza, oggi);
    const termine = termineDellaPratica(pratica);
    console.log(`[Scheduler] Pratica ${pratica.contratto_nsm_id}: ${giorni} giorni a scadenza, termine scelta ${termine?.ultimoGiorno ?? 'da verificare'}`);

    // --- SOLLECITI EMAIL ---
    const sollecitoCfg = SOLLECITO_MAP.get(giorni);
    if (sollecitoCfg) {
      if (!termine || termineRaggiunto(termine, oggi)) {
        // Un sollecito ripete il termine: non si manda con un giorno incerto
        // ne' con uno gia' passato. Il recupero dei solleciti saltati e' lo
        // Sprint 1B.
        console.log(`[Scheduler] Skip sollecito ${sollecitoCfg.tipo} per ${pratica.contratto_nsm_id}: termine ${termine ? 'trascorso' : 'da verificare'}`);
        report.solleciti_skippati++;
      } else if (pratica.cliente.opt_out_comunicazioni) {
        console.log(`[Scheduler] Skip sollecito ${sollecitoCfg.tipo} per ${pratica.contratto_nsm_id}: opt-out`);
        report.solleciti_skippati++;
      } else {
        const giàInviato = await prisma.comunicazione.findFirst({
          where: {
            contratto_eol_id: pratica.id,
            tipo: sollecitoCfg.tipo,
            data_invio: { gte: inizioGiornata },
          },
        });

        if (giàInviato) {
          console.log(`[Scheduler] Skip sollecito ${sollecitoCfg.tipo} per ${pratica.contratto_nsm_id}: già inviato oggi`);
          report.solleciti_skippati++;
        } else {
          try {
            await inviaSollecito(pratica, termine, { tipo: sollecitoCfg.tipo, template: sollecitoCfg.emailKey, numero: sollecitoCfg.numero }, sollecitoCfg.compiledTemplate);
            report.solleciti_inviati++;
          } catch (err) {
            const msg = `Errore sollecito ${sollecitoCfg.tipo} per ${pratica.contratto_nsm_id}: ${err instanceof Error ? err.message : String(err)}`;
            report.errori.push(msg);
            console.error(`[Scheduler] ${msg}`);
          }
        }
      }
    }

    // --- ESCALATION TELEFONICA ---
    const escalationCfg = ESCALATION_MAP.get(giorni);
    if (escalationCfg) {
      const giàCreato = await prisma.task_Escalation.findFirst({
        where: {
          contratto_eol_id: pratica.id,
          tipo: escalationCfg.tipo,
        },
      });

      if (giàCreato) {
        console.log(`[Scheduler] Skip escalation ${escalationCfg.tipo} per ${pratica.contratto_nsm_id}: già esistente`);
        report.escalation_skippati++;
      } else {
        try {
          await creaEscalation(
            pratica,
            { tipo: escalationCfg.tipo, script: escalationCfg.scriptKey },
            escalationCfg.scriptText,
            notificaAgenteTemplate!,
          );
          report.escalation_creati++;
        } catch (err) {
          const msg = `Errore escalation ${escalationCfg.tipo} per ${pratica.contratto_nsm_id}: ${err instanceof Error ? err.message : String(err)}`;
          report.errori.push(msg);
          console.error(`[Scheduler] ${msg}`);
        }
      }
    }

    // --- TERMINE SCELTA → SILENZIO ---
    // Solo a termine raggiunto (mezzanotte di Roma dopo l'ultimo giorno) e
    // solo se la pratica e' ancora senza scelta nel momento in cui si scrive.
    if (!termine) {
      if (pratica.decisioni.length === 0) {
        console.log(`[Scheduler] Silenzio sospeso per ${pratica.contratto_nsm_id}: termine della scelta da verificare`);
        report.silenzio_sospesi_termine_da_verificare++;
      }
    } else if (
      termineRaggiunto(termine, oggi)
      && giorni <= sogliaSilenzioGiorni
      && pratica.decisioni.length === 0
      && pratica.stato !== STATO_SILENZIO
    ) {
      try {
        if (await marcaSilenzio(pratica, termine)) {
          report.silenzio_marcati++;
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
  }

  // --- INVITI PAGAMENTO RIACQUISTO (invito a T-26, promemoria a T-23) ---
  try {
    const giorniPagamento = await configService.getNumero('timeline.pagamento_riacquisto', 26);
    const giorniPromemoria = await configService.getNumero('timeline.invito_pagamento_promemoria', 23);
    // DECISIONE_RIACQUISTO_IN_CORSO lo imposta il flusso cliente; quando la
    // decisione la registra il backoffice lo stato resta DECISIONE_RIACQUISTO.
    // Selezionarne uno solo lasciava senza invito al pagamento tutti i clienti
    // gestiti manualmente (rilevato il 08/09/2026: tre pratiche reali oltre il
    // T-26 e nessun invito partito).
    const praticheRiacquisto = await prisma.contratto_EOL.findMany({
      where: { stato: { in: ['DECISIONE_RIACQUISTO', 'DECISIONE_RIACQUISTO_IN_CORSO'] } },
      include: { cliente: true },
    });

    for (const pratica of praticheRiacquisto) {
      if (!pratica.data_scadenza) continue;
      const giorniMancanti = diffDays(pratica.data_scadenza, oggi);
      if (giorniMancanti > giorniPagamento) continue;

      // Quale invio toccherebbe oggi: il primo invito (dal T-26) oppure il
      // promemoria (dal T-23), mai lo stesso giorno del primo invito.
      const giàInviato = await prisma.comunicazione.findFirst({
        where: { contratto_eol_id: pratica.id, tipo: 'INVITO_PAGAMENTO' },
      });
      let promemoria = false;
      if (giàInviato) {
        if (giorniMancanti > giorniPromemoria) continue;
        const promemoriaInviato = await prisma.comunicazione.findFirst({
          where: { contratto_eol_id: pratica.id, tipo: 'INVITO_PAGAMENTO_PROMEMORIA' },
        });
        if (promemoriaInviato) continue;
        const invitoOggi = await prisma.comunicazione.findFirst({
          where: { contratto_eol_id: pratica.id, tipo: 'INVITO_PAGAMENTO', data_invio: { gte: inizioGiornata } },
        });
        if (invitoOggi) continue;
        promemoria = true;
      }
      const che = promemoria ? 'promemoria' : 'invito';

      // Stesso controllo per invito e promemoria (Sprint 1B).
      const motivo = await motivoPerNonInvitare(pratica, oggi);
      if (motivo) {
        report.inviti_pagamento_saltati++;
        console.log(`[Scheduler] Skip ${che} pagamento per ${pratica.contratto_nsm_id}: ${motivo}`);
        continue;
      }

      try {
        const esito = await inviaInvitoPagamento(pratica, { promemoria });
        if (esito.inviato) {
          report.inviti_pagamento_inviati++;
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

  console.log(`[Scheduler] Completato: ${report.solleciti_inviati} solleciti, ${report.escalation_creati} escalation, ${report.silenzio_marcati} silenzio, ${report.inviti_pagamento_inviati} inviti pagamento (${report.inviti_pagamento_saltati} saltati, ${report.inviti_pagamento_senza_link} senza link), ${report.codici_sconto_scaduti} codici sconto scaduti, ${report.errori.length} errori`);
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
  if (!pratica.data_scadenza) return null;
  const exp = Math.floor((await scadenzaLinkPratica(new Date(pratica.data_scadenza), termineDellaPratica(pratica))).getTime() / 1000);
  if (exp * 1000 <= Date.now()) return null;

  if (pratica.token_accesso_cliente) {
    try {
      const salvato = jwt.verify(pratica.token_accesso_cliente, JWT_SECRET) as { contratto_eol_id?: string; exp?: number };
      // Si riusa solo se e' di questa pratica e dura quanto deve: un link
      // storico che muore prima della fine del giorno di scelta (il T-21
      // scadeva all'01:00 dell'ultimo giorno) viene sostituito. Il vecchio
      // resta valido fino alla sua scadenza: nessun link gia' consegnato cambia.
      if (salvato.contratto_eol_id === pratica.id && (salvato.exp ?? 0) >= exp) {
        return pratica.token_accesso_cliente;
      }
    } catch { /* scaduto o non verificabile: se ne conia uno nuovo */ }
  }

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

async function inviaSollecito(
  pratica: any,
  termine: TermineScelta,
  cfg: { tipo: string; template: string; numero: number },
  template: HandlebarsTemplateDelegate,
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
    valore_gift_card: formatEur(Number(pratica.valore_gift_card)),
    valore_sconto_bronze: formatEur(Number(pratica.valore_gift_card)),
    link_area_cliente: linkAreaCliente,
    // Lo stesso giorno della comunicazione iniziale, letto dalla pratica.
    deadline_decisione: formatGiornoIt(termine.ultimoGiorno),
    link_opt_out: `${BACKEND_URL}/api/clienti/opt-out?token=${optOutToken}`,
  };

  const html = template(templateVars);
  const oggetto = `Promemoria: contratto n. ${pratica.contratto_grenke_id} in scadenza il ${formatDate(dataScadenza)}`;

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
): Promise<void> {
  const monteCanoni = Number(pratica.monte_canoni);
  let assegnatoAId: string;
  let nomeAgente: string;
  let emailAgente: string;

  if (cfg.tipo === 'T_35' && monteCanoni >= 5000) {
    const capoArea = await prisma.utente_NSM.findFirst({
      where: { ruolo: 'CAPO_AREA', attivo: true },
    });
    if (capoArea) {
      assegnatoAId = capoArea.id;
      nomeAgente = `${capoArea.nome} ${capoArea.cognome}`;
      emailAgente = capoArea.email;
    } else {
      assegnatoAId = pratica.agente_assegnato_id || '';
      nomeAgente = pratica.agente_assegnato ? `${pratica.agente_assegnato.nome} ${pratica.agente_assegnato.cognome}` : 'N/D';
      emailAgente = pratica.agente_assegnato?.email || '';
    }
  } else {
    assegnatoAId = pratica.agente_assegnato_id || '';
    nomeAgente = pratica.agente_assegnato ? `${pratica.agente_assegnato.nome} ${pratica.agente_assegnato.cognome}` : 'N/D';
    emailAgente = pratica.agente_assegnato?.email || '';
  }

  if (!assegnatoAId) {
    throw new Error(`Nessun agente assegnato per pratica ${pratica.contratto_nsm_id}`);
  }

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
  if (!(await marcaSilenzioSeAncoraSenzaScelta(pratica.id))) return false;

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
 * Perche' l'invito (o il promemoria) al pagamento non va spedito oggi, o null
 * se va spedito. Stesso controllo per il primo invito e per il promemoria:
 *  - l'ultimo giorno utile per pagare e' trascorso (ora di Roma): il termine e'
 *    quello dello Sprint 1A, lo stesso scritto nella mail e a cui arriva il link;
 *  - il cliente ha gia' dichiarato un bonifico, in attesa di verifica;
 *  - il pagamento risulta completato.
 */
async function motivoPerNonInvitare(pratica: any, ora: Date): Promise<string | null> {
  const termine = await terminePagamentoPratica(new Date(pratica.data_scadenza));
  if (termineRaggiunto(termine, ora)) {
    return `termine per pagare trascorso (ultimo giorno ${formatGiornoIt(termine.ultimoGiorno)})`;
  }
  const pagamento = await prisma.pagamento.findFirst({
    where: {
      contratto_eol_id: pratica.id,
      OR: [{ stato: 'COMPLETATO' }, { stato: 'DICHIARATO', metodo: 'BONIFICO' }],
    },
    orderBy: { stato: 'asc' }, // COMPLETATO prima di DICHIARATO
  });
  if (pagamento?.stato === 'COMPLETATO') return 'pagamento completato';
  if (pagamento) return 'bonifico dichiarato, in attesa di verifica';
  return null;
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

type EsitoInvito = { inviato: true } | { inviato: false; motivo: string };

async function inviaInvitoPagamento(pratica: any, opts?: { promemoria?: boolean }): Promise<EsitoInvito> {
  const promemoria = opts?.promemoria === true;

  // Prima di tutto il link: senza un link valido alla pratica non si spedisce
  // (prima si ripiegava sulla homepage, cioe' su un pulsante che non porta a pagare).
  const tokenPagamento = await tokenClienteValido(pratica);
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
  const giornoTermine = (await terminePagamentoPratica(new Date(pratica.data_scadenza))).ultimoGiorno;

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

  const sendResult = await emailProviderPerAmbiente(pratica.ambiente).send(pratica.cliente.email, oggetto, html);

  await prisma.comunicazione.create({
    data: {
      contratto_eol_id: pratica.id,
      tipo: promemoria ? 'INVITO_PAGAMENTO_PROMEMORIA' : 'INVITO_PAGAMENTO',
      canale: 'EMAIL',
      destinatario: pratica.cliente.email,
      oggetto,
      corpo_html: html,
      data_invio: new Date(),
      esito_invio: sendResult.success ? 'INVIATO' : 'ERRORE',
    },
  });

  await registraEvento(pratica.id, 'SISTEMA', 'SCHEDULER', promemoria ? 'PROMEMORIA_PAGAMENTO_INVIATO' : 'INVITO_PAGAMENTO_INVIATO', {
    canale: 'EMAIL',
    destinatario: pratica.cliente.email,
    esito: sendResult.success ? 'INVIATO' : 'ERRORE',
  });

  if (sendResult.success) {
    console.log(`[Scheduler] Invito pagamento inviato a ${pratica.cliente.email} per ${pratica.contratto_nsm_id}`);
  } else {
    console.warn(`[Scheduler] Invito pagamento ERRORE SMTP per ${pratica.contratto_nsm_id}: ${sendResult.error}`);
  }
  return { inviato: true };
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
 */
export async function inviaRichiestaPagamento(
  contrattoId: string,
  opts?: { promemoria?: boolean; operatoreId?: string; forza?: boolean },
): Promise<{ ok: true; ambiente: string } | { ok: false; errore: string }> {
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
  // Un token gia' scaduto produrrebbe un link morto: meglio dirlo prima che
  // far partire una mail con un pulsante che non porta da nessuna parte.
  if (await tokenClienteValido(pratica) === null) {
    return {
      ok: false,
      errore: 'Il contratto e\' troppo vicino alla scadenza (o gia\' scaduto): il link di pagamento non sarebbe piu\' valido',
    };
  }

  // Chi ha dichiarato che attivera' un nuovo noleggio e ha ancora tempo non va
  // messo a pagare: pagherebbe il prezzo pieno e poi, a contratto firmato,
  // avremmo incassato piu' del dovuto. Si puo' forzare, ma consapevolmente.
  if (pratica.nuovo_noleggio_richiesto_il && !pratica.nuovo_noleggio_spedito_il && !opts?.forza) {
    const { prezzoRiacquisto: __pr } = await import('./pricing.service.js');
    const limite = (await __pr(pratica)).data_limite;
    if (limite && limite.getTime() >= Date.now()) {
      return {
        ok: false,
        errore: `Il cliente ha dichiarato che attivera' un nuovo noleggio e ha tempo fino al ${limite.toLocaleDateString('it-IT')}: chiedendo il pagamento ora pagherebbe il prezzo pieno. Conferma prima la firma del nuovo contratto, oppure forza l'invio.`,
      };
    }
  }

  // Chiedere il pagamento vuol dire renderlo possibile: senza questo il cliente
  // riceve una mail che lo invita a pagare e trova una pagina che gli dice che
  // e' troppo presto. Si segna solo la prima volta, per conservare la data in
  // cui la finestra e' stata davvero aperta.
  if (!pratica.pagamento_anticipato_il) {
    await prisma.contratto_EOL.update({
      where: { id: pratica.id },
      data: { pagamento_anticipato_il: new Date() },
    });
  }

  const esito = await inviaInvitoPagamento(pratica, { promemoria: opts?.promemoria });
  if (!esito.inviato) return { ok: false, errore: `Invito non inviato: ${esito.motivo}` };

  await registraEvento(pratica.id, 'BACKOFFICE', opts?.operatoreId ?? 'system', 'MODIFICA_BACKOFFICE', {
    sotto_azione: opts?.promemoria ? 'PROMEMORIA_PAGAMENTO_MANUALE' : 'INVITO_PAGAMENTO_MANUALE',
    ambiente: pratica.ambiente,
    destinatario: pratica.cliente.email,
    finestra_pagamento_aperta: true,
  });

  return { ok: true, ambiente: pratica.ambiente };
}

/**
 * Il link di pagamento della pratica, da dare al cliente a voce o per messaggio.
 *
 * E' lo stesso indirizzo che finisce nella mail di invito, ricavato dallo
 * stesso token: cosi' l'operatore al telefono non detta qualcosa di diverso da
 * quello che il cliente si ritrova in casella.
 */
export async function linkPagamentoPratica(
  contrattoId: string,
): Promise<{ ok: true; link: string; scade: string } | { ok: false; errore: string }> {
  const pratica = await prisma.contratto_EOL.findUnique({ where: { id: contrattoId } });
  if (!pratica) return { ok: false, errore: 'Pratica non trovata' };
  if (!pratica.data_scadenza) return { ok: false, errore: 'La pratica non ha una data di scadenza' };

  const token = await tokenClienteValido(pratica);
  if (!token) {
    return {
      ok: false,
      errore: 'Il contratto e\' troppo vicino alla scadenza (o gia\' scaduto): non e\' piu\' possibile generare un link valido',
    };
  }

  const scade = await scadenzaLinkPratica(new Date(pratica.data_scadenza), termineDellaPratica(pratica));
  return {
    ok: true,
    link: `${FRONTEND_URL}/pratica/${token}/riacquisto`,
    scade: scade.toISOString(),
  };
}
