import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { isolaDaServiziEsterni, verificaIsolamento } from './isolamento-test.js';

// Sprint 2B — coda amministrativa dei riacquisti, su PostgreSQL locale con
// provider email finti. Dati sintetici, nessun invio vero.
//
// Usa il database dei pagamenti: la coda non avvia lo scheduler, e la suite
// guarda solo le sue pratiche (filtro sul prefisso del contratto Grenke).
const database = process.env.EOL_PAGAMENTI_TEST_DB_URL;
const T = (iso: string) => Date.parse(iso);

// Scadenza 01/01/2027: ultimo giorno per pagare 11/12/2026 (T-21, Roma).
// Scadenza 20/01/2027: ultimo giorno 30/12/2026.
const SCAD_CHIUSA = new Date('2027-01-01T00:00:00Z');
const SCAD_APERTA = new Date('2027-01-20T00:00:00Z');

test('coda riacquisti: importo atteso, termine effettivo, ultima richiesta e incasso', { skip: !database }, async t => {
  const url = new URL(database!);
  assert.equal(url.hostname, '127.0.0.1');
  isolaDaServiziEsterni(url.href, { NODE_ENV: 'test', JWT_SECRET: 'jwt_fixture_coda', FRONTEND_URL: 'https://eol.example.test' });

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

  const { prisma } = await import('../src/lib/db.js');
  verificaIsolamento(url.href);
  const config = await import('../src/services/config.service.js');
  const { importiRiacquisto } = await import('../src/services/pricing.service.js');
  const { terminePagamentoPratica } = await import('../src/services/termine-scelta.service.js');
  const { default: express } = await import('express');
  const advancedRoutes = (await import('../src/routes/backoffice-advanced.routes.js')).default;
  const dashboardRoutes = (await import('../src/routes/backoffice-dashboard.routes.js')).default;

  const app = express();
  app.use(express.json());
  app.use('/api/backoffice/dashboard', dashboardRoutes);
  app.use('/api/backoffice', advancedRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await prisma.$disconnect();
  });

  t.mock.timers.enable({ apis: ['Date'], now: T('2026-12-16T10:00:00Z') });
  const adesso = (iso: string) => t.mock.timers.setTime(T(iso));

  const imposta = async (chiave: string, valore: string) => {
    await prisma.impostazione.upsert({
      where: { chiave },
      create: { chiave, valore, tipo: 'NUMERO', categoria: 'FIXTURE', label: chiave, descrizione: 'Fixture', valore_default: valore },
      update: { valore },
    });
    config.invalidateCache();
  };
  await imposta('timeline.termine_accredito_bonifico', '21');
  await imposta('pricing.iva_percentuale', '22');
  await imposta('sconto_nuovo_noleggio.percentuale', '15');

  const utente = async (ruolo: string) => prisma.utente_NSM.create({
    data: { nome: ruolo, cognome: 'Fixture', email: `${ruolo.toLowerCase()}-${randomUUID()}@example.test`, password: 'x', ruolo },
  });
  const backoffice = await utente('BACKOFFICE_INTERNO');
  const agente = await utente('AGENTE');

  const PREFISSO = `G-CODA-${randomUUID().slice(0, 6)}`;
  let seq = 0;
  const pratica = async (o: {
    nome: string; stato?: string; scadenza?: Date; ambiente?: string; prezzo?: number;
    deroga?: string; scontoFirmatoIl?: Date;
  }) => {
    const ref = `${PREFISSO}-${o.nome}-${++seq}`;
    const ambiente = o.ambiente ?? 'LIVE';
    return prisma.contratto_EOL.create({
      data: {
        ambiente, contratto_nsm_id: `NSM-${ref}`, contratto_grenke_id: ref,
        cliente: { create: { ambiente, ragione_sociale: `Cliente sintetico ${o.nome}`, email: `${o.nome.toLowerCase()}-${seq}@example.test`, piva: `P${ref}` } },
        data_stipula: new Date('2024-01-01T00:00:00Z'), data_scadenza: o.scadenza ?? SCAD_APERTA,
        canone_mensile: 30, numero_mesi: 36, monte_canoni: 1080, beni_json: '[]',
        pricing_riacquisto: o.prezzo ?? 100, pricing_grenke: 50, margine_lordo: (o.prezzo ?? 100) - 50, valore_gift_card: 0,
        stato: o.stato ?? 'DECISIONE_RIACQUISTO', origine: 'Fixture', data_importazione: new Date(),
        stato_riconciliazione: 'RICONCILIATO_AUTO', agente_assegnato: { connect: { id: agente.id } },
        deroga_termine_pagamento_giorno: o.deroga ?? null,
        nuovo_noleggio_spedito_il: o.scontoFirmatoIl ?? null,
        sconto_riscatto_percentuale: o.scontoFirmatoIl ? 15 : null,
      },
      include: { cliente: true },
    });
  };
  const pagamento = (contratto_eol_id: string, stato: string, metodo: string, il: string) => prisma.pagamento.create({
    data: {
      contratto_eol_id, importo_netto: 100, importo_iva: 22, importo_totale: 122, metodo, stato, natura_giuridica: 'AZIENDA',
      data_iniziato: new Date(il), data_completato: stato === 'COMPLETATO' ? new Date(il) : null,
    },
  });
  const comunicazione = (contratto_eol_id: string, tipo: string, esito: string, il: string) => prisma.comunicazione.create({
    data: { contratto_eol_id, tipo, canale: 'EMAIL', destinatario: 'x@example.test', oggetto: 'fixture', corpo_html: '<p>x</p>', data_invio: new Date(il), esito_invio: esito },
  });

  // ─── Dati sintetici ───
  const BON = await pratica({ nome: 'BON' });                                     // bonifico dichiarato
  await pagamento(BON.id, 'DICHIARATO', 'BONIFICO', '2026-12-10T09:00:00Z');
  const PAG = await pratica({ nome: 'PAG', stato: 'RIACQUISTO_PAGATO', scadenza: SCAD_CHIUSA }); // pagata con carta
  await pagamento(PAG.id, 'COMPLETATO', 'STRIPE', '2026-12-09T15:00:00Z');
  const APE = await pratica({ nome: 'APE' });                                     // nessun incasso, termine aperto
  await comunicazione(APE.id, 'INVITO_PAGAMENTO', 'INVIATO', '2026-12-05T02:00:00Z');
  await comunicazione(APE.id, 'INVITO_PAGAMENTO_PROMEMORIA', 'RIFIUTATO', '2026-12-08T02:00:00Z');
  const SCA = await pratica({ nome: 'SCA', scadenza: SCAD_CHIUSA, stato: 'DECISIONE_RIACQUISTO_IN_CORSO' }); // termine scaduto
  await pagamento(SCA.id, 'FALLITO', 'STRIPE', '2026-12-10T10:00:00Z');           // carta rifiutata: non e' un incasso
  await comunicazione(SCA.id, 'INVITO_PAGAMENTO', 'INCERTO', '2026-12-06T02:00:00Z');
  const DER = await pratica({ nome: 'DER', scadenza: SCAD_CHIUSA, deroga: '2026-12-16' }); // deroga fino a oggi
  const SCO = await pratica({ nome: 'SCO', prezzo: 200, scontoFirmatoIl: new Date('2026-10-01T10:00:00Z') }); // sconto nuovo noleggio
  const ATT = await pratica({ nome: 'ATT', stato: 'RIACQUISTO_IN_ATTESA_CHIAMATA' });
  // Fuori dalla coda: un'altra fase, e l'ambiente TEST nella vista LIVE
  await pratica({ nome: 'FUORI', stato: 'COMUNICAZIONE_INVIATA' });
  await pratica({ nome: 'TST', ambiente: 'TEST' });

  const nome = new Map([BON, PAG, APE, SCA, DER, SCO, ATT].map(p => [p.id, p.contratto_grenke_id.split('-').at(-2)!]));
  const chiama = async (path: string, o: { utente?: string; metodo?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (o.utente) headers['x-user-id'] = o.utente;
    const r = await fetch(base + path, { method: o.metodo ?? 'GET', headers, body: o.body ? JSON.stringify(o.body) : undefined });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };
  type Riga = {
    id: string; stato: string;
    importo_atteso: { netto: number; iva: number; totale: number; sconto_nuovo_noleggio: boolean; prezzo_concordato: boolean };
    termine_pagamento: { ultimo_giorno: string; deroga: boolean; scaduto: boolean } | null;
    ultima_richiesta: { tipo: string; esito: string; data: string } | null;
    incasso: { stato: string; verificare_accredito: boolean; metodo: string | null; importo: number | null; data: string | null };
  };
  const coda = async (filtri = '', u = backoffice.id) => {
    const r = await chiama(`/api/backoffice/pratiche-riacquisti?contratto_grenke=${PREFISSO}${filtri}`, { utente: u });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body as { items: Riga[]; total: number; conteggi: Record<string, number>; importo_atteso_totale: number };
  };
  const nomi = (rs: Riga[]) => rs.map(r => nome.get(r.id));
  const riga = (rs: Riga[], p: { id: string }) => rs.find(r => r.id === p.id)!;

  await t.test('stato dell\'incasso, termine effettivo e ultima richiesta', async () => {
    const c = await coda();
    assert.equal(c.total, 7, 'solo le pratiche della coda, solo LIVE');
    // Ordine di base: termine per pagare, il piu' vicino prima
    assert.deepEqual(nomi(c.items), ['PAG', 'SCA', 'DER', 'APE', 'ATT', 'BON', 'SCO']);
    assert.deepEqual(c.conteggi, { INCASSO_REGISTRATO: 1, BONIFICO_DA_VERIFICARE: 1, NESSUN_INCASSO: 5, VERIFICARE_ACCREDITO: 1 });

    assert.deepEqual(riga(c.items, BON).incasso, {
      stato: 'BONIFICO_DA_VERIFICARE', verificare_accredito: false, metodo: 'BONIFICO', importo: 122, data: '2026-12-10T09:00:00.000Z',
    });
    assert.deepEqual(riga(c.items, PAG).incasso, {
      stato: 'INCASSO_REGISTRATO', verificare_accredito: false, metodo: 'STRIPE', importo: 122, data: '2026-12-09T15:00:00.000Z',
    });
    // Termine scaduto ma pagata: niente da verificare in banca
    assert.equal(riga(c.items, PAG).termine_pagamento!.scaduto, true);
    // Nessun incasso a termine scaduto (la carta rifiutata non conta)
    assert.deepEqual(riga(c.items, SCA).incasso, { stato: 'NESSUN_INCASSO', verificare_accredito: true, metodo: null, importo: null, data: null });
    assert.deepEqual(riga(c.items, SCA).termine_pagamento, { ultimo_giorno: '2026-12-11', deroga: false, scaduto: true });
    assert.deepEqual(riga(c.items, APE).incasso.verificare_accredito, false);
    assert.deepEqual(riga(c.items, APE).termine_pagamento, { ultimo_giorno: '2026-12-30', deroga: false, scaduto: false });
    // Deroga: termine effettivo il giorno della deroga, aperto fino a fine giornata a Roma
    assert.deepEqual(riga(c.items, DER).termine_pagamento, { ultimo_giorno: '2026-12-16', deroga: true, scaduto: false });
    assert.equal(riga(c.items, DER).incasso.verificare_accredito, false);

    // Ultima richiesta di pagamento: la piu' recente, invito o promemoria
    assert.deepEqual(riga(c.items, APE).ultima_richiesta, { tipo: 'PROMEMORIA', esito: 'RIFIUTATO', data: '2026-12-08T02:00:00.000Z' });
    assert.deepEqual(riga(c.items, SCA).ultima_richiesta, { tipo: 'INVITO', esito: 'INCERTO', data: '2026-12-06T02:00:00.000Z' });
    assert.equal(riga(c.items, BON).ultima_richiesta, null);
  });

  await t.test('importo atteso IVA inclusa e termine: gli stessi calcoli di area cliente, mail e checkout', async () => {
    const c = await coda();
    for (const r of c.items) {
      const p = await prisma.contratto_EOL.findUniqueOrThrow({ where: { id: r.id } });
      const i = await importiRiacquisto(p);
      assert.deepEqual(
        { netto: r.importo_atteso.netto, iva: r.importo_atteso.iva, totale: r.importo_atteso.totale },
        { netto: i.importo_netto, iva: i.importo_iva, totale: i.importo_totale },
        `importo di ${nome.get(r.id)}`,
      );
      assert.equal(r.termine_pagamento!.ultimo_giorno, (await terminePagamentoPratica(p))!.ultimoGiorno);
    }
    assert.deepEqual(riga(c.items, APE).importo_atteso, { netto: 100, iva: 22, totale: 122, sconto_nuovo_noleggio: false, prezzo_concordato: false });
    // 200 − 15% = 170 + IVA 22% = 207,40
    assert.deepEqual(riga(c.items, SCO).importo_atteso, { netto: 170, iva: 37.4, totale: 207.4, sconto_nuovo_noleggio: true, prezzo_concordato: false });
    assert.equal(c.importo_atteso_totale, Math.round(c.items.reduce((s, r) => s + r.importo_atteso.totale, 0) * 100) / 100);
  });

  await t.test('filtri, conteggi e pagine', async () => {
    assert.deepEqual(nomi((await coda('&incasso=VERIFICARE_ACCREDITO')).items), ['SCA']);
    assert.deepEqual(nomi((await coda('&incasso=BONIFICO_DA_VERIFICARE')).items), ['BON']);
    assert.deepEqual(nomi((await coda('&incasso=INCASSO_REGISTRATO')).items), ['PAG']);
    assert.deepEqual(nomi((await coda('&incasso=NESSUN_INCASSO')).items), ['SCA', 'DER', 'APE', 'ATT', 'SCO']);
    assert.deepEqual(nomi((await coda('&esito_richiesta=RIFIUTATO')).items), ['APE']);
    assert.deepEqual(nomi((await coda('&esito_richiesta=INCERTO')).items), ['SCA']);
    assert.deepEqual(nomi((await coda('&esito_richiesta=NESSUNA')).items), ['PAG', 'DER', 'ATT', 'BON', 'SCO']);
    assert.deepEqual(nomi((await coda('&termine=SCADUTO')).items), ['PAG', 'SCA']);
    assert.deepEqual(nomi((await coda('&stato=RIACQUISTO_IN_ATTESA_CHIAMATA')).items), ['ATT']);
    // Uno stato fuori dalla coda non la allarga
    assert.equal((await coda('&stato=COMUNICAZIONE_INVIATA')).total, 0);
    // I conteggi tengono conto degli altri filtri, non di quello sull'incasso
    const scadute = await coda('&termine=SCADUTO&incasso=VERIFICARE_ACCREDITO');
    assert.deepEqual(nomi(scadute.items), ['SCA']);
    assert.deepEqual(scadute.conteggi, { INCASSO_REGISTRATO: 1, BONIFICO_DA_VERIFICARE: 0, NESSUN_INCASSO: 1, VERIFICARE_ACCREDITO: 1 });
    // Ordinamento e pagine
    assert.deepEqual(nomi((await coda('&sortBy=importo&sortOrder=desc')).items)[0], 'SCO');
    const p2 = await coda('&pageSize=3&page=2');
    assert.equal(p2.total, 7);
    assert.deepEqual(nomi(p2.items), ['APE', 'ATT', 'BON']);
    // Filtri non validi: 400, non una coda intera
    assert.equal((await chiama(`/api/backoffice/pratiche-riacquisti?incasso=TUTTO`, { utente: backoffice.id })).status, 400);
    assert.equal((await chiama(`/api/backoffice/pratiche-riacquisti?termine=IERI`, { utente: backoffice.id })).status, 400);
  });

  await t.test('permessi: coda riservata a Backoffice interno e Admin, le azioni restano nella scheda con i loro', async () => {
    assert.equal((await chiama('/api/backoffice/pratiche-riacquisti')).status, 401, 'senza sessione');
    assert.equal((await coda('', (await utente('ADMIN')).id)).total, 7, 'Admin vede la coda');
    // Gli altri ruoli: 403 senza righe, conteggi ne' totali, qualunque filtro
    for (const ruolo of ['AGENTE', 'JUNIOR_AGENT', 'CAPO_AREA', 'GROUP_MANAGER', 'AGENZIA']) {
      const u = ruolo === 'AGENTE' ? agente : await utente(ruolo);
      for (const q of ['', `?contratto_grenke=${PREFISSO}`, '?incasso=VERIFICARE_ACCREDITO&pageSize=200', '?incasso=TUTTO']) {
        const r = await chiama(`/api/backoffice/pratiche-riacquisti${q}`, { utente: u.id });
        assert.equal(r.status, 403, `${ruolo} ${q}`);
        assert.deepEqual(Object.keys(r.body), ['error'], `${ruolo}: nessun dato della coda`);
      }
    }
    // La lista pratiche resta com'era per la rete commerciale
    assert.equal((await chiama(`/api/backoffice/pratiche-avanzate?contratto_grenke=${PREFISSO}`, { utente: agente.id })).status, 200);
    const r = await chiama(`/api/backoffice/pratiche-dettaglio/${SCA.id}/registra-pagamento`, { utente: agente.id, metodo: 'POST', body: {} });
    assert.equal(r.status, 403);
    const s = await chiama(`/api/backoffice/pratiche-dettaglio/${DER.id}/scadenze/anteprima`, {
      utente: agente.id, metodo: 'POST', body: { azione: 'REVOCA', campo: 'TERMINE_PAGAMENTO' },
    });
    assert.equal(s.status, 403);
  });

  await t.test('la deroga scade a mezzanotte di Roma: da li\' «Verificare accredito in banca»', async () => {
    adesso('2026-12-16T22:59:59.999Z'); // 23:59:59.999 a Roma
    assert.equal(riga((await coda()).items, DER).incasso.verificare_accredito, false);
    adesso('2026-12-16T23:00:00.000Z'); // mezzanotte del 17/12 a Roma
    const c = await coda();
    assert.deepEqual(riga(c.items, DER).termine_pagamento, { ultimo_giorno: '2026-12-16', deroga: true, scaduto: true });
    assert.equal(riga(c.items, DER).incasso.verificare_accredito, true);
    assert.equal(c.conteggi.VERIFICARE_ACCREDITO, 2);
    adesso('2026-12-17T09:00:00Z');
  });

  await t.test('registrato l\'accredito dalla scheda, la riga passa a «Incasso registrato»', async () => {
    const prima = await prisma.audit_Event.count({ where: { contratto_eol_id: SCA.id } });
    const r = await chiama(`/api/backoffice/pratiche-dettaglio/${SCA.id}/registra-pagamento`, {
      utente: backoffice.id, metodo: 'POST', body: { riferimento: 'CRO fixture' },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const c = await coda();
    assert.equal(riga(c.items, SCA).stato, 'RIACQUISTO_PAGATO');
    assert.equal(riga(c.items, SCA).incasso.stato, 'INCASSO_REGISTRATO');
    assert.equal(riga(c.items, SCA).incasso.verificare_accredito, false);
    assert.equal(riga(c.items, SCA).incasso.metodo, 'BONIFICO');
    assert.equal(riga(c.items, SCA).incasso.importo, riga(c.items, SCA).importo_atteso.totale, 'incassato l\'importo atteso');
    assert.ok(await prisma.audit_Event.count({ where: { contratto_eol_id: SCA.id } }) > prima, 'registrazione tracciata');
    // La ricevuta e' andata solo al provider finto
    assert.ok(inviate.every(m => m.to.endsWith('@example.test')));
    // Il riquadro «scadenza Grenke» della dashboard usa gli stessi stati
    const d = await chiama('/api/backoffice/dashboard/scadenza-grenke', { utente: backoffice.id });
    assert.equal(d.status, 200);
  });

  // Lettura pura: la coda non scrive nulla
  await t.test('la coda e\' in sola lettura', async () => {
    const conta = async () => ({
      com: await prisma.comunicazione.count(), audit: await prisma.audit_Event.count(),
      pag: await prisma.pagamento.count(), mod: await prisma.scadenza_Modifica.count(),
      token: (await prisma.contratto_EOL.findMany({ where: { contratto_grenke_id: { startsWith: PREFISSO } }, select: { token_accesso_cliente: true, stato: true } })),
    });
    const prima = await conta();
    inviate.length = 0;
    for (const f of ['', '&incasso=VERIFICARE_ACCREDITO', '&esito_richiesta=NESSUNA', '&termine=APERTO']) await coda(f);
    assert.deepEqual(await conta(), prima);
    assert.equal(inviate.length, 0);
  });
});
