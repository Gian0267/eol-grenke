import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { isolaDaServiziEsterni, verificaIsolamento } from './isolamento-test.js';

// Sprint 1E — il silenzio automatico salta le pratiche in cui il cliente ha
// dichiarato un nuovo noleggio e la firma non e' ancora confermata. Su
// PostgreSQL locale, dati sintetici, provider email finti.
//
// La suite esegue lo scheduler, che legge TUTTE le pratiche del database:
// serve un database dedicato.
const database = process.env.EOL_NUOVO_NOLEGGIO_TEST_DB_URL;

const SEGRETO = 'jwt_fixture_nuovo_noleggio';
const T = (iso: string) => Date.parse(iso);
const GIRO_16 = '2026-12-16T02:00:00.000Z'; // 03:00 di Roma, l'ora del cron
const GIRO_17 = '2026-12-17T02:00:00.000Z';
const MOTIVO = 'Nuovo noleggio dichiarato, verifica in corso';

test('nuovo noleggio dichiarato: niente silenzio finche\' la firma e\' da verificare', { skip: !database }, async t => {
  const url = new URL(database!);
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/eol_nuovo_noleggio_test');
  assert.equal(url.search, '');
  isolaDaServiziEsterni(url.href, {
    NODE_ENV: 'test',
    JWT_SECRET: SEGRETO,
    FRONTEND_URL: 'https://eol.example.test',
  });
  process.env.DISABLE_SCHEDULER = '1';

  // Ogni email finisce qui; i provider veri falliscono se mai raggiunti.
  const provider = await import('../src/providers/notification/email.provider.js');
  const inviate: { to: string; subject: string }[] = [];
  provider.SmtpEmailProvider.prototype.send = async function (to: string, subject: string) {
    inviate.push({ to, subject });
    return { success: true, messageId: 'finto' };
  };
  provider.SmtpEmailProvider.prototype.sendWithAttachment = async function (to: string, subject: string) {
    inviate.push({ to, subject });
    return { success: true, messageId: 'finto' };
  };
  for (const Vero of [provider.ResendEmailProvider, provider.PecEmailProvider]) {
    Vero.prototype.send = Vero.prototype.sendWithAttachment = async () => {
      throw new Error('Provider reale raggiunto in un test');
    };
  }

  const { prisma } = await import('../src/lib/db.js');
  verificaIsolamento(url.href);
  const config = await import('../src/services/config.service.js');
  const { runScheduler } = await import('../src/services/scheduler.service.js');
  const { anteprimaScheduler } = await import('../src/services/anteprima-scheduler.service.js');
  const { verificaCatena } = await import('../src/services/audit.service.js');
  const express = (await import('express')).default;
  const clienteRoutes = (await import('../src/routes/cliente.routes.js')).default;
  const advancedRoutes = (await import('../src/routes/backoffice-advanced.routes.js')).default;
  const dashboardRoutes = (await import('../src/routes/backoffice-dashboard.routes.js')).default;

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/backoffice/dashboard', dashboardRoutes);
  app.use('/api/backoffice', advancedRoutes);
  app.use('/api/cliente', clienteRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await prisma.$disconnect();
  });

  t.mock.timers.enable({ apis: ['Date'], now: T('2026-12-15T10:00:00Z') });
  const adesso = (iso: string) => t.mock.timers.setTime(T(iso));

  const chiama = async (metodo: string, path: string, o: { token?: string; body?: unknown; utente?: string } = {}) => {
    t.mock.timers.tick(1); // catena dell'audit ordinata per istante
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    if (o.utente) headers['x-user-id'] = o.utente;
    const r = await fetch(base + path, { method: metodo, headers, body: o.body ? JSON.stringify(o.body) : undefined });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };

  const imposta = async (chiave: string, valore: string, tipo = 'NUMERO') => {
    await prisma.impostazione.upsert({
      where: { chiave },
      create: { chiave, valore, tipo, categoria: 'FIXTURE', label: chiave, descrizione: 'Fixture', valore_default: valore },
      update: { valore },
    });
  };
  for (const [k, v] of Object.entries({
    'timeline.sollecito_email_1': '90', 'timeline.sollecito_email_2': '60', 'timeline.sollecito_email_3': '45',
    'timeline.sollecito_email_4': '35', 'timeline.escalation_telefonica_1': '50', 'timeline.escalation_telefonica_2': '40',
    'timeline.escalation_telefonica_3': '35', 'timeline.pagamento_riacquisto': '26',
    'timeline.invito_pagamento_promemoria': '23', 'timeline.termine_accredito_bonifico': '21',
    'timeline.deadline_decisione': '20', // soglia temporanea di produzione
  })) await imposta(k, v);
  await imposta('flags.abilita_sconto_nuovo_noleggio', 'true', 'BOOLEAN');
  await imposta('link_nuovo_noleggio_generico', 'https://onboarding.example.test/nuovo', 'TESTO');
  config.invalidateCache();

  const backoffice = await prisma.utente_NSM.create({
    data: { nome: 'Back', cognome: 'Office', email: `bo-${randomUUID()}@example.test`, password: 'x', ruolo: 'BACKOFFICE_INTERNO' },
  });
  const agente = await prisma.utente_NSM.create({
    data: { nome: 'Agente', cognome: 'Uno', email: `ag-${randomUUID()}@example.test`, password: 'x', ruolo: 'AGENTE' },
  });

  let seq = 0;
  const pratica = async (o: {
    stato?: string; scadenza?: string; dichiarata?: string; limiteSconto?: string;
  }) => {
    const ref = `${++seq}-${randomUUID().slice(0, 6)}`;
    return prisma.contratto_EOL.create({
      data: {
        ambiente: 'LIVE',
        contratto_nsm_id: `NSM-N-${ref}`,
        contratto_grenke_id: `G-N-${ref}`,
        cliente: { create: { ambiente: 'LIVE', ragione_sociale: `Cliente sintetico ${ref}`, email: `n${seq}@example.test`, piva: `PN${ref}` } },
        data_stipula: new Date('2024-01-01T00:00:00Z'),
        data_scadenza: new Date(`${o.scadenza ?? '2027-01-01'}T00:00:00.000Z`), // 16 giorni al giro del 16/12
        canone_mensile: 30, numero_mesi: 36, monte_canoni: 1080, beni_json: '[]',
        pricing_riacquisto: 100, pricing_grenke: 50, margine_lordo: 50, valore_gift_card: 0,
        stato: o.stato ?? 'COMUNICAZIONE_INVIATA', origine: 'Fixture', data_importazione: new Date('2026-09-01T00:00:00Z'),
        stato_riconciliazione: 'RICONCILIATO_AUTO', agente_assegnato: { connect: { id: agente.id } },
        termine_scelta_giorno: '2026-12-11', termine_scelta_fonte: 'COMUNICAZIONE_STORICA',
        deroga_limite_sconto_giorno: o.limiteSconto ?? null,
        nuovo_noleggio_richiesto_il: o.dichiarata ? new Date(o.dichiarata) : null,
        comunicazioni: {
          create: {
            tipo: 'COMUNICAZIONE_INIZIALE', canale: 'EMAIL', destinatario: `n${seq}@example.test`, oggetto: 'Fixture',
            corpo_html: '<p>Termine per la scelta: 11/12/2026</p>', data_invio: new Date('2026-09-17T08:00:00Z'), esito_invio: 'INVIATO',
          },
        },
      },
    });
  };
  const leggi = (id: string) => prisma.contratto_EOL.findUniqueOrThrow({ where: { id } });
  const token = (p: { id: string; cliente_id: string }) =>
    jwt.sign({ contratto_eol_id: p.id, cliente_id: p.cliente_id, exp: Math.floor(T('2026-12-31T23:00:00Z') / 1000) }, SEGRETO);
  /** I campi che la dichiarazione, da sola, non deve toccare. */
  const intoccabili = async (id: string) => {
    const p = await leggi(id);
    return JSON.stringify({
      stato: p.stato, data_scadenza: p.data_scadenza, termine: [p.termine_scelta_giorno, p.termine_scelta_fonte],
      deroghe: [p.deroga_termine_scelta_giorno, p.deroga_termine_pagamento_giorno, p.deroga_limite_sconto_giorno],
      token: p.token_accesso_cliente, firma: p.nuovo_noleggio_spedito_il, sconto: p.sconto_riscatto_percentuale,
      decisioni: await prisma.decisione_Cliente.count({ where: { contratto_eol_id: id } }),
      pagamenti: await prisma.pagamento.count({ where: { contratto_eol_id: id } }),
    });
  };

  // ─── Pratiche: termine comunicato 11/12, gia' trascorso; 16 giorni a scadenza ───
  // A: dichiarazione pendente.  B: nessuna dichiarazione (controllo).
  // C: dichiara fra piano ed esecuzione del giro.  D: firma confermata.
  // E: firma confermata e poi revocata.  F: decisione registrata dal backoffice.
  // G: gia' in silenzio, dichiara dopo.  I: pendente, oltre la soglia temporanea.
  const A = await pratica({ dichiarata: '2026-10-03T07:58:00Z' });
  const B = await pratica({});
  const C = await pratica({ limiteSconto: '2026-12-20' });
  const D = await pratica({ dichiarata: '2026-10-03T11:43:00Z', limiteSconto: '2026-12-20' });
  const E = await pratica({ dichiarata: '2026-10-04T09:00:00Z', limiteSconto: '2026-12-20' });
  const F = await pratica({ dichiarata: '2026-10-05T09:00:00Z' });
  const G = await pratica({ stato: 'SILENZIO_PERDITA_DEFINITIVA', limiteSconto: '2026-12-20' });
  const I = await pratica({ dichiarata: '2026-10-06T09:00:00Z', scadenza: '2027-01-12' }); // 27 giorni: oltre la soglia di 20

  await t.test('esiti supportati dall\'app: conferma, revoca, decisione registrata', async () => {
    // D: il backoffice conferma la firma (flusso esistente: sconto ed email al cliente)
    const conferma = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${D.id}/nuovo-noleggio-spedito`, { utente: backoffice.id, body: { data: '2026-12-10' } });
    assert.equal(conferma.status, 200, JSON.stringify(conferma.body));
    const d = await leggi(D.id);
    assert.equal(d.nuovo_noleggio_spedito_il!.toISOString(), '2026-12-10T00:00:00.000Z');
    assert.equal(d.stato, 'COMUNICAZIONE_INVIATA', 'la conferma non cambia lo stato');
    assert.equal(inviate.length, 1, 'avviso dello sconto al cliente, come prima');

    // E: conferma e poi "Revoca lo sconto": la dichiarazione torna da verificare
    assert.equal((await chiama('POST', `/api/backoffice/pratiche-dettaglio/${E.id}/nuovo-noleggio-spedito`, { utente: backoffice.id, body: { data: '2026-12-09' } })).status, 200);
    const revoca = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${E.id}/nuovo-noleggio-spedito`, { utente: backoffice.id, body: { annulla: true } });
    assert.equal(revoca.status, 200);
    const e = await leggi(E.id);
    assert.equal(e.nuovo_noleggio_spedito_il, null);
    assert.equal(e.nuovo_noleggio_richiesto_il!.toISOString(), '2026-10-04T09:00:00.000Z', 'la dichiarazione resta');

    // F: il backoffice registra una decisione: la pratica esce dagli stati senza scelta
    const dec = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${F.id}/decisione-manuale`, { utente: backoffice.id, body: { decisione: 'RESTITUZIONE', note: 'Fixture' } });
    assert.equal(dec.status, 200);
    assert.equal((await leggi(F.id)).stato, 'DECISIONE_RESTITUZIONE');

    // G: gia' in silenzio, il cliente dichiara: la pratica resta in silenzio
    const prima = await intoccabili(G.id);
    const dich = await chiama('POST', '/api/cliente/decisione/nuovo-noleggio', { token: token(G) });
    assert.equal(dich.status, 200, JSON.stringify(dich.body));
    assert.ok((await leggi(G.id)).nuovo_noleggio_richiesto_il);
    assert.equal(await intoccabili(G.id), prima, 'la dichiarazione non riapre e non tocca nient\'altro');
    assert.equal((await leggi(G.id)).stato, 'SILENZIO_PERDITA_DEFINITIVA');
  });

  await t.test('il backoffice vede le dichiarazioni da verificare: lista, dashboard, scheda pratica', async () => {
    const lista = await chiama('GET', '/api/backoffice/pratiche-avanzate/ids?nuovo_noleggio_da_verificare=true', { utente: backoffice.id });
    assert.equal(lista.status, 200);
    // A, E, I senza scelta; F con la decisione registrata. Non D (firma confermata) ne' G (in silenzio).
    assert.deepEqual(lista.body.ids.map((x: any) => x.id).sort(), [A.id, E.id, F.id, I.id].sort());
    const elenco = await chiama('GET', '/api/backoffice/pratiche-avanzate?nuovo_noleggio_da_verificare=true&pageSize=50', { utente: backoffice.id });
    assert.equal(elenco.body.total, 4);
    // Combinato con il filtro del termine da verificare: nessuna (i termini sono confermati)
    const entrambi = await chiama('GET', '/api/backoffice/pratiche-avanzate/ids?nuovo_noleggio_da_verificare=true&termine_da_verificare=true', { utente: backoffice.id });
    assert.equal(entrambi.body.total, 0);

    const dash = await chiama('GET', '/api/backoffice/dashboard/nuovo-noleggio-da-verificare', { utente: backoffice.id });
    assert.equal(dash.status, 200);
    assert.equal(dash.body.totale, 4);
    assert.equal(dash.body.senza_scelta, 3, 'A, E, I: le uniche che il giro potrebbe mettere in silenzio');

    const sezione = await chiama('GET', `/api/backoffice/pratiche-dettaglio/${A.id}/scadenze`, { utente: backoffice.id });
    assert.equal(sezione.status, 200);
    assert.deepEqual(sezione.body.scadenze.nuovo_noleggio, {
      dichiarato_il: '2026-10-03T07:58:00.000Z', firma_confermata_il: null, verifica_in_corso: true, silenzio_sospeso: true,
    });
    const sezioneD = await chiama('GET', `/api/backoffice/pratiche-dettaglio/${D.id}/scadenze`, { utente: backoffice.id });
    assert.equal(sezioneD.body.scadenze.nuovo_noleggio.silenzio_sospeso, false);
    const sezioneF = await chiama('GET', `/api/backoffice/pratiche-dettaglio/${F.id}/scadenze`, { utente: backoffice.id });
    assert.equal(sezioneF.body.scadenze.nuovo_noleggio.verifica_in_corso, true);
    assert.equal(sezioneF.body.scadenze.nuovo_noleggio.silenzio_sospeso, false, 'con una decisione il silenzio non si applica comunque');

    // L'anteprima di una deroga sulla pratica A spiega il motivo, senza scrivere
    const prima = await intoccabili(A.id);
    const ante = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${A.id}/scadenze/anteprima`, {
      utente: backoffice.id, body: { azione: 'DEROGA', voce: 'TERMINE_SCELTA', giorno: '2026-12-12' },
    });
    assert.equal(ante.status, 200, JSON.stringify(ante.body));
    assert.ok(ante.body.avvisi.some((x: string) => x.startsWith(MOTIVO)), JSON.stringify(ante.body.avvisi));
    assert.ok(JSON.stringify(ante.body.scheduler.prima).includes(MOTIVO), JSON.stringify(ante.body.scheduler.prima));
    assert.equal(await intoccabili(A.id), prima);
  });

  await t.test('anteprima del giro del 16/12: motivo per le pendenti, silenzio per le altre', async () => {
    const prima = await Promise.all([A, C, E, I].map(p => intoccabili(p.id)));
    const a = await anteprimaScheduler(new Date(GIRO_16));
    const nomi = new Map([[A.id, 'A'], [B.id, 'B'], [C.id, 'C'], [D.id, 'D'], [E.id, 'E'], [F.id, 'F'], [G.id, 'G'], [I.id, 'I']]);
    assert.deepEqual(a.silenzio.map(x => nomi.get(x.id)).sort(), ['B', 'C', 'D'], 'C non ha ancora dichiarato; D ha la firma confermata');
    const sospese = a.saltate.filter(x => x.azione === 'SILENZIO' && x.motivo === MOTIVO).map(x => nomi.get(x.id)).sort();
    assert.deepEqual(sospese, ['A', 'E', 'I'], 'I: il motivo prevale sulla soglia temporanea');
    assert.equal(a.totali.silenzio, 3);
    assert.deepEqual(await Promise.all([A, C, E, I].map(p => intoccabili(p.id))), prima, 'l\'anteprima non scrive');
    assert.equal(inviate.length, 2, 'solo i due avvisi di sconto del test precedente');
  });

  await t.test('giro del 16/12: la dichiarazione arrivata fra piano ed esecuzione ferma il silenzio', async () => {
    adesso(GIRO_16);
    const prima = await Promise.all([A, E, I].map(p => intoccabili(p.id)));
    const inviatePrima = inviate.length;
    let dichiarazione: { status: number; body: any } | null = null;
    const report = await runScheduler(new Date(GIRO_16), {
      traPianoEdEsecuzione: async fase => {
        if (fase !== 'SENZA_SCELTA') return;
        // Il cliente C dichiara adesso, dopo che il giro ha deciso di metterlo in silenzio
        dichiarazione = await chiama('POST', '/api/cliente/decisione/nuovo-noleggio', { token: token(C) });
      },
    });
    assert.equal(dichiarazione!.status, 200, JSON.stringify(dichiarazione!.body));
    assert.deepEqual(report.errori, []);
    assert.equal(report.silenzio_marcati, 2, 'B e D');
    assert.equal(report.silenzio_sospesi_nuovo_noleggio, 3, 'A, E, I');
    assert.equal(report.silenzio_evitati_nuovo_noleggio, 1, 'C');
    assert.equal(report.silenzio_evitati_scelta_arrivata, 0);

    const stato = async (p: { id: string }) => (await leggi(p.id)).stato;
    assert.equal(await stato(B), 'SILENZIO_PERDITA_DEFINITIVA');
    assert.equal(await stato(D), 'SILENZIO_PERDITA_DEFINITIVA', 'firma confermata: regole normali, come prima dell\'1E');
    for (const p of [A, C, E, I]) assert.equal(await stato(p), 'COMUNICAZIONE_INVIATA');
    assert.equal(await stato(F), 'DECISIONE_RESTITUZIONE');
    assert.equal(await stato(G), 'SILENZIO_PERDITA_DEFINITIVA');
    assert.deepEqual(await Promise.all([A, E, I].map(p => intoccabili(p.id))), prima, 'il giro non tocca le pendenti');

    const silenzi = await prisma.audit_Event.findMany({ where: { azione: 'SILENZIO_DEFINITO' }, select: { contratto_eol_id: true } });
    assert.deepEqual(silenzi.map(x => x.contratto_eol_id).sort(), [B.id, D.id].sort());
    const avvisiSilenzio = inviate.slice(inviatePrima).filter(x => x.subject.startsWith('[SILENZIO]'));
    assert.equal(avvisiSilenzio.length, 2, 'un avviso per B e uno per D al backoffice');
    assert.ok(avvisiSilenzio.every(x => x.to === backoffice.email));
    assert.equal(inviate.slice(inviatePrima).length, 2, 'nessun altro invio');
  });

  await t.test('conferma della firma dopo il giro: dal giorno dopo valgono le regole normali', async () => {
    adesso('2026-12-16T10:00:00Z');
    const conferma = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${A.id}/nuovo-noleggio-spedito`, { utente: backoffice.id, body: { data: '2026-11-28' } });
    // La regola dava il 30/11 come limite: la firma del 28/11 e' in tempo
    assert.equal(conferma.status, 200, JSON.stringify(conferma.body));
    assert.equal((await leggi(A.id)).stato, 'COMUNICAZIONE_INVIATA', 'la conferma non mette in silenzio da sola');

    adesso(GIRO_17);
    const a = await anteprimaScheduler(new Date(GIRO_17));
    assert.ok(a.silenzio.some(x => x.id === A.id));
    const report = await runScheduler(new Date(GIRO_17));
    assert.deepEqual(report.errori, []);
    assert.equal(report.silenzio_marcati, 1, 'A, ora con la firma confermata');
    assert.equal(report.silenzio_sospesi_nuovo_noleggio, 3, 'C, E, I restano in verifica');
    assert.equal((await leggi(A.id)).stato, 'SILENZIO_PERDITA_DEFINITIVA');
    for (const p of [C, E, I]) assert.equal((await leggi(p.id)).stato, 'COMUNICAZIONE_INVIATA');

    for (const [nome, p] of Object.entries({ A, B, C, D, E, F, G, I })) {
      const v = await verificaCatena(p.id);
      assert.equal(v.integra, true, `catena dell'audit di ${nome}: ${JSON.stringify(v)}`);
    }
  });
});
