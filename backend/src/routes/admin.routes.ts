import { Router } from 'express';
import { requireRole } from './auth.routes.js';
import { ambienteVista, type AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { runScheduler } from '../services/scheduler.service.js';
import { anteprimaScheduler, formattaAnteprima, leggiRiferimento } from '../services/anteprima-scheduler.service.js';
import { verificaCatena } from '../services/audit.service.js';
import { generaAuditExport } from '../services/pdf.service.js';
import { resetTestData } from '../services/test-data.service.js';
import { prisma } from '../lib/db.js';
import bcrypt from 'bcryptjs';

const router = Router();
const requireBackofficeAdmin = requireRole('ADMIN', 'BACKOFFICE_INTERNO');
const requireUserAdmin = requireRole('ADMIN');

// Il controllo va sulle rotte interattive. I trigger tecnici condividono
// il prefisso /api/admin e hanno un proprio controllo in app.ts.
router.post('/scheduler/run-now', requireBackofficeAdmin, async (req, res) => {
  try {
    if (req.body?.simulate_date !== undefined) {
      res.status(400).json({ error: 'Lo scheduler operativo usa la data corrente' });
      return;
    }

    console.log('[Admin] Trigger manuale scheduler');
    const report = await runScheduler();

    res.json({ success: true, report });
  } catch (err) {
    console.error('[Admin] Errore scheduler run-now:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Errore interno' });
  }
});

// GET /api/admin/scheduler/anteprima?riferimento=2026-12-12T03:00[&formato=testo]
// Che cosa farebbe il giro notturno a quell'ora (senza fuso = ora di Roma).
// Sola lettura: funziona anche con DISABLE_SCHEDULER=1 e non scrive nulla.
router.get('/scheduler/anteprima', requireBackofficeAdmin, async (req, res) => {
  let riferimento: Date;
  try {
    riferimento = leggiRiferimento(req.query.riferimento);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Riferimento non valido' });
    return;
  }
  try {
    const anteprima = await anteprimaScheduler(riferimento);
    if (req.query.formato === 'testo') {
      res.type('text/plain; charset=utf-8').send(formattaAnteprima(anteprima));
      return;
    }
    res.json(anteprima);
  } catch (err) {
    console.error('[Admin] Errore anteprima scheduler:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Errore interno' });
  }
});

router.get('/audit/verify/:contratto_id', requireBackofficeAdmin, async (req, res) => {
  try {
    const result = await verificaCatena(req.params.contratto_id as string);
    res.json(result);
  } catch (err) {
    console.error('[Admin] Errore audit verify:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Errore interno' });
  }
});

router.get('/audit/:contratto_id', requireBackofficeAdmin, async (req, res) => {
  try {
    const eventi = await prisma.audit_Event.findMany({
      where: { contratto_eol_id: req.params.contratto_id as string },
      orderBy: { timestamp: 'asc' },
    });
    res.json(eventi);
  } catch (err) {
    console.error('[Admin] Errore audit list:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Errore interno' });
  }
});

router.get('/audit/export/:contratto_id', requireBackofficeAdmin, async (req, res) => {
  try {
    const { buffer: pdf } = await generaAuditExport(req.params.contratto_id as string);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="audit_${req.params.contratto_id}.pdf"`);
    res.send(pdf);
  } catch (err) {
    console.error('[Admin] Errore audit export:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Errore interno' });
  }
});

// ─── RESET DATI DI TEST ─────────────────────────────────────────
// Il reset opera sulle sole pratiche TEST e richiede la relativa vista.
router.post('/test/reset-pratiche', requireBackofficeAdmin, async (req, res) => {
  try {
    if (ambienteVista(req as AuthenticatedRequest) !== 'TEST') {
      res.status(403).json({ error: 'Il reset è disponibile solo nella vista TEST' });
      return;
    }

    const result = await resetTestData();
    res.json({ success: true, ...result });
  } catch (err) {
    console.log('[Admin] Errore reset dati di test:', err);
    res.status(500).json({ error: err instanceof Error ? err.message : 'Errore interno' });
  }
});

// ─── GESTIONE UTENTI ────────────────────────────────────────────

const RUOLI_VALIDI = ['ADMIN', 'BACKOFFICE_INTERNO', 'AGENZIA', 'CAPO_AREA', 'GROUP_MANAGER', 'AGENTE', 'JUNIOR_AGENT'];

// Gerarchia agenti: chi può essere superiore di chi
const GERARCHIA_SUPERIORE: Record<string, string[]> = {
  CAPO_AREA: ['AGENZIA'],            // un Capo Area risponde a un'Agenzia
  GROUP_MANAGER: ['CAPO_AREA'],       // un Group Manager risponde a un Capo Area
  AGENTE: ['GROUP_MANAGER'],          // un Agente risponde a un Group Manager
  JUNIOR_AGENT: ['GROUP_MANAGER'],    // un Junior Agent risponde a un Group Manager
};

const UTENTE_SELECT = {
  id: true, nome: true, cognome: true, email: true, ruolo: true,
  attivo: true, created_at: true, superiore_id: true,
  superiore: { select: { id: true, nome: true, cognome: true, ruolo: true } },
};

// GET /api/admin/utenti
router.get('/utenti', requireUserAdmin, async (_req, res) => {
  const utenti = await prisma.utente_NSM.findMany({
    select: UTENTE_SELECT,
    orderBy: { created_at: 'asc' },
  });
  res.json(utenti);
});

// POST /api/admin/utenti
router.post('/utenti', requireUserAdmin, async (req, res) => {
  const { nome, cognome, email, ruolo, password } = req.body as Record<string, string>;
  if (!nome || !cognome || !email || !ruolo || !password) {
    res.status(400).json({ errore: 'Campi obbligatori: nome, cognome, email, ruolo, password' });
    return;
  }
  if (!RUOLI_VALIDI.includes(ruolo)) {
    res.status(400).json({ errore: `Ruolo non valido. Valori accettati: ${RUOLI_VALIDI.join(', ')}` });
    return;
  }
  if (password.length < 8) {
    res.status(400).json({ errore: 'La password deve essere di almeno 8 caratteri' });
    return;
  }
  const esistente = await prisma.utente_NSM.findUnique({ where: { email } });
  if (esistente) {
    res.status(409).json({ errore: 'Email già in uso' });
    return;
  }
  const { superiore_id } = req.body as { superiore_id?: string };
  // Validazione gerarchia
  if (superiore_id && GERARCHIA_SUPERIORE[ruolo]) {
    const sup = await prisma.utente_NSM.findUnique({ where: { id: superiore_id }, select: { ruolo: true } });
    if (!sup || !GERARCHIA_SUPERIORE[ruolo]!.includes(sup.ruolo)) {
      res.status(400).json({ errore: `Il ruolo ${ruolo} può avere come superiore solo: ${GERARCHIA_SUPERIORE[ruolo]!.join(', ')}` });
      return;
    }
  }
  const hash = await bcrypt.hash(password, 10);
  const utente = await prisma.utente_NSM.create({
    data: { nome, cognome, email, ruolo, password: hash, superiore_id: superiore_id || null },
    select: UTENTE_SELECT,
  });
  res.status(201).json(utente);
});

// PUT /api/admin/utenti/:id
router.put('/utenti/:id', requireUserAdmin, async (req, res) => {
  const { id } = req.params;
  if (typeof id !== 'string' || !id) {
    res.status(400).json({ errore: 'Identificativo utente non valido' });
    return;
  }
  const { nome, cognome, email, ruolo, password } = req.body as Record<string, string>;
  if (ruolo && !RUOLI_VALIDI.includes(ruolo)) {
    res.status(400).json({ errore: `Ruolo non valido` });
    return;
  }
  if (email) {
    const esistente = await prisma.utente_NSM.findFirst({ where: { email, NOT: { id } } });
    if (esistente) { res.status(409).json({ errore: 'Email già in uso' }); return; }
  }
  const { superiore_id } = req.body as { superiore_id?: string | null };
  const updateData: Record<string, any> = {};
  if (nome) updateData.nome = nome;
  if (cognome) updateData.cognome = cognome;
  if (email) updateData.email = email;
  if (ruolo) updateData.ruolo = ruolo;
  if (password) {
    if (password.length < 8) { res.status(400).json({ errore: 'Password minimo 8 caratteri' }); return; }
    updateData.password = await bcrypt.hash(password, 10);
  }
  if (superiore_id !== undefined) {
    if (superiore_id && ruolo && GERARCHIA_SUPERIORE[ruolo]) {
      const sup = await prisma.utente_NSM.findUnique({ where: { id: superiore_id }, select: { ruolo: true } });
      if (!sup || !GERARCHIA_SUPERIORE[ruolo]!.includes(sup.ruolo)) {
        res.status(400).json({ errore: `Il ruolo ${ruolo} può avere come superiore solo: ${GERARCHIA_SUPERIORE[ruolo]!.join(', ')}` });
        return;
      }
    }
    updateData.superiore_id = superiore_id;
  }
  const utente = await prisma.utente_NSM.update({
    where: { id },
    data: updateData,
    select: UTENTE_SELECT,
  });
  res.json(utente);
});

// PATCH /api/admin/utenti/:id/attivo
router.patch('/utenti/:id/attivo', requireUserAdmin, async (req, res) => {
  const { id } = req.params;
  if (typeof id !== 'string' || !id) {
    res.status(400).json({ errore: 'Identificativo utente non valido' });
    return;
  }
  const { attivo } = req.body as { attivo: boolean };
  const utente = await prisma.utente_NSM.update({
    where: { id },
    data: { attivo },
    select: UTENTE_SELECT,
  });
  res.json(utente);
});

export default router;
