/**
 * Controllo IN SOLA LETTURA degli incassi online gia' registrati (Sprint 0A).
 *
 * Fino allo Sprint 0A la rotta pubblica /api/pagamenti/callback poteva segnare
 * un pagamento come COMPLETATO senza che Stripe avesse incassato nulla, e il
 * webhook rispondeva sempre 200 anche quando l'elaborazione falliva. Questo
 * script confronta ogni tentativo online del periodo con la sessione Stripe, e
 * cerca su Stripe le sessioni nate da EOL che nel DB non hanno un tentativo.
 *
 * Sola lettura imposta, non solo dichiarata:
 *   - DB: tutte le query girano in UNA transazione READ ONLY (verificata con
 *     SHOW transaction_read_only): Postgres rifiuta qualsiasi scrittura;
 *   - Stripe: il client HTTP blocca ogni richiesta diversa da GET.
 * Con il DB condiviso e la chiave live legge la PRODUZIONE: va lanciato solo
 * quando si e' deciso di farlo.
 *
 *   npx tsx --env-file=backend/.env backend/scripts/verifica-incassi-online.ts --dal 2026-09-01
 *
 * L'output non contiene nomi di clienti ne' identificativi completi: pagamenti,
 * pratiche e sessioni compaiono abbreviati alle ultime cifre.
 */
import Stripe from 'stripe';
import { prisma } from '../src/lib/db.js';

const argDal = process.argv.indexOf('--dal');
const DAL = argDal > 0 ? new Date(`${process.argv[argDal + 1]}T00:00:00Z`) : new Date('2026-09-01T00:00:00Z');
const AL = new Date();
if (Number.isNaN(DAL.getTime())) throw new Error('Data --dal non valida (formato AAAA-MM-GG)');

const coda = (s: string | null | undefined, n = 6) => (s ? `…${s.slice(-n)}` : '-');
const giorno = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 16).replace('T', ' ') : '-');
const unix = (d: Date) => Math.floor(d.getTime() / 1000);

const metodiStripe = new Map<string, number>();
function clientSoloLettura(): Stripe.HttpClient {
  const base = Stripe.createNodeHttpClient();
  const soloLettura = Object.create(base) as Stripe.HttpClient;
  soloLettura.makeRequest = (host, port, path, method, headers, requestData, protocol, timeout) => {
    metodiStripe.set(method, (metodiStripe.get(method) ?? 0) + 1);
    if (method !== 'GET') {
      return Promise.reject(new Error(`Richiesta ${method} verso Stripe bloccata: script in sola lettura`));
    }
    return base.makeRequest(host, port, path, method, headers, requestData, protocol, timeout);
  };
  return soloLettura;
}

type Ambito = 'LIVE' | 'TEST' | 'ALTRO';
type Riga = { pagamento: string; pratica: string; ambiente: Ambito; metodo: string; statoDb: string; statoStripe: string; anomalie: string[] };

async function main() {
  const chiave = process.env.STRIPE_SECRET_KEY;
  if (!chiave) throw new Error('STRIPE_SECRET_KEY mancante');
  const chiaveLive = /^(sk|rk)_live_/.test(chiave);
  const prefissoLeggibile = chiaveLive ? 'cs_live_' : 'cs_test_';
  const stripe = new Stripe(chiave, { httpClient: clientSoloLettura(), telemetry: false });

  // --- 1. Stripe: tutte le sessioni Checkout del periodo, pagina per pagina ---
  const sessioni: Stripe.Checkout.Session[] = [];
  let pagine = 0;
  let cursore: string | undefined;
  let continua = true;
  while (continua) {
    const pagina = await stripe.checkout.sessions.list({
      limit: 100,
      created: { gte: unix(DAL), lte: unix(AL) },
      ...(cursore ? { starting_after: cursore } : {}),
    });
    pagine++;
    sessioni.push(...pagina.data);
    continua = pagina.has_more;
    cursore = pagina.data.at(-1)?.id;
    if (continua && !cursore) throw new Error('Stripe ha indicato altre pagine ma senza cursore: scansione incompleta');
  }
  const idUnici = new Set(sessioni.map(s => s.id));
  if (idUnici.size !== sessioni.length) throw new Error('Sessioni duplicate fra le pagine: scansione non affidabile');
  const perId = new Map(sessioni.map(s => [s.id, s]));
  const sessioniEol = sessioni.filter(s => s.metadata?.contratto_eol_id);
  const contrattiNeiMetadati = [...new Set(sessioniEol.map(s => s.metadata!.contratto_eol_id!))];

  // --- 2. DB: tutte le letture in una sola transazione READ ONLY ---
  const db = await prisma.$transaction(async tx => {
    await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
    const risposta = await tx.$queryRawUnsafe<{ transaction_read_only: string }[]>('SHOW transaction_read_only');
    const soloLettura = risposta[0]?.transaction_read_only;
    if (soloLettura !== 'on') throw new Error('La transazione non e\' in sola lettura: interrotto prima di leggere');

    const pagamenti = await tx.pagamento.findMany({
      where: { metodo: { in: ['STRIPE', 'FABRICK'] }, data_iniziato: { gte: DAL, lte: AL } },
      include: { contratto_eol: { select: { id: true, contratto_nsm_id: true, ambiente: true, stato: true } } },
      orderBy: { data_iniziato: 'asc' },
    });
    const primaDelPeriodo = await tx.pagamento.groupBy({
      by: ['stato'],
      where: { metodo: { in: ['STRIPE', 'FABRICK'] }, data_iniziato: { lt: DAL } },
      _count: { _all: true },
    });
    const pratichePeriodo = [...new Set(pagamenti.map(p => p.contratto_eol_id))];
    const completatiPerPratica = await tx.pagamento.groupBy({
      by: ['contratto_eol_id'],
      where: { stato: 'COMPLETATO', contratto_eol_id: { in: pratichePeriodo } },
      _count: { _all: true },
    });
    const sessioniConTentativo = await tx.pagamento.findMany({
      where: { session_id: { in: sessioniEol.map(s => s.id) } },
      select: { session_id: true },
    });
    const praticheNeiMetadati = await tx.contratto_EOL.findMany({
      where: { id: { in: contrattiNeiMetadati } },
      select: { id: true, ambiente: true },
    });
    return { soloLettura, pagamenti, primaDelPeriodo, completatiPerPratica, sessioniConTentativo, praticheNeiMetadati };
  }, { maxWait: 20_000, timeout: 60_000 });

  const multipli = new Set(db.completatiPerPratica.filter(g => g._count._all > 1).map(g => g.contratto_eol_id));
  const ambito = (a: string): Ambito => (a === 'LIVE' || a === 'TEST' ? a : 'ALTRO');

  // --- 3. Confronto tentativo per tentativo ---
  let lettureSingole = 0;
  const erroriLettura: string[] = [];
  const righe: Riga[] = [];
  for (const p of db.pagamenti) {
    const anomalie: string[] = [];
    let statoStripe = '-';
    const sessione = p.session_id ?? '';

    if (multipli.has(p.contratto_eol_id)) anomalie.push('PIU_INCASSI_SULLA_PRATICA');
    if (p.stato === 'COMPLETATO' && !p.fattura_numero) anomalie.push('COMPLETATO_SENZA_RICEVUTA');
    if (p.stato === 'COMPLETATO' && p.contratto_eol.stato !== 'RIACQUISTO_PAGATO') anomalie.push('COMPLETATO_CON_PRATICA_NON_PAGATA');

    if (!sessione.startsWith('cs_')) {
      statoStripe = 'SIMULATORE';
      if (p.stato === 'COMPLETATO') anomalie.push('COMPLETATO_SENZA_PROVIDER_REALE');
    } else if (!sessione.startsWith(prefissoLeggibile)) {
      statoStripe = 'ALTRA_MODALITA';
      anomalie.push('NON_VERIFICABILE_CON_QUESTA_CHIAVE');
    } else {
      let s = perId.get(sessione);
      if (!s) {
        try {
          lettureSingole++;
          s = await stripe.checkout.sessions.retrieve(sessione);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          erroriLettura.push(`${coda(sessione)}: ${msg.replace(/cs_(live|test)_\w+/g, m => coda(m))}`);
          anomalie.push('ERRORE_LETTURA_STRIPE');
        }
      }
      if (s) {
        statoStripe = `${s.status}/${s.payment_status}`;
        const pagata = s.payment_status === 'paid';
        const pi = typeof s.payment_intent === 'string' ? s.payment_intent : s.payment_intent?.id;
        if (pagata && p.stato !== 'COMPLETATO') anomalie.push('INCASSATO_SU_STRIPE_NON_REGISTRATO');
        if (!pagata && p.stato === 'COMPLETATO') anomalie.push('REGISTRATO_SENZA_INCASSO_STRIPE');
        if (s.amount_total !== Math.round(Number(p.importo_totale) * 100)) anomalie.push('IMPORTO_DIVERSO');
        if (s.currency !== 'eur') anomalie.push('VALUTA_DIVERSA');
        if (s.metadata?.contratto_eol_id !== p.contratto_eol_id) anomalie.push('PRATICA_DIVERSA_NEI_METADATI');
        if (p.contratto_eol.ambiente === 'LIVE' && !s.livemode) anomalie.push('PRATICA_LIVE_IN_MODALITA_TEST');
        if (p.stato === 'COMPLETATO' && pi && p.riferimento_transazione !== pi) anomalie.push('RIFERIMENTO_DIVERSO');
      }
    }

    righe.push({
      pagamento: coda(p.id),
      pratica: coda(p.contratto_eol.contratto_nsm_id, 4),
      ambiente: ambito(p.contratto_eol.ambiente),
      metodo: p.metodo,
      statoDb: p.stato,
      statoStripe,
      anomalie,
    });
  }

  // --- 4. Lato Stripe: sessioni senza tentativo nel DB ---
  const conTentativo = new Set(db.sessioniConTentativo.map(s => s.session_id));
  const praticaPerId = new Map(db.praticheNeiMetadati.map(c => [c.id, ambito(c.ambiente)]));
  const classi = new Map<string, { totale: number; pagate: number }>();
  const conta = (classe: string, pagata: boolean) => {
    const c = classi.get(classe) ?? { totale: 0, pagate: 0 };
    c.totale++;
    if (pagata) c.pagate++;
    classi.set(classe, c);
  };
  const orfanePagate: string[] = [];
  for (const s of sessioni) {
    const pagata = s.payment_status === 'paid';
    const contratto = s.metadata?.contratto_eol_id;
    if (!contratto) { conta('Senza pratica associata (nessun metadato EOL)', pagata); continue; }
    const amb = praticaPerId.get(contratto);
    if (conTentativo.has(s.id)) { conta(`EOL con tentativo nel DB — pratica ${amb ?? 'inesistente'}`, pagata); continue; }
    const classe = amb ? `EOL senza tentativo nel DB — pratica ${amb}` : 'EOL senza tentativo nel DB — pratica inesistente (cancellata)';
    conta(classe, pagata);
    if (pagata) orfanePagate.push(`${coda(s.id)}  ${classe}  ${(s.amount_total ?? 0) / 100} ${s.currency}  ${giorno(new Date(s.created * 1000))}`);
  }

  // --- 5. Riepilogo ---
  const creati = sessioni.map(s => s.created * 1000);
  const iniziati = db.pagamenti.map(p => p.data_iniziato.getTime());
  const intervallo = (t: number[]) => (t.length ? `${giorno(new Date(Math.min(...t)))} → ${giorno(new Date(Math.max(...t)))}` : 'nessun dato');
  const perAmbito = (a: Ambito) => db.pagamenti.filter(p => ambito(p.contratto_eol.ambiente) === a).length;

  console.log(`\n=== Controllo incassi online — SOLA LETTURA (chiave ${chiaveLive ? 'live' : 'di prova'}) ===`);
  console.log(`Periodo richiesto: ${giorno(DAL)} → ${giorno(AL)} (UTC)`);
  console.log(`Sessioni Stripe lette: ${sessioni.length} in ${pagine} pagine; ultima pagina has_more=false; id unici ${idUnici.size}; create ${intervallo(creati)}`);
  console.log(`Letture singole di sessioni fuori elenco: ${lettureSingole}; errori di lettura: ${erroriLettura.length}`);
  console.log(`DB: transazione transaction_read_only=${db.soloLettura}; tentativi online nel periodo: ${db.pagamenti.length} (LIVE ${perAmbito('LIVE')}, TEST ${perAmbito('TEST')}, altro ${perAmbito('ALTRO')}); iniziati ${intervallo(iniziati)}`);
  console.log(`DB fuori periodo (prima del ${giorno(DAL).slice(0, 10)}): ${db.primaDelPeriodo.map(g => `${g.stato} ${g._count._all}`).join(', ') || 'nessuno'}`);

  console.log('\nStato dei tentativi nel periodo (LIVE / TEST / altro):');
  const stati = [...new Set(righe.map(r => `${r.metodo} ${r.statoDb}`))].sort();
  for (const st of stati) {
    const n = (a: Ambito) => righe.filter(r => `${r.metodo} ${r.statoDb}` === st && r.ambiente === a).length;
    console.log(`  ${st.padEnd(24)} ${String(n('LIVE')).padStart(4)} / ${String(n('TEST')).padStart(4)} / ${String(n('ALTRO')).padStart(4)}`);
  }

  console.log('\nAnomalie per categoria (LIVE / TEST / altro):');
  const categorie = [...new Set(righe.flatMap(r => r.anomalie))].sort();
  if (!categorie.length) console.log('  nessuna');
  for (const cat of categorie) {
    const n = (a: Ambito) => righe.filter(r => r.ambiente === a && r.anomalie.includes(cat)).length;
    console.log(`  ${cat.padEnd(38)} ${String(n('LIVE')).padStart(4)} / ${String(n('TEST')).padStart(4)} / ${String(n('ALTRO')).padStart(4)}`);
  }

  console.log('\nSessioni Stripe del periodo per collegamento (totale / pagate):');
  for (const [classe, c] of [...classi.entries()].sort()) console.log(`  ${classe.padEnd(62)} ${String(c.totale).padStart(4)} / ${String(c.pagate).padStart(4)}`);

  console.log('\nDettaglio tentativi con anomalie (identificativi abbreviati):');
  const conAnomalie = righe.filter(r => r.anomalie.length);
  if (!conAnomalie.length) console.log('  nessuno');
  for (const r of conAnomalie) {
    console.log(`  pag ${r.pagamento}  pratica ${r.pratica}  ${r.ambiente}  ${r.metodo}  DB=${r.statoDb}  Stripe=${r.statoStripe}  ->  ${r.anomalie.join(', ')}`);
  }
  console.log('\nSessioni EOL pagate senza tentativo nel DB:');
  if (!orfanePagate.length) console.log('  nessuna');
  for (const o of orfanePagate) console.log(`  ${o}`);
  if (erroriLettura.length) {
    console.log('\nErrori di lettura:');
    for (const e of erroriLettura) console.log(`  ${e}`);
  }
  console.log(`\nRichieste a Stripe tentate per metodo (quelle diverse da GET sono bloccate prima della rete): ${[...metodiStripe.entries()].map(([m, n]) => `${m} ${n}`).join(', ')}`);
  console.log('Nessuna modifica eseguita.');
}

main()
  .catch(err => { console.log(`ERRORE: ${err instanceof Error ? err.message : String(err)}`); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
