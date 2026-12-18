import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import Handlebars from 'handlebars';
import jwt from 'jsonwebtoken';
import { isolaDaServiziEsterni, verificaIsolamento } from './isolamento-test.js';

// Sprint 1A — termine della scelta su PostgreSQL locale, con provider email
// finti. Nessun dato reale, nessun invio: SMTP sostituito da un raccoglitore
// in memoria, niente Resend, niente PEC Aruba, niente Supabase.
const database = process.env.EOL_TERMINI_TEST_DB_URL;
const templateDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../templates/email');

const T = (iso: string) => Date.parse(iso);
const SCAD = new Date('2027-01-01T00:00:00Z');

test('termine della scelta: invii, area cliente, scelte, scheduler e ricostruzione storica', { skip: !database }, async t => {
  const url = new URL(database!);
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/eol_termini_test');
  assert.equal(url.search, '');
  isolaDaServiziEsterni(url.href, {
    NODE_ENV: 'test',
    JWT_SECRET: 'jwt_fixture_termini',
    FRONTEND_URL: 'https://eol.example.test',
  });

  // Provider finto: ogni email (anche quelle del canale PEC, che senza
  // credenziali PEC ricade sul provider email) finisce qui. I provider veri
  // falliscono subito, se mai venissero raggiunti.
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

  const { prisma } = await import('../src/lib/db.js');
  verificaIsolamento(url.href);
  const config = await import('../src/services/config.service.js');
  const { inviaComunicazioneIniziale } = await import('../src/services/email.service.js');
  const { runScheduler } = await import('../src/services/scheduler.service.js');
  const termini = await import('../src/services/termine-scelta.service.js');
  const { giorniTermineNelTesto } = await import('../src/lib/termine-scelta.js');
  const express = (await import('express')).default;
  const clienteRoutes = (await import('../src/routes/cliente.routes.js')).default;
  const dashboardRoutes = (await import('../src/routes/backoffice-dashboard.routes.js')).default;
  const advancedRoutes = (await import('../src/routes/backoffice-advanced.routes.js')).default;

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
    server.close();
    await prisma.$disconnect();
  });

  // L'orologio dell'applicazione: solo Date, i timer restano veri.
  t.mock.timers.enable({ apis: ['Date'], now: T('2026-11-01T09:00:00Z') });
  const adesso = (iso: string) => t.mock.timers.setTime(T(iso));

  let ip = 0;
  const chiama = async (metodo: string, path: string, o: { token?: string; body?: unknown; utente?: string } = {}) => {
    ip++;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      // Un indirizzo diverso a ogni chiamata: i limitatori OTP sono per IP
      'x-forwarded-for': `10.9.${Math.floor(ip / 200)}.${(ip % 200) + 1}`,
    };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    if (o.utente) headers['x-user-id'] = o.utente;
    const r = await fetch(base + path, { method: metodo, headers, body: o.body ? JSON.stringify(o.body) : undefined });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };

  const imposta = async (chiave: string, valore: string) => {
    await prisma.impostazione.upsert({
      where: { chiave },
      create: { chiave, valore, tipo: 'NUMERO', categoria: 'TIMELINE', label: chiave, descrizione: 'Fixture', valore_default: valore },
      update: { valore },
    });
    config.invalidateCache();
  };
  for (const [k, v] of Object.entries({
    'timeline.sollecito_email_1': '90', 'timeline.sollecito_email_2': '60', 'timeline.sollecito_email_3': '45',
    'timeline.sollecito_email_4': '35', 'timeline.escalation_telefonica_1': '50', 'timeline.escalation_telefonica_2': '40',
    'timeline.escalation_telefonica_3': '35', 'timeline.pagamento_riacquisto': '26',
    'timeline.invito_pagamento_promemoria': '23', 'timeline.termine_accredito_bonifico': '21',
    // Il valore temporaneo messo in produzione il 10/12/2026
    'timeline.deadline_decisione': '20',
  })) await imposta(k, v);

  const backoffice = await prisma.utente_NSM.create({
    data: { nome: 'Back', cognome: 'Office', email: `bo-${randomUUID()}@example.test`, password: 'x', ruolo: 'BACKOFFICE_INTERNO' },
  });
  const agente = await prisma.utente_NSM.create({
    data: { nome: 'Agente', cognome: 'Uno', email: `ag-${randomUUID()}@example.test`, password: 'x', ruolo: 'AGENTE' },
  });

  let seq = 0;
  const nuovaPratica = async (o: { stato?: string; scadenza?: Date; optOut?: boolean; termine?: { giorno: string; fonte: string } } = {}) => {
    const ref = `${++seq}-${randomUUID().slice(0, 8)}`;
    return prisma.contratto_EOL.create({
      data: {
        ambiente: 'LIVE',
        contratto_nsm_id: `NSM-T-${ref}`,
        contratto_grenke_id: `G-T-${ref}`,
        cliente: {
          create: {
            ambiente: 'LIVE', ragione_sociale: `Cliente sintetico ${ref}`, email: `c${seq}@example.test`,
            pec: `c${seq}@pec.example.test`, piva: `P${ref}`, opt_out_comunicazioni: !!o.optOut,
          },
        },
        data_stipula: new Date('2024-01-01T00:00:00Z'),
        data_scadenza: o.scadenza ?? SCAD,
        canone_mensile: 30, numero_mesi: 36, monte_canoni: 1080, beni_json: '[]',
        pricing_riacquisto: 100, pricing_grenke: 50, margine_lordo: 50, valore_gift_card: 0,
        stato: o.stato ?? 'LISTA_RICEVUTA', origine: 'Fixture', data_importazione: new Date(),
        stato_riconciliazione: 'RICONCILIATO_AUTO', agente_assegnato: { connect: { id: agente.id } },
        termine_scelta_giorno: o.termine?.giorno ?? null,
        termine_scelta_fonte: o.termine?.fonte ?? null,
      },
      include: { cliente: true },
    });
  };
  const leggi = (id: string) => prisma.contratto_EOL.findUniqueOrThrow({ where: { id } });
  const rendi = (nome: string, giornoIt: string) =>
    Handlebars.compile(readFileSync(resolve(templateDir, `${nome}.html`), 'utf8'))({
      ragione_sociale: 'Cliente sintetico', data_scadenza: '01/01/2027', deadline_decisione: giornoIt,
      link_area_cliente: 'https://eol.example.test/pratica/x', opzione_rinnovo_attiva: true,
    });
  const tokenStorico = (p: { id: string; cliente_id: string }) => jwt.sign(
    { contratto_eol_id: p.id, cliente_id: p.cliente_id, exp: T('2026-12-11T00:00:00Z') / 1000 },
    process.env.JWT_SECRET!,
  );
  const comunicazioneStorica = (p: { id: string }, tipo: string, canale: string, html: string | null) =>
    prisma.comunicazione.create({
      data: {
        contratto_eol_id: p.id, tipo, canale, destinatario: 'storico@example.test', oggetto: 'Storico',
        corpo_html: html, data_invio: new Date('2026-09-20T08:00:00Z'), esito_invio: 'INVIATO',
      },
    });
  const pratica_storica = async (o: { sollecito?: string; optOut?: boolean } = {}) => {
    const p = await nuovaPratica({ stato: 'COMUNICAZIONE_INVIATA', optOut: o.optOut });
    const token = tokenStorico(p);
    await prisma.contratto_EOL.update({ where: { id: p.id }, data: { token_accesso_cliente: token } });
    await comunicazioneStorica(p, 'COMUNICAZIONE_INIZIALE', 'EMAIL', rendi('comunicazione_iniziale', '11/12/2026'));
    await comunicazioneStorica(p, 'COMUNICAZIONE_INIZIALE', 'PEC', rendi('comunicazione_iniziale_pec', '11/12/2026'));
    if (o.sollecito) await comunicazioneStorica(p, 'SOLLECITO_1', 'EMAIL', rendi('sollecito_1', o.sollecito));
    return { ...p, token };
  };
  const scheduler = async (iso: string) => {
    adesso(iso);
    return runScheduler(new Date(iso));
  };
  const tokenNelLink = (html: string) => /\/pratica\/([A-Za-z0-9_\-.]+)/.exec(html)?.[1];
  const scadenzaToken = (token: string) => new Date((jwt.decode(token) as { exp: number }).exp * 1000).toISOString();
  const ultimoOtp = async (email: string) =>
    (await prisma.otpCode.findFirstOrThrow({ where: { destinatario: email }, orderBy: { scadenza: 'desc' } })).codice;
  const contatto = { fascia_oraria: 'MATTINA', modalita_preferita: 'TELEFONO' };

  // ─── Pratiche storiche: termine 11/12 comunicato con la regola T-21 ───
  const p5 = await pratica_storica();
  const p6 = await pratica_storica();
  const p7 = await pratica_storica({ optOut: true });
  const p8 = await pratica_storica({ sollecito: '12/12/2026' }); // evidenze in conflitto

  await t.test('prima della ricostruzione nessuna pratica storica va in silenzio, e il backoffice le vede', async () => {
    const r = await scheduler('2026-12-12T01:00:00Z');
    for (const p of [p5, p6, p7, p8]) assert.equal((await leggi(p.id)).stato, 'COMUNICAZIONE_INVIATA');
    assert.ok(r.silenzio_sospesi_termine_da_verificare >= 4);
    assert.equal(r.silenzio_marcati, 0);

    adesso('2026-11-26T09:00:00Z');
    const dash = await chiama('GET', '/api/backoffice/dashboard/termini-da-verificare', { utente: backoffice.id });
    assert.equal(dash.status, 200);
    for (const p of [p5, p6, p7, p8]) assert.ok(dash.body.ids.includes(p.id));
    const lista = await chiama('GET', '/api/backoffice/pratiche-avanzate?termine_da_verificare=true&pageSize=50', { utente: backoffice.id });
    assert.equal(lista.status, 200);
    assert.equal(lista.body.total ?? lista.body.totale ?? lista.body.pratiche?.length, 4);
  });

  await t.test('la ricostruzione legge il giorno davvero comunicato, non ricalcola il T-30, e segnala i casi incerti', async () => {
    adesso('2026-11-26T09:00:00Z');
    const prova = await termini.ricostruisciTerminiStorici({ applica: false });
    assert.equal(prova.applicato, false);
    const riga5 = prova.righe.find(r => r.id === p5.id)!;
    assert.equal(riga5.giorno, '2026-12-11');
    assert.equal(riga5.fonte, 'COMUNICAZIONE_STORICA');
    assert.equal(riga5.link_troppo_corto, true); // moriva l'11/12 all'01:00 di Roma
    assert.equal(prova.righe.find(r => r.id === p8.id)!.fonte, 'DA_VERIFICARE');
    assert.equal((await leggi(p5.id)).termine_scelta_fonte, null, 'la prova non scrive');

    const applicata = await termini.ricostruisciTerminiStorici({ applica: true });
    assert.equal(applicata.storiche, 3);
    assert.equal(applicata.da_verificare, 1);
    for (const p of [p5, p6, p7]) {
      const l = await leggi(p.id);
      assert.equal(l.termine_scelta_giorno, '2026-12-11');
      assert.equal(l.termine_scelta_fonte, 'COMUNICAZIONE_STORICA');
    }
    const l8 = await leggi(p8.id);
    assert.equal(l8.termine_scelta_fonte, 'DA_VERIFICARE');
    assert.match(l8.termine_scelta_nota!, /11\/12\/2026.*12\/12\/2026/);
    assert.ok(await prisma.audit_Event.findFirst({ where: { contratto_eol_id: p5.id, azione: 'TERMINE_SCELTA_RICOSTRUITO' } }));

    // Idempotente: un secondo giro non trova piu' niente da fare
    assert.equal((await termini.ricostruisciTerminiStorici({ applica: true })).esaminate, 0);

    const dash = await chiama('GET', '/api/backoffice/dashboard/termini-da-verificare', { utente: backoffice.id });
    assert.deepEqual(dash.body.ids, [p8.id]);
  });

  // ─── Nuovi invii: T-30 incluso, email e PEC ───
  adesso('2026-11-20T09:00:00Z');
  const p1 = await nuovaPratica();
  const p2 = await nuovaPratica();
  const p3 = await nuovaPratica();
  const p4 = await nuovaPratica();
  const p9 = await nuovaPratica();

  await t.test('il primo invio fissa il 02/12, lo scrive identico in email e PEC e lo salva sulla pratica', async () => {
    adesso('2026-11-20T09:00:00Z');
    for (const p of [p1, p2, p3, p4, p9]) {
      const r = await inviaComunicazioneIniziale(p.id);
      assert.equal(r.success, true, r.errori.join('; '));
      assert.equal(r.emailInviate, 2);
    }
    const email = inviate.find(m => m.to === p1.cliente.email)!;
    const pec = inviate.find(m => m.to === p1.cliente.pec)!;
    assert.ok(email && pec);
    assert.deepEqual(giorniTermineNelTesto(email.html), ['2026-12-02']);
    assert.deepEqual(giorniTermineNelTesto(pec.html), ['2026-12-02']);
    assert.match(pec.html, /Termine per la scelta: 02\/12\/2026\./);

    const l1 = await leggi(p1.id);
    assert.equal(l1.termine_scelta_giorno, '2026-12-02');
    assert.equal(l1.termine_scelta_fonte, 'NUOVO_INVIO_T30');
    // Il link nella mail e' quello salvato, e dura fino a FINE GIORNATA del T-21
    // (ultimo giorno per pagare), non fino all'01:00 di quel giorno
    const token = tokenNelLink(email.html)!;
    assert.equal(token, l1.token_accesso_cliente);
    assert.equal(scadenzaToken(token), '2026-12-11T23:00:00.000Z');
    assert.equal((await prisma.comunicazione.count({ where: { contratto_eol_id: p1.id, esito_invio: 'INVIATO' } })), 2);
  });

  await t.test('opt-out: nessun invio', async () => {
    const p = await nuovaPratica({ optOut: true });
    const r = await inviaComunicazioneIniziale(p.id);
    assert.equal(r.success, false);
    assert.match(r.errori.join(), /opt-out/);
    assert.equal((await leggi(p.id)).termine_scelta_giorno, null);
  });

  await t.test('un invio tardivo (T-30 gia trascorso) non parte', async () => {
    adesso('2026-12-05T09:00:00Z');
    const p = await nuovaPratica();
    const r = await inviaComunicazioneIniziale(p.id);
    assert.equal(r.success, false);
    assert.match(r.errori.join(), /02\/12\/2026.*trascorso/);
    assert.equal((await leggi(p.id)).stato, 'LISTA_RICEVUTA');
    await prisma.contratto_EOL.update({ where: { id: p.id }, data: { stato: 'FLEX_ATTIVO' } }); // fuori dai giri successivi
  });

  await t.test('il reinvio ripete il giorno salvato anche se la scadenza cambia', async () => {
    adesso('2026-11-25T09:00:00Z');
    // Dallo Sprint 1D la scadenza si rettifica dalla sezione Scadenze: prima
    // l'anteprima, poi il salvataggio con la sua impronta.
    const rettifica = { azione: 'RETTIFICA_SCADENZA', giorno: '2027-01-15' };
    const ante = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${p4.id}/scadenze/anteprima`, { utente: backoffice.id, body: rettifica });
    assert.equal(ante.status, 200, JSON.stringify(ante.body));
    const mod = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${p4.id}/scadenze/applica`, {
      utente: backoffice.id, body: { ...rettifica, motivazione: 'Fixture: scadenza spostata', impronta: ante.body.impronta },
    });
    assert.equal(mod.status, 200, JSON.stringify(mod.body));
    const prima = inviate.length;
    const r = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${p4.id}/reinvia-comunicazione`, { utente: backoffice.id, body: { canale: 'TUTTI' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const nuove = inviate.slice(prima);
    assert.equal(nuove.length, 2);
    for (const m of nuove) assert.deepEqual(giorniTermineNelTesto(m.html), ['2026-12-02']);
    assert.equal((await leggi(p4.id)).termine_scelta_giorno, '2026-12-02');
  });

  await t.test('riacquisto scelto entro il termine, con OTP', async () => {
    adesso('2026-11-25T10:00:00Z');
    const token = (await leggi(p9.id)).token_accesso_cliente!;
    assert.equal((await chiama('POST', '/api/cliente/decisione/riacquisto/inizia', { token, body: { choice: 'procedi' } })).status, 200);
    assert.equal((await chiama('POST', '/api/cliente/decisione/riacquisto/richiedi-otp', { token, body: { metodo: 'EMAIL' } })).status, 200);
    const codice = await ultimoOtp(p9.cliente.email);
    const r = await chiama('POST', '/api/cliente/decisione/riacquisto/conferma-tc', { token, body: { codice, metodo: 'EMAIL' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.pagamento_differito, true);
    assert.equal((await leggi(p9.id)).stato, 'DECISIONE_RIACQUISTO_IN_CORSO');
  });

  await t.test('i solleciti ripetono il termine della pratica e il link storico troppo corto viene riemesso', async () => {
    const prima = inviate.length;
    const r = await scheduler('2026-11-27T01:00:00Z'); // T-35: sollecito 4 ed escalation T-35
    const nuove = inviate.slice(prima);
    const sollecito = (p: { cliente: { email: string } }) => nuove.find(m => m.to === p.cliente.email && /^Promemoria: contratto | — ultimo promemoria, scelta entro il /.test(m.subject)); // LIVE: oggetto del template in servizio
    assert.deepEqual(giorniTermineNelTesto(sollecito(p1)!.html), ['2026-12-02']);
    assert.deepEqual(giorniTermineNelTesto(sollecito(p5)!.html), ['2026-12-11']); // storico: mai ricalcolato
    assert.equal(sollecito(p7), undefined, 'opt-out');
    assert.equal(sollecito(p8), undefined, 'termine da verificare: nessun sollecito con una data incerta');
    assert.ok(r.solleciti_skippati >= 2);

    // Il sollecito a p5 porta un link nuovo che copre tutto l'11/12; il vecchio resta com'era
    const l5 = await leggi(p5.id);
    assert.notEqual(l5.token_accesso_cliente, p5.token);
    assert.equal(tokenNelLink(sollecito(p5)!.html), l5.token_accesso_cliente);
    assert.equal(scadenzaToken(l5.token_accesso_cliente!), '2026-12-11T23:00:00.000Z');
    assert.equal(scadenzaToken(p5.token), '2026-12-11T00:00:00.000Z');
    assert.equal((jwt.decode(l5.token_accesso_cliente!) as any).contratto_eol_id, p5.id);
  });

  await t.test('riemissione mirata dal backoffice: stesso giorno, link valido fino a fine giornata; opt-out e incerti esclusi', async () => {
    adesso('2026-12-10T12:00:00Z');
    const prima = inviate.length;
    const r6 = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${p6.id}/reinvia-comunicazione`, { utente: backoffice.id, body: { canale: 'EMAIL' } });
    assert.equal(r6.status, 200, JSON.stringify(r6.body));
    const mail = inviate.slice(prima).find(m => m.to === p6.cliente.email)!;
    assert.deepEqual(giorniTermineNelTesto(mail.html), ['2026-12-11']);
    assert.equal(scadenzaToken(tokenNelLink(mail.html)!), '2026-12-11T23:00:00.000Z');

    const r7 = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${p7.id}/reinvia-comunicazione`, { utente: backoffice.id, body: {} });
    assert.equal(r7.status, 400);
    assert.match(r7.body.errori.join(), /opt-out/);
    const r8 = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${p8.id}/reinvia-comunicazione`, { utente: backoffice.id, body: {} });
    assert.equal(r8.status, 400);
    assert.match(r8.body.errori.join(), /da verificare/);
  });

  await t.test('link gia emessi: conservano la loro scadenza, firma e pratica restano verificate', async () => {
    const nuovo5 = (await leggi(p5.id)).token_accesso_cliente!;
    adesso('2026-12-10T12:00:00Z');
    assert.equal((await chiama('GET', '/api/cliente/pratica', { token: p5.token })).status, 200);
    adesso('2026-12-11T10:00:00Z');
    const vecchio = await chiama('GET', '/api/cliente/pratica', { token: p5.token });
    assert.equal(vecchio.status, 401);
    assert.equal(vecchio.body.codice, 'TOKEN_SCADUTO');
    const ok = await chiama('GET', '/api/cliente/pratica', { token: nuovo5 });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.contratto.numero_nsm, p5.contratto_nsm_id);
    assert.equal(ok.body.deadline_decisione, '2026-12-11');
    const manomesso = nuovo5.slice(0, -2) + (nuovo5.endsWith('AA') ? 'BB' : 'AA');
    assert.equal((await chiama('GET', '/api/cliente/pratica', { token: manomesso })).body.codice, 'TOKEN_NON_VALIDO');
    const altraFirma = jwt.sign({ contratto_eol_id: p5.id, cliente_id: p5.cliente_id, exp: T('2027-01-01T00:00:00Z') / 1000 }, 'altro-segreto');
    assert.equal((await chiama('GET', '/api/cliente/pratica', { token: altraFirma })).status, 401);
  });

  await t.test('nuovo invio: il 02/12 vale fino alle 23:59:59.999 di Roma, poi le scelte sono rifiutate', async () => {
    adesso('2026-12-02T22:59:59.999Z');
    const t1 = (await leggi(p1.id)).token_accesso_cliente!;
    const area = await chiama('GET', '/api/cliente/pratica', { token: t1 });
    assert.equal(area.body.deadline_decisione, '2026-12-02');
    assert.equal(area.body.termine_scelta.scaduto, false);
    assert.equal(area.body.termine_scelta.chiusura, '2026-12-02T23:00:00.000Z');
    const ok = await chiama('POST', '/api/cliente/decisione/contatto', { token: t1, body: contatto });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await leggi(p1.id)).stato, 'DECISIONE_CONTATTO');

    // p3: OTP chiesto alle 23:59:30, conferma alle 00:00:05 → rifiutata anche con il codice giusto
    adesso('2026-12-02T22:59:30.000Z');
    const t3 = (await leggi(p3.id)).token_accesso_cliente!;
    assert.equal((await chiama('POST', '/api/cliente/decisione/restituzione/inizia', { token: t3, body: { metodo: 'EMAIL' } })).status, 200);
    const codice = await ultimoOtp(p3.cliente.email);
    adesso('2026-12-02T23:00:05.000Z');
    const tardi = await chiama('POST', '/api/cliente/decisione/restituzione/conferma', { token: t3, body: { codice, metodo: 'EMAIL' } });
    assert.equal(tardi.status, 403);
    assert.equal(tardi.body.codice, 'TERMINE_SCELTA_SCADUTO');
    assert.equal(await prisma.decisione_Cliente.count({ where: { contratto_eol_id: p3.id } }), 0);

    adesso('2026-12-02T23:00:00.000Z');
    const t2 = (await leggi(p2.id)).token_accesso_cliente!;
    const area2 = await chiama('GET', '/api/cliente/pratica', { token: t2 });
    assert.equal(area2.status, 200, 'il link resta valido: serve anche per pagare');
    assert.equal(area2.body.termine_scelta.scaduto, true);
    for (const [path, body] of [
      ['/api/cliente/decisione/restituzione/inizia', { metodo: 'EMAIL' }],
      ['/api/cliente/decisione/contatto', contatto],
      ['/api/cliente/decisione/riacquisto/inizia', { choice: 'procedi' }],
    ] as const) {
      const r = await chiama('POST', path, { token: t2, body });
      assert.equal(r.status, 403, path);
      assert.equal(r.body.codice, 'TERMINE_SCELTA_SCADUTO');
      assert.match(r.body.errore, /02\/12\/2026/);
    }
    assert.equal(await prisma.decisione_Cliente.count({ where: { contratto_eol_id: p2.id } }), 0);
    const reinvio = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${p2.id}/reinvia-comunicazione`, { utente: backoffice.id, body: {} });
    assert.equal(reinvio.status, 400);
    assert.match(reinvio.body.errori.join(), /trascorso/);
  });

  await t.test('la soglia temporanea 20 frena il silenzio; con 30 non frena piu', async () => {
    let r = await scheduler('2026-12-03T01:00:00Z');
    // In attesa (l'escalation T-35 l'ha spostata li'), non in silenzio
    assert.equal((await leggi(p2.id)).stato, 'IN_ATTESA_DECISIONE');
    assert.equal(r.silenzio_marcati, 0);
    await imposta('timeline.deadline_decisione', '30');
    r = await scheduler('2026-12-03T01:00:00Z');
    assert.equal((await leggi(p2.id)).stato, 'SILENZIO_PERDITA_DEFINITIVA');
    assert.equal((await leggi(p3.id)).stato, 'SILENZIO_PERDITA_DEFINITIVA');
    assert.equal((await leggi(p1.id)).stato, 'DECISIONE_CONTATTO');
    assert.equal((await leggi(p9.id)).stato, 'DECISIONE_RIACQUISTO_IN_CORSO');
    await imposta('timeline.deadline_decisione', '20');
  });

  await t.test('il pagamento resta possibile dopo il termine per chi ha scelto il riacquisto', async () => {
    adesso('2026-12-08T10:00:00Z'); // dopo il termine (02/12), dentro la finestra T-26, prima del T-21
    const token = (await leggi(p9.id)).token_accesso_cliente!;
    const stato = await chiama('GET', '/api/cliente/decisione/riacquisto/stato', { token });
    assert.equal(stato.status, 200);
    assert.equal(stato.body.stato, 'PAGAMENTO_DISPONIBILE');
    // Il termine non ferma chi ha gia' scelto: la rotta risponde come prima
    // (lo stato DECISIONE_RIACQUISTO_IN_CORSO non riapre il flusso)
    const inizia = await chiama('POST', '/api/cliente/decisione/riacquisto/inizia', { token, body: { choice: 'procedi' } });
    assert.notEqual(inizia.body?.codice, 'TERMINE_SCELTA_SCADUTO');
    const bonifico = await chiama('POST', '/api/cliente/decisione/riacquisto/bonifico-dichiarato', { token });
    assert.equal(bonifico.status, 200, JSON.stringify(bonifico.body));
    assert.equal(await prisma.pagamento.count({ where: { contratto_eol_id: p9.id, stato: 'DICHIARATO' } }), 1);
  });

  await t.test('ultimo giorno per pagare (T-21, 11/12): il link resta valido fino a fine giornata, ora di Roma', async () => {
    // Pratica col nuovo T-30 (scelta chiusa il 02/12) e riacquisto gia' scelto,
    // con il link coniato dalla regola di prima: scadeva l'11/12 all'01:00.
    const p10 = await nuovaPratica({ stato: 'DECISIONE_RIACQUISTO_IN_CORSO', termine: { giorno: '2026-12-02', fonte: 'NUOVO_INVIO_T30' } });
    await prisma.decisione_Cliente.create({
      data: { contratto_eol_id: p10.id, opzione_scelta: 'RIACQUISTO', otp_verificato: true, otp_metodo: 'EMAIL' },
    });
    const vecchio = tokenStorico(p10);
    await prisma.contratto_EOL.update({ where: { id: p10.id }, data: { token_accesso_cliente: vecchio } });

    // Invito al pagamento (T-26): la data scritta e la durata del link coincidono
    adesso('2026-12-06T09:00:00Z');
    const prima = inviate.length;
    const r = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${p10.id}/invito-pagamento`, { utente: backoffice.id, body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const mail = inviate.slice(prima).find(m => m.to === p10.cliente.email)!;
    assert.ok(mail, 'invito al pagamento inviato');
    assert.match(mail.html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '), /Termine per il pagamento: 11\/12\/2026/);
    const link = tokenNelLink(mail.html)!;
    assert.notEqual(link, vecchio, 'il link troppo corto viene riemesso');
    assert.equal(scadenzaToken(link), '2026-12-11T23:00:00.000Z');
    const lp = await chiama('GET', `/api/backoffice/pratiche-dettaglio/${p10.id}/link-pagamento`, { utente: backoffice.id });
    assert.equal(lp.status, 200);
    assert.equal(lp.body.scade, '2026-12-11T23:00:00.000Z');
    assert.equal(tokenNelLink(lp.body.link), link, 'al telefono si detta lo stesso link della mail');

    // Il vecchio link conserva la sua scadenza: all'01:00 di Roma dell'11/12 e' chiuso
    adesso('2026-12-11T00:00:00.000Z');
    assert.equal((await chiama('GET', '/api/cliente/decisione/riacquisto/stato', { token: vecchio })).status, 401);

    // Il nuovo funziona per tutto l'11/12, fino alle 23:59:59.999 di Roma
    adesso('2026-12-11T22:59:59.999Z');
    const stato = await chiama('GET', '/api/cliente/decisione/riacquisto/stato', { token: link });
    assert.equal(stato.status, 200);
    assert.equal(stato.body.stato, 'PAGAMENTO_DISPONIBILE');
    const bonifico = await chiama('POST', '/api/cliente/decisione/riacquisto/bonifico-dichiarato', { token: link });
    assert.equal(bonifico.status, 200, JSON.stringify(bonifico.body));

    // Mezzanotte di Roma: il termine per pagare e' passato, il link non apre piu'
    adesso('2026-12-11T23:00:00.000Z');
    assert.equal((await chiama('GET', '/api/cliente/decisione/riacquisto/stato', { token: link })).status, 401);
  });

  await t.test('storico 11/12: scelta accettata fino a fine giornata, poi rifiutata; silenzio solo il 12/12', async () => {
    const t5 = (await leggi(p5.id)).token_accesso_cliente!;
    const t6 = (await leggi(p6.id)).token_accesso_cliente!;
    adesso('2026-12-11T22:59:59.999Z');
    assert.equal((await chiama('POST', '/api/cliente/decisione/contatto', { token: t5, body: contatto })).status, 200);
    adesso('2026-12-11T23:00:00.000Z');
    // Il link riemesso finisce proprio con il giorno di scelta: alla chiusura
    // e' scaduto anche lui.
    const r6 = await chiama('POST', '/api/cliente/decisione/contatto', { token: t6, body: contatto });
    assert.equal(r6.status, 401);
    assert.equal(r6.body.codice, 'TOKEN_SCADUTO');
    // Anche con un link che durasse di piu' (es. per un pagamento) la scelta
    // resta chiusa: il controllo del termine e' indipendente dal link.
    const lungo = jwt.sign({ contratto_eol_id: p6.id, cliente_id: p6.cliente_id, exp: T('2026-12-20T00:00:00Z') / 1000 }, process.env.JWT_SECRET!);
    const r6b = await chiama('POST', '/api/cliente/decisione/contatto', { token: lungo, body: contatto });
    assert.equal(r6b.status, 403);
    assert.equal(r6b.body.codice, 'TERMINE_SCELTA_SCADUTO');
    assert.match(r6b.body.errore, /11\/12\/2026/);

    const prima = inviate.length;
    await scheduler('2026-12-12T01:00:00Z');
    assert.equal((await leggi(p6.id)).stato, 'SILENZIO_PERDITA_DEFINITIVA');
    assert.equal((await leggi(p5.id)).stato, 'DECISIONE_CONTATTO');
    assert.notEqual((await leggi(p8.id)).stato, 'SILENZIO_PERDITA_DEFINITIVA', 'da verificare: nessun silenzio');
    const avviso = inviate.slice(prima).find(m => m.to === backoffice.email && m.subject.includes(p6.contratto_nsm_id))!;
    assert.match(avviso.html, /11\/12\/2026/);
    const audit = await prisma.audit_Event.findFirstOrThrow({ where: { contratto_eol_id: p6.id, azione: 'SILENZIO_DEFINITO' } });
    assert.match(audit.dati_json ?? JSON.stringify(audit), /2026-12-11/);
  });

  await t.test('termine incerto: emerge al backoffice, si conferma solo con i permessi giusti, poi lo scheduler procede', async () => {
    adesso('2026-12-12T09:00:00Z');
    const det = await chiama('GET', `/api/backoffice/pratiche-dettaglio/${p8.id}`, { utente: backoffice.id });
    assert.equal(det.body.termine_scelta.da_verificare, true);
    assert.equal(det.body.termine_scelta.fonte, 'DA_VERIFICARE');

    const body = { giorno: '2026-12-11', motivazione: 'PEC del 20/09/2026: Termine per la scelta 11/12/2026' };
    assert.equal((await chiama('POST', `/api/backoffice/pratiche-dettaglio/${p8.id}/termine-scelta`, { utente: agente.id, body })).status, 403);
    assert.equal((await chiama('POST', `/api/backoffice/pratiche-dettaglio/${p1.id}/termine-scelta`, { utente: backoffice.id, body })).status, 409, 'T-30 di sistema');
    const mai = await nuovaPratica();
    assert.equal((await chiama('POST', `/api/backoffice/pratiche-dettaglio/${mai.id}/termine-scelta`, { utente: backoffice.id, body })).status, 409, 'mai comunicata');
    await prisma.contratto_EOL.update({ where: { id: mai.id }, data: { stato: 'FLEX_ATTIVO' } });
    assert.equal((await chiama('POST', `/api/backoffice/pratiche-dettaglio/${p8.id}/termine-scelta`, { utente: backoffice.id, body: { giorno: '11/12/2026', motivazione: 'formato sbagliato' } })).status, 400);
    const ok = await chiama('POST', `/api/backoffice/pratiche-dettaglio/${p8.id}/termine-scelta`, { utente: backoffice.id, body });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const l8 = await leggi(p8.id);
    assert.equal(l8.termine_scelta_fonte, 'VERIFICATO_BACKOFFICE');
    assert.ok(await prisma.audit_Event.findFirst({ where: { contratto_eol_id: p8.id, azione: 'TERMINE_SCELTA_VERIFICATO' } }));
    assert.deepEqual((await chiama('GET', '/api/backoffice/dashboard/termini-da-verificare', { utente: backoffice.id })).body.ids, []);

    await scheduler('2026-12-13T01:00:00Z');
    assert.equal((await leggi(p8.id)).stato, 'SILENZIO_PERDITA_DEFINITIVA');
  });

  await t.test('cambio dell\'ora: 28/03/2027 chiude alle 22:00 UTC, 31/10/2027 alle 23:00 UTC', async () => {
    adesso('2027-02-15T09:00:00Z');
    const casi = [
      { scadenza: '2027-04-27T00:00:00Z', giorno: '2027-03-28', it: '28/03/2027', chiusura: '2027-03-28T22:00:00.000Z' },
      { scadenza: '2027-11-30T00:00:00Z', giorno: '2027-10-31', it: '31/10/2027', chiusura: '2027-10-31T23:00:00.000Z' },
    ];
    for (const c of casi) {
      adesso('2027-02-15T09:00:00Z');
      const [dentro, fuori] = [await nuovaPratica({ scadenza: new Date(c.scadenza) }), await nuovaPratica({ scadenza: new Date(c.scadenza) })];
      const prima = inviate.length;
      for (const p of [dentro, fuori]) assert.equal((await inviaComunicazioneIniziale(p.id)).success, true);
      // Il giorno comunicato, letto dall'HTML inviato come fa la ricostruzione storica
      for (const m of inviate.slice(prima)) {
        assert.ok(m.html.includes(c.it), c.it);
        assert.deepEqual(giorniTermineNelTesto(m.html), [c.giorno]);
      }
      assert.equal((await leggi(dentro.id)).termine_scelta_giorno, c.giorno);

      adesso(new Date(T(c.chiusura) - 1).toISOString());
      const td = (await leggi(dentro.id)).token_accesso_cliente!;
      assert.equal((await chiama('GET', '/api/cliente/pratica', { token: td })).body.termine_scelta.chiusura, c.chiusura);
      assert.equal((await chiama('POST', '/api/cliente/decisione/contatto', { token: td, body: contatto })).status, 200, c.giorno);
      adesso(c.chiusura);
      const tf = (await leggi(fuori.id)).token_accesso_cliente!;
      assert.equal((await chiama('POST', '/api/cliente/decisione/contatto', { token: tf, body: contatto })).status, 403, c.giorno);
    }
  });

  await t.test('scelta e scheduler in sovrapposizione: vince chi prende per primo la riga, mai entrambi', async () => {
    await imposta('timeline.deadline_decisione', '20');
    const termine = { giorno: '2026-12-11', fonte: 'COMUNICAZIONE_STORICA' };
    const p14 = await nuovaPratica({ stato: 'IN_ATTESA_DECISIONE', termine });
    const p15 = await nuovaPratica({ stato: 'IN_ATTESA_DECISIONE', termine });
    for (const p of [p14, p15]) await comunicazioneStorica(p, 'COMUNICAZIONE_INIZIALE', 'EMAIL', rendi('comunicazione_iniziale', '11/12/2026'));

    // a) La scelta prende il lucchetto alle 23:59:59.9 e lo tiene; lo scheduler
    //    parte alle 02:00 e prova a marcare il silenzio mentre la scelta e' aperta.
    adesso('2026-12-11T22:59:59.900Z');
    let sblocca!: () => void;
    const cancello = new Promise<void>(r => { sblocca = r; });
    const scelta = termini.registraSceltaEntroTermine(p14.id, {}, async tx => {
      await tx.decisione_Cliente.create({ data: { contratto_eol_id: p14.id, opzione_scelta: 'CONTATTO', otp_verificato: false } });
      await cancello;
      await tx.contratto_EOL.update({ where: { id: p14.id }, data: { stato: 'DECISIONE_CONTATTO' } });
    });
    const giro = runScheduler(new Date('2026-12-12T01:00:00Z'));
    // Si aspetta che l'UPDATE del silenzio sia davvero in coda sul lucchetto
    for (let i = 0; i < 200; i++) {
      const [riga] = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_locks WHERE NOT granted`;
      if ((riga?.n ?? 0n) > 0n) break;
      await new Promise(r => setTimeout(r, 25));
    }
    sblocca();
    const [, report] = await Promise.all([scelta, giro]);
    assert.equal((await leggi(p14.id)).stato, 'DECISIONE_CONTATTO');
    assert.equal(report.silenzio_evitati_scelta_arrivata, 1);
    assert.equal(await prisma.audit_Event.count({ where: { contratto_eol_id: p14.id, azione: 'SILENZIO_DEFINITO' } }), 0);
    // p15 e' stata marcata in quello stesso giro (nessuna scelta)
    assert.equal((await leggi(p15.id)).stato, 'SILENZIO_PERDITA_DEFINITIVA');

    // b) Ordine inverso: silenzio gia' scritto, la scelta (anche "in tempo") viene rifiutata
    const p16 = await nuovaPratica({ stato: 'IN_ATTESA_DECISIONE', termine });
    await comunicazioneStorica(p16, 'COMUNICAZIONE_INIZIALE', 'EMAIL', rendi('comunicazione_iniziale', '11/12/2026'));
    assert.equal(await termini.marcaSilenzioSeAncoraSenzaScelta(p16.id, termine.giorno), true);
    adesso('2026-12-11T22:00:00Z');
    await assert.rejects(
      termini.registraSceltaEntroTermine(p16.id, {}, async tx => {
        await tx.decisione_Cliente.create({ data: { contratto_eol_id: p16.id, opzione_scelta: 'CONTATTO' } });
      }),
      (e: any) => e.codice === 'PRATICA_IN_SILENZIO',
    );
    assert.equal(await prisma.decisione_Cliente.count({ where: { contratto_eol_id: p16.id } }), 0);
    // E una pratica con scelta non viene mai marcata
    assert.equal(await termini.marcaSilenzioSeAncoraSenzaScelta(p14.id, termine.giorno), false);
  });
});
