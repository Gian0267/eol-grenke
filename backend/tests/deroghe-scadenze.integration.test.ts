import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { isolaDaServiziEsterni, verificaIsolamento } from './isolamento-test.js';

// Sprint 1D — deroghe alle scadenze per singola pratica, su PostgreSQL locale
// con dati sintetici, provider email finti e Stripe sostituito. Il caso
// concreto: un riacquisto con il termine per pagare scaduto l'11/12/2026,
// prorogato il 15/12 per la sola possibilita' di pagare fino a fine giornata,
// ora di Roma.
//
// La suite esegue lo scheduler, che legge TUTTE le pratiche del database:
// serve un database dedicato.
const database = process.env.EOL_DEROGHE_TEST_DB_URL;

const SEGRETO = 'jwt_fixture_deroghe';
const SCADENZA = new Date('2027-01-01T00:00:00.000Z'); // come la salva l'import
const T = (iso: string) => Date.parse(iso);
// Fine dell'11/12 e del 15/12 a Roma (ora solare, UTC+1)
const FINE_11_12 = '2026-12-11T23:00:00.000Z';
const FINE_15_12 = '2026-12-15T23:00:00.000Z';

test('deroghe alle scadenze: anteprima, salvataggio senza invii, audit, area cliente, email e scheduler', { skip: !database }, async t => {
  const url = new URL(database!);
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/eol_deroghe_test');
  assert.equal(url.search, '');
  isolaDaServiziEsterni(url.href, {
    NODE_ENV: 'test',
    JWT_SECRET: SEGRETO,
    FRONTEND_URL: 'https://eol.example.test',
    STRIPE_SECRET_KEY: 'sk_test_fixture_deroghe',
    STRIPE_WEBHOOK_SECRET: 'whsec_fixture_deroghe',
  });
  process.env.DISABLE_SCHEDULER = '1';

  // Ogni email finisce qui; i provider veri falliscono se mai raggiunti.
  const provider = await import('../src/providers/notification/email.provider.js');
  const inviate: { to: string; subject: string; html: string }[] = [];
  provider.SmtpEmailProvider.prototype.send = async function (to: string, subject: string, html: string) {
    inviate.push({ to, subject, html });
    return { success: true, messageId: 'finto' };
  };
  provider.SmtpEmailProvider.prototype.sendWithAttachment = async function (to: string, subject: string, html: string) {
    inviate.push({ to, subject, html });
    return { success: true, messageId: 'finto' };
  };
  for (const Vero of [provider.ResendEmailProvider, provider.PecEmailProvider]) {
    Vero.prototype.send = Vero.prototype.sendWithAttachment = async () => {
      throw new Error('Provider reale raggiunto in un test');
    };
  }

  // Le anteprime non devono firmare token: si contano le firme.
  let firme = 0;
  const firmaVera = jwt.sign;
  (jwt as { sign: unknown }).sign = (...args: unknown[]) => {
    firme++;
    return (firmaVera as (...a: unknown[]) => string)(...args);
  };
  t.after(() => { (jwt as { sign: unknown }).sign = firmaVera; });

  const { prisma } = await import('../src/lib/db.js');
  verificaIsolamento(url.href, ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']);
  const config = await import('../src/services/config.service.js');
  const { runScheduler } = await import('../src/services/scheduler.service.js');
  const { anteprimaScheduler, leggiRiferimento } = await import('../src/services/anteprima-scheduler.service.js');
  const { applicaModifica } = await import('../src/services/scadenze-pratica.service.js');
  const termini = await import('../src/services/termine-scelta.service.js');
  const { verificaCatena } = await import('../src/services/audit.service.js');
  const { stripeProvider } = await import('../src/services/payment.service.js');
  const express = (await import('express')).default;
  const clienteRoutes = (await import('../src/routes/cliente.routes.js')).default;
  const advancedRoutes = (await import('../src/routes/backoffice-advanced.routes.js')).default;
  assert.ok(stripeProvider);

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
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

  // Nessuna chiamata a Stripe; chiave "live" per poter offrire la carta a una pratica LIVE.
  t.mock.method(stripeProvider, 'initiatePayment', async () => ({
    session_id: `cs_fixture_${randomUUID()}`,
    redirect_url: 'https://checkout.stripe.com/c/pay/fixture',
    provider: 'STRIPE' as const,
    stato: 'PENDING' as const,
  }));
  Object.defineProperty(stripeProvider, 'live', { value: true, configurable: true });

  t.mock.timers.enable({ apis: ['Date'], now: T('2026-12-15T10:30:00Z') });
  const adesso = (iso: string) => t.mock.timers.setTime(T(iso));

  const chiama = async (metodo: string, path: string, o: { token?: string; body?: unknown; utente?: string } = {}) => {
    // Un millisecondo per chiamata: la catena dell'audit e' ordinata per
    // istante, e con l'orologio fermo due eventi della stessa pratica
    // avrebbero lo stesso istante.
    t.mock.timers.tick(1);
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
  await imposta('flags.abilita_pagamento_online', 'true', 'BOOLEAN');
  config.invalidateCache();

  const backoffice = await prisma.utente_NSM.create({
    data: { nome: 'Back', cognome: 'Office', email: `bo-${randomUUID()}@example.test`, password: 'x', ruolo: 'BACKOFFICE_INTERNO' },
  });
  const admin = await prisma.utente_NSM.create({
    data: { nome: 'Ammi', cognome: 'Nistratore', email: `ad-${randomUUID()}@example.test`, password: 'x', ruolo: 'ADMIN' },
  });
  const agente = await prisma.utente_NSM.create({
    data: { nome: 'Agente', cognome: 'Uno', email: `ag-${randomUUID()}@example.test`, password: 'x', ruolo: 'AGENTE' },
  });

  const html = {
    scelta: (g: string) => `<p>Termine per la scelta: ${g}</p>`,
    pagamento: (g: string) => `<p>&#x23F0; Termine per il pagamento: ${g}</p>`,
  };

  let seq = 0;
  const pratica = async (o: {
    stato: string; termine?: [string, string]; decisione?: string; linkFinoA?: string;
    comunicazioni?: { tipo: string; html: string; il: string }[]; pagamento?: string;
  }) => {
    const ref = `${++seq}-${randomUUID().slice(0, 6)}`;
    const p = await prisma.contratto_EOL.create({
      data: {
        ambiente: 'LIVE',
        contratto_nsm_id: `NSM-D-${ref}`,
        contratto_grenke_id: `G-D-${ref}`,
        cliente: {
          create: { ambiente: 'LIVE', ragione_sociale: `Cliente sintetico ${ref}`, email: `d${seq}@example.test`, piva: `PD${ref}` },
        },
        data_stipula: new Date('2024-01-01T00:00:00Z'),
        data_scadenza: SCADENZA,
        canone_mensile: 30, numero_mesi: 36, monte_canoni: 1080, beni_json: '[]',
        pricing_riacquisto: 100, pricing_grenke: 50, margine_lordo: 50, valore_gift_card: 0,
        stato: o.stato, origine: 'Fixture', data_importazione: new Date('2026-09-01T00:00:00Z'),
        stato_riconciliazione: 'RICONCILIATO_AUTO', agente_assegnato: { connect: { id: agente.id } },
        ...(o.termine ? { termine_scelta_giorno: o.termine[0], termine_scelta_fonte: o.termine[1] } : {}),
        ...(o.decisione ? { decisioni: { create: { opzione_scelta: o.decisione, otp_verificato: true, otp_metodo: 'EMAIL' } } } : {}),
      },
    });
    if (o.linkFinoA) {
      await prisma.contratto_EOL.update({
        where: { id: p.id },
        data: { token_accesso_cliente: firmaVera({ contratto_eol_id: p.id, cliente_id: p.cliente_id, exp: Math.floor(T(o.linkFinoA) / 1000) }, SEGRETO) },
      });
    }
    for (const c of o.comunicazioni ?? []) {
      await prisma.comunicazione.create({
        data: {
          contratto_eol_id: p.id, tipo: c.tipo, canale: 'EMAIL', destinatario: `d${seq}@example.test`, oggetto: c.tipo,
          corpo_html: c.html, data_invio: new Date(c.il), esito_invio: 'INVIATO',
        },
      });
    }
    if (o.pagamento) {
      await prisma.pagamento.create({
        data: {
          contratto_eol_id: p.id, metodo: 'BONIFICO', stato: o.pagamento, natura_giuridica: 'AZIENDA',
          importo_netto: 100, importo_iva: 22, importo_totale: 122,
          ...(o.pagamento === 'COMPLETATO' ? { data_completato: new Date('2026-12-10T10:00:00Z') } : {}),
        },
      });
    }
    return prisma.contratto_EOL.findUniqueOrThrow({ where: { id: p.id } });
  };
  const leggi = (id: string) => prisma.contratto_EOL.findUniqueOrThrow({ where: { id } });
  const tokenFisso = (p: { id: string; cliente_id: string }, finoA: string) =>
    firmaVera({ contratto_eol_id: p.id, cliente_id: p.cliente_id, exp: Math.floor(T(finoA) / 1000) }, SEGRETO);

  /** Tutto cio' che un salvataggio o un'anteprima potrebbe toccare. */
  const fotografia = async (id: string) => JSON.stringify({
    pratica: await leggi(id),
    decisioni: await prisma.decisione_Cliente.findMany({ where: { contratto_eol_id: id }, orderBy: { id: 'asc' } }),
    pagamenti: await prisma.pagamento.findMany({ where: { contratto_eol_id: id }, orderBy: { id: 'asc' } }),
    comunicazioni: await prisma.comunicazione.count({ where: { contratto_eol_id: id } }),
    audit: await prisma.audit_Event.count(),
    modifiche: await prisma.scadenza_Modifica.count(),
    task: await prisma.task_Escalation.count(),
  });

  const anteprima = (id: string, body: object, utente = backoffice.id) =>
    chiama('POST', `/api/backoffice/pratiche-dettaglio/${id}/scadenze/anteprima`, { utente, body });
  const applica = (id: string, body: object, utente = backoffice.id) =>
    chiama('POST', `/api/backoffice/pratiche-dettaglio/${id}/scadenze/applica`, { utente, body });

  // ─── Pratiche ───
  // R: il caso concreto. Riacquisto scelto, invito partito il 06/12 con termine
  // 11/12, link scaduto a fine 11/12. Oggi e' il 15/12.
  const R = await pratica({
    stato: 'DECISIONE_RIACQUISTO', termine: ['2026-12-02', 'NUOVO_INVIO_T30'], decisione: 'RIACQUISTO', linkFinoA: FINE_11_12,
    comunicazioni: [
      { tipo: 'COMUNICAZIONE_INIZIALE', html: html.scelta('02/12/2026'), il: '2026-09-18T08:00:00Z' },
      { tipo: 'INVITO_PAGAMENTO', html: html.pagamento('11/12/2026'), il: '2026-12-06T02:00:00Z' },
    ],
  });
  // R2: gemella di R senza invito gia' spedito (per vedere il salto del 16/12).
  const R2 = await pratica({ stato: 'DECISIONE_RIACQUISTO', termine: ['2026-12-02', 'NUOVO_INVIO_T30'], decisione: 'RIACQUISTO', linkFinoA: FINE_11_12 });
  // S: senza scelta, termine comunicato 11/12: candidata al silenzio il 16/12.
  const S = await pratica({
    stato: 'COMUNICAZIONE_INVIATA', termine: ['2026-12-11', 'COMUNICAZIONE_STORICA'],
    comunicazioni: [{ tipo: 'COMUNICAZIONE_INIZIALE', html: html.scelta('11/12/2026'), il: '2026-09-10T08:00:00Z' }],
  });
  // S2: termine comunicato 15/12, candidata al silenzio dal giro del 16/12; la
  // deroga arriva fra il piano e l'esecuzione di quel giro.
  const S2 = await pratica({
    stato: 'COMUNICAZIONE_INVIATA', termine: ['2026-12-15', 'COMUNICAZIONE_STORICA'],
    comunicazioni: [{ tipo: 'COMUNICAZIONE_INIZIALE', html: html.scelta('15/12/2026'), il: '2026-09-16T08:00:00Z' }],
  });
  // Q: riacquisto in corso con il termine di scelta prorogato oltre quello di pagamento.
  const Q = await pratica({
    stato: 'DECISIONE_RIACQUISTO_IN_CORSO', termine: ['2026-12-02', 'NUOVO_INVIO_T30'], decisione: 'RIACQUISTO', linkFinoA: FINE_11_12,
    comunicazioni: [{ tipo: 'COMUNICAZIONE_INIZIALE', html: html.scelta('02/12/2026'), il: '2026-09-18T08:00:00Z' }],
  });
  // Z: gia' in silenzio. P: gia' pagata.
  const Z = await pratica({
    stato: 'SILENZIO_PERDITA_DEFINITIVA', termine: ['2026-12-11', 'COMUNICAZIONE_STORICA'],
    comunicazioni: [{ tipo: 'COMUNICAZIONE_INIZIALE', html: html.scelta('11/12/2026'), il: '2026-09-10T08:00:00Z' }],
  });
  const P = await pratica({ stato: 'RIACQUISTO_PAGATO', termine: ['2026-12-02', 'NUOVO_INVIO_T30'], decisione: 'RIACQUISTO', pagamento: 'COMPLETATO' });
  // N: mai comunicata.
  const N = await pratica({ stato: 'LISTA_RICEVUTA' });

  await t.test('permessi: ADMIN e BACKOFFICE_INTERNO modificano, gli altri ruoli solo leggono', async () => {
    const deroga = { azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO', giorno: '2026-12-15' };
    const prima = await fotografia(R.id);
    assert.equal((await chiama('GET', `/api/backoffice/pratiche-dettaglio/${R.id}/scadenze`)).status, 401);
    const vista = await chiama('GET', `/api/backoffice/pratiche-dettaglio/${R.id}/scadenze`, { utente: agente.id });
    assert.equal(vista.status, 200);
    assert.equal(vista.body.puo_modificare, false);
    assert.equal(vista.body.scadenze.termine_pagamento.effettivo, '2026-12-11');
    assert.equal((await anteprima(R.id, deroga, agente.id)).status, 403);
    assert.equal((await applica(R.id, { ...deroga, motivazione: 'Tentativo agente', impronta: vista.body.scadenze.impronta }, agente.id)).status, 403);
    assert.equal((await anteprima(R.id, { azione: 'RETTIFICA_SCADENZA', giorno: '2027-01-10' }, agente.id)).status, 403);
    assert.equal((await chiama('POST', `/api/backoffice/pratiche-dettaglio/${R.id}/termine-scelta`, { utente: agente.id, body: { giorno: '2026-12-02', motivazione: 'Tentativo agente' } })).status, 403);
    // La vecchia rettifica senza anteprima e senza controllo del ruolo non esiste piu'
    assert.equal((await chiama('POST', `/api/backoffice/pratiche-dettaglio/${R.id}/modifica-deadline`, { utente: agente.id, body: { nuova_data: '2027-02-01', motivazione: 'x' } })).status, 404);
    assert.equal((await chiama('GET', `/api/backoffice/pratiche-dettaglio/${R.id}/scadenze`, { utente: admin.id })).body.puo_modificare, true);
    assert.equal(await fotografia(R.id), prima, 'nessun tentativo rifiutato ha scritto qualcosa');
  });

  await t.test('richieste non valide', async () => {
    assert.equal((await anteprima(R.id, { azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO', giorno: '15/12/2026' })).status, 400);
    assert.equal((await anteprima(R.id, { azione: 'DEROGA', voce: 'ALTRO', giorno: '2026-12-15' })).status, 400);
    assert.equal((await anteprima(R.id, { azione: 'SPOSTA' })).status, 400);
    assert.equal((await anteprima(R.id, { azione: 'REVOCA', voce: 'TERMINE_PAGAMENTO' })).status, 409, 'niente da revocare');
    assert.equal((await anteprima(N.id, { azione: 'DEROGA', voce: 'TERMINE_SCELTA', giorno: '2026-12-20' })).status, 409, 'mai comunicata');
    assert.equal((await anteprima(randomUUID(), { azione: 'RIEMISSIONE_LINK' })).status, 404);
  });

  await t.test('caso concreto: riacquisto con termine scaduto, prorogato fino a fine giornata', async () => {
    // Prima: il link del cliente e' scaduto con il termine dell'11/12.
    const vecchio = (await leggi(R.id)).token_accesso_cliente!;
    const respinto = await chiama('GET', '/api/cliente/decisione/riacquisto/stato', { token: vecchio });
    assert.equal(respinto.status, 401);
    assert.equal(respinto.body.codice, 'TOKEN_SCADUTO');

    // Anteprima: nessuna scrittura, nessuna firma, nessun invio.
    const deroga = { azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO', giorno: '2026-12-15' };
    const foto = await fotografia(R.id);
    const firmePrima = firme;
    const ante = await anteprima(R.id, deroga);
    assert.equal(ante.status, 200, JSON.stringify(ante.body));
    assert.equal(await fotografia(R.id), foto, 'l\'anteprima non scrive');
    assert.equal(firme, firmePrima, 'l\'anteprima non firma token');
    assert.equal(inviate.length, 0);

    const a = ante.body;
    assert.deepEqual(a.differenze.find((d: any) => d.voce === 'Termine per il pagamento (effettivo)'), {
      voce: 'Termine per il pagamento (effettivo)', prima: '11/12/2026', dopo: '15/12/2026',
    });
    assert.equal(a.prima.termine_pagamento.trascorso, true);
    assert.equal(a.dopo.termine_pagamento.trascorso, false);
    assert.equal(a.dopo.termine_pagamento.chiusura, FINE_15_12, 'fine giornata, ora di Roma');
    assert.equal(a.dopo.link.finestra_fino_a, FINE_15_12);
    assert.ok(a.avvisi.some((x: string) => x.includes('Riemetti link')), 'serve un link nuovo, azione separata');
    assert.ok(a.avvisi.some((x: string) => x.includes('non invia messaggi')));
    // Il prossimo giro, a deroga gia' trascorsa, salterebbe comunque il promemoria
    // e direbbe quale giorno ha usato: quello della deroga.
    assert.match(JSON.stringify(a.scheduler.prima), /PROMEMORIA_PAGAMENTO.*SALTATA.*ultimo giorno 11\/12\/2026/);
    assert.match(JSON.stringify(a.scheduler.dopo), /PROMEMORIA_PAGAMENTO.*SALTATA.*ultimo giorno 15\/12\/2026/);

    // Salvataggio: servono impronta e motivazione.
    assert.equal((await applica(R.id, { ...deroga, motivazione: 'Accordo telefonico' })).status, 400, 'senza impronta');
    assert.equal((await applica(R.id, { ...deroga, motivazione: 'ok', impronta: a.impronta })).status, 400, 'motivazione corta');
    // La pratica cambia dopo l'anteprima: si rifiuta e non scrive.
    await prisma.contratto_EOL.update({ where: { id: R.id }, data: { deroga_limite_sconto_giorno: '2026-11-30' } });
    assert.equal((await applica(R.id, { ...deroga, motivazione: 'Accordo telefonico', impronta: a.impronta })).status, 409);
    await prisma.contratto_EOL.update({ where: { id: R.id }, data: { deroga_limite_sconto_giorno: null } });

    const auditPrima = await prisma.audit_Event.count({ where: { contratto_eol_id: R.id } });
    const ok = await applica(R.id, { ...deroga, motivazione: 'Il cliente paga oggi: accordo telefonico', impronta: a.impronta });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.dopo.termine_pagamento.effettivo, '2026-12-15');
    assert.equal(inviate.length, 0, 'il salvataggio non spedisce nulla');
    const dopo = await leggi(R.id);
    assert.equal(dopo.deroga_termine_pagamento_giorno, '2026-12-15');
    assert.equal(dopo.stato, 'DECISIONE_RIACQUISTO', 'stato invariato');
    assert.equal(dopo.token_accesso_cliente, vecchio, 'il link non si riemette da solo');
    assert.equal(await prisma.decisione_Cliente.count({ where: { contratto_eol_id: R.id } }), 1);
    assert.equal(await prisma.comunicazione.count({ where: { contratto_eol_id: R.id } }), 2);

    // Audit: operatore, valore precedente, nuovo valore, ora.
    assert.equal(await prisma.audit_Event.count({ where: { contratto_eol_id: R.id } }), auditPrima + 1);
    const ev = await prisma.audit_Event.findFirstOrThrow({ where: { contratto_eol_id: R.id, azione: 'DEROGA_SCADENZA_IMPOSTATA' } });
    const d = JSON.parse(ev.dati_json);
    assert.equal(ev.attore_tipo, 'BACKOFFICE');
    assert.equal(ev.attore_id, backoffice.id);
    assert.match(ev.timestamp.toISOString(), /^2026-12-15T10:30:00\.\d{3}Z$/);
    assert.equal(d.voce, 'TERMINE_PAGAMENTO');
    assert.equal(d.operatore_id, backoffice.id);
    assert.equal(d.operatore_ruolo, 'BACKOFFICE_INTERNO');
    assert.equal(d.valore_precedente, null);
    assert.equal(d.valore_nuovo, '2026-12-15');
    assert.equal(d.effettivo_precedente, '2026-12-11');
    assert.equal(d.effettivo_nuovo, '2026-12-15');
    assert.equal(d.motivazione, 'Il cliente paga oggi: accordo telefonico');
    assert.equal(d.ora, ev.timestamp.toISOString());
    assert.equal(d.nessun_invio, true);
    const storia = await prisma.scadenza_Modifica.findMany({ where: { contratto_eol_id: R.id } });
    assert.equal(storia.length, 1);
    assert.equal(storia[0]!.operatore_id, backoffice.id);
    assert.equal(storia[0]!.effettivo_precedente, '2026-12-11');

    // Il vecchio link resta morto: la proroga non riapre da sola nulla.
    assert.equal((await chiama('GET', '/api/cliente/decisione/riacquisto/stato', { token: vecchio })).status, 401);

    // Riemissione del link: azione distinta, anteprima e poi salvataggio.
    const firmePrimaLink = firme;
    const anteLink = await anteprima(R.id, { azione: 'RIEMISSIONE_LINK' });
    assert.equal(anteLink.status, 200, JSON.stringify(anteLink.body));
    assert.equal(firme, firmePrimaLink, 'nemmeno l\'anteprima della riemissione firma');
    assert.equal(anteLink.body.dopo.link.attuale_fino_a, FINE_15_12);
    const link = await applica(R.id, { azione: 'RIEMISSIONE_LINK', motivazione: 'Link per pagare oggi, da dare al telefono', impronta: anteLink.body.impronta });
    assert.equal(link.status, 200, JSON.stringify(link.body));
    assert.equal(link.body.riemesso, true);
    assert.equal(inviate.length, 0, 'la riemissione non spedisce il link');
    const nuovo = (await leggi(R.id)).token_accesso_cliente!;
    assert.notEqual(nuovo, vecchio);
    // R ha scelto il riacquisto: la pagina di pagamento, come la mail di invito (Sprint 2A)
    assert.equal(link.body.link, `https://eol.example.test/pratica/${nuovo}/riacquisto`);
    assert.equal(new Date((jwt.decode(nuovo) as { exp: number }).exp * 1000).toISOString(), FINE_15_12);
    const evLink = JSON.parse((await prisma.audit_Event.findFirstOrThrow({ where: { contratto_eol_id: R.id, azione: 'LINK_CLIENTE_RIEMESSO' } })).dati_json);
    assert.equal(evLink.valore_precedente, FINE_11_12);
    assert.equal(evLink.valore_nuovo, FINE_15_12);
    assert.ok(!JSON.stringify(evLink).includes(nuovo), 'il token non finisce nell\'audit');

    // Area cliente: il pagamento e' possibile fino a fine giornata.
    const stato = await chiama('GET', '/api/cliente/decisione/riacquisto/stato', { token: nuovo });
    assert.equal(stato.body.stato, 'PAGAMENTO_DISPONIBILE');
    assert.deepEqual(stato.body.termine_pagamento, { ultimo_giorno: '2026-12-15', scaduto: false });
    assert.equal(stato.body.carta_disponibile, true);
    assert.equal(inviate.length, 0);
    assert.equal((await verificaCatena(R.id)).integra, true);
  });

  await t.test('termine di pagamento trascorso con il link ancora valido: niente pagamento online', async () => {
    // Q: deroga al termine di scelta fino al 20/12, il termine per pagare resta l'11/12.
    const deroga = { azione: 'DEROGA', voce: 'TERMINE_SCELTA', giorno: '2026-12-20' };
    const ante = await anteprima(Q.id, deroga);
    assert.equal(ante.status, 200, JSON.stringify(ante.body));
    assert.ok(ante.body.avvisi.some((x: string) => x.includes('va oltre quello di pagamento')));
    assert.ok(ante.body.avvisi.some((x: string) => x.includes('Scelta gia\' registrata')));
    assert.equal((await applica(Q.id, { ...deroga, motivazione: 'Fixture: scelta prorogata', impronta: ante.body.impronta })).status, 200);
    const anteLink = await anteprima(Q.id, { azione: 'RIEMISSIONE_LINK' });
    const link = await applica(Q.id, { azione: 'RIEMISSIONE_LINK', motivazione: 'Fixture: link fino al 20/12', impronta: anteLink.body.impronta });
    assert.equal(link.status, 200, JSON.stringify(link.body));
    const token = (await leggi(Q.id)).token_accesso_cliente!;
    const stato = await chiama('GET', '/api/cliente/decisione/riacquisto/stato', { token });
    assert.equal(stato.body.stato, 'TERMINE_PAGAMENTO_SCADUTO');
    assert.deepEqual(stato.body.termine_pagamento, { ultimo_giorno: '2026-12-11', scaduto: true });
    const checkout = await chiama('POST', '/api/cliente/decisione/riacquisto/scegli-metodo', { token, body: { metodo: 'STRIPE' } });
    assert.equal(checkout.status, 409);
    assert.match(checkout.body.errore, /11\/12\/2026/);
    assert.equal(inviate.length, 0);
  });

  await t.test('termine di scelta prorogato: area cliente, scheduler e anteprima dello scheduler', async () => {
    const giro16 = leggiRiferimento('2026-12-16T03:00');
    const primaDelGiro = await anteprimaScheduler(giro16);
    assert.ok(primaDelGiro.silenzio.some(r => r.id === S.id), 'senza deroga S andrebbe in silenzio');

    const deroga = { azione: 'DEROGA', voce: 'TERMINE_SCELTA', giorno: '2026-12-18' };
    const ante = await anteprima(S.id, deroga);
    assert.equal(ante.status, 200, JSON.stringify(ante.body));
    assert.match(JSON.stringify(ante.body.scheduler.prima), /"fase":"SILENZIO","esito":"ESEGUITA"/);
    assert.doesNotMatch(JSON.stringify(ante.body.scheduler.dopo), /SILENZIO/);
    assert.equal(ante.body.dopo.termine_scelta.comunicato, '2026-12-11', 'il giorno comunicato resta');
    assert.equal(ante.body.dopo.termine_scelta.effettivo, '2026-12-18');
    const ok = await applica(S.id, { ...deroga, motivazione: 'Il cliente ha chiesto tempo fino al 18', impronta: ante.body.impronta }, admin.id);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const s = await leggi(S.id);
    assert.equal(s.termine_scelta_giorno, '2026-12-11');
    assert.equal(s.deroga_termine_scelta_giorno, '2026-12-18');

    // L'anteprima dello scheduler (Sprint 1C) usa lo stesso valore effettivo.
    const conDeroga = await anteprimaScheduler(giro16);
    assert.ok(!conDeroga.silenzio.some(r => r.id === S.id));

    // L'area cliente mostra il giorno effettivo e accetta la scelta.
    const token = tokenFisso(S, '2027-01-31T00:00:00Z');
    const area = await chiama('GET', '/api/cliente/pratica', { token });
    assert.equal(area.body.termine_scelta.ultimo_giorno, '2026-12-18');
    assert.equal(area.body.termine_scelta.scaduto, false);
    termini.controllaTermine({ ...s, decisioni: [], richieste_contatto: [] }, new Date());
  });

  await t.test('giro del 15/12: la mail riporta il termine effettivo, la storia conserva le date comunicate', async () => {
    // Giro del 15/12 alle 03:00 di Roma, con la deroga di R gia' salvata (come se
    // l'operatore l'avesse impostata la sera prima): parte il promemoria, e la
    // mail riporta il giorno della deroga.
    const primaR = inviate.length;
    await runScheduler(new Date('2026-12-15T02:00:00Z'));
    const mailR = inviate.slice(primaR).filter(m => m.subject.includes(R.contratto_grenke_id));
    assert.equal(mailR.length, 1, 'un promemoria per R');
    assert.match(mailR[0]!.html, /Termine per il pagamento: 15\/12\/2026/);
    assert.doesNotMatch(mailR[0]!.html, /11\/12\/2026/);
    assert.ok(mailR[0]!.html.includes((await leggi(R.id)).token_accesso_cliente!), 'il link e\' quello riemesso');

    // La storia conserva entrambe le date comunicate.
    const vista = await chiama('GET', `/api/backoffice/pratiche-dettaglio/${R.id}/scadenze`, { utente: backoffice.id });
    const pagamenti = vista.body.storia.date_comunicate.filter((c: any) => c.termine_pagamento.length > 0);
    assert.deepEqual(pagamenti.map((c: any) => [c.tipo, c.termine_pagamento]), [
      ['INVITO_PAGAMENTO', ['2026-12-11']],
      ['INVITO_PAGAMENTO_PROMEMORIA', ['2026-12-15']],
    ]);
    assert.deepEqual(vista.body.storia.modifiche.map((m: any) => [m.voce, m.azione, m.operatore]), [
      ['TERMINE_PAGAMENTO', 'DEROGA', 'Back Office'],
      ['LINK_CLIENTE', 'RIEMISSIONE', 'Back Office'],
    ]);
  });

  await t.test('fine della proroga: si paga fino alle 23:59:59 di Roma, non oltre', async () => {
    const token = (await leggi(R.id)).token_accesso_cliente!;
    adesso('2026-12-15T22:59:59Z'); // 23:59:59 a Roma
    assert.equal((await chiama('GET', '/api/cliente/decisione/riacquisto/stato', { token })).body.stato, 'PAGAMENTO_DISPONIBILE');
    const prima = inviate.length;
    const checkout = await chiama('POST', '/api/cliente/decisione/riacquisto/scegli-metodo', { token, body: { metodo: 'STRIPE' } });
    assert.equal(checkout.status, 200, JSON.stringify(checkout.body));
    adesso(FINE_15_12); // mezzanotte a Roma: fine della proroga
    const dopo = await chiama('GET', '/api/cliente/decisione/riacquisto/stato', { token });
    assert.equal(dopo.status, 401);
    assert.equal(dopo.body.codice, 'TOKEN_SCADUTO');
    assert.equal(inviate.length, prima);
  });

  await t.test('giri del 16/12 e del 19/12: deroga arrivata fra piano ed esecuzione, poi il silenzio', async () => {
    // Giro del 16/12: R2 (gemella senza deroga) salta per l'11/12; S ha la
    // deroga e non va in silenzio; S2 riceve la deroga mentre il giro e' fra
    // piano ed esecuzione, e non va in silenzio nemmeno lei.
    adesso('2026-12-16T02:00:00Z');
    const anteGiro = await anteprimaScheduler(leggiRiferimento('2026-12-16T03:00'));
    assert.ok(anteGiro.silenzio.some(r => r.id === S2.id));
    assert.ok(!anteGiro.silenzio.some(r => r.id === S.id));
    assert.match(JSON.stringify(anteGiro.saltate.filter(r => r.id === R2.id)), /ultimo giorno 11\/12\/2026/);
    const report = await runScheduler(new Date('2026-12-16T02:00:00Z'), {
      traPianoEdEsecuzione: async fase => {
        if (fase !== 'SENZA_SCELTA') return;
        await applicaModifica(S2.id, { azione: 'DEROGA', voce: 'TERMINE_SCELTA', giorno: '2026-12-18' },
          'Deroga salvata durante il giro', { id: backoffice.id, ruolo: 'BACKOFFICE_INTERNO' }, undefined);
      },
    });
    assert.equal((await leggi(S.id)).stato, 'COMUNICAZIONE_INVIATA');
    assert.equal((await leggi(S2.id)).stato, 'COMUNICAZIONE_INVIATA', 'la deroga salvata durante il giro vince sul piano');
    assert.ok(report.silenzio_evitati_scelta_arrivata >= 1);
    assert.equal(await prisma.audit_Event.count({ where: { contratto_eol_id: { in: [S.id, S2.id] }, azione: 'SILENZIO_DEFINITO' } }), 0);

    // Giro del 19/12: la deroga del 18 e' trascorsa, il silenzio arriva.
    adesso('2026-12-19T02:00:00Z');
    await runScheduler(new Date('2026-12-19T02:00:00Z'));
    assert.equal((await leggi(S.id)).stato, 'SILENZIO_PERDITA_DEFINITIVA');
    const sil = JSON.parse((await prisma.audit_Event.findFirstOrThrow({ where: { contratto_eol_id: S.id, azione: 'SILENZIO_DEFINITO' } })).dati_json);
    assert.equal(sil.termine_scelta_giorno, '2026-12-18');
  });

  await t.test('il salvataggio non riapre pratiche e non tocca scelte e incassi', async () => {
    const fotoZ = await fotografia(Z.id);
    const ante = await anteprima(Z.id, { azione: 'DEROGA', voce: 'TERMINE_SCELTA', giorno: '2026-12-20' });
    assert.ok(ante.body.avvisi.some((x: string) => x.includes('non la riapre')));
    assert.equal(await fotografia(Z.id), fotoZ);
    const prima = inviate.length;
    assert.equal((await applica(Z.id, { azione: 'DEROGA', voce: 'TERMINE_SCELTA', giorno: '2026-12-20', motivazione: 'Fixture: pratica in silenzio', impronta: ante.body.impronta })).status, 200);
    assert.equal((await leggi(Z.id)).stato, 'SILENZIO_PERDITA_DEFINITIVA');
    await assert.rejects(
      termini.registraSceltaEntroTermine(Z.id, {}, async tx => {
        await tx.decisione_Cliente.create({ data: { contratto_eol_id: Z.id, opzione_scelta: 'CONTATTO' } });
      }),
      (e: any) => e.codice === 'PRATICA_IN_SILENZIO',
    );

    const pagamentoPrima = await prisma.pagamento.findMany({ where: { contratto_eol_id: P.id } });
    const anteP = await anteprima(P.id, { azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO', giorno: '2026-12-31' });
    assert.ok(anteP.body.avvisi.some((x: string) => x.includes('Pagamento gia\' completato')));
    assert.equal((await applica(P.id, { azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO', giorno: '2026-12-31', motivazione: 'Fixture: pratica pagata', impronta: anteP.body.impronta })).status, 200);
    const p = await leggi(P.id);
    assert.equal(p.stato, 'RIACQUISTO_PAGATO');
    assert.deepEqual(await prisma.pagamento.findMany({ where: { contratto_eol_id: P.id } }), pagamentoPrima);
    assert.equal(await prisma.decisione_Cliente.count({ where: { contratto_eol_id: P.id } }), 1);
    assert.equal(inviate.length, prima);
  });

  await t.test('revoca e rettifica della scadenza Grenke', async () => {
    // Revoca: torna il valore della regola.
    const ante = await anteprima(R.id, { azione: 'REVOCA', voce: 'TERMINE_PAGAMENTO' });
    assert.equal(ante.status, 200);
    const r = await applica(R.id, { azione: 'REVOCA', voce: 'TERMINE_PAGAMENTO', motivazione: 'Fixture: proroga revocata', impronta: ante.body.impronta });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await leggi(R.id)).deroga_termine_pagamento_giorno, null);
    const ev = JSON.parse((await prisma.audit_Event.findFirstOrThrow({ where: { contratto_eol_id: R.id, azione: 'DEROGA_SCADENZA_REVOCATA' } })).dati_json);
    assert.deepEqual([ev.valore_precedente, ev.valore_nuovo, ev.effettivo_precedente, ev.effettivo_nuovo], ['2026-12-15', null, '2026-12-15', '2026-12-11']);

    // Rettifica: si spostano le date derivate, non il termine comunicato.
    const ret = await anteprima(R2.id, { azione: 'RETTIFICA_SCADENZA', giorno: '2027-01-10' });
    assert.equal(ret.status, 200, JSON.stringify(ret.body));
    assert.equal(ret.body.dopo.termine_pagamento.calcolato, '2026-12-20');
    assert.equal(ret.body.dopo.termine_scelta.effettivo, '2026-12-02');
    assert.ok(ret.body.avvisi.some((x: string) => x.includes('non cambia')));
    const salvata = await applica(R2.id, { azione: 'RETTIFICA_SCADENZA', giorno: '2027-01-10', motivazione: 'Scadenza corretta da Grenke', impronta: ret.body.impronta }, admin.id);
    assert.equal(salvata.status, 200, JSON.stringify(salvata.body));
    const r2 = await leggi(R2.id);
    assert.equal(r2.data_scadenza!.toISOString(), '2027-01-10T00:00:00.000Z');
    assert.equal(r2.termine_scelta_giorno, '2026-12-02');
    const evR = JSON.parse((await prisma.audit_Event.findFirstOrThrow({ where: { contratto_eol_id: R2.id, azione: 'SCADENZA_GRENKE_RETTIFICATA' } })).dati_json);
    assert.deepEqual([evR.valore_precedente, evR.valore_nuovo, evR.operatore_ruolo], ['2027-01-01', '2027-01-10', 'ADMIN']);
    for (const [nome, id] of Object.entries({ R: R.id, R2: R2.id, S: S.id, S2: S2.id, Q: Q.id, Z: Z.id, P: P.id })) {
      const v = await verificaCatena(id);
      assert.equal(v.integra, true, `catena dell'audit di ${nome}: ${JSON.stringify(v)}`);
    }
  });
  await t.test('leggere il link non lo riemette, ne\' dal backoffice ne\' dal cliente', async () => {
    // L: riacquisto scelto, termine per pagare prorogato al 22/12. Il link
    // salvato chiude alla fine del 20/12, prima della finestra.
    adesso('2026-12-20T09:00:00Z');
    const FINE_20_12 = '2026-12-20T23:00:00.000Z';
    const FINE_22_12 = '2026-12-22T23:00:00.000Z';
    const L = await pratica({
      stato: 'DECISIONE_RIACQUISTO', termine: ['2026-12-02', 'NUOVO_INVIO_T30'], decisione: 'RIACQUISTO', linkFinoA: FINE_20_12,
      comunicazioni: [{ tipo: 'COMUNICAZIONE_INIZIALE', html: html.scelta('02/12/2026'), il: '2026-09-18T08:00:00Z' }],
    });
    const deroga = { azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO', giorno: '2026-12-22' };
    const ante = await anteprima(L.id, deroga);
    assert.equal(ante.status, 200, JSON.stringify(ante.body));
    assert.equal((await applica(L.id, { ...deroga, motivazione: 'Fixture: proroga al 22/12', impronta: ante.body.impronta })).status, 200);
    const salvato = (await leggi(L.id)).token_accesso_cliente!;
    const inviatePrima = inviate.length;

    const linkDelBackoffice = () => chiama('GET', `/api/backoffice/pratiche-dettaglio/${L.id}/link-pagamento`, { utente: backoffice.id });

    // Link valido ma piu' corto della finestra: si mostra com'e', con la sua scadenza.
    const foto = await fotografia(L.id);
    const firmePrima = firme;
    for (let i = 0; i < 2; i++) {
      const lp = await linkDelBackoffice();
      assert.equal(lp.status, 200, JSON.stringify(lp.body));
      assert.equal(lp.body.link, `https://eol.example.test/pratica/${salvato}/riacquisto`);
      assert.equal(lp.body.scade, FINE_20_12, 'la scadenza vera del link mostrato');
      assert.equal(lp.body.finestra_fino_a, FINE_22_12);
      assert.equal(lp.body.piu_corto, true);
    }
    // Il backoffice guarda anche la sezione Scadenze.
    assert.equal((await chiama('GET', `/api/backoffice/pratiche-dettaglio/${L.id}/scadenze`, { utente: backoffice.id })).status, 200);
    assert.equal(firme, firmePrima, 'le letture del backoffice non firmano token');
    assert.equal(await fotografia(L.id), foto, 'le letture del backoffice non scrivono (token, audit, storia)');

    // Il cliente apre la sua area con quel link: l'unica scrittura e' la
    // registrazione dell'apertura (gia' esistente), il token non cambia.
    const eventiPrima = await prisma.audit_Event.count({ where: { contratto_eol_id: L.id } });
    assert.equal((await chiama('GET', '/api/cliente/pratica', { token: salvato })).status, 200);
    assert.equal((await chiama('GET', '/api/cliente/decisione/riacquisto/stato', { token: salvato })).status, 200);
    const eventiNuovi = await prisma.audit_Event.findMany({
      where: { contratto_eol_id: L.id }, orderBy: { timestamp: 'asc' }, skip: eventiPrima,
    });
    assert.deepEqual([...new Set(eventiNuovi.map(e => e.azione))], ['LINK_APERTO_DAL_CLIENTE']);
    assert.equal(firme, firmePrima, 'nemmeno le letture del cliente firmano token');
    assert.equal((await leggi(L.id)).token_accesso_cliente, salvato);
    assert.equal(await prisma.scadenza_Modifica.count({ where: { contratto_eol_id: L.id } }), 1, 'solo la deroga');

    // Link salvato scaduto, finestra ancora aperta: la lettura non lo
    // sostituisce, dice di riemetterlo dalla sezione Scadenze.
    adesso('2026-12-21T10:00:00Z');
    const foto2 = await fotografia(L.id);
    const scaduto = await linkDelBackoffice();
    assert.equal(scaduto.status, 409, JSON.stringify(scaduto.body));
    assert.equal(scaduto.body.da_riemettere, true);
    assert.match(scaduto.body.error, /Scadenze e deroghe/);
    assert.equal(firme, firmePrima);
    assert.equal(await fotografia(L.id), foto2);
    // Solo gli operatori che gestiscono i pagamenti vedono il link.
    assert.equal((await chiama('GET', `/api/backoffice/pratiche-dettaglio/${L.id}/link-pagamento`, { utente: agente.id })).status, 403);

    // La riemissione resta l'azione esplicita: dopo, la lettura mostra il link nuovo.
    const anteLink = await anteprima(L.id, { azione: 'RIEMISSIONE_LINK' });
    const riemesso = await applica(L.id, { azione: 'RIEMISSIONE_LINK', motivazione: 'Fixture: link da dettare al telefono', impronta: anteLink.body.impronta });
    assert.equal(riemesso.status, 200, JSON.stringify(riemesso.body));
    const nuovo = (await leggi(L.id)).token_accesso_cliente!;
    assert.notEqual(nuovo, salvato);
    const dopo = await linkDelBackoffice();
    assert.equal(dopo.status, 200);
    assert.equal(dopo.body.link, `https://eol.example.test/pratica/${nuovo}/riacquisto`);
    assert.equal(dopo.body.scade, FINE_22_12);
    assert.equal(dopo.body.piu_corto, false);
    assert.equal(await prisma.audit_Event.count({ where: { contratto_eol_id: L.id, azione: 'LINK_CLIENTE_RIEMESSO' } }), 1);
    assert.equal(inviate.length, inviatePrima, 'niente parte');
    assert.equal((await verificaCatena(L.id)).integra, true);
  });

  await t.test('deroga dello sconto: valida fino a fine giornata, ora di Roma', async () => {
    // V: la regola dava il 30/11, gia' passato. Deroga al 22/12.
    adesso('2026-12-22T08:00:00Z'); // 09:00 a Roma
    await imposta('link_nuovo_noleggio_generico', 'https://onboarding.example.test/nuovo', 'TESTO');
    await imposta('flags.abilita_sconto_nuovo_noleggio', 'true', 'BOOLEAN');
    config.invalidateCache();
    const V = await pratica({
      stato: 'COMUNICAZIONE_INVIATA', termine: ['2026-12-28', 'VERIFICATO_BACKOFFICE'],
      comunicazioni: [{ tipo: 'COMUNICAZIONE_INIZIALE', html: html.scelta('28/12/2026'), il: '2026-11-20T08:00:00Z' }],
    });
    const token = tokenFisso(V, '2026-12-28T23:00:00Z');
    const FINE_22_12 = '2026-12-22T23:00:00.000Z';

    const deroga = { azione: 'DEROGA', voce: 'LIMITE_SCONTO_NUOVO_NOLEGGIO', giorno: '2026-12-22' };
    const ante = await anteprima(V.id, deroga);
    assert.equal(ante.status, 200, JSON.stringify(ante.body));
    assert.equal(ante.body.prima.limite_sconto.effettivo, '2026-11-30');
    assert.equal(ante.body.prima.limite_sconto.trascorso, true);
    assert.equal(ante.body.dopo.limite_sconto.effettivo, '2026-12-22');
    assert.equal(ante.body.dopo.limite_sconto.chiusura, FINE_22_12, 'mezzanotte di Roma');
    assert.equal(ante.body.dopo.limite_sconto.trascorso, false);
    assert.ok(ante.body.effetti.some((x: string) => x.includes('entro fine giornata')));
    const ok = await applica(V.id, { ...deroga, motivazione: 'Fixture: sconto concesso fino a oggi', impronta: ante.body.impronta });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));

    const { variabiliSconto } = await import('../src/lib/sconto-nuovo-noleggio.js');
    const inTempo = async () => {
      const area = await chiama('GET', '/api/cliente/pratica', { token });
      assert.equal(area.status, 200, JSON.stringify(area.body));
      const bo = await chiama('GET', `/api/backoffice/pratiche-dettaglio/${V.id}`, { utente: backoffice.id });
      assert.equal(bo.status, 200);
      const email = await variabiliSconto(await leggi(V.id));
      const sezione = (await chiama('GET', `/api/backoffice/pratiche-dettaglio/${V.id}/scadenze`, { utente: backoffice.id })).body;
      return {
        area: area.body.nuovo_noleggio.disponibile,
        backoffice: bo.body.sconto_nuovo_noleggio.applicabile,
        email: email.sconto_attivo,
        giorni: email.giorni_al_limite,
        data_email: email.sconto_data_limite,
        trascorso: sezione.scadenze.limite_sconto.trascorso,
      };
    };

    // Ultimo giorno, di mattina: con il confronto di prima (00:00 UTC) era gia' chiuso.
    assert.deepEqual(await inTempo(), { area: true, backoffice: true, email: true, giorni: 0, data_email: '22/12/2026', trascorso: false });
    // 23:59:59.9 a Roma: ancora valido, e il cliente puo' dichiararsi.
    // (Ogni chiamata del test fa avanzare l'orologio di 1 ms.)
    adesso('2026-12-22T22:59:59.900Z');
    assert.deepEqual(await inTempo(), { area: true, backoffice: true, email: true, giorni: 0, data_email: '22/12/2026', trascorso: false });
    const dich = await chiama('POST', '/api/cliente/decisione/nuovo-noleggio', { token });
    assert.equal(dich.status, 200, JSON.stringify(dich.body));
    assert.equal(dich.body.data_limite, '2026-12-22T00:00:00.000Z');

    // Mezzanotte di Roma: chiuso ovunque.
    adesso(FINE_22_12);
    assert.deepEqual(await inTempo(), { area: false, backoffice: false, email: false, giorni: -1, data_email: '22/12/2026', trascorso: true });
    const tardi = await chiama('POST', '/api/cliente/decisione/nuovo-noleggio', { token });
    assert.equal(tardi.status, 400);
    assert.match(tardi.body.errore, /scaduto/);

    // Conferma della firma senza data, alle 00:30 di Roma del 23/12: e' una
    // firma del 23/12 (non del 22/12, come direbbe il giorno UTC), oltre il limite.
    adesso('2026-12-22T23:30:00Z');
    const firma = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${V.id}/nuovo-noleggio-spedito`, { utente: backoffice.id, body: {} });
    assert.equal(firma.status, 400, JSON.stringify(firma.body));
    assert.match(firma.body.error, /23\/12\/2026.*oltre il limite del 22\/12\/2026/);
    assert.equal((await leggi(V.id)).nuovo_noleggio_spedito_il, null);
    assert.equal((await verificaCatena(V.id)).integra, true);
  });
});
