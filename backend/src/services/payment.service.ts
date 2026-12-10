import { Prisma } from '@prisma/client';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { prisma } from '../lib/db.js';
import { MockFabrickProvider } from '../providers/payment/fabrick.provider.js';
import { MockStripeProvider } from '../providers/payment/stripe.provider.js';
import { StripeProvider } from '../providers/payment/stripe.real.provider.js';
import { chiaveAmmessaPerCheckout, valutaEsitoStripe } from '../providers/payment/esito-stripe.js';
import { generaRicevutaPagamento } from './invoice.service.js';
import { registraEvento } from './audit.service.js';
import { loadDocument } from './storage.service.js';
import { importiRiacquisto } from './pricing.service.js';
import * as configService from './config.service.js';
import { emailProviderPerAmbiente } from '../providers/notification/email.provider.js';
import { beniInclusi, beniEsclusi, formatBene } from '../lib/beni.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pricingRules = JSON.parse(
  readFileSync(resolve(__dirname, '../../../config/pricing_rules.json'), 'utf-8'),
);
const fabrickMock = new MockFabrickProvider();
const stripeMock = new MockStripeProvider();
export const stripeProvider = process.env.STRIPE_SECRET_KEY
  ? new StripeProvider(process.env.STRIPE_SECRET_KEY)
  : null;

type MetodoOnline = 'FABRICK' | 'STRIPE';

export function simulazionePagamentiAttiva(): boolean {
  const ambiente = process.env.NODE_ENV;
  return (ambiente === 'development' || ambiente === 'test')
    && process.env.EOL_PAYMENT_SIMULATION === '1';
}

function providerPerCheckout(metodo: MetodoOnline, ambiente: string) {
  if (ambiente !== 'LIVE' && ambiente !== 'TEST') return null;
  if (
    metodo === 'STRIPE'
    && stripeProvider
    && chiaveAmmessaPerCheckout(ambiente, stripeProvider.live)
    && process.env.STRIPE_WEBHOOK_SECRET
  ) return stripeProvider;

  if (ambiente !== 'TEST' || !simulazionePagamentiAttiva()) return null;
  return metodo === 'STRIPE' ? stripeMock : fabrickMock;
}

export function metodoOnlineDisponibile(metodo: MetodoOnline, ambiente: string): boolean {
  return providerPerCheckout(metodo, ambiente) !== null;
}

/**
 * Il pagamento online e' attivo per una pratica di questo ambiente?
 * Flag generale piu' la regola di apertura del checkout: e' cio' che decide la
 * guardia di scegli-metodo e cio' che i testi al cliente (area riservata e
 * invito al pagamento) devono promettere. Una pratica TEST con chiave live
 * risponde no anche a flag acceso.
 */
export async function pagamentoOnlineAttivo(metodo: MetodoOnline, ambiente: string): Promise<boolean> {
  return await configService.getBooleano('flags.abilita_pagamento_online', false)
    && metodoOnlineDisponibile(metodo, ambiente);
}

// Il calcolo degli importi vive in pricing.service.ts: e' l'unico posto che
// sa se al cliente spetta lo sconto per il nuovo noleggio. Qui c'era una copia
// della moltiplicazione per l'IVA, che con lo sconto sarebbe diventata una
// seconda verita' sul prezzo.

export async function initiatePayment(
  contrattoEolId: string,
  metodo: MetodoOnline,
): Promise<{ session_id: string; redirect_url: string; importi: { importo_netto: number; importo_iva: number; importo_totale: number } }> {
  const contratto = await prisma.contratto_EOL.findUnique({
    where: { id: contrattoEolId },
    include: { cliente: true },
  });

  if (!contratto) throw new Error('Contratto non trovato');

  const provider = providerPerCheckout(metodo, contratto.ambiente);
  if (!provider) throw new Error('Metodo di pagamento non disponibile per questa pratica');
  const importi = await importiRiacquisto(contratto);
  const importoCent = Math.round(importi.importo_totale * 100);
  if (!Number.isSafeInteger(importoCent) || importoCent <= 0) {
    throw new Error('Importo del pagamento non valido');
  }

  const session = await provider.initiatePayment(importi.importo_totale, 'EUR', {
    contratto_eol_id: contratto.id,
    cliente_ragione_sociale: contratto.cliente.ragione_sociale,
    contratto_nsm_id: contratto.contratto_nsm_id,
  });

  await prisma.pagamento.create({
    data: {
      contratto_eol_id: contrattoEolId,
      importo_netto: new Prisma.Decimal(importi.importo_netto),
      importo_iva: new Prisma.Decimal(importi.importo_iva),
      importo_totale: new Prisma.Decimal(importi.importo_totale),
      metodo,
      stato: 'INIZIATO',
      session_id: session.session_id,
      natura_giuridica: 'ACCONTO',
    },
  });

  await registraEvento(contrattoEolId, 'CLIENTE', contratto.cliente_id, 'PAGAMENTO_INIZIATO', {
    metodo,
    session_id: session.session_id,
    importo_totale: importi.importo_totale,
  });

  return { session_id: session.session_id, redirect_url: session.redirect_url, importi };
}

// --- Bonifico bancario manuale ---
// Il cliente vede l'IBAN nella mascherina di pagamento, esegue il bonifico
// dalla propria banca e lo dichiara nell'app; il backoffice verifica l'accredito
// e lo registra con confermaBonificoRicevuto. I provider online (Fabrick/Stripe)
// restano nel codice, disattivati dal flag flags.abilita_pagamento_online.

export async function dichiaraBonifico(contrattoEolId: string): Promise<{
  pagamento_id: string;
  gia_dichiarato: boolean;
  importi: { importo_netto: number; importo_iva: number; importo_totale: number };
}> {
  const contratto = await prisma.contratto_EOL.findUnique({
    where: { id: contrattoEolId },
    include: { cliente: true },
  });
  if (!contratto) throw new Error('Contratto non trovato');

  const importi = await importiRiacquisto(contratto);

  // Idempotenza: una sola dichiarazione di bonifico attiva per pratica
  const esistente = await prisma.pagamento.findFirst({
    where: {
      contratto_eol_id: contrattoEolId,
      metodo: 'BONIFICO',
      stato: { in: ['DICHIARATO', 'COMPLETATO'] },
    },
  });
  if (esistente) {
    return { pagamento_id: esistente.id, gia_dichiarato: true, importi };
  }

  const pagamento = await prisma.pagamento.create({
    data: {
      contratto_eol_id: contrattoEolId,
      importo_netto: new Prisma.Decimal(importi.importo_netto),
      importo_iva: new Prisma.Decimal(importi.importo_iva),
      importo_totale: new Prisma.Decimal(importi.importo_totale),
      metodo: 'BONIFICO',
      stato: 'DICHIARATO',
      natura_giuridica: 'ACCONTO',
    },
  });

  await registraEvento(contrattoEolId, 'CLIENTE', contratto.cliente_id, 'BONIFICO_DICHIARATO', {
    pagamento_id: pagamento.id,
    importo_totale: importi.importo_totale,
  });

  return { pagamento_id: pagamento.id, gia_dichiarato: false, importi };
}

export async function confermaBonificoRicevuto(
  contrattoEolId: string,
  utenteId: string,
  riferimento?: string,
): Promise<{ pagamento_id: string; fattura_path: string; fattura_numero: string }> {
  const contratto = await prisma.contratto_EOL.findUnique({
    where: { id: contrattoEolId },
    include: { cliente: true },
  });
  if (!contratto) throw new Error('Contratto non trovato');
  if (contratto.stato === 'RIACQUISTO_PAGATO') throw new Error('Pratica già pagata');

  // Se il cliente non ha dichiarato il bonifico nell'app (ha pagato e basta),
  // il pagamento viene creato al volo al momento della registrazione.
  let pagamento = await prisma.pagamento.findFirst({
    where: { contratto_eol_id: contrattoEolId, metodo: 'BONIFICO', stato: 'DICHIARATO' },
  });
  if (!pagamento) {
    const importi = await importiRiacquisto(contratto);
    pagamento = await prisma.pagamento.create({
      data: {
        contratto_eol_id: contrattoEolId,
        importo_netto: new Prisma.Decimal(importi.importo_netto),
        importo_iva: new Prisma.Decimal(importi.importo_iva),
        importo_totale: new Prisma.Decimal(importi.importo_totale),
        metodo: 'BONIFICO',
        stato: 'DICHIARATO',
        natura_giuridica: 'ACCONTO',
      },
    });
  }

  const fattura = await generaRicevutaPagamento(pagamento.id);

  await prisma.$transaction([
    prisma.pagamento.update({
      where: { id: pagamento.id },
      data: {
        stato: 'COMPLETATO',
        data_completato: new Date(),
        riferimento_transazione: riferimento || null,
      },
    }),
    prisma.contratto_EOL.update({
      where: { id: contrattoEolId },
      data: { stato: 'RIACQUISTO_PAGATO' },
    }),
  ]);

  await registraEvento(contrattoEolId, 'BACKOFFICE', utenteId, 'PAGAMENTO_COMPLETATO', {
    pagamento_id: pagamento.id,
    metodo: 'BONIFICO',
    importo_totale: Number(pagamento.importo_totale),
    riferimento_transazione: riferimento || null,
  });

  return { pagamento_id: pagamento.id, fattura_path: fattura.pdfPath, fattura_numero: fattura.fatturaNumero };
}

export async function verifyPayment(sessionId: string, contrattoEolId: string): Promise<{
  stato: string;
  transaction_id?: string;
} | null> {
  const pagamento = await prisma.pagamento.findFirst({
    where: { session_id: sessionId, contratto_eol_id: contrattoEolId },
  });
  if (!pagamento) return null;

  return {
    stato: pagamento.stato,
    transaction_id: pagamento.riferimento_transazione || undefined,
  };
}


/**
 * Invia al cliente la ricevuta di pagamento con il PDF allegato.
 *
 * Sta qui e non nelle rotte perche' serve a DUE percorsi: il bonifico
 * confermato dal backoffice e l'incasso online chiuso dal webhook. Quando
 * esisteva solo nella rotta del bonifico, chi pagava con carta non riceveva
 * nulla (rilevato il 04/09/2026 sul primo pagamento Stripe andato a buon fine).
 *
 * Best effort: un invio fallito non annulla il pagamento, che resta registrato.
 */
export async function inviaRicevutaAlCliente(
  contrattoEolId: string,
  fatturaNumero: string,
  fatturaPath: string,
  operatoreId?: string,
): Promise<boolean> {
  try {
    const contratto = await prisma.contratto_EOL.findUnique({
      where: { id: contrattoEolId },
      include: { cliente: true },
    });
    if (!contratto || contratto.cliente.opt_out_comunicazioni) return false;

    const pdfBuffer = await loadDocument(fatturaPath);

    // Riacquisto parziale: nella stessa mail va detto cosa resta da restituire
    const daRestituire = beniEsclusi(contratto.beni_json, contratto.beni_esclusi_json).map(formatBene);
    const acquistati = beniInclusi(contratto.beni_json, contratto.beni_esclusi_json).map(formatBene);
    const bloccoReso = daRestituire.length === 0 ? '' : `
      <div style="background:#fffbeb;border-left:4px solid #f59e0b;padding:14px 18px;margin:18px 0;">
        <p style="margin:0 0 8px;"><strong>Dispositivi da restituire</strong></p>
        <p style="margin:0 0 8px;">L'acquisto riguarda: <strong>${acquistati.join(', ')}</strong>.
        I restanti dispositivi del contratto devono essere restituiti:</p>
        <p style="margin:0 0 8px;"><strong>${daRestituire.join(', ')}</strong></p>
        <p style="margin:0 0 4px;">Prima della spedizione:</p>
        <ol style="margin:0 0 8px;padding-left:20px;">
          <li>Disattivi Find My iPhone / Samsung Knox</li>
          <li>Esegua il reset del dispositivo</li>
          <li>Verifichi funzionamento ed eventuali danni</li>
          <li>Utilizzi l'imballo originale o equivalente</li>
        </ol>
        <p style="margin:0;">Spedisca a: <strong>Integra Systems Srl, Via Tunisia 5, 10093 Collegno (TO)</strong>.
        Le spese di spedizione sono a carico del cliente.</p>
      </div>`;

    const html = `
      <div style="font-family:Arial,Helvetica,sans-serif;color:#374151;font-size:15px;line-height:1.6;">
        <p>Gentile <strong>${contratto.cliente.ragione_sociale}</strong>,</p>
        <p>confermiamo di aver ricevuto il pagamento per il riacquisto dei beni del contratto
        n. <strong>${contratto.contratto_grenke_id}</strong>.</p>
        <p>In allegato trova la ricevuta n. ${fatturaNumero}.</p>
        ${bloccoReso}
        <p>Cordiali saluti,<br><strong>Il Team Noleggio Su Misura</strong><br>
        <span style="font-size:13px;color:#6b7280;">Divisione Rental di Integra Systems Srl</span></p>
      </div>`;

    const oggetto = `Pagamento ricevuto — ricevuta riacquisto contratto n. ${contratto.contratto_grenke_id}`;
    const esito = await emailProviderPerAmbiente(contratto.ambiente).sendWithAttachment(
      contratto.cliente.email,
      oggetto,
      html,
      [{ filename: `ricevuta_${fatturaNumero}.pdf`, content: pdfBuffer }],
    );

    await prisma.comunicazione.create({
      data: {
        contratto_eol_id: contrattoEolId,
        tipo: 'RICEVUTA_PAGAMENTO',
        canale: 'EMAIL',
        destinatario: contratto.cliente.email,
        oggetto,
        corpo_html: html,
        allegati_json: JSON.stringify([`ricevuta_${fatturaNumero}.pdf`]),
        data_invio: new Date(),
        esito_invio: esito.success ? 'INVIATO' : 'ERRORE',
        operatore_id: operatoreId ?? null,
      },
    });

    return esito.success;
  } catch (err) {
    console.log(`[Ricevuta] Invio fallito per ${contrattoEolId}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export async function gestisciWebhookStripe(
  sessionId: string,
  contrattoEvento: string | undefined,
): Promise<string> {
  if (!stripeProvider) throw new Error('Stripe non configurato');
  const pagamento = await prisma.pagamento.findUnique({
    where: { session_id: sessionId },
    include: { contratto_eol: { select: { ambiente: true } } },
  });

  if (!pagamento) {
    if (!contrattoEvento) return 'IGNORATO';
    // Sessione nata da EOL ma senza tentativo nel DB: succede quando il reset
    // dei dati di prova cancella una pratica TEST con un checkout ancora
    // aperto, che il giorno dopo scade. Senza incasso non c'e' nulla da
    // registrare, e rispondere errore farebbe ritentare Stripe per tre giorni.
    // Con un incasso invece l'evento resta da ritentare e finisce nei log.
    const sessione = await stripeProvider.leggiSessione(sessionId);
    if (sessione.payment_status === 'unpaid') return 'IGNORATO';
    throw new Error('Incasso Stripe senza tentativo EOL corrispondente');
  }
  if (pagamento.metodo !== 'STRIPE') throw new Error('Sessione associata a un metodo diverso da Stripe');
  const ambiente = pagamento.contratto_eol.ambiente;
  if (ambiente !== 'LIVE' && ambiente !== 'TEST') throw new Error('Ambiente pratica non riconosciuto');

  const sessione = await stripeProvider.leggiSessione(sessionId);
  const esito = valutaEsitoStripe(sessione, {
    sessionId,
    contrattoId: pagamento.contratto_eol_id,
    importoCent: Math.round(Number(pagamento.importo_totale) * 100),
    ambiente,
  });
  if (esito.stato === 'DA_VERIFICARE') throw new Error('Incasso Stripe discordante dai dati EOL');
  if (esito.stato === 'INIZIATO' || pagamento.stato === 'COMPLETATO') return pagamento.stato;

  if (esito.stato === 'FALLITO') {
    const aggiornato = await prisma.pagamento.updateMany({
      where: { id: pagamento.id, stato: 'INIZIATO' },
      data: { stato: 'FALLITO' },
    });
    if (aggiornato.count === 1) {
      await registraEvento(pagamento.contratto_eol_id, 'SISTEMA', 'STRIPE', 'PAGAMENTO_FALLITO', {
        pagamento_id: pagamento.id,
      });
    }
    return aggiornato.count === 1 ? 'FALLITO' : 'GIA_ELABORATO';
  }

  const nuovoIncasso = await registraIncassoOnline(pagamento, esito.riferimento);
  return nuovoIncasso ? 'COMPLETATO' : 'GIA_ELABORATO';
}

async function registraIncassoOnline(
  pagamento: { id: string; contratto_eol_id: string; stato: string; metodo: string; importo_totale: Prisma.Decimal },
  riferimento: string,
): Promise<boolean> {
  const esitoRegistrazione = await prisma.$transaction(async tx => {
    const aggiornato = await tx.pagamento.updateMany({
      where: { id: pagamento.id, stato: { in: ['INIZIATO', 'FALLITO'] } },
      data: {
        stato: 'COMPLETATO',
        data_completato: new Date(),
        riferimento_transazione: riferimento,
      },
    });
    if (aggiornato.count === 0) return 'GIA_ELABORATO';

    // Un secondo incasso reale va conservato per la riconciliazione. Evitiamo
    // una seconda ricevuta automatica per una pratica già finalizzata.
    const praticaAggiornata = await tx.contratto_EOL.updateMany({
      where: { id: pagamento.contratto_eol_id, stato: { in: ['DECISIONE_RIACQUISTO', 'DECISIONE_RIACQUISTO_IN_CORSO'] } },
      data: { stato: 'RIACQUISTO_PAGATO' },
    });
    return praticaAggiornata.count === 1 ? 'PRATICA_PAGATA' : 'DA_RICONCILIARE';
  });

  if (esitoRegistrazione === 'GIA_ELABORATO') return false;
  await registraEvento(pagamento.contratto_eol_id, 'SISTEMA', pagamento.metodo, 'PAGAMENTO_COMPLETATO', {
    pagamento_id: pagamento.id,
    importo_totale: Number(pagamento.importo_totale),
    riferimento_transazione: riferimento,
    esito_pratica: esitoRegistrazione,
  });
  // console.log e non console.error: i log di runtime di Hostinger mostrano
  // solo stdout, e questi sono i messaggi da cui si recuperano le anomalie.
  if (esitoRegistrazione === 'DA_RICONCILIARE') {
    console.log(`[Pagamento] Incasso da riconciliare: ${pagamento.id}`);
    return true;
  }

  try {
    const fattura = await generaRicevutaPagamento(pagamento.id);
    const inviata = await inviaRicevutaAlCliente(pagamento.contratto_eol_id, fattura.fatturaNumero, fattura.pdfPath);
    if (!inviata) console.log(`[Pagamento] Ricevuta non inviata per incasso ${pagamento.id}`);
  } catch (err) {
    console.log(`[Pagamento] Ricevuta da recuperare per incasso ${pagamento.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return true;
}

export async function simulaPagamento(
  sessionId: string,
  contrattoEolId: string,
  metodo: MetodoOnline,
  esito: 'success' | 'failure',
): Promise<{ stato: string; fattura_path?: string } | null> {
  if (!simulazionePagamentiAttiva()) return null;

  const pagamento = await prisma.pagamento.findFirst({
    where: {
      session_id: sessionId,
      contratto_eol_id: contrattoEolId,
      metodo,
      contratto_eol: { ambiente: 'TEST' },
    },
  });
  const mock = metodo === 'STRIPE' ? stripeMock : fabrickMock;
  if (!pagamento || (await mock.verifyPayment(sessionId)).error_message) return null;

  if (pagamento.stato === 'INIZIATO') {
    mock.simulateOutcome(sessionId, esito === 'success');
    const verifica = await mock.verifyPayment(sessionId);
    if (verifica.stato === 'COMPLETED' && verifica.transaction_id) {
      await registraIncassoOnline(pagamento, verifica.transaction_id);
    } else if (verifica.stato === 'FAILED') {
      await prisma.pagamento.updateMany({
        where: { id: pagamento.id, stato: 'INIZIATO' },
        data: { stato: 'FALLITO' },
      });
    }
  }
  const aggiornato = await prisma.pagamento.findUnique({ where: { id: pagamento.id } });
  return aggiornato ? { stato: aggiornato.stato, fattura_path: aggiornato.fattura_path ?? undefined } : null;
}
