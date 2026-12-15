import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { isolaDaServiziEsterni, verificaIsolamento } from './isolamento-test.js';

const database = process.env.EOL_PAGAMENTI_TEST_DB_URL;

test('disponibilità della carta per pratica: ciò che /stato dichiara è ciò che la guardia fa', { skip: !database }, async t => {
  const url = new URL(database!);
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/eol_pagamenti_test');
  assert.equal(url.search, '');
  isolaDaServiziEsterni(url.href, {
    STRIPE_SECRET_KEY: 'sk_test_fixture_eol',
    STRIPE_WEBHOOK_SECRET: 'whsec_fixture_eol',
    JWT_SECRET: 'jwt_fixture_eol',
  });

  const { default: express } = await import('express');
  const { default: jwt } = await import('jsonwebtoken');
  const { prisma } = await import('../src/lib/db.js');
  verificaIsolamento(url.href, ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']);
  const { default: clienteRoutes } = await import('../src/routes/cliente.routes.js');
  const { stripeProvider } = await import('../src/services/payment.service.js');
  const config = await import('../src/services/config.service.js');
  assert.ok(stripeProvider);

  const app = express();
  app.use(express.json());
  app.use('/api/cliente', clienteRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/cliente/decisione/riacquisto`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await prisma.$disconnect();
  });

  // Nessuna chiamata a Stripe: la creazione della sessione è sostituita
  t.mock.method(stripeProvider, 'initiatePayment', async () => ({
    session_id: `cs_fixture_${randomUUID()}`,
    redirect_url: 'https://checkout.stripe.com/c/pay/fixture',
    provider: 'STRIPE' as const,
    stato: 'PENDING' as const,
  }));

  const chiaveLive = (valore: boolean) =>
    Object.defineProperty(stripeProvider, 'live', { value: valore, configurable: true });

  const flag = async (valore: boolean) => {
    await prisma.impostazione.upsert({
      where: { chiave: 'flags.abilita_pagamento_online' },
      create: {
        chiave: 'flags.abilita_pagamento_online', valore: String(valore), tipo: 'BOOLEAN',
        categoria: 'flags', label: 'Pagamento online', descrizione: 'Fixture', valore_default: 'false',
      },
      update: { valore: String(valore) },
    });
    config.invalidateCache();
  };

  const pratica = async (ambiente: 'LIVE' | 'TEST') => {
    const ref = randomUUID();
    const c = await prisma.contratto_EOL.create({
      data: {
        ambiente,
        contratto_nsm_id: `NSM-CARTA-${ref}`,
        contratto_grenke_id: `GRENKE-CARTA-${ref}`,
        cliente: { create: { ambiente, ragione_sociale: 'Cliente sintetico', email: 'cliente@example.test', piva: ref } },
        data_stipula: new Date('2024-01-01T12:00:00Z'),
        // Dentro la finestra di pagamento (T-26) e prima del termine per pagare
        // (T-21), che dallo Sprint 1D l'area cliente fa rispettare: a 10 giorni
        // dalla scadenza il termine sarebbe gia' trascorso.
        data_scadenza: new Date(Date.now() + 22 * 86_400_000),
        canone_mensile: 30, numero_mesi: 36, monte_canoni: 1080, beni_json: '[]',
        pricing_riacquisto: 100, pricing_grenke: 50, margine_lordo: 50, valore_gift_card: 0,
        stato: 'DECISIONE_RIACQUISTO_IN_CORSO',
        origine: 'Fixture', data_importazione: new Date(), stato_riconciliazione: 'RICONCILIATO_AUTO',
        decisioni: { create: { opzione_scelta: 'RIACQUISTO', otp_verificato: true, otp_metodo: 'EMAIL' } },
      },
    });
    const headers = {
      Authorization: `Bearer ${jwt.sign({ contratto_eol_id: c.id, cliente_id: c.cliente_id }, 'jwt_fixture_eol')}`,
      'content-type': 'application/json',
    };
    return {
      id: c.id,
      stato: async () =>
        await (await fetch(`${base}/stato`, { headers })).json() as { stato: string; carta_disponibile?: boolean },
      carta: () => fetch(`${base}/scegli-metodo`, { method: 'POST', headers, body: JSON.stringify({ metodo: 'STRIPE' }) }),
      bonifico: () => fetch(`${base}/bonifico-dichiarato`, { method: 'POST', headers, body: '{}' }),
    };
  };

  await flag(true);

  await t.test('pratica TEST con chiave live: carta nascosta e rifiutata, bonifico utilizzabile', async () => {
    chiaveLive(true);
    const p = await pratica('TEST');
    const stato = await p.stato();
    assert.equal(stato.stato, 'PAGAMENTO_DISPONIBILE');
    assert.equal(stato.carta_disponibile, false);
    assert.equal((await p.carta()).status, 403);
    assert.equal((await p.bonifico()).status, 200);
    assert.equal((await p.stato()).stato, 'BONIFICO_DICHIARATO');
    assert.equal(await prisma.pagamento.count({ where: { contratto_eol_id: p.id, metodo: 'STRIPE' } }), 0);
  });

  await t.test('casi ammessi: LIVE con chiave live e TEST con chiave di prova', async () => {
    for (const [ambiente, live] of [['LIVE', true], ['TEST', false]] as const) {
      chiaveLive(live);
      const p = await pratica(ambiente);
      assert.equal((await p.stato()).carta_disponibile, true, `${ambiente} con chiave ${live ? 'live' : 'di prova'}`);
      assert.equal((await p.carta()).status, 200);
    }
  });

  await t.test('pratica LIVE con chiave di prova: carta nascosta e rifiutata', async () => {
    chiaveLive(false);
    const p = await pratica('LIVE');
    assert.equal((await p.stato()).carta_disponibile, false);
    assert.equal((await p.carta()).status, 403);
  });

  await t.test('pagamento online spento o webhook non configurato: carta nascosta', async () => {
    chiaveLive(false);
    const p = await pratica('TEST');
    await flag(false);
    assert.equal((await p.stato()).carta_disponibile, false);
    assert.equal((await p.carta()).status, 403);
    await flag(true);
    delete process.env.STRIPE_WEBHOOK_SECRET;
    assert.equal((await p.stato()).carta_disponibile, false);
    assert.equal((await p.carta()).status, 403);
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_fixture_eol';
    assert.equal((await p.stato()).carta_disponibile, true);
  });

  await t.test('incasso già registrato: carta nascosta, come risponde la guardia', async () => {
    chiaveLive(false);
    const p = await pratica('TEST');
    await prisma.pagamento.create({
      data: {
        contratto_eol_id: p.id, importo_netto: 100, importo_iva: 22, importo_totale: 122,
        metodo: 'STRIPE', stato: 'COMPLETATO', session_id: `cs_test_${randomUUID()}`, natura_giuridica: 'ACCONTO',
      },
    });
    assert.equal((await p.stato()).carta_disponibile, false);
    assert.equal((await p.carta()).status, 409);
  });
});
