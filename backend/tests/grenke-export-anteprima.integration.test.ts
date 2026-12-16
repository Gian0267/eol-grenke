import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { isolaDaServiziEsterni, verificaIsolamento } from './isolamento-test.js';

// Sprint 2C — anteprima dei controlli prima dell'export Grenke, su PostgreSQL
// locale con provider email finti. Dati sintetici, nessun invio vero.
//
// Usa il database dei pagamenti: l'anteprima non avvia lo scheduler e la
// suite guarda solo le sue pratiche (scadenze in un mese tutto suo).
const database = process.env.EOL_PAGAMENTI_TEST_DB_URL;

test('anteprima export Grenke: atteso, incassato, verso Grenke e controlli', { skip: !database }, async t => {
  const url = new URL(database!);
  assert.equal(url.hostname, '127.0.0.1');
  isolaDaServiziEsterni(url.href, { NODE_ENV: 'test', JWT_SECRET: 'jwt_fixture_export', FRONTEND_URL: 'https://eol.example.test' });

  const provider = await import('../src/providers/notification/email.provider.js');
  const inviate: string[] = [];
  provider.SmtpEmailProvider.prototype.send = provider.SmtpEmailProvider.prototype.sendWithAttachment = async function (to: string) {
    inviate.push(to);
    return { success: true, messageId: 'finto' };
  };
  for (const Vero of [provider.ResendEmailProvider, provider.PecEmailProvider]) {
    Vero.prototype.send = Vero.prototype.sendWithAttachment = async () => { throw new Error('Provider reale raggiunto in un test'); };
  }

  const { prisma } = await import('../src/lib/db.js');
  verificaIsolamento(url.href);
  const config = await import('../src/services/config.service.js');
  const { importiRiacquisto } = await import('../src/services/pricing.service.js');
  const { previewExport } = await import('../src/services/grenke-export.service.js');
  const { default: express } = await import('express');
  const jwt = (await import('jsonwebtoken')).default;
  const advancedRoutes = (await import('../src/routes/backoffice-advanced.routes.js')).default;
  const clienteRoutes = (await import('../src/routes/cliente.routes.js')).default;

  const app = express();
  app.use(express.json());
  app.use('/api/backoffice', advancedRoutes);
  app.use('/api/cliente', clienteRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await prisma.$disconnect();
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T10:00:00Z') });

  const imposta = async (chiave: string, valore: string) => {
    await prisma.impostazione.upsert({
      where: { chiave },
      create: { chiave, valore, tipo: 'NUMERO', categoria: 'FIXTURE', label: chiave, descrizione: 'Fixture', valore_default: valore },
      update: { valore },
    });
    config.invalidateCache();
  };
  await imposta('pricing.iva_percentuale', '22');
  await imposta('sconto_nuovo_noleggio.percentuale', '15');

  const utente = async (ruolo: string) => prisma.utente_NSM.create({
    data: { nome: ruolo, cognome: 'Fixture', email: `${ruolo.toLowerCase()}-${randomUUID()}@example.test`, password: 'x', ruolo },
  });
  const backoffice = await utente('BACKOFFICE_INTERNO');
  const admin = await utente('ADMIN');

  // Un mese di scadenze solo per questa suite, in un anno che nessun'altra usa
  const anno = 2090 + Math.floor(Math.random() * 9);
  const mese = String(1 + Math.floor(Math.random() * 12)).padStart(2, '0');
  const DA = `${anno}-${mese}-01`, A = `${anno}-${mese}-28`;
  const scad = (g: number) => new Date(`${anno}-${mese}-${String(g).padStart(2, '0')}T00:00:00Z`);
  const PREFISSO = `G-EXP-${randomUUID().slice(0, 6)}`;
  const BENI = JSON.stringify([
    { descrizione: 'iPhone 15', seriale: 'S1' }, { descrizione: 'iPhone 15', seriale: 'S2' }, { descrizione: 'iPad', seriale: 'S3' },
  ]);

  const nomi = new Map<string, string>();
  const pratica = async (nome: string, o: { stato?: string; giorno?: number; ambiente?: string; scadenza?: Date; scontoFirmato?: boolean } = {}) => {
    const ambiente = o.ambiente ?? 'LIVE';
    const p = await prisma.contratto_EOL.create({
      data: {
        ambiente, contratto_nsm_id: `NSM-${PREFISSO}-${nome}`, contratto_grenke_id: `${PREFISSO}-${nome}`,
        cliente: { create: { ambiente, ragione_sociale: `Export ${nome} Srl`, email: `${nome.toLowerCase()}-${randomUUID().slice(0, 6)}@example.test`, piva: `P${PREFISSO}${nome}` } },
        data_stipula: new Date('2087-01-01T00:00:00Z'), data_scadenza: o.scadenza ?? scad(o.giorno ?? 10),
        canone_mensile: 30, numero_mesi: 36, monte_canoni: 1080, beni_json: BENI,
        pricing_riacquisto: 200, pricing_grenke: 80, margine_lordo: 120, valore_gift_card: 0,
        stato: o.stato ?? 'DECISIONE_RIACQUISTO', origine: 'Fixture', data_importazione: new Date(),
        stato_riconciliazione: 'RICONCILIATO_AUTO',
        nuovo_noleggio_spedito_il: o.scontoFirmato ? new Date(`${anno - 1}-01-01T10:00:00Z`) : null,
        sconto_riscatto_percentuale: o.scontoFirmato ? 15 : null,
        deroga_limite_sconto_giorno: o.scontoFirmato ? `${anno}-12-31` : null,
      },
    });
    await prisma.decisione_Cliente.create({ data: { contratto_eol_id: p.id, opzione_scelta: 'RIACQUISTO', otp_verificato: true, otp_metodo: 'EMAIL' } });
    nomi.set(p.id, nome);
    return p;
  };
  const chiama = async (path: string, o: { utente?: string; metodo?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(o.headers ?? {}) };
    if (o.utente) headers['x-user-id'] = o.utente;
    const r = await fetch(base + path, { method: o.metodo ?? 'GET', headers, body: o.body ? JSON.stringify(o.body) : undefined });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  };
  const ok = async (path: string, o: Parameters<typeof chiama>[1] = {}) => {
    const r = await chiama(path, o);
    assert.ok(r.status < 300, `${o.metodo ?? 'GET'} ${path} → ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const cliente = (p: { id: string; cliente_id: string }) => ({
    authorization: `Bearer ${jwt.sign({ contratto_eol_id: p.id, cliente_id: p.cliente_id }, 'jwt_fixture_export', { expiresIn: '30d' })}`,
  });
  const dichiara = (p: { id: string; cliente_id: string }) => ok('/api/cliente/decisione/riacquisto/bonifico-dichiarato', { metodo: 'POST', headers: cliente(p) });
  const registra = (p: { id: string }) => ok(`/api/backoffice/pratiche-dettaglio/${p.id}/registra-pagamento`, { utente: backoffice.id, metodo: 'POST', body: { riferimento: 'CRO fixture' } });
  const parziale = (p: { id: string }, prezzo: number) => ok(`/api/backoffice/pratiche-dettaglio/${p.id}/beni-riacquisto`, {
    utente: backoffice.id, metodo: 'POST', body: { esclusi: [2], pricing_riacquisto: prezzo },
  });
  const pagamento = (id: string, stato: string, metodo: string, totale: number) => prisma.pagamento.create({
    data: {
      contratto_eol_id: id, importo_netto: Math.round(totale / 1.22 * 100) / 100, importo_iva: Math.round((totale - totale / 1.22) * 100) / 100,
      importo_totale: totale, metodo, stato, natura_giuridica: 'AZIENDA',
      data_iniziato: new Date('2026-12-10T09:00:00Z'), data_completato: stato === 'COMPLETATO' ? new Date('2026-12-10T09:00:00Z') : null,
    },
  });

  // ─── Dati sintetici: i flussi veri dove esistono ───
  // Riacquisto totale pagato con bonifico: tutto coerente
  const TOT = await pratica('TOT', { giorno: 3 });
  await dichiara(TOT); await registra(TOT);
  // Riacquisto parziale (2 di 3 dispositivi a 150), poi bonifico: coerente, a Grenke il contratto intero
  const PAR = await pratica('PAR', { giorno: 4 });
  await parziale(PAR, 150); await dichiara(PAR); await registra(PAR);
  // Bonifico dichiarato a prezzo pieno, POI il backoffice rende il riacquisto parziale: si registra l'importo dichiarato
  const PAR_DOPO = await pratica('PARDOPO', { giorno: 5 });
  await dichiara(PAR_DOPO); await parziale(PAR_DOPO, 150); await registra(PAR_DOPO);
  // Bonifico dichiarato con lo sconto per nuovo noleggio, POI lo sconto e' revocato: incassato meno del dovuto
  const SCO = await pratica('SCO', { giorno: 6, scontoFirmato: true });
  await dichiara(SCO);
  await ok(`/api/backoffice/pratiche-dettaglio/${SCO.id}/nuovo-noleggio-spedito`, { utente: backoffice.id, metodo: 'POST', body: { annulla: true } });
  await registra(SCO);
  // Riacquisto pagato senza nessun incasso registrato (stato cambiato fuori dal flusso di pagamento)
  const MANC = await pratica('MANC', { giorno: 7, stato: 'RIACQUISTO_PAGATO' });
  // Due incassi: carta e bonifico
  const DOPPIO = await pratica('DOPPIO', { giorno: 8, stato: 'RIACQUISTO_PAGATO' });
  await pagamento(DOPPIO.id, 'COMPLETATO', 'STRIPE', 244);
  await pagamento(DOPPIO.id, 'COMPLETATO', 'BONIFICO', 244);
  // Carta rifiutata e poi pagata: il rifiuto non e' un incasso
  const CARTA = await pratica('CARTA', { giorno: 9, stato: 'RIACQUISTO_PAGATO' });
  await pagamento(CARTA.id, 'FALLITO', 'STRIPE', 244);
  await pagamento(CARTA.id, 'COMPLETATO', 'STRIPE', 244);
  // Fuori dal file: non pagate, una con bonifico dichiarato, una con incasso ma stato non aggiornato
  const NONPAG = await pratica('NONPAG', { giorno: 11 });
  const DICH = await pratica('DICH', { giorno: 12, stato: 'DECISIONE_RIACQUISTO_IN_CORSO' });
  await dichiara(DICH);
  const INC_FUORI = await pratica('INCFUORI', { giorno: 13 });
  await pagamento(INC_FUORI.id, 'COMPLETATO', 'STRIPE', 244);
  // Escluse dall'anteprima come dall'export: fuori periodo, ambiente TEST, altra fase
  await pratica('FUORIPERIODO', { stato: 'RIACQUISTO_PAGATO', scadenza: new Date(`${anno + 1}-${mese}-10T00:00:00Z`) });
  await pratica('TST', { giorno: 10, stato: 'RIACQUISTO_PAGATO', ambiente: 'TEST' });
  await pratica('ALTRA', { giorno: 10, stato: 'COMUNICAZIONE_INVIATA' });

  type Riga = any;
  const anteprima = async (u = backoffice.id, headers: Record<string, string> = {}) =>
    ok(`/api/backoffice/grenke-export/anteprima-controlli?da=${DA}&a=${A}`, { utente: u, headers });
  const a0 = await anteprima();
  const per = (rs: Riga[]) => new Map(rs.map((r: Riga) => [nomi.get(r.contratto_id), r]));
  const cand = per(a0.candidate);
  const fuori = per(a0.fuori_file);
  const codici = (r: Riga) => r.controlli.map((c: { codice: string }) => c.codice);

  await t.test('stessa selezione e stessi importi verso Grenke dell\'export', async () => {
    const preview = await previewExport(DA, A, 'LIVE');
    assert.deepEqual(a0.candidate.map((r: Riga) => r.contratto_id), preview.map(r => r.contratto_id));
    assert.deepEqual([...cand.keys()], ['TOT', 'PAR', 'PARDOPO', 'SCO', 'MANC', 'DOPPIO', 'CARTA']);
    for (const p of preview) {
      const r = a0.candidate.find((x: Riga) => x.contratto_id === p.contratto_id);
      assert.deepEqual(r.grenke, { netto: p.importo_netto, iva: p.importo_iva, totale: p.importo_totale, note: p.note }, nomi.get(p.contratto_id));
    }
    assert.deepEqual([...fuori.keys()], ['NONPAG', 'DICH', 'INCFUORI']);
  });

  await t.test('importo atteso: lo stesso calcolo dell\'area cliente e del checkout', async () => {
    for (const r of [...a0.candidate, ...a0.fuori_file]) {
      const i = await importiRiacquisto(await prisma.contratto_EOL.findUniqueOrThrow({ where: { id: r.contratto_id } }));
      assert.deepEqual([r.atteso.netto, r.atteso.iva, r.atteso.totale], [i.importo_netto, i.importo_iva, i.importo_totale], nomi.get(r.contratto_id));
    }
  });

  await t.test('riacquisto totale: atteso, incassato e Grenke', () => {
    const r = cand.get('TOT')!;
    assert.deepEqual(r.atteso, { netto: 200, iva: 44, totale: 244, prezzo_concordato: false, sconto_nuovo_noleggio: false });
    assert.equal(r.incasso.totale, 244);
    assert.deepEqual(r.incasso.metodi, ['BONIFICO']);
    assert.deepEqual(r.grenke, { netto: 80, iva: 17.6, totale: 97.6, note: '' });
    assert.equal(r.riacquisto_parziale, null);
    assert.deepEqual(r.controlli, []);
    assert.deepEqual(cand.get('CARTA')!.controlli, [], 'la carta rifiutata non conta');
  });

  await t.test('riacquisto parziale: il cliente paga la sua parte, a Grenke il contratto intero', () => {
    const r = cand.get('PAR')!;
    assert.deepEqual(r.atteso, { netto: 150, iva: 33, totale: 183, prezzo_concordato: true, sconto_nuovo_noleggio: false });
    assert.equal(r.incasso.totale, 183);
    assert.deepEqual(r.riacquisto_parziale, { dispositivi_cliente: 2, dispositivi_totali: 3 });
    assert.deepEqual([r.grenke.netto, r.grenke.totale], [80, 97.6]);
    assert.match(r.grenke.note, /2 di 3 dispositivi/);
    assert.deepEqual(r.controlli, [], 'parziale ma coerente: nessun controllo');
  });

  await t.test('incassi discordanti, parziali, mancanti e multipli, con il motivo', () => {
    // Dichiarato a 244, poi reso parziale a 150 (183 IVA incl.): registrato 244
    const pd = cand.get('PARDOPO')!;
    assert.deepEqual([pd.atteso.totale, pd.incasso.totale], [183, 244]);
    assert.deepEqual(codici(pd), ['INCASSO_DISCORDANTE']);
    assert.match(pd.controlli[0].motivo, /€ 61,00 in più/);
    // Dichiarato con lo sconto (170 + IVA = 207,40), sconto revocato: atteso 244
    const sc = cand.get('SCO')!;
    assert.deepEqual([sc.atteso.totale, sc.incasso.totale], [244, 207.4]);
    assert.deepEqual(codici(sc), ['INCASSO_PARZIALE']);
    assert.match(sc.controlli[0].motivo, /mancano € 36,60/);
    assert.deepEqual(codici(cand.get('MANC')!), ['INCASSO_MANCANTE']);
    assert.equal(cand.get('MANC')!.incasso.numero, 0);
    assert.deepEqual(codici(cand.get('DOPPIO')!), ['INCASSI_MULTIPLI', 'INCASSO_DISCORDANTE']);
    assert.equal(cand.get('DOPPIO')!.incasso.totale, 488);
    for (const r of a0.candidate) for (const c of r.controlli) assert.ok(c.motivo.length > 20, `${nomi.get(r.contratto_id)} senza motivo`);
  });

  await t.test('fuori dal file: non pagate, bonifico da verificare, incasso con stato non aggiornato', () => {
    assert.deepEqual(codici(fuori.get('NONPAG')!), ['NON_PAGATO']);
    assert.deepEqual(codici(fuori.get('DICH')!), ['NON_PAGATO']);
    assert.equal(fuori.get('DICH')!.incasso.bonifico_dichiarato, 244);
    assert.match(fuori.get('DICH')!.controlli[0].motivo, /bonifico di € 244,00 da verificare/);
    assert.deepEqual(codici(fuori.get('INCFUORI')!), ['INCASSO_FUORI_FILE']);
    for (const r of a0.fuori_file) assert.equal(r.nel_file, false);
  });

  await t.test('riepilogo e regola da confermare', () => {
    assert.equal(a0.riepilogo.candidate, 7);
    assert.equal(a0.riepilogo.candidate_con_controlli, 4);
    assert.equal(a0.riepilogo.fuori_file, 3);
    assert.deepEqual(a0.riepilogo.per_codice, {
      INCASSO_DISCORDANTE: 2, INCASSO_PARZIALE: 1, INCASSO_MANCANTE: 1, INCASSI_MULTIPLI: 1, NON_PAGATO: 2, INCASSO_FUORI_FILE: 1,
    });
    const somma = (f: (r: Riga) => number) => Math.round(a0.candidate.reduce((t: number, r: Riga) => t + f(r) * 100, 0)) / 100;
    assert.equal(a0.riepilogo.totale_atteso, somma(r => r.atteso.totale));
    assert.equal(a0.riepilogo.totale_incassato, somma(r => r.incasso.totale));
    assert.equal(a0.riepilogo.totale_grenke, somma(r => r.grenke.totale));
    assert.equal(a0.riepilogo.totale_grenke, 683.2, "7 contratti × 97,60");
    assert.match(a0.regola_da_confermare, /non è confermata/);
  });

  await t.test('permessi: solo Backoffice interno e Admin, gli altri 403 senza dati', async () => {
    assert.deepEqual(await anteprima(admin.id), a0, 'Admin vede la stessa anteprima');
    for (const ruolo of ['AGENTE', 'JUNIOR_AGENT', 'CAPO_AREA', 'GROUP_MANAGER', 'AGENZIA']) {
      const u = await utente(ruolo);
      for (const q of [`?da=${DA}&a=${A}`, '', '?da=x&a=y']) {
        const r = await chiama(`/api/backoffice/grenke-export/anteprima-controlli${q}`, { utente: u.id });
        assert.equal(r.status, 403, `${ruolo} ${q}`);
        assert.deepEqual(Object.keys(r.body), ['error']);
      }
    }
    assert.equal((await chiama(`/api/backoffice/grenke-export/anteprima-controlli?da=${DA}&a=${A}`)).status, 401);
    for (const q of ['', `?da=${DA}`, `?da=${DA}&a=31-12-2026`, '?da=2026-13-45&a=2026-12-31']) {
      assert.equal((await chiama(`/api/backoffice/grenke-export/anteprima-controlli${q}`, { utente: backoffice.id })).status, 400, q);
    }
    // Vista TEST: solo le pratiche TEST
    const tst = await anteprima(admin.id, { 'x-ambiente': 'TEST' });
    assert.deepEqual(tst.candidate.map((r: Riga) => nomi.get(r.contratto_id)), ['TST']);
  });

  await t.test('sola lettura: nessuna scrittura, nessun invio', async () => {
    const conta = async () => [
      await prisma.pagamento.count(), await prisma.audit_Event.count(), await prisma.comunicazione.count(),
      JSON.stringify(await prisma.contratto_EOL.findMany({ where: { contratto_grenke_id: { startsWith: PREFISSO } }, orderBy: { id: 'asc' } })),
    ];
    const prima = await conta();
    const mail = inviate.length;
    await anteprima(); await anteprima(admin.id);
    assert.deepEqual(await conta(), prima);
    assert.equal(inviate.length, mail);
    assert.ok(inviate.every(m => m.endsWith('@example.test')));
  });
});
