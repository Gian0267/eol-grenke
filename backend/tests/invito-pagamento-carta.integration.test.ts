import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { isolaDaServiziEsterni, verificaIsolamento } from './isolamento-test.js';

const database = process.env.EOL_PAGAMENTI_TEST_DB_URL;

// L'invito al pagamento promette la carta solo dove il checkout si aprirebbe
// davvero: altrimenti deve portare le coordinate del bonifico.
test('invito al pagamento: coordinate del bonifico quando la carta non è disponibile per la pratica', { skip: !database }, async t => {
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
  // Nessuna email esce: niente Resend né PEC, e l'SMTP è un provider finto che
  // accetta. Prima era una porta chiusa: l'invio falliva e la richiesta
  // rispondeva lo stesso ok; dallo Sprint 2A un invio rifiutato è un errore.
  const provider = await import('../src/providers/notification/email.provider.js');
  provider.SmtpEmailProvider.prototype.send = async () => ({ success: true, messageId: 'finto' });
  for (const Vero of [provider.ResendEmailProvider, provider.PecEmailProvider]) {
    Vero.prototype.send = Vero.prototype.sendWithAttachment = async () => {
      throw new Error('Provider reale raggiunto in un test');
    };
  }

  const { prisma } = await import('../src/lib/db.js');
  verificaIsolamento(url.href, ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']);
  const { stripeProvider } = await import('../src/services/payment.service.js');
  const { inviaRichiestaPagamento } = await import('../src/services/scheduler.service.js');
  const config = await import('../src/services/config.service.js');
  assert.ok(stripeProvider);
  t.after(async () => { await prisma.$disconnect(); });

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

  /** Manda l'invito a una pratica sintetica e restituisce l'HTML registrato. */
  const invito = async (ambiente: 'LIVE' | 'TEST') => {
    const ref = randomUUID();
    const c = await prisma.contratto_EOL.create({
      data: {
        ambiente,
        contratto_nsm_id: `NSM-INVITO-${ref}`,
        contratto_grenke_id: `GRENKE-INVITO-${ref}`,
        cliente: { create: { ambiente, ragione_sociale: 'Cliente sintetico', email: 'cliente@example.test', piva: ref } },
        data_stipula: new Date('2024-01-01T12:00:00Z'),
        // Oltre il T-21: il link di pagamento è ancora valido
        data_scadenza: new Date(Date.now() + 40 * 86_400_000),
        canone_mensile: 30, numero_mesi: 36, monte_canoni: 1080, beni_json: '[]',
        pricing_riacquisto: 100, pricing_grenke: 50, margine_lordo: 50, valore_gift_card: 0,
        stato: 'DECISIONE_RIACQUISTO_IN_CORSO',
        origine: 'Fixture', data_importazione: new Date(), stato_riconciliazione: 'RICONCILIATO_AUTO',
        decisioni: { create: { opzione_scelta: 'RIACQUISTO', otp_verificato: true, otp_metodo: 'EMAIL' } },
      },
    });
    const esito = await inviaRichiestaPagamento(c.id, { operatoreId: 'test' });
    assert.ok(esito.ok, JSON.stringify(esito));
    const mail = await prisma.comunicazione.findFirstOrThrow({ where: { contratto_eol_id: c.id, tipo: 'INVITO_PAGAMENTO' } });
    const html = mail.corpo_html ?? '';
    return {
      coordinate: html.includes('COORDINATE PER IL BONIFICO BANCARIO'),
      pulsante: html.includes('Procedi con il pagamento') ? 'paga' : html.includes('Vai alla tua area riservata') ? 'area' : '?',
    };
  };

  await flag(true);

  await t.test('pratica TEST con chiave live: coordinate del bonifico, nessuna promessa di pagamento online', async () => {
    chiaveLive(true);
    assert.deepEqual(await invito('TEST'), { coordinate: true, pulsante: 'area' });
  });

  await t.test('casi ammessi: LIVE con chiave live e TEST con chiave di prova', async () => {
    chiaveLive(true);
    assert.deepEqual(await invito('LIVE'), { coordinate: false, pulsante: 'paga' });
    chiaveLive(false);
    assert.deepEqual(await invito('TEST'), { coordinate: false, pulsante: 'paga' });
  });

  await t.test('pratica LIVE con chiave di prova: coordinate del bonifico', async () => {
    chiaveLive(false);
    assert.deepEqual(await invito('LIVE'), { coordinate: true, pulsante: 'area' });
  });

  await t.test('pagamento online spento: coordinate del bonifico, come oggi', async () => {
    chiaveLive(false);
    await flag(false);
    assert.deepEqual(await invito('TEST'), { coordinate: true, pulsante: 'area' });
    await flag(true);
  });
});
