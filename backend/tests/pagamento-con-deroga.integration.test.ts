import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type Stripe from 'stripe';
import { isolaDaServiziEsterni, verificaIsolamento } from './isolamento-test.js';

// Sprint 2A — pagamento dopo il termine ordinario, con una deroga del
// backoffice. Il flusso intero su una pratica sintetica: decisione di
// riacquisto, deroga al termine di pagamento, riemissione del link, area
// cliente, «Richiesta di pagamento», checkout Stripe simulato e incasso.
// PostgreSQL locale, provider email finti, Stripe sostituito: nessuna rete.
// Non esegue lo scheduler: usa il database dei pagamenti.
const database = process.env.EOL_PAGAMENTI_TEST_DB_URL;

const SEGRETO = 'jwt_fixture_pagamento_deroga';
const T = (iso: string) => Date.parse(iso);
// Scadenza Grenke 01/01/2027: termine ordinario per pagare 11/12 (T-21)
const FINE_11_12 = '2026-12-11T23:00:00.000Z';
const FINE_18_12 = '2026-12-18T23:00:00.000Z'; // mezzanotte di Roma dopo il 18/12
const OGGI = '2026-12-16T09:00:00.000Z';

test('pagamento dopo il termine ordinario con deroga del backoffice', { skip: !database }, async t => {
  const url = new URL(database!);
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/eol_pagamenti_test');
  assert.equal(url.search, '');
  isolaDaServiziEsterni(url.href, {
    NODE_ENV: 'test',
    JWT_SECRET: SEGRETO,
    FRONTEND_URL: 'https://eol.example.test',
    STRIPE_SECRET_KEY: 'sk_test_fixture_eol',
    STRIPE_WEBHOOK_SECRET: 'whsec_fixture_eol',
  });
  process.env.DISABLE_SCHEDULER = '1';

  // Ogni email finisce qui; i provider veri falliscono se mai raggiunti.
  const provider = await import('../src/providers/notification/email.provider.js');
  const inviate: { to: string; subject: string; html: string }[] = [];
  // Il provider finto accetta, rifiuta (come fanno SMTP e Resend) o lancia;
  // `alMomentoDellInvio` guarda il database mentre la mail sta partendo.
  let modoEmail: 'accetta' | 'rifiuta' | 'lancia' = 'accetta';
  let alMomentoDellInvio: (() => Promise<void>) | null = null;
  const finto = async function (to: string, subject: string, html: string) {
    await alMomentoDellInvio?.();
    if (modoEmail === 'lancia') throw new Error('ECONNRESET smtp.fixture.test:587 (errore grezzo simulato)');
    if (modoEmail === 'rifiuta') return { success: false, error: '451 4.3.0 rifiuto grezzo simulato' };
    inviate.push({ to, subject, html });
    return { success: true, messageId: 'finto' };
  };
  provider.SmtpEmailProvider.prototype.send = finto;
  provider.SmtpEmailProvider.prototype.sendWithAttachment = finto;
  for (const Vero of [provider.ResendEmailProvider, provider.PecEmailProvider]) {
    Vero.prototype.send = Vero.prototype.sendWithAttachment = async () => {
      throw new Error('Provider reale raggiunto in un test');
    };
  }

  const { default: express } = await import('express');
  const { default: jwt } = await import('jsonwebtoken');
  const { prisma } = await import('../src/lib/db.js');
  verificaIsolamento(url.href, ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']);
  const config = await import('../src/services/config.service.js');
  const { stripeProvider, gestisciWebhookStripe } = await import('../src/services/payment.service.js');
  const { verificaCatena } = await import('../src/services/audit.service.js');
  const clienteRoutes = (await import('../src/routes/cliente.routes.js')).default;
  const advancedRoutes = (await import('../src/routes/backoffice-advanced.routes.js')).default;
  assert.ok(stripeProvider);
  assert.equal(stripeProvider.live, false);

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

  // Stripe: la sessione di checkout e la sua lettura dal webhook sono finte
  const sessioni = new Map<string, { pratica: string; centesimi: number }>();
  t.mock.method(stripeProvider, 'initiatePayment', async (importo: number, _valuta: string, metadata: { contratto_eol_id: string }) => {
    const id = `cs_test_${randomUUID()}`;
    sessioni.set(id, { pratica: metadata.contratto_eol_id, centesimi: Math.round(importo * 100) });
    return { session_id: id, redirect_url: `https://checkout.stripe.com/c/pay/${id}`, provider: 'STRIPE' as const, stato: 'PENDING' as const };
  });
  // Stripe conferma cio' che EOL ha chiesto: stessa pratica, stesso importo
  const sessionePagata = (id: string) => ({
    id, mode: 'payment', livemode: false, currency: 'eur', amount_total: sessioni.get(id)!.centesimi,
    metadata: { contratto_eol_id: sessioni.get(id)!.pratica }, payment_status: 'paid', status: 'complete', payment_intent: `pi_test_${id}`,
  }) as unknown as Stripe.Checkout.Session;

  t.mock.timers.enable({ apis: ['Date'], now: T(OGGI) });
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
    'timeline.pagamento_riacquisto': '26', 'timeline.invito_pagamento_promemoria': '23',
    'timeline.termine_accredito_bonifico': '21', 'timeline.deadline_decisione': '20',
  })) await imposta(k, v);
  await imposta('flags.abilita_pagamento_online', 'true', 'BOOLEAN');
  await imposta('flags.abilita_sconto_nuovo_noleggio', 'true', 'BOOLEAN');
  config.invalidateCache();

  const backoffice = await prisma.utente_NSM.create({
    data: { nome: 'Back', cognome: 'Office', email: `bo-${randomUUID()}@example.test`, password: 'x', ruolo: 'BACKOFFICE_INTERNO' },
  });
  const agente = await prisma.utente_NSM.create({
    data: { nome: 'Agente', cognome: 'Uno', email: `ag-${randomUUID()}@example.test`, password: 'x', ruolo: 'AGENTE' },
  });

  const firma = (p: { id: string; cliente_id: string }, finoA: string) =>
    jwt.sign({ contratto_eol_id: p.id, cliente_id: p.cliente_id, exp: Math.floor(T(finoA) / 1000) }, SEGRETO);

  let seq = 0;
  /** Pratica TEST comunicata, termine di scelta 11/12, link ordinario scaduto a fine 11/12. */
  const pratica = async (o: { stato?: string; dichiarata?: string } = {}) => {
    const ref = `${++seq}-${randomUUID().slice(0, 6)}`;
    const p = await prisma.contratto_EOL.create({
      data: {
        ambiente: 'TEST',
        contratto_nsm_id: `NSM-PD-${ref}`,
        contratto_grenke_id: `G-PD-${ref}`,
        cliente: { create: { ambiente: 'TEST', ragione_sociale: `Cliente sintetico ${ref}`, email: `pd${seq}@example.test`, piva: `PD${ref}` } },
        data_stipula: new Date('2024-01-01T00:00:00Z'),
        data_scadenza: new Date('2027-01-01T00:00:00.000Z'),
        canone_mensile: 30, numero_mesi: 36, monte_canoni: 1080, beni_json: '[]',
        pricing_riacquisto: 100, pricing_grenke: 50, margine_lordo: 50, valore_gift_card: 0,
        stato: o.stato ?? 'COMUNICAZIONE_INVIATA', origine: 'Fixture', data_importazione: new Date('2026-09-01T00:00:00Z'),
        stato_riconciliazione: 'RICONCILIATO_AUTO', agente_assegnato: { connect: { id: agente.id } },
        termine_scelta_giorno: '2026-12-11', termine_scelta_fonte: 'COMUNICAZIONE_STORICA',
        nuovo_noleggio_richiesto_il: o.dichiarata ? new Date(o.dichiarata) : null,
        comunicazioni: {
          create: {
            tipo: 'COMUNICAZIONE_INIZIALE', canale: 'EMAIL', destinatario: `pd${seq}@example.test`, oggetto: 'Fixture',
            corpo_html: '<p>Termine per la scelta: 11/12/2026</p>', data_invio: new Date('2026-09-17T08:00:00Z'), esito_invio: 'INVIATO',
          },
        },
      },
    });
    const vecchio = firma(p, FINE_11_12);
    await prisma.contratto_EOL.update({ where: { id: p.id }, data: { token_accesso_cliente: vecchio } });
    return { ...p, vecchio };
  };
  const leggi = (id: string) => prisma.contratto_EOL.findUniqueOrThrow({ where: { id } });
  const scadeIl = (token: string) => new Date((jwt.decode(token) as { exp: number }).exp * 1000).toISOString();

  const decisioneManuale = async (id: string) => {
    const r = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${id}/decisione-manuale`, {
      utente: backoffice.id, body: { decisione: 'RIACQUISTO', note: 'Il cliente conferma al telefono' },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  /** Anteprima e salvataggio, come fa la sezione «Scadenze e deroghe». */
  const modifica = async (id: string, richiesta: object, motivazione = 'Accordo telefonico con il cliente') => {
    const ante = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${id}/scadenze/anteprima`, { utente: backoffice.id, body: richiesta });
    assert.equal(ante.status, 200, JSON.stringify(ante.body));
    const esito = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${id}/scadenze/applica`, {
      utente: backoffice.id, body: { ...richiesta, motivazione, impronta: ante.body.impronta },
    });
    return { ante: ante.body, esito };
  };
  const richiestaPagamento = (id: string, body: object = {}) =>
    chiama('POST', `/api/backoffice/pratiche-dettaglio/${id}/invito-pagamento`, { utente: backoffice.id, body });
  const linkPagamento = (id: string) =>
    chiama('GET', `/api/backoffice/pratiche-dettaglio/${id}/link-pagamento`, { utente: backoffice.id });
  const statoCliente = (token: string) => chiama('GET', '/api/cliente/decisione/riacquisto/stato', { token });
  const checkout = (token: string) => chiama('POST', '/api/cliente/decisione/riacquisto/scegli-metodo', { token, body: { metodo: 'STRIPE' } });
  /** Cio' che un salvataggio di scadenze non deve toccare. */
  const fotografia = async (id: string) => {
    const p = await leggi(id);
    return JSON.stringify({
      stato: p.stato, token: p.token_accesso_cliente, anticipato: p.pagamento_anticipato_il,
      decisioni: await prisma.decisione_Cliente.count({ where: { contratto_eol_id: id } }),
      pagamenti: await prisma.pagamento.findMany({ where: { contratto_eol_id: id }, select: { stato: true, metodo: true }, orderBy: { id: 'asc' } }),
      comunicazioni: await prisma.comunicazione.count({ where: { contratto_eol_id: id } }),
    });
  };
  const testo = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const tokenNelLink = (html: string) => html.match(/\/pratica\/([^/"'\s<]+)\/riacquisto/)?.[1] ?? null;

  await t.test('senza deroga: chiude il termine ordinario, e il rifiuto dice quale regola lo chiude', async () => {
    const A = await pratica();
    await decisioneManuale(A.id);
    const prima = await fotografia(A.id);

    const r = await richiestaPagamento(A.id);
    assert.equal(r.status, 400);
    assert.match(r.body.error, /termine per il pagamento era il 11\/12\/2026/i, r.body.error);
    assert.match(r.body.error, /deroga al termine per il pagamento/, r.body.error);
    assert.equal(inviate.length, 0);
    assert.equal(await fotografia(A.id), prima, 'una richiesta rifiutata non scrive nulla, nemmeno un link');

    assert.equal((await linkPagamento(A.id)).status, 400);
    // Il link ordinario e' scaduto con il termine: l'area cliente non si apre
    assert.equal((await statoCliente(A.vecchio)).status, 401);
    // Anche con un link ancora aperto il backend chiude il pagamento online
    const aperto = firma(A, '2026-12-31T23:00:00Z');
    const stato = await statoCliente(aperto);
    assert.equal(stato.body.stato, 'TERMINE_PAGAMENTO_SCADUTO');
    assert.equal(stato.body.termine_pagamento.ultimo_giorno, '2026-12-11');
    assert.equal((await checkout(aperto)).status, 409);

    // Riemettere senza deroga non serve: la finestra e' chiusa
    const ante = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${A.id}/scadenze/anteprima`, { utente: backoffice.id, body: { azione: 'RIEMISSIONE_LINK' } });
    assert.ok(ante.body.avvisi.some((x: string) => x.startsWith('La finestra del link e\' chiusa')));
    const riemissione = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${A.id}/scadenze/applica`, {
      utente: backoffice.id, body: { azione: 'RIEMISSIONE_LINK', motivazione: 'Prova senza deroga', impronta: ante.body.impronta },
    });
    assert.equal(riemissione.status, 409);
    assert.equal(await fotografia(A.id), prima);
  });

  // B: il percorso dell'operatore, dall'inizio all'incasso
  const B = await pratica();
  let linkB = '';

  await t.test('deroga al termine di pagamento: il salvataggio non invia, non cambia stato e non riemette il link', async () => {
    await decisioneManuale(B.id);
    const prima = await fotografia(B.id);
    const { ante, esito } = await modifica(B.id, { azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO', giorno: '2026-12-18' });
    assert.equal(esito.status, 200, JSON.stringify(esito.body));
    assert.ok(ante.effetti.some((x: string) => x.includes('pagamento online e\' possibile fino al 18/12/2026')), JSON.stringify(ante.effetti));
    assert.ok(ante.avvisi.some((x: string) => x.includes('serve «Riemetti link»')), JSON.stringify(ante.avvisi));
    assert.equal(inviate.length, 0, 'la deroga non spedisce nulla');
    assert.equal(await fotografia(B.id), prima, 'stato, link, scelte, pagamenti e comunicazioni invariati');
    assert.equal((await leggi(B.id)).deroga_termine_pagamento_giorno, '2026-12-18');

    // Il link salvato e' ancora quello scaduto: la lettura lo dice e non lo rifa'
    const lp = await linkPagamento(B.id);
    assert.equal(lp.status, 409);
    assert.equal(lp.body.da_riemettere, true);
    assert.equal(await fotografia(B.id), prima);
    assert.equal((await statoCliente(B.vecchio)).status, 401, 'la deroga non riapre il vecchio link');
  });

  await t.test('riemissione, area cliente, richiesta di pagamento, checkout Stripe e incasso', async () => {
    const { esito } = await modifica(B.id, { azione: 'RIEMISSIONE_LINK' }, 'Link nuovo per pagare entro il 18/12');
    assert.equal(esito.status, 200, JSON.stringify(esito.body));
    assert.equal(esito.body.riemesso, true);
    const nuovo = (await leggi(B.id)).token_accesso_cliente!;
    assert.notEqual(nuovo, B.vecchio);
    assert.equal(scadeIl(nuovo), FINE_18_12, 'il link arriva alla fine del giorno di deroga, ora di Roma');
    // Pratica in riacquisto: lo stesso indirizzo della mail e del pulsante «Link di pagamento»
    assert.equal(esito.body.link, `https://eol.example.test/pratica/${nuovo}/riacquisto`);
    assert.equal(inviate.length, 0, 'la riemissione non spedisce il link');
    const lp = await linkPagamento(B.id);
    assert.equal(lp.status, 200);
    assert.equal(lp.body.link, esito.body.link);
    assert.equal(lp.body.piu_corto, false);
    linkB = nuovo;

    // Area cliente con il link nuovo
    const area = await chiama('GET', '/api/cliente/pratica', { token: nuovo });
    assert.equal(area.status, 200);
    assert.equal(area.body.contratto.stato, 'DECISIONE_RIACQUISTO');
    const stato = await statoCliente(nuovo);
    assert.equal(stato.body.stato, 'PAGAMENTO_DISPONIBILE');
    assert.equal(stato.body.carta_disponibile, true);
    assert.equal(stato.body.termine_pagamento.ultimo_giorno, '2026-12-18');

    // «Richiesta di pagamento»: il termine scritto e' quello effettivo, il link quello riemesso
    const r = await richiestaPagamento(B.id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(inviate.length, 1);
    assert.match(testo(inviate[0]!.html), /Termine per il pagamento: 18\/12\/2026/);
    assert.equal(tokenNelLink(inviate[0]!.html), nuovo, 'nessuna seconda riemissione');
    assert.equal((await leggi(B.id)).token_accesso_cliente, nuovo);

    // Checkout Stripe simulato e incasso dal webhook
    const co = await checkout(nuovo);
    assert.equal(co.status, 200, JSON.stringify(co.body));
    assert.equal(co.body.importi.importo_totale, 122);
    t.mock.method(stripeProvider, 'leggiSessione', async (id: string) => sessionePagata(id));
    assert.equal(await gestisciWebhookStripe(co.body.session_id, B.id), 'COMPLETATO');
    const b = await leggi(B.id);
    assert.equal(b.stato, 'RIACQUISTO_PAGATO');
    const pag = await prisma.pagamento.findFirstOrThrow({ where: { contratto_eol_id: B.id, stato: 'COMPLETATO' } });
    assert.equal(Number(pag.importo_totale), 122);
    assert.ok(pag.fattura_numero);
    assert.equal(inviate.length, 2, 'la ricevuta al cliente');
    assert.equal((await statoCliente(nuovo)).body.stato, 'GIA_PAGATO');
  });

  await t.test('pagamento completato: niente nuove richieste, la deroga non lo tocca', async () => {
    const r = await richiestaPagamento(B.id);
    assert.equal(r.status, 400);
    const prima = await fotografia(B.id);
    const { ante, esito } = await modifica(B.id, { azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO', giorno: '2026-12-19' });
    assert.ok(ante.avvisi.includes('Pagamento gia\' completato: la deroga non lo tocca.'));
    assert.equal(esito.status, 200);
    assert.equal(await fotografia(B.id), prima);
    assert.equal((await checkout(linkB)).status, 409);
    assert.equal(inviate.length, 2);
  });

  await t.test('bonifico gia\' dichiarato: niente richiesta di pagamento ne\' checkout, poi l\'incasso registrato a mano', async () => {
    const D = await pratica();
    await decisioneManuale(D.id);
    await modifica(D.id, { azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO', giorno: '2026-12-18' });
    await modifica(D.id, { azione: 'RIEMISSIONE_LINK' });
    const token = (await leggi(D.id)).token_accesso_cliente!;
    const dich = await chiama('POST', '/api/cliente/decisione/riacquisto/bonifico-dichiarato', { token });
    assert.equal(dich.status, 200, JSON.stringify(dich.body));
    assert.equal((await statoCliente(token)).body.stato, 'BONIFICO_DICHIARATO');
    const n = inviate.length;

    const r = await richiestaPagamento(D.id);
    assert.equal(r.status, 400, 'non si chiede di pagare a chi ha gia\' dichiarato il bonifico');
    assert.match(r.body.error, /bonifico dichiarato/);
    assert.equal((await richiestaPagamento(D.id, { promemoria: true })).status, 400);
    assert.equal(inviate.length, n);
    assert.equal((await checkout(token)).status, 409);

    const prima = await fotografia(D.id);
    const { ante } = await modifica(D.id, { azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO', giorno: '2026-12-19' });
    assert.ok(ante.avvisi.includes('Bonifico gia\' dichiarato: la deroga non lo tocca.'));
    assert.equal(await fotografia(D.id), prima);

    const reg = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${D.id}/registra-pagamento`, { utente: backoffice.id, body: { riferimento: 'CRO fixture' } });
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    assert.equal((await leggi(D.id)).stato, 'RIACQUISTO_PAGATO');
  });

  await t.test('termine di scelta prorogato oltre quello di pagamento: la richiesta segue il termine per pagare', async () => {
    const G = await pratica();
    await decisioneManuale(G.id);
    // La deroga al termine di scelta allunga la finestra del link, non quella per pagare
    await modifica(G.id, { azione: 'DEROGA', voce: 'TERMINE_SCELTA', giorno: '2026-12-20' });
    const prima = await fotografia(G.id);
    const n = inviate.length;
    const r = await richiestaPagamento(G.id);
    assert.equal(r.status, 400, 'il cliente troverebbe il pagamento chiuso');
    assert.match(r.body.error, /termine per il pagamento era il 11\/12\/2026/i);
    assert.equal(inviate.length, n);
    assert.equal(await fotografia(G.id), prima, 'nessun link firmato da una richiesta rifiutata');
  });

  await t.test('una richiesta rifiutata per il nuovo noleggio non firma link', async () => {
    const H = await pratica({ dichiarata: '2026-10-03T09:00:00Z' });
    await decisioneManuale(H.id);
    await modifica(H.id, { azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO', giorno: '2026-12-18' });
    await modifica(H.id, { azione: 'DEROGA', voce: 'LIMITE_SCONTO_NUOVO_NOLEGGIO', giorno: '2026-12-20' });
    const prima = await fotografia(H.id);
    const r = await richiestaPagamento(H.id);
    assert.equal(r.status, 400);
    assert.match(r.body.error, /nuovo noleggio/);
    assert.equal(await fotografia(H.id), prima, 'il link salvato resta quello di prima');
  });

  await t.test('deroga valida fino a fine giornata, ora di Roma, poi chiude', async () => {
    const C = await pratica();
    await decisioneManuale(C.id);
    await modifica(C.id, { azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO', giorno: '2026-12-18' });
    await modifica(C.id, { azione: 'RIEMISSIONE_LINK' });
    const token = (await leggi(C.id)).token_accesso_cliente!;

    // 23:59:59 del 18/12 a Roma: ancora aperto
    adesso('2026-12-18T22:59:58.000Z');
    assert.equal((await statoCliente(token)).body.stato, 'PAGAMENTO_DISPONIBILE');
    const n = inviate.length;
    assert.equal((await richiestaPagamento(C.id)).status, 200);
    assert.equal(inviate.length, n + 1);
    const co = await checkout(token);
    assert.equal(co.status, 200, JSON.stringify(co.body));

    // Mezzanotte di Roma: chiuso ovunque
    adesso(FINE_18_12);
    assert.equal((await statoCliente(token)).status, 401, 'il link scade con il termine');
    const aperto = firma(C, '2026-12-31T23:00:00Z');
    assert.equal((await statoCliente(aperto)).body.stato, 'TERMINE_PAGAMENTO_SCADUTO');
    assert.equal((await checkout(aperto)).status, 409);
    const r = await richiestaPagamento(C.id);
    assert.equal(r.status, 400);
    assert.match(r.body.error, /termine per il pagamento era il 18\/12\/2026/i);
    assert.equal((await linkPagamento(C.id)).status, 400);
    assert.equal(inviate.length, n + 1);

    // Un checkout aperto in tempo e pagato dopo la mezzanotte si incassa comunque
    t.mock.method(stripeProvider, 'leggiSessione', async (id: string) => sessionePagata(id));
    assert.equal(await gestisciWebhookStripe(co.body.session_id, C.id), 'COMPLETATO');
    assert.equal((await leggi(C.id)).stato, 'RIACQUISTO_PAGATO');
    adesso(OGGI);
  });

  await t.test('pratica in silenzio: le deroghe non la riaprono e non inviano nulla', async () => {
    adesso(OGGI);
    const F = await pratica({ stato: 'SILENZIO_PERDITA_DEFINITIVA' });
    const prima = await fotografia(F.id);
    const n = inviate.length;
    const pag = await modifica(F.id, { azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO', giorno: '2026-12-18' });
    assert.equal(pag.esito.status, 200);
    const scelta = await modifica(F.id, { azione: 'DEROGA', voce: 'TERMINE_SCELTA', giorno: '2026-12-18' });
    assert.equal(scelta.esito.status, 200);
    assert.ok(scelta.ante.avvisi.includes('La pratica e\' in silenzio: la modifica non la riapre, e la scelta online resta bloccata.'));
    assert.equal(await fotografia(F.id), prima, 'stato, link e scelte invariati');
    assert.equal(inviate.length, n);
    assert.equal((await richiestaPagamento(F.id)).status, 400);
    const aperto = firma(F, '2026-12-31T23:00:00Z');
    assert.equal((await statoCliente(aperto)).body.stato, 'NESSUNA_DECISIONE');
    const inizia = await chiama('POST', '/api/cliente/decisione/riacquisto/inizia', { token: aperto, body: { choice: 'procedi' } });
    assert.equal(inizia.status, 400, JSON.stringify(inizia.body));
    assert.equal((await leggi(F.id)).stato, 'SILENZIO_PERDITA_DEFINITIVA');
    assert.equal(inviate.length, n);
  });

  await t.test('errore del provider: link nuovo salvato e tracciato prima dell\'invio, esito registrato, successo solo se accettato', async () => {
    adesso(OGGI);
    // Log del processo raccolti: il token non deve comparire
    const righeLog: string[] = [];
    for (const livello of ['log', 'warn', 'error', 'info'] as const) {
      const originale = console[livello];
      t.mock.method(console, livello, (...args: unknown[]) => { righeLog.push(args.map(String).join(' ')); originale(...args); });
    }
    /** Pratica in riacquisto con un link valido fino a fine 17/12, piu' corto della finestra (deroga al 18/12). */
    const preparata = async () => {
      const p = await pratica();
      await decisioneManuale(p.id);
      await modifica(p.id, { azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO', giorno: '2026-12-17' });
      await modifica(p.id, { azione: 'RIEMISSIONE_LINK' });
      const v1 = (await leggi(p.id)).token_accesso_cliente!;
      await modifica(p.id, { azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO', giorno: '2026-12-18' });
      assert.equal((await leggi(p.id)).token_accesso_cliente, v1, 'la deroga non riemette');
      return { p, v1 };
    };
    const conteggi = async (id: string) => ({
      riemissioni: await prisma.scadenza_Modifica.count({ where: { contratto_eol_id: id, voce: 'LINK_CLIENTE' } }),
      audit_riemissioni: await prisma.audit_Event.count({ where: { contratto_eol_id: id, azione: 'LINK_CLIENTE_RIEMESSO' } }),
    });
    const ultimoAudit = async (id: string, azione: string) => JSON.parse((await prisma.audit_Event.findMany({
      where: { contratto_eol_id: id, azione }, orderBy: { timestamp: 'desc' },
    })).find(e => azione !== 'MODIFICA_BACKOFFICE' || JSON.parse(e.dati_json).sotto_azione === 'INVITO_PAGAMENTO_MANUALE')!.dati_json);
    const comunicazioni = (id: string) => prisma.comunicazione.findMany({
      where: { contratto_eol_id: id, tipo: 'INVITO_PAGAMENTO' }, orderBy: { created_at: 'asc' }, select: { esito_invio: true, corpo_html: true },
    });
    /** Che cosa c'e' nel database mentre la mail parte. */
    const osserva = (id: string, v1: string) => {
      const visto: { token_nuovo_salvato?: boolean; riemissione_tracciata?: number } = {};
      alMomentoDellInvio = async () => {
        visto.token_nuovo_salvato = (await leggi(id)).token_accesso_cliente !== v1;
        visto.riemissione_tracciata = (await conteggi(id)).audit_riemissioni;
      };
      return visto;
    };
    const usabile = async (token: string) => {
      const area = await chiama('GET', '/api/cliente/pratica', { token });
      return area.status === 200 && (await statoCliente(token)).body.stato === 'PAGAMENTO_DISPONIBILE';
    };

    // ─── Rifiuto esplicito del provider ───
    const R = await preparata();
    const primaR = await conteggi(R.p.id);
    const vistoR = osserva(R.p.id, R.v1);
    modoEmail = 'rifiuta';
    const rifiuto = await richiestaPagamento(R.p.id);
    modoEmail = 'accetta'; alMomentoDellInvio = null;
    assert.equal(rifiuto.status, 424, JSON.stringify(rifiuto.body));
    assert.equal(rifiuto.body.invio_fallito, true);
    assert.equal(rifiuto.body.link_riemesso, true);
    assert.match(rifiuto.body.error, /La mail non e' partita: il servizio di posta ha rifiutato l'invio/);
    assert.doesNotMatch(rifiuto.body.error, /451|grezzo/, 'niente errore grezzo all\'operatore');
    assert.deepEqual(vistoR, { token_nuovo_salvato: true, riemissione_tracciata: primaR.audit_riemissioni + 1 }, 'link e audit salvati prima dell\'invio');
    const v2 = (await leggi(R.p.id)).token_accesso_cliente!;
    assert.notEqual(v2, R.v1);
    assert.equal(scadeIl(v2), FINE_18_12);
    assert.deepEqual(await conteggi(R.p.id), { riemissioni: primaR.riemissioni + 1, audit_riemissioni: primaR.audit_riemissioni + 1 });
    const evRiemesso = await prisma.audit_Event.findFirstOrThrow({ where: { contratto_eol_id: R.p.id, azione: 'LINK_CLIENTE_RIEMESSO' }, orderBy: { timestamp: 'desc' } });
    assert.ok(!evRiemesso.dati_json.includes(v2) && !evRiemesso.dati_json.includes(R.v1), 'il token non finisce nell\'audit');
    assert.equal(JSON.parse(evRiemesso.dati_json).valore_nuovo, FINE_18_12);
    // Storico e audit del tentativo fallito
    assert.deepEqual((await comunicazioni(R.p.id)).map(c => c.esito_invio), ['RIFIUTATO']);
    assert.deepEqual(
      (({ esito, causa }) => ({ esito, causa }))(await ultimoAudit(R.p.id, 'INVITO_PAGAMENTO_INVIATO')),
      { esito: 'RIFIUTATO', causa: 'RIFIUTO_PROVIDER' },
    );
    const manualeR = await ultimoAudit(R.p.id, 'MODIFICA_BACKOFFICE');
    assert.equal(manualeR.esito_invio, 'RIFIUTATO');
    assert.equal(manualeR.causa, 'RIFIUTO_PROVIDER');
    assert.equal(manualeR.link_riemesso, true);
    // Il link nuovo e' disponibile, il precedente vale fino alla sua scadenza
    assert.equal((await linkPagamento(R.p.id)).body.link, `https://eol.example.test/pratica/${v2}/riacquisto`);
    assert.equal(await usabile(v2), true);
    assert.equal(await usabile(R.v1), true);
    // La finestra aperta non e' una prova d'invio: la scheda non dice "gia' partita"
    assert.ok((await leggi(R.p.id)).pagamento_anticipato_il, 'il pagamento e\' aperto per il cliente');
    const scheda = await chiama('GET', `/api/backoffice/pratiche-dettaglio/${R.p.id}`, { utente: backoffice.id });
    assert.equal(scheda.body.invito_pagamento_inviato, null);

    // ─── Nuovo tentativo dopo il rifiuto: stesso link, nessuna altra riemissione ───
    const n = inviate.length;
    const secondo = await richiestaPagamento(R.p.id);
    assert.equal(secondo.status, 200, JSON.stringify(secondo.body));
    assert.equal(inviate.length, n + 1);
    assert.equal(tokenNelLink(inviate[n]!.html), v2, 'riusa il link riemesso al primo tentativo');
    assert.equal((await leggi(R.p.id)).token_accesso_cliente, v2);
    assert.deepEqual(await conteggi(R.p.id), { riemissioni: primaR.riemissioni + 1, audit_riemissioni: primaR.audit_riemissioni + 1 });
    assert.deepEqual((await comunicazioni(R.p.id)).map(c => c.esito_invio), ['RIFIUTATO', 'INVIATO']);
    const manualeR2 = await ultimoAudit(R.p.id, 'MODIFICA_BACKOFFICE');
    assert.equal(manualeR2.esito_invio, 'INVIATO');
    assert.equal(manualeR2.link_riemesso, false);
    assert.equal(await usabile(R.v1), true, 'il precedente vale ancora fino a fine 17/12');
    assert.ok((await chiama('GET', `/api/backoffice/pratiche-dettaglio/${R.p.id}`, { utente: backoffice.id })).body.invito_pagamento_inviato);

    // ─── Eccezione del provider: esito incerto, la mail potrebbe essere partita ───
    const E = await preparata();
    const primaE = await conteggi(E.p.id);
    const vistoE = osserva(E.p.id, E.v1);
    modoEmail = 'lancia';
    const eccezione = await richiestaPagamento(E.p.id);
    modoEmail = 'accetta'; alMomentoDellInvio = null;
    assert.equal(eccezione.status, 424, JSON.stringify(eccezione.body));
    assert.match(eccezione.body.error, /Non e' certo che la mail sia partita/);
    assert.match(eccezione.body.error, /potrebbe arrivargli due volte/);
    assert.doesNotMatch(eccezione.body.error, /ECONNRESET|grezzo|smtp\.fixture/);
    assert.deepEqual(vistoE, { token_nuovo_salvato: true, riemissione_tracciata: primaE.audit_riemissioni + 1 });
    const v2e = (await leggi(E.p.id)).token_accesso_cliente!;
    assert.deepEqual((await comunicazioni(E.p.id)).map(c => c.esito_invio), ['INCERTO']);
    assert.deepEqual(
      (({ esito, causa }) => ({ esito, causa }))(await ultimoAudit(E.p.id, 'INVITO_PAGAMENTO_INVIATO')),
      { esito: 'INCERTO', causa: 'ECCEZIONE_PROVIDER' },
    );
    const manualeE = await ultimoAudit(E.p.id, 'MODIFICA_BACKOFFICE');
    assert.equal(manualeE.esito_invio, 'INCERTO');
    assert.equal(manualeE.causa, 'ECCEZIONE_PROVIDER');
    assert.ok(!JSON.stringify(manualeE).includes('ECONNRESET'), 'niente errore grezzo nell\'audit');
    assert.equal(await usabile(v2e), true);
    assert.equal(await usabile(E.v1), true);

    // ─── Invio accettato con link nuovo ───
    const A = await preparata();
    const primaA = await conteggi(A.p.id);
    const nA = inviate.length;
    const accettato = await richiestaPagamento(A.p.id);
    assert.equal(accettato.status, 200, JSON.stringify(accettato.body));
    assert.match(accettato.body.messaggio, /Richiesta di pagamento inviata/);
    const v2a = (await leggi(A.p.id)).token_accesso_cliente!;
    assert.notEqual(v2a, A.v1);
    assert.equal(tokenNelLink(inviate[nA]!.html), v2a);
    assert.deepEqual(await conteggi(A.p.id), { riemissioni: primaA.riemissioni + 1, audit_riemissioni: primaA.audit_riemissioni + 1 });
    assert.deepEqual((await comunicazioni(A.p.id)).map(c => c.esito_invio), ['INVIATO']);
    assert.equal((await ultimoAudit(A.p.id, 'MODIFICA_BACKOFFICE')).esito_invio, 'INVIATO');

    // Nessun token nei log del processo
    for (const tok of [R.v1, v2, E.v1, v2e, A.v1, v2a]) {
      assert.ok(!righeLog.some(r => r.includes(tok)), 'token nei log');
    }
  });

  await t.test('audit: il percorso dell\'operatore resta tracciato, catena integra', async () => {
    const azioni = (await prisma.audit_Event.findMany({ where: { contratto_eol_id: B.id }, orderBy: { timestamp: 'asc' } }))
      .map(e => { const d = JSON.parse(e.dati_json); return `${e.azione}${d.sotto_azione ? `/${d.sotto_azione}` : ''}${d.voce ? `/${d.voce}` : ''}`; });
    for (const attesa of [
      'MODIFICA_BACKOFFICE/DECISIONE_MANUALE', 'DEROGA_SCADENZA_IMPOSTATA/TERMINE_PAGAMENTO', 'LINK_CLIENTE_RIEMESSO/LINK_CLIENTE',
      'MODIFICA_BACKOFFICE/INVITO_PAGAMENTO_MANUALE', 'PAGAMENTO_COMPLETATO',
    ]) assert.ok(azioni.includes(attesa), `${attesa} in ${azioni.join(', ')}`);
    const deroga = await prisma.audit_Event.findFirstOrThrow({ where: { contratto_eol_id: B.id, azione: 'DEROGA_SCADENZA_IMPOSTATA' } });
    assert.equal(JSON.parse(deroga.dati_json).nessun_invio, true);

    // L'orologio finto e' fermo dentro una richiesta: due eventi della stessa
    // richiesta hanno lo stesso istante e la catena, ordinata per istante, non
    // si ricostruisce. Si verifica sulle pratiche con istanti tutti distinti.
    const pratiche = await prisma.contratto_EOL.findMany({ where: { contratto_nsm_id: { startsWith: 'NSM-PD-' } }, select: { id: true } });
    let verificate = 0;
    for (const p of pratiche) {
      const istanti = (await prisma.audit_Event.findMany({ where: { contratto_eol_id: p.id }, select: { timestamp: true } })).map(e => e.timestamp.getTime());
      if (new Set(istanti).size !== istanti.length) continue;
      const v = await verificaCatena(p.id);
      assert.equal(v.integra, true, JSON.stringify(v));
      verificate++;
    }
    assert.ok(verificate >= 4, `pratiche verificate: ${verificate}`);
  });
});
