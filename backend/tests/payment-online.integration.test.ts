import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { isolaDaServiziEsterni, verificaIsolamento } from './isolamento-test.js';
import type Stripe from 'stripe';

const database = process.env.EOL_PAGAMENTI_TEST_DB_URL;

test('incassi online con PostgreSQL locale e risposte Stripe sintetiche', { skip: !database }, async t => {
  const url = new URL(database!);
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/eol_pagamenti_test');
  assert.equal(url.search, '');
  isolaDaServiziEsterni(url.href, { STRIPE_SECRET_KEY: 'sk_test_fixture_eol' });

  const { prisma } = await import('../src/lib/db.js');
  verificaIsolamento(url.href, ['STRIPE_SECRET_KEY']);
  const { gestisciWebhookStripe, verifyPayment, stripeProvider, confermaBonificoRicevuto, metodoOnlineDisponibile } =
    await import('../src/services/payment.service.js');
  assert.ok(stripeProvider);
  t.after(() => prisma.$disconnect());

  const fixture = async (ambiente: 'LIVE' | 'TEST' = 'TEST', live = false) => {
    const ref = randomUUID();
    const pratica = await prisma.contratto_EOL.create({
      data: {
        ambiente,
        contratto_nsm_id: `NSM-TEST-${ref}`,
        contratto_grenke_id: `GRENKE-TEST-${ref}`,
        cliente: {
          create: {
            ambiente,
            ragione_sociale: 'Cliente sintetico',
            email: 'cliente@example.test',
            piva: ref,
            opt_out_comunicazioni: true,
          },
        },
        data_stipula: new Date('2024-01-01T12:00:00Z'),
        data_scadenza: new Date('2027-01-01T12:00:00Z'),
        canone_mensile: 30,
        numero_mesi: 36,
        monte_canoni: 1080,
        beni_json: '[]',
        pricing_riacquisto: 100,
        pricing_grenke: 50,
        margine_lordo: 50,
        valore_gift_card: 0,
        stato: 'DECISIONE_RIACQUISTO_IN_CORSO',
        origine: 'Fixture',
        data_importazione: new Date(),
        stato_riconciliazione: 'RICONCILIATO_AUTO',
      },
    });
    const pagamento = await prisma.pagamento.create({
      data: {
        contratto_eol_id: pratica.id,
        importo_netto: 100,
        importo_iva: 22,
        importo_totale: 122,
        metodo: 'STRIPE',
        stato: 'INIZIATO',
        session_id: `cs_${live ? 'live' : 'test'}_${ref}`,
        natura_giuridica: 'ACCONTO',
      },
    });
    const sessione = {
      id: pagamento.session_id!,
      mode: 'payment',
      livemode: live,
      currency: 'eur',
      amount_total: 12200,
      metadata: { contratto_eol_id: pratica.id },
      payment_status: 'paid',
      status: 'complete',
      payment_intent: `pi_${live ? 'live' : 'test'}_${ref}`,
    } satisfies Partial<Stripe.Checkout.Session>;
    const leggi = () => prisma.pagamento.findUniqueOrThrow({ where: { id: pagamento.id } });
    return { pratica, pagamento, sessione, leggi };
  };

  await t.test('mantiene in sospeso un pagamento in attesa o con importo discordante', async t => {
    const { pratica, sessione, leggi } = await fixture();
    const leggiSessione = t.mock.method(stripeProvider, 'leggiSessione',
      async () => ({ ...sessione, payment_status: 'unpaid' }) as unknown as Stripe.Checkout.Session);
    assert.equal(await gestisciWebhookStripe(sessione.id, pratica.id), 'INIZIATO');
    leggiSessione.mock.mockImplementation(async () => ({ ...sessione, amount_total: 12199 }) as unknown as Stripe.Checkout.Session);
    await assert.rejects(gestisciWebhookStripe(sessione.id, pratica.id), /discordante/);
    const pagamento = await leggi();
    assert.equal(pagamento.stato, 'INIZIATO');
    assert.equal(pagamento.fattura_path, null);
    assert.equal(await verifyPayment(sessione.id, 'altra-pratica'), null);
  });

  await t.test('riprova dopo errore del provider e finalizza una sola volta una consegna concorrente', async t => {
    const { pratica, sessione, leggi } = await fixture();
    const leggiSessione = t.mock.method(stripeProvider, 'leggiSessione', async () => {
      throw new Error('Stripe temporaneamente non disponibile');
    });
    await assert.rejects(gestisciWebhookStripe(sessione.id, pratica.id), /temporaneamente/);
    assert.equal((await leggi()).stato, 'INIZIATO');

    leggiSessione.mock.mockImplementation(async () => sessione as unknown as Stripe.Checkout.Session);
    const esiti = await Promise.all([
      gestisciWebhookStripe(sessione.id, pratica.id),
      gestisciWebhookStripe(sessione.id, pratica.id),
    ]);
    assert.ok(esiti.includes('COMPLETATO'));
    const pagamento = await leggi();
    assert.equal(pagamento.stato, 'COMPLETATO');
    assert.equal(pagamento.riferimento_transazione, sessione.payment_intent);
    assert.ok(pagamento.fattura_numero);
    assert.ok(pagamento.fattura_path);
    assert.equal(await prisma.audit_Event.count({
      where: { contratto_eol_id: pratica.id, azione: 'PAGAMENTO_COMPLETATO' },
    }), 1);
    assert.equal((await prisma.contratto_EOL.findUniqueOrThrow({ where: { id: pratica.id } })).stato, 'RIACQUISTO_PAGATO');

    await gestisciWebhookStripe(sessione.id, pratica.id);
    leggiSessione.mock.mockImplementation(async () => ({
      ...sessione, status: 'expired', payment_status: 'unpaid',
    }) as unknown as Stripe.Checkout.Session);
    assert.equal(await gestisciWebhookStripe(sessione.id, pratica.id), 'COMPLETATO');
    assert.equal((await leggi()).fattura_numero, pagamento.fattura_numero);
  });

  // La chiave del modulo e' sk_test_: per i casi "come in produzione" si
  // simula una chiave live cambiando solo la modalita' del provider.
  const conChiaveLive = async (prova: () => Promise<void> | void) => {
    const originale = stripeProvider.live;
    Object.defineProperty(stripeProvider, 'live', { value: true, configurable: true });
    try { await prova(); } finally {
      Object.defineProperty(stripeProvider, 'live', { value: originale, configurable: true });
    }
  };

  await t.test('apertura checkout: pratiche TEST solo con chiave di prova, LIVE solo con chiave live', async t => {
    // Con il segreto del webhook presente, cosi' il rifiuto dipende solo
    // dalla modalita' della chiave e non dalla configurazione mancante.
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_fixture_eol';
    t.after(() => { delete process.env.STRIPE_WEBHOOK_SECRET; });
    assert.equal(stripeProvider.live, false);
    assert.equal(metodoOnlineDisponibile('STRIPE', 'TEST'), true);
    assert.equal(metodoOnlineDisponibile('STRIPE', 'LIVE'), false);
    assert.equal(metodoOnlineDisponibile('FABRICK', 'LIVE'), false);
    await conChiaveLive(() => {
      assert.equal(metodoOnlineDisponibile('STRIPE', 'TEST'), false);
      assert.equal(metodoOnlineDisponibile('STRIPE', 'LIVE'), true);
    });
  });

  await t.test('riconcilia la sessione storica di una pratica TEST avviata in modalità live', async t => {
    await conChiaveLive(async () => {
      // Nuovi checkout sulla pratica TEST: chiusi con la chiave live...
      process.env.STRIPE_WEBHOOK_SECRET = 'whsec_fixture_eol';
      t.after(() => { delete process.env.STRIPE_WEBHOOK_SECRET; });
      assert.equal(metodoOnlineDisponibile('STRIPE', 'TEST'), false);

      // ...ma la sessione gia' aperta in live si riconcilia con gli stessi controlli
      const { pratica, sessione, leggi } = await fixture('TEST', true);
      const leggiSessione = t.mock.method(stripeProvider, 'leggiSessione',
        async () => ({ ...sessione, amount_total: 12199 }) as unknown as Stripe.Checkout.Session);
      await assert.rejects(gestisciWebhookStripe(sessione.id, pratica.id), /discordante/);
      leggiSessione.mock.mockImplementation(async () => ({ ...sessione, currency: 'usd' }) as unknown as Stripe.Checkout.Session);
      await assert.rejects(gestisciWebhookStripe(sessione.id, pratica.id), /discordante/);
      leggiSessione.mock.mockImplementation(async () => ({
        ...sessione, metadata: { contratto_eol_id: 'altra-pratica' },
      }) as unknown as Stripe.Checkout.Session);
      await assert.rejects(gestisciWebhookStripe(sessione.id, pratica.id), /discordante/);
      assert.equal((await leggi()).stato, 'INIZIATO');

      leggiSessione.mock.mockImplementation(async () => sessione as unknown as Stripe.Checkout.Session);
      assert.equal(await gestisciWebhookStripe(sessione.id, pratica.id), 'COMPLETATO');
      const pagamento = await leggi();
      assert.equal(pagamento.stato, 'COMPLETATO');
      assert.equal(pagamento.riferimento_transazione, sessione.payment_intent);
      assert.ok(pagamento.fattura_numero);
      assert.equal((await prisma.contratto_EOL.findUniqueOrThrow({ where: { id: pratica.id } })).stato, 'RIACQUISTO_PAGATO');
    });
  });

  await t.test('una pratica LIVE non si chiude mai con una sessione in modalità test', async t => {
    await conChiaveLive(async () => {
      const { pratica, sessione, leggi } = await fixture('LIVE', false);
      t.mock.method(stripeProvider, 'leggiSessione', async () => sessione as unknown as Stripe.Checkout.Session);
      await assert.rejects(gestisciWebhookStripe(sessione.id, pratica.id), /discordante/);
      assert.equal((await leggi()).stato, 'INIZIATO');
      assert.equal((await prisma.contratto_EOL.findUniqueOrThrow({ where: { id: pratica.id } })).stato, 'DECISIONE_RIACQUISTO_IN_CORSO');
    });
  });

  await t.test('ignora la scadenza di un checkout la cui pratica di prova e\' stata cancellata', async t => {
    const sessionId = `cs_test_${randomUUID()}`;
    const leggiSessione = t.mock.method(stripeProvider, 'leggiSessione',
      async () => ({ id: sessionId, payment_status: 'unpaid', status: 'expired' }) as unknown as Stripe.Checkout.Session);
    assert.equal(await gestisciWebhookStripe(sessionId, randomUUID()), 'IGNORATO');
    leggiSessione.mock.mockImplementation(
      async () => ({ id: sessionId, payment_status: 'paid', status: 'complete' }) as unknown as Stripe.Checkout.Session);
    await assert.rejects(gestisciWebhookStripe(sessionId, randomUUID()), /senza tentativo/);
    assert.equal(await gestisciWebhookStripe(sessionId, undefined), 'IGNORATO');
  });

  await t.test('il bonifico manuale conserva registrazione e ricevuta', async () => {
    const { pratica } = await fixture();
    const result = await confermaBonificoRicevuto(pratica.id, 'operatore-test', 'RIF-TEST');
    const bonifico = await prisma.pagamento.findUniqueOrThrow({ where: { id: result.pagamento_id } });
    assert.equal(bonifico.metodo, 'BONIFICO');
    assert.equal(bonifico.stato, 'COMPLETATO');
    assert.equal(bonifico.riferimento_transazione, 'RIF-TEST');
    assert.ok(bonifico.fattura_path);
  });
});
