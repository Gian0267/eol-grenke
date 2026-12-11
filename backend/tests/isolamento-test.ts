// Isolamento dei test di integrazione dai servizi esterni.
//
// Il client Prisma, quando viene importato, carica backend/.env e riempie
// ogni variabile d'ambiente NON definita. backend/.env contiene i valori di
// PRODUZIONE: cancellare una variabile (delete process.env.X) non basta,
// perche' all'import di src/lib/db.js torna il valore vero — Resend, PEC,
// Supabase Storage, Stripe. Una variabile definita ma vuota invece resta
// vuota, ed e' quello che fa questo modulo.
//
// Scoperto il 10/12/2026: un test che cancellava RESEND_API_KEY ha spedito
// via Resend le sue email (reindirizzate da TEST_MAIL_REDIRECT alla casella
// del titolare). DATABASE_URL non era a rischio: e' sempre impostata prima.

/** Variabili che portano fuori dal processo: email, PEC, storage, pagamenti, casella IMAP. */
export const VARIABILI_ESTERNE = [
  'DIRECT_URL',
  'RESEND_API_KEY', 'RESEND_FROM',
  'PEC_SMTP_HOST', 'PEC_SMTP_PORT', 'PEC_USER', 'PEC_PASSWORD', 'PEC_FROM',
  'TEST_MAIL_REDIRECT',
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_BUCKET',
  'STRIPE_SECRET_KEY', 'STRIPE_PUBLISHABLE_KEY', 'STRIPE_WEBHOOK_SECRET',
  'MONITOR_IMAP_HOST', 'MONITOR_IMAP_PORT', 'MONITOR_IMAP_SECURE', 'MONITOR_IMAP_USER', 'MONITOR_IMAP_PASSWORD',
  'JWT_EXPIRES_OFFSET_DAYS',
] as const;

/**
 * Da chiamare PRIMA di importare src/lib/db.js o qualunque servizio.
 * `valori` imposta le poche variabili che il test vuole davvero (es. una
 * chiave Stripe finta): tutte le altre restano vuote.
 */
export function isolaDaServiziEsterni(databaseUrl: string, valori: Record<string, string> = {}): void {
  for (const v of VARIABILI_ESTERNE) process.env[v] = '';
  process.env.DATABASE_URL = databaseUrl;
  // SMTP verso una porta chiusa: se un invio sfuggisse ai provider finti fallirebbe
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = '1';
  Object.assign(process.env, valori);
}

/**
 * Da chiamare DOPO l'import di src/lib/db.js: fallisce se il caricamento di
 * backend/.env ha rimesso un valore esterno o un database diverso.
 */
export function verificaIsolamento(databaseUrl: string, consentite: string[] = []): void {
  if (process.env.DATABASE_URL !== databaseUrl) throw new Error('DATABASE_URL cambiata dopo l\'import di Prisma');
  const host = new URL(databaseUrl).hostname;
  if (host !== '127.0.0.1' && host !== 'localhost') throw new Error(`Database non locale: ${host}`);
  const rimesse = VARIABILI_ESTERNE.filter(v => !consentite.includes(v) && process.env[v]);
  if (rimesse.length > 0) throw new Error(`Variabili esterne rimesse da backend/.env: ${rimesse.join(', ')}`);
}
