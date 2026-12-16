import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Loader2, RotateCcw, Search, ExternalLink } from 'lucide-react';

/*
 * Coda amministrativa dei riacquisti (Sprint 2B): una vista della lista
 * pratiche. Solo lettura: per registrare il pagamento, concedere una deroga o
 * riemettere il link si apre la scheda della pratica, che ha gia' le azioni e
 * i loro permessi. Importo, termine ed esiti arrivano calcolati dal backend
 * con le stesse funzioni dell'area cliente e del giro notturno.
 */

type StatoIncasso = 'INCASSO_REGISTRATO' | 'BONIFICO_DA_VERIFICARE' | 'NESSUN_INCASSO';

interface Riga {
  id: string;
  contratto_nsm: string;
  contratto_grenke: string;
  cliente: string;
  stato: string;
  agente: string | null;
  data_scadenza: string | null;
  importo_atteso: { netto: number; iva: number; totale: number; sconto_nuovo_noleggio: boolean; prezzo_concordato: boolean };
  termine_pagamento: { ultimo_giorno: string; deroga: boolean; scaduto: boolean } | null;
  ultima_richiesta: { tipo: 'INVITO' | 'PROMEMORIA'; esito: string; data: string } | null;
  incasso: { stato: StatoIncasso; verificare_accredito: boolean; metodo: string | null; importo: number | null; data: string | null };
}

interface Risposta {
  items: Riga[];
  total: number;
  page: number;
  pageSize: number;
  conteggi: Record<string, number>;
  importo_atteso_totale: number;
}

const FILTRI_INCASSO = [
  { value: '', label: 'Tutte' },
  { value: 'BONIFICO_DA_VERIFICARE', label: 'Bonifico da verificare' },
  { value: 'INCASSO_REGISTRATO', label: 'Incasso registrato' },
  { value: 'NESSUN_INCASSO', label: 'Nessun incasso registrato' },
  { value: 'VERIFICARE_ACCREDITO', label: 'Verificare accredito in banca' },
] as const;

const ESITI = [
  { value: '', label: 'Tutti' },
  { value: 'NESSUNA', label: 'Nessuna richiesta' },
  { value: 'INVIATO', label: 'Inviata' },
  { value: 'RIFIUTATO', label: 'Rifiutata dal servizio di posta' },
  { value: 'INCERTO', label: 'Esito incerto' },
  { value: 'ERRORE', label: 'Errore (storico)' },
] as const;

const STATI_CODA = [
  { value: 'DECISIONE_RIACQUISTO', label: 'Decisione riacquisto' },
  { value: 'DECISIONE_RIACQUISTO_IN_CORSO', label: 'Riacquisto in corso' },
  { value: 'RIACQUISTO_IN_ATTESA_CHIAMATA', label: 'Riacquisto in attesa chiamata' },
  { value: 'RIACQUISTO_PAGATO', label: 'Riacquisto pagato' },
] as const;

const euro = (v: number | null | undefined) =>
  v == null ? '—' : `€ ${Number(v).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** Giorno civile YYYY-MM-DD, senza passare da Date (niente slittamenti di fuso). */
const giorno = (g: string) => g.split('-').reverse().join('/');
const dataOra = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('it-IT', { timeZone: 'Europe/Rome', day: '2-digit', month: '2-digit', year: 'numeric' }) : '—';
const statoLabel = (s: string) => STATI_CODA.find(x => x.value === s)?.label ?? s;

function BadgeEsito({ esito }: { esito: string }) {
  const [classe, testo] =
    esito === 'INVIATO' ? ['bg-ok text-ok-text', 'Inviata']
      : esito === 'RIFIUTATO' ? ['bg-danger text-danger-text', 'Rifiutata']
      : esito === 'INCERTO' ? ['bg-warn text-warn-text', 'Esito incerto']
      : ['bg-danger text-danger-text', 'Errore (storico)'];
  return <span className={`px-2 py-0.5 rounded-full text-xs font-medium whitespace-nowrap ${classe}`}>{testo}</span>;
}

function CellaIncasso({ incasso }: { incasso: Riga['incasso'] }) {
  if (incasso.stato === 'INCASSO_REGISTRATO') {
    return (
      <div>
        <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-ok text-ok-text">Incasso registrato</span>
        {(incasso.importo != null || incasso.data) && (
          <p className="text-xs text-stone mt-1">
            {euro(incasso.importo)}{incasso.metodo ? ` · ${incasso.metodo === 'STRIPE' ? 'carta' : incasso.metodo.toLowerCase()}` : ''} · {dataOra(incasso.data)}
          </p>
        )}
      </div>
    );
  }
  if (incasso.stato === 'BONIFICO_DA_VERIFICARE') {
    return (
      <div>
        <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-warn text-warn-text">Bonifico dichiarato da verificare</span>
        <p className="text-xs text-stone mt-1">dichiarato il {dataOra(incasso.data)}</p>
      </div>
    );
  }
  return (
    <div>
      <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-paper text-stone whitespace-nowrap">Nessun incasso registrato</span>
      {incasso.verificare_accredito && (
        <p className="text-xs font-medium text-danger-text mt-1">Verificare accredito in banca</p>
      )}
    </div>
  );
}

export default function CodaRiacquisti() {
  const [searchParams, setSearchParams] = useSearchParams();
  const utente = useMemo(() => {
    try {
      return JSON.parse(localStorage.getItem('nsm_user') ?? 'null') as { id: string } | null;
    } catch {
      return null;
    }
  }, []);

  const filtro = (k: string) => searchParams.get(k) ?? '';
  const [clienteInput, setClienteInput] = useState(filtro('cliente'));
  const [contrattoInput, setContrattoInput] = useState(filtro('contratto_grenke'));
  const [data, setData] = useState<Risposta | null>(null);
  const [loading, setLoading] = useState(true);
  const [errore, setErrore] = useState<string | null>(null);

  // I filtri vivono nell'indirizzo: tornando dalla scheda la coda e' come la si era lasciata
  const qs = useMemo(() => {
    const p = new URLSearchParams();
    for (const k of ['incasso', 'esito_richiesta', 'termine', 'stato', 'cliente', 'contratto_grenke', 'sortBy', 'sortOrder', 'page']) {
      const v = searchParams.get(k);
      if (v) p.set(k, v);
    }
    return p.toString();
  }, [searchParams]);

  const imposta = useCallback((valori: Record<string, string>) => {
    const p = new URLSearchParams(searchParams);
    for (const [k, v] of Object.entries(valori)) {
      if (v) p.set(k, v); else p.delete(k);
    }
    if (!('page' in valori)) p.delete('page');
    p.set('vista', 'riacquisti');
    setSearchParams(p, { replace: true });
  }, [searchParams, setSearchParams]);

  useEffect(() => {
    if (!utente) return;
    let annullato = false;
    setLoading(true);
    setErrore(null);
    fetch(`/api/backoffice/pratiche-riacquisti?${qs}`, { credentials: 'include', headers: { 'x-user-id': utente.id } })
      .then(async r => {
        const body = await r.json().catch(() => null);
        if (!r.ok) throw new Error(body?.error ?? `Errore ${r.status}`);
        if (!annullato) setData(body as Risposta);
      })
      .catch(e => { if (!annullato) { setErrore(e instanceof Error ? e.message : String(e)); setData(null); } })
      .finally(() => { if (!annullato) setLoading(false); });
    return () => { annullato = true; };
  }, [qs, utente]);

  // La scheda pratica usa questo indirizzo per «Torna alla lista»
  const daQui = `/backoffice/pratiche?${new URLSearchParams({ vista: 'riacquisti', ...Object.fromEntries(new URLSearchParams(qs)) }).toString()}`;
  const pagina = data ? data.page : 1;
  const pagine = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const ordina = (campo: string) => {
    const stesso = filtro('sortBy') === campo || (!filtro('sortBy') && campo === 'termine');
    imposta({ sortBy: campo, sortOrder: stesso && filtro('sortOrder') !== 'desc' ? 'desc' : 'asc' });
  };
  const thOrdinabile = (campo: string, testo: string, destra = false) => (
    <th className={`px-4 py-3 font-medium text-stone whitespace-nowrap ${destra ? 'text-right' : ''}`}>
      <button type="button" onClick={() => ordina(campo)} className="hover:text-graphite">{testo}</button>
    </th>
  );

  return (
    <div className="space-y-4">
      <p className="text-sm text-stone">
        Riacquisti da incassare e gia' pagati. Per registrare il pagamento, concedere una deroga al termine o
        riemettere il link apri la scheda della pratica: le azioni sono li', riservate a Backoffice interno e Admin.
      </p>

      {/* Stato dell'incasso: i conteggi tengono conto degli altri filtri */}
      <div className="flex flex-wrap gap-2">
        {FILTRI_INCASSO.map(f => {
          const attivo = filtro('incasso') === f.value;
          const n = f.value ? data?.conteggi[f.value] : undefined;
          const allarme = f.value === 'VERIFICARE_ACCREDITO' && (n ?? 0) > 0;
          return (
            <button
              key={f.value}
              type="button"
              onClick={() => imposta({ incasso: f.value })}
              className={`px-3 py-1.5 rounded-full text-sm border ${
                attivo ? 'bg-graphite text-white border-graphite'
                  : allarme ? 'bg-danger text-danger-text border-danger-text/30'
                  : 'bg-white text-graphite border-border hover:bg-paper'
              }`}
            >
              {f.label}{n != null ? ` (${n})` : ''}
            </button>
          );
        })}
      </div>

      <div className="bg-white rounded-xl border border-border p-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <div>
            <label className="block text-xs font-medium text-stone mb-1">Cliente</label>
            <input
              type="text" value={clienteInput} placeholder="Nome o parte del nome"
              onChange={e => setClienteInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') imposta({ cliente: clienteInput.trim(), contratto_grenke: contrattoInput.trim() }); }}
              className="w-full rounded-lg border border-border px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-stone mb-1">Contratto Grenke</label>
            <input
              type="text" value={contrattoInput} placeholder="Numero o parte del numero"
              onChange={e => setContrattoInput(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') imposta({ cliente: clienteInput.trim(), contratto_grenke: contrattoInput.trim() }); }}
              className="w-full rounded-lg border border-border px-3 py-2 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-stone mb-1">Ultima richiesta di pagamento</label>
            <select value={filtro('esito_richiesta')} onChange={e => imposta({ esito_richiesta: e.target.value })}
              className="w-full rounded-lg border border-border px-3 py-2 text-sm">
              {ESITI.map(x => <option key={x.value} value={x.value}>{x.label}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-stone mb-1">Termine di pagamento</label>
            <select value={filtro('termine')} onChange={e => imposta({ termine: e.target.value })}
              className="w-full rounded-lg border border-border px-3 py-2 text-sm">
              <option value="">Tutti</option>
              <option value="APERTO">Aperto</option>
              <option value="SCADUTO">Scaduto</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-stone mb-1">Stato</label>
            <select value={filtro('stato')} onChange={e => imposta({ stato: e.target.value })}
              className="w-full rounded-lg border border-border px-3 py-2 text-sm">
              <option value="">Tutti gli stati della coda</option>
              {STATI_CODA.map(x => <option key={x.value} value={x.value}>{x.label}</option>)}
            </select>
          </div>
        </div>
        <div className="flex gap-2 mt-3">
          <button type="button" onClick={() => imposta({ cliente: clienteInput.trim(), contratto_grenke: contrattoInput.trim() })}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-flex text-white text-sm font-medium">
            <Search className="w-4 h-4" /> Filtra
          </button>
          <button type="button"
            onClick={() => { setClienteInput(''); setContrattoInput(''); setSearchParams(new URLSearchParams({ vista: 'riacquisti' }), { replace: true }); }}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg border border-border text-sm">
            <RotateCcw className="w-4 h-4" /> Azzera
          </button>
        </div>
      </div>

      {loading ? (
        <div className="flex justify-center py-12"><Loader2 className="w-6 h-6 animate-spin text-stone" /></div>
      ) : errore ? (
        <p className="text-sm text-danger-text">{errore}</p>
      ) : !data || data.items.length === 0 ? (
        <p className="text-sm text-stone py-8 text-center">Nessuna pratica con questi filtri.</p>
      ) : (
        <div className="bg-white rounded-xl border border-border overflow-x-auto">
          <p className="px-4 pt-3 text-sm text-stone">
            {data.total} {data.total === 1 ? 'pratica' : 'pratiche'} · importo atteso {euro(data.importo_atteso_totale)} IVA inclusa
          </p>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left border-b border-border">
                {thOrdinabile('contratto_nsm', 'Pratica')}
                <th className="px-4 py-3 font-medium text-stone">Cliente</th>
                <th className="px-4 py-3 font-medium text-stone">Stato</th>
                {thOrdinabile('importo', 'Importo atteso (IVA incl.)', true)}
                {thOrdinabile('termine', 'Termine di pagamento')}
                <th className="px-4 py-3 font-medium text-stone">Ultima richiesta</th>
                <th className="px-4 py-3 font-medium text-stone">Incasso</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody>
              {data.items.map(r => (
                <tr key={r.id} className={`border-b border-border last:border-b-0 ${r.incasso.verificare_accredito ? 'bg-danger/20' : ''}`}>
                  <td className="px-4 py-3">
                    <Link to={`/backoffice/pratiche/${r.id}`} state={{ lista: daQui }} className="font-mono text-flex hover:underline whitespace-nowrap">{r.contratto_nsm}</Link>
                    <p className="text-xs text-stone font-mono whitespace-nowrap">{r.contratto_grenke}</p>
                  </td>
                  <td className="px-4 py-3 text-graphite">{r.cliente}</td>
                  <td className="px-4 py-3 text-stone">{statoLabel(r.stato)}</td>
                  <td className="px-4 py-3 text-right">
                    <span className="font-medium text-graphite">{euro(r.importo_atteso.totale)}</span>
                    <p className="text-xs text-stone">
                      netto {euro(r.importo_atteso.netto)}
                      {r.importo_atteso.sconto_nuovo_noleggio ? ' · sconto nuovo noleggio' : ''}
                      {r.importo_atteso.prezzo_concordato ? ' · prezzo concordato' : ''}
                    </p>
                  </td>
                  <td className="px-4 py-3">
                    {r.termine_pagamento ? (
                      <>
                        <span className={r.termine_pagamento.scaduto ? 'text-danger-text font-medium' : 'text-graphite'}>
                          {giorno(r.termine_pagamento.ultimo_giorno)}
                        </span>
                        <p className="text-xs text-stone">
                          {r.termine_pagamento.scaduto ? 'scaduto' : 'aperto'}
                          {r.termine_pagamento.deroga ? ' · deroga del backoffice' : ''}
                        </p>
                      </>
                    ) : '—'}
                  </td>
                  <td className="px-4 py-3">
                    {r.ultima_richiesta ? (
                      <>
                        <BadgeEsito esito={r.ultima_richiesta.esito} />
                        <p className="text-xs text-stone mt-1">
                          {r.ultima_richiesta.tipo === 'PROMEMORIA' ? 'promemoria' : 'invito'} · {dataOra(r.ultima_richiesta.data)}
                        </p>
                      </>
                    ) : <span className="text-xs text-stone">Nessuna richiesta</span>}
                  </td>
                  <td className="px-4 py-3"><CellaIncasso incasso={r.incasso} /></td>
                  <td className="px-4 py-3">
                    <Link to={`/backoffice/pratiche/${r.id}`} state={{ lista: daQui }} className="inline-flex items-center gap-1 text-xs text-flex hover:underline whitespace-nowrap">
                      Apri scheda <ExternalLink className="w-3.5 h-3.5" />
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {pagine > 1 && (
            <div className="flex items-center justify-between px-4 py-3 text-sm text-stone">
              <span>Pagina {pagina} di {pagine}</span>
              <div className="flex gap-2">
                <button type="button" disabled={pagina <= 1} onClick={() => imposta({ page: String(pagina - 1) })}
                  className="px-3 py-1 rounded border border-border disabled:opacity-40">Precedente</button>
                <button type="button" disabled={pagina >= pagine} onClick={() => imposta({ page: String(pagina + 1) })}
                  className="px-3 py-1 rounded border border-border disabled:opacity-40">Successiva</button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
