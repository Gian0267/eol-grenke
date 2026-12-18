import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';
import { isolaDaServiziEsterni, verificaIsolamento } from './isolamento-test.js';

// Solleciti di scelta (layout dicembre 2026, mockup dei solleciti): percorso
// vero dello scheduler (runScheduler) con provider finto, template dalle righe
// DB aggiornate dallo script di rilascio, e per ambiente: le pratiche TEST usano
// sempre il file nuovo, le LIVE la riga o, senza, la copia storica. Il giro processa tutte le
// pratiche del database: serve un PostgreSQL LOCALE tutto suo. Dati sintetici.
// Con EOL_ANTEPRIMA_EMAIL_DIR scrive l'HTML inviato, per le anteprime.
const database = process.env.EOL_SOLLECITI_TEST_DB_URL;
const cartellaAnteprime = process.env.EOL_ANTEPRIMA_EMAIL_DIR;
const templateDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../templates/email');
const SEGRETO = 'jwt_fixture_solleciti';
const FRONTEND = 'https://eol.example.test';
const T = (iso: string) => Date.parse(iso);
// Scadenza 15/03/2027: solleciti a T-90 15/12, T-60 14/01, T-45 29/01, T-35 08/02.
// Data limite dello sconto 31/01/2027: valida nei primi tre, scaduta al quarto.
const SCAD = new Date('2027-03-15T00:00:00Z');
const GIRI = [
  { numero: 1, giorno: '2026-12-15' },
  { numero: 2, giorno: '2027-01-14' },
  { numero: 3, giorno: '2027-01-29' },
  { numero: 4, giorno: '2027-02-08' },
] as const;

test('solleciti di scelta: layout, oggetto, link, termine, agevolazione, proroga, regole di invio', { skip: !database }, async t => {
  const url = new URL(database!);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/eol_solleciti_test');
  isolaDaServiziEsterni(url.href, { NODE_ENV: 'test', JWT_SECRET: SEGRETO, FRONTEND_URL: FRONTEND });
  process.env.DISABLE_SCHEDULER = '1';

  const provider = await import('../src/providers/notification/email.provider.js');
  const inviate: { to: string; subject: string; html: string }[] = [];
  provider.SmtpEmailProvider.prototype.send = async function (to: string, subject: string, html: string) {
    inviate.push({ to, subject, html });
    return { success: true, messageId: `finto-${inviate.length}` };
  };
  provider.SmtpEmailProvider.prototype.sendWithAttachment = async function (to: string, subject: string, html: string) {
    inviate.push({ to, subject, html });
    return { success: true, messageId: `finto-${inviate.length}` };
  };
  for (const Vero of [provider.ResendEmailProvider, provider.PecEmailProvider]) {
    Vero.prototype.send = Vero.prototype.sendWithAttachment = async () => { throw new Error('Provider reale raggiunto in un test'); };
  }
  const { prisma } = await import('../src/lib/db.js');
  verificaIsolamento(url.href);
  const config = await import('../src/services/config.service.js');
  const { inviaComunicazioneIniziale } = await import('../src/services/email.service.js');
  const { runScheduler, layoutSollecito } = await import('../src/services/scheduler.service.js');
  const { importiRiacquisto, dataLimiteScontoPratica } = await import('../src/services/pricing.service.js');
  const { giorniTermineNelTesto, formatGiornoIt, TIPI_CON_TERMINE } = await import('../src/lib/termine-scelta.js');
  const { aggiornaTemplateSolleciti } = await import('../scripts/aggiorna-template-solleciti.js');
  const express = (await import('express')).default;
  const clienteRoutes = (await import('../src/routes/cliente.routes.js')).default;

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/cliente', clienteRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => { server.close(); await prisma.$disconnect(); });

  t.mock.timers.enable({ apis: ['Date'], now: T('2026-12-01T09:00:00Z') });
  const adesso = (iso: string) => t.mock.timers.setTime(T(iso));
  const scheduler = async (iso: string) => { adesso(iso); return runScheduler(new Date(iso)); };

  const imposta = async (chiave: string, valore: string, tipo = 'NUMERO') => {
    await prisma.impostazione.upsert({
      where: { chiave },
      create: { chiave, valore, tipo, categoria: 'FIXTURE', label: chiave, descrizione: 'Fixture', valore_default: valore },
      update: { valore, valore_default: valore },
    });
    config.invalidateCache();
  };
  for (const [k, v] of Object.entries({
    'timeline.sollecito_email_1': '90', 'timeline.sollecito_email_2': '60', 'timeline.sollecito_email_3': '45',
    'timeline.sollecito_email_4': '35', 'timeline.escalation_telefonica_1': '50', 'timeline.escalation_telefonica_2': '40',
    'timeline.escalation_telefonica_3': '35', 'timeline.pagamento_riacquisto': '26',
    'timeline.invito_pagamento_promemoria': '23', 'timeline.termine_accredito_bonifico': '21',
    'timeline.deadline_decisione': '20', 'pricing.iva_percentuale': '22', 'sconto_nuovo_noleggio.percentuale': '15',
  })) await imposta(k, v);
  await imposta('flags.abilita_sconto_nuovo_noleggio', 'true', 'BOOLEANO');
  await imposta('flags.abilita_opzione_rinnovo', 'false', 'BOOLEANO'); // come in produzione dal luglio 2026
  await imposta('link_nuovo_noleggio_generico', 'https://registrazione.example.test/start?agente=fixture', 'TESTO');
  // I template vivi dei LIVE sono le righe DB (condivise con TEST): qui hanno gia'
  // il layout nuovo, come dopo gli script di rilascio. Le pratiche TEST usano i file.
  for (const nome of ['comunicazione_iniziale', ...GIRI.map(g => `sollecito_${g.numero}`)]) {
    await imposta(`email.${nome}`, readFileSync(resolve(templateDir, `${nome}.html`), 'utf8'), 'HTML');
  }

  const agente = await prisma.utente_NSM.create({
    data: { nome: 'Agente', cognome: 'Solleciti', email: `ag-${randomUUID()}@example.test`, password: 'x', ruolo: 'AGENTE' },
  });
  const PREFISSO = `G-SOL-${randomUUID().slice(0, 6)}`;
  let n = 0;
  const pratica = async (o: { ambiente?: string; scadenza?: Date; prezzo?: number; grenke?: number; derogaLimite?: string } = {}) => {
    const k = ++n;
    const ambiente = o.ambiente ?? 'LIVE';
    return prisma.contratto_EOL.create({
      data: {
        ambiente, contratto_nsm_id: `NSM-${PREFISSO}-${k}`, contratto_grenke_id: `${PREFISSO}-${k}`,
        cliente: { create: { ambiente, ragione_sociale: `Solleciti ${k} Srl`, email: `sol-${k}@example.test`, piva: `P${PREFISSO}${k}` } },
        data_stipula: new Date('2024-03-15T00:00:00Z'), data_scadenza: o.scadenza ?? SCAD,
        canone_mensile: 30, numero_mesi: 36, monte_canoni: 1080,
        beni_json: JSON.stringify([{ descrizione: 'iPhone 15 128GB', quantita: 1 }]),
        pricing_riacquisto: o.prezzo ?? 1234.56, pricing_grenke: o.grenke ?? 400, margine_lordo: 100, valore_gift_card: 0,
        deroga_limite_sconto_giorno: o.derogaLimite ?? null,
        stato: 'LISTA_RICEVUTA', origine: 'Fixture', data_importazione: new Date(), stato_riconciliazione: 'RICONCILIATO_AUTO',
        agente_assegnato: { connect: { id: agente.id } },
      },
      include: { cliente: true },
    });
  };
  const leggi = (id: string) => prisma.contratto_EOL.findUniqueOrThrow({ where: { id } });
  const eur = (x: number) => x.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dataIt = (d: Date) => d.toISOString().slice(0, 10).split('-').reverse().join('/');
  const testo = (html: string) => html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&euro;/g, '€').replace(/&rsquo;/g, '’').replace(/&middot;/g, '·')
    .replace(/&agrave;/g, 'à').replace(/&egrave;/g, 'è').replace(/&Egrave;/g, 'È').replace(/&ograve;/g, 'ò').replace(/&ugrave;/g, 'ù')
    .replace(/&mdash;/g, '—').replace(/&rarr;/g, '→').replace(/&quot;/g, '"').replace(/&#x27;/g, "'")
    .replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').replace(/ ([.,])/g, '$1');
  const anteprima = (nome: string, html: string) => {
    if (!cartellaAnteprime) return;
    mkdirSync(cartellaAnteprime, { recursive: true });
    writeFileSync(resolve(cartellaAnteprime, `${nome}.html`), html);
  };
  const perCliente = (p: { cliente: { email: string } }, da: number) => inviate.slice(da).filter(m => m.to === p.cliente.email);

  // ─── Pratiche: comunicazione iniziale vera il 01/12/2026 ───
  const senzaRisposta = await pratica();
  const haScelto = await pratica();
  const optOut = await pratica();
  const scontoScaduto = await pratica({ derogaLimite: '2026-12-10' }); // deroga del backoffice: limite gia' passato al primo sollecito
  const ambienteTest = await pratica({ ambiente: 'TEST' });
  for (const p of [senzaRisposta, haScelto, optOut, scontoScaduto, ambienteTest]) {
    assert.equal((await inviaComunicazioneIniziale(p.id)).success, true);
  }
  await prisma.cliente.update({ where: { id: optOut.cliente_id }, data: { opt_out_comunicazioni: true } });
  // Una pratica che ha gia' scelto, dall'area cliente
  const tokenScelto = (await leggi(haScelto.id)).token_accesso_cliente!;
  const r = await fetch(`${base}/api/cliente/decisione/contatto`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${tokenScelto}`, 'x-forwarded-for': '10.7.0.1' },
    body: JSON.stringify({ fascia_oraria: 'MATTINA', modalita_preferita: 'TELEFONO' }),
  });
  assert.equal(r.status, 200, await r.text());
  assert.notEqual((await leggi(haScelto.id)).stato, 'COMUNICAZIONE_INVIATA');

  const salvata = await leggi(senzaRisposta.id);
  const termine = formatGiornoIt(salvata.termine_scelta_giorno!);
  const limite = (await dataLimiteScontoPratica(salvata))!;
  const giornoLimite = dataIt(limite);
  const pieno = await importiRiacquisto(salvata);
  const scontato = await importiRiacquisto({ ...salvata, nuovo_noleggio_spedito_il: limite });
  // Le tre date restano distinte
  assert.equal(new Set([dataIt(SCAD), termine, giornoLimite]).size, 3);

  /** Oggetti del layout di dicembre 2026, scritti per esteso: contratto e termine effettivo. */
  const oggettoNuovo = (numero: number, contratto: string, termineIt: string) => [
    '',
    `Contratto ${contratto} — promemoria per la scelta entro il ${termineIt}`,
    `Contratto ${contratto} — siamo in attesa della Sua scelta`,
    `Contratto ${contratto} — si avvicina il termine del ${termineIt}`,
    `Contratto ${contratto} — ultimo promemoria, scelta entro il ${termineIt}`,
  ][numero]!;
  /** L'oggetto di prima, uguale per i quattro: resta con un template senza il marcatore. */
  const oggettoPrecedente = (contratto: string, scadenza: Date) => `Promemoria: contratto n. ${contratto} in scadenza il ${dataIt(scadenza)}`;
  const TITOLI = ['', 'È il momento di scegliere', 'La Sua scelta è ancora in sospeso', 'Si avvicina il termine per scegliere', 'Ultimo promemoria per la Sua scelta'];

  /** Controlli comuni a ogni sollecito LIVE. */
  const controllaSollecito = async (numero: number, p: typeof senzaRisposta, m: { to: string; subject: string; html: string }) => {
    const ora = await leggi(p.id);
    const termineP = formatGiornoIt(ora.termine_scelta_giorno!);
    assert.equal(m.to, p.cliente.email);
    assert.equal(m.subject, oggettoNuovo(numero, p.contratto_grenke_id, termineP));
    // Un solo pulsante, con il link salvato sulla pratica
    assert.equal((m.html.match(/<a [^>]*>Acceda all&rsquo;area riservata[^<]*<\/a>/g) ?? []).length, 1, 'un solo pulsante');
    const link = [...m.html.matchAll(/href="([^"]*\/pratica\/[^"]*)"/g)].map(x => x[1]);
    assert.equal(new Set(link).size, 1, 'pulsante e variante Outlook con lo stesso link');
    assert.equal(link[0], `${FRONTEND}/pratica/${ora.token_accesso_cliente}`);
    const payload = jwt.verify(ora.token_accesso_cliente!, SEGRETO) as { contratto_eol_id: string; cliente_id: string; exp: number };
    assert.equal(payload.contratto_eol_id, p.id);
    assert.equal(payload.cliente_id, p.cliente_id);
    // Struttura: contratto, titolo, scadenza, termine e pulsante, poi le opzioni
    const tx = testo(m.html);
    const ordine = [`Contratto n. ${p.contratto_grenke_id}`, TITOLI[numero]!, `${numero === 1 ? 'scadrà il' : 'in scadenza il'} ${dataIt(ora.data_scadenza!)}`,
      `Termine per la scelta ${termineP}`, 'Acceda all’area riservata', 'Le Sue opzioni'];
    let da = -1;
    for (const pezzo of ordine) {
      const i = tx.indexOf(pezzo, da + 1);
      assert.ok(i > da, `«${pezzo}» dopo il precedente`);
      da = i;
    }
    // Il termine si rilegge dall'HTML inviato, e solo quello
    assert.deepEqual(giorniTermineNelTesto(m.html), [ora.termine_scelta_giorno]);
    // Prezzo di acquisto come importiRiacquisto, imponibile e IVA inclusa
    const prezzo = await importiRiacquisto(ora);
    assert.ok(tx.includes(`L’acquisto riguarda tutti i beni del contratto: € ${eur(prezzo.importo_netto)} + IVA (€ ${eur(prezzo.importo_totale)} IVA 22% inclusa).`), 'prezzo di acquisto');
    assert.ok(m.html.includes('src="https://eol.noleggiosumisura.it/logo-email.png"'));
    assert.doesNotMatch(m.html, /SCEGLI LA TUA OPZIONE/);
    // Proroga solo dove e' prevista (3° e 4°)
    const proroga = /proseguirà automaticamente in proroga per sei mesi a canoni invariati/.test(tx);
    assert.equal(proroga, numero >= 3, `proroga nel sollecito ${numero}`);
    if (numero === 4) {
      assert.ok(tx.includes('Cosa succede dopo il termine Se non riceveremo la Sua scelta entro il termine, il contratto proseguirà automaticamente in proroga per sei mesi a canoni invariati, come previsto dalle condizioni contrattuali Grenke. Al termine della proroga non sarà più possibile esercitare le opzioni di acquisto o restituzione agevolata tramite Noleggio Su Misura.'));
    }
    return tx;
  };
  const AGEVOLAZIONE = /Acquisto agevolato|Agevolazione fino|nuovo noleggio|firmato entro/i;

  for (const giro of GIRI) {
    // Il giorno prima: nessun sollecito (la tempistica e' quella dei giorni configurati)
    const vigilia = new Date(T(`${giro.giorno}T01:00:00Z`) - 86400000).toISOString();
    let prima = inviate.length;
    await scheduler(vigilia);
    assert.equal(inviate.slice(prima).filter(m => m.to.startsWith('sol-')).length, 0, `nessun sollecito la vigilia del ${giro.numero}°`);

    await t.test(`sollecito ${giro.numero} (${giro.giorno})`, async () => {
      prima = inviate.length;
      const report = await scheduler(`${giro.giorno}T01:00:00Z`);
      assert.deepEqual(report.errori, []);
      const [m, ...altre] = perCliente(senzaRisposta, prima);
      assert.equal(altre.length, 0, 'un solo sollecito');
      const tx = await controllaSollecito(giro.numero, senzaRisposta, m!);
      const com = await prisma.comunicazione.findFirstOrThrow({ where: { contratto_eol_id: senzaRisposta.id, tipo: `SOLLECITO_${giro.numero}` } });
      assert.equal(com.esito_invio, 'INVIATO');
      assert.equal(com.oggetto, m!.subject);
      assert.equal(com.corpo_html, m!.html);

      // Agevolazione: valida fino al 31/01, quindi nei primi tre e non nel quarto
      if (giro.numero < 4) {
        const attesa = ({
          1: `Acquisto agevolato con un nuovo noleggio Se il nuovo noleggio è approvato dalla finanziaria e firmato entro il ${giornoLimite}, il prezzo di acquisto passa da € ${eur(pieno.importo_netto)} + IVA a € ${eur(scontato.importo_netto)} + IVA (€ ${eur(scontato.importo_totale)} IVA 22% inclusa).`,
          2: `Agevolazione fino al ${giornoLimite} Se il nuovo noleggio è approvato dalla finanziaria e firmato entro il ${giornoLimite}, il prezzo di acquisto è € ${eur(scontato.importo_netto)} + IVA (€ ${eur(scontato.importo_totale)} IVA 22% inclusa) invece di € ${eur(pieno.importo_netto)} + IVA.`,
          3: `Acquisto agevolato. Con un nuovo noleggio approvato dalla finanziaria e firmato entro il ${giornoLimite}, il prezzo di acquisto è € ${eur(scontato.importo_netto)} + IVA (€ ${eur(scontato.importo_totale)} IVA 22% inclusa) invece di € ${eur(pieno.importo_netto)} + IVA.`,
        } as Record<number, string>)[giro.numero]!;
        assert.ok(tx.includes(attesa), `agevolazione nel sollecito ${giro.numero}`);
        assert.equal(eur(scontato.importo_netto), '1049,38');
      } else {
        assert.doesNotMatch(tx, AGEVOLAZIONE, 'agevolazione scaduta: non si mostra');
      }
      anteprima(`sollecito-${giro.numero}`, m!.html);

      // Ha gia' scelto, opt-out: niente. Agevolazione scaduta per deroga: sollecito senza riquadro.
      assert.equal(perCliente(haScelto, prima).length, 0, 'ha gia\' scelto');
      assert.equal(perCliente(optOut, prima).length, 0, 'opt-out');
      assert.ok(report.solleciti_skippati >= 1, 'opt-out contato tra i saltati');
      const [s] = perCliente(scontoScaduto, prima);
      const txS = await controllaSollecito(giro.numero, scontoScaduto, s!);
      assert.doesNotMatch(txS, AGEVOLAZIONE, 'agevolazione scaduta per deroga');
      if (giro.numero === 1) anteprima('sollecito-1-agevolazione-scaduta', s!.html);

      // Pratica TEST: reindirizzata, oggetto con il prefisso, banner con il destinatario vero
      // (a T-35 parte anche la notifica di escalation all'agente, reindirizzata pure lei)
      const termineTest = formatGiornoIt((await leggi(ambienteTest.id)).termine_scelta_giorno!);
      const oggettoTest = `(mail cliente) ${oggettoNuovo(giro.numero, ambienteTest.contratto_grenke_id, termineTest)}`;
      const tst = inviate.slice(prima).filter(x => x.subject === oggettoTest && x.html.includes(ambienteTest.cliente.email));
      assert.equal(tst.length, 1, 'TEST reindirizzata');
      assert.notEqual(tst[0]!.to, ambienteTest.cliente.email);
      assert.equal(perCliente(ambienteTest, prima).length, 0, 'mai al cliente della pratica TEST');

      // Stesso giorno, secondo giro: nessun doppione
      const dopo = inviate.length;
      const r2 = await scheduler(`${giro.giorno}T05:00:00Z`);
      assert.equal(inviate.slice(dopo).filter(x => x.to.startsWith('sol-') || x.subject.startsWith('(mail cliente) ')).length, 0, 'gia\' inviato oggi');
      assert.ok(r2.solleciti_skippati >= 3);
    });
  }

  await t.test('ricostruzione storica: dai solleciti nuovi si rilegge lo stesso termine della comunicazione iniziale', async () => {
    const com = await prisma.comunicazione.findMany({ where: { contratto_eol_id: senzaRisposta.id, tipo: { in: [...TIPI_CON_TERMINE] } } });
    assert.deepEqual(com.map(c => c.tipo).sort(), ['COMUNICAZIONE_INIZIALE', 'SOLLECITO_1', 'SOLLECITO_2', 'SOLLECITO_3', 'SOLLECITO_4']);
    assert.deepEqual([...new Set(com.flatMap(c => giorniTermineNelTesto(c.corpo_html)))], [salvata.termine_scelta_giorno]);
  });

  await t.test('righe DB: l\'oggetto segue il template selezionato (aggiornato, personalizzato, --solo=1,3, ripristino, file di riserva)', async () => {
    const STORICO = (k: number) => readFileSync(resolve(templateDir, `storico/sollecito_${k}-fino-al-2026-12.html`), 'utf8');
    const NUOVO = (k: number) => readFileSync(resolve(templateDir, `sollecito_${k}.html`), 'utf8');
    const riga = async (k: number) => (await prisma.impostazione.findUniqueOrThrow({ where: { chiave: `email.sollecito_${k}` } })).valore;
    for (const k of [1, 2, 3, 4]) {
      assert.equal(layoutSollecito(NUOVO(k)), 'SOLLECITI_2026_12');
      assert.equal(layoutSollecito(STORICO(k)), 'PRECEDENTE');
    }

    /**
     * Un giro vero dello scheduler il giorno `giorno`, con quattro pratiche nuove
     * che quel giorno ricevono il sollecito 1, 2, 3 e 4 (T-90, T-60, T-45, T-35).
     * Restituisce, per numero, la mail inviata e i dati per l'oggetto atteso.
     */
    const giornata = async (giorno: string) => {
      const ora = T(`${giorno}T01:00:00Z`);
      const pratiche = new Map<number, Awaited<ReturnType<typeof pratica>>>();
      adesso(new Date(ora - 86400000).toISOString());
      for (const [numero, giorni] of [[1, 90], [2, 60], [3, 45], [4, 35]] as const) {
        const p = await pratica({ scadenza: new Date(Date.parse(`${giorno}T00:00:00Z`) + giorni * 86400000) });
        assert.equal((await inviaComunicazioneIniziale(p.id)).success, true);
        pratiche.set(numero, p);
      }
      const prima = inviate.length;
      const report = await scheduler(`${giorno}T01:00:00Z`);
      assert.deepEqual(report.errori, []);
      const esito = new Map<number, { subject: string; html: string; nuovo: string; precedente: string }>();
      for (const [numero, p] of pratiche) {
        const mail = perCliente(p, prima);
        assert.equal(mail.length, 1, `un sollecito per la pratica del ${numero}°`);
        const letta = await leggi(p.id);
        const termineIt = formatGiornoIt(letta.termine_scelta_giorno!);
        // Il termine resta leggibile dall'HTML inviato con qualunque template
        assert.deepEqual(giorniTermineNelTesto(mail[0]!.html), [letta.termine_scelta_giorno]);
        const com = await prisma.comunicazione.findFirstOrThrow({ where: { contratto_eol_id: p.id, tipo: `SOLLECITO_${numero}` } });
        assert.equal(com.oggetto, mail[0]!.subject, 'Comunicazione con lo stesso oggetto');
        esito.set(numero, {
          ...mail[0]!,
          nuovo: oggettoNuovo(numero, p.contratto_grenke_id, termineIt),
          precedente: oggettoPrecedente(p.contratto_grenke_id, letta.data_scadenza!),
        });
      }
      return esito;
    };
    const NUOVO_LAYOUT = /Acceda all&rsquo;area riservata/;
    const LAYOUT_DI_PRIMA = /SCEGLI (LA TUA OPZIONE|ORA)/;
    /** Controlla un giro: per ogni numero, layout atteso (nuovo o di prima) e oggetto coerente. */
    const verifica = (esito: Awaited<ReturnType<typeof giornata>>, nuovi: number[], quando: string) => {
      for (const [numero, m] of esito) {
        const nuovo = nuovi.includes(numero);
        assert.equal(m.subject, nuovo ? m.nuovo : m.precedente, `${quando}: oggetto del ${numero}°`);
        assert.match(m.html, nuovo ? NUOVO_LAYOUT : LAYOUT_DI_PRIMA, `${quando}: corpo del ${numero}°`);
        assert.doesNotMatch(m.html, nuovo ? LAYOUT_DI_PRIMA : NUOVO_LAYOUT, `${quando}: un solo layout nel ${numero}°`);
      }
    };

    // Righe storiche; il 2° ritoccato dal pannello; il 3° una versione committata piu' vecchia
    for (const k of [1, 2, 3, 4]) await imposta(`email.sollecito_${k}`, STORICO(k), 'HTML');
    const ritoccato2 = STORICO(2).replace('Cordiali saluti', 'Distinti saluti');
    await imposta('email.sollecito_2', ritoccato2, 'HTML');
    const vecchio3 = execFileSync('git', ['show', '1c212b3:templates/email/sollecito_3.html'], { cwd: resolve(templateDir, '../..'), encoding: 'utf8' });
    await imposta('email.sollecito_3', vecchio3, 'HTML');

    // 1. Righe ancora da aggiornare: corpo e oggetto di prima per tutti e quattro
    let esito = await giornata('2027-03-01');
    verifica(esito, [], 'righe da aggiornare');
    assert.match(esito.get(2)!.html, /Distinti saluti/);

    // 2. Aggiornamento selettivo --solo=1,3: cambiano solo il 1° e il 3°
    const solo = await aggiornaTemplateSolleciti('esegui', [1, 3]);
    assert.equal(solo.codice, 0);
    assert.equal(await riga(1), NUOVO(1));
    assert.equal(await riga(3), NUOVO(3));
    assert.equal(await riga(2), ritoccato2);
    assert.equal(await riga(4), STORICO(4));
    config.invalidateCache(); // in servizio: entro 60 secondi
    esito = await giornata('2027-03-02');
    verifica(esito, [1, 3], '--solo=1,3');
    for (const n of [1, 3]) assert.match(esito.get(n)!.subject, new RegExp(`^Contratto ${PREFISSO}-\\d+ — `));

    // 3. Aggiornamento di tutti: il 4° passa al nuovo, il 2° personalizzato resta (corpo e oggetto)
    const tutti = await aggiornaTemplateSolleciti('esegui');
    assert.equal(tutti.codice, 2);
    assert.match(tutti.esiti[1]!.esito, /RIFIUTATO/);
    assert.equal(await riga(2), ritoccato2);
    config.invalidateCache();
    esito = await giornata('2027-03-03');
    verifica(esito, [1, 3, 4], 'dopo --esegui');
    assert.match(esito.get(2)!.html, /Distinti saluti/);

    // 4. Ripristino: torna l'oggetto di prima dove la riga torna storica; il 2° non si tocca
    const ripr = await aggiornaTemplateSolleciti('ripristina');
    assert.equal(ripr.codice, 2);
    for (const k of [1, 3, 4]) assert.equal(await riga(k), STORICO(k));
    assert.equal(await riga(2), ritoccato2);
    config.invalidateCache();
    esito = await giornata('2027-03-04');
    verifica(esito, [], 'dopo --ripristina');

    // 5. Righe assenti: per i LIVE vale la copia storica (il layout in servizio), non il file nuovo
    await prisma.impostazione.deleteMany({ where: { chiave: { startsWith: 'email.sollecito_' } } });
    assert.equal((await aggiornaTemplateSolleciti('esegui', [4])).codice, 1);
    config.invalidateCache();
    esito = await giornata('2027-03-05');
    verifica(esito, [], 'righe assenti: copia storica per i LIVE');
  });

  await t.test('TEST e LIVE separati: nello stesso giro le TEST hanno layout e oggetto nuovi, le LIVE quelli in servizio', async () => {
    const STORICO = (k: number) => readFileSync(resolve(templateDir, `storico/sollecito_${k}-fino-al-2026-12.html`), 'utf8');
    // Righe condivise ancora storiche, come in produzione oggi; il 2° anche ritoccato dal pannello
    for (const k of [1, 3, 4]) await imposta(`email.sollecito_${k}`, STORICO(k), 'HTML');
    await imposta('email.sollecito_2', STORICO(2).replace('Cordiali saluti', 'Distinti saluti'), 'HTML');
    await imposta('email.comunicazione_iniziale', readFileSync(resolve(templateDir, 'storico/comunicazione_iniziale-fino-al-2026-12.html'), 'utf8'), 'HTML');
    const giorno = '2027-03-06';
    const ora = T(`${giorno}T01:00:00Z`);
    adesso(new Date(ora - 86400000).toISOString());
    const coppie: { numero: number; live: Awaited<ReturnType<typeof pratica>>; test: Awaited<ReturnType<typeof pratica>> }[] = [];
    for (const [numero, giorni] of [[1, 90], [2, 60], [3, 45], [4, 35]] as const) {
      const scadenza = new Date(Date.parse(`${giorno}T00:00:00Z`) + giorni * 86400000);
      const live = await pratica({ scadenza });
      const test = await pratica({ scadenza, ambiente: 'TEST' });
      for (const p of [live, test]) assert.equal((await inviaComunicazioneIniziale(p.id)).success, true);
      coppie.push({ numero, live, test });
    }
    const prima = inviate.length;
    const report = await scheduler(`${giorno}T01:00:00Z`);
    assert.deepEqual(report.errori, []);
    const NUOVO_LAYOUT = /Acceda all&rsquo;area riservata/;
    const LAYOUT_DI_PRIMA = /SCEGLI (LA TUA OPZIONE|ORA)/;
    for (const { numero, live, test } of coppie) {
      const [l, ...altreL] = perCliente(live, prima);
      assert.equal(altreL.length, 0);
      const lv = await leggi(live.id);
      assert.equal(l!.subject, oggettoPrecedente(live.contratto_grenke_id, lv.data_scadenza!), `LIVE ${numero}°: oggetto in servizio`);
      assert.match(l!.html, LAYOUT_DI_PRIMA, `LIVE ${numero}°: corpo in servizio`);
      assert.doesNotMatch(l!.html, NUOVO_LAYOUT);
      if (numero === 2) assert.match(l!.html, /Distinti saluti/, 'LIVE: la riga personalizzata resta');

      const ts = await leggi(test.id);
      const atteso = oggettoNuovo(numero, test.contratto_grenke_id, formatGiornoIt(ts.termine_scelta_giorno!));
      const mt = inviate.slice(prima).filter(x => x.subject === `(mail cliente) ${atteso}` && x.html.includes(test.cliente.email));
      assert.equal(mt.length, 1, `TEST ${numero}°: oggetto nuovo`);
      assert.match(mt[0]!.html, NUOVO_LAYOUT, `TEST ${numero}°: corpo nuovo`);
      assert.doesNotMatch(mt[0]!.html, LAYOUT_DI_PRIMA);
      assert.equal(perCliente(test, prima).length, 0, 'mai al cliente della pratica TEST');
      assert.deepEqual(giorniTermineNelTesto(mt[0]!.html), [ts.termine_scelta_giorno]);
      const com = await prisma.comunicazione.findFirstOrThrow({ where: { contratto_eol_id: test.id, tipo: `SOLLECITO_${numero}` } });
      assert.equal(com.oggetto, atteso);
    }
  });
});
