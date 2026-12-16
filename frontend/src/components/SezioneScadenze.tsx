// Scadenze e deroghe della pratica (Sprint 1D).
//
// Estende il comando "Conferma/Correggi termine" dello Sprint 1A a una sezione
// unica: le date che valgono per la pratica, da dove vengono, la loro storia e
// cinque azioni distinte. Ogni azione passa da un'anteprima degli effetti e si
// salva con una motivazione; il salvataggio non spedisce nulla.
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { CalendarClock, ChevronDown, ChevronRight, Copy, Link2, Loader2, X } from 'lucide-react';

type Voce = 'TERMINE_SCELTA' | 'TERMINE_PAGAMENTO' | 'LIMITE_SCONTO_NUOVO_NOLEGGIO';
type Richiesta =
  | { azione: 'DEROGA'; voce: Voce }
  | { azione: 'REVOCA'; voce: Voce }
  | { azione: 'RETTIFICA_SCADENZA' }
  | { azione: 'CONFERMA_TERMINE' }
  | { azione: 'RIEMISSIONE_LINK' };

interface Scadenze {
  impronta: string;
  scadenza_grenke: string | null;
  termine_scelta: {
    comunicato: string | null; fonte: string | null; deroga: string | null; effettivo: string | null;
    chiusura: string | null; trascorso: boolean; da_verificare: boolean;
  };
  termine_pagamento: { calcolato: string | null; deroga: string | null; effettivo: string | null; trascorso: boolean };
  limite_sconto: {
    calcolato: string | null; deroga: string | null; effettivo: string | null;
    chiusura: string | null; trascorso: boolean;
  };
  nuovo_noleggio: {
    dichiarato_il: string | null; firma_confermata_il: string | null;
    verifica_in_corso: boolean; silenzio_sospeso: boolean;
  };
  apertura_pagamento: { dal_giorno: string | null; anticipata_il: string | null };
  link: { attuale_fino_a: string | null; finestra_fino_a: string | null; finestra_chiusa: boolean; piu_corto_della_finestra: boolean };
}

interface Storia {
  date_comunicate: { data_invio: string; tipo: string; canale: string; termine_scelta: string[]; termine_pagamento: string[] }[];
  modifiche: {
    id: string; voce: string; azione: string; valore_precedente: string | null; valore_nuovo: string | null;
    effettivo_precedente: string | null; effettivo_nuovo: string | null; motivazione: string;
    operatore: string; operatore_ruolo: string; created_at: string;
  }[];
}

interface AzionePrevista { fase: string; tipo?: string; esito: 'ESEGUITA' | 'SALTATA' | 'BLOCCATA'; dettaglio: string }

interface Anteprima {
  impronta: string;
  differenze: { voce: string; prima: string | null; dopo: string | null }[];
  effetti: string[];
  avvisi: string[];
  scheduler: { prossimo_giro: string; prima: AzionePrevista[]; dopo: AzionePrevista[] };
}

const FONTI: Record<string, string> = {
  NUOVO_INVIO_T30: 'fissato al primo invio (T-30)',
  COMUNICAZIONE_STORICA: 'letto nelle comunicazioni inviate',
  VERIFICATO_BACKOFFICE: 'verificato dal backoffice',
  DA_VERIFICARE: 'da verificare',
};

const NOME_VOCE: Record<string, string> = {
  TERMINE_SCELTA: 'Termine per la scelta',
  TERMINE_PAGAMENTO: 'Termine per il pagamento',
  LIMITE_SCONTO_NUOVO_NOLEGGIO: 'Data limite sconto nuovo noleggio',
  SCADENZA_GRENKE: 'Scadenza Grenke',
  TERMINE_SCELTA_COMUNICATO: 'Termine di scelta comunicato',
  LINK_CLIENTE: 'Link del cliente',
};

/** '2026-12-11' → '11/12/2026'; un istante ISO → data e ora di Roma. */
function mostra(v: string | null): string {
  if (!v) return '—';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return v;
  return d.toLocaleString('it-IT', { timeZone: 'Europe/Rome', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function titolo(r: Richiesta): string {
  switch (r.azione) {
    case 'DEROGA': return `Deroga — ${NOME_VOCE[r.voce]}`;
    case 'REVOCA': return `Revoca deroga — ${NOME_VOCE[r.voce]}`;
    case 'RETTIFICA_SCADENZA': return 'Rettifica della scadenza Grenke';
    case 'CONFERMA_TERMINE': return 'Termine di scelta comunicato';
    case 'RIEMISSIONE_LINK': return 'Riemissione del link cliente';
  }
}

function spiegazione(r: Richiesta): string {
  switch (r.azione) {
    case 'DEROGA': return 'Un giorno diverso dalla regola, solo per questa pratica, valido fino a fine giornata (ora di Roma). Il valore della regola resta salvato e torna con la revoca.';
    case 'REVOCA': return 'Torna il valore della regola.';
    case 'RETTIFICA_SCADENZA': return 'Da usare se la scadenza Grenke registrata è sbagliata. Si spostano le date che ne derivano, non il termine di scelta già comunicato al cliente.';
    case 'CONFERMA_TERMINE': return 'Il giorno che il cliente ha letto come ultimo utile nella comunicazione davvero inviata (email, PEC o sollecito). Per spostarlo a un giorno diverso usa una deroga.';
    case 'RIEMISSIONE_LINK': return 'Un link nuovo che arriva fino alla fine della finestra effettiva. Il link si copia e si consegna a mano: non viene spedito.';
  }
}

const serveGiorno = (r: Richiesta) => r.azione === 'DEROGA' || r.azione === 'RETTIFICA_SCADENZA' || r.azione === 'CONFERMA_TERMINE';

export default function SezioneScadenze({
  praticaId,
  headers,
  onCambiata,
}: {
  praticaId: string;
  headers: () => HeadersInit;
  onCambiata: () => void;
}) {
  const [dati, setDati] = useState<{ scadenze: Scadenze; storia: Storia; puo_modificare: boolean } | null>(null);
  const [errore, setErrore] = useState<string | null>(null);
  const [storiaAperta, setStoriaAperta] = useState(false);

  const [richiesta, setRichiesta] = useState<Richiesta | null>(null);
  const [giorno, setGiorno] = useState('');
  const [motivazione, setMotivazione] = useState('');
  const [anteprima, setAnteprima] = useState<Anteprima | null>(null);
  const [inCorso, setInCorso] = useState(false);
  const [linkEmesso, setLinkEmesso] = useState<string | null>(null);

  async function carica() {
    setErrore(null);
    try {
      const r = await fetch(`/api/backoffice/pratiche-dettaglio/${praticaId}/scadenze`, { credentials: 'include', headers: headers() });
      const body = await r.json();
      if (!r.ok) throw new Error(body.error || 'Scadenze non disponibili');
      setDati(body);
    } catch (e) {
      setErrore(e instanceof Error ? e.message : 'Scadenze non disponibili');
    }
  }

  // Solo l'id come dipendenza: headers e' una funzione ricreata a ogni render
  // della scheda, e dipenderne farebbe ripartire la richiesta all'infinito.
  useEffect(() => { void carica(); }, [praticaId]); // eslint-disable-line react-hooks/exhaustive-deps

  function apri(r: Richiesta, giornoIniziale = '') {
    setRichiesta(r);
    setGiorno(giornoIniziale);
    setMotivazione('');
    setAnteprima(null);
    setLinkEmesso(null);
  }

  function chiudi() {
    setRichiesta(null);
    setAnteprima(null);
    setLinkEmesso(null);
  }

  const corpo = () => ({ ...richiesta, ...(richiesta && serveGiorno(richiesta) ? { giorno } : {}) });

  async function chiediAnteprima() {
    setInCorso(true);
    setAnteprima(null);
    try {
      const r = await fetch(`/api/backoffice/pratiche-dettaglio/${praticaId}/scadenze/anteprima`, {
        method: 'POST', credentials: 'include', headers: headers(), body: JSON.stringify(corpo()),
      });
      const body = await r.json();
      if (!r.ok) throw new Error(body.error || 'Anteprima non disponibile');
      setAnteprima(body);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Anteprima non disponibile');
    } finally {
      setInCorso(false);
    }
  }

  async function salva() {
    if (!anteprima) return;
    setInCorso(true);
    try {
      const r = await fetch(`/api/backoffice/pratiche-dettaglio/${praticaId}/scadenze/applica`, {
        method: 'POST', credentials: 'include', headers: headers(),
        body: JSON.stringify({ ...corpo(), motivazione: motivazione.trim(), impronta: anteprima.impronta }),
      });
      const body = await r.json();
      if (!r.ok) throw new Error(body.error || 'Salvataggio non riuscito');
      toast.success(body.messaggio || 'Salvato');
      await carica();
      onCambiata();
      if (body.link) {
        setLinkEmesso(body.link);
        setAnteprima(null);
      } else {
        chiudi();
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Salvataggio non riuscito');
    } finally {
      setInCorso(false);
    }
  }

  if (errore) return <div className="mb-6 rounded-lg border border-border bg-white px-4 py-3 text-sm text-stone">{errore}</div>;
  if (!dati) return null;
  const s = dati.scadenze;
  const puo = dati.puo_modificare;
  const ts = s.termine_scelta;

  const bottone = (etichetta: string, onClick: () => void) => puo && (
    <button onClick={onClick} className="px-2.5 py-1 text-xs rounded-md border border-border hover:bg-paper whitespace-nowrap">
      {etichetta}
    </button>
  );

  const riga = (nome: string, valore: React.ReactNode, dettaglio: React.ReactNode, azioni: React.ReactNode) => (
    <div className="flex flex-col sm:flex-row sm:items-start gap-2 py-2.5 border-b border-border last:border-0">
      <div className="sm:w-56 shrink-0 text-stone">{nome}</div>
      <div className="flex-1 min-w-0">
        <div className="text-graphite">{valore}</div>
        {dettaglio && <div className="text-xs text-stone mt-0.5">{dettaglio}</div>}
      </div>
      <div className="flex gap-1.5 flex-wrap">{azioni}</div>
    </div>
  );

  const derogaInfo = (deroga: string | null, regola: string | null, nomeRegola: string) => (deroga
    ? <>deroga del backoffice · {nomeRegola}: {mostra(regola)}</>
    : <>{nomeRegola}</>);

  return (
    <div className={`mb-6 rounded-lg border px-4 py-3 text-sm ${ts.da_verificare ? 'border-amber-300 bg-amber-50' : 'border-border bg-white'}`}>
      <div className="flex items-center gap-2 mb-1">
        <CalendarClock className="w-4 h-4 text-stone" />
        <h3 className="font-semibold text-graphite">Scadenze e deroghe</h3>
      </div>
      {s.nuovo_noleggio.silenzio_sospeso && s.nuovo_noleggio.dichiarato_il && (
        <p className="font-medium text-flex mb-1">
          Nuovo noleggio dichiarato dal cliente il {new Date(s.nuovo_noleggio.dichiarato_il).toLocaleDateString('it-IT', { timeZone: 'Europe/Rome' })}, verifica in corso:
          finché la firma non è confermata («Nuovo noleggio firmato») o non si registra una decisione, il giro non mette la pratica in silenzio.
        </p>
      )}
      {ts.da_verificare && (
        <p className="font-medium text-amber-900 mb-1">
          Termine per la scelta da verificare: finché non è confermato (o derogato) la pratica non va in silenzio automatico
          e non riceve solleciti né reinvii.
        </p>
      )}

      {riga('Scadenza Grenke', mostra(s.scadenza_grenke), 'dal file Grenke', bottone('Rettifica', () => apri({ azione: 'RETTIFICA_SCADENZA' }, s.scadenza_grenke ?? '')))}

      {riga(
        'Termine per la scelta',
        <>{mostra(ts.effettivo)}{ts.effettivo && ' (incluso, ora di Roma)'}{ts.trascorso && <span className="ml-2 text-red-600 font-medium">trascorso</span>}</>,
        <>
          comunicato: {mostra(ts.comunicato)}{ts.fonte ? ` — ${FONTI[ts.fonte] || ts.fonte}` : ''}
          {ts.deroga && <> · <strong>deroga del backoffice: {mostra(ts.deroga)}</strong></>}
        </>,
        <>
          {ts.fonte !== 'NUOVO_INVIO_T30' && (ts.da_verificare || !!ts.fonte)
            && bottone(ts.da_verificare && !ts.comunicato ? 'Conferma comunicato' : 'Correggi comunicato', () => apri({ azione: 'CONFERMA_TERMINE' }, ts.comunicato ?? ''))}
          {(ts.comunicato || ts.da_verificare) && bottone('Deroga', () => apri({ azione: 'DEROGA', voce: 'TERMINE_SCELTA' }, ts.deroga ?? ts.effettivo ?? ''))}
          {ts.deroga && bottone('Revoca', () => apri({ azione: 'REVOCA', voce: 'TERMINE_SCELTA' }))}
        </>,
      )}

      {riga(
        'Termine per il pagamento',
        <>{mostra(s.termine_pagamento.effettivo)}{s.termine_pagamento.effettivo && ' (incluso, ora di Roma)'}{s.termine_pagamento.trascorso && <span className="ml-2 text-red-600 font-medium">trascorso</span>}</>,
        derogaInfo(s.termine_pagamento.deroga, s.termine_pagamento.calcolato, 'calcolato dalla scadenza'),
        s.scadenza_grenke && <>
          {bottone('Deroga', () => apri({ azione: 'DEROGA', voce: 'TERMINE_PAGAMENTO' }, s.termine_pagamento.deroga ?? ''))}
          {s.termine_pagamento.deroga && bottone('Revoca', () => apri({ azione: 'REVOCA', voce: 'TERMINE_PAGAMENTO' }))}
        </>,
      )}

      {riga(
        'Data limite sconto nuovo noleggio',
        <>{mostra(s.limite_sconto.effettivo)}{s.limite_sconto.effettivo && ' (incluso, ora di Roma)'}{s.limite_sconto.trascorso && <span className="ml-2 text-red-600 font-medium">trascorso</span>}</>,
        derogaInfo(s.limite_sconto.deroga, s.limite_sconto.calcolato, 'calcolata dalla scadenza'),
        s.scadenza_grenke && <>
          {bottone('Deroga', () => apri({ azione: 'DEROGA', voce: 'LIMITE_SCONTO_NUOVO_NOLEGGIO' }, s.limite_sconto.deroga ?? ''))}
          {s.limite_sconto.deroga && bottone('Revoca', () => apri({ azione: 'REVOCA', voce: 'LIMITE_SCONTO_NUOVO_NOLEGGIO' }))}
        </>,
      )}

      {riga(
        'Apertura del pagamento',
        s.apertura_pagamento.anticipata_il ? `anticipata il ${mostra(s.apertura_pagamento.anticipata_il)}` : `dal ${mostra(s.apertura_pagamento.dal_giorno)}`,
        s.apertura_pagamento.anticipata_il ? 'aperta da «Richiesta di pagamento»: non indica che la mail sia arrivata, vedi lo storico' : 'T-26 dalla scadenza',
        null,
      )}

      {riga(
        'Link del cliente',
        <>valido fino al {mostra(s.link.attuale_fino_a)}</>,
        <span className={s.link.piu_corto_della_finestra ? 'text-amber-700' : ''}>
          finestra effettiva fino al {mostra(s.link.finestra_fino_a)}
          {s.link.finestra_chiusa ? ' (chiusa)' : s.link.piu_corto_della_finestra ? ' — il link attuale non ci arriva' : ''}
        </span>,
        !s.link.finestra_chiusa && s.scadenza_grenke && bottone('Riemetti link', () => apri({ azione: 'RIEMISSIONE_LINK' })),
      )}

      <button onClick={() => setStoriaAperta(!storiaAperta)} className="mt-2 inline-flex items-center gap-1 text-xs text-stone hover:text-graphite">
        {storiaAperta ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        Storia ({dati.storia.date_comunicate.length} comunicazioni con date, {dati.storia.modifiche.length} modifiche)
      </button>
      {storiaAperta && (
        <div className="mt-2 grid gap-4 md:grid-cols-2 text-xs">
          <div>
            <h4 className="font-medium text-graphite mb-1">Date comunicate al cliente</h4>
            {dati.storia.date_comunicate.length === 0 && <p className="text-stone">Nessuna comunicazione inviata con una data.</p>}
            <ul className="space-y-1">
              {dati.storia.date_comunicate.map((c, i) => (
                <li key={i} className="text-stone">
                  {mostra(c.data_invio)} · {c.tipo} / {c.canale}:{' '}
                  <span className="text-graphite">
                    {c.termine_scelta.length > 0 && <>scelta {c.termine_scelta.map(mostra).join(', ')}</>}
                    {c.termine_pagamento.length > 0 && <>pagamento {c.termine_pagamento.map(mostra).join(', ')}</>}
                    {c.termine_scelta.length === 0 && c.termine_pagamento.length === 0 && 'data non leggibile nel testo'}
                  </span>
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h4 className="font-medium text-graphite mb-1">Modifiche</h4>
            {dati.storia.modifiche.length === 0 && <p className="text-stone">Nessuna modifica.</p>}
            <ul className="space-y-1.5">
              {dati.storia.modifiche.map(m => (
                <li key={m.id} className="text-stone">
                  <span className="text-graphite">{mostra(m.created_at)} · {NOME_VOCE[m.voce] || m.voce} · {m.azione}</span>
                  <br />
                  {mostra(m.effettivo_precedente)} → {mostra(m.effettivo_nuovo)} · {m.operatore} ({m.operatore_ruolo})
                  <br />
                  <em>«{m.motivazione}»</em>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {richiesta && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div className="absolute inset-0 bg-black/40" onClick={chiudi} />
          <div className="relative bg-white rounded-xl shadow-xl max-w-2xl w-full mx-4 p-6 max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-lg font-semibold text-graphite">{titolo(richiesta)}</h3>
              <button onClick={chiudi} className="text-gray-400 hover:text-stone"><X className="w-5 h-5" /></button>
            </div>
            <p className="text-sm text-stone mb-4">{spiegazione(richiesta)}</p>

            {linkEmesso ? (
              <div className="space-y-3">
                <p className="text-sm text-graphite">Link da consegnare al cliente (non è stato spedito):</p>
                <div className="flex gap-2">
                  <input readOnly value={linkEmesso} className="flex-1 border border-border rounded-lg px-3 py-2 text-xs font-mono" />
                  <button
                    onClick={() => { void navigator.clipboard?.writeText(linkEmesso); toast.success('Link copiato'); }}
                    className="px-3 py-2 text-sm rounded-lg border border-border hover:bg-paper inline-flex items-center gap-1"
                  >
                    <Copy className="w-4 h-4" /> Copia
                  </button>
                </div>
                <div className="flex justify-end">
                  <button onClick={chiudi} className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper">Chiudi</button>
                </div>
              </div>
            ) : (
              <>
                {serveGiorno(richiesta) && (
                  <div className="mb-3">
                    <label className="block text-sm font-medium text-graphite mb-1">
                      {richiesta.azione === 'RETTIFICA_SCADENZA' ? 'Scadenza Grenke corretta *'
                        : richiesta.azione === 'CONFERMA_TERMINE' ? 'Ultimo giorno comunicato *' : 'Ultimo giorno valido *'}
                    </label>
                    <input
                      type="date"
                      value={giorno}
                      onChange={e => { setGiorno(e.target.value); setAnteprima(null); }}
                      className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30"
                    />
                  </div>
                )}

                <button
                  disabled={inCorso || (serveGiorno(richiesta) && !/^\d{4}-\d{2}-\d{2}$/.test(giorno))}
                  onClick={chiediAnteprima}
                  className="mb-4 px-4 py-2 text-sm rounded-lg border border-flex text-flex hover:bg-flex/5 disabled:opacity-50 inline-flex items-center gap-2"
                >
                  {inCorso && !anteprima && <Loader2 className="w-4 h-4 animate-spin" />}
                  Mostra anteprima degli effetti
                </button>

                {anteprima && (
                  <div className="mb-4 space-y-3 text-sm">
                    {anteprima.differenze.length > 0 ? (
                      <table className="w-full text-xs border border-border rounded">
                        <thead className="bg-paper text-stone">
                          <tr><th className="text-left px-2 py-1">Voce</th><th className="text-left px-2 py-1">Prima</th><th className="text-left px-2 py-1">Dopo</th></tr>
                        </thead>
                        <tbody>
                          {anteprima.differenze.map(d => (
                            <tr key={d.voce} className="border-t border-border">
                              <td className="px-2 py-1">{d.voce}</td><td className="px-2 py-1">{d.prima ?? '—'}</td><td className="px-2 py-1 font-medium">{d.dopo ?? '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : <p className="text-xs text-stone">Nessuna data cambia.</p>}
                    {anteprima.effetti.length > 0 && (
                      <ul className="list-disc pl-5 text-xs text-graphite space-y-0.5">{anteprima.effetti.map((e, i) => <li key={i}>{e}</li>)}</ul>
                    )}
                    {anteprima.avvisi.length > 0 && (
                      <ul className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 space-y-0.5">
                        {anteprima.avvisi.map((a, i) => <li key={i}>{a}</li>)}
                      </ul>
                    )}
                    <div className="text-xs">
                      <p className="font-medium text-graphite mb-1">Prossimo giro dello scheduler ({mostra(anteprima.scheduler.prossimo_giro)}) per questa pratica</p>
                      <div className="grid grid-cols-2 gap-3">
                        {(['prima', 'dopo'] as const).map(k => (
                          <div key={k}>
                            <p className="text-stone mb-0.5">{k === 'prima' ? 'Senza la modifica' : 'Con la modifica'}</p>
                            {anteprima.scheduler[k].length === 0 ? <p className="text-stone">nessuna azione</p> : (
                              <ul className="space-y-0.5">
                                {anteprima.scheduler[k].map((a, i) => (
                                  <li key={i}>
                                    <span className={a.esito === 'ESEGUITA' ? 'text-graphite' : 'text-stone'}>
                                      {a.fase}{a.tipo ? ` ${a.tipo}` : ''} — {a.esito === 'ESEGUITA' ? 'eseguita' : a.esito === 'BLOCCATA' ? 'bloccata' : 'saltata'}
                                    </span>: {a.dettaglio}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                <div className="mb-4">
                  <label className="block text-sm font-medium text-graphite mb-1">Motivazione *</label>
                  <textarea
                    value={motivazione}
                    onChange={e => setMotivazione(e.target.value)}
                    rows={3}
                    placeholder={richiesta.azione === 'CONFERMA_TERMINE'
                      ? "Es. PEC del 10/09/2026: 'Termine per la scelta: 11/12/2026'"
                      : 'Perché, su richiesta di chi, accordo preso...'}
                    className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30 resize-none"
                  />
                </div>

                <div className="flex justify-end gap-3">
                  <button onClick={chiudi} className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper">Annulla</button>
                  <button
                    disabled={inCorso || !anteprima || motivazione.trim().length < 5}
                    onClick={salva}
                    title={!anteprima ? 'Guarda prima l\'anteprima' : undefined}
                    className="px-4 py-2 text-sm rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 inline-flex items-center gap-2"
                  >
                    {inCorso && anteprima && <Loader2 className="w-4 h-4 animate-spin" />}
                    {richiesta.azione === 'RIEMISSIONE_LINK' ? <><Link2 className="w-4 h-4" /> Riemetti link</> : 'Salva'}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
