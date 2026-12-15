import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import { isolaDaServiziEsterni, verificaIsolamento } from './isolamento-test.js';

// Sprint 1C — anteprima dello scheduler in sola lettura, su PostgreSQL locale
// con dati sintetici e provider finti. Si simula il primo giro del 12/12/2026
// alle 03:00 di Roma, si confronta il database prima e dopo l'anteprima, poi
// si esegue il giro vero e si controlla che faccia esattamente cio' che
// l'anteprima aveva previsto.
//
// Lo scheduler legge TUTTE le pratiche del database: serve un database
// dedicato, che nessun'altra suite tocca.
const database = process.env.EOL_ANTEPRIMA_TEST_DB_URL;

const RIFERIMENTO_ROMA = '2026-12-12T03:00';
const RIFERIMENTO = '2026-12-12T02:00:00.000Z';
const SEGRETO = 'jwt_fixture_anteprima';

test('anteprima dello scheduler: sola lettura e stesse decisioni del giro vero', { skip: !database }, async t => {
  const url = new URL(database!);
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/eol_anteprima_test');
  assert.equal(url.search, '');
  isolaDaServiziEsterni(url.href, {
    NODE_ENV: 'test',
    JWT_SECRET: SEGRETO,
    FRONTEND_URL: 'https://eol.example.test',
  });
  // Come in produzione oggi: il cron e' spento, l'anteprima deve funzionare.
  process.env.DISABLE_SCHEDULER = '1';

  const provider = await import('../src/providers/notification/email.provider.js');
  const inviate: { to: string; subject: string }[] = [];
  provider.SmtpEmailProvider.prototype.send = async function (to: string, subject: string) {
    inviate.push({ to, subject });
    return { success: true, messageId: 'finto' };
  };
  provider.SmtpEmailProvider.prototype.sendWithAttachment = async function (to: string, subject: string) {
    inviate.push({ to, subject });
    return { success: true, messageId: 'finto' };
  };
  for (const Vero of [provider.ResendEmailProvider, provider.PecEmailProvider]) {
    Vero.prototype.send = Vero.prototype.sendWithAttachment = async () => {
      throw new Error('Provider reale raggiunto in un test');
    };
  }

  // Ogni firma di token passa da qui: l'anteprima non ne deve generare.
  let firme = 0;
  const firmaVera = jwt.sign;
  (jwt as { sign: unknown }).sign = (...args: unknown[]) => {
    firme++;
    return (firmaVera as (...a: unknown[]) => string)(...args);
  };
  t.after(() => { (jwt as { sign: unknown }).sign = firmaVera; });

  const { prisma } = await import('../src/lib/db.js');
  verificaIsolamento(url.href);
  const config = await import('../src/services/config.service.js');
  const { anteprimaScheduler, formattaAnteprima, leggiRiferimento } = await import('../src/services/anteprima-scheduler.service.js');
  const { runScheduler } = await import('../src/services/scheduler.service.js');
  const express = (await import('express')).default;
  const adminRoutes = (await import('../src/routes/admin.routes.js')).default;

  // La rotta vera, con un amministratore gia' autenticato (l'accesso senza
  // sessione e' coperto dalla suite admin-access).
  const app = express();
  app.use((req, _res, next) => {
    (req as any).isAuthenticated = () => true;
    (req as any).user = { id: 'fixture', ruolo: 'ADMIN' };
    next();
  });
  app.use('/api/admin', adminRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.close();
    await prisma.$disconnect();
  });

  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(RIFERIMENTO) });

  // ─── Regole: quelle di produzione, soglia temporanea 20 ───
  for (const [chiave, valore] of Object.entries({
    'timeline.sollecito_email_1': '90', 'timeline.sollecito_email_2': '60', 'timeline.sollecito_email_3': '45',
    'timeline.sollecito_email_4': '35', 'timeline.escalation_telefonica_1': '50', 'timeline.escalation_telefonica_2': '40',
    'timeline.escalation_telefonica_3': '35', 'timeline.pagamento_riacquisto': '26',
    'timeline.invito_pagamento_promemoria': '23', 'timeline.termine_accredito_bonifico': '21',
    'timeline.deadline_decisione': '20',
  })) {
    await prisma.impostazione.upsert({
      where: { chiave },
      create: { chiave, valore, tipo: 'NUMERO', categoria: 'TIMELINE', label: chiave, descrizione: 'Fixture', valore_default: valore },
      update: { valore },
    });
  }
  config.invalidateCache();

  const backoffice = await prisma.utente_NSM.create({
    data: { nome: 'Back', cognome: 'Office', email: `bo-${randomUUID()}@example.test`, password: 'x', ruolo: 'BACKOFFICE_INTERNO' },
  });
  const agente = await prisma.utente_NSM.create({
    data: { nome: 'Agente', cognome: 'Uno', email: `ag-${randomUUID()}@example.test`, password: 'x', ruolo: 'AGENTE' },
  });

  // ─── Pratiche sintetiche ───
  let seq = 0;
  const pratica = async (nome: string, o: {
    stato: string; scadenza: string; termine?: [string, string]; optOut?: boolean;
    decisione?: string; token?: (id: string, clienteId: string) => string;
  }) => {
    const ref = `${++seq}-${randomUUID().slice(0, 6)}`;
    const p = await prisma.contratto_EOL.create({
      data: {
        ambiente: 'LIVE',
        contratto_nsm_id: `NSM-${nome}-${ref}`,
        contratto_grenke_id: `G-${ref}`,
        cliente: {
          create: {
            ambiente: 'LIVE', ragione_sociale: `Cliente sintetico ${ref}`, email: `${nome.toLowerCase()}@example.test`,
            pec: `${nome.toLowerCase()}@pec.example.test`, piva: `P${ref}`, opt_out_comunicazioni: !!o.optOut,
          },
        },
        data_stipula: new Date('2024-01-01T00:00:00Z'),
        data_scadenza: new Date(`${o.scadenza}T00:00:00Z`),
        canone_mensile: 30, numero_mesi: 36, monte_canoni: 1080, beni_json: '[]',
        pricing_riacquisto: 100, pricing_grenke: 50, margine_lordo: 50, valore_gift_card: 0,
        stato: o.stato, origine: 'Fixture', data_importazione: new Date(),
        stato_riconciliazione: 'RICONCILIATO_AUTO', agente_assegnato: { connect: { id: agente.id } },
        termine_scelta_giorno: o.termine?.[0] ?? null,
        termine_scelta_fonte: o.termine?.[1] ?? null,
      },
    });
    if (o.decisione) {
      await prisma.decisione_Cliente.create({ data: { contratto_eol_id: p.id, opzione_scelta: o.decisione, otp_verificato: true, otp_metodo: 'EMAIL' } });
    }
    if (o.token) {
      await prisma.contratto_EOL.update({ where: { id: p.id }, data: { token_accesso_cliente: o.token(p.id, p.cliente_id) } });
    }
    return p;
  };

  // Termine della scelta 11/12 (chiuso alla mezzanotte di Roma), nessuna risposta
  const senzaRisposta = await pratica('SILENZIO', { stato: 'COMUNICAZIONE_INVIATA', scadenza: '2027-01-01', termine: ['2026-12-11', 'COMUNICAZIONE_STORICA'] });
  // Stesso termine, ma il cliente ha chiesto di essere contattato
  const conScelta = await pratica('SCELTA', { stato: 'IN_ATTESA_DECISIONE', scadenza: '2027-01-01', termine: ['2026-12-11', 'COMUNICAZIONE_STORICA'], decisione: 'CONTATTO' });
  // Riacquisto registrato: ultimo giorno per pagare 11/12, gia' trascorso
  const riacquistoScaduto = await pratica('RIACQ', { stato: 'DECISIONE_RIACQUISTO', scadenza: '2027-01-01', termine: ['2026-12-11', 'COMUNICAZIONE_STORICA'], decisione: 'RIACQUISTO' });
  // Termine incerto: niente silenzio automatico
  const daVerificare = await pratica('VERIFICA', { stato: 'COMUNICAZIONE_INVIATA', scadenza: '2027-01-01', termine: ['2026-12-11', 'DA_VERIFICARE'] });
  // Termine trascorso ma 29 giorni a scadenza: la soglia temporanea frena
  const soglia = await pratica('SOGLIA', { stato: 'COMUNICAZIONE_INVIATA', scadenza: '2027-01-10', termine: ['2026-12-10', 'VERIFICATO_BACKOFFICE'] });
  // Senza scelta, ma con la richiesta di contatto prima del pagamento
  const richiesta = await pratica('RICHIESTA', { stato: 'COMUNICAZIONE_INVIATA', scadenza: '2027-01-01', termine: ['2026-12-11', 'COMUNICAZIONE_STORICA'] });
  await prisma.richiesta_Contatto.create({ data: { contratto_eol_id: richiesta.id, origine: 'STEP_PRE_PAGAMENTO', stato: 'DA_RICHIAMARE' } });
  // T-35: sollecito 4 ed escalation T-35
  const t35 = await pratica('T35', { stato: 'COMUNICAZIONE_INVIATA', scadenza: '2027-01-16', termine: ['2026-12-17', 'NUOVO_INVIO_T30'] });
  // T-50 con il task gia' creato
  const t50 = await pratica('T50', { stato: 'IN_ATTESA_DECISIONE', scadenza: '2027-01-31', termine: ['2027-01-01', 'NUOVO_INVIO_T30'] });
  await prisma.task_Escalation.create({ data: { contratto_eol_id: t50.id, tipo: 'T_50', assegnato_a_id: agente.id } });
  // T-45 con opt-out: niente sollecito 3
  const optOut = await pratica('OPTOUT', { stato: 'COMUNICAZIONE_INVIATA', scadenza: '2027-01-26', termine: ['2026-12-27', 'NUOVO_INVIO_T30'], optOut: true });
  // T-26: primo invito, con un link gia' salvato che dura fino a fine 17/12 (Roma)
  const invito = await pratica('INVITO', {
    stato: 'DECISIONE_RIACQUISTO_IN_CORSO', scadenza: '2027-01-07', decisione: 'RIACQUISTO',
    token: (id, cliente_id) => firmaVera({ contratto_eol_id: id, cliente_id, exp: Date.parse('2026-12-17T23:00:00Z') / 1000 }, SEGRETO),
  });
  // T-23 con il primo invito gia' partito: promemoria, link da generare
  const promemoria = await pratica('PROMEMORIA', { stato: 'DECISIONE_RIACQUISTO', scadenza: '2027-01-04', decisione: 'RIACQUISTO' });
  await prisma.comunicazione.create({
    data: {
      contratto_eol_id: promemoria.id, tipo: 'INVITO_PAGAMENTO', canale: 'EMAIL', destinatario: 'promemoria@example.test',
      oggetto: 'Invito', corpo_html: '<p>fixture</p>', data_invio: new Date('2026-12-09T08:00:00Z'), esito_invio: 'INVIATO',
    },
  });
  // T-25 con bonifico dichiarato
  const bonifico = await pratica('BONIFICO', { stato: 'DECISIONE_RIACQUISTO', scadenza: '2027-01-06', decisione: 'RIACQUISTO' });
  await prisma.pagamento.create({
    data: {
      contratto_eol_id: bonifico.id, importo_netto: 100, importo_iva: 22, importo_totale: 122,
      metodo: 'BONIFICO', stato: 'DICHIARATO', natura_giuridica: 'AZIENDA',
    },
  });

  // ─── Fotografia del database: righe di ogni tabella, in forma canonica ───
  const fotografia = async () => {
    const tabelle = await prisma.$queryRawUnsafe<{ t: string }[]>(
      `SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1`,
    );
    const foto: Record<string, { righe: number; impronta: string }> = {};
    for (const { t: tab } of tabelle) {
      const [r] = await prisma.$queryRawUnsafe<{ righe: number; impronta: string | null }[]>(
        `SELECT count(*)::int AS righe, md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) AS impronta FROM "${tab}" x`,
      );
      foto[tab] = { righe: r!.righe, impronta: r!.impronta ?? '' };
    }
    return foto;
  };

  const nsm = (l: { numero_nsm: string }[]) => l.map(x => x.numero_nsm).sort();
  const motivoDi = (a: Awaited<ReturnType<typeof anteprimaScheduler>>, numero: string) =>
    a.saltate.filter(s => s.numero_nsm === numero).map(s => `${s.azione}${s.tipo ? ` ${s.tipo}` : ''}: ${s.motivo}`);

  let prima: Awaited<ReturnType<typeof anteprimaScheduler>>;

  await t.test('il riferimento senza fuso e\' ora di Roma', () => {
    assert.equal(leggiRiferimento(RIFERIMENTO_ROMA).toISOString(), RIFERIMENTO);
    assert.equal(leggiRiferimento('2026-12-12T02:00:00Z').toISOString(), RIFERIMENTO);
    assert.equal(leggiRiferimento('2026-07-01T03:00').toISOString(), '2026-07-01T01:00:00.000Z'); // ora legale
    assert.throws(() => leggiRiferimento('2026-03-29T02:30')); // ora saltata
    assert.throws(() => leggiRiferimento('domani'));
  });

  await t.test('primo giro del 12/12 alle 03:00 di Roma: cosa farebbe, senza toccare il database', async () => {
    const fotoPrima = await fotografia();
    const firmePrima = firme;

    prima = await anteprimaScheduler(leggiRiferimento(RIFERIMENTO_ROMA));

    assert.equal(prima.sola_lettura, true);
    assert.equal(prima.riferimento, RIFERIMENTO);
    assert.equal(prima.riferimento_roma, '12/12/2026 03:00:00');
    assert.equal(prima.scheduler_automatico_disattivato, true);
    assert.equal(prima.regole.soglia_silenzio_giorni, 20);

    // Silenzio: solo la pratica senza risposta
    assert.deepEqual(nsm(prima.silenzio), [senzaRisposta.contratto_nsm_id]);
    assert.equal(prima.silenzio[0]!.termine_scelta, '11/12/2026');
    assert.equal(prima.silenzio[0]!.chiuso_alle, '12/12/2026 00:00:00');
    // La pratica con una scelta resta fuori, e il motivo e' scritto
    assert.deepEqual(motivoDi(prima, conScelta.contratto_nsm_id), ['SILENZIO: scelta registrata (CONTATTO)']);
    // Il riacquisto con il termine per pagare trascorso non va invitato
    assert.ok(!nsm(prima.inviti_pagamento).includes(riacquistoScaduto.contratto_nsm_id));
    assert.ok(!nsm(prima.promemoria_pagamento).includes(riacquistoScaduto.contratto_nsm_id));
    assert.ok(!nsm(prima.silenzio).includes(riacquistoScaduto.contratto_nsm_id));
    assert.deepEqual(motivoDi(prima, riacquistoScaduto.contratto_nsm_id), [
      'INVITO_PAGAMENTO: termine per pagare trascorso (ultimo giorno 11/12/2026)',
    ]);

    // Le altre sezioni
    assert.deepEqual(nsm(prima.inviti_pagamento), [invito.contratto_nsm_id]);
    assert.equal(prima.inviti_pagamento[0]!.ultimo_giorno_pagamento, '17/12/2026');
    assert.match(prima.inviti_pagamento[0]!.link, /link gia' salvato, valido fino a fine giornata del 17\/12\/2026/);
    assert.deepEqual(nsm(prima.promemoria_pagamento), [promemoria.contratto_nsm_id]);
    assert.match(prima.promemoria_pagamento[0]!.link, /nuovo link da generare all'invio, valido fino a fine giornata del 14\/12\/2026/);
    assert.deepEqual(prima.solleciti.map(s => [s.numero_nsm, s.sollecito]), [[t35.contratto_nsm_id, 'SOLLECITO_4']]);
    assert.deepEqual(prima.escalation.map(e => [e.numero_nsm, e.escalation, e.assegnato_a, e.cambio_stato]), [
      [t35.contratto_nsm_id, 'T-35', 'Agente Uno (AGENTE)', 'COMUNICAZIONE_INVIATA → IN_ATTESA_DECISIONE'],
    ]);
    assert.deepEqual(motivoDi(prima, daVerificare.contratto_nsm_id), ['SILENZIO: termine della scelta da verificare: niente silenzio automatico']);
    assert.deepEqual(motivoDi(prima, soglia.contratto_nsm_id), ['SILENZIO: soglia temporanea: 29 giorni a scadenza, il silenzio parte da 20']);
    assert.deepEqual(motivoDi(prima, richiesta.contratto_nsm_id), ['SILENZIO: richiesta di contatto prima del pagamento']);
    assert.deepEqual(motivoDi(prima, t50.contratto_nsm_id), ['ESCALATION T_50: task gia\' esistente']);
    assert.deepEqual(motivoDi(prima, optOut.contratto_nsm_id), ['SOLLECITO SOLLECITO_3: opt-out del cliente']);
    assert.deepEqual(motivoDi(prima, bonifico.contratto_nsm_id), ['INVITO_PAGAMENTO: bonifico dichiarato, in attesa di verifica']);
    assert.deepEqual(prima.totali, { silenzio: 1, inviti_pagamento: 1, promemoria_pagamento: 1, solleciti: 1, escalation: 1, saltate: 8 });

    // Niente dati del cliente nell'anteprima
    assert.doesNotMatch(JSON.stringify(prima), /Cliente sintetico|example\.test/);

    // Nulla e' cambiato: stessi dati, nessun token, nessun invio
    assert.deepEqual(await fotografia(), fotoPrima);
    assert.equal(firme, firmePrima, 'nessun token firmato');
    assert.equal(inviate.length, 0, 'nessuna email');
  });

  await t.test('la rotta amministrativa: JSON, testo ed errori, sempre in sola lettura', async () => {
    const fotoPrima = await fotografia();
    const r = await fetch(`${base}/api/admin/scheduler/anteprima?riferimento=${encodeURIComponent(RIFERIMENTO_ROMA)}`);
    assert.equal(r.status, 200);
    const json = await r.json() as typeof prima;
    assert.deepEqual({ ...json, generata_il: null }, { ...prima, generata_il: null });

    const testo = await fetch(`${base}/api/admin/scheduler/anteprima?riferimento=${encodeURIComponent(RIFERIMENTO_ROMA)}&formato=testo`);
    assert.equal(testo.status, 200);
    assert.match(testo.headers.get('content-type') ?? '', /^text\/plain/);
    const corpo = await testo.text();
    assert.equal(corpo, formattaAnteprima(prima));
    for (const titolo of ['DA MARCARE IN SILENZIO (1)', 'INVITI AL PAGAMENTO (1)', 'PROMEMORIA DI PAGAMENTO (1)', 'SOLLECITI (1)', 'ESCALATION TELEFONICHE (1)', 'AZIONI SALTATE (8)']) {
      assert.ok(corpo.includes(titolo), titolo);
    }

    for (const sbagliato of ['domani', '2026-03-29T02:30', '2026-13-01T03:00']) {
      const e = await fetch(`${base}/api/admin/scheduler/anteprima?riferimento=${encodeURIComponent(sbagliato)}`);
      assert.equal(e.status, 400, sbagliato);
      await e.arrayBuffer();
    }
    assert.deepEqual(await fotografia(), fotoPrima);
    assert.equal(inviate.length, 0);
  });

  await t.test('il giro vero allo stesso istante fa esattamente cio\' che l\'anteprima prevedeva', async () => {
    const report = await runScheduler(new Date(RIFERIMENTO));
    assert.deepEqual(report.errori, []);
    assert.equal(report.silenzio_marcati, prima.totali.silenzio);
    assert.equal(report.solleciti_inviati, prima.totali.solleciti);
    assert.equal(report.escalation_creati, prima.totali.escalation);
    assert.equal(report.inviti_pagamento_inviati, prima.totali.inviti_pagamento + prima.totali.promemoria_pagamento);
    assert.equal(report.inviti_pagamento_senza_link, 0);
    // Le saltate dell'anteprima con un contatore nel resoconto del giro vero
    assert.equal(report.inviti_pagamento_saltati, 2);
    assert.equal(report.solleciti_skippati, 1);
    assert.equal(report.escalation_skippati, 1);
    assert.equal(report.silenzio_sospesi_termine_da_verificare, 1);
    assert.equal(report.silenzio_evitati_scelta_arrivata, 1);

    const stato = async (id: string) => (await prisma.contratto_EOL.findUniqueOrThrow({ where: { id } })).stato;
    assert.equal(await stato(senzaRisposta.id), 'SILENZIO_PERDITA_DEFINITIVA');
    for (const p of [conScelta, daVerificare, soglia, richiesta, t50]) {
      assert.notEqual(await stato(p.id), 'SILENZIO_PERDITA_DEFINITIVA', p.contratto_nsm_id);
    }
    assert.equal(await stato(t35.id), 'IN_ATTESA_DECISIONE');
    assert.equal(await stato(riacquistoScaduto.id), 'DECISIONE_RIACQUISTO');

    // Ai clienti: un sollecito, un invito, un promemoria. Niente al riacquisto scaduto.
    const clienti = inviate.filter(m => !m.to.startsWith('bo-') && !m.to.startsWith('ag-')).map(m => m.to).sort();
    assert.deepEqual(clienti, ['invito@example.test', 'promemoria@example.test', 't35@example.test']);
    assert.ok(inviate.some(m => m.to === backoffice.email && m.subject.startsWith('[SILENZIO]')));
    assert.ok(inviate.some(m => m.to === agente.email && /Escalation telefonica T-35/.test(m.subject)));
    // Il link salvato andava bene: riusato, non riscritto
    const dopoInvito = await prisma.contratto_EOL.findUniqueOrThrow({ where: { id: invito.id } });
    const tokenPrima = (await prisma.audit_Event.count({ where: { contratto_eol_id: invito.id, azione: 'INVITO_PAGAMENTO_INVIATO' } }));
    assert.equal(tokenPrima, 1);
    assert.equal((jwt.decode(dopoInvito.token_accesso_cliente!) as { exp: number }).exp, Date.parse('2026-12-17T23:00:00Z') / 1000);
  });

  await t.test('dopo il giro l\'anteprima non trova piu\' nulla da fare', async () => {
    const dopo = await anteprimaScheduler(new Date(RIFERIMENTO));
    assert.deepEqual(
      { s: dopo.totali.silenzio, i: dopo.totali.inviti_pagamento, p: dopo.totali.promemoria_pagamento, so: dopo.totali.solleciti, e: dopo.totali.escalation },
      { s: 0, i: 0, p: 0, so: 0, e: 0 },
    );
    assert.deepEqual(motivoDi(dopo, t35.contratto_nsm_id), ['SOLLECITO SOLLECITO_4: gia\' inviato oggi', 'ESCALATION T_35: task gia\' esistente']);
  });

  await t.test("fra il piano e l'esecuzione: scelta, bonifico dichiarato o incasso scartano l'azione", async () => {
    // Le pratiche di prima escono dal giro: qui contano solo le nuove.
    await prisma.contratto_EOL.updateMany({ data: { stato: 'CHIUSA' } });

    // Ogni pratica "colpita" ha una gemella identica che nessuno tocca: la
    // gemella dimostra che l'azione era davvero pianificata e parte.
    const coppia = async (nome: string, o: Parameters<typeof pratica>[1]) =>
      [await pratica(`${nome}-COLPITA`, o), await pratica(`${nome}-GEMELLA`, o)] as const;
    const [sollecito, sollecitoG] = await coppia('S45', { stato: 'COMUNICAZIONE_INVIATA', scadenza: '2027-01-26', termine: ['2026-12-27', 'NUOVO_INVIO_T30'] });
    const [escalation, escalationG] = await coppia('E40', { stato: 'IN_ATTESA_DECISIONE', scadenza: '2027-01-21', termine: ['2026-12-22', 'NUOVO_INVIO_T30'] });
    const [silenzio, silenzioG] = await coppia('SIL', { stato: 'COMUNICAZIONE_INVIATA', scadenza: '2027-01-01', termine: ['2026-12-11', 'COMUNICAZIONE_STORICA'] });
    const [dichiarato, dichiaratoG] = await coppia('DICH', { stato: 'DECISIONE_RIACQUISTO', scadenza: '2027-01-07', decisione: 'RIACQUISTO' });
    const [incassato, incassatoG] = await coppia('INC', { stato: 'DECISIONE_RIACQUISTO_IN_CORSO', scadenza: '2027-01-06', decisione: 'RIACQUISTO' });
    const pagamento = (id: string, metodo: string, stato: string) => prisma.pagamento.create({
      data: {
        contratto_eol_id: id, importo_netto: 100, importo_iva: 22, importo_totale: 122, metodo, stato, natura_giuridica: 'AZIENDA',
        data_completato: stato === 'COMPLETATO' ? new Date() : null,
      },
    });

    // Il piano le prevede tutte: l'anteprima lo conferma.
    const piano = await anteprimaScheduler(new Date(RIFERIMENTO));
    assert.deepEqual(nsm(piano.solleciti), [sollecito, sollecitoG].map(p => p.contratto_nsm_id).sort());
    assert.deepEqual(nsm(piano.escalation), [escalation, escalationG].map(p => p.contratto_nsm_id).sort());
    assert.deepEqual(nsm(piano.silenzio), [silenzio, silenzioG].map(p => p.contratto_nsm_id).sort());
    assert.deepEqual(nsm(piano.inviti_pagamento), [dichiarato, dichiaratoG, incassato, incassatoG].map(p => p.contratto_nsm_id).sort());

    inviate.length = 0;
    const fasi: string[] = [];
    const report = await runScheduler(new Date(RIFERIMENTO), {
      traPianoEdEsecuzione: async fase => {
        fasi.push(fase);
        if (fase === 'SENZA_SCELTA') {
          // Il cliente sceglie mentre il giro e' gia' partito
          for (const p of [sollecito, escalation, silenzio]) {
            await prisma.decisione_Cliente.create({ data: { contratto_eol_id: p.id, opzione_scelta: 'RESTITUZIONE', otp_verificato: true, otp_metodo: 'EMAIL' } });
          }
        } else {
          // Bonifico dichiarato dall'area cliente; incasso con carta registrato dal webhook
          await pagamento(dichiarato.id, 'BONIFICO', 'DICHIARATO');
          await pagamento(incassato.id, 'STRIPE', 'COMPLETATO');
          await prisma.contratto_EOL.update({ where: { id: incassato.id }, data: { stato: 'RIACQUISTO_PAGATO' } });
        }
      },
    });
    assert.deepEqual(fasi, ['SENZA_SCELTA', 'PAGAMENTI']);
    assert.deepEqual(report.errori, []);

    // Le gemelle: tutto parte
    assert.equal(report.solleciti_inviati, 1);
    assert.equal(report.escalation_creati, 1);
    assert.equal(report.silenzio_marcati, 1);
    assert.equal(report.inviti_pagamento_inviati, 2);
    // Le colpite: tutto scartato, e contato
    assert.equal(report.solleciti_skippati, 1);
    assert.equal(report.escalation_skippati, 1);
    assert.equal(report.silenzio_evitati_scelta_arrivata, 1);
    assert.equal(report.inviti_pagamento_saltati, 2);

    const destinatari = inviate.map(m => m.to);
    for (const p of [sollecitoG, dichiaratoG, incassatoG]) assert.ok(destinatari.includes(`${p.contratto_nsm_id.split('-').slice(1, 3).join('-').toLowerCase()}@example.test`), p.contratto_nsm_id);
    for (const p of [sollecito, dichiarato, incassato]) {
      assert.ok(!destinatari.includes(`${p.contratto_nsm_id.split('-').slice(1, 3).join('-').toLowerCase()}@example.test`), p.contratto_nsm_id);
    }
    const stato = async (id: string) => (await prisma.contratto_EOL.findUniqueOrThrow({ where: { id } })).stato;
    assert.equal(await stato(silenzio.id), 'COMUNICAZIONE_INVIATA');
    assert.equal(await stato(silenzioG.id), 'SILENZIO_PERDITA_DEFINITIVA');
    assert.equal(await prisma.task_Escalation.count({ where: { contratto_eol_id: escalation.id } }), 0);
    assert.equal(await prisma.task_Escalation.count({ where: { contratto_eol_id: escalationG.id } }), 1);
    assert.equal(await stato(incassato.id), 'RIACQUISTO_PAGATO');

    // Nello storico delle colpite nessuna azione dello scheduler
    const azioniScheduler = (id: string) => prisma.audit_Event.findMany({ where: { contratto_eol_id: id, attore_id: 'SCHEDULER' }, select: { azione: true } });
    for (const p of [sollecito, escalation, silenzio, dichiarato, incassato]) assert.deepEqual(await azioniScheduler(p.id), [], p.contratto_nsm_id);
    for (const p of [sollecitoG, escalationG, silenzioG, dichiaratoG, incassatoG]) assert.ok((await azioniScheduler(p.id)).length > 0, p.contratto_nsm_id);
    // Nessuna comunicazione registrata per le colpite
    for (const p of [sollecito, dichiarato, incassato]) {
      assert.equal(await prisma.comunicazione.count({ where: { contratto_eol_id: p.id } }), 0, p.contratto_nsm_id);
    }
  });
});
