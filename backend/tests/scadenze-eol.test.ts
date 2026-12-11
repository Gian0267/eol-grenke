import assert from 'node:assert/strict';
import test from 'node:test';
import { giornoRoma, spostaGiorno, termineDaGiornoComunicato, terminePerNuovoInvio, termineRaggiunto } from '../src/lib/scadenze-eol.js';

test('per un nuovo invio con scadenza 1 gennaio, il 2 dicembre è interamente utilizzabile', () => {
  const termine = terminePerNuovoInvio(new Date('2027-01-01T00:00:00Z'));
  assert.equal(termine.ultimoGiorno, '2026-12-02');
  assert.equal(termine.chiusuraEsclusiva.toISOString(), '2026-12-02T23:00:00.000Z');
  assert.equal(termineRaggiunto(termine, new Date('2026-12-02T22:59:59.999Z')), false);
  assert.equal(termineRaggiunto(termine, new Date('2026-12-02T23:00:00.000Z')), true);
});

test('un termine già comunicato per l’11 dicembre conserva l’intero 11 dicembre', () => {
  const termine = termineDaGiornoComunicato('2026-12-11');
  assert.equal(termine.ultimoGiorno, '2026-12-11');
  assert.equal(termine.chiusuraEsclusiva.toISOString(), '2026-12-11T23:00:00.000Z');
  assert.equal(termineRaggiunto(termine, new Date('2026-12-11T22:59:59.999Z')), false);
  assert.equal(termineRaggiunto(termine, new Date('2026-12-11T23:00:00.000Z')), true);
});

test('la sottrazione di giorni attraversa il cambio d’ora di primavera', () => {
  const utc = terminePerNuovoInvio(new Date('2027-04-01T00:00:00Z'));
  const roma = terminePerNuovoInvio(new Date('2027-04-01T00:00:00+02:00'));
  assert.equal(utc.ultimoGiorno, '2027-03-02');
  assert.deepEqual(roma, utc);
});

test('il giorno di ingresso nell’ora legale finisce alla mezzanotte di Roma successiva', () => {
  const termine = termineDaGiornoComunicato('2027-03-28');
  assert.equal(termine.chiusuraEsclusiva.toISOString(), '2027-03-28T22:00:00.000Z');
  assert.equal(giornoRoma(new Date(termine.chiusuraEsclusiva.getTime() - 1)), '2027-03-28');
});

test('il giorno di ritorno all’ora solare comprende l’ora ripetuta', () => {
  const termine = termineDaGiornoComunicato('2027-10-31');
  assert.equal(termine.chiusuraEsclusiva.toISOString(), '2027-10-31T23:00:00.000Z');
  assert.equal(giornoRoma(new Date(termine.chiusuraEsclusiva.getTime() - 1)), '2027-10-31');
});

test('il calendario gestisce il 29 febbraio e rifiuta input non validi', () => {
  assert.equal(spostaGiorno('2028-03-01', -1), '2028-02-29');
  assert.throws(() => termineDaGiornoComunicato('2027-02-29'), RangeError);
  assert.throws(() => termineDaGiornoComunicato('11/12/2026'), RangeError);
  assert.throws(() => terminePerNuovoInvio(new Date(NaN)), RangeError);
  assert.throws(() => spostaGiorno('2028-03-01', 0.5), RangeError);
});
