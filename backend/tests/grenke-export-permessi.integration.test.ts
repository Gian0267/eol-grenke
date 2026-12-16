import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { isolaDaServiziEsterni, verificaIsolamento } from './isolamento-test.js';

// Sprint 2C — tutte le rotte dell'export Grenke riservate a BACKOFFICE_INTERNO
// e ADMIN, lato server. PostgreSQL locale, dati sintetici, nessun invio.
// Usa il database dei pagamenti (niente scheduler) e un mese tutto suo.
const database = process.env.EOL_PAGAMENTI_TEST_DB_URL;

test('export Grenke: rotte protette, file scaricabile solo dalla rotta protetta, contenuto invariato', { skip: !database }, async t => {
  const url = new URL(database!);
  assert.equal(url.hostname, '127.0.0.1');
  isolaDaServiziEsterni(url.href, { NODE_ENV: 'test', JWT_SECRET: 'jwt_fixture_export_permessi', FRONTEND_URL: 'https://eol.example.test' });

  const provider = await import('../src/providers/notification/email.provider.js');
  for (const P of [provider.SmtpEmailProvider, provider.ResendEmailProvider, provider.PecEmailProvider]) {
    P.prototype.send = P.prototype.sendWithAttachment = async () => { throw new Error('Nessun invio atteso in questa suite'); };
  }

  const { prisma } = await import('../src/lib/db.js');
  verificaIsolamento(url.href);
  const { previewExport, percorsoFileExport } = await import('../src/services/grenke-export.service.js');
  const XLSX = (await import('xlsx')).default;
  const { default: express } = await import('express');
  const advancedRoutes = (await import('../src/routes/backoffice-advanced.routes.js')).default;

  const app = express();
  app.use(express.json());
  app.use('/api/backoffice', advancedRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const generati: string[] = [];
  t.after(async () => {
    for (const f of generati) { const p = percorsoFileExport(f); if (p && existsSync(p)) unlinkSync(p); }
    server.closeAllConnections();
    server.close();
    await prisma.$disconnect();
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T10:00:00Z') });

  const utente = async (ruolo: string) => prisma.utente_NSM.create({
    data: { nome: ruolo, cognome: 'Fixture', email: `${ruolo.toLowerCase()}-${randomUUID()}@example.test`, password: 'x', ruolo },
  });
  const AMMESSI = { BACKOFFICE_INTERNO: await utente('BACKOFFICE_INTERNO'), ADMIN: await utente('ADMIN') };
  const ESCLUSI = ['AGENTE', 'JUNIOR_AGENT', 'CAPO_AREA', 'GROUP_MANAGER', 'AGENZIA'];
  const esclusi: Record<string, { id: string }> = {};
  for (const r of ESCLUSI) esclusi[r] = await utente(r);

  // Dati: un mese di un anno che nessun'altra suite usa
  const anno = 2100 + Math.floor(Math.random() * 50);
  const mese = String(1 + Math.floor(Math.random() * 12)).padStart(2, '0');
  const DA = `${anno}-${mese}-01`, A = `${anno}-${mese}-28`;
  const PREFISSO = `G-PERM-${randomUUID().slice(0, 6)}`;
  const BENI = JSON.stringify([{ descrizione: 'iPhone', seriale: 'A' }, { descrizione: 'iPad', seriale: 'B' }]);
  const pratica = async (nome: string, giorno: number, grenke: number, o: { stato?: string; esclusi?: string; pagato?: number[] } = {}) => {
    const p = await prisma.contratto_EOL.create({
      data: {
        ambiente: 'LIVE', contratto_nsm_id: `NSM-${PREFISSO}-${nome}`, contratto_grenke_id: `${PREFISSO}-${nome}`,
        cliente: { create: { ambiente: 'LIVE', ragione_sociale: `Perm ${nome} Srl`, email: `${nome.toLowerCase()}-${randomUUID().slice(0, 6)}@example.test`, piva: `P${PREFISSO}${nome}` } },
        data_stipula: new Date('2097-01-01T00:00:00Z'), data_scadenza: new Date(`${anno}-${mese}-${String(giorno).padStart(2, '0')}T00:00:00Z`),
        canone_mensile: 30, numero_mesi: 36, monte_canoni: 1080, beni_json: BENI, beni_esclusi_json: o.esclusi ?? null,
        pricing_riacquisto: grenke * 2, pricing_grenke: grenke, margine_lordo: grenke, valore_gift_card: 0,
        stato: o.stato ?? 'RIACQUISTO_PAGATO', origine: 'Fixture', data_importazione: new Date(), stato_riconciliazione: 'RICONCILIATO_AUTO',
      },
    });
    for (const tot of o.pagato ?? []) {
      await prisma.pagamento.create({ data: {
        contratto_eol_id: p.id, importo_netto: tot / 1.22, importo_iva: tot - tot / 1.22, importo_totale: tot, metodo: 'BONIFICO',
        stato: 'COMPLETATO', natura_giuridica: 'AZIENDA', data_iniziato: new Date('2026-12-01T09:00:00Z'), data_completato: new Date('2026-12-01T09:00:00Z'),
      } });
    }
    return p;
  };
  await pratica('TOTALE', 3, 410.25, { pagato: [1001.01] });
  await pratica('PARZIALE', 5, 520, { esclusi: '[1]', pagato: [1268.8] });
  await pratica('MANCANTE', 7, 200);                          // anomalia: entra comunque nel file
  await pratica('DOPPIO', 9, 150, { pagato: [366, 366] });     // anomalia: entra comunque nel file
  await pratica('NONPAGATA', 11, 180, { stato: 'DECISIONE_RIACQUISTO' }); // fuori dal file

  const chiama = async (path: string, o: { utente?: string; metodo?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (o.utente) headers['x-user-id'] = o.utente;
    const r = await fetch(base + path, { method: o.metodo ?? 'GET', headers, body: o.body ? JSON.stringify(o.body) : undefined });
    const tipo = r.headers.get('content-type') ?? '';
    const body = tipo.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer());
    return { status: r.status, body: body as any, tipo, disposition: r.headers.get('content-disposition') };
  };
  const ROTTE = (file: string) => [
    { metodo: 'GET', path: `/api/backoffice/grenke-export/preview?da=${DA}&a=${A}` },
    { metodo: 'GET', path: `/api/backoffice/grenke-export/anteprima-controlli?da=${DA}&a=${A}` },
    { metodo: 'POST', path: '/api/backoffice/grenke-export/genera', body: { da: DA, a: A, esclusi: [] } },
    { metodo: 'GET', path: '/api/backoffice/grenke-export/storico' },
    { metodo: 'GET', path: `/api/backoffice/grenke-export/download/${file}` },
  ];
  const leggiFoglio = (buf: Buffer) => {
    const wb = XLSX.read(buf);
    return { fogli: wb.SheetNames, righe: XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[wb.SheetNames[0]!]!, { header: 1, raw: true }) };
  };
  const atteso = async () => {
    const preview = await previewExport(DA, A, 'LIVE');
    return [
      ['Numero contratto Grenke', 'Contratto NSM', 'Ragione sociale', 'P.IVA', 'Data scadenza', 'Importo riacquisto netto', 'IVA', 'Totale', 'Stato pagamento cliente', 'Note'],
      ...preview.map(r => [r.contratto_grenke_id, r.contratto_nsm_id, r.ragione_sociale, r.piva, r.data_scadenza, r.importo_netto, r.importo_iva, r.importo_totale, r.stato_pagamento, r.note]),
    ];
  };
  const conteggioAudit = () => prisma.audit_Event.count({ where: { azione: 'LISTA_RIACQUISTI_GENERATA' } });
  const fileNellaCartella = (dir: string) => (existsSync(dir) ? readdirSync(dir).length : 0);

  // ─── Ruoli autorizzati: tutto funziona ───
  const scaricati: Record<string, ReturnType<typeof leggiFoglio>> = {};
  let unFile = '';
  let cartella = '';
  await t.test('Backoffice interno e Admin: anteprima, controlli, generazione, storico e download', async () => {
    for (const [ruolo, u] of Object.entries(AMMESSI)) {
      const p = await chiama(`/api/backoffice/grenke-export/preview?da=${DA}&a=${A}`, { utente: u.id });
      assert.equal(p.status, 200, ruolo);
      assert.deepEqual(p.body.map((r: any) => r.contratto_grenke_id.split('-').at(-1)), ['TOTALE', 'PARZIALE', 'MANCANTE', 'DOPPIO'], `${ruolo}: selezione del lotto invariata, anomalie comprese`);
      const c = await chiama(`/api/backoffice/grenke-export/anteprima-controlli?da=${DA}&a=${A}`, { utente: u.id });
      assert.equal(c.status, 200, ruolo);
      assert.equal(c.body.riepilogo.candidate_con_controlli, 2, `${ruolo}: anomalie mostrate nell'anteprima`);

      t.mock.timers.tick(2000); // nomi di file diversi per i due ruoli (risoluzione al secondo)
      const g = await chiama('/api/backoffice/grenke-export/genera', { utente: u.id, metodo: 'POST', body: { da: DA, a: A, esclusi: [] } });
      assert.equal(g.status, 200, `${ruolo} genera: ${JSON.stringify(g.body)}`);
      assert.deepEqual(Object.keys(g.body).sort(), ['filename', 'righe', 'success'], 'nessun percorso del server nella risposta');
      assert.equal(g.body.righe, 4);
      generati.push(g.body.filename);
      unFile = g.body.filename;
      cartella = percorsoFileExport(unFile)!.replace(/\/[^/]+$/, '');

      const s = await chiama('/api/backoffice/grenke-export/storico', { utente: u.id });
      assert.equal(s.status, 200);
      assert.ok(s.body.some((f: any) => f.filename === g.body.filename), `${ruolo}: file nello storico`);

      const d = await chiama(`/api/backoffice/grenke-export/download/${g.body.filename}`, { utente: u.id });
      assert.equal(d.status, 200, ruolo);
      assert.match(d.tipo, /spreadsheetml/);
      assert.equal(d.disposition, `attachment; filename="${g.body.filename}"`);
      scaricati[ruolo] = leggiFoglio(d.body);
    }
  });

  await t.test('l\'Excel mantiene righe e valori: quelli della selezione, uguali per i due ruoli', async () => {
    const righe = await atteso();
    for (const [ruolo, f] of Object.entries(scaricati)) {
      assert.deepEqual(f.fogli, ['Riacquisti'], ruolo);
      assert.deepEqual(f.righe, righe, ruolo);
    }
    assert.deepEqual(scaricati.BACKOFFICE_INTERNO, scaricati.ADMIN);
    // I valori attesi, scritti a mano: contratto intero verso Grenke anche nel parziale
    const corpo = righe.slice(1).map(r => [String(r[0]).split('-').at(-1), r[5], r[6], r[7], r[8], r[9]]);
    assert.deepEqual(corpo, [
      ['TOTALE', 410.25, 90.26, 500.51, 'COMPLETATO', ''],
      ['PARZIALE', 520, 114.4, 634.4, 'COMPLETATO', 'Riacquisto cliente parziale (1 di 2 dispositivi): acquisto da Grenke integrale'],
      ['MANCANTE', 200, 44, 244, 'N/D', ''],
      ['DOPPIO', 150, 33, 183, 'COMPLETATO', ''],
    ]);
  });

  // ─── Ruoli non autorizzati: 403 su ogni rotta, senza effetti ───
  await t.test('gli altri ruoli: 403 senza dati su ogni rotta, nessun file e nessun audit', async () => {
    const audit = await conteggioAudit();
    const nFile = fileNellaCartella(cartella);
    for (const ruolo of ESCLUSI) {
      for (const r of ROTTE(unFile)) {
        const x = await chiama(r.path, { utente: esclusi[ruolo]!.id, metodo: r.metodo, body: r.body });
        assert.equal(x.status, 403, `${ruolo} ${r.metodo} ${r.path}`);
        assert.deepEqual(Object.keys(x.body), ['error'], `${ruolo} ${r.path}: nessun dato`);
      }
      // anche con parametri sbagliati o file inesistenti: 403 prima di tutto
      for (const path of ['/api/backoffice/grenke-export/preview', '/api/backoffice/grenke-export/download/x.xlsx', '/api/backoffice/grenke-export/qualunque']) {
        assert.equal((await chiama(path, { utente: esclusi[ruolo]!.id })).status, 403, `${ruolo} ${path}`);
      }
    }
    assert.equal(await conteggioAudit(), audit, 'nessuna generazione registrata');
    assert.equal(fileNellaCartella(cartella), nFile, 'nessun file scritto');
  });

  await t.test('senza sessione: 401 su ogni rotta', async () => {
    for (const r of ROTTE(unFile)) {
      assert.equal((await chiama(r.path, { metodo: r.metodo, body: r.body })).status, 401, `${r.metodo} ${r.path}`);
    }
  });

  // ─── Download: solo i file dell'export, solo dalla rotta protetta ───
  await t.test('download: nomi non generati dall\'export rifiutati, nessuna uscita dalla cartella', async () => {
    const bo = AMMESSI.BACKOFFICE_INTERNO.id;
    const dl = (nome: string) => chiama(`/api/backoffice/grenke-export/download/${nome}`, { utente: bo });
    for (const nome of [
      `lista_riacquisti_x%2F..%2F..%2Fpdfs%2Fa.xlsx`,
      `lista_riacquisti_202612_2026-12-16T10-00-00.xlsx%2F..%2F..%2Fa.xlsx`,
      `..%2F..%2F..%2Fpackage.json`,
      `lista_riacquisti_.xlsx`,
      `lista_riacquisti_202612_x.xlsx`,
      `TEST_${unFile}`,
    ]) {
      const r = await dl(nome);
      assert.ok(r.status === 400 || r.status === 404, `${nome} → ${r.status}`);
      assert.ok(!Buffer.isBuffer(r.body), `${nome}: nessun contenuto`);
    }
    // Nome valido ma file inesistente
    assert.equal((await dl('lista_riacquisti_209901_2099-01-01T00-00-00.xlsx')).status, 404);
    assert.equal(percorsoFileExport('../a.xlsx'), null);
    assert.equal(percorsoFileExport(`sub/${unFile}`), null);
    assert.ok(percorsoFileExport(unFile)?.endsWith(`/grenke-exports/${unFile}`));
  });
});
