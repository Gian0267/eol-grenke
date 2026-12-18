import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';
import { isolaDaServiziEsterni, verificaIsolamento } from './isolamento-test.js';

// Prima comunicazione (layout dicembre 2026): oggetto con numero e termine,
// riepilogo in alto con un solo pulsante, riquadro dell'agevolazione, tre date
// distinte, importi uguali a quelli che il sistema calcola. Percorso vero di
// invio (inviaComunicazioneIniziale) con provider finto; template dalla riga DB
// aggiornata dallo script di rilascio, e per ambiente: le pratiche TEST usano
// sempre il file nuovo, le LIVE la riga o, senza, la copia storica.
// PostgreSQL locale, dati sintetici. Con EOL_ANTEPRIMA_EMAIL_DIR scrive l'HTML inviato, per le anteprime.
const database = process.env.EOL_PAGAMENTI_TEST_DB_URL;
const cartellaAnteprime = process.env.EOL_ANTEPRIMA_EMAIL_DIR;
const templateDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../templates/email');
const SEGRETO = 'jwt_fixture_prima_comunicazione';
const FRONTEND = 'https://eol.example.test';

test('prima comunicazione: layout, oggetto, link, date e importi', { skip: !database }, async t => {
  const url = new URL(database!);
  assert.equal(url.hostname, '127.0.0.1');
  isolaDaServiziEsterni(url.href, { NODE_ENV: 'test', JWT_SECRET: SEGRETO, FRONTEND_URL: FRONTEND });
  process.env.DISABLE_SCHEDULER = '1';

  const provider = await import('../src/providers/notification/email.provider.js');
  const inviate: { to: string; subject: string; html: string }[] = [];
  provider.SmtpEmailProvider.prototype.send = async function (to: string, subject: string, html: string) {
    inviate.push({ to, subject, html });
    return { success: true, messageId: `finto-${inviate.length}` };
  };
  provider.SmtpEmailProvider.prototype.sendWithAttachment = async () => { throw new Error('allegato inatteso'); };
  for (const Vero of [provider.ResendEmailProvider, provider.PecEmailProvider]) {
    Vero.prototype.send = Vero.prototype.sendWithAttachment = async () => { throw new Error('Provider reale raggiunto in un test'); };
  }
  const { prisma } = await import('../src/lib/db.js');
  verificaIsolamento(url.href);
  const config = await import('../src/services/config.service.js');
  const { inviaComunicazioneIniziale } = await import('../src/services/email.service.js');
  const { importiRiacquisto, dataLimiteScontoPratica } = await import('../src/services/pricing.service.js');
  const { giorniTermineNelTesto, formatGiornoIt } = await import('../src/lib/termine-scelta.js');
  const { aggiornaTemplatePrimaEmail } = await import('../scripts/aggiorna-template-prima-email.js');
  t.after(async () => { await prisma.$disconnect(); });

  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-18T09:00:00Z') });
  const imposta = async (chiave: string, valore: string, tipo = 'TESTO') => {
    await prisma.impostazione.upsert({
      where: { chiave },
      create: { chiave, valore, tipo, categoria: 'FIXTURE', label: chiave, descrizione: 'Fixture', valore_default: valore },
      update: { valore, valore_default: valore },
    });
    config.invalidateCache();
  };
  await imposta('pricing.iva_percentuale', '22', 'NUMERO');
  await imposta('timeline.deadline_decisione', '20', 'NUMERO');
  await imposta('flags.abilita_sconto_nuovo_noleggio', 'true', 'BOOLEANO');
  // Come in produzione dal luglio 2026: opzione Rinnovo spenta, opzioni numerate 1-3 (+4 agevolazione)
  await imposta('flags.abilita_opzione_rinnovo', 'false', 'BOOLEANO');
  await imposta('sconto_nuovo_noleggio.percentuale', '15', 'NUMERO');
  await imposta('link_nuovo_noleggio_generico', 'https://registrazione.example.test/start?agente=fixture');
  // Il template vivo dei LIVE e' la riga DB (condivisa con TEST): qui ha gia' il
  // layout nuovo, come dopo lo script di rilascio. Le pratiche TEST usano il file.
  await imposta('email.comunicazione_iniziale', readFileSync(resolve(templateDir, 'comunicazione_iniziale.html'), 'utf8'), 'HTML');

  const PREFISSO = `G-PRIMA-${randomUUID().slice(0, 6)}`;
  let n = 0;
  const SCADENZA = new Date('2027-03-15T00:00:00Z');
  const pratica = async (o: { nome?: string; beni?: unknown[]; prezzo?: number; grenke?: number; concordato?: boolean; ambiente?: string; pec?: string } = {}) => {
    const k = ++n;
    const ambiente = o.ambiente ?? 'LIVE';
    return prisma.contratto_EOL.create({
      data: {
        ambiente, contratto_nsm_id: `NSM-${PREFISSO}-${k}`, contratto_grenke_id: `${PREFISSO}-${k}`,
        cliente: { create: { ambiente, ragione_sociale: o.nome ?? `Prima ${k} Srl`, email: `prima-${k}@example.test`, pec: o.pec ?? null, piva: `P${PREFISSO}${k}` } },
        data_stipula: new Date('2024-03-15T00:00:00Z'), data_scadenza: SCADENZA,
        canone_mensile: 30, numero_mesi: 36, monte_canoni: 1080,
        beni_json: JSON.stringify(o.beni ?? [{ descrizione: 'iPhone 15 128GB', quantita: 1 }]),
        pricing_riacquisto: o.prezzo ?? 1234.56, pricing_grenke: o.grenke ?? 400, margine_lordo: 100, valore_gift_card: 0,
        pricing_riacquisto_pieno: o.concordato ? 1500 : null,
        stato: 'LISTA_RICEVUTA', origine: 'Fixture', data_importazione: new Date(), stato_riconciliazione: 'RICONCILIATO_AUTO',
      },
      include: { cliente: true },
    });
  };
  const eur = (x: number) => x.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dataIt = (d: Date) => d.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' });
  const testo = (html: string) => html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&euro;/g, '€').replace(/&rsquo;/g, '’')
    .replace(/&agrave;/g, 'à').replace(/&egrave;/g, 'è').replace(/&ugrave;/g, 'ù').replace(/&mdash;/g, '—').replace(/&bull;/g, '•').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&eacute;/g, 'é').replace(/&middot;/g, '·').replace(/&rarr;/g, '→')
    .replace(/&[a-z]+;/g, ' ').replace(/\s+/g, ' ');
  const anteprima = (nome: string, html: string) => {
    if (!cartellaAnteprime) return;
    mkdirSync(cartellaAnteprime, { recursive: true });
    writeFileSync(resolve(cartellaAnteprime, `${nome}.html`), html);
  };

  /** Invia e restituisce la mail EMAIL, piu' i valori che il sistema ha calcolato per la pratica. */
  const invia = async (p: Awaited<ReturnType<typeof pratica>>) => {
    const prima = inviate.length;
    const r = await inviaComunicazioneIniziale(p.id);
    assert.equal(r.success, true, r.errori.join());
    const nuove = inviate.slice(prima);
    const salvata = await prisma.contratto_EOL.findUniqueOrThrow({ where: { id: p.id } });
    const email = nuove.find(m => m.to === p.cliente.email)!;
    return { email, nuove, salvata };
  };
  /** I controlli comuni a ogni pratica LIVE. */
  const controllaComune = async (p: Awaited<ReturnType<typeof pratica>>, email: { to: string; subject: string; html: string }, salvata: any) => {
    const termine = formatGiornoIt(salvata.termine_scelta_giorno);
    // Oggetto con i valori della pratica
    assert.equal(email.subject, `Contratto ${p.contratto_grenke_id} in scadenza — scelta entro il ${termine}`);
    assert.equal(email.to, p.cliente.email);
    // Un solo pulsante, che porta alla pratica giusta con il link gia' generato e salvato
    assert.equal((email.html.match(/<a [^>]*>Acceda all&rsquo;area riservata[^<]*<\/a>/g) ?? []).length, 1, 'un solo pulsante');
    // Logo del mockup, servito dal sito come il precedente
    assert.equal((email.html.match(/src="https:\/\/eol\.noleggiosumisura\.it\/logo-email\.png"/g) ?? []).length, 1, 'logo');
    const link = [...email.html.matchAll(/href="([^"]*\/pratica\/[^"]*)"/g)].map(m => m[1]);
    assert.ok(link.length >= 1);
    assert.equal(new Set(link).size, 1, 'pulsante e variante Outlook con lo stesso link');
    assert.equal(link[0], `${FRONTEND}/pratica/${salvata.token_accesso_cliente}`);
    const payload = jwt.verify(salvata.token_accesso_cliente, SEGRETO) as { contratto_eol_id: string; cliente_id: string };
    assert.equal(payload.contratto_eol_id, p.id);
    assert.equal(payload.cliente_id, p.cliente_id);
    // Il riepilogo sta prima delle opzioni, e il pulsante pure
    const t = testo(email.html);
    const iNumero = t.indexOf(`Contratto n. ${p.contratto_grenke_id} Il Suo noleggio è in scadenza`);
    const iScadenza = t.indexOf(`scadrà il ${dataIt(SCADENZA)}`, iNumero);
    const iTermine = t.indexOf(`Termine per la scelta ${termine}`, iScadenza);
    const iPulsante = t.indexOf('Acceda all’area riservata', iTermine);
    const iOpzioni = t.indexOf('Le Sue opzioni');
    assert.ok(iNumero > 0 && iNumero < iScadenza && iScadenza < iTermine && iTermine < iPulsante && iPulsante < iOpzioni, 'riepilogo e pulsante prima delle opzioni');
    // Il termine comunicato resta leggibile dall'HTML inviato (ricostruzione storica) e non si confonde con altre date
    assert.deepEqual(giorniTermineNelTesto(email.html), [salvata.termine_scelta_giorno]);
    // Proroga per mancata scelta
    assert.ok(t.includes('Se non comunica una scelta entro il termine Il contratto proseguirà per sei mesi a canoni invariati. Al termine della proroga non sarà più possibile esercitare le opzioni indicate.'));
    // Prezzo dell'opzione di acquisto: imponibile + IVA e totale come importiRiacquisto senza sconto
    const pieno = await importiRiacquisto(salvata);
    assert.ok(t.includes(`Acquistare i beni € ${eur(pieno.importo_netto)} + IVA € ${eur(pieno.importo_totale)} IVA 22% inclusa`), 'prezzo base');
    return { t, termine, pieno };
  };
  /** Controlli del riquadro agevolazione: prezzi uguali a quelli applicati a firma confermata. */
  const controllaAgevolazione = async (salvata: any, t: string) => {
    const limite = (await dataLimiteScontoPratica(salvata))!;
    const giornoLimite = limite.toISOString().slice(0, 10).split('-').reverse().join('/');
    // Il prezzo che il sistema applichera' se la firma arriva entro la data limite
    const scontato = await importiRiacquisto({ ...salvata, nuovo_noleggio_spedito_il: limite });
    assert.ok(scontato.netto < scontato.listino);
    // Prezzo base barrato, prezzo agevolato, totale IVA inclusa di entrambi
    const pienoTot = (await importiRiacquisto(salvata)).importo_totale;
    assert.ok(t.includes(`€ ${eur(scontato.listino)} + IVA € ${eur(scontato.importo_netto)} + IVA € ${eur(scontato.importo_totale)} IVA 22% inclusa anziché € ${eur(pienoTot)}`), 'prezzi del riquadro');
    assert.ok(t.includes(`firmato entro il ${giornoLimite} . Fa fede la data della firma.`), 'termine di firma');
    return { giornoLimite, scontato };
  };

  await t.test('con agevolazione: riquadro dedicato, tre date distinte, importi del sistema', async () => {
    const p = await pratica();
    const { email, nuove, salvata } = await invia(p);
    assert.equal(nuove.length, 1, 'senza PEC una sola email');
    const { t: tx, termine } = await controllaComune(p, email, salvata);
    assert.ok(tx.includes('Acquistare con il 15% di sconto e un nuovo noleggio'));
    assert.ok(tx.includes('Bene in locazione iPhone 15 128GB Le Sue opzioni'));
    const { giornoLimite, scontato } = await controllaAgevolazione(salvata, tx);
    assert.equal(eur(scontato.importo_netto), '1049,38'); // it-IT: niente separatore delle migliaia a 4 cifre, come nella mail
    assert.equal(eur(scontato.importo_totale), '1280,24');
    // Tre date distinte, ciascuna con la sua etichetta
    assert.deepEqual(new Set([dataIt(SCADENZA), termine, giornoLimite]).size, 3);
    anteprima('1-con-agevolazione', email.html);
  });

  await t.test('senza agevolazione (prezzo concordato): nessun riquadro, opzioni invariate', async () => {
    const p = await pratica({ concordato: true, prezzo: 980 });
    const { email, salvata } = await invia(p);
    const { t: tx } = await controllaComune(p, email, salvata);
    assert.doesNotMatch(tx, /agevolazione|nuovo noleggio|firmato entro/i);
    assert.ok(tx.includes('Le Sue opzioni Acquistare i beni € 980,00 + IVA € 1195,60 IVA 22% inclusa L’acquisto riguarda tutti i beni del contratto. Pagamento con bonifico istantaneo. Parlare con un consulente'));
    assert.ok(tx.includes('Restituire i beni Le forniremo le istruzioni per la riconsegna. Se non comunica'));
    assert.doesNotMatch(tx, /nuovo contratto con noi/);
    anteprima('2-senza-agevolazione', email.html);
  });

  await t.test('piu\' beni: un bene per riga; agevolazione limitata dal costo Grenke', async () => {
    const beni = [
      { descrizione: 'iPhone 15 Pro 256GB', quantita: 3 },
      { descrizione: 'iPad Air 11" Wi-Fi 128GB', quantita: 2 },
      { descrizione: 'MacBook Air 13" M3 16GB/512GB', quantita: 1 },
      { descrizione: 'Samsung Galaxy Tab S9 FE', quantita: 4 },
      { descrizione: 'Monitor Dell P2723QE 27"', quantita: 1 },
    ];
    const p = await pratica({ beni, prezzo: 100, grenke: 90 });
    const { email, salvata } = await invia(p);
    const { t: tx } = await controllaComune(p, email, salvata);
    assert.ok(tx.includes('Beni in locazione 3× iPhone 15 Pro 256GB 2× iPad Air 11" Wi-Fi 128GB MacBook Air 13" M3 16GB/512GB 4× Samsung Galaxy Tab S9 FE Monitor Dell P2723QE 27" Le Sue opzioni'));
    anteprima('3-piu-beni', email.html);
    const rigaBeni = email.html.match(/Beni in locazione<\/p>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? '';
    assert.equal((rigaBeni.match(/<br>/g) ?? []).length, 4, `un bene per riga: ${rigaBeni.slice(0, 200)}`);
    const { scontato } = await controllaAgevolazione(salvata, tx);
    // Fermato al costo Grenke: la percentuale non e' quella reale, il titolo non la promette
    assert.ok(tx.includes('Acquistare a prezzo agevolato con un nuovo noleggio'));
    assert.doesNotMatch(tx, /15% di sconto/);
    assert.equal(scontato.limitato_dal_costo, true);
    assert.equal(eur(scontato.importo_netto), '90,00', 'mai sotto il costo Grenke');
    anteprima('3-piu-beni', email.html);
  });

  await t.test('nome aziendale lungo: va a capo senza rompere il layout', async () => {
    const nome = 'SOCIETA\' COOPERATIVA AGRICOLA E DI SERVIZI INTEGRATI PER LA LOGISTICA E LA DISTRIBUZIONE DEL NORD-OVEST SOCIETA\' BENEFIT A RESPONSABILITA\' LIMITATA CONSORZIOINTERNAZIONALEDISERVIZIAVANZATI';
    const p = await pratica({ nome });
    const { email, salvata } = await invia(p);
    await controllaComune(p, email, salvata);
    assert.match(email.html, /word-break:break-word;overflow-wrap:anywhere;">\s*Gentile <strong[^>]*>SOCIETA&#x27; COOPERATIVA/);
    anteprima('4-nome-lungo', email.html);
  });

  await t.test('opzione Rinnovo attiva: scheda a tutta riga prima delle tre opzioni', async () => {
    await imposta('flags.abilita_opzione_rinnovo', 'true', 'BOOLEANO');
    try {
      const p = await pratica();
      const { email, salvata } = await invia(p);
      const { t: tx } = await controllaComune(p, email, salvata);
      assert.ok(tx.includes('Le Sue opzioni Scelta consigliata Fare un nuovo contratto con noi'));
      assert.ok(tx.indexOf('Fare un nuovo contratto con noi') < tx.indexOf('Acquistare i beni'));
      await controllaAgevolazione(salvata, tx);
      anteprima('5-rinnovo-attivo', email.html);
    } finally {
      await imposta('flags.abilita_opzione_rinnovo', 'false', 'BOOLEANO');
    }
  });

  await t.test('PEC fuori intervento: stesso template istituzionale e oggetto di prima', async () => {
    const p = await pratica({ pec: 'prima-pec@example.test' });
    const { nuove, salvata } = await invia(p);
    assert.equal(nuove.length, 2);
    const pec = nuove.find(m => m.to === 'prima-pec@example.test')!;
    assert.equal(pec.subject, `Comunicazione relativa al Suo contratto di locazione operativa n. ${p.contratto_grenke_id} in scadenza`);
    const pecAtteso = readFileSync(resolve(templateDir, 'comunicazione_iniziale_pec.html'), 'utf8');
    assert.ok(pecAtteso.includes('{{deadline_decisione}}'));
    assert.doesNotMatch(pec.html, /Acceda all&rsquo;area riservata/);
    assert.deepEqual(giorniTermineNelTesto(pec.html), [salvata.termine_scelta_giorno]);
    const com = await prisma.comunicazione.findMany({ where: { contratto_eol_id: p.id }, orderBy: { canale: 'asc' } });
    assert.deepEqual(com.map(c => [c.canale, c.oggetto.startsWith('Contratto ')]), [['EMAIL', true], ['PEC', false]]);
  });

  await t.test('pratica TEST: reindirizzata come prima, con il prefisso nell\'oggetto', async () => {
    const p = await pratica({ ambiente: 'TEST' });
    const prima = inviate.length;
    const r = await inviaComunicazioneIniziale(p.id);
    assert.equal(r.success, true);
    const [m] = inviate.slice(prima);
    assert.notEqual(m.to, p.cliente.email, 'mai al cliente');
    assert.match(m.subject, new RegExp(`^\\(mail cliente\\) Contratto ${p.contratto_grenke_id} in scadenza — scelta entro il \\d{2}/\\d{2}/\\d{4}$`));
    assert.ok(m.html.includes(p.cliente.email), 'banner con il destinatario originale');
  });

  await t.test('template dalla riga DB: lo script porta il layout di prima al nuovo, rifiuta una riga personalizzata, ripristina', async () => {
    const PRIMA = readFileSync(resolve(templateDir, 'storico/comunicazione_iniziale-fino-al-2026-12.html'), 'utf8');
    const NUOVO = readFileSync(resolve(templateDir, 'comunicazione_iniziale.html'), 'utf8');
    await imposta('email.comunicazione_iniziale', PRIMA, 'HTML');

    // Con la riga di prima il codice nuovo manda il layout di prima, con l'oggetto di prima
    const a = await pratica();
    const { email: vecchia } = await invia(a);
    assert.match(vecchia.html, /SCEGLI LA TUA OPZIONE/);
    assert.doesNotMatch(vecchia.html, /Acceda all&rsquo;area riservata/);
    assert.equal(vecchia.subject, `Comunicazione relativa al Suo contratto di locazione operativa n. ${a.contratto_grenke_id} in scadenza`);

    // Prova a vuoto: non scrive
    assert.match((await aggiornaTemplatePrimaEmail('prova')).esito, /Prova a vuoto/);
    assert.equal((await prisma.impostazione.findUniqueOrThrow({ where: { chiave: 'email.comunicazione_iniziale' } })).valore, PRIMA);
    // Esegui: riga e default al nuovo layout; una seconda volta non cambia nulla
    assert.equal((await aggiornaTemplatePrimaEmail('esegui')).codice, 0);
    let riga = await prisma.impostazione.findUniqueOrThrow({ where: { chiave: 'email.comunicazione_iniziale' } });
    assert.equal(riga.valore, NUOVO);
    assert.equal(riga.valore_default, NUOVO);
    assert.match((await aggiornaTemplatePrimaEmail('esegui')).esito, /gia' sul nuovo layout/);
    config.invalidateCache(); // in servizio: entro 60 secondi
    const b = await pratica();
    const { email: nuova, salvata } = await invia(b);
    await controllaComune(b, nuova, salvata);

    // Ripristino e rifiuto di una riga ritoccata dal pannello
    assert.equal((await aggiornaTemplatePrimaEmail('ripristina')).codice, 0);
    riga = await prisma.impostazione.findUniqueOrThrow({ where: { chiave: 'email.comunicazione_iniziale' } });
    assert.equal(riga.valore, PRIMA);
    await imposta('email.comunicazione_iniziale', PRIMA.replace('Cordiali saluti', 'Distinti saluti'), 'HTML');
    const rif = await aggiornaTemplatePrimaEmail('esegui');
    assert.equal(rif.codice, 2);
    assert.match(rif.esito, /RIFIUTATO/);
    assert.match((await prisma.impostazione.findUniqueOrThrow({ where: { chiave: 'email.comunicazione_iniziale' } })).valore, /Distinti saluti/);
    await prisma.impostazione.deleteMany({ where: { chiave: 'email.comunicazione_iniziale' } });
    config.invalidateCache();
  });

  await t.test('TEST e LIVE separati: le TEST provano il layout nuovo, le LIVE restano su quello in servizio', async () => {
    const PRIMA = readFileSync(resolve(templateDir, 'storico/comunicazione_iniziale-fino-al-2026-12.html'), 'utf8');
    const oggettoDiPrima = (p: { contratto_grenke_id: string }) => `Comunicazione relativa al Suo contratto di locazione operativa n. ${p.contratto_grenke_id} in scadenza`;
    const prova = async (quando: string) => {
      const live = await pratica();
      const { email: l, salvata } = await invia(live);
      assert.equal(l.subject, oggettoDiPrima(live), `${quando}: oggetto LIVE`);
      assert.match(l.html, /SCEGLI LA TUA OPZIONE/, `${quando}: corpo LIVE`);
      assert.doesNotMatch(l.html, /Acceda all&rsquo;area riservata/);
      assert.deepEqual(giorniTermineNelTesto(l.html), [salvata.termine_scelta_giorno]);

      const test = await pratica({ ambiente: 'TEST' });
      const prima = inviate.length;
      assert.equal((await inviaComunicazioneIniziale(test.id)).success, true);
      const [m, ...altre] = inviate.slice(prima);
      assert.equal(altre.length, 0);
      assert.notEqual(m!.to, test.cliente.email, 'mai al cliente della pratica TEST');
      const t2 = await prisma.contratto_EOL.findUniqueOrThrow({ where: { id: test.id } });
      assert.equal(m!.subject, `(mail cliente) Contratto ${test.contratto_grenke_id} in scadenza — scelta entro il ${formatGiornoIt(t2.termine_scelta_giorno!)}`, `${quando}: oggetto TEST`);
      assert.match(m!.html, /Acceda all&rsquo;area riservata/, `${quando}: corpo TEST`);
      assert.doesNotMatch(m!.html, /SCEGLI LA TUA OPZIONE/);
      const com = await prisma.comunicazione.findFirstOrThrow({ where: { contratto_eol_id: test.id, canale: 'EMAIL' } });
      assert.equal(com.oggetto, `Contratto ${test.contratto_grenke_id} in scadenza — scelta entro il ${formatGiornoIt(t2.termine_scelta_giorno!)}`);
    };
    // Riga DB condivisa ancora storica (come in produzione oggi)
    await imposta('email.comunicazione_iniziale', PRIMA, 'HTML');
    await prova('riga storica');
    // Riga assente: i LIVE usano la copia storica, non il file nuovo
    await prisma.impostazione.deleteMany({ where: { chiave: 'email.comunicazione_iniziale' } });
    config.invalidateCache();
    await prova('riga assente');
  });
});
