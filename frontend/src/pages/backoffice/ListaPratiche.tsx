import { useState, useEffect, useCallback, useMemo } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import CodaRiacquisti from './CodaRiacquisti';
import { format } from 'date-fns';
import { it } from 'date-fns/locale';
import {
  Loader2,
  Eye,
  ChevronUp,
  ChevronDown,
  ChevronsUpDown,
  Download,
  RotateCcw,
  Search,
  FileText,
  Send,
  Trash2,
} from 'lucide-react';

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

interface Utente {
  id: string;
  nome: string;
  cognome: string;
  email: string;
  ruolo: string;
}

interface Agente {
  id: string;
  nome: string;
  cognome: string;
  email: string;
  ruolo: string;
}

interface PraticaItem {
  id: string;
  contratto_nsm: string;
  contratto_grenke: string;
  cliente: string;
  data_scadenza: string | null;
  stato: string;
  agente: string;
  pricing_grenke: number | null;
  pricing_riacquisto: number | null;
  decisione: string | null;
  giorni_a_scadenza: number | null;
  origine: string | null;
  agenzia: string | null;
  ha_note: boolean;
  note_anteprima: string | null;
}

interface PaginatedResponse {
  items: PraticaItem[];
  total: number;
  page: number;
  pageSize: number;
}

/* ------------------------------------------------------------------ */
/*  Constants                                                          */
/* ------------------------------------------------------------------ */

const STATI = [
  { value: 'LISTA_RICEVUTA', label: 'Lista ricevuta' },
  { value: 'COMUNICAZIONE_INVIATA', label: 'Comunicazione inviata' },
  { value: 'IN_ATTESA_DECISIONE', label: 'In attesa decisione' },
  { value: 'DECISIONE_RINNOVO', label: 'Decisione rinnovo' },
  { value: 'DECISIONE_RIACQUISTO', label: 'Decisione riacquisto' },
  { value: 'DECISIONE_CONTATTO', label: 'Decisione contatto' },
  { value: 'DECISIONE_RESTITUZIONE', label: 'Decisione restituzione' },
  { value: 'RIACQUISTO_IN_ATTESA_CHIAMATA', label: 'Riacquisto in attesa chiamata' },
  { value: 'RIACQUISTO_PAGATO', label: 'Riacquisto pagato' },
  { value: 'SILENZIO_PERDITA_DEFINITIVA', label: 'Silenzio / Perdita definitiva' },
] as const;

// Le origini si leggono dal DB, non si elencano qui: `origine` riporta il
// "broker name" del file Grenke, che sui dati veri e' "Italiaonline S.p.A" e
// non il codice "IOL". Con l'elenco cablato il filtro non selezionava nulla,
// senza dare errore.

const DECISIONI = [
  { value: 'RINNOVO', label: 'Rinnovo' },
  { value: 'RIACQUISTO', label: 'Riacquisto' },
  { value: 'CONTATTO', label: 'Contatto' },
  { value: 'RESTITUZIONE', label: 'Restituzione' },
] as const;

const STATO_BADGE_COLORS: Record<string, string> = {
  LISTA_RICEVUTA: 'bg-paper text-stone',
  COMUNICAZIONE_INVIATA: 'bg-flex-light text-flex-dark',
  IN_ATTESA_DECISIONE: 'bg-warn text-warn-text',
  DECISIONE_RINNOVO: 'bg-ok text-ok-text',
  DECISIONE_RIACQUISTO: 'bg-ok text-ok-text',
  DECISIONE_CONTATTO: 'bg-flex-light text-flex-dark',
  DECISIONE_RESTITUZIONE: 'bg-warn text-warn-text',
  RIACQUISTO_IN_ATTESA_CHIAMATA: 'bg-outlier text-outlier-text',
  RIACQUISTO_PAGATO: 'bg-ok text-ok-text',
  SILENZIO_PERDITA_DEFINITIVA: 'bg-danger text-danger-text',
};

const SORTABLE_COLUMNS: Record<string, string> = {
  contratto_nsm: 'contratto_nsm_id',
  data_scadenza: 'data_scadenza',
  stato: 'stato',
};

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function getUtente(): Utente {
  const raw = localStorage.getItem('nsm_user');
  if (!raw) throw new Error('Utente non autenticato');
  return JSON.parse(raw) as Utente;
}

function statoLabel(stato: string): string {
  return STATI.find((s) => s.value === stato)?.label ?? stato;
}

function formatDate(dateStr: string | null | undefined): string {
  if (!dateStr) return '—';
  try {
    return format(new Date(dateStr), 'dd/MM/yyyy', { locale: it });
  } catch {
    return '—';
  }
}

function formatCurrency(value: number | null | undefined): string {
  if (value == null) return '—';
  return `€ ${Number(value).toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/* ------------------------------------------------------------------ */
/*  Component                                                          */
/* ------------------------------------------------------------------ */

/** Ruoli che vedono la coda riacquisti: gli stessi che il backend ammette. */
const RUOLI_CODA_RIACQUISTI = ['BACKOFFICE_INTERNO', 'ADMIN'];

/**
 * Due viste della lista: tutte le pratiche e la coda amministrativa dei
 * riacquisti (Sprint 2B). La vista sta nell'indirizzo (?vista=riacquisti),
 * cosi' tornando dalla scheda pratica si ritrova quella di prima.
 *
 * La coda e' riservata a Backoffice interno e Admin: agli altri ruoli la
 * scheda non compare e l'indirizzo diretto mostra la lista normale (il
 * controllo vero e' sul server, che risponde 403).
 */
export default function ListaPratiche() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [ruolo] = useState(() => {
    try {
      return getUtente().ruolo;
    } catch {
      return '';
    }
  });
  const autorizzato = RUOLI_CODA_RIACQUISTI.includes(ruolo);
  const chiesta = searchParams.get('vista') === 'riacquisti';
  // La lista normale riscrive subito l'indirizzo con i suoi filtri (via
  // ?vista): l'avviso si decide al primo caricamento, non sparisce con lui.
  const [codaNegata] = useState(() => chiesta && !autorizzato);
  const coda = chiesta && autorizzato;
  const scheda = (attiva: boolean) =>
    `px-4 py-2 text-sm font-medium border-b-2 -mb-px ${attiva ? 'border-flex text-graphite' : 'border-transparent text-stone hover:text-graphite'}`;
  if (!autorizzato) {
    return (
      <div className="space-y-4">
        {codaNegata && (
          <p className="text-sm rounded-lg border border-border bg-paper px-4 py-3 text-stone">
            La coda riacquisti è riservata a Backoffice interno e Admin. Qui sotto trovi la lista delle pratiche.
          </p>
        )}
        <ListaTutte />
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <nav className="flex gap-1 border-b border-border" aria-label="Viste della lista">
        <button type="button" className={scheda(!coda)} onClick={() => setSearchParams(new URLSearchParams())}>
          Tutte le pratiche
        </button>
        <button type="button" className={scheda(coda)} onClick={() => setSearchParams(new URLSearchParams({ vista: 'riacquisti' }))}>
          Coda riacquisti
        </button>
      </nav>
      {coda ? (
        <div className="space-y-4">
          <div>
            <h1 className="text-2xl font-bold text-graphite">Coda riacquisti</h1>
            <p className="text-sm text-stone mt-1">Importi attesi, termini di pagamento e incassi</p>
          </div>
          <CodaRiacquisti />
        </div>
      ) : (
        <ListaTutte />
      )}
    </div>
  );
}

function ListaTutte() {
  const [searchParams, setSearchParams] = useSearchParams();

  /* --- Auth --- */
  const utente = useMemo(() => {
    try {
      return getUtente();
    } catch {
      return null;
    }
  }, []);

  /* --- Filter state --- */
  const [stato, setStato] = useState(searchParams.get('stato') ?? '');
  const [agenteId, setAgenteId] = useState(searchParams.get('agente_id') ?? '');
  const [dataScadenzaFrom, setDataScadenzaFrom] = useState(searchParams.get('data_scadenza_from') ?? '');
  const [dataScadenzaTo, setDataScadenzaTo] = useState(searchParams.get('data_scadenza_to') ?? '');
  const [origine, setOrigine] = useState(searchParams.get('origine') ?? '');
  const [agenzia, setAgenzia] = useState(searchParams.get('agenzia') ?? '');
  // Il nome cliente si applica a invio o col pulsante Filtra, non a ogni tasto
  // premuto: altrimenti la lista si ricarica sei volte mentre si scrive.
  const [cliente, setCliente] = useState(searchParams.get('cliente') ?? '');
  const [clienteInput, setClienteInput] = useState(searchParams.get('cliente') ?? '');
  const [contratto, setContratto] = useState(searchParams.get('contratto_grenke') ?? '');
  const [contrattoInput, setContrattoInput] = useState(searchParams.get('contratto_grenke') ?? '');
  const [decisione, setDecisione] = useState(searchParams.get('decisione') ?? '');
  const [rischioSilenzio, setRischioSilenzio] = useState(searchParams.get('rischio_silenzio') === 'true');
  const [daIncassare, setDaIncassare] = useState(searchParams.get('da_incassare') === 'true');
  // Termine della scelta da verificare (Sprint 1A): arriva dalla dashboard
  const [termineDaVerificare, setTermineDaVerificare] = useState(searchParams.get('termine_da_verificare') === 'true');
  const [nuovoNoleggioDaVerificare, setNuovoNoleggioDaVerificare] = useState(searchParams.get('nuovo_noleggio_da_verificare') === 'true');

  /* --- Table state --- */
  const [sortBy, setSortBy] = useState(searchParams.get('sortBy') ?? 'updated_at');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>(
    (searchParams.get('sortOrder') as 'asc' | 'desc') ?? 'desc',
  );
  const [page, setPage] = useState(Number(searchParams.get('page') ?? '1'));
  const pageSize = 20;

  /* --- Data state --- */
  const [data, setData] = useState<PaginatedResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [origini, setOrigini] = useState<string[]>([]);
  const [agenzie, setAgenzie] = useState<string[]>([]);
  const [agenti, setAgenti] = useState<Agente[]>([]);
  const [exporting, setExporting] = useState(false);
  const [sendingBatch, setSendingBatch] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // id -> stato. Non un Set: le azioni di gruppo devono sapere in che stato
  // sono anche le pratiche selezionate su pagine non visibili.
  const [selected, setSelected] = useState<Map<string, string>>(new Map());
  // true quando la selezione copre l'intero filtro e non la sola pagina
  const [selezioneEstesa, setSelezioneEstesa] = useState(false);
  const [caricandoIds, setCaricandoIds] = useState(false);
  const [batchResult, setBatchResult] = useState<{ message: string; type: 'success' | 'error' } | null>(null);

  /* --- Build query string (shared between list + export) --- */
  const buildQueryString = useCallback(
    (includePageInfo: boolean) => {
      const params = new URLSearchParams();
      if (includePageInfo) {
        params.set('page', String(page));
        params.set('pageSize', String(pageSize));
        params.set('sortBy', sortBy);
        params.set('sortOrder', sortOrder);
      }
      if (stato) params.set('stato', stato);
      if (agenteId) params.set('agente_id', agenteId);
      if (dataScadenzaFrom) params.set('data_scadenza_from', dataScadenzaFrom);
      if (dataScadenzaTo) params.set('data_scadenza_to', dataScadenzaTo);
      if (origine) params.set('origine', origine);
      if (agenzia) params.set('agenzia', agenzia);
      if (cliente.trim()) params.set('cliente', cliente.trim());
      if (contratto.trim()) params.set('contratto_grenke', contratto.trim());
      if (decisione) params.set('decisione', decisione);
      if (rischioSilenzio) params.set('rischio_silenzio', 'true');
      if (daIncassare) params.set('da_incassare', 'true');
      if (termineDaVerificare) params.set('termine_da_verificare', 'true');
      if (nuovoNoleggioDaVerificare) params.set('nuovo_noleggio_da_verificare', 'true');
      return params.toString();
    },
    [stato, agenteId, dataScadenzaFrom, dataScadenzaTo, origine, agenzia, cliente, contratto, decisione, rischioSilenzio, daIncassare, termineDaVerificare, nuovoNoleggioDaVerificare, page, sortBy, sortOrder],
  );

  /* --- Fetch pratiche --- */
  const fetchPratiche = useCallback(async () => {
    if (!utente) return;
    setLoading(true);
    try {
      const qs = buildQueryString(true);
      const res = await fetch(`/api/backoffice/pratiche-avanzate?${qs}`, {
        credentials: 'include',
        headers: { 'x-user-id': utente.id },
      });
      if (!res.ok) throw new Error(`Errore ${res.status}`);
      const json: PaginatedResponse = await res.json();
      setData(json);
    } catch (err) {
      console.error('Errore caricamento pratiche:', err);
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [utente, buildQueryString]);

  /* --- Fetch agenti --- */
  // Origini realmente presenti a DB: il menu del filtro deve corrispondere ai
  // valori salvati, altrimenti seleziona il nulla senza dirlo.
  useEffect(() => {
    if (!utente) return;
    (async () => {
      try {
        const res = await fetch('/api/backoffice/origini', {
          credentials: 'include',
          headers: { 'x-user-id': utente.id },
        });
        if (res.ok) setOrigini(await res.json());
      } catch {
        /* silent: il filtro resta vuoto, la lista funziona lo stesso */
      }
      try {
        const res = await fetch('/api/backoffice/agenzie-pratiche', {
          credentials: 'include',
          headers: { 'x-user-id': utente.id },
        });
        if (res.ok) setAgenzie(await res.json());
      } catch {
        /* idem: meglio un filtro vuoto che una lista che non si carica */
      }
    })();
  }, [utente]);

  useEffect(() => {
    if (!utente) return;
    (async () => {
      try {
        const res = await fetch('/api/backoffice/agenti', {
          credentials: 'include',
          headers: { 'x-user-id': utente.id },
        });
        if (res.ok) {
          const json: Agente[] = await res.json();
          setAgenti(json);
        }
      } catch {
        /* silent */
      }
    })();
  }, [utente]);

  /* --- Load data on mount + when deps change --- */
  useEffect(() => {
    fetchPratiche();
  }, [fetchPratiche]);

  /* --- Sync filters to URL --- */
  useEffect(() => {
    const params = new URLSearchParams();
    if (stato) params.set('stato', stato);
    if (agenteId) params.set('agente_id', agenteId);
    if (dataScadenzaFrom) params.set('data_scadenza_from', dataScadenzaFrom);
    if (dataScadenzaTo) params.set('data_scadenza_to', dataScadenzaTo);
    if (origine) params.set('origine', origine);
    if (agenzia) params.set('agenzia', agenzia);
    if (cliente.trim()) params.set('cliente', cliente.trim());
    if (contratto.trim()) params.set('contratto_grenke', contratto.trim());
    if (decisione) params.set('decisione', decisione);
    if (rischioSilenzio) params.set('rischio_silenzio', 'true');
    if (daIncassare) params.set('da_incassare', 'true');
    if (termineDaVerificare) params.set('termine_da_verificare', 'true');
    if (nuovoNoleggioDaVerificare) params.set('nuovo_noleggio_da_verificare', 'true');
    if (page > 1) params.set('page', String(page));
    if (sortBy !== 'updated_at') params.set('sortBy', sortBy);
    if (sortOrder !== 'desc') params.set('sortOrder', sortOrder);
    setSearchParams(params, { replace: true });
  }, [stato, agenteId, dataScadenzaFrom, dataScadenzaTo, origine, agenzia, cliente, contratto, decisione, rischioSilenzio, daIncassare, termineDaVerificare, nuovoNoleggioDaVerificare, page, sortBy, sortOrder, setSearchParams]);

  /* --- Handlers --- */
  function handleFilter() {
    setCliente(clienteInput);
    setContratto(contrattoInput);
    setPage(1);
  }

  function handleReset() {
    setStato('');
    setAgenteId('');
    setDataScadenzaFrom('');
    setDataScadenzaTo('');
    setOrigine('');
    setAgenzia('');
    setCliente('');
    setClienteInput('');
    setContratto('');
    setContrattoInput('');
    setDecisione('');
    setRischioSilenzio(false);
    setDaIncassare(false);
    setTermineDaVerificare(false);
    setNuovoNoleggioDaVerificare(false);
    setSortBy('updated_at');
    setSortOrder('desc');
    setPage(1);
  }

  function handleSort(columnKey: string) {
    const apiField = SORTABLE_COLUMNS[columnKey];
    if (!apiField) return;
    if (sortBy === apiField) {
      setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(apiField);
      setSortOrder('asc');
    }
    setPage(1);
  }

  async function handleExportCsv() {
    if (!utente) return;
    setExporting(true);
    try {
      const qs = buildQueryString(false);
      const res = await fetch(`/api/backoffice/pratiche-avanzate/export-csv?${qs}`, {
        credentials: 'include',
        headers: { 'x-user-id': utente.id },
      });
      if (!res.ok) throw new Error(`Errore ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pratiche_${format(new Date(), 'yyyy-MM-dd')}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Errore export CSV:', err);
    } finally {
      setExporting(false);
    }
  }

  async function handleInviaComunicazioneBatch() {
    if (!utente) return;
    const idsSelezionati = Array.from(selected.keys());
    const inviabili = Array.from(selected.values()).filter(st => st === 'LISTA_RICEVUTA').length;
    if (idsSelezionati.length === 0) {
      setBatchResult({ message: 'Nessuna pratica selezionata', type: 'error' });
      return;
    }
    if (inviabili === 0) {
      setBatchResult({ message: 'Nessuna delle pratiche selezionate è in stato "Lista ricevuta"', type: 'error' });
      return;
    }
    if (!confirm(`Inviare la comunicazione iniziale alle ${inviabili} pratiche selezionate in stato "Lista ricevuta"?`)) return;

    setSendingBatch(true);
    setBatchResult(null);
    try {
      const res = await fetch('/api/backoffice/pratiche/invia-comunicazione-batch', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'x-user-id': utente.id },
        body: JSON.stringify({ ids: idsSelezionati }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Errore invio');
      setBatchResult({ message: body.message, type: 'success' });
      fetchPratiche(); // ricarica la lista
    } catch (err: any) {
      setBatchResult({ message: err.message, type: 'error' });
    } finally {
      setSendingBatch(false);
    }
  }

  async function handleEliminaSelezionate() {
    if (!utente) return;
    const idsSelezionati = Array.from(selected.keys());
    if (idsSelezionati.length === 0) {
      setBatchResult({ message: 'Nessuna pratica selezionata', type: 'error' });
      return;
    }
    if (!confirm(
      `ATTENZIONE — Eliminazione definitiva\n\n` +
      `Verranno eliminate ${idsSelezionati.length} pratiche selezionate con tutto il loro storico ` +
      `(comunicazioni, decisioni, audit). Le pratiche con pagamento completato NON verranno toccate.\n\n` +
      `L'operazione non è reversibile. Procedere?`,
    )) return;

    setDeleting(true);
    setBatchResult(null);
    try {
      const res = await fetch('/api/backoffice/pratiche/elimina', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'x-user-id': utente.id },
        body: JSON.stringify({ ids: idsSelezionati }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Errore eliminazione');
      const msgBloccate = body.bloccate?.length
        ? ` — ${body.bloccate.length} non eliminate (pagamento completato): ${body.bloccate.map((b: any) => b.contratto_nsm).join(', ')}`
        : '';
      setBatchResult({ message: `${body.eliminate} pratiche eliminate${msgBloccate}`, type: body.bloccate?.length ? 'error' : 'success' });
      fetchPratiche();
    } catch (err: any) {
      setBatchResult({ message: err.message, type: 'error' });
    } finally {
      setDeleting(false);
    }
  }

  // Nessuna pratica selezionata di default: da questa lista partono invii ai
  // clienti ed eliminazioni, e trovarsi tutto gia' spuntato invita a premere
  // senza guardare. Si sceglie con le caselle, o con "Seleziona tutte".
  // Una selezione estesa all'intero filtro non viene toccata, altrimenti si
  // perderebbe al primo cambio pagina o riordino.
  useEffect(() => {
    if (selezioneEstesa) return;
    setSelected(new Map());
  }, [data, selezioneEstesa]);

  // Cambiare filtro cambia l'insieme: una selezione "tutte" non vale piu'.
  useEffect(() => {
    setSelezioneEstesa(false);
  }, [stato, agenteId, dataScadenzaFrom, dataScadenzaTo, origine, agenzia, cliente, contratto, decisione, rischioSilenzio, daIncassare, termineDaVerificare, nuovoNoleggioDaVerificare]);

  /** Estende la selezione a tutte le pratiche del filtro, non solo alla pagina. */
  async function selezionaTutteDelFiltro() {
    if (!utente) return;
    setCaricandoIds(true);
    try {
      const res = await fetch(`/api/backoffice/pratiche-avanzate/ids?${buildQueryString(false)}`, {
        credentials: 'include',
        headers: { 'x-user-id': utente.id },
      });
      if (!res.ok) throw new Error('Errore nel caricamento');
      const body: { ids: Array<{ id: string; stato: string }> } = await res.json();
      setSelected(new Map(body.ids.map(r => [r.id, r.stato])));
      setSelezioneEstesa(true);
    } catch {
      setBatchResult({ message: 'Non sono riuscito a selezionare tutte le pratiche del filtro', type: 'error' });
    } finally {
      setCaricandoIds(false);
    }
  }

  /* --- Derived --- */
  const totalPages = data ? Math.max(1, Math.ceil(data.total / pageSize)) : 1;
  const items = data?.items ?? [];

  /* --- Sort icon helper --- */
  function SortIcon({ columnKey }: { columnKey: string }) {
    const apiField = SORTABLE_COLUMNS[columnKey];
    if (sortBy !== apiField) return <ChevronsUpDown className="w-3.5 h-3.5 text-stone" />;
    return sortOrder === 'asc' ? (
      <ChevronUp className="w-3.5 h-3.5 text-graphite" />
    ) : (
      <ChevronDown className="w-3.5 h-3.5 text-graphite" />
    );
  }

  /* ---------------------------------------------------------------- */
  /*  Render                                                           */
  /* ---------------------------------------------------------------- */

  return (
    <div className="space-y-6">
      {/* Title */}
      <div>
        <h1 className="text-2xl font-bold text-graphite">Lista pratiche</h1>
        <p className="text-sm text-stone mt-1">Gestione contratti end-of-lease</p>
      </div>

      {/* ---- Filter bar ---- */}
      <div className="bg-white rounded-xl border border-border p-4 space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {/* Cliente: si applica a invio o col pulsante Filtra */}
          <div>
            <label className="block text-xs font-medium text-stone mb-1">Cliente</label>
            <input
              type="text"
              value={clienteInput}
              onChange={(e) => setClienteInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleFilter(); }}
              placeholder="Nome o parte del nome"
              className="w-full rounded-lg border border-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30 focus:border-flex"
            />
          </div>

          {/* Contratto Grenke: spesso e' il numero che il cliente legge al
              telefono, quindi la ricerca e' parziale come quella per nome. */}
          <div>
            <label className="block text-xs font-medium text-stone mb-1">Contratto Grenke</label>
            <input
              type="text"
              value={contrattoInput}
              onChange={(e) => setContrattoInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleFilter(); }}
              placeholder="Numero o parte del numero"
              className="w-full rounded-lg border border-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30 focus:border-flex"
            />
          </div>

          {/* Stato */}
          <div>
            <label className="block text-xs font-medium text-stone mb-1">Stato</label>
            <select
              value={stato}
              onChange={(e) => setStato(e.target.value)}
              className="w-full rounded-lg border border-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30 focus:border-flex"
            >
              <option value="">Tutti gli stati</option>
              {STATI.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
          </div>

          {/* Agente */}
          <div>
            <label className="block text-xs font-medium text-stone mb-1">Agente</label>
            <select
              value={agenteId}
              onChange={(e) => setAgenteId(e.target.value)}
              className="w-full rounded-lg border border-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30 focus:border-flex"
            >
              <option value="">Tutti gli agenti</option>
              {agenti.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.nome} {a.cognome}
                </option>
              ))}
            </select>
          </div>

          {/* Scadenza da */}
          <div>
            <label className="block text-xs font-medium text-stone mb-1">Scadenza da</label>
            <input
              type="date"
              value={dataScadenzaFrom}
              onChange={(e) => setDataScadenzaFrom(e.target.value)}
              className="w-full rounded-lg border border-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30 focus:border-flex"
            />
          </div>

          {/* Scadenza a */}
          <div>
            <label className="block text-xs font-medium text-stone mb-1">Scadenza a</label>
            <input
              type="date"
              value={dataScadenzaTo}
              onChange={(e) => setDataScadenzaTo(e.target.value)}
              className="w-full rounded-lg border border-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30 focus:border-flex"
            />
          </div>

          {/* Agenzia: l'elenco viene dalle pratiche, non dall'anagrafica, cosi'
              non si puo' scegliere un valore che non seleziona nulla. */}
          <div>
            <label className="block text-xs font-medium text-stone mb-1">Agenzia</label>
            <select
              value={agenzia}
              onChange={(e) => setAgenzia(e.target.value)}
              className="w-full rounded-lg border border-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30 focus:border-flex"
            >
              <option value="">Tutte le agenzie</option>
              {agenzie.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
          </div>

          {/* Origine */}
          <div>
            <label className="block text-xs font-medium text-stone mb-1">Origine</label>
            <select
              value={origine}
              onChange={(e) => setOrigine(e.target.value)}
              className="w-full rounded-lg border border-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30 focus:border-flex"
            >
              <option value="">Tutte le origini</option>
              {origini.map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          </div>

          {/* Decisione */}
          <div>
            <label className="block text-xs font-medium text-stone mb-1">Decisione</label>
            <select
              value={decisione}
              onChange={(e) => setDecisione(e.target.value)}
              className="w-full rounded-lg border border-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30 focus:border-flex"
            >
              <option value="">Tutte le decisioni</option>
              {DECISIONI.map((d) => (
                <option key={d.value} value={d.value}>
                  {d.label}
                </option>
              ))}
            </select>
          </div>

          {/* Rischio silenzio */}
          <div className="flex items-end pb-1">
            <label className="inline-flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={rischioSilenzio}
                onChange={(e) => setRischioSilenzio(e.target.checked)}
                className="w-4 h-4 rounded border-border text-flex focus:ring-flex/30"
              />
              <span className="text-sm text-graphite">Rischio silenzio</span>
            </label>
          </div>

          {/* Da incassare: gli stessi stati che la dashboard conta nel riquadro
              della scadenza Grenke, cosi' il collegamento da li' porta davvero
              a quelle pratiche. */}
          <div className="flex items-end pb-1">
            <label className="inline-flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={daIncassare}
                onChange={(e) => setDaIncassare(e.target.checked)}
                className="w-4 h-4 rounded border-border text-flex focus:ring-flex/30"
              />
              <span className="text-sm text-graphite">Da incassare</span>
            </label>
          </div>

          {/* Termine della scelta da verificare: pratiche storiche senza un
              giorno confermato, che lo scheduler non mette in silenzio. */}
          <div className="flex items-end pb-1">
            <label className="inline-flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={termineDaVerificare}
                onChange={(e) => setTermineDaVerificare(e.target.checked)}
                className="w-4 h-4 rounded border-border text-flex focus:ring-flex/30"
              />
              <span className="text-sm text-graphite">Termine da verificare</span>
            </label>
          </div>

          {/* Nuovo noleggio dichiarato, firma da verificare (Sprint 1E): le
              pratiche senza scelta non vanno in silenzio finche' resta cosi'. */}
          <div className="flex items-end pb-1">
            <label className="inline-flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={nuovoNoleggioDaVerificare}
                onChange={(e) => setNuovoNoleggioDaVerificare(e.target.checked)}
                className="w-4 h-4 rounded border-border text-flex focus:ring-flex/30"
              />
              <span className="text-sm text-graphite">Nuovo noleggio da verificare</span>
            </label>
          </div>
        </div>

        {/* Filter actions */}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <button
            onClick={handleFilter}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-flex rounded-lg hover:bg-flex-dark transition-colors"
          >
            <Search className="w-4 h-4" />
            Filtra
          </button>
          <button
            onClick={handleReset}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-graphite bg-white border border-border rounded-lg hover:bg-paper/60 transition-colors"
          >
            <RotateCcw className="w-4 h-4" />
            Reset
          </button>
          <div className="flex-1" />
          <button
            onClick={handleInviaComunicazioneBatch}
            disabled={sendingBatch}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-flex rounded-lg hover:bg-flex-dark disabled:opacity-50 transition-colors"
          >
            {sendingBatch ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            Invia comunicazione ({selected.size} sel.)
          </button>
          {utente && ['BACKOFFICE_INTERNO', 'ADMIN'].includes(utente.ruolo) && (
            <button
              onClick={handleEliminaSelezionate}
              disabled={deleting}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-red-700 bg-white border border-red-300 rounded-lg hover:bg-red-50 disabled:opacity-50 transition-colors"
            >
              {deleting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
              Elimina
            </button>
          )}
          <button
            onClick={handleExportCsv}
            disabled={exporting}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-graphite bg-white border border-border rounded-lg hover:bg-paper/60 disabled:opacity-50 transition-colors"
          >
            {exporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
            Esporta CSV
          </button>
        </div>

        {/* Selezione: dire a chiare lettere fin dove arriva. Senza questa riga
            l'invio si fermava alla pagina corrente e sembrava funzionare. */}
        {data && data.total > items.length && selected.size > 0 && (
          <div className="flex flex-wrap items-center gap-2 rounded-lg px-4 py-3 text-sm bg-amber-50 border border-amber-200 text-amber-900">
            {selezioneEstesa ? (
              <>
                <span>Selezionate tutte le <strong>{selected.size}</strong> pratiche del filtro, comprese quelle delle altre pagine.</span>
                <button
                  onClick={() => { setSelezioneEstesa(false); setSelected(new Map(items.map(p => [p.id, p.stato]))); }}
                  className="underline font-medium hover:opacity-80"
                >
                  Torna alla sola pagina
                </button>
              </>
            ) : (
              <>
                <span>Selezionate <strong>{selected.size}</strong> pratiche di questa pagina, su <strong>{data.total}</strong> che rispettano il filtro.</span>
                <button
                  onClick={selezionaTutteDelFiltro}
                  disabled={caricandoIds}
                  className="underline font-medium hover:opacity-80 disabled:opacity-50"
                >
                  {caricandoIds ? 'Carico…' : `Seleziona tutte le ${data.total}`}
                </button>
              </>
            )}
          </div>
        )}

        {/* Batch result banner */}
        {batchResult && (
          <div className={`flex items-center justify-between rounded-lg px-4 py-3 text-sm ${batchResult.type === 'success' ? 'bg-green-50 text-green-800 border border-green-200' : 'bg-red-50 text-red-800 border border-red-200'}`}>
            <span>{batchResult.message}</span>
            <button onClick={() => setBatchResult(null)} className="text-current opacity-60 hover:opacity-100 ml-3">&times;</button>
          </div>
        )}
      </div>

      {/* ---- Table ---- */}
      <div className="bg-white rounded-xl border border-border overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center py-24">
            <Loader2 className="w-8 h-8 animate-spin text-stone" />
          </div>
        ) : items.length === 0 ? (
          <div className="text-center py-24 text-stone">
            <FileText className="w-12 h-12 mx-auto mb-3 text-stone/40" />
            <p className="font-medium">Nessuna pratica trovata</p>
            <p className="text-sm mt-1">Prova a modificare i filtri di ricerca.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-paper border-b border-border text-left">
                  <th className="px-3 py-3 w-10">
                    <input
                      type="checkbox"
                      checked={items.length > 0 && items.every(p => selected.has(p.id))}
                      onChange={e => {
                        const next = new Map(selected);
                        if (e.target.checked) {
                          items.forEach(p => next.set(p.id, p.stato));
                        } else {
                          items.forEach(p => next.delete(p.id));
                          setSelezioneEstesa(false);
                        }
                        setSelected(next);
                      }}
                      className="w-4 h-4 accent-[#1a3a52] cursor-pointer"
                      title="Seleziona/deseleziona tutte"
                    />
                  </th>
                  <th className="px-3 py-3 font-medium text-stone text-center w-12">Azioni</th>
                  <ThSortable columnKey="contratto_nsm" label="Contr. NSM" onSort={handleSort}>
                    <SortIcon columnKey="contratto_nsm" />
                  </ThSortable>
                  <th className="px-4 py-3 font-medium text-stone whitespace-nowrap">Contr. Grenke</th>
                  <th className="px-4 py-3 font-medium text-stone">Cliente</th>
                  <th className="px-4 py-3 font-medium text-stone whitespace-nowrap">Origine</th>
                  <ThSortable columnKey="data_scadenza" label="Scadenza" onSort={handleSort}>
                    <SortIcon columnKey="data_scadenza" />
                  </ThSortable>
                  <ThSortable columnKey="stato" label="Stato" onSort={handleSort}>
                    <SortIcon columnKey="stato" />
                  </ThSortable>
                  <th className="px-4 py-3 font-medium text-stone text-right whitespace-nowrap">
                    Ns. costo
                  </th>
                  <th className="px-4 py-3 font-medium text-stone text-right whitespace-nowrap">
                    Riacquisto cliente
                  </th>
                  <th className="px-4 py-3 font-medium text-stone">Decisione</th>
                </tr>
              </thead>
              <tbody>
                {items.map((p, idx) => (
                  <tr
                    key={p.id}
                    className={`border-b last:border-b-0 hover:bg-paper/60 transition-colors ${idx % 2 === 1 ? 'bg-paper/30' : ''}`}
                  >
                    <td className="px-3 py-3">
                      <input
                        type="checkbox"
                        checked={selected.has(p.id)}
                        onChange={e => {
                          const next = new Map(selected);
                          if (e.target.checked) next.set(p.id, p.stato);
                          else { next.delete(p.id); setSelezioneEstesa(false); }
                          setSelected(next);
                        }}
                        className="w-4 h-4 accent-[#1a3a52] cursor-pointer"
                      />
                    </td>
                    <td className="px-3 py-3 text-center">
                      {/* Occhio giallo = qualcuno ha lasciato una nota. Il
                          testo compare passandoci sopra, cosi' non serve
                          aprire la pratica per sapere cosa c'e' scritto. */}
                      <Link
                        to={`/backoffice/pratiche/${p.id}`}
                        className={`inline-flex items-center justify-center w-8 h-8 rounded-lg transition-colors ${
                          p.ha_note
                            ? 'text-amber-500 hover:text-amber-600 hover:bg-amber-50'
                            : 'text-stone hover:text-graphite hover:bg-paper/60'
                        }`}
                        title={p.ha_note ? `Nota: ${p.note_anteprima}` : 'Dettaglio pratica'}
                      >
                        <Eye className="w-4 h-4" />
                      </Link>
                    </td>
                    <td className="px-4 py-3 font-mono text-xs whitespace-nowrap">{p.contratto_nsm}</td>
                    <td className="px-4 py-3 font-mono text-xs whitespace-nowrap">{p.contratto_grenke}</td>
                    <td className="px-4 py-3 font-medium max-w-[200px] truncate" title={p.cliente}>
                      {p.cliente}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap text-xs">{p.origine || '—'}</td>
                    <td className="px-4 py-3 font-mono text-xs whitespace-nowrap">{formatDate(p.data_scadenza)}</td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-block px-2.5 py-1 rounded-full text-xs font-medium whitespace-nowrap ${STATO_BADGE_COLORS[p.stato] ?? 'bg-paper text-stone'}`}
                      >
                        {statoLabel(p.stato)}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">{formatCurrency(p.pricing_grenke)}</td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">{formatCurrency(p.pricing_riacquisto)}</td>
                    <td className="px-4 py-3 whitespace-nowrap">{p.decisione || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ---- Pagination ---- */}
      {data && data.total > 0 && (
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3 text-sm text-stone">
          <p>
            {data.total} {data.total === 1 ? 'risultato' : 'risultati'} totali
          </p>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page <= 1}
              className="px-3 py-1.5 rounded-lg border border-border bg-white hover:bg-paper/60 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              Precedente
            </button>
            <span className="px-3 py-1.5">
              Pagina {page} di {totalPages}
            </span>
            <button
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              disabled={page >= totalPages}
              className="px-3 py-1.5 rounded-lg border border-border bg-white hover:bg-paper/60 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              Successiva
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Sortable table header                                              */
/* ------------------------------------------------------------------ */

function ThSortable({
  columnKey,
  label,
  onSort,
  children,
}: {
  columnKey: string;
  label: string;
  onSort: (key: string) => void;
  children: React.ReactNode;
}) {
  return (
    <th className="px-4 py-3 font-medium text-stone whitespace-nowrap">
      <button
        type="button"
        onClick={() => onSort(columnKey)}
        className="inline-flex items-center gap-1 hover:text-graphite transition-colors"
      >
        {label}
        {children}
      </button>
    </th>
  );
}
