import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ResendEmailProvider,
  SmtpEmailProvider,
  esitoIncertoResend,
  esitoIncertoSmtp,
} from '../src/providers/notification/email.provider.js';

// Come i provider reali riportano un invio non riuscito: rifiuto esplicito
// (la mail non e' partita) oppure esito incerto (il provider potrebbe averla
// accettata). Nessuna rete: il trasporto SMTP e il client Resend sono finti,
// e cc: null evita la lettura delle Impostazioni.

const conCodice = (msg: string, extra: Record<string, unknown>) => Object.assign(new Error(msg), extra);

test('SMTP: rifiuto esplicito solo con una risposta 4xx/5xx del server', () => {
  assert.equal(esitoIncertoSmtp(conCodice('550 5.1.1 utente sconosciuto', { responseCode: 550, command: 'RCPT TO' })), false);
  assert.equal(esitoIncertoSmtp(conCodice('451 4.3.0 riprova', { responseCode: 451, command: 'DATA' })), false);
  assert.equal(esitoIncertoSmtp(conCodice('535 autenticazione', { responseCode: 535, code: 'EAUTH' })), false);
  // Connessione caduta, anche dopo la trasmissione del messaggio: non si sa
  assert.equal(esitoIncertoSmtp(conCodice('Connection closed unexpectedly', { code: 'ECONNECTION', command: 'CONN' })), true);
  assert.equal(esitoIncertoSmtp(conCodice('Connection closed unexpectedly', { code: 'ECONNECTION', responseCode: 354 })), true);
  assert.equal(esitoIncertoSmtp(conCodice('Timeout', { code: 'ETIMEDOUT', command: 'CONN' })), true);
  assert.equal(esitoIncertoSmtp(new Error('qualunque altra cosa')), true);
  assert.equal(esitoIncertoSmtp('non un Error'), true);
});

test('Resend: rifiuto esplicito con un 4xx, incerto senza stato o con un 5xx', () => {
  assert.equal(esitoIncertoResend({ statusCode: 422 }), false);
  assert.equal(esitoIncertoResend({ statusCode: 429 }), false);
  assert.equal(esitoIncertoResend({ statusCode: 403 }), false);
  assert.equal(esitoIncertoResend({ statusCode: null }), true); // richiesta non risolta
  assert.equal(esitoIncertoResend({ statusCode: 500 }), true);
  assert.equal(esitoIncertoResend({ statusCode: 503 }), true);
  assert.equal(esitoIncertoResend({}), true);
  assert.equal(esitoIncertoResend(null), true);
});

test('SmtpEmailProvider: il risultato porta la classificazione', async t => {
  t.mock.method(console, 'error', () => {});
  const smtp = new SmtpEmailProvider();
  const trasporto = (smtp as unknown as { transporter: { sendMail: (m: unknown) => Promise<unknown> } }).transporter;

  trasporto.sendMail = async () => ({ messageId: 'ok-1' });
  assert.deepEqual(await smtp.send('a@example.test', 'o', '<p>x</p>', { cc: null }), { success: true, messageId: 'ok-1' });

  trasporto.sendMail = async () => { throw conCodice('550 5.1.1 utente sconosciuto', { responseCode: 550 }); };
  const rifiuto = await smtp.send('a@example.test', 'o', '<p>x</p>', { cc: null });
  assert.equal(rifiuto.success, false);
  assert.equal(rifiuto.esitoIncerto, false);

  trasporto.sendMail = async () => { throw conCodice('Connection closed unexpectedly', { code: 'ECONNECTION' }); };
  const incerto = await smtp.sendWithAttachment('a@example.test', 'o', '<p>x</p>', [], { cc: null });
  assert.equal(incerto.success, false);
  assert.equal(incerto.esitoIncerto, true);
});

test('ResendEmailProvider: errore dell\'API, richiesta non risolta, eccezione', async t => {
  t.mock.method(console, 'error', () => {});
  const chiavePrima = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = 're_fixture_non_valida';
  t.after(() => {
    if (chiavePrima === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = chiavePrima;
  });
  const resend = new ResendEmailProvider();
  const emails = (resend as unknown as { resend: { emails: { send: (m: unknown) => Promise<unknown> } } }).resend.emails;

  emails.send = async () => ({ data: { id: 'ok-2' }, error: null });
  assert.deepEqual(await resend.send('a@example.test', 'o', '<p>x</p>', { cc: null }), { success: true, messageId: 'ok-2' });

  emails.send = async () => ({ data: null, error: { name: 'validation_error', statusCode: 422, message: 'indirizzo non valido' } });
  assert.equal((await resend.send('a@example.test', 'o', '<p>x</p>', { cc: null })).esitoIncerto, false);

  // Cosi' il client Resend riporta una fetch fallita (rete, timeout)
  emails.send = async () => ({ data: null, error: { name: 'application_error', statusCode: null, message: 'Unable to fetch data.' } });
  assert.equal((await resend.send('a@example.test', 'o', '<p>x</p>', { cc: null })).esitoIncerto, true);

  emails.send = async () => ({ data: null, error: { name: 'internal_server_error', statusCode: 500, message: 'errore' } });
  assert.equal((await resend.send('a@example.test', 'o', '<p>x</p>', { cc: null })).esitoIncerto, true);

  emails.send = async () => { throw new Error('socket hang up'); };
  const eccezione = await resend.send('a@example.test', 'o', '<p>x</p>', { cc: null });
  assert.equal(eccezione.success, false);
  assert.equal(eccezione.esitoIncerto, true);
});
