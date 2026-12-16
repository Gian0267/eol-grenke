import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { isolaDaServiziEsterni, verificaIsolamento } from './isolamento-test.js';

// Sprint 1B — inviti automatici al pagamento del riacquisto, su PostgreSQL
// locale con provider email finti. Nessun dato reale, nessun invio: SMTP
// sostituito da un raccoglitore in memoria, Resend e PEC Aruba bloccati.
//
// Lo scheduler elabora TUTTE le pratiche del database: serve un database
// dedicato a questa suite, che nessun'altra suite tocca.
const database = process.env.EOL_INVITI_TEST_DB_URL;

const T = (iso: string) => Date.parse(iso);
// Scadenza 01/01/2027: ultimo giorno per pagare = 11/12/2026 (T-21), che in
// ora di Roma finisce alle 2026-12-11T23:00:00Z. Primo invito dal T-26
// (06/12), promemoria dal T-23 (09/12).
const SCAD = new Date('2027-01-01T00:00:00Z');
const CHIUSURA_PAGAMENTO = '2026-12-11T23:00:00.000Z';

test('inviti al pagamento: termine, pagamenti in corso e link alla pratica', { skip: !database }, async t => {
  const url = new URL(database!);
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/eol_inviti_test');
  assert.equal(url.search, '');
  isolaDaServiziEsterni(url.href, {
    NODE_ENV: 'test',
    JWT_SECRET: 'jwt_fixture_inviti',
    FRONTEND_URL: 'https://eol.example.test',
  });

  const provider = await import('../src/providers/notification/email.provider.js');
  const inviate: { to: string; subject: string; html: string }[] = [];
  // Ogni chiamata al provider; `inviate` tiene solo quelle accettate
  const tentativi: { to: string; subject: string }[] = [];
  // Come risponde il provider finto, per destinatario (di base: accetta)
  const comportamento = new Map<string, 'rifiuta' | 'lancia' | 'incerto'>();
  provider.SmtpEmailProvider.prototype.send = async function (to: string, subject: string, html: string) {
    tentativi.push({ to, subject });
    const c = comportamento.get(to);
    if (c === 'lancia') throw new Error('ECONNRESET smtp.fixture.test:587 (eccezione grezza simulata)');
    if (c === 'rifiuta') return { success: false, error: '550 5.1.1 rifiuto grezzo simulato', esitoIncerto: false };
    if (c === 'incerto') return { success: false, error: 'Connection closed unexpectedly (simulato)', esitoIncerto: true };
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
  const { runScheduler, inviaRichiestaPagamento } = await import('../src/services/scheduler.service.js');
  const { anteprimaScheduler } = await import('../src/services/anteprima-scheduler.service.js');

  // «Prossimi invii» si interroga dalla rotta vera della dashboard
  const { default: express } = await import('express');
  const dashboardRoutes = (await import('../src/routes/backoffice-dashboard.routes.js')).default;
  const app = express();
  app.use('/api/backoffice/dashboard', dashboardRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await prisma.$disconnect();
  });

  // L'orologio dell'applicazione: solo Date, i timer restano veri.
  t.mock.timers.enable({ apis: ['Date'], now: T('2026-12-01T09:00:00Z') });
  const adesso = (iso: string) => t.mock.timers.setTime(T(iso));

  const imposta = async (chiave: string, valore: string) => {
    await prisma.impostazione.upsert({
      where: { chiave },
      create: { chiave, valore, tipo: 'NUMERO', categoria: 'TIMELINE', label: chiave, descrizione: 'Fixture', valore_default: valore },
      update: { valore },
    });
    config.invalidateCache();
  };
  for (const [k, v] of Object.entries({
    'timeline.pagamento_riacquisto': '26',
    'timeline.invito_pagamento_promemoria': '23',
    'timeline.termine_accredito_bonifico': '21',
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
  /** Pratica sintetica che ha scelto il riacquisto dall'area cliente. */
  const nuovaPratica = async (o: { invitoGiaInviato?: boolean; pagamento?: { stato: string; metodo: string } } = {}) => {
    const ref = `${++seq}-${randomUUID().slice(0, 8)}`;
    const p = await prisma.contratto_EOL.create({
      data: {
        ambiente: 'LIVE',
        contratto_nsm_id: `NSM-I-${ref}`,
        contratto_grenke_id: `G-I-${ref}`,
        cliente: {
          create: {
            ambiente: 'LIVE', ragione_sociale: `Cliente sintetico ${ref}`, email: `inv${seq}@example.test`,
            pec: `inv${seq}@pec.example.test`, piva: `P${ref}`,
          },
        },
        data_stipula: new Date('2024-01-01T00:00:00Z'),
        data_scadenza: SCAD,
        canone_mensile: 30, numero_mesi: 36, monte_canoni: 1080, beni_json: '[]',
        pricing_riacquisto: 100, pricing_grenke: 50, margine_lordo: 50, valore_gift_card: 0,
        stato: 'DECISIONE_RIACQUISTO_IN_CORSO', origine: 'Fixture', data_importazione: new Date(),
        stato_riconciliazione: 'RICONCILIATO_AUTO', agente_assegnato: { connect: { id: agente.id } },
        termine_scelta_giorno: '2026-12-02', termine_scelta_fonte: 'NUOVO_INVIO_T30',
      },
      include: { cliente: true },
    });
    await prisma.decisione_Cliente.create({
      data: { contratto_eol_id: p.id, opzione_scelta: 'RIACQUISTO', otp_verificato: true, otp_metodo: 'EMAIL' },
    });
    if (o.invitoGiaInviato) {
      await prisma.comunicazione.create({
        data: {
          contratto_eol_id: p.id, tipo: 'INVITO_PAGAMENTO', canale: 'EMAIL', destinatario: p.cliente.email,
          oggetto: 'Invito precedente', corpo_html: '<p>fixture</p>',
          data_invio: new Date('2026-12-06T08:00:00Z'), esito_invio: 'INVIATO',
        },
      });
    }
    if (o.pagamento) {
      await prisma.pagamento.create({
        data: {
          contratto_eol_id: p.id, importo_netto: 100, importo_iva: 22, importo_totale: 122,
          metodo: o.pagamento.metodo, stato: o.pagamento.stato, natura_giuridica: 'AZIENDA',
          data_completato: o.pagamento.stato === 'COMPLETATO' ? new Date('2026-12-05T10:00:00Z') : null,
        },
      });
    }
    return p;
  };

  // Ogni scenario lavora sulle sue pratiche: finito lo scenario le si toglie
  // dal giro dello scheduler, cosi' lo scenario dopo non le rielabora.
  const inGioco: string[] = [];
  type Pratica = Awaited<ReturnType<typeof nuovaPratica>>;
  const nuove = async <P extends Promise<Pratica>[]>(...ps: P): Promise<{ [K in keyof P]: Pratica }> => {
    const create = await Promise.all(ps) as { [K in keyof P]: Pratica };
    inGioco.push(...create.map(p => p.id));
    return create;
  };
  const chiudiScenario = async () => {
    await prisma.contratto_EOL.updateMany({ where: { id: { in: inGioco.splice(0) } }, data: { stato: 'CHIUSA' } });
  };

  const scheduler = async (iso: string, riferimento = iso) => {
    inviate.length = 0;
    tentativi.length = 0;
    adesso(iso);
    return runScheduler(new Date(riferimento));
  };
  const mailA = (email: string) => inviate.filter(m => m.to === email);
  const unicaMailA = (email: string) => {
    const tutte = mailA(email);
    assert.equal(tutte.length, 1, 'una sola mail');
    return tutte[0]!;
  };
  const comunicazioni = (id: string) =>
    prisma.comunicazione.findMany({ where: { contratto_eol_id: id, tipo: { startsWith: 'INVITO_PAGAMENTO' } }, orderBy: { data_invio: 'asc' } });

  /** Il link nella mail deve portare alla pratica, mai alla homepage. */
  const verificaLink = (html: string, praticaId: string) => {
    const m = /href="https:\/\/eol\.example\.test\/pratica\/([A-Za-z0-9_\-.]+)\/riacquisto"/.exec(html);
    assert.ok(m?.[1], 'link alla pratica /pratica/<token>/riacquisto');
    assert.doesNotMatch(html, /href="https:\/\/eol\.example\.test\/?"/, 'nessun link alla homepage');
    const payload = jwt.verify(m[1], 'jwt_fixture_inviti') as unknown as { contratto_eol_id: string; exp: number };
    assert.equal(payload.contratto_eol_id, praticaId);
    assert.equal(new Date(payload.exp * 1000).toISOString(), CHIUSURA_PAGAMENTO);
    assert.match(html, /11\/12\/2026/, 'termine per pagare scritto nella mail');
  };

  await t.test('invito valido al T-26, poi promemoria al T-23 con lo stesso controllo', async () => {
    const [p] = await nuove(nuovaPratica());
    const r1 = await scheduler('2026-12-06T09:00:00Z');
    assert.equal(r1.inviti_pagamento_inviati, 1);
    assert.equal(r1.inviti_pagamento_saltati, 0);
    assert.equal(r1.inviti_pagamento_senza_link, 0);
    const invito = unicaMailA(p.cliente.email);
    assert.match(invito.subject, /Procedi con il pagamento/);
    verificaLink(invito.html, p.id);
    assert.deepEqual((await comunicazioni(p.id)).map(c => c.tipo), ['INVITO_PAGAMENTO']);

    // Il giorno dopo (T-25) non parte nulla: il promemoria aspetta il T-23
    const r2 = await scheduler('2026-12-07T09:00:00Z');
    assert.equal(r2.inviti_pagamento_inviati, 0);
    assert.equal(mailA(p.cliente.email).length, 0);

    const r3 = await scheduler('2026-12-09T09:00:00Z');
    assert.equal(r3.inviti_pagamento_inviati, 1);
    const prom = unicaMailA(p.cliente.email);
    assert.match(prom.subject, /^Promemoria: pagamento riacquisto/);
    verificaLink(prom.html, p.id);
    assert.deepEqual((await comunicazioni(p.id)).map(c => c.tipo), ['INVITO_PAGAMENTO', 'INVITO_PAGAMENTO_PROMEMORIA']);

    // Promemoria gia' inviato: nessun altro invio
    const r4 = await scheduler('2026-12-10T09:00:00Z');
    assert.equal(r4.inviti_pagamento_inviati, 0);
    assert.equal(mailA(p.cliente.email).length, 0);
    await chiudiScenario();
  });

  await t.test("l'ultimo giorno utile e' incluso fino all'ultimo millisecondo (ora di Roma)", async () => {
    const [invito, promemoria] = await nuove(nuovaPratica(), nuovaPratica({ invitoGiaInviato: true }));
    const r = await scheduler('2026-12-11T22:59:59.999Z'); // 23:59:59.999 dell'11/12 a Roma
    assert.equal(r.inviti_pagamento_inviati, 2);
    assert.equal(r.inviti_pagamento_saltati, 0);
    const mi = unicaMailA(invito.cliente.email);
    assert.match(mi.subject, /Procedi con il pagamento/);
    verificaLink(mi.html, invito.id);
    const mp = unicaMailA(promemoria.cliente.email);
    assert.match(mp.subject, /^Promemoria/);
    verificaLink(mp.html, promemoria.id);
    await chiudiScenario();
  });

  await t.test('dalla mezzanotte successiva (Roma) niente invito ne promemoria', async () => {
    const [invito, promemoria] = await nuove(nuovaPratica(), nuovaPratica({ invitoGiaInviato: true }));
    const r = await scheduler(CHIUSURA_PAGAMENTO); // 00:00 del 12/12 a Roma
    assert.equal(r.inviti_pagamento_inviati, 0);
    assert.equal(r.inviti_pagamento_saltati, 2);
    assert.equal(r.inviti_pagamento_senza_link, 0);
    assert.equal(inviate.length, 0);
    assert.deepEqual((await comunicazioni(invito.id)).map(c => c.tipo), []);
    assert.deepEqual((await comunicazioni(promemoria.id)).map(c => c.tipo), ['INVITO_PAGAMENTO']);
    await chiudiScenario();
  });

  await t.test('bonifico dichiarato in attesa di verifica: niente invito ne promemoria', async () => {
    const bonifico = { stato: 'DICHIARATO', metodo: 'BONIFICO' };
    const [invito, promemoria, fallito] = await nuove(
      nuovaPratica({ pagamento: bonifico }),
      nuovaPratica({ invitoGiaInviato: true, pagamento: bonifico }),
      // Controprova: una carta rifiutata non e' un pagamento in corso
      nuovaPratica({ pagamento: { stato: 'FALLITO', metodo: 'STRIPE' } }),
    );
    const r = await scheduler('2026-12-09T09:00:00Z');
    assert.equal(r.inviti_pagamento_saltati, 2);
    assert.equal(r.inviti_pagamento_inviati, 1);
    assert.equal(mailA(invito.cliente.email).length, 0);
    assert.equal(mailA(promemoria.cliente.email).length, 0);
    assert.equal(mailA(fallito.cliente.email).length, 1);
    assert.deepEqual((await comunicazioni(invito.id)).map(c => c.tipo), []);
    assert.deepEqual((await comunicazioni(promemoria.id)).map(c => c.tipo), ['INVITO_PAGAMENTO']);
    await chiudiScenario();
  });

  await t.test('pagamento completato: niente invito ne promemoria', async () => {
    const completato = { stato: 'COMPLETATO', metodo: 'STRIPE' };
    const [invito, promemoria] = await nuove(
      nuovaPratica({ pagamento: completato }),
      nuovaPratica({ invitoGiaInviato: true, pagamento: { stato: 'COMPLETATO', metodo: 'BONIFICO' } }),
    );
    const r = await scheduler('2026-12-09T09:00:00Z');
    assert.equal(r.inviti_pagamento_saltati, 2);
    assert.equal(r.inviti_pagamento_inviati, 0);
    assert.equal(inviate.length, 0);
    assert.deepEqual((await comunicazioni(invito.id)).map(c => c.tipo), []);
    assert.deepEqual((await comunicazioni(promemoria.id)).map(c => c.tipo), ['INVITO_PAGAMENTO']);
    await chiudiScenario();
  });

  await t.test('senza un link valido non parte nulla verso il cliente e il backoffice viene avvisato una volta', async () => {
    // Giro di recupero: data di riferimento dentro il termine (10/12), ma
    // l'orologio vero e' gia' oltre la fine del link (12/12): il link non
    // si puo' emettere. Prima si mandava un pulsante verso la homepage.
    const [p] = await nuove(nuovaPratica());
    const r1 = await scheduler('2026-12-12T08:00:00Z', '2026-12-10T09:00:00Z');
    assert.equal(r1.inviti_pagamento_inviati, 0);
    assert.equal(r1.inviti_pagamento_saltati, 0);
    assert.equal(r1.inviti_pagamento_senza_link, 1);
    assert.equal(r1.errori.length, 0);
    assert.equal(mailA(p.cliente.email).length, 0, 'nessuna mail al cliente');
    assert.ok(inviate.every(m => !/\/pratica\//.test(m.html) || m.to === backoffice.email));
    assert.deepEqual((await comunicazioni(p.id)).map(c => c.tipo), []);
    const pratica = await prisma.contratto_EOL.findUniqueOrThrow({ where: { id: p.id } });
    assert.equal(pratica.token_accesso_cliente, null, 'nessun token coniato');

    const segnalazioni = mailA(backoffice.email).filter(m => m.subject.startsWith('[PAGAMENTO] Invito non inviato'));
    assert.equal(segnalazioni.length, 1);
    assert.ok(segnalazioni[0]!.subject.includes(p.contratto_nsm_id));
    assert.match(segnalazioni[0]!.html, /nessun link valido alla pratica/);
    assert.doesNotMatch(segnalazioni[0]!.html, /eol\.example\.test/);
    const audit = await prisma.audit_Event.findMany({ where: { contratto_eol_id: p.id, azione: 'INVITO_PAGAMENTO_BLOCCATO' } });
    assert.equal(audit.length, 1);

    // Il giro dopo conta ancora la pratica, ma non ripete la segnalazione
    const r2 = await scheduler('2026-12-12T09:00:00Z', '2026-12-10T10:00:00Z');
    assert.equal(r2.inviti_pagamento_senza_link, 1);
    assert.equal(mailA(backoffice.email).filter(m => m.subject.startsWith('[PAGAMENTO]')).length, 0);
    assert.equal(mailA(p.cliente.email).length, 0);
    assert.equal(await prisma.audit_Event.count({ where: { contratto_eol_id: p.id, azione: 'INVITO_PAGAMENTO_BLOCCATO' } }), 1);

    // Anche l'invio manuale dal backoffice si ferma prima della mail
    inviate.length = 0;
    const manuale = await inviaRichiestaPagamento(p.id, { operatoreId: backoffice.id });
    assert.equal(manuale.ok, false);
    assert.equal(inviate.length, 0);
    await chiudiScenario();
  });

  await t.test('esito del provider: rifiuto riprovato, esito incerto ed ERRORE storico sospesi, promemoria solo dopo un invito accettato', async () => {
    // A: invito e promemoria accettati.
    // R: primo invito RIFIUTATO (documentato), riprovato come primo invito.
    // I: primo invito INCERTO (eccezione): sospesi reinvio e promemoria, anche
    //    al T-23, finche' il backoffice non lo manda a mano.
    // H: primo invito in ERRORE storico, senza causa: da verificare.
    // P: promemoria rifiutato, riprovato. Q: promemoria incerto, sospeso.
    const [A, R1, I, H, P, Q] = await nuove(nuovaPratica(), nuovaPratica(), nuovaPratica(), nuovaPratica(), nuovaPratica(), nuovaPratica());
    await prisma.comunicazione.create({
      data: {
        contratto_eol_id: H.id, tipo: 'INVITO_PAGAMENTO', canale: 'EMAIL', destinatario: H.cliente.email,
        oggetto: 'Invito di prima del Sprint 2A', corpo_html: '<p>fixture</p>',
        data_invio: new Date('2026-12-05T02:00:00Z'), esito_invio: 'ERRORE',
      },
    });
    const tutte = [A, R1, I, H, P, Q];
    const nome = (id: string) => 'A R I H P Q'.split(' ')[tutte.findIndex(p => p.id === id)]!;
    const nomi = (ids: Iterable<string>) => [...ids].map(nome).sort();
    const perEmail = (email: string) => tutte.find(p => p.cliente.email === email)!.id;
    const esiti = async (id: string) => (await comunicazioni(id)).map(c => `${c.tipo === 'INVITO_PAGAMENTO' ? 'invito' : 'promemoria'} ${c.esito_invio}`);
    const oggetto = (email: string) => {
      const m = unicaMailA(email);
      return /^Promemoria/.test(m.subject) ? 'promemoria' : /Procedi con il pagamento/.test(m.subject) ? 'invito' : m.subject;
    };

    /**
     * La stessa notte vista da anteprima, «Prossimi invii» e giro vero: devono
     * dire la stessa cosa. Restituisce cio' che e' partito, per nome.
     */
    const notte = async (iso: string) => {
      adesso(iso);
      const a = await anteprimaScheduler(new Date(iso));
      const sospeseAnteprima = new Map(a.saltate
        .filter(x => (x.azione === 'INVITO_PAGAMENTO' || x.azione === 'PROMEMORIA_PAGAMENTO')
          // Le sospensioni; non il termine trascorso o il pagamento gia' fatto
          && /^(Primo invito al pagamento|Promemoria di pagamento) /.test(x.motivo))
        .map(x => [x.id, `${x.azione === 'INVITO_PAGAMENTO' ? 'INVITO' : 'PROMEMORIA'} ${x.motivo}`]));
      const r = await fetch(`${base}/api/backoffice/dashboard/prossimi-invii`, { headers: { 'x-user-id': backoffice.id } });
      assert.equal(r.status, 200);
      const voce = ((await r.json()) as { invii: { tipo: string; totale_attesa: number; sospese?: { id: string; invio: string; motivo: string }[] }[] })
        .invii.find(v => v.tipo === 'INVITO_PAGAMENTO');
      const sospeseDashboard = new Map((voce?.sospese ?? []).map(x => [x.id, `${x.invio} ${x.motivo}`]));
      // Stesse pratiche sospese, con lo stesso motivo; stessi primi inviti da fare
      assert.deepEqual(sospeseDashboard, sospeseAnteprima, 'anteprima e «Prossimi invii» concordano sulle sospese');
      assert.equal(voce?.totale_attesa ?? 0, a.inviti_pagamento.length, 'anteprima e «Prossimi invii» concordano sui primi inviti');

      const report = await scheduler(iso);
      // Il giro vero tenta esattamente cio' che l'anteprima prevedeva
      assert.deepEqual(nomi(tentativi.filter(m => /^Riacquisto|^Promemoria/.test(m.subject)).map(m => perEmail(m.to))),
        nomi([...a.inviti_pagamento, ...a.promemoria_pagamento].map(x => x.id)));
      assert.equal(report.inviti_pagamento_sospesi_esito_incerto + report.inviti_pagamento_da_verificare, sospeseAnteprima.size);
      assert.equal(report.errori.length, 0);
      return {
        inviti: nomi(a.inviti_pagamento.map(x => x.id)),
        promemoria: nomi(a.promemoria_pagamento.map(x => x.id)),
        sospese: Object.fromEntries([...sospeseAnteprima].map(([id, m]) => [nome(id), m])),
        conti: {
          inviati: report.inviti_pagamento_inviati, rifiutati: report.inviti_pagamento_rifiutati,
          incerti: report.inviti_pagamento_esito_incerto,
          sospesi_incerto: report.inviti_pagamento_sospesi_esito_incerto, da_verificare: report.inviti_pagamento_da_verificare,
        },
      };
    };

    // ─── 06/12 (T-26): primi inviti ───
    comportamento.set(R1.cliente.email, 'rifiuta');
    comportamento.set(I.cliente.email, 'lancia');
    const n1 = await notte('2026-12-06T09:00:00Z');
    assert.deepEqual(n1.inviti, ['A', 'I', 'P', 'Q', 'R']);
    assert.deepEqual(Object.keys(n1.sospese), ['H']);
    assert.match(n1.sospese.H!, /^INVITO Primo invito al pagamento in errore il 05\/12\/2026, senza causa registrata/);
    assert.deepEqual(n1.conti, { inviati: 3, rifiutati: 1, incerti: 1, sospesi_incerto: 0, da_verificare: 1 });
    assert.deepEqual(await esiti(R1.id), ['invito RIFIUTATO']);
    assert.deepEqual(await esiti(I.id), ['invito INCERTO']);
    assert.deepEqual(await esiti(H.id), ['invito ERRORE'], 'nessun nuovo invio a H');
    for (const p of [R1, I]) {
      const audit = await prisma.audit_Event.findMany({ where: { contratto_eol_id: p.id } });
      assert.ok(audit.every(e => !/ECONNRESET|grezz|smtp\.fixture/.test(e.dati_json)), 'nessun errore grezzo nell\'audit');
    }
    const auditInvio = async (id: string) => JSON.parse((await prisma.audit_Event.findFirstOrThrow({
      where: { contratto_eol_id: id, azione: 'INVITO_PAGAMENTO_INVIATO' }, orderBy: { timestamp: 'desc' },
    })).dati_json) as { esito: string; causa?: string };
    assert.deepEqual(await auditInvio(R1.id).then(({ esito, causa }) => ({ esito, causa })), { esito: 'RIFIUTATO', causa: 'RIFIUTO_PROVIDER' });
    assert.deepEqual(await auditInvio(I.id).then(({ esito, causa }) => ({ esito, causa })), { esito: 'INCERTO', causa: 'ECCEZIONE_PROVIDER' });

    // ─── 07/12 (T-25): il rifiuto documentato si riprova come primo invito; I sospesa ───
    comportamento.clear();
    const n2 = await notte('2026-12-07T09:00:00Z');
    assert.deepEqual(n2, {
      inviti: ['R'], promemoria: [],
      sospese: { H: n1.sospese.H, I: n2.sospese.I },
      conti: { inviati: 1, rifiutati: 0, incerti: 0, sospesi_incerto: 1, da_verificare: 1 },
    });
    assert.match(n2.sospese.I!, /^INVITO Primo invito al pagamento con esito incerto il 06\/12\/2026: .*Sospesi reinvio e promemoria/);
    assert.equal(oggetto(R1.cliente.email), 'invito', 'di nuovo il primo invito, non il promemoria');

    // ─── 09/12 (T-23): promemoria solo a chi ha un primo invito accettato ───
    comportamento.set(P.cliente.email, 'rifiuta');
    comportamento.set(Q.cliente.email, 'lancia');
    const n3 = await notte('2026-12-09T09:00:00Z');
    assert.deepEqual(n3, {
      inviti: [], promemoria: ['A', 'P', 'Q', 'R'],
      sospese: { H: n1.sospese.H, I: n2.sospese.I },
      conti: { inviati: 2, rifiutati: 1, incerti: 1, sospesi_incerto: 1, da_verificare: 1 },
    });
    assert.equal(mailA(I.cliente.email).length, 0, 'I: niente promemoria con un primo invito incerto');
    assert.equal(mailA(H.cliente.email).length, 0, 'H: niente promemoria con un ERRORE storico');
    assert.equal(oggetto(A.cliente.email), 'promemoria');

    // ─── 10/12: il backoffice sente I e manda la richiesta a mano (accettata) ───
    comportamento.clear();
    adesso('2026-12-10T08:00:00Z');
    assert.deepEqual(await inviaRichiestaPagamento(I.id, { operatoreId: backoffice.id }), { ok: true, ambiente: 'LIVE', link_riemesso: false });
    // Notte del 10/12: P riprova il promemoria rifiutato; Q (promemoria
    // incerto) sospesa; I ha il primo invito accettato oggi, promemoria domani
    const n4 = await notte('2026-12-10T09:00:00Z');
    assert.deepEqual(n4, {
      inviti: [], promemoria: ['P'],
      sospese: { H: n1.sospese.H, Q: n4.sospese.Q },
      conti: { inviati: 1, rifiutati: 0, incerti: 0, sospesi_incerto: 1, da_verificare: 1 },
    });
    assert.match(n4.sospese.Q!, /^PROMEMORIA Promemoria di pagamento con esito incerto il 09\/12\/2026/);

    // ─── 11/12 (T-21, ultimo giorno): promemoria a I ───
    const n5 = await notte('2026-12-11T09:00:00Z');
    assert.deepEqual(n5, {
      inviti: [], promemoria: ['I'],
      sospese: { H: n1.sospese.H, Q: n4.sospese.Q },
      conti: { inviati: 1, rifiutati: 0, incerti: 0, sospesi_incerto: 1, da_verificare: 1 },
    });

    // ─── 12/12: termine per pagare trascorso, il motivo e' quello ───
    const n6 = await notte('2026-12-12T09:00:00Z');
    assert.deepEqual(n6.sospese, {}, 'dopo il termine nessuna sospensione: non partirebbe comunque nulla');
    assert.equal(n6.conti.inviati, 0);

    assert.deepEqual(await esiti(A.id), ['invito INVIATO', 'promemoria INVIATO']);
    assert.deepEqual(await esiti(R1.id), ['invito RIFIUTATO', 'invito INVIATO', 'promemoria INVIATO']);
    assert.deepEqual(await esiti(I.id), ['invito INCERTO', 'invito INVIATO', 'promemoria INVIATO']);
    assert.deepEqual(await esiti(H.id), ['invito ERRORE']);
    assert.deepEqual(await esiti(P.id), ['invito INVIATO', 'promemoria RIFIUTATO', 'promemoria INVIATO']);
    assert.deepEqual(await esiti(Q.id), ['invito INVIATO', 'promemoria INCERTO']);
    await chiudiScenario();
  });
});
