export interface SessioneStripeDaVerificare {
  id: string;
  mode: string | null;
  livemode: boolean;
  currency: string | null;
  amount_total: number | null;
  metadata: Record<string, string> | null;
  payment_status: string;
  status: string | null;
  payment_intent: string | { id: string } | null;
}

export interface IncassoStripeAtteso {
  sessionId: string;
  contrattoId: string;
  importoCent: number;
  ambiente: 'LIVE' | 'TEST';
}

export type EsitoStripe =
  | { stato: 'COMPLETATO'; riferimento: string }
  | { stato: 'INIZIATO' }
  | { stato: 'FALLITO' }
  | { stato: 'DA_VERIFICARE' };

/**
 * Apertura di un NUOVO checkout: la modalita' della chiave deve corrispondere
 * all'ambiente della pratica. Pratica LIVE solo con chiave live, pratica TEST
 * solo con Stripe in modalita' test: niente piu' soldi veri su pratiche di prova.
 */
export function chiaveAmmessaPerCheckout(ambiente: 'LIVE' | 'TEST', chiaveLive: boolean): boolean {
  return chiaveLive === (ambiente === 'LIVE');
}

/**
 * Riconciliazione di una sessione GIA' APERTA (webhook autenticato).
 *
 * Una pratica LIVE si chiude solo con una sessione live: una sessione di prova
 * non deve mai poter chiudere un pagamento vero. Una pratica TEST si chiude in
 * entrambe le modalita': prima dello Sprint 0A i checkout delle pratiche di
 * prova si aprivano con la chiave live (collaudo da 1 EUR del 04/09/2026), e
 * quelle sessioni storiche vanno riconciliate, non lasciate a meta'. Gli altri
 * controlli (sessione, pratica, importo, valuta) valgono identici per tutte.
 */
export function modalitaAmmessaInRiconciliazione(ambiente: 'LIVE' | 'TEST', livemode: boolean): boolean {
  return ambiente === 'TEST' || livemode;
}

export function valutaEsitoStripe(
  sessione: SessioneStripeDaVerificare,
  atteso: IncassoStripeAtteso,
): EsitoStripe {
  if (
    sessione.id !== atteso.sessionId ||
    sessione.mode !== 'payment' ||
    !modalitaAmmessaInRiconciliazione(atteso.ambiente, sessione.livemode) ||
    sessione.currency !== 'eur' ||
    !Number.isSafeInteger(atteso.importoCent) ||
    atteso.importoCent <= 0 ||
    sessione.amount_total !== atteso.importoCent ||
    sessione.metadata?.contratto_eol_id !== atteso.contrattoId
  ) {
    return { stato: 'DA_VERIFICARE' };
  }

  if (sessione.payment_status === 'paid' && sessione.status === 'complete') {
    const riferimento = typeof sessione.payment_intent === 'string'
      ? sessione.payment_intent
      : sessione.payment_intent?.id;
    return riferimento ? { stato: 'COMPLETATO', riferimento } : { stato: 'DA_VERIFICARE' };
  }

  if (sessione.payment_status !== 'unpaid') return { stato: 'DA_VERIFICARE' };
  return { stato: sessione.status === 'expired' ? 'FALLITO' : 'INIZIATO' };
}
