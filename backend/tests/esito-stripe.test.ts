import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chiaveAmmessaPerCheckout,
  modalitaAmmessaInRiconciliazione,
  valutaEsitoStripe,
  type IncassoStripeAtteso,
  type SessioneStripeDaVerificare,
} from '../src/providers/payment/esito-stripe.js';

const sessione: SessioneStripeDaVerificare = {
  id: 'cs_test_pratica',
  mode: 'payment',
  livemode: false,
  currency: 'eur',
  amount_total: 12345,
  metadata: { contratto_eol_id: 'pratica-test' },
  payment_status: 'paid',
  status: 'complete',
  payment_intent: 'pi_test_pratica',
};
const atteso: IncassoStripeAtteso = {
  sessionId: sessione.id,
  contrattoId: 'pratica-test',
  importoCent: 12345,
  ambiente: 'TEST',
};

test('riconosce una sessione incassata e coerente', () => {
  assert.deepEqual(valutaEsitoStripe(sessione, atteso), {
    stato: 'COMPLETATO',
    riferimento: 'pi_test_pratica',
  });
});

test('una sessione completata ma in attesa di incasso resta iniziata', () => {
  assert.deepEqual(valutaEsitoStripe({ ...sessione, payment_status: 'unpaid' }, atteso), { stato: 'INIZIATO' });
});

test('una sessione scaduta senza incasso viene registrata come fallita', () => {
  assert.deepEqual(
    valutaEsitoStripe({ ...sessione, status: 'expired', payment_status: 'unpaid' }, atteso),
    { stato: 'FALLITO' },
  );
});

const difformita: Record<string, Partial<SessioneStripeDaVerificare>> = {
  'sessione': { id: 'cs_test_altro' },
  'modalità': { mode: 'subscription' },
  'valuta': { currency: 'usd' },
  'importo': { amount_total: 12344 },
  'pratica': { metadata: { contratto_eol_id: 'altra-pratica-test' } },
  'riferimento incasso': { payment_intent: null },
  'stato incasso': { payment_status: 'no_payment_required' },
};
for (const [campo, modifica] of Object.entries(difformita)) {
  test(`manda in verifica la difformità di ${campo}`, () => {
    assert.deepEqual(valutaEsitoStripe({ ...sessione, ...modifica }, atteso), { stato: 'DA_VERIFICARE' });
  });
}

// --- Apertura di un nuovo checkout ---

test('apertura: una pratica LIVE apre il checkout solo con la chiave live', () => {
  assert.equal(chiaveAmmessaPerCheckout('LIVE', true), true);
  assert.equal(chiaveAmmessaPerCheckout('LIVE', false), false);
});

test('apertura: una pratica TEST apre il checkout solo con Stripe in modalità test', () => {
  assert.equal(chiaveAmmessaPerCheckout('TEST', false), true);
  assert.equal(chiaveAmmessaPerCheckout('TEST', true), false);
});

// --- Riconciliazione di una sessione già aperta ---

test('riconciliazione: una pratica LIVE si chiude solo con una sessione live', () => {
  const live: IncassoStripeAtteso = { ...atteso, ambiente: 'LIVE' };
  assert.equal(modalitaAmmessaInRiconciliazione('LIVE', false), false);
  assert.deepEqual(valutaEsitoStripe(sessione, live), { stato: 'DA_VERIFICARE' });
  assert.deepEqual(
    valutaEsitoStripe({ ...sessione, livemode: true }, live),
    { stato: 'COMPLETATO', riferimento: 'pi_test_pratica' },
  );
});

test('riconciliazione: una pratica TEST si chiude in entrambe le modalità', () => {
  assert.equal(modalitaAmmessaInRiconciliazione('TEST', false), true);
  assert.equal(modalitaAmmessaInRiconciliazione('TEST', true), true);
  assert.deepEqual(valutaEsitoStripe(sessione, atteso), { stato: 'COMPLETATO', riferimento: 'pi_test_pratica' });
});

// Sessione storica: pratica TEST, checkout aperto con la chiave live prima dello Sprint 0A
const storicaTestInLive: SessioneStripeDaVerificare = { ...sessione, id: 'cs_live_storica', livemode: true, payment_intent: 'pi_live_storica' };
const attesoStorica: IncassoStripeAtteso = { ...atteso, sessionId: 'cs_live_storica' };

test('riconciliazione: la sessione storica TEST avviata in live si chiude se coerente', () => {
  assert.deepEqual(valutaEsitoStripe(storicaTestInLive, attesoStorica), { stato: 'COMPLETATO', riferimento: 'pi_live_storica' });
  assert.deepEqual(
    valutaEsitoStripe({ ...storicaTestInLive, status: 'expired', payment_status: 'unpaid' }, attesoStorica),
    { stato: 'FALLITO' },
  );
});

const difformitaStorica: Record<string, Partial<SessioneStripeDaVerificare>> = {
  'sessione': { id: 'cs_live_altra' },
  'pratica': { metadata: { contratto_eol_id: 'altra-pratica-test' } },
  'importo': { amount_total: 12344 },
  'valuta': { currency: 'usd' },
};
for (const [campo, modifica] of Object.entries(difformitaStorica)) {
  test(`riconciliazione: la sessione storica TEST in live con difformità di ${campo} va in verifica`, () => {
    assert.deepEqual(valutaEsitoStripe({ ...storicaTestInLive, ...modifica }, attesoStorica), { stato: 'DA_VERIFICARE' });
  });
}
