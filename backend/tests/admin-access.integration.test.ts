import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { isolaDaServiziEsterni, verificaIsolamento } from './isolamento-test.js';
import bcrypt from 'bcryptjs';
import express from 'express';
import session from 'express-session';
import passport from 'passport';

const database = process.env.EOL_ADMIN_TEST_DB_URL;

test('accesso amministrativo con sessioni Passport e PostgreSQL locale', { skip: !database }, async t => {
  const url = new URL(database!);
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/eol_admin_test');
  assert.equal(url.search, '');
  isolaDaServiziEsterni(url.href);

  const { prisma } = await import('../src/lib/db.js');
  verificaIsolamento(url.href);
  const { default: authRoutes } = await import('../src/routes/auth.routes.js');
  const { default: adminRoutes } = await import('../src/routes/admin.routes.js');

  const app = express();
  app.use(express.json());
  app.use(session({
    secret: 'sessione-locale-sprint-0b-fixture',
    resave: false,
    saveUninitialized: false,
  }));
  app.use(passport.initialize());
  app.use(passport.session());
  app.use('/api/backoffice/auth', authRoutes);
  app.use('/api/admin', adminRoutes);
  app.get('/api/admin/run-scheduler', (_req, res) => res.status(204).end());
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    try {
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
    } finally {
      await prisma.$disconnect();
    }
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const password = 'Password-sintetica-sprint-0b';
  const hash = await bcrypt.hash(password, 4);
  const utente = (ruolo: string) => prisma.utente_NSM.create({
    data: {
      nome: 'Fixture',
      cognome: ruolo,
      email: `${randomUUID()}@example.test`,
      ruolo,
      password: hash,
    },
  });
  const login = async (email: string): Promise<string> => {
    const response = await fetch(`${baseUrl}/api/backoffice/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(response.status, 200);
    await response.json();
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie);
    return cookie;
  };
  const richiesta = (path: string, method = 'GET', cookie?: string, body?: unknown, ambiente?: string) =>
    fetch(`${baseUrl}/api/admin${path}`, {
      method,
      headers: {
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(ambiente ? { 'x-ambiente': ambiente } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  const status = async (response: Promise<Response>, expected: number) => {
    const result = await response;
    assert.equal(result.status, expected);
    await result.arrayBuffer();
  };

  const operatori = [
    { method: 'GET', path: '/audit/fixture' },
    { method: 'GET', path: '/audit/verify/fixture' },
    { method: 'GET', path: '/audit/export/fixture' },
    { method: 'POST', path: '/scheduler/run-now' },
    { method: 'GET', path: '/scheduler/anteprima' },
    { method: 'POST', path: '/test/reset-pratiche' },
  ];
  const gestioneUtenti = [
    { method: 'GET', path: '/utenti' },
    { method: 'POST', path: '/utenti' },
    { method: 'PUT', path: '/utenti/fixture' },
    { method: 'PATCH', path: '/utenti/fixture/attivo' },
  ];
  const admin = await utente('ADMIN');
  const interno = await utente('BACKOFFICE_INTERNO');
  const agente = await utente('AGENTE');
  const cookieAdmin = await login(admin.email);
  const cookieInterno = await login(interno.email);
  const cookieAgente = await login(agente.email);

  await t.test('tutte le rotte interattive richiedono una sessione', async () => {
    for (const { path, method } of [...operatori, ...gestioneUtenti]) {
      await status(richiesta(path, method), 401);
    }
  });

  await t.test('un agente autenticato resta fuori dall’amministrazione', async () => {
    for (const { path, method } of [...operatori, ...gestioneUtenti]) {
      await status(richiesta(path, method, cookieAgente), 403);
    }
  });

  await t.test('Backoffice interno conserva l’audit e la gestione utenti è riservata ad Admin', async () => {
    await status(richiesta('/audit/fixture', 'GET', cookieInterno), 200);
    for (const { path, method } of gestioneUtenti) {
      await status(richiesta(path, method, cookieInterno), 403);
    }
    await status(richiesta('/utenti', 'GET', cookieAdmin), 200);
  });

  await t.test('Admin conserva creazione, modifica e disattivazione degli utenti', async () => {
    const creato = await richiesta('/utenti', 'POST', cookieAdmin, {
      nome: 'Nuovo',
      cognome: 'Fixture',
      email: `${randomUUID()}@example.test`,
      ruolo: 'AGENTE',
      password,
    });
    assert.equal(creato.status, 201);
    const utenteCreato = await creato.json() as { id: string };
    await status(richiesta(`/utenti/${utenteCreato.id}`, 'PUT', cookieAdmin, { nome: 'Modificato' }), 200);
    await status(richiesta(`/utenti/${utenteCreato.id}/attivo`, 'PATCH', cookieAdmin, { attivo: false }), 200);
    const utenteAggiornato = await prisma.utente_NSM.findUniqueOrThrow({ where: { id: utenteCreato.id } });
    assert.equal(utenteAggiornato.nome, 'Modificato');
    assert.equal(utenteAggiornato.attivo, false);
  });

  await t.test('un account disattivato perde l’accesso anche con un cookie esistente', async () => {
    const adminSecondario = await utente('ADMIN');
    const cookie = await login(adminSecondario.email);
    await prisma.utente_NSM.update({ where: { id: adminSecondario.id }, data: { attivo: false } });
    await status(richiesta('/utenti', 'GET', cookie), 401);
  });

  await t.test('la rotta per i job esterni resta distinta dall’amministrazione interattiva', async () => {
    await status(richiesta('/run-scheduler'), 204);
  });

  await t.test('lo scheduler interattivo rifiuta una data simulata', async () => {
    await status(richiesta('/scheduler/run-now', 'POST', cookieAdmin, { simulate_date: '2027-01-01' }), 400);
  });

  await t.test('il reset richiede la vista TEST e conserva pratiche LIVE e codici OTP', async () => {
    const creaPratica = (ambiente: 'LIVE' | 'TEST') => {
      const ref = randomUUID();
      return prisma.contratto_EOL.create({
        data: {
          ambiente,
          contratto_nsm_id: `NSM-FIXTURE-${ref}`,
          contratto_grenke_id: `GRENKE-FIXTURE-${ref}`,
          cliente: { create: { ambiente, ragione_sociale: 'Cliente sintetico', piva: ref, email: `${ref}@example.test` } },
          data_stipula: new Date('2024-01-01T12:00:00Z'),
          data_scadenza: new Date('2027-01-01T12:00:00Z'),
          canone_mensile: 30,
          numero_mesi: 36,
          monte_canoni: 1080,
          beni_json: '[]',
          pricing_riacquisto: 100,
          pricing_grenke: 50,
          margine_lordo: 50,
          valore_gift_card: 0,
          stato: 'LISTA_RICEVUTA',
          origine: 'Fixture',
          data_importazione: new Date(),
          stato_riconciliazione: 'RICONCILIATO_AUTO',
        },
      });
    };
    const [live, prova] = await Promise.all([creaPratica('LIVE'), creaPratica('TEST')]);
    const otp = await prisma.otpCode.create({
      data: { destinatario: 'otp@example.test', codice: '000000', metodo: 'EMAIL', scadenza: new Date(Date.now() + 300_000) },
    });

    await status(richiesta('/test/reset-pratiche', 'POST', cookieInterno), 403);
    assert.ok(await prisma.contratto_EOL.findUnique({ where: { id: prova.id } }));
    const reset = await richiesta('/test/reset-pratiche', 'POST', cookieInterno, undefined, 'TEST');
    assert.equal(reset.status, 200);
    const result = await reset.json() as { files: unknown[]; record_eliminati: { otp: number } };
    assert.equal(result.files.length, 2);
    assert.equal(result.record_eliminati.otp, 0);
    assert.equal(await prisma.contratto_EOL.findUnique({ where: { id: prova.id } }), null);
    assert.ok(await prisma.contratto_EOL.findUnique({ where: { id: live.id } }));
    assert.ok(await prisma.otpCode.findUnique({ where: { id: otp.id } }));
  });
});
