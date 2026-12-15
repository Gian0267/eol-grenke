import { Router, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { Prisma } from '@prisma/client';
import Handlebars from 'handlebars';
import rateLimit from 'express-rate-limit';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';
import {
  verifyClienteToken,
  ClienteAuthenticatedRequest,
} from '../middleware/cliente.middleware.js';
import { emailProviderPerAmbiente } from '../providers/notification/email.provider.js';
import { generateOtp, verifyOtp } from '../services/otp.service.js';
import { generaVerbaleRestituzione } from '../services/pdf.service.js';
import { MockFeaProvider } from '../providers/signature/fea.provider.js';
import {
  initiatePayment,
  verifyPayment as verifyPaymentService,
  pagamentoOnlineAttivo,
  dichiaraBonifico,
} from '../services/payment.service.js';
import { generaConfermaRinnovo, PrequalificazioneRinnovo } from '../services/pdf.service.js';
import { loadDocument } from '../services/storage.service.js';
import { assegnaPratica } from '../services/assignment.service.js';
import { registraEvento } from '../services/audit.service.js';
import type { Codice_Sconto } from '@prisma/client';
import { prisma } from '../lib/db.js';
import { parseBeni, formatBene, formatBeniLista, beniInclusi, beniEsclusi, isRiacquistoParziale } from '../lib/beni.js';
import { termineRaggiunto } from '../lib/scadenze-eol.js';
import { termineDellaPratica, FONTE_TERMINE } from '../lib/termine-scelta.js';
import { terminePagamentoPratica } from '../services/termine-scelta.service.js';
import {
  richiediTermineAperto,
  registraSceltaEntroTermine,
  SceltaRifiutata,
  rispondiRifiuto,
} from '../services/termine-scelta.service.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const router = Router();

const otpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { errore: 'Troppi tentativi OTP, riprova tra 10 minuti' },
});

const contattoLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  message: { errore: 'Troppe richieste di contatto, riprova tra 5 minuti' },
});

// Guardia flag "Opzione Rinnovo attiva": quando è OFF il flusso di rinnovo è
// bloccato anche lato server (protegge chi arriva da vecchi link/email).
async function verificaOpzioneRinnovoAttiva(
  _req: ClienteAuthenticatedRequest,
  res: Response,
  next: () => void,
): Promise<void> {
  const configService = await import('../services/config.service.js');
  const attiva = await configService.getBooleano('flags.abilita_opzione_rinnovo', true);
  if (!attiva) {
    res.status(403).json({
      errore: 'Opzione non disponibile',
      messaggio: 'L\'opzione di rinnovo non è al momento disponibile. Ti invitiamo a valutare le altre opzioni o a richiedere un contatto personalizzato.',
    });
    return;
  }
  next();
}

const configDir = resolve(__dirname, '../../../config');
const templateDir = resolve(__dirname, '../../../templates/email');
const pricingRules = JSON.parse(readFileSync(resolve(configDir, 'pricing_rules.json'), 'utf-8'));

const notificaTemplate = Handlebars.compile(
  readFileSync(resolve(templateDir, 'notifica_richiesta_contatto.html'), 'utf-8'),
);
const confermaRestituzioneTemplate = Handlebars.compile(
  readFileSync(resolve(templateDir, 'conferma_restituzione.html'), 'utf-8'),
);
const confermaRinnovoTemplate = Handlebars.compile(
  readFileSync(resolve(templateDir, 'conferma_rinnovo.html'), 'utf-8'),
);
const notificaAgenteRinnovoTemplate = Handlebars.compile(
  readFileSync(resolve(templateDir, 'notifica_agente_rinnovo.html'), 'utf-8'),
);
const notificaAgenteContattoTemplate = Handlebars.compile(
  readFileSync(resolve(templateDir, 'notifica_agente_contatto.html'), 'utf-8'),
);

const feaProvider = new MockFeaProvider();

// Il termine della scelta non si ricalcola qui: e' quello salvato sulla
// pratica, lo stesso giorno scritto nell'email e nella PEC (Sprint 1A).
// Prima era scadenza meno JWT_EXPIRES_OFFSET_DAYS, cioe' la validita' del link.

function formatEur(n: number): string {
  return n.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatDataIt(d: Date): string {
  return d.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

// (il blocco codice nei template è condizionale) e il backoffice vede l'assenza in pratica.

// Il calcolo degli importi vive in pricing.service.ts (importiRiacquisto): e'
// l'unico posto che sa se al cliente spetta lo sconto per il nuovo noleggio.
// Qui c'era una copia della moltiplicazione per l'IVA: con lo sconto sarebbe
// diventata una seconda verita' sul prezzo, e il cliente avrebbe visto un
// importo nell'area riservata e un altro nella mail di pagamento.

// GET /api/cliente/pratica
router.get('/pratica', verifyClienteToken, async (req: ClienteAuthenticatedRequest, res: Response) => {
  try {
    const contratto = await prisma.contratto_EOL.findUnique({
      where: { id: req.contrattoEolId },
      include: {
        cliente: true,
        agente_originario: true,
      },
    });

    if (!contratto) {
      res.status(404).json({ errore: 'Contratto non trovato' });
      return;
    }

    await registraEvento(contratto.id, 'CLIENTE', contratto.cliente_id, 'LINK_APERTO_DAL_CLIENTE', {
      ip: (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'unknown',
      user_agent: req.headers['user-agent'] || 'unknown',
    });

    const { importiRiacquisto } = await import('../services/pricing.service.js');
    const importi = await importiRiacquisto(contratto);

    const termine = termineDellaPratica(contratto);

    const beni = parseBeni(contratto.beni_json);
    // Riacquisto parziale: il backoffice puo' aver escluso dei dispositivi.
    // Il cliente deve vedere separatamente cosa acquista e cosa restituisce,
    // altrimenti pagherebbe credendo di comprare l'intero contratto.
    const parziale = isRiacquistoParziale(contratto.beni_esclusi_json);
    const beniAcquisto = beniInclusi(contratto.beni_json, contratto.beni_esclusi_json);
    const beniDaRestituire = beniEsclusi(contratto.beni_json, contratto.beni_esclusi_json);

    // Leggi feature flag Premio Fedeltà (chiave interna: flags.abilita_gift_card)
    const configService = await import('../services/config.service.js');
    const abilitaGiftCard = await configService.getBooleano('flags.abilita_gift_card', true);

    res.json({
      cliente: {
        ragione_sociale: contratto.cliente.ragione_sociale,
        piva: contratto.cliente.piva,
        citta: contratto.cliente.citta || null,
      },
      contratto: {
        numero_nsm: contratto.contratto_nsm_id,
        numero_grenke: contratto.contratto_grenke_id,
        data_scadenza: contratto.data_scadenza,
        beni: beni.map(formatBene),
        riacquisto_parziale: parziale,
        beni_riacquisto: beniAcquisto.map(formatBene),
        beni_da_restituire: beniDaRestituire.map(formatBene),
        numero_mesi: contratto.numero_mesi,
        stato: contratto.stato,
      },
      // Quarta opzione: riscatto + nuovo noleggio. Il link alla piattaforma
      // NON viaggia qui: si ottiene solo dopo aver dichiarato la scelta, cosi'
      // ogni registrazione e' attribuibile a questo cliente e al suo agente.
      nuovo_noleggio: await (async () => {
        const { prezzoRiacquisto } = await import('../services/pricing.service.js');
        const { linkNuovoNoleggioPerPratica } = await import('../services/onboarding-link.service.js');
        const pr = await prezzoRiacquisto(contratto);
        const attivo = await configService.getBooleano('flags.abilita_sconto_nuovo_noleggio', true);
        const link = (await linkNuovoNoleggioPerPratica(contratto)).link;
        const limite = pr.data_limite;
        // Ultimo giorno compreso, fino a mezzanotte di Roma
        const { scontoAncoraInTempo } = await import('../services/pricing.service.js');
        const inTempo = scontoAncoraInTempo(limite);
        const perc = await configService.getNumero('sconto_nuovo_noleggio.percentuale', 15);
        const scontato = Math.max(
          Math.round(pr.listino * (1 - perc / 100) * 100) / 100,
          Number(contratto.pricing_grenke),
        );
        return {
          disponibile: attivo && !pr.prezzo_concordato && !!link && inTempo,
          data_limite: limite?.toISOString() ?? null,
          percentuale: perc,
          prezzo_scontato: scontato,
          risparmio: Math.round((pr.listino - scontato) * 100) / 100,
          richiesto_il: contratto.nuovo_noleggio_richiesto_il?.toISOString() ?? null,
          // Il link si consegna solo a chi ha gia' dichiarato.
          link: contratto.nuovo_noleggio_richiesto_il ? link : null,
        };
      })(),
      economica: {
        // Il prezzo che il cliente paga davvero: se ha maturato lo sconto per
        // il nuovo noleggio e' gia' scontato qui, cosi' l'area riservata, la
        // mail di pagamento e l'addebito dicono tutti la stessa cifra.
        pricing_riacquisto: importi.importo_netto,
        pricing_riacquisto_iva: importi.importo_iva,
        pricing_riacquisto_totale: importi.importo_totale,
        // Listino e sconto, per mostrare il confronto "da -> a".
        prezzo_listino: importi.listino,
        sconto_euro: importi.sconto_euro,
        sconto_percentuale: importi.sconto_percentuale,
        sconto_attivo: importi.sconto_euro > 0,
        sconto_data_limite: importi.data_limite?.toISOString() ?? null,
        valore_gift_card: Number(contratto.valore_gift_card),
        abilita_gift_card: abilitaGiftCard,
      },
      // Giorno civile AAAA-MM-GG (ora di Roma), non un istante: il browser del
      // cliente lo mostra cosi' com'e', in qualunque fuso orario si trovi.
      deadline_decisione: termine?.ultimoGiorno ?? null,
      termine_scelta: {
        ultimo_giorno: termine?.ultimoGiorno ?? null,
        // Primo istante in cui la scelta non e' piu' accettata.
        chiusura: termine?.chiusuraEsclusiva.toISOString() ?? null,
        scaduto: termine ? termineRaggiunto(termine, new Date()) : false,
        // Pratica storica ancora da verificare: nessuna data da mostrare.
        da_verificare: !termine && contratto.stato !== 'LISTA_RICEVUTA'
          && (contratto.termine_scelta_fonte === FONTE_TERMINE.DA_VERIFICARE || !contratto.termine_scelta_giorno),
      },
    });
  } catch (err) {
    console.error('[GET /api/cliente/pratica] Errore:', err);
    res.status(500).json({ errore: 'Errore interno' });
  }
});

// POST /api/cliente/richiesta-contatto
const richiestaContattoSchema = z.object({
  nome: z.string().min(1),
  telefono: z.string().regex(/^[\d\s+\-.()]{5,20}$/, 'Formato telefono non valido'),
  giorno_preferito: z.string().optional().default(''),
  fascia_oraria: z.enum(['MATTINA', 'POMERIGGIO', 'INDIFFERENTE']).optional().default('INDIFFERENTE'),
  // Chi chiede assistenza per il nuovo noleggio arriva sulla stessa rotta ma e'
  // una telefonata diversa: l'agente deve sapere in partenza di cosa si parla.
  origine: z.enum(['WIDGET_CHIAMAMI', 'ASSISTENZA_NUOVO_NOLEGGIO']).optional().default('WIDGET_CHIAMAMI'),
});

router.post(
  '/richiesta-contatto',
  contattoLimiter,
  verifyClienteToken,
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const parsed = richiestaContattoSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ errore: 'Dati non validi', dettagli: parsed.error.flatten() });
        return;
      }

      const { nome, telefono, giorno_preferito, fascia_oraria, origine } = parsed.data;
      const perNuovoNoleggio = origine === 'ASSISTENZA_NUOVO_NOLEGGIO';

      // B3 fix: deduplica — max 1 richiesta DA_GESTIRE per contratto nelle ultime 24h.
      // La deduplica e' per origine: chi ha gia' chiesto di essere richiamato sul
      // fine contratto deve poter chiedere anche assistenza sul nuovo noleggio,
      // altrimenti la richiesta piu' interessante delle due va persa.
      const esistente = await prisma.richiesta_Contatto.findFirst({
        where: {
          contratto_eol_id: req.contrattoEolId,
          origine,
          stato: 'DA_GESTIRE',
          created_at: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        },
      });
      if (esistente) {
        res.status(429).json({
          errore: 'Richiesta già presente. Verrai ricontattato a breve.',
        });
        return;
      }

      const contratto = await prisma.contratto_EOL.findUnique({
        where: { id: req.contrattoEolId },
        include: {
          cliente: true,
          agente_originario: true,
        },
      });

      if (!contratto) {
        res.status(404).json({ errore: 'Contratto non trovato' });
        return;
      }

      // L'assistenza per il nuovo noleggio la gestisce il backoffice, non
      // l'agente: niente assegnazione della pratica (cambierebbe il titolare del
      // fine contratto per una telefonata commerciale) e niente mail all'agente.
      const { agenteAssegnatoId, motivoAssegnazione } = perNuovoNoleggio
        ? { agenteAssegnatoId: null as string | null, motivoAssegnazione: 'Gestita dal backoffice' }
        : await assegnaPratica(contratto.id);

      const richiesta = await prisma.richiesta_Contatto.create({
        data: {
          contratto_eol_id: contratto.id,
          origine,
          nome_referente: nome,
          telefono,
          giorno_preferito,
          fascia_oraria,
          agente_assegnato_id: agenteAssegnatoId,
          stato: 'DA_GESTIRE',
        },
      });

      // B4 fix: handle email failure, log result, create Comunicazione record.
      // Destinatario: la casella del backoffice quando si tratta di assistenza
      // al nuovo noleggio, l'agente assegnato per tutto il resto.
      const configService = await import('../services/config.service.js');
      const destinatario = perNuovoNoleggio
        ? await configService.getTesto('recapiti.email', 'info@noleggiosumisura.it')
        : agenteAssegnatoId
          ? (await prisma.utente_NSM.findUnique({ where: { id: agenteAssegnatoId } }))?.email ?? null
          : null;

      if (destinatario) {
        const html = notificaTemplate({
          ragione_sociale: contratto.cliente.ragione_sociale,
          contratto_nsm: contratto.contratto_nsm_id,
          nome_referente: nome,
          telefono,
          giorno_preferito: giorno_preferito || 'Non specificato',
          fascia_oraria,
          monte_canoni: formatEur(Number(contratto.monte_canoni)),
          motivo_assegnazione: motivoAssegnazione,
          motivo: perNuovoNoleggio
            ? 'Il cliente chiede assistenza per configurare un nuovo noleggio. Ha diritto allo sconto sui beni attuali del contratto se la spedizione avviene entro la data limite.'
            : null,
        });

        const oggetto = perNuovoNoleggio
          ? `Assistenza nuovo noleggio: ${contratto.cliente.ragione_sociale} — ${contratto.contratto_nsm_id}`
          : `Richiesta contatto: ${contratto.cliente.ragione_sociale} — ${contratto.contratto_nsm_id}`;
        const sendResult = await emailProviderPerAmbiente(contratto.ambiente).send(destinatario, oggetto, html);

        await prisma.comunicazione.create({
          data: {
            contratto_eol_id: contratto.id,
            tipo: 'NOTIFICA_RICHIESTA_CONTATTO',
            canale: 'EMAIL',
            destinatario,
            oggetto,
            corpo_html: html,
            data_invio: new Date(),
            esito_invio: sendResult.success ? 'INVIATO' : 'ERRORE',
          },
        });

        if (!sendResult.success) {
          console.error(`[richiesta-contatto] Email non inviata a ${destinatario}: ${sendResult.error}`);
        }
      }

      await registraEvento(contratto.id, 'CLIENTE', contratto.cliente_id, 'RICHIESTA_CONTATTO_CREATA', {
        origine,
        richiesta_id: richiesta.id,
      });

      res.json({
        success: true,
        messaggio: 'Richiesta registrata. Ti richiameremo entro 24 ore.',
        richiesta_id: richiesta.id,
      });
    } catch (err) {
      console.error('[POST /api/cliente/richiesta-contatto] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

// POST /api/cliente/decisione/restituzione/inizia
const iniziaRestituzioneSchema = z.object({
  metodo: z.enum(['EMAIL']),
});

router.post(
  '/decisione/restituzione/inizia',
  otpLimiter,
  verifyClienteToken,
  richiediTermineAperto(),
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const parsed = iniziaRestituzioneSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ errore: 'Metodo OTP non valido', dettagli: parsed.error.flatten() });
        return;
      }

      const contratto = await prisma.contratto_EOL.findUnique({
        where: { id: req.contrattoEolId },
        include: { cliente: true },
      });

      if (!contratto) {
        res.status(404).json({ errore: 'Contratto non trovato' });
        return;
      }

      const statiValidi = ['COMUNICAZIONE_INVIATA', 'IN_ATTESA_DECISIONE', 'LISTA_RICEVUTA'];
      if (!statiValidi.includes(contratto.stato)) {
        res.status(400).json({ errore: `Stato pratica non valido: ${contratto.stato}` });
        return;
      }

      const decisioneEsistente = await prisma.decisione_Cliente.findFirst({
        where: { contratto_eol_id: contratto.id },
      });
      if (decisioneEsistente) {
        res.status(409).json({ errore: 'Decisione già registrata per questa pratica' });
        return;
      }

      const { metodo } = parsed.data;
      const destinatario = metodo === 'EMAIL' ? contratto.cliente.email : (contratto.cliente.telefono || contratto.cliente.email);

      await generateOtp(metodo, destinatario, contratto.ambiente);

      // Condizionato: se nel frattempo lo scheduler ha marcato il silenzio,
      // non va riaperto da qui.
      await prisma.contratto_EOL.updateMany({
        where: { id: contratto.id, stato: { in: ['COMUNICAZIONE_INVIATA', 'LISTA_RICEVUTA'] } },
        data: { stato: 'IN_ATTESA_DECISIONE' },
      });

      res.json({ success: true, messaggio: `Codice OTP inviato via ${metodo}`, destinatario_mascherato: destinatario.replace(/(.{3}).*(@.*)/, '$1***$2') });
    } catch (err) {
      console.error('[POST /api/cliente/decisione/restituzione/inizia] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

// POST /api/cliente/decisione/restituzione/conferma
const confermaRestituzioneSchema = z.object({
  codice: z.string().length(6),
  metodo: z.enum(['EMAIL']),
});

router.post(
  '/decisione/restituzione/conferma',
  verifyClienteToken,
  richiediTermineAperto(),
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const parsed = confermaRestituzioneSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ errore: 'Dati non validi', dettagli: parsed.error.flatten() });
        return;
      }

      const contratto = await prisma.contratto_EOL.findUnique({
        where: { id: req.contrattoEolId },
        include: { cliente: true },
      });

      if (!contratto) {
        res.status(404).json({ errore: 'Contratto non trovato' });
        return;
      }

      const decisioneEsistente = await prisma.decisione_Cliente.findFirst({
        where: { contratto_eol_id: contratto.id },
      });
      if (decisioneEsistente) {
        res.status(409).json({ errore: 'Decisione già registrata per questa pratica' });
        return;
      }

      const { codice, metodo } = parsed.data;
      const destinatario = metodo === 'EMAIL' ? contratto.cliente.email : (contratto.cliente.telefono || contratto.cliente.email);

      const otpResult = await verifyOtp(metodo, destinatario, codice);
      if (!otpResult.valid) {
        res.status(400).json({ errore: otpResult.errore });
        return;
      }

      const ip = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'unknown';
      const userAgent = req.headers['user-agent'] || 'unknown';

      await registraEvento(contratto.id, 'CLIENTE', contratto.cliente_id, 'OTP_VERIFICATO', {
        metodo, opzione: 'RESTITUZIONE',
      });

      const decisione = await registraSceltaEntroTermine(contratto.id, {}, async tx => {
        const d = await tx.decisione_Cliente.create({
          data: {
            contratto_eol_id: contratto.id,
            opzione_scelta: 'RESTITUZIONE',
            otp_verificato: true,
            otp_metodo: metodo,
            ip_address: ip,
            user_agent: userAgent,
          },
        });
        await tx.contratto_EOL.update({
          where: { id: contratto.id },
          data: { stato: 'CHIUSA_RESTITUZIONE_CONFERMATA' },
        });
        return d;
      });

      await registraEvento(contratto.id, 'CLIENTE', contratto.cliente_id, 'DECISIONE_PRESA', {
        opzione: 'RESTITUZIONE', decisione_id: decisione.id, ip,
      });

      await registraEvento(contratto.id, 'SISTEMA', 'SISTEMA', 'PRATICA_CHIUSA', {
        stato_finale: 'CHIUSA_RESTITUZIONE_CONFERMATA',
      });

      const { hash, buffer: pdfBuffer } = await generaVerbaleRestituzione(contratto.id, decisione.id, {
        nome: contratto.cliente.ragione_sociale,
        ip,
        userAgent,
        otpVerificato: true,
      });

      await feaProvider.requestSignature(pdfBuffer, {
        nome: contratto.cliente.ragione_sociale,
        ip,
        userAgent,
        otpVerificato: true,
      });

      const html = confermaRestituzioneTemplate({
        ragione_sociale: contratto.cliente.ragione_sociale,
        numero_contratto_nsm: contratto.contratto_nsm_id,
        numero_contratto_grenke: contratto.contratto_grenke_id,
        data_scadenza: new Date(contratto.data_scadenza!).toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' }),
        beni: formatBeniLista(contratto.beni_json, 'Come da contratto'),
      });

      const oggetto = `Conferma restituzione beni — Contratto ${contratto.contratto_grenke_id}`;

      await emailProviderPerAmbiente(contratto.ambiente).sendWithAttachment(
        contratto.cliente.email,
        oggetto,
        html,
        [{ filename: `verbale_restituzione_${contratto.contratto_nsm_id}.pdf`, content: pdfBuffer }],
      );

      await prisma.comunicazione.create({
        data: {
          contratto_eol_id: contratto.id,
          tipo: 'CONFERMA_RESTITUZIONE',
          canale: 'EMAIL',
          destinatario: contratto.cliente.email,
          oggetto,
          corpo_html: html,
          data_invio: new Date(),
          esito_invio: 'INVIATO',
        },
      });

      res.json({
        success: true,
        messaggio: 'Restituzione confermata',
        decisione_id: decisione.id,
        pdf_hash: hash,
      });
    } catch (err) {
      if (err instanceof SceltaRifiutata) { rispondiRifiuto(res, err); return; }
      console.error('[POST /api/cliente/decisione/restituzione/conferma] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

// GET /api/cliente/decisione/pdf — download del verbale PDF
router.get(
  '/decisione/pdf',
  verifyClienteToken,
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const decisione = await prisma.decisione_Cliente.findFirst({
        where: { contratto_eol_id: req.contrattoEolId },
      });

      if (!decisione?.pdf_conferma_path) {
        res.status(404).json({ errore: 'PDF non trovato' });
        return;
      }

      const pdf = await loadDocument(decisione.pdf_conferma_path);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="verbale_restituzione.pdf"`);
      res.send(pdf);
    } catch (err) {
      console.error('[GET /api/cliente/decisione/pdf] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

// ===== RIACQUISTO ROUTES =====

// POST /api/cliente/decisione/riacquisto/inizia
const iniziaRiacquistoSchema = z.object({
  choice: z.enum(['contattatemi', 'procedi']),
  nome: z.string().optional(),
  telefono: z.string().optional(),
  giorno_preferito: z.string().optional(),
  fascia_oraria: z.enum(['MATTINA', 'POMERIGGIO', 'INDIFFERENTE']).optional(),
});

router.post(
  '/decisione/riacquisto/inizia',
  otpLimiter,
  verifyClienteToken,
  richiediTermineAperto({ riacquistoGiaAvviato: true }),
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const parsed = iniziaRiacquistoSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ errore: 'Dati non validi', dettagli: parsed.error.flatten() });
        return;
      }

      const contratto = await prisma.contratto_EOL.findUnique({
        where: { id: req.contrattoEolId },
        include: { cliente: true, agente_originario: true },
      });

      if (!contratto) {
        res.status(404).json({ errore: 'Contratto non trovato' });
        return;
      }

      // Solo per il riacquisto: DECISIONE_RIACQUISTO lo imposta il backoffice
      // quando registra la decisione al posto del cliente. Escluderlo bloccava
      // quei clienti con "Stato pratica non valido per riacquisto" se arrivavano
      // qui da una pagina non aggiornata. Gli altri flussi restano invariati:
      // chi ha gia' scelto il riacquisto non deve poter passare a un'altra opzione.
      const statiValidi = ['COMUNICAZIONE_INVIATA', 'IN_ATTESA_DECISIONE', 'LISTA_RICEVUTA', 'DECISIONE_RIACQUISTO'];
      if (!statiValidi.includes(contratto.stato)) {
        res.status(400).json({ errore: `Stato pratica non valido per riacquisto: ${contratto.stato}` });
        return;
      }

      const { choice } = parsed.data;

      if (choice === 'contattatemi') {
        const { nome, telefono, giorno_preferito, fascia_oraria } = parsed.data;
        if (!nome || !telefono) {
          res.status(400).json({ errore: 'Nome e telefono obbligatori per richiesta contatto' });
          return;
        }

        const { agenteAssegnatoId } = await assegnaPratica(contratto.id);

        // E' gia' la scelta di acquistare (manca la telefonata): si registra
        // sotto lucchetto, come le altre scelte.
        await registraSceltaEntroTermine(
          contratto.id,
          { riacquistoGiaAvviato: true, ammettiDecisioneEsistente: true },
          async tx => {
            await tx.richiesta_Contatto.create({
              data: {
                contratto_eol_id: contratto.id,
                origine: 'STEP_PRE_PAGAMENTO',
                nome_referente: nome,
                telefono,
                giorno_preferito: giorno_preferito || '',
                fascia_oraria: fascia_oraria || 'INDIFFERENTE',
                agente_assegnato_id: agenteAssegnatoId,
                stato: 'DA_GESTIRE',
              },
            });
            await tx.contratto_EOL.update({
              where: { id: contratto.id },
              data: { stato: 'RIACQUISTO_IN_ATTESA_CHIAMATA' },
            });
          },
        );

        // Notifica agente
        if (agenteAssegnatoId) {
          const agente = await prisma.utente_NSM.findUnique({ where: { id: agenteAssegnatoId } });
          if (agente) {
            const html = notificaTemplate({
              ragione_sociale: contratto.cliente.ragione_sociale,
              contratto_nsm: contratto.contratto_nsm_id,
              nome_referente: nome,
              telefono,
              giorno_preferito: giorno_preferito || 'Non specificato',
              fascia_oraria: fascia_oraria || 'INDIFFERENTE',
              monte_canoni: formatEur(Number(contratto.monte_canoni)),
              motivo_assegnazione: 'step_pre_pagamento',
            });
            await emailProviderPerAmbiente(contratto.ambiente).send(
              agente.email,
              `Richiesta contatto pre-pagamento: ${contratto.cliente.ragione_sociale}`,
              html,
            );
          }
        }

        await registraEvento(contratto.id, 'CLIENTE', contratto.cliente_id, 'RICHIESTA_CONTATTO_CREATA', {
          origine: 'STEP_PRE_PAGAMENTO',
        });

        res.json({
          success: true,
          choice: 'contattatemi',
          messaggio: 'Ti contatteremo a breve. Riceverai un\'email per riprendere il pagamento.',
        });
      } else {
        // choice === 'procedi'. Condizionato: una pratica appena marcata in
        // silenzio non va riaperta da qui.
        await prisma.contratto_EOL.updateMany({
          where: { id: contratto.id, stato: { in: ['COMUNICAZIONE_INVIATA', 'LISTA_RICEVUTA', 'DECISIONE_RIACQUISTO'] } },
          data: { stato: 'IN_ATTESA_DECISIONE' },
        });

        const { importiRiacquisto } = await import('../services/pricing.service.js');
        const importiRic = await importiRiacquisto(contratto);
        const iva = importiRic.importo_iva;
        const totale = importiRic.importo_totale;

        res.json({
          success: true,
          choice: 'procedi',
          pricing: {
            netto: importiRic.importo_netto,
            iva,
            totale,
          },
        });
      }
    } catch (err) {
      if (err instanceof SceltaRifiutata) { rispondiRifiuto(res, err); return; }
      console.error('[POST /api/cliente/decisione/riacquisto/inizia] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

// POST /api/cliente/decisione/nuovo-noleggio — il cliente dichiara che
// attivera' un nuovo noleggio, e riceve il link.
//
// NON e' la condizione dello sconto: quella resta la spedizione, confermata
// dal backoffice. Qui si registra l'intenzione e si consegna il link, che non
// viaggia da nessun'altra parte — cosi' ogni registrazione sulla piattaforma
// e' riconducibile a questo cliente e, tramite la pratica, al suo agente.
router.post('/decisione/nuovo-noleggio', verifyClienteToken, async (req: ClienteAuthenticatedRequest, res: Response) => {
  try {
    const contratto = await prisma.contratto_EOL.findUnique({ where: { id: req.contrattoEolId } });
    if (!contratto) { res.status(404).json({ errore: 'Contratto non trovato' }); return; }

    const { prezzoRiacquisto, scontoAncoraInTempo } = await import('../services/pricing.service.js');
    const { linkNuovoNoleggioPerPratica } = await import('../services/onboarding-link.service.js');

    const configService = await import('../services/config.service.js');
    if (!await configService.getBooleano('flags.abilita_sconto_nuovo_noleggio', true)) {
      res.status(400).json({ errore: 'Opzione non disponibile' });
      return;
    }

    const pr = await prezzoRiacquisto(contratto);
    if (pr.prezzo_concordato) { res.status(400).json({ errore: 'Opzione non disponibile per questa pratica' }); return; }
    if (!pr.data_limite || !scontoAncoraInTempo(pr.data_limite)) {
      res.status(400).json({ errore: 'Il termine per attivare un nuovo noleggio e\' scaduto' });
      return;
    }

    const link = (await linkNuovoNoleggioPerPratica(contratto)).link;
    if (!link) { res.status(400).json({ errore: 'Opzione non disponibile al momento' }); return; }

    // Si registra solo la prima volta: la data della dichiarazione e' un fatto,
    // riaprire la pagina non deve riscriverla.
    if (!contratto.nuovo_noleggio_richiesto_il) {
      await prisma.contratto_EOL.update({
        where: { id: contratto.id },
        data: { nuovo_noleggio_richiesto_il: new Date() },
      });
      await registraEvento(contratto.id, 'CLIENTE', contratto.cliente_id, 'DECISIONE_PRESA', {
        opzione: 'NUOVO_NOLEGGIO_DICHIARATO',
        agenzia: contratto.agenzia,
        agente: contratto.agente,
        data_limite: pr.data_limite,
      });
    }

    res.json({
      success: true,
      link,
      data_limite: pr.data_limite.toISOString(),
      richiesto_il: (contratto.nuovo_noleggio_richiesto_il ?? new Date()).toISOString(),
    });
  } catch (err) {
    console.error('[POST /api/cliente/decisione/nuovo-noleggio] Errore:', err);
    res.status(500).json({ errore: 'Errore interno' });
  }
});

// POST /api/cliente/decisione/riacquisto/conferma-tc
const confermaTcSchema = z.object({
  codice: z.string().length(6),
  metodo: z.enum(['EMAIL']),
});

router.post(
  '/decisione/riacquisto/conferma-tc',
  verifyClienteToken,
  richiediTermineAperto({ riacquistoGiaAvviato: true }),
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const parsed = confermaTcSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ errore: 'Dati non validi', dettagli: parsed.error.flatten() });
        return;
      }

      const contratto = await prisma.contratto_EOL.findUnique({
        where: { id: req.contrattoEolId },
        include: { cliente: true },
      });
      if (!contratto) {
        res.status(404).json({ errore: 'Contratto non trovato' });
        return;
      }

      const { codice, metodo } = parsed.data;
      const destinatario = metodo === 'EMAIL'
        ? contratto.cliente.email
        : (contratto.cliente.telefono || contratto.cliente.email);

      const otpResult = await verifyOtp(metodo, destinatario, codice);
      if (!otpResult.valid) {
        res.status(400).json({ errore: otpResult.errore });
        return;
      }

      const ip = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'unknown';
      const userAgent = req.headers['user-agent'] || 'unknown';

      await registraEvento(contratto.id, 'CLIENTE', contratto.cliente_id, 'OTP_VERIFICATO', {
        metodo, opzione: 'RIACQUISTO',
      });

      const decisione = await registraSceltaEntroTermine(
        contratto.id,
        { riacquistoGiaAvviato: true, ammettiDecisioneEsistente: true },
        async tx => {
          const d = await tx.decisione_Cliente.create({
            data: {
              contratto_eol_id: contratto.id,
              opzione_scelta: 'RIACQUISTO',
              otp_verificato: true,
              otp_metodo: metodo,
              ip_address: ip,
              user_agent: userAgent,
            },
          });
          await tx.contratto_EOL.update({
            where: { id: contratto.id },
            data: { stato: 'DECISIONE_RIACQUISTO_IN_CORSO' },
          });
          return d;
        },
      );

      await registraEvento(contratto.id, 'CLIENTE', contratto.cliente_id, 'DECISIONE_PRESA', {
        opzione: 'RIACQUISTO', decisione_id: decisione.id, ip,
      });

      // Pagamento subito o alla data prevista (T-26, o prima se il backoffice
      // ha gia' mandato la richiesta)
      const finestra = await finestraPagamentoAperta(contratto);
      const terminePagamento = await terminePagamentoCliente(contratto);
      if (finestra.aperta && terminePagamento.scaduto) {
        // Scelta ancora ammessa (deroga al termine di scelta) ma il termine per
        // pagare e' trascorso: la decisione resta, il pagamento online no.
        res.json({ success: true, decisione_id: decisione.id, pagamento_scaduto: true, termine_pagamento: terminePagamento });
      } else if (finestra.aperta) {
        res.json({ success: true, decisione_id: decisione.id, pagamento_immediato: true });
      } else {
        res.json({
          success: true,
          decisione_id: decisione.id,
          pagamento_differito: true,
          data_pagamento: finestra.data_apertura?.toISOString(),
        });
      }
    } catch (err) {
      if (err instanceof SceltaRifiutata) { rispondiRifiuto(res, err); return; }
      console.error('[POST /api/cliente/decisione/riacquisto/conferma-tc] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

/**
 * La finestra di pagamento e' aperta?
 *
 * Normalmente si apre al T-26. Ma se il backoffice ha mandato la richiesta
 * prima, deve essere aperta comunque: il cliente ha in mano una mail che gli
 * chiede di pagare, e trovarsi scritto "e' troppo presto" sarebbe assurdo.
 */
async function finestraPagamentoAperta(contratto: { data_scadenza: Date | null; pagamento_anticipato_il: Date | null }): Promise<{ aperta: boolean; data_apertura: Date | null }> {
  if (contratto.pagamento_anticipato_il) return { aperta: true, data_apertura: contratto.pagamento_anticipato_il };
  if (!contratto.data_scadenza) return { aperta: false, data_apertura: null };

  const configService = await import('../services/config.service.js');
  const giorniPagamento = await configService.getNumero('timeline.pagamento_riacquisto', 26);
  const scadenza = new Date(contratto.data_scadenza);
  const giorniAllaScadenza = Math.ceil((scadenza.getTime() - Date.now()) / (24 * 60 * 60 * 1000));
  const dataApertura = new Date(scadenza.getTime() - giorniPagamento * 24 * 60 * 60 * 1000);
  return { aperta: giorniAllaScadenza <= giorniPagamento, data_apertura: dataApertura };
}

/**
 * Il termine per pagare della pratica (deroga del backoffice compresa) e se
 * e' gia' trascorso. Prima dello Sprint 1D lo chiudeva solo la scadenza del
 * link; ora una deroga che lo anticipa o lo proroga vale anche qui.
 */
async function terminePagamentoCliente(contratto: { data_scadenza: Date | null; deroga_termine_pagamento_giorno: string | null }) {
  const termine = await terminePagamentoPratica(contratto);
  return {
    ultimo_giorno: termine?.ultimoGiorno ?? null,
    scaduto: termine ? termineRaggiunto(termine, new Date()) : false,
  };
}

/**
 * Si puo' aprire un nuovo checkout online per questa pratica?
 *
 * E' l'unico posto che lo decide: la guardia di scegli-metodo la applica prima
 * di creare la sessione, e l'area cliente la legge (da /stato) per sapere se
 * mostrare la carta. Cosi' il pulsante non promette un pagamento che il server
 * poi rifiuta.
 */
async function verificaAperturaCheckout(
  contrattoEolId: string | undefined,
  metodo: 'FABRICK' | 'STRIPE',
): Promise<{ ok: true; contrattoId: string } | { ok: false; status: 403 | 404 | 409; errore: string }> {
  const contratto = contrattoEolId ? await prisma.contratto_EOL.findUnique({
    where: { id: contrattoEolId },
    include: {
      decisioni: { where: { opzione_scelta: 'RIACQUISTO' }, select: { id: true }, take: 1 },
      pagamenti: { where: { stato: { in: ['COMPLETATO', 'DICHIARATO'] } }, select: { id: true }, take: 1 },
    },
  }) : null;
  if (!contratto) return { ok: false, status: 404, errore: 'Pratica non trovata' };

  if (!await pagamentoOnlineAttivo(metodo, contratto.ambiente)) {
    return { ok: false, status: 403, errore: 'Metodo di pagamento online non disponibile' };
  }

  if (
    !['DECISIONE_RIACQUISTO', 'DECISIONE_RIACQUISTO_IN_CORSO'].includes(contratto.stato)
    || contratto.decisioni.length === 0
    || contratto.pagamenti.length > 0
    || !(await finestraPagamentoAperta(contratto)).aperta
  ) {
    return { ok: false, status: 409, errore: 'Il pagamento online non è disponibile per questa pratica' };
  }
  const termine = await terminePagamentoCliente(contratto);
  if (termine.scaduto) {
    return {
      ok: false,
      status: 409,
      errore: `Il termine per il pagamento era il ${termine.ultimo_giorno!.split('-').reverse().join('/')}. Per assistenza contatta Noleggio Su Misura allo 011 4557949.`,
    };
  }

  return { ok: true, contrattoId: contratto.id };
}

// GET /api/cliente/decisione/riacquisto/stato — controlla se il pagamento è disponibile
router.get(
  '/decisione/riacquisto/stato',
  verifyClienteToken,
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const contratto = await prisma.contratto_EOL.findUnique({
        where: { id: req.contrattoEolId },
        include: { cliente: true, decisioni: true },
      });
      if (!contratto) {
        res.status(404).json({ errore: 'Contratto non trovato' });
        return;
      }

      const decisioneRiacquisto = contratto.decisioni.find(d => d.opzione_scelta === 'RIACQUISTO');

      if (!decisioneRiacquisto) {
        res.json({ stato: 'NESSUNA_DECISIONE' });
        return;
      }

      if (contratto.stato === 'RIACQUISTO_PAGATO') {
        res.json({ stato: 'GIA_PAGATO' });
        return;
      }

      // Bonifico già dichiarato dal cliente: in attesa di verifica dell'accredito
      const bonificoDichiarato = await prisma.pagamento.findFirst({
        where: { contratto_eol_id: contratto.id, metodo: 'BONIFICO', stato: 'DICHIARATO' },
      });
      if (bonificoDichiarato) {
        res.json({
          stato: 'BONIFICO_DICHIARATO',
          decisione_id: decisioneRiacquisto.id,
          data_dichiarazione: bonificoDichiarato.data_iniziato.toISOString(),
        });
        return;
      }

      const finestra = await finestraPagamentoAperta(contratto);
      const terminePagamento = await terminePagamentoCliente(contratto);
      if (finestra.aperta && terminePagamento.scaduto) {
        res.json({
          stato: 'TERMINE_PAGAMENTO_SCADUTO',
          decisione_id: decisioneRiacquisto.id,
          termine_pagamento: terminePagamento,
        });
      } else if (finestra.aperta) {
        res.json({
          stato: 'PAGAMENTO_DISPONIBILE',
          decisione_id: decisioneRiacquisto.id,
          carta_disponibile: (await verificaAperturaCheckout(contratto.id, 'STRIPE')).ok,
          termine_pagamento: terminePagamento,
        });
      } else {
        res.json({
          stato: 'PAGAMENTO_DIFFERITO',
          data_pagamento: finestra.data_apertura?.toISOString(),
          decisione_id: decisioneRiacquisto.id,
        });
      }
    } catch (err) {
      console.error('[GET /api/cliente/decisione/riacquisto/stato] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

// POST /api/cliente/decisione/riacquisto/richiedi-otp
const richiediOtpRiacquistoSchema = z.object({
  metodo: z.enum(['EMAIL']),
});

router.post(
  '/decisione/riacquisto/richiedi-otp',
  otpLimiter,
  verifyClienteToken,
  richiediTermineAperto({ riacquistoGiaAvviato: true }),
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const parsed = richiediOtpRiacquistoSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ errore: 'Metodo OTP non valido' });
        return;
      }

      const contratto = await prisma.contratto_EOL.findUnique({
        where: { id: req.contrattoEolId },
        include: { cliente: true },
      });
      if (!contratto) {
        res.status(404).json({ errore: 'Contratto non trovato' });
        return;
      }

      const { metodo } = parsed.data;
      const destinatario = metodo === 'EMAIL'
        ? contratto.cliente.email
        : (contratto.cliente.telefono || contratto.cliente.email);

      await generateOtp(metodo, destinatario, contratto.ambiente);

      res.json({
        success: true,
        messaggio: `Codice OTP inviato via ${metodo}`,
        destinatario_mascherato: destinatario.replace(/(.{3}).*(@.*)/, '$1***$2'),
      });
    } catch (err) {
      console.error('[POST /api/cliente/decisione/riacquisto/richiedi-otp] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

// POST /api/cliente/decisione/riacquisto/scegli-metodo
const scegliMetodoSchema = z.object({
  metodo: z.enum(['FABRICK', 'STRIPE']),
});

router.post(
  '/decisione/riacquisto/scegli-metodo',
  verifyClienteToken,
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const parsed = scegliMetodoSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ errore: 'Metodo di pagamento non valido' });
        return;
      }

      const { metodo } = parsed.data;
      const apertura = await verificaAperturaCheckout(req.contrattoEolId, metodo);
      if (!apertura.ok) {
        res.status(apertura.status).json({ errore: apertura.errore });
        return;
      }

      const result = await initiatePayment(apertura.contrattoId, metodo);

      res.json({
        success: true,
        session_id: result.session_id,
        // URL della pagina di pagamento Stripe: il client deve reindirizzarci
        redirect_url: result.redirect_url,
        importi: result.importi,
      });
    } catch (err) {
      console.error('[POST /api/cliente/decisione/riacquisto/scegli-metodo] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

// POST /api/cliente/decisione/riacquisto/bonifico-dichiarato — il cliente dichiara
// di aver eseguito il bonifico verso l'IBAN mostrato nella mascherina di pagamento
router.post(
  '/decisione/riacquisto/bonifico-dichiarato',
  verifyClienteToken,
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const contratto = await prisma.contratto_EOL.findUnique({
        where: { id: req.contrattoEolId },
        include: { decisioni: true },
      });
      if (!contratto) {
        res.status(404).json({ errore: 'Contratto non trovato' });
        return;
      }
      if (!contratto.decisioni.some((d) => d.opzione_scelta === 'RIACQUISTO')) {
        res.status(400).json({ errore: 'Nessuna decisione di riacquisto registrata' });
        return;
      }
      if (contratto.stato === 'RIACQUISTO_PAGATO') {
        res.status(409).json({ errore: 'Pagamento già registrato' });
        return;
      }

      const result = await dichiaraBonifico(req.contrattoEolId!);
      res.json({
        success: true,
        pagamento_id: result.pagamento_id,
        gia_dichiarato: result.gia_dichiarato,
        importi: result.importi,
      });
    } catch (err) {
      console.error('[POST /api/cliente/decisione/riacquisto/bonifico-dichiarato] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

// GET /api/cliente/pagamento/:session_id/status
router.get(
  '/pagamento/:session_id/status',
  verifyClienteToken,
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const session_id = req.params.session_id as string;
      const result = req.contrattoEolId ? await verifyPaymentService(session_id, req.contrattoEolId) : null;
      if (!result) {
        res.status(404).json({ errore: 'Pagamento non trovato' });
        return;
      }
      res.json(result);
    } catch (err) {
      console.error('[GET /api/cliente/pagamento/:session_id/status] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

// GET /api/cliente/pagamento/:pagamento_id/ricevuta — download ricevuta di conferma pagamento PDF
router.get(
  '/pagamento/:pagamento_id/ricevuta',
  verifyClienteToken,
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const pagamentoId = req.params.pagamento_id as string;
      const pagamento = await prisma.pagamento.findFirst({
        where: {
          id: pagamentoId,
          contratto_eol_id: req.contrattoEolId,
        },
      });

      if (!pagamento?.fattura_path) {
        res.status(404).json({ errore: 'Ricevuta non trovata' });
        return;
      }

      const pdf = await loadDocument(pagamento.fattura_path);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="ricevuta_${pagamento.fattura_numero || 'pagamento'}.pdf"`);
      res.send(pdf);
    } catch (err) {
      console.error('[GET /api/cliente/pagamento/:pagamento_id/ricevuta] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

// ===== RINNOVO ROUTES =====

const iniziaRinnovoSchema = z.object({
  tipo_device: z.enum(['Prodotti Apple', 'Prodotti Samsung', 'Computer Windows', 'Laptop Windows', 'Altro']),
  numero_device: z.number().int().min(1).default(1),
  durata_desiderata: z.enum(['24', '36', '48']).transform(Number),
  budget_mensile: z.number().optional(),
  note: z.string().optional(),
  metodo_otp: z.enum(['EMAIL']),
});

router.post(
  '/decisione/rinnovo/inizia',
  otpLimiter,
  verifyClienteToken,
  verificaOpzioneRinnovoAttiva,
  richiediTermineAperto(),
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const parsed = iniziaRinnovoSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ errore: 'Dati non validi', dettagli: parsed.error.flatten() });
        return;
      }

      const contratto = await prisma.contratto_EOL.findUnique({
        where: { id: req.contrattoEolId },
        include: { cliente: true },
      });

      if (!contratto) {
        res.status(404).json({ errore: 'Contratto non trovato' });
        return;
      }

      const statiValidi = ['COMUNICAZIONE_INVIATA', 'IN_ATTESA_DECISIONE', 'LISTA_RICEVUTA'];
      if (!statiValidi.includes(contratto.stato)) {
        res.status(400).json({ errore: `Stato pratica non valido: ${contratto.stato}` });
        return;
      }

      const decisioneEsistente = await prisma.decisione_Cliente.findFirst({
        where: { contratto_eol_id: contratto.id },
      });
      if (decisioneEsistente) {
        res.status(409).json({ errore: 'Decisione già registrata per questa pratica' });
        return;
      }

      const { metodo_otp } = parsed.data;
      const destinatario = metodo_otp === 'EMAIL'
        ? contratto.cliente.email
        : (contratto.cliente.telefono || contratto.cliente.email);

      await generateOtp(metodo_otp, destinatario, contratto.ambiente);

      // Condizionato: se nel frattempo lo scheduler ha marcato il silenzio,
      // non va riaperto da qui.
      await prisma.contratto_EOL.updateMany({
        where: { id: contratto.id, stato: { in: ['COMUNICAZIONE_INVIATA', 'LISTA_RICEVUTA'] } },
        data: { stato: 'IN_ATTESA_DECISIONE' },
      });

      res.json({
        success: true,
        messaggio: `Codice OTP inviato via ${metodo_otp}`,
        destinatario_mascherato: destinatario.replace(/(.{3}).*(@.*)/, '$1***$2'),
      });
    } catch (err) {
      console.error('[POST /api/cliente/decisione/rinnovo/inizia] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

const confermaRinnovoSchema = z.object({
  codice: z.string().length(6),
  metodo_otp: z.enum(['EMAIL']),
  tipo_device: z.enum(['Prodotti Apple', 'Prodotti Samsung', 'Computer Windows', 'Laptop Windows', 'Altro']),
  numero_device: z.number().int().min(1).default(1),
  durata_desiderata: z.number().int(),
  budget_mensile: z.number().optional(),
  note: z.string().optional(),
});

router.post(
  '/decisione/rinnovo/conferma',
  verifyClienteToken,
  verificaOpzioneRinnovoAttiva,
  richiediTermineAperto(),
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const parsed = confermaRinnovoSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ errore: 'Dati non validi', dettagli: parsed.error.flatten() });
        return;
      }

      const contratto = await prisma.contratto_EOL.findUnique({
        where: { id: req.contrattoEolId },
        include: { cliente: true, agente_originario: true },
      });

      if (!contratto) {
        res.status(404).json({ errore: 'Contratto non trovato' });
        return;
      }

      const decisioneEsistente = await prisma.decisione_Cliente.findFirst({
        where: { contratto_eol_id: contratto.id },
      });
      if (decisioneEsistente) {
        res.status(409).json({ errore: 'Decisione già registrata per questa pratica' });
        return;
      }

      const { codice, metodo_otp, tipo_device, numero_device, durata_desiderata, budget_mensile, note } = parsed.data;
      const destinatario = metodo_otp === 'EMAIL'
        ? contratto.cliente.email
        : (contratto.cliente.telefono || contratto.cliente.email);

      const otpResult = await verifyOtp(metodo_otp, destinatario, codice);
      if (!otpResult.valid) {
        res.status(400).json({ errore: otpResult.errore });
        return;
      }

      const ip = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'unknown';
      const userAgent = req.headers['user-agent'] || 'unknown';

      await registraEvento(contratto.id, 'CLIENTE', contratto.cliente_id, 'OTP_VERIFICATO', {
        metodo: metodo_otp, opzione: 'RINNOVO',
      });

      const prequalificazione: PrequalificazioneRinnovo = {
        tipo_device,
        numero_device,
        durata_desiderata,
        budget_mensile,
        note,
      };

      // Assegna agente (sola lettura: resta fuori dal lucchetto)
      const { agenteAssegnatoId, motivoAssegnazione } = await assegnaPratica(contratto.id);

      const decisione = await registraSceltaEntroTermine(contratto.id, {}, async tx => {
        const d = await tx.decisione_Cliente.create({
          data: {
            contratto_eol_id: contratto.id,
            opzione_scelta: 'RINNOVO',
            otp_verificato: true,
            otp_metodo: metodo_otp,
            ip_address: ip,
            user_agent: userAgent,
            note_cliente: JSON.stringify(prequalificazione),
          },
        });
        await tx.contratto_EOL.update({
          where: { id: contratto.id },
          data: {
            stato: 'DECISIONE_RINNOVO',
            agente_assegnato_id: agenteAssegnatoId,
          },
        });
        return d;
      });

      // Genera PDF conferma rinnovo
      const { hash, buffer: pdfBuffer } = await generaConfermaRinnovo(
        contratto.id,
        decisione.id,
        prequalificazione,
        { nome: contratto.cliente.ragione_sociale, ip, userAgent, otpVerificato: true },
      );

      // Invia email al cliente con PDF allegato
      let beni: Array<{ descrizione?: string }> = [];
      try { beni = JSON.parse(contratto.beni_json); } catch {}

      const htmlCliente = confermaRinnovoTemplate({
        ragione_sociale: contratto.cliente.ragione_sociale,
        numero_contratto_nsm: contratto.contratto_nsm_id,
        numero_contratto_grenke: contratto.contratto_grenke_id,
        tipo_device,
        numero_device,
        durata_desiderata,
        budget_mensile: budget_mensile ? formatEur(budget_mensile) : null,
        note: note || null,
        valore_gift_card: formatEur(Number(contratto.valore_gift_card)),
      });

      const oggettoCliente = `Conferma richiesta rinnovo — Contratto ${contratto.contratto_grenke_id}`;

      const sendCliente = await emailProviderPerAmbiente(contratto.ambiente).sendWithAttachment(
        contratto.cliente.email,
        oggettoCliente,
        htmlCliente,
        [{ filename: `conferma_rinnovo_${contratto.contratto_nsm_id}.pdf`, content: pdfBuffer }],
      );

      await prisma.comunicazione.create({
        data: {
          contratto_eol_id: contratto.id,
          tipo: 'CONFERMA_RINNOVO',
          canale: 'EMAIL',
          destinatario: contratto.cliente.email,
          oggetto: oggettoCliente,
          corpo_html: htmlCliente,
          data_invio: new Date(),
          esito_invio: sendCliente.success ? 'INVIATO' : 'ERRORE',
        },
      });

      // Notifica agente assegnato
      if (agenteAssegnatoId) {
        const agente = await prisma.utente_NSM.findUnique({ where: { id: agenteAssegnatoId } });
        if (agente) {
          const htmlAgente = notificaAgenteRinnovoTemplate({
            ragione_sociale: contratto.cliente.ragione_sociale,
            contratto_nsm: contratto.contratto_nsm_id,
            email_cliente: contratto.cliente.email,
            telefono_cliente: contratto.cliente.telefono || 'Non disponibile',
            monte_canoni: formatEur(Number(contratto.monte_canoni)),
            tipo_device,
            numero_device,
            durata_desiderata,
            budget_mensile: budget_mensile ? formatEur(budget_mensile) : null,
            note: note || null,
            valore_gift_card: formatEur(Number(contratto.valore_gift_card)),
            motivo_assegnazione: motivoAssegnazione,
          });

          const oggettoAgente = `Nuova richiesta rinnovo: ${contratto.cliente.ragione_sociale} — ${contratto.contratto_nsm_id}`;
          const sendAgente = await emailProviderPerAmbiente(contratto.ambiente).send(agente.email, oggettoAgente, htmlAgente);

          await prisma.comunicazione.create({
            data: {
              contratto_eol_id: contratto.id,
              tipo: 'NOTIFICA_AGENTE_RINNOVO',
              canale: 'EMAIL',
              destinatario: agente.email,
              oggetto: oggettoAgente,
              corpo_html: htmlAgente,
              data_invio: new Date(),
              esito_invio: sendAgente.success ? 'INVIATO' : 'ERRORE',
            },
          });
        }
      }

      await registraEvento(contratto.id, 'CLIENTE', contratto.cliente_id, 'DECISIONE_PRESA', {
        opzione: 'RINNOVO', decisione_id: decisione.id, prequalificazione,
      });

      res.json({
        success: true,
        messaggio: 'Richiesta di rinnovo confermata',
        decisione_id: decisione.id,
        pdf_hash: hash,
        valore_gift_card: Number(contratto.valore_gift_card),
      });
    } catch (err) {
      if (err instanceof SceltaRifiutata) { rispondiRifiuto(res, err); return; }
      console.error('[POST /api/cliente/decisione/rinnovo/conferma] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

// ===== RINNOVO COMPLETO (compound: scelta beni + rinnovo) =====

const iniziaRinnovoCompletoSchema = z.object({
  scelta_beni: z.enum(['TENGO', 'RESTITUISCO']),
  tipo_device: z.enum(['Prodotti Apple', 'Prodotti Samsung', 'Computer Windows', 'Laptop Windows', 'Altro']),
  numero_device: z.number().int().min(1).default(1),
  durata_desiderata: z.enum(['24', '36', '48']).transform(Number),
  budget_mensile: z.number().optional(),
  note: z.string().optional(),
  metodo_otp: z.enum(['EMAIL']),
});

router.post(
  '/decisione/rinnovo-completo/inizia',
  otpLimiter,
  verifyClienteToken,
  verificaOpzioneRinnovoAttiva,
  richiediTermineAperto(),
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const parsed = iniziaRinnovoCompletoSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ errore: 'Dati non validi', dettagli: parsed.error.flatten() });
        return;
      }

      const contratto = await prisma.contratto_EOL.findUnique({
        where: { id: req.contrattoEolId },
        include: { cliente: true },
      });

      if (!contratto) {
        res.status(404).json({ errore: 'Contratto non trovato' });
        return;
      }

      const statiValidi = ['COMUNICAZIONE_INVIATA', 'IN_ATTESA_DECISIONE', 'LISTA_RICEVUTA'];
      if (!statiValidi.includes(contratto.stato)) {
        res.status(400).json({ errore: `Stato pratica non valido: ${contratto.stato}` });
        return;
      }

      const decisioneEsistente = await prisma.decisione_Cliente.findFirst({
        where: { contratto_eol_id: contratto.id },
      });
      if (decisioneEsistente) {
        res.status(409).json({ errore: 'Decisione già registrata per questa pratica' });
        return;
      }

      const { metodo_otp } = parsed.data;
      const destinatario = metodo_otp === 'EMAIL'
        ? contratto.cliente.email
        : (contratto.cliente.telefono || contratto.cliente.email);

      await generateOtp(metodo_otp, destinatario, contratto.ambiente);

      // Condizionato: se nel frattempo lo scheduler ha marcato il silenzio,
      // non va riaperto da qui.
      await prisma.contratto_EOL.updateMany({
        where: { id: contratto.id, stato: { in: ['COMUNICAZIONE_INVIATA', 'LISTA_RICEVUTA'] } },
        data: { stato: 'IN_ATTESA_DECISIONE' },
      });

      res.json({
        success: true,
        messaggio: `Codice OTP inviato via ${metodo_otp}`,
        destinatario_mascherato: destinatario.replace(/(.{3}).*(@.*)/, '$1***$2'),
      });
    } catch (err) {
      console.error('[POST /api/cliente/decisione/rinnovo-completo/inizia] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

const confermaRinnovoCompletoSchema = z.object({
  codice: z.string().length(6),
  metodo_otp: z.enum(['EMAIL']),
  scelta_beni: z.enum(['TENGO', 'RESTITUISCO']),
  tipo_device: z.enum(['Prodotti Apple', 'Prodotti Samsung', 'Computer Windows', 'Laptop Windows', 'Altro']),
  numero_device: z.number().int().min(1).default(1),
  durata_desiderata: z.number().int(),
  budget_mensile: z.number().optional(),
  note: z.string().optional(),
});

router.post(
  '/decisione/rinnovo-completo/conferma',
  verifyClienteToken,
  verificaOpzioneRinnovoAttiva,
  richiediTermineAperto(),
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const parsed = confermaRinnovoCompletoSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ errore: 'Dati non validi', dettagli: parsed.error.flatten() });
        return;
      }

      const contratto = await prisma.contratto_EOL.findUnique({
        where: { id: req.contrattoEolId },
        include: { cliente: true, agente_originario: true },
      });

      if (!contratto) {
        res.status(404).json({ errore: 'Contratto non trovato' });
        return;
      }

      const decisioneEsistente = await prisma.decisione_Cliente.findFirst({
        where: { contratto_eol_id: contratto.id },
      });
      if (decisioneEsistente) {
        res.status(409).json({ errore: 'Decisione già registrata per questa pratica' });
        return;
      }

      const { codice, metodo_otp, scelta_beni, tipo_device, numero_device, durata_desiderata, budget_mensile, note } = parsed.data;
      const destinatario = metodo_otp === 'EMAIL'
        ? contratto.cliente.email
        : (contratto.cliente.telefono || contratto.cliente.email);

      const otpResult = await verifyOtp(metodo_otp, destinatario, codice);
      if (!otpResult.valid) {
        res.status(400).json({ errore: otpResult.errore });
        return;
      }

      const ip = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'unknown';
      const userAgent = req.headers['user-agent'] || 'unknown';

      await registraEvento(contratto.id, 'CLIENTE', contratto.cliente_id, 'OTP_VERIFICATO', {
        metodo: metodo_otp, opzione: 'RINNOVO_COMPLETO', scelta_beni,
      });

      const prequalificazione: PrequalificazioneRinnovo = {
        tipo_device,
        numero_device,
        durata_desiderata,
        budget_mensile,
        note,
      };

      // Crea DUE decisioni in una transazione: una per i beni, una per il rinnovo
      const opzioneBeni = scelta_beni === 'TENGO' ? 'RINNOVO_RIACQUISTO_BENI' : 'RINNOVO_RESTITUZIONE_BENI';

      // Si congela il prezzo EFFETTIVO, sconto compreso: e' quello su cui
      // il cliente ha deciso, non il listino.
      const notaBeni = scelta_beni === 'TENGO'
        ? JSON.stringify({ prezzo_riacquisto: (await (await import('../services/pricing.service.js')).prezzoRiacquisto(contratto)).netto })
        : null;

      // Assegna agente (sola lettura: resta fuori dal lucchetto)
      const { agenteAssegnatoId, motivoAssegnazione } = await assegnaPratica(contratto.id);

      const [decisioneBeni, decisioneRinnovo] = await registraSceltaEntroTermine(contratto.id, {}, async tx => {
        const beni = await tx.decisione_Cliente.create({
          data: {
            contratto_eol_id: contratto.id,
            opzione_scelta: opzioneBeni,
            otp_verificato: true,
            otp_metodo: metodo_otp,
            ip_address: ip,
            user_agent: userAgent,
            note_cliente: notaBeni,
          },
        });
        const rinnovo = await tx.decisione_Cliente.create({
          data: {
            contratto_eol_id: contratto.id,
            opzione_scelta: 'RINNOVO',
            otp_verificato: true,
            otp_metodo: metodo_otp,
            ip_address: ip,
            user_agent: userAgent,
            note_cliente: JSON.stringify(prequalificazione),
          },
        });
        await tx.contratto_EOL.update({
          where: { id: contratto.id },
          data: {
            stato: 'DECISIONE_RINNOVO',
            agente_assegnato_id: agenteAssegnatoId,
          },
        });
        return [beni, rinnovo] as const;
      });

      // Genera PDF conferma rinnovo
      const { hash, buffer: pdfBuffer } = await generaConfermaRinnovo(
        contratto.id,
        decisioneRinnovo.id,
        prequalificazione,
        { nome: contratto.cliente.ragione_sociale, ip, userAgent, otpVerificato: true },
      );

      // Invia email al cliente con PDF allegato
      let beni: Array<{ descrizione?: string }> = [];
      try { beni = JSON.parse(contratto.beni_json); } catch {}

      const htmlCliente = confermaRinnovoTemplate({
        ragione_sociale: contratto.cliente.ragione_sociale,
        numero_contratto_nsm: contratto.contratto_nsm_id,
        numero_contratto_grenke: contratto.contratto_grenke_id,
        tipo_device,
        numero_device,
        durata_desiderata,
        budget_mensile: budget_mensile ? formatEur(budget_mensile) : null,
        note: note || null,
        valore_gift_card: formatEur(Number(contratto.valore_gift_card)),
        scelta_beni: scelta_beni === 'TENGO' ? 'Acquisto beni attuali' : 'Restituzione beni attuali',
        prezzo_riacquisto: scelta_beni === 'TENGO' ? formatEur(Number(contratto.pricing_riacquisto)) : null,
      });

      const oggettoCliente = `Conferma richiesta rinnovo — Contratto ${contratto.contratto_grenke_id}`;

      const sendCliente = await emailProviderPerAmbiente(contratto.ambiente).sendWithAttachment(
        contratto.cliente.email,
        oggettoCliente,
        htmlCliente,
        [{ filename: `conferma_rinnovo_${contratto.contratto_nsm_id}.pdf`, content: pdfBuffer }],
      );

      await prisma.comunicazione.create({
        data: {
          contratto_eol_id: contratto.id,
          tipo: 'CONFERMA_RINNOVO',
          canale: 'EMAIL',
          destinatario: contratto.cliente.email,
          oggetto: oggettoCliente,
          corpo_html: htmlCliente,
          data_invio: new Date(),
          esito_invio: sendCliente.success ? 'INVIATO' : 'ERRORE',
        },
      });

      // Notifica agente assegnato
      if (agenteAssegnatoId) {
        const agente = await prisma.utente_NSM.findUnique({ where: { id: agenteAssegnatoId } });
        if (agente) {
          const htmlAgente = notificaAgenteRinnovoTemplate({
            ragione_sociale: contratto.cliente.ragione_sociale,
            contratto_nsm: contratto.contratto_nsm_id,
            email_cliente: contratto.cliente.email,
            telefono_cliente: contratto.cliente.telefono || 'Non disponibile',
            monte_canoni: formatEur(Number(contratto.monte_canoni)),
            tipo_device,
            numero_device,
            durata_desiderata,
            budget_mensile: budget_mensile ? formatEur(budget_mensile) : null,
            note: note || null,
            valore_gift_card: formatEur(Number(contratto.valore_gift_card)),
            motivo_assegnazione: motivoAssegnazione,
            scelta_beni: scelta_beni === 'TENGO' ? 'Acquisto beni attuali' : 'Restituzione beni attuali',
            prezzo_riacquisto: scelta_beni === 'TENGO' ? formatEur(Number(contratto.pricing_riacquisto)) : null,
          });

          const oggettoAgente = `Nuova richiesta rinnovo: ${contratto.cliente.ragione_sociale} — ${contratto.contratto_nsm_id}`;
          const sendAgente = await emailProviderPerAmbiente(contratto.ambiente).send(agente.email, oggettoAgente, htmlAgente);

          await prisma.comunicazione.create({
            data: {
              contratto_eol_id: contratto.id,
              tipo: 'NOTIFICA_AGENTE_RINNOVO',
              canale: 'EMAIL',
              destinatario: agente.email,
              oggetto: oggettoAgente,
              corpo_html: htmlAgente,
              data_invio: new Date(),
              esito_invio: sendAgente.success ? 'INVIATO' : 'ERRORE',
            },
          });
        }
      }

      // Se il cliente tiene i beni: gestisci pagamento differito (come per riacquisto)
      let pagamento_info: { pagamento_differito?: boolean; data_pagamento?: string; pagamento_immediato?: boolean } = {};
      if (scelta_beni === 'TENGO') {
        const finestra = await finestraPagamentoAperta(contratto);
        pagamento_info = finestra.aperta
          ? { pagamento_immediato: true }
          : { pagamento_differito: true, data_pagamento: finestra.data_apertura?.toISOString() };
      }

      await registraEvento(contratto.id, 'CLIENTE', contratto.cliente_id, 'DECISIONE_PRESA', {
        opzione: 'RINNOVO_COMPLETO',
        scelta_beni,
        decisione_beni_id: decisioneBeni.id,
        decisione_rinnovo_id: decisioneRinnovo.id,
        prequalificazione,
      });

      res.json({
        success: true,
        messaggio: 'Richiesta di rinnovo confermata',
        decisione_rinnovo_id: decisioneRinnovo.id,
        decisione_beni_id: decisioneBeni.id,
        scelta_beni,
        pdf_hash: hash,
        valore_gift_card: Number(contratto.valore_gift_card),
        ...pagamento_info,
      });
    } catch (err) {
      if (err instanceof SceltaRifiutata) { rispondiRifiuto(res, err); return; }
      console.error('[POST /api/cliente/decisione/rinnovo-completo/conferma] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

// ===== CONTATTO PERSONALIZZATO ROUTE =====

const decisioneContattoSchema = z.object({
  fascia_oraria: z.enum(['MATTINA', 'POMERIGGIO', 'INDIFFERENTE']),
  modalita_preferita: z.enum(['TELEFONO', 'EMAIL', 'VIDEOCALL']),
  note: z.string().optional(),
});

router.post(
  '/decisione/contatto',
  verifyClienteToken,
  richiediTermineAperto(),
  async (req: ClienteAuthenticatedRequest, res: Response) => {
    try {
      const parsed = decisioneContattoSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ errore: 'Dati non validi', dettagli: parsed.error.flatten() });
        return;
      }

      const contratto = await prisma.contratto_EOL.findUnique({
        where: { id: req.contrattoEolId },
        include: { cliente: true, agente_originario: true },
      });

      if (!contratto) {
        res.status(404).json({ errore: 'Contratto non trovato' });
        return;
      }

      const statiValidi = ['COMUNICAZIONE_INVIATA', 'IN_ATTESA_DECISIONE', 'LISTA_RICEVUTA'];
      if (!statiValidi.includes(contratto.stato)) {
        res.status(400).json({ errore: `Stato pratica non valido: ${contratto.stato}` });
        return;
      }

      const decisioneEsistente = await prisma.decisione_Cliente.findFirst({
        where: { contratto_eol_id: contratto.id },
      });
      if (decisioneEsistente) {
        res.status(409).json({ errore: 'Decisione già registrata per questa pratica' });
        return;
      }

      const { fascia_oraria, modalita_preferita, note } = parsed.data;
      const ip = (req.headers['x-forwarded-for'] as string) || req.socket.remoteAddress || 'unknown';
      const userAgent = req.headers['user-agent'] || 'unknown';

      // Assegna agente (sola lettura: resta fuori dal lucchetto)
      const { agenteAssegnatoId, motivoAssegnazione } = await assegnaPratica(contratto.id);

      // Decisione, richiesta di contatto e stato insieme, sotto lucchetto
      const decisione = await registraSceltaEntroTermine(contratto.id, {}, async tx => {
        const d = await tx.decisione_Cliente.create({
          data: {
            contratto_eol_id: contratto.id,
            opzione_scelta: 'CONTATTO',
            otp_verificato: false,
            ip_address: ip,
            user_agent: userAgent,
            note_cliente: note || null,
          },
        });
        await tx.richiesta_Contatto.create({
          data: {
            contratto_eol_id: contratto.id,
            origine: 'OPZIONE_CONTATTO_PERSONALIZZATO',
            nome_referente: contratto.cliente.referente_nome || contratto.cliente.ragione_sociale,
            telefono: contratto.cliente.telefono || '',
            fascia_oraria,
            modalita_preferita,
            note: note || null,
            agente_assegnato_id: agenteAssegnatoId,
            stato: 'DA_GESTIRE',
          },
        });
        await tx.contratto_EOL.update({
          where: { id: contratto.id },
          data: {
            stato: 'DECISIONE_CONTATTO',
            agente_assegnato_id: agenteAssegnatoId,
          },
        });
        return d;
      });

      // Notifica agente assegnato
      if (agenteAssegnatoId) {
        const agente = await prisma.utente_NSM.findUnique({ where: { id: agenteAssegnatoId } });
        if (agente) {
          const htmlAgente = notificaAgenteContattoTemplate({
            ragione_sociale: contratto.cliente.ragione_sociale,
            contratto_nsm: contratto.contratto_nsm_id,
            email_cliente: contratto.cliente.email,
            telefono_cliente: contratto.cliente.telefono || 'Non disponibile',
            monte_canoni: formatEur(Number(contratto.monte_canoni)),
            fascia_oraria,
            modalita_preferita,
            note: note || null,
            motivo_assegnazione: motivoAssegnazione,
          });

          const oggettoAgente = `Richiesta contatto personalizzato: ${contratto.cliente.ragione_sociale} — ${contratto.contratto_nsm_id}`;
          const sendAgente = await emailProviderPerAmbiente(contratto.ambiente).send(agente.email, oggettoAgente, htmlAgente);

          await prisma.comunicazione.create({
            data: {
              contratto_eol_id: contratto.id,
              tipo: 'NOTIFICA_AGENTE_CONTATTO',
              canale: 'EMAIL',
              destinatario: agente.email,
              oggetto: oggettoAgente,
              corpo_html: htmlAgente,
              data_invio: new Date(),
              esito_invio: sendAgente.success ? 'INVIATO' : 'ERRORE',
            },
          });
        }
      }

      await registraEvento(contratto.id, 'CLIENTE', contratto.cliente_id, 'DECISIONE_PRESA', {
        opzione: 'CONTATTO', decisione_id: decisione.id, fascia_oraria, modalita_preferita,
      });

      await registraEvento(contratto.id, 'CLIENTE', contratto.cliente_id, 'RICHIESTA_CONTATTO_CREATA', {
        origine: 'OPZIONE_CONTATTO_PERSONALIZZATO',
      });

      res.json({
        success: true,
        messaggio: 'Richiesta di contatto personalizzato registrata. Ti contatteremo a breve.',
        decisione_id: decisione.id,
      });
    } catch (err) {
      if (err instanceof SceltaRifiutata) { rispondiRifiuto(res, err); return; }
      console.error('[POST /api/cliente/decisione/contatto] Errore:', err);
      res.status(500).json({ errore: 'Errore interno' });
    }
  },
);

// GET /api/cliente/pratica-scaduta-info — dati minimi per la pagina "termini
// scaduti": il token del link è SCADUTO ma la firma viene comunque verificata
// (ignoreExpiration), così mostriamo al cliente il numero di contratto Grenke
// da riferire all'operatore telefonico Grenke.
router.get('/pratica-scaduta-info', async (req: Request, res: Response) => {
  try {
    const token = String(req.query.token || '');
    if (!token) {
      res.status(400).json({ errore: 'Token mancante' });
      return;
    }
    const secret = process.env.JWT_SECRET || 'change-me-in-production';
    const payload = jwt.verify(token, secret, { ignoreExpiration: true }) as { contratto_eol_id?: string };
    if (!payload.contratto_eol_id) {
      res.status(401).json({ errore: 'Token non valido' });
      return;
    }
    const contratto = await prisma.contratto_EOL.findUnique({
      where: { id: payload.contratto_eol_id },
      select: { contratto_grenke_id: true, data_scadenza: true, cliente: { select: { ragione_sociale: true } } },
    });
    if (!contratto) {
      res.status(404).json({ errore: 'Pratica non trovata' });
      return;
    }
    const configService = await import('../services/config.service.js');
    res.json({
      numero_contratto_grenke: contratto.contratto_grenke_id,
      ragione_sociale: contratto.cliente.ragione_sociale,
      data_fine_noleggio: contratto.data_scadenza
        ? new Date(contratto.data_scadenza).toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' })
        : null,
      telefono_grenke: await configService.getTesto('recapiti.telefono_grenke', '02-30082525'),
    });
  } catch {
    res.status(401).json({ errore: 'Token non valido' });
  }
});

// GET /api/cliente/config-testi — testi dinamici per area cliente
router.get('/config-testi', verifyClienteToken, async (_req: ClienteAuthenticatedRequest, res: Response) => {
  try {
    const { getCategoria } = await import('../services/impostazioni.service.js');
    const areaCliente = await getCategoria('AREA_CLIENTE');
    const flags = await getCategoria('FEATURE_FLAGS');

    const testi: Record<string, string> = {};
    for (const imp of areaCliente) {
      testi[imp.chiave] = imp.valore;
    }

    const featureFlags: Record<string, boolean> = {};
    for (const imp of flags) {
      featureFlags[imp.chiave] = imp.valore === 'true';
    }

    res.json({ testi, featureFlags });
  } catch (err) {
    console.error('[GET /api/cliente/config-testi] Errore:', err);
    res.status(500).json({ errore: 'Errore interno' });
  }
});

// GET /api/cliente/configurazione — config pubblica per area cliente (titoli, descrizioni, flags)
router.get('/configurazione', verifyClienteToken, async (_req: ClienteAuthenticatedRequest, res: Response) => {
  try {
    const configService = await import('../services/config.service.js');

    res.json({
      abilita_gift_card: await configService.getBooleano('flags.abilita_gift_card', true),
      abilita_opzione_rinnovo: await configService.getBooleano('flags.abilita_opzione_rinnovo', true),
      abilita_pagamento_online: await configService.getBooleano('flags.abilita_pagamento_online', false),
      pagamento_intestatario: await configService.getTesto('pagamenti.intestatario', 'Integra Systems S.r.l.'),
      pagamento_iban: await configService.getTesto('pagamenti.iban', 'IT96S0853001002000000267119'),
      pagamento_banca: await configService.getTesto('pagamenti.banca', 'Banca d\'Alba'),
      titolo_opzione_rinnovo: await configService.getTesto('cliente.titolo_opzione_rinnovo', 'Fai un nuovo contratto con noi'),
      desc_opzione_rinnovo: await configService.getTesto('cliente.desc_opzione_rinnovo', 'Prosegui con un nuovo contratto FLEX scegliendo dispositivi, quantità e durata in base alle tue esigenze.'),
      titolo_opzione_riacquisto: await configService.getTesto('cliente.titolo_opzione_riacquisto', 'Prenota l\'acquisto del bene'),
      desc_opzione_riacquisto: await configService.getTesto('cliente.desc_opzione_riacquisto', 'Prenota l\'acquisto dei beni in locazione al prezzo di acquisto indicato. L\'acquisto riguarda tutti i beni del contratto: non è possibile acquistarne solo una parte. NON paghi ora! Il pagamento ti sarà richiesto 26 giorni prima della scadenza del contratto.'),
      titolo_opzione_contatto: await configService.getTesto('cliente.titolo_opzione_contatto', 'Contatto personalizzato'),
      desc_opzione_contatto: await configService.getTesto('cliente.desc_opzione_contatto', 'Hai dubbi o esigenze particolari? Un nostro consulente ti ricontatterà.'),
      titolo_opzione_restituzione: await configService.getTesto('cliente.titolo_opzione_restituzione', 'Restituisci i beni'),
      desc_opzione_restituzione: await configService.getTesto('cliente.desc_opzione_restituzione', 'Concludi il contratto e restituisci i beni alla società di noleggio.'),
      testo_widget_chiamami: await configService.getTesto('cliente.testo_widget_chiamami', 'Hai bisogno di parlare con noi prima di decidere?'),
      testo_avviso_proroga: await configService.getTesto('cliente.testo_avviso_proroga', 'In assenza di scelta entro la deadline, il contratto proseguirà in proroga con canoni invariati per 6 mesi.'),
    });
  } catch (err) {
    console.error('[GET /api/cliente/configurazione] Errore:', err);
    res.status(500).json({ errore: 'Errore interno' });
  }
});

export default router;
