import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Handlebars from 'handlebars';
import {
  FONTE_TERMINE,
  formatGiornoIt,
  giorniTermineNelTesto,
  ricostruisciTermineStorico,
  scadenzaLinkCliente,
  ultimoGiornoPagamento,
  termineDellaPratica,
  termineNuovoInvio,
  type ComunicazioneInviata,
} from '../src/lib/termine-scelta.js';

const templateDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../templates/email');
const SCADENZA = new Date('2027-01-01T00:00:00Z');

/** Il template vero, compilato con le variabili che usano email.service e lo scheduler. */
function rendi(nome: string, deadline: string): string {
  const tpl = Handlebars.compile(readFileSync(resolve(templateDir, `${nome}.html`), 'utf8'));
  return tpl({
    ragione_sociale: 'Cliente sintetico',
    numero_contratto_grenke: 'G-1',
    numero_contratto_nsm: 'N-1',
    data_scadenza: '01/01/2027',
    deadline_decisione: deadline,
    // Lo sconto nuovo noleggio ha la sua data limite, che NON e' il termine
    sconto_attivo: true,
    sconto_nuovo_noleggio_attivo: true,
    sconto_data_limite: '30/11/2026',
    giorni_al_limite: 5,
    opzione_rinnovo_attiva: true,
    link_area_cliente: 'https://example.test/pratica/x',
    link_opt_out: 'https://example.test/opt-out',
    beni: 'iPhone',
    pricing_riacquisto: '100,00',
  });
}

test('il termine di un nuovo invio è il T-30 e lo legge solo da una fonte confermata', () => {
  assert.equal(termineNuovoInvio(SCADENZA).ultimoGiorno, '2026-12-02');
  // Scadenza salvata alla mezzanotte di Roma (22:00/23:00 UTC del giorno prima): stesso giorno
  assert.equal(termineNuovoInvio(new Date('2026-12-31T23:00:00Z')).ultimoGiorno, '2026-12-02');

  const nuovo = termineDellaPratica({ termine_scelta_giorno: '2026-12-02', termine_scelta_fonte: FONTE_TERMINE.NUOVO_INVIO });
  assert.equal(nuovo?.chiusuraEsclusiva.toISOString(), '2026-12-02T23:00:00.000Z');
  assert.equal(termineDellaPratica({ termine_scelta_giorno: '2026-12-11', termine_scelta_fonte: FONTE_TERMINE.DA_VERIFICARE }), null);
  assert.equal(termineDellaPratica({ termine_scelta_giorno: null, termine_scelta_fonte: null }), null);
  assert.equal(termineDellaPratica({ termine_scelta_giorno: '11/12/2026', termine_scelta_fonte: FONTE_TERMINE.STORICA }), null);
  assert.equal(formatGiornoIt('2026-12-02'), '02/12/2026');
});

test('il link dura fino a fine giornata dell\'ultimo giorno per pagare, e mai meno della fine del giorno di scelta', () => {
  delete process.env.JWT_EXPIRES_OFFSET_DAYS;
  // Nuovo invio: la scelta chiude il 02/12, il link resta valido per pagare
  // fino a fine giornata del T-21 (11/12), ora di Roma
  const nuovo = termineNuovoInvio(SCADENZA);
  assert.equal(scadenzaLinkCliente(SCADENZA, nuovo).toISOString(), '2026-12-11T23:00:00.000Z');
  assert.equal(scadenzaLinkCliente(SCADENZA, nuovo, 21).toISOString(), '2026-12-11T23:00:00.000Z');
  assert.equal(ultimoGiornoPagamento(SCADENZA, 21), '2026-12-11');
  // Termine di pagamento configurato piu' vicino alla scadenza (es. T-15): il link lo segue
  assert.equal(scadenzaLinkCliente(SCADENZA, nuovo, 15).toISOString(), '2026-12-17T23:00:00.000Z');
  // Configurato piu' lontano (T-26): il link non si accorcia rispetto a JWT_EXPIRES_OFFSET_DAYS
  assert.equal(scadenzaLinkCliente(SCADENZA, nuovo, 26).toISOString(), '2026-12-11T23:00:00.000Z');
  // Ora legale: T-21 di una scadenza di giugno chiude alle 22:00 UTC
  const giugno = new Date('2027-06-30T00:00:00Z');
  assert.equal(scadenzaLinkCliente(giugno, null, 21).toISOString(), '2027-06-09T22:00:00.000Z');
  // Storico 11/12: il vecchio link moriva l'11/12 all'01:00 di Roma; il nuovo copre tutto il giorno
  const storico = termineDellaPratica({ termine_scelta_giorno: '2026-12-11', termine_scelta_fonte: FONTE_TERMINE.STORICA });
  assert.equal(scadenzaLinkCliente(SCADENZA, storico).toISOString(), '2026-12-11T23:00:00.000Z');
  // Senza termine (prima del primo invio): conta solo il pagamento
  assert.equal(scadenzaLinkCliente(SCADENZA, null).toISOString(), '2026-12-11T23:00:00.000Z');
});

test('email, PEC e i quattro solleciti riportano lo stesso giorno, e la data dello sconto non viene scambiata per il termine', () => {
  for (const nome of ['comunicazione_iniziale', 'comunicazione_iniziale_pec', 'sollecito_1', 'sollecito_2', 'sollecito_3', 'sollecito_4']) {
    assert.deepEqual(giorniTermineNelTesto(rendi(nome, '02/12/2026')), ['2026-12-02'], nome);
  }
  assert.deepEqual(giorniTermineNelTesto('<p>Fino al 30/11/2026 sconto; entro il 30/11/2026 firma</p>'), []);
  assert.deepEqual(giorniTermineNelTesto(null), []);
  assert.deepEqual(giorniTermineNelTesto('Termine per la scelta: 31/02/2026'), []);
});

const com = (over: Partial<ComunicazioneInviata> & { corpo_html: string | null }): ComunicazioneInviata => ({
  id: Math.random().toString(36).slice(2),
  tipo: 'COMUNICAZIONE_INIZIALE',
  canale: 'EMAIL',
  esito_invio: 'INVIATO',
  data_invio: new Date('2026-09-20T08:00:00Z'),
  ...over,
});

test('ricostruzione storica: concorde, in conflitto, illeggibile, scadenza cambiata', () => {
  // Concorde su email, PEC e sollecito: COMUNICAZIONE_STORICA, mai il T-30
  const ok = ricostruisciTermineStorico([
    com({ corpo_html: rendi('comunicazione_iniziale', '11/12/2026') }),
    com({ canale: 'PEC', corpo_html: rendi('comunicazione_iniziale_pec', '11/12/2026') }),
    com({ tipo: 'SOLLECITO_1', corpo_html: rendi('sollecito_1', '11/12/2026') }),
    // Un invio fallito non e' un'evidenza
    com({ canale: 'PEC', esito_invio: 'ERRORE', corpo_html: '<p>Termine per la scelta: 01/01/2030</p>' }),
  ], SCADENZA);
  assert.equal(ok?.fonte, FONTE_TERMINE.STORICA);
  assert.equal(ok?.giorno, '2026-12-11');

  const conflitto = ricostruisciTermineStorico([
    com({ corpo_html: rendi('comunicazione_iniziale', '11/12/2026') }),
    com({ tipo: 'SOLLECITO_2', corpo_html: rendi('sollecito_2', '12/12/2026') }),
  ], SCADENZA);
  assert.equal(conflitto?.fonte, FONTE_TERMINE.DA_VERIFICARE);
  assert.equal(conflitto?.giorno, null);
  assert.match(conflitto!.nota, /11\/12\/2026.*12\/12\/2026/);

  const illeggibile = ricostruisciTermineStorico([
    com({ corpo_html: rendi('comunicazione_iniziale', '11/12/2026') }),
    com({ canale: 'PEC', corpo_html: null }),
  ], SCADENZA);
  assert.equal(illeggibile?.fonte, FONTE_TERMINE.DA_VERIFICARE);
  assert.equal(illeggibile?.giorno, '2026-12-11'); // candidato lasciato a chi verifica

  const nessuno = ricostruisciTermineStorico([com({ corpo_html: '<p>Gentile cliente</p>' })], SCADENZA);
  assert.equal(nessuno?.fonte, FONTE_TERMINE.DA_VERIFICARE);

  // Scadenza spostata dopo l'invio: il giorno letto non torna con il calcolo di allora
  const spostata = ricostruisciTermineStorico(
    [com({ corpo_html: rendi('comunicazione_iniziale', '11/12/2026') })],
    new Date('2027-02-01T00:00:00Z'),
  );
  assert.equal(spostata?.fonte, FONTE_TERMINE.DA_VERIFICARE);
  assert.equal(spostata?.giorno, '2026-12-11');

  // Scadenza salvata alla mezzanotte di Roma: il vecchio calcolo in UTC dava il 10/12
  const mezzanotteRoma = ricostruisciTermineStorico(
    [com({ corpo_html: rendi('comunicazione_iniziale', '10/12/2026') })],
    new Date('2026-12-31T23:00:00Z'),
  );
  assert.equal(mezzanotteRoma?.fonte, FONTE_TERMINE.STORICA);

  // Nessuna comunicazione con termine: niente da ricostruire
  assert.equal(ricostruisciTermineStorico([com({ tipo: 'INVITO_PAGAMENTO', corpo_html: 'x' })], SCADENZA), null);
});
