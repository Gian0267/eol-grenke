/**
 * Anteprima dello scheduler (Sprint 1C): che cosa farebbe il giro notturno a
 * una data e ora di riferimento, senza farlo.
 *
 * Usa il piano del giro vero (scheduler-piano.service), quindi le stesse
 * regole: scadenze in ora di Roma, protezioni degli Sprint 1A e 1B. Funziona
 * anche con DISABLE_SCHEDULER=1, che spegne solo il cron.
 *
 * Sola lettura, e non solo per buona volonta': il piano legge dentro una
 * transazione READ ONLY, quindi il database rifiuterebbe qualunque scrittura.
 * Niente stati, niente token firmati, niente audit, niente email o servizi
 * esterni.
 */
import { prisma } from '../lib/db.js';
import { giornoRoma, istanteRoma, type TermineScelta } from '../lib/scadenze-eol.js';
import { formatGiornoIt } from '../lib/termine-scelta.js';
import {
  ESCALATION_DEFS, SOLLECITO_DEFS, diffDays, leggiRegoleGiro, pianificaPagamenti, pianificaPraticheSenzaScelta,
  type AzioneSaltata, type FaseGiro, type StatoLink,
} from './scheduler-piano.service.js';

/** Quanto serve al backoffice per riconoscere la pratica: niente dati del cliente. */
export interface PraticaInAnteprima {
  id: string;
  numero_nsm: string;
  ambiente: string;
  stato: string;
  scadenza: string | null;
  giorni_a_scadenza: number | null;
}

export interface AnteprimaScheduler {
  sola_lettura: true;
  riferimento: string;
  riferimento_roma: string;
  generata_il: string;
  /** DISABLE_SCHEDULER=1: il cron notturno e' spento, l'anteprima funziona lo stesso. */
  scheduler_automatico_disattivato: boolean;
  regole: {
    soglia_silenzio_giorni: number;
    invito_pagamento_giorni: number;
    promemoria_pagamento_giorni: number;
    solleciti_giorni: Record<string, number>;
    escalation_giorni: Record<string, number>;
  };
  pratiche_analizzate: { senza_scelta: number; riacquisto: number };
  silenzio: (PraticaInAnteprima & { termine_scelta: string; chiuso_alle: string })[];
  inviti_pagamento: (PraticaInAnteprima & { ultimo_giorno_pagamento: string; link: string })[];
  promemoria_pagamento: (PraticaInAnteprima & { ultimo_giorno_pagamento: string; link: string })[];
  solleciti: (PraticaInAnteprima & { sollecito: string; termine_scelta: string })[];
  escalation: (PraticaInAnteprima & { escalation: string; assegnato_a: string | null; cambio_stato: string | null })[];
  saltate: (PraticaInAnteprima & { azione: FaseGiro; tipo: string | null; motivo: string })[];
  totali: {
    silenzio: number;
    inviti_pagamento: number;
    promemoria_pagamento: number;
    solleciti: number;
    escalation: number;
    saltate: number;
  };
}

/**
 * Legge la data e ora di riferimento:
 *  - con fuso esplicito ('2026-12-12T02:00:00Z', '...+01:00') vale com'e';
 *  - senza fuso ('2026-12-12T03:00' o '2026-12-12 03:00:00') e' ora di Roma;
 *  - assente: adesso.
 * RangeError se non si legge, o se a Roma quell'ora non esiste.
 */
export function leggiRiferimento(valore: unknown, adesso = new Date()): Date {
  if (valore === undefined || valore === null || valore === '') return adesso;
  if (typeof valore !== 'string') throw new RangeError('Riferimento non valido');
  const testo = valore.trim();
  const locale = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(testo);
  if (locale) return istanteRoma(locale[1]!, `${locale[2]}:${locale[3]}:${locale[4] ?? '00'}`);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(testo)) {
    const ms = Date.parse(testo);
    if (Number.isFinite(ms)) return new Date(ms);
  }
  throw new RangeError('Riferimento non valido: usa AAAA-MM-GGTHH:MM (ora di Roma) oppure un ISO con fuso');
}

const formatoRoma = new Intl.DateTimeFormat('it-IT', {
  timeZone: 'Europe/Rome', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const inRoma = (d: Date) => formatoRoma.format(d).replace(',', '');

type PraticaBase = { id: string; contratto_nsm_id: string; ambiente: string; stato: string; data_scadenza: Date | null };

function breve(p: PraticaBase, riferimento: Date): PraticaInAnteprima {
  return {
    id: p.id,
    numero_nsm: p.contratto_nsm_id,
    ambiente: p.ambiente,
    stato: p.stato,
    scadenza: p.data_scadenza ? formatGiornoIt(giornoRoma(p.data_scadenza)) : null,
    giorni_a_scadenza: p.data_scadenza ? diffDays(p.data_scadenza, riferimento) : null,
  };
}

const termineTesto = (t: TermineScelta) => formatGiornoIt(t.ultimoGiorno);

function descriviLink(link: Extract<StatoLink, { valido: true }>): string {
  // La fine del link e' sempre una mezzanotte di Roma (chiusura esclusiva):
  // si mostra il giorno che chiude, come nelle mail.
  const ultimoGiorno = formatGiornoIt(giornoRoma(new Date(link.finoA.getTime() - 1)));
  return link.esistente
    ? `link gia' salvato, valido fino a fine giornata del ${ultimoGiorno}`
    : `nuovo link da generare all'invio, valido fino a fine giornata del ${ultimoGiorno}`;
}

export async function anteprimaScheduler(riferimento: Date): Promise<AnteprimaScheduler> {
  const regole = await leggiRegoleGiro();

  const { senzaScelta, pagamenti } = await prisma.$transaction(async tx => {
    // Prima istruzione della transazione: da qui il database rifiuta ogni scrittura.
    await tx.$executeRawUnsafe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
    return {
      senzaScelta: await pianificaPraticheSenzaScelta(riferimento, regole, tx),
      pagamenti: await pianificaPagamenti(riferimento, regole, tx),
    };
  }, { maxWait: 15_000, timeout: 120_000 });

  const b = (p: PraticaBase) => breve(p, riferimento);
  const saltate: AnteprimaScheduler['saltate'] = [];
  const aggiungiSaltate = (lista: AzioneSaltata<PraticaBase>[]) => {
    for (const s of lista) saltate.push({ ...b(s.pratica), azione: s.fase, tipo: s.tipo ?? null, motivo: s.motivo });
  };
  aggiungiSaltate(senzaScelta.saltate);
  aggiungiSaltate(pagamenti.saltate);

  const inviti: AnteprimaScheduler['inviti_pagamento'] = [];
  const promemoria: AnteprimaScheduler['promemoria_pagamento'] = [];
  for (const i of pagamenti.invii) {
    if (!i.link.valido) {
      // Il giro vero non spedirebbe: segnala al backoffice (una volta per pratica).
      saltate.push({
        ...b(i.pratica),
        azione: i.promemoria ? 'PROMEMORIA_PAGAMENTO' : 'INVITO_PAGAMENTO',
        tipo: null,
        motivo: `nessun link valido alla pratica (${i.link.motivo}): segnalazione al backoffice`,
      });
      continue;
    }
    (i.promemoria ? promemoria : inviti).push({
      ...b(i.pratica),
      ultimo_giorno_pagamento: termineTesto(i.terminePagamento),
      link: descriviLink(i.link),
    });
  }

  const ordine: FaseGiro[] = ['SILENZIO', 'INVITO_PAGAMENTO', 'PROMEMORIA_PAGAMENTO', 'SOLLECITO', 'ESCALATION'];
  saltate.sort((x, y) => ordine.indexOf(x.azione) - ordine.indexOf(y.azione) || x.numero_nsm.localeCompare(y.numero_nsm));
  const perNumero = <T extends { numero_nsm: string }>(l: T[]) => l.sort((x, y) => x.numero_nsm.localeCompare(y.numero_nsm));

  const giorniPer = (defs: { tipo: string; timelineKey: string }[], mappa: Map<number, { tipo: string }>) =>
    Object.fromEntries(defs.map(d => [d.tipo, [...mappa].find(([, v]) => v.tipo === d.tipo)?.[0] ?? null]).filter(([, g]) => g !== null)) as Record<string, number>;

  const a: AnteprimaScheduler = {
    sola_lettura: true,
    riferimento: riferimento.toISOString(),
    riferimento_roma: inRoma(riferimento),
    generata_il: new Date().toISOString(),
    scheduler_automatico_disattivato: process.env.DISABLE_SCHEDULER === '1',
    regole: {
      soglia_silenzio_giorni: regole.sogliaSilenzioGiorni,
      invito_pagamento_giorni: regole.giorniInvito,
      promemoria_pagamento_giorni: regole.giorniPromemoria,
      solleciti_giorni: giorniPer(SOLLECITO_DEFS, regole.solleciti),
      escalation_giorni: giorniPer(ESCALATION_DEFS, regole.escalation),
    },
    pratiche_analizzate: { senza_scelta: senzaScelta.pratiche.length, riacquisto: pagamenti.pratiche.length },
    silenzio: perNumero(senzaScelta.silenzio.map(s => ({
      ...b(s.pratica), termine_scelta: termineTesto(s.termine), chiuso_alle: inRoma(s.termine.chiusuraEsclusiva),
    }))),
    inviti_pagamento: perNumero(inviti),
    promemoria_pagamento: perNumero(promemoria),
    solleciti: perNumero(senzaScelta.solleciti.map(s => ({
      ...b(s.pratica), sollecito: s.def.tipo, termine_scelta: termineTesto(s.termine),
    }))),
    escalation: perNumero(senzaScelta.escalation.map(e => ({
      ...b(e.pratica),
      escalation: e.def.tipo.replace('T_', 'T-'),
      assegnato_a: e.assegnatario ? `${e.assegnatario.nome}${e.assegnatario.ruolo ? ` (${e.assegnatario.ruolo})` : ''}` : null,
      cambio_stato: e.cambiaStato ? 'COMUNICAZIONE_INVIATA → IN_ATTESA_DECISIONE' : null,
    }))),
    saltate,
    totali: { silenzio: 0, inviti_pagamento: 0, promemoria_pagamento: 0, solleciti: 0, escalation: 0, saltate: 0 },
  };
  a.totali = {
    silenzio: a.silenzio.length,
    inviti_pagamento: a.inviti_pagamento.length,
    promemoria_pagamento: a.promemoria_pagamento.length,
    solleciti: a.solleciti.length,
    escalation: a.escalation.length,
    saltate: a.saltate.length,
  };
  return a;
}

/** La stessa anteprima, da leggere: una sezione per tipo di azione. */
export function formattaAnteprima(a: AnteprimaScheduler): string {
  const righe: string[] = [];
  const riga = (p: PraticaInAnteprima) =>
    `${p.numero_nsm} [${p.ambiente}, ${p.stato}] scadenza ${p.scadenza ?? '-'} (${p.giorni_a_scadenza ?? '-'} gg)`;
  const sezione = <T>(titolo: string, lista: T[], dettaglio: (x: T) => string) => {
    righe.push('', `${titolo} (${lista.length})`);
    if (lista.length === 0) righe.push('  nessuna');
    for (const x of lista) righe.push(`  - ${dettaglio(x)}`);
  };

  righe.push(
    `ANTEPRIMA SCHEDULER — sola lettura, nessuna azione eseguita`,
    `Riferimento: ${a.riferimento_roma} ora di Roma (${a.riferimento})`,
    `Scheduler automatico: ${a.scheduler_automatico_disattivato ? 'DISATTIVATO (DISABLE_SCHEDULER=1)' : 'attivo'}`,
    `Regole: silenzio da ${a.regole.soglia_silenzio_giorni} gg a scadenza (soglia temporanea), invito T-${a.regole.invito_pagamento_giorni}, promemoria T-${a.regole.promemoria_pagamento_giorni}`,
    `Pratiche analizzate: ${a.pratiche_analizzate.senza_scelta} senza scelta, ${a.pratiche_analizzate.riacquisto} in riacquisto`,
  );
  sezione('DA MARCARE IN SILENZIO', a.silenzio, x => `${riga(x)} — termine ${x.termine_scelta}, chiuso alle ${x.chiuso_alle}`);
  sezione('INVITI AL PAGAMENTO', a.inviti_pagamento, x => `${riga(x)} — pagare entro ${x.ultimo_giorno_pagamento}; ${x.link}`);
  sezione('PROMEMORIA DI PAGAMENTO', a.promemoria_pagamento, x => `${riga(x)} — pagare entro ${x.ultimo_giorno_pagamento}; ${x.link}`);
  sezione('SOLLECITI', a.solleciti, x => `${riga(x)} — ${x.sollecito}, termine ${x.termine_scelta}`);
  sezione('ESCALATION TELEFONICHE', a.escalation, x =>
    `${riga(x)} — ${x.escalation} a ${x.assegnato_a ?? 'NESSUNO: il giro registrerebbe un errore'}${x.cambio_stato ? `; stato ${x.cambio_stato}` : ''}`);
  sezione('AZIONI SALTATE', a.saltate, x => `[${x.azione}${x.tipo ? ` ${x.tipo}` : ''}] ${riga(x)} — ${x.motivo}`);
  return righe.join('\n') + '\n';
}
