import { useState, useEffect } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import confetti from 'canvas-confetti';
import { toast, Toaster } from 'sonner';
import { format } from 'date-fns';
import { it } from 'date-fns/locale';
import {
  ArrowLeft,
  Loader2,
  Mail,
  CheckCircle,
  Phone,
  CreditCard,
  Send,
  UserCog,
  CalendarClock,
  Unlock,
  ClipboardEdit,
  FileDown,
  X,
  AlertCircle,
  AtSign,
  Trash2,
  ExternalLink,
  Euro,
  Building2,
  Sparkles,
  Save,
  FlaskConical,
  Copy,
  Check,
  Percent,
} from 'lucide-react';

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

interface Cliente {
  ragione_sociale: string;
  piva: string;
  email: string;
  pec: string;
  telefono: string;
  codice_fiscale: string;
  indirizzo_sede: string;
  cap: string;
  citta: string;
  provincia: string;
}

interface Agente {
  id: string;
  nome: string;
  cognome: string;
  email?: string;
  ruolo?: string;
}

interface AgenteOriginario {
  id: string;
  nome: string;
  cognome: string;
}

interface Decisione {
  opzione_scelta: string;
  created_at: string;
  otp_verificato: boolean;
  otp_metodo: string;
  note_cliente: string | null;
}

interface RichiestaContatto {
  id: string;
  origine: string;
  nome_referente: string | null;
  telefono: string | null;
  fascia_oraria: string | null;
  modalita_preferita: string | null;
  note: string | null;
  stato: string;
  data_richiamato: string | null;
  agente_assegnato: { nome: string; cognome: string } | null;
}

interface Pagamento {
  importo_totale: number;
  metodo: string;
  stato: string;
  data_iniziato: string;
  session_id?: string | null;
  riferimento_transazione?: string | null;
}

/**
 * Link alla dashboard Stripe per riscontrare l'incasso reale.
 * La modalita' si deduce dal prefisso della sessione: le sessioni create con le
 * chiavi di prova iniziano con cs_test_ e vivono su dashboard.stripe.com/test.
 * Senza questa distinzione i pagamenti di collaudo porterebbero a una pagina
 * inesistente nell'account live.
 */
function linkStripe(p: Pagamento): string | null {
  if (p.metodo !== 'STRIPE') return null;
  const prova = (p.session_id ?? '').startsWith('cs_test_');
  const base = `https://dashboard.stripe.com/${prova ? 'test/' : ''}`;
  if (p.riferimento_transazione) return `${base}payments/${p.riferimento_transazione}`;
  if (p.session_id) return `${base}checkout/sessions/${p.session_id}`;
  return null;
}

interface TimelineEntry {
  tipo: string;
  sottotipo: string;
  data: string;
  dettaglio: string;
  canale?: string;
  esito?: string;
  note?: string;
  assegnato?: string;
}

interface Pratica {
  id: string;
  contratto_nsm_id: string;
  contratto_grenke_id: string;
  data_stipula: string;
  data_scadenza: string | null;
  canone_mensile: number;
  numero_mesi: number;
  monte_canoni: number;
  pricing_riacquisto: number;
  pricing_grenke: number;
  margine_lordo: number;
  valore_originario: number;
  stato: string;
  origine: string;
  agenzia: string | null;
  agente: string | null;
  cliente_iol: boolean;
  note: string | null;
  ambiente: string;
  invito_pagamento_inviato: string | null;
  sconto_nuovo_noleggio: {
    listino: number;
    netto: number;
    sconto_euro: number;
    sconto_percentuale: number;
    limitato_dal_costo: boolean;
    prezzo_concordato: boolean;
    data_limite: string | null;
    spedito_il: string | null;
    richiesto_il: string | null;
    applicabile: boolean;
    percentuale_corrente: number;
    netto_potenziale: number;
    sconto_euro_potenziale: number;
    margine_scontato: number;
  };
  proposta_noleggio_inviata: string | null;
  beni_json: string;
  giorni_a_scadenza: number;
  termine_scelta?: {
    giorno: string | null;
    fonte: string | null;
    nota: string | null;
    fissato_il: string | null;
    chiusura: string | null;
    scaduto: boolean;
    da_verificare: boolean;
  };
  cliente: Cliente;
  agente_assegnato: Agente | null;
  agente_originario: AgenteOriginario | null;
  decisioni: Decisione[];
  richieste_contatto: RichiestaContatto[];
  pagamenti: Pagamento[];
  timeline: TimelineEntry[];
}

interface AgenteOption {
  id: string;
  nome: string;
  cognome: string;
}

interface Utente {
  id: string;
  nome: string;
  cognome: string;
  email: string;
  ruolo: string;
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function getUtente(): Utente | null {
  try {
    const raw = localStorage.getItem('nsm_user');
    if (!raw) return null;
    return JSON.parse(raw) as Utente;
  } catch {
    return null;
  }
}

function formatEur(n: number): string {
  return new Intl.NumberFormat('it-IT', {
    style: 'currency',
    currency: 'EUR',
  }).format(n);
}

function formatDate(d: string | null): string {
  if (!d) return '—';
  try {
    return format(new Date(d), 'dd/MM/yyyy', { locale: it });
  } catch {
    return d;
  }
}

function formatDateTime(d: string): string {
  try {
    return format(new Date(d), 'dd/MM/yyyy HH:mm', { locale: it });
  } catch {
    return d;
  }
}

function giornoColor(g: number): string {
  if (g < 35) return 'bg-danger text-danger-text';
  if (g < 50) return 'bg-warn text-warn-text';
  return 'bg-ok text-ok-text';
}

const STATO_BADGE: Record<string, { bg: string; label: string }> = {
  LISTA_RICEVUTA: { bg: 'bg-paper text-stone', label: 'Lista ricevuta' },
  COMUNICAZIONE_INVIATA: { bg: 'bg-flex-light text-flex-dark', label: 'Comunicazione inviata' },
  IN_ATTESA_DECISIONE: { bg: 'bg-warn text-warn-text', label: 'In attesa decisione' },
  DECISIONE_RINNOVO: { bg: 'bg-ok text-ok-text', label: 'Decisione: Rinnovo' },
  DECISIONE_RIACQUISTO: { bg: 'bg-ok text-ok-text', label: 'Decisione: Riacquisto' },
  DECISIONE_RESTITUZIONE: { bg: 'bg-warn text-warn-text', label: 'Decisione: Restituzione' },
  DECISIONE_CONTATTO: { bg: 'bg-flex-light text-flex-dark', label: 'Decisione: Contatto' },
  SILENZIO_REMINDER: { bg: 'bg-danger text-danger-text', label: 'Silenzio — reminder' },
  SILENZIO_ESCALATION: { bg: 'bg-danger text-danger-text', label: 'Silenzio — escalation' },
  RIACQUISTO_IN_ATTESA_CHIAMATA: { bg: 'bg-outlier text-outlier-text', label: 'Riacquisto — attesa chiamata' },
  RIACQUISTO_IN_ATTESA_PAGAMENTO: { bg: 'bg-outlier text-outlier-text', label: 'Riacquisto — attesa pagamento' },
  RIACQUISTO_COMPLETATO: { bg: 'bg-ok text-ok-text', label: 'Riacquisto completato' },
  COMPLETATA: { bg: 'bg-ok text-ok-text', label: 'Completata' },
};

function statoBadge(stato: string) {
  const found = STATO_BADGE[stato];
  if (found) return found;
  return {
    bg: 'bg-paper text-stone',
    label: stato.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase()),
  };
}

function timelineIcon(tipo: string) {
  switch (tipo) {
    case 'COMUNICAZIONE':
      return <Mail className="w-4 h-4 text-flex" />;
    case 'DECISIONE':
      return <CheckCircle className="w-4 h-4 text-ok-border" />;
    case 'ESCALATION':
      return <Phone className="w-4 h-4 text-warn-border" />;
    case 'PAGAMENTO':
      return <CreditCard className="w-4 h-4 text-outlier-text" />;
    default:
      return <AlertCircle className="w-4 h-4 text-stone" />;
  }
}

function timelineColor(tipo: string) {
  switch (tipo) {
    case 'COMUNICAZIONE':
      return 'border-flex/30 bg-flex-light';
    case 'DECISIONE':
      return 'border-ok-border/30 bg-ok';
    case 'ESCALATION':
      return 'border-warn-border/30 bg-warn';
    case 'PAGAMENTO':
      return 'border-outlier-text/30 bg-outlier';
    default:
      return 'border-border bg-paper';
  }
}

function parseBeni(json: string): string[] {
  try {
    const parsed = JSON.parse(json);
    if (Array.isArray(parsed)) {
      return parsed.map((b: any) => {
        if (typeof b === 'string') return b;
        const qta = b.quantita && b.quantita > 1 ? `${b.quantita}× ` : '';
        const parts = [b.descrizione, b.marca, b.modello].filter(Boolean);
        let riga = qta + (parts.length > 0 ? parts.join(' — ') : JSON.stringify(b));
        if (b.seriale) riga += ` — S/N ${b.seriale}`;
        if (b.canone_unitario) riga += ` — ${Number(b.canone_unitario).toLocaleString('it-IT', { minimumFractionDigits: 2 })} €/mese`;
        return riga;
      });
    }
    return [String(parsed)];
  } catch {
    return json ? [json] : [];
  }
}

/* ------------------------------------------------------------------ */
/*  Modal wrapper                                                      */
/* ------------------------------------------------------------------ */

/** '2026-12-11' → '11/12/2026': un giorno civile, senza passare da un istante. */
function formatGiorno(giorno: string): string {
  const [a, m, g] = giorno.split('-');
  return `${g}/${m}/${a}`;
}

function Modal({
  open,
  title,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className="relative bg-white rounded-xl shadow-xl max-w-md w-full mx-4 p-6">
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-semibold text-graphite">{title}</h3>
          <button onClick={onClose} className="text-gray-400 hover:text-stone">
            <X className="w-5 h-5" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Main component                                                     */
/* ------------------------------------------------------------------ */

type TabKey = 'panoramica' | 'timeline' | 'richieste' | 'audit';

export default function PraticaDettaglio() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [utente] = useState<Utente | null>(() => getUtente());

  const [pratica, setPratica] = useState<Pratica | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<TabKey>('panoramica');

  // Action modal states
  const [modalOpen, setModalOpen] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState(false);

  // Cambia agente
  const [agenti, setAgenti] = useState<AgenteOption[]>([]);
  const [selectedAgente, setSelectedAgente] = useState('');

  // Modifica deadline
  const [nuovaData, setNuovaData] = useState('');
  const [motivazione, setMotivazione] = useState('');

  // Decisione manuale
  const [decisioneScelta, setDecisioneScelta] = useState<string>('');
  const [decisioneNote, setDecisioneNote] = useState('');

  // Registra pagamento (bonifico verificato)
  const [riferimentoBonifico, setRiferimentoBonifico] = useState('');

  // Riacquisto parziale: quali dispositivi il cliente acquista e a che prezzo
  interface BeneRiacquisto { indice: number; descrizione: string; seriale: string | null; canone_unitario: number | null; incluso: boolean }
  const [beniRiacquisto, setBeniRiacquisto] = useState<BeneRiacquisto[] | null>(null);
  const [prezzoParziale, setPrezzoParziale] = useState('');
  const [pricingPieno, setPricingPieno] = useState<number | null>(null);
  const [pricingGrenke, setPricingGrenke] = useState<number | null>(null);

  // Modifica contatti cliente (email / PEC)
  // Rete commerciale (agenzia e agente dell'export NSM)
  // Sconto sul riscatto per chi attiva un nuovo noleggio
  const [dataSpedizione, setDataSpedizione] = useState('');

  // Link di pagamento da dare al cliente a voce o per messaggio
  const [linkPagamento, setLinkPagamento] = useState<string | null>(null);
  const [linkErrore, setLinkErrore] = useState<string | null>(null);
  const [copiatoLink, setCopiatoLink] = useState(false);

  async function caricaLinkPagamento() {
    setLinkPagamento(null);
    setLinkErrore(null);
    try {
      const res = await fetch(`/api/backoffice/pratiche-dettaglio/${id}/link-pagamento`, {
        credentials: 'include',
        headers: getHeaders(),
      });
      const body = await res.json();
      if (!res.ok) { setLinkErrore(body.error || 'Link non disponibile'); return; }
      setLinkPagamento(body.link);
    } catch {
      setLinkErrore('Non sono riuscito a recuperare il link');
    }
  }

  async function copiaLinkPagamento() {
    if (!linkPagamento) return;
    try {
      await navigator.clipboard.writeText(linkPagamento);
    } catch {
      // Appunti negati: si ripiega su una selezione nascosta, cosi' il link
      // resta copiabile invece di lasciare un pulsante inerte.
      const el = document.createElement('textarea');
      el.value = linkPagamento;
      document.body.appendChild(el);
      el.select();
      try { document.execCommand('copy'); } catch { /* niente da fare */ }
      el.remove();
    }
    setCopiatoLink(true);
    setTimeout(() => setCopiatoLink(false), 2000);
  }

  // Appunti sulla pratica
  const [note, setNote] = useState('');
  const [noteCaricate, setNoteCaricate] = useState(false);
  const [salvandoNote, setSalvandoNote] = useState(false);

  const [retAgenzia, setRetAgenzia] = useState('');
  const [retAgente, setRetAgente] = useState('');

  // Prezzo di riacquisto su misura (solo prima della comunicazione iniziale)
  const [prezzoSuMisura, setPrezzoSuMisura] = useState('');
  // Verifica del termine di scelta di una pratica storica (Sprint 1A)
  const [giornoTermine, setGiornoTermine] = useState('');

  async function salvaNote() {
    setSalvandoNote(true);
    try {
      const res = await fetch(`/api/backoffice/pratiche-dettaglio/${id}/note`, {
        method: 'POST',
        credentials: 'include',
        headers: getHeaders(),
        body: JSON.stringify({ note }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Errore');
      toast.success(note.trim() ? 'Nota salvata' : 'Nota rimossa');
      await loadPratica();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Errore nel salvataggio');
    } finally {
      setSalvandoNote(false);
    }
  }

  const [contattiEmail, setContattiEmail] = useState('');
  const [contattiPec, setContattiPec] = useState('');

  // Reinvio comunicazione: canale scelto
  const [reinviaCanale, setReinviaCanale] = useState<'TUTTI' | 'EMAIL' | 'PEC'>('TUTTI');

  // Segna richiamato loading
  const [richiamatoLoading, setRichiamatoLoading] = useState<string | null>(null);

  /* ---- API helpers ---- */

  const getHeaders = (): HeadersInit => {
    const h: HeadersInit = { 'Content-Type': 'application/json' };
    if (utente) h['x-user-id'] = utente.id;
    return h;
  };

  const loadPratica = async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/backoffice/pratiche-dettaglio/${id}`, {
        credentials: 'include',
        headers: getHeaders(),
      });
      if (!res.ok) throw new Error(await res.text());
      const data: Pratica = await res.json();
      setPratica(data);
      // La casella di testo si allinea al salvato, ma non mentre l'utente sta
      // scrivendo: un ricaricamento non deve cancellargli la nota a meta'.
      setNote((precedente) => (noteCaricate ? precedente : data.note ?? ''));
      setNoteCaricate(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Errore sconosciuto';
      setError(msg);
      toast.error(`Errore caricamento pratica: ${msg}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadPratica();
  }, [id]);

  const loadAgenti = async () => {
    try {
      const res = await fetch('/api/backoffice/agenti', {
        credentials: 'include',
        headers: getHeaders(),
      });
      if (!res.ok) return;
      const data: AgenteOption[] = await res.json();
      setAgenti(data);
    } catch {
      /* ignore */
    }
  };

  /* ---- Action handlers ---- */

  async function doAction(url: string, body?: object): Promise<boolean> {
    setActionLoading(true);
    try {
      const res = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: getHeaders(),
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!res.ok) {
        const raw = await res.text();
        // Estrae un messaggio leggibile dalle risposte JSON ({errori:[]}, {error}, {errore})
        let msg = raw;
        try {
          const body = JSON.parse(raw);
          msg = Array.isArray(body.errori) && body.errori.length > 0
            ? body.errori.join('; ')
            : body.error || body.errore || raw;
        } catch { /* testo non JSON: lo mostra così com'è */ }
        throw new Error(msg);
      }
      toast.success('Azione completata con successo');
      setModalOpen(null);
      await loadPratica();
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Errore');
      return false;
    } finally {
      setActionLoading(false);
    }
  }

  // Coriandoli "realistic look" (preset canvas-confetti) alla registrazione di un incasso
  function festeggiaIncasso() {
    const fire = (particleRatio: number, opts: confetti.Options) => {
      confetti({
        origin: { y: 0.7 },
        disableForReducedMotion: true,
        ...opts,
        particleCount: Math.floor(200 * particleRatio),
      });
    };
    fire(0.25, { spread: 26, startVelocity: 55 });
    fire(0.2, { spread: 60 });
    fire(0.35, { spread: 100, decay: 0.91, scalar: 0.8 });
    fire(0.1, { spread: 120, startVelocity: 25, decay: 0.92, scalar: 1.2 });
    fire(0.1, { spread: 120, startVelocity: 45 });
  }

  async function loadBeniRiacquisto() {
    setBeniRiacquisto(null);
    try {
      const res = await fetch(`/api/backoffice/pratiche-dettaglio/${id}/beni-riacquisto`, {
        credentials: 'include', headers: getHeaders(),
      });
      if (!res.ok) throw new Error('Caricamento beni fallito');
      const body = await res.json();
      setBeniRiacquisto(body.beni);
      setPrezzoParziale(String(body.pricing_riacquisto));
      setPricingPieno(body.pricing_riacquisto_pieno);
      setPricingGrenke(body.pricing_grenke);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Errore');
    }
  }

  function openModal(key: string) {
    setModalOpen(key);
    // Reset form states
    setSelectedAgente('');
    setNuovaData('');
    setMotivazione('');
    setDecisioneScelta('');
    setDecisioneNote('');
    setRiferimentoBonifico('');
    setReinviaCanale('TUTTI');
    if (key === 'beni-riacquisto') loadBeniRiacquisto();
    if (key === 'cambia-agente') loadAgenti();
    if (key === 'modifica-contatti') {
      setContattiEmail(pratica?.cliente.email || '');
      setContattiPec(pratica?.cliente.pec || '');
    }
  }

  // Eliminazione definitiva: riusa l'endpoint bulk della lista pratiche
  async function handleEliminaPratica() {
    setActionLoading(true);
    try {
      const res = await fetch('/api/backoffice/pratiche/elimina', {
        method: 'POST',
        credentials: 'include',
        headers: getHeaders(),
        body: JSON.stringify({ ids: [id] }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || 'Errore eliminazione');
      if (body.bloccate?.length) {
        throw new Error(body.bloccate[0]?.motivo || 'Pratica non eliminabile');
      }
      toast.success('Pratica eliminata definitivamente');
      navigate('/backoffice/pratiche');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Errore');
    } finally {
      setActionLoading(false);
    }
  }

  async function handleSegnaRichiamato(richiestaId: string) {
    setRichiamatoLoading(richiestaId);
    try {
      const res = await fetch(`/api/backoffice/pratiche-dettaglio/${id}/segna-richiamato`, {
        method: 'POST',
        credentials: 'include',
        headers: getHeaders(),
        body: JSON.stringify({ richiesta_id: richiestaId }),
      });
      if (!res.ok) throw new Error(await res.text());
      toast.success('Richiesta segnata come richiamata');
      await loadPratica();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Errore');
    } finally {
      setRichiamatoLoading(null);
    }
  }

  /* ---- Loading / Error states ---- */

  if (loading) {
    return (
      <div className="flex items-center justify-center py-32">
        <Toaster position="top-right" richColors />
        <Loader2 className="w-8 h-8 animate-spin text-gray-400" />
      </div>
    );
  }

  if (error || !pratica) {
    return (
      <div className="py-20 text-center">
        <Toaster position="top-right" richColors />
        <AlertCircle className="w-10 h-10 mx-auto mb-3 text-red-400" />
        <p className="text-stone">{error || 'Pratica non trovata'}</p>
        <Link
          to="/backoffice/pratiche"
          className="inline-flex items-center gap-1.5 mt-4 text-sm text-graphite hover:underline"
        >
          <ArrowLeft className="w-4 h-4" /> Torna alla lista
        </Link>
      </div>
    );
  }

  const badge = statoBadge(pratica.stato);
  const beni = parseBeni(pratica.beni_json);

  /* ---- Tab definitions ---- */

  const tabs: { key: TabKey; label: string }[] = [
    { key: 'panoramica', label: 'Panoramica' },
    { key: 'timeline', label: 'Timeline' },
    { key: 'richieste', label: 'Richieste contatto' },
    { key: 'audit', label: 'Audit log' },
  ];

  /* ================================================================ */
  /*  RENDER                                                           */
  /* ================================================================ */

  return (
    <div>
      <Toaster position="top-right" richColors />

      {/* ---- Back + header ---- */}
      <Link
        to="/backoffice/pratiche"
        className="inline-flex items-center gap-1.5 text-sm text-graphite hover:underline mb-4"
      >
        <ArrowLeft className="w-4 h-4" /> Torna alla lista
      </Link>

      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-6">
        <div>
          <h1 className="text-2xl font-bold text-graphite">
            {pratica.cliente.ragione_sociale}{' '}
            <span className="text-base font-normal text-stone font-mono">
              — {pratica.contratto_nsm_id}
            </span>
          </h1>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <span className={`inline-flex items-center px-3 py-1 rounded-full text-xs font-medium ${badge.bg}`}>
            {badge.label}
          </span>
          <span
            className={`inline-flex items-center px-3 py-1 rounded-full text-xs font-medium font-mono ${giornoColor(pratica.giorni_a_scadenza)}`}
          >
            {pratica.giorni_a_scadenza} giorni alla scadenza
          </span>
        </div>
      </div>

      {/* ---- Termine per la scelta (Sprint 1A) ---- */}
      {pratica.termine_scelta && (pratica.termine_scelta.giorno || pratica.termine_scelta.da_verificare) && (() => {
        const t = pratica.termine_scelta!;
        const puoVerificare = ['BACKOFFICE_INTERNO', 'ADMIN'].includes(utente?.ruolo || '')
          && t.fonte !== 'NUOVO_INVIO_T30' && (t.da_verificare || !!t.fonte);
        const fonti: Record<string, string> = {
          NUOVO_INVIO_T30: 'fissato al primo invio (T-30)',
          COMUNICAZIONE_STORICA: 'letto nelle comunicazioni inviate',
          VERIFICATO_BACKOFFICE: 'verificato dal backoffice',
          DA_VERIFICARE: 'da verificare',
        };
        return (
          <div className={`mb-6 rounded-lg border px-4 py-3 text-sm ${t.da_verificare ? 'border-amber-300 bg-amber-50 text-amber-900' : 'border-border bg-white text-graphite'}`}>
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div>
                {t.da_verificare ? (
                  <p className="font-medium">
                    Termine per la scelta da verificare — finché non è confermato la pratica non va in silenzio automatico
                    e non riceve solleciti né reinvii.
                  </p>
                ) : (
                  <p>
                    Termine per la scelta: <strong>{t.giorno ? formatGiorno(t.giorno) : '—'}</strong> (incluso, ora di Roma)
                    {' — '}{fonti[t.fonte || ''] || t.fonte}
                    {t.scaduto && <span className="ml-2 text-red-600 font-medium">trascorso</span>}
                  </p>
                )}
                {t.nota && <p className="text-xs mt-1 opacity-80">{t.nota}</p>}
              </div>
              {puoVerificare && (
                <button
                  onClick={() => {
                    setGiornoTermine(t.giorno || '');
                    setMotivazione('');
                    openModal('termine-scelta');
                  }}
                  className="px-3 py-1.5 text-xs rounded-lg border border-current hover:bg-white/60"
                >
                  {t.da_verificare ? 'Conferma termine' : 'Correggi termine'}
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {/* ---- Layout: tabs + sidebar ---- */}
      <div className="flex flex-col lg:flex-row gap-6">
        {/* Main content */}
        <div className="flex-1 min-w-0">
          {/* Tabs */}
          <div className="border-b border-border mb-6">
            <nav className="flex gap-6">
              {tabs.map((t) => (
                <button
                  key={t.key}
                  onClick={() => setTab(t.key)}
                  className={`pb-2.5 text-sm transition-colors ${
                    tab === t.key
                      ? 'border-b-2 border-flex font-medium text-graphite'
                      : 'text-stone hover:text-graphite'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </nav>
          </div>

          {/* Tab content */}
          {tab === 'panoramica' && (
            <TabPanoramica
              pratica={pratica}
              beni={beni}
              badge={badge}
              note={note}
              setNote={setNote}
              salvaNote={salvaNote}
              salvandoNote={salvandoNote}
            />
          )}
          {tab === 'timeline' && <TabTimeline timeline={pratica.timeline} />}
          {tab === 'richieste' && (
            <TabRichieste
              richieste={pratica.richieste_contatto}
              onSegnaRichiamato={handleSegnaRichiamato}
              richiamatoLoading={richiamatoLoading}
            />
          )}
          {tab === 'audit' && <TabAudit contrattoId={id!} />}
        </div>

        {/* Sidebar */}
        <aside className="lg:w-72 shrink-0">
          <div className="lg:sticky lg:top-6">
            <div className="bg-card rounded-xl border border-border p-5">
              <h3 className="text-sm font-semibold text-graphite mb-4">Azioni</h3>
              <div className="flex flex-col gap-2.5">
                <ActionBtn
                  icon={<Send className="w-4 h-4" />}
                  label="Reinvia comunicazione"
                  onClick={() => openModal('reinvia')}
                />
                {['BACKOFFICE_INTERNO', 'ADMIN'].includes(utente?.ruolo || '') && (
                  <ActionBtn
                    icon={<Sparkles className="w-4 h-4" />}
                    label="Proposta nuovo noleggio"
                    onClick={() => openModal('proposta-noleggio')}
                  />
                )}
                <ActionBtn
                  icon={<UserCog className="w-4 h-4" />}
                  label="Cambia agente"
                  onClick={() => openModal('cambia-agente')}
                />
                {['BACKOFFICE_INTERNO', 'ADMIN'].includes(utente?.ruolo || '') && (
                  <ActionBtn
                    icon={<Building2 className="w-4 h-4" />}
                    label="Agenzia e agente"
                    onClick={() => {
                      setRetAgenzia(pratica.agenzia || '');
                      setRetAgente(pratica.agente || '');
                      openModal('rete-commerciale');
                    }}
                  />
                )}
                <ActionBtn
                  icon={<CalendarClock className="w-4 h-4" />}
                  label="Modifica deadline"
                  onClick={() => openModal('modifica-deadline')}
                />
                {!pratica.sconto_nuovo_noleggio.prezzo_concordato &&
                  pratica.sconto_nuovo_noleggio.data_limite &&
                  ['BACKOFFICE_INTERNO', 'ADMIN'].includes(utente?.ruolo || '') && (
                  <ActionBtn
                    icon={<Percent className="w-4 h-4" />}
                    label={pratica.sconto_nuovo_noleggio.spedito_il ? 'Sconto nuovo noleggio' : 'Nuovo noleggio firmato'}
                    onClick={() => {
                      setDataSpedizione(new Date().toISOString().slice(0, 10));
                      openModal('nuovo-noleggio-spedito');
                    }}
                  />
                )}
                {['DECISIONE_RIACQUISTO', 'DECISIONE_RIACQUISTO_IN_CORSO'].includes(pratica.stato) &&
                  ['BACKOFFICE_INTERNO', 'ADMIN'].includes(utente?.ruolo || '') && (
                  <ActionBtn
                    icon={<CreditCard className="w-4 h-4" />}
                    label="Richiesta di pagamento"
                    onClick={() => { caricaLinkPagamento(); openModal('invito-pagamento'); }}
                  />
                )}
                {pratica.stato === 'RIACQUISTO_IN_ATTESA_CHIAMATA' && (
                  <ActionBtn
                    icon={<Unlock className="w-4 h-4" />}
                    label="Sblocca pagamento"
                    onClick={() => openModal('sblocca')}
                  />
                )}
                {['DECISIONE_RIACQUISTO', 'DECISIONE_RIACQUISTO_IN_CORSO'].includes(pratica.stato) &&
                  ['BACKOFFICE_INTERNO', 'ADMIN'].includes(utente?.ruolo || '') && (
                  <ActionBtn
                    icon={<CreditCard className="w-4 h-4" />}
                    label="Registra pagamento ricevuto"
                    onClick={() => openModal('registra-pagamento')}
                  />
                )}
                {pratica.stato === 'LISTA_RICEVUTA' &&
                  ['BACKOFFICE_INTERNO', 'ADMIN'].includes(utente?.ruolo || '') && (
                  <ActionBtn
                    icon={<Euro className="w-4 h-4" />}
                    label="Prezzo di riacquisto"
                    onClick={() => {
                      setPrezzoSuMisura(String(pratica.pricing_riacquisto));
                      setMotivazione('');
                      openModal('prezzo-riacquisto');
                    }}
                  />
                )}
                {pratica.stato !== 'RIACQUISTO_PAGATO' &&
                  ['BACKOFFICE_INTERNO', 'ADMIN'].includes(utente?.ruolo || '') && (
                  <ActionBtn
                    icon={<ClipboardEdit className="w-4 h-4" />}
                    label="Beni del riacquisto"
                    onClick={() => openModal('beni-riacquisto')}
                  />
                )}
                <ActionBtn
                  icon={<ClipboardEdit className="w-4 h-4" />}
                  label="Decisione manuale"
                  onClick={() => openModal('decisione-manuale')}
                />
                <ActionBtn
                  icon={<AtSign className="w-4 h-4" />}
                  label="Modifica email / PEC"
                  onClick={() => openModal('modifica-contatti')}
                />
                {['BACKOFFICE_INTERNO', 'ADMIN'].includes(utente?.ruolo || '') && (
                  <button
                    onClick={() => openModal('elimina-pratica')}
                    className="w-full flex items-center gap-2 px-3 py-2 text-sm rounded-lg border border-red-200 bg-card hover:bg-red-50 text-red-600 transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                    Elimina pratica
                  </button>
                )}
                <div className="relative group">
                  <button
                    disabled
                    className="w-full flex items-center gap-2 px-3 py-2 text-sm rounded-lg border border-border bg-paper text-gray-400 cursor-not-allowed"
                  >
                    <FileDown className="w-4 h-4" />
                    Esporta storico PDF
                  </button>
                  <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-2 hidden group-hover:block bg-gray-800 text-white text-xs rounded px-2.5 py-1.5 whitespace-nowrap">
                    Disponibile dopo Missione 10
                  </div>
                </div>
              </div>
            </div>
          </div>
        </aside>
      </div>

      {/* ================================================================ */}
      {/*  MODALS                                                          */}
      {/* ================================================================ */}

      {/* Reinvia comunicazione */}
      <Modal open={modalOpen === 'reinvia'} title="Reinvia comunicazione" onClose={() => setModalOpen(null)}>
        <p className="text-sm text-stone mb-4">
          Vuoi reinviare la comunicazione EOL al cliente{' '}
          <strong>{pratica.cliente.ragione_sociale}</strong>?
        </p>
        <div className="mb-5">
          <label className="block text-sm font-medium text-graphite mb-2">Canale</label>
          <div className="space-y-2">
            {([
              { val: 'TUTTI', label: 'Email + PEC', hint: 'entrambi i canali disponibili' },
              { val: 'EMAIL', label: 'Solo email', hint: pratica.cliente.email },
              { val: 'PEC', label: 'Solo PEC', hint: pratica.cliente.pec || 'nessuna PEC registrata' },
            ] as const).map((o) => (
              <label
                key={o.val}
                className={`flex items-center gap-2.5 px-3 py-2 rounded-lg border cursor-pointer transition-colors ${
                  reinviaCanale === o.val ? 'border-flex bg-flex/5' : 'border-border hover:bg-paper'
                } ${o.val === 'PEC' && !pratica.cliente.pec ? 'opacity-50' : ''}`}
              >
                <input
                  type="radio"
                  name="reinvia-canale"
                  checked={reinviaCanale === o.val}
                  disabled={o.val === 'PEC' && !pratica.cliente.pec}
                  onChange={() => setReinviaCanale(o.val)}
                  className="accent-flex"
                />
                <span className="text-sm">{o.label}</span>
                <span className="text-xs text-stone truncate">{o.hint}</span>
              </label>
            ))}
          </div>
        </div>
        <div className="flex justify-end gap-3">
          <button
            onClick={() => setModalOpen(null)}
            className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper"
          >
            Annulla
          </button>
          <button
            disabled={actionLoading}
            onClick={() => doAction(`/api/backoffice/pratiche-dettaglio/${id}/reinvia-comunicazione`, { canale: reinviaCanale })}
            className="px-4 py-2 text-sm rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 flex items-center gap-2"
          >
            {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
            Conferma
          </button>
        </div>
      </Modal>

      {/* Cambia agente */}
      <Modal open={modalOpen === 'cambia-agente'} title="Cambia agente assegnato" onClose={() => setModalOpen(null)}>
        <div className="mb-4">
          <label className="block text-sm font-medium text-graphite mb-1">Nuovo agente</label>
          <select
            value={selectedAgente}
            onChange={(e) => setSelectedAgente(e.target.value)}
            className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30"
          >
            <option value="">Seleziona agente...</option>
            {agenti.map((a) => (
              <option key={a.id} value={a.id}>
                {a.nome} {a.cognome}
              </option>
            ))}
          </select>
        </div>
        <div className="flex justify-end gap-3">
          <button
            onClick={() => setModalOpen(null)}
            className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper"
          >
            Annulla
          </button>
          <button
            disabled={actionLoading || !selectedAgente}
            onClick={() => doAction(`/api/backoffice/pratiche-dettaglio/${id}/cambia-agente`, { agente_id: selectedAgente })}
            className="px-4 py-2 text-sm rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 flex items-center gap-2"
          >
            {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
            Conferma
          </button>
        </div>
      </Modal>

      {/* Modifica deadline */}
      <Modal open={modalOpen === 'modifica-deadline'} title="Modifica deadline" onClose={() => setModalOpen(null)}>
        <div className="space-y-3 mb-4">
          <div>
            <label className="block text-sm font-medium text-graphite mb-1">Nuova data scadenza</label>
            <input
              type="date"
              value={nuovaData}
              onChange={(e) => setNuovaData(e.target.value)}
              className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-graphite mb-1">Motivazione *</label>
            <textarea
              value={motivazione}
              onChange={(e) => setMotivazione(e.target.value)}
              rows={3}
              placeholder="Indica il motivo della modifica..."
              className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30 resize-none"
            />
          </div>
        </div>
        <div className="flex justify-end gap-3">
          <button
            onClick={() => setModalOpen(null)}
            className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper"
          >
            Annulla
          </button>
          <button
            disabled={actionLoading || !nuovaData || !motivazione.trim()}
            onClick={() =>
              doAction(`/api/backoffice/pratiche-dettaglio/${id}/modifica-deadline`, {
                nuova_data: nuovaData,
                motivazione: motivazione.trim(),
              })
            }
            className="px-4 py-2 text-sm rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 flex items-center gap-2"
          >
            {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
            Conferma
          </button>
        </div>
      </Modal>

      {/* Sconto sul riscatto per chi attiva un nuovo noleggio */}
      <Modal open={modalOpen === 'nuovo-noleggio-spedito'} title="Sconto per nuovo noleggio" onClose={() => setModalOpen(null)}>
        {(() => {
          const sc = pratica.sconto_nuovo_noleggio;
          const eur = (n: number) => n.toLocaleString('it-IT', { style: 'currency', currency: 'EUR' });
          return (
            <>
              {sc.spedito_il ? (
                <>
                  <p className="text-sm text-stone mb-4">
                    Contratto firmato il <strong>{formatDate(sc.spedito_il)}</strong>: l&apos;acquisto costa
                    <strong> {eur(sc.netto)}</strong> invece di {eur(sc.listino)}, il cliente risparmia{' '}
                    <strong>{eur(sc.sconto_euro)}</strong>.
                  </p>
                  {sc.limitato_dal_costo && (
                    <div className="mb-4 flex gap-2 items-start rounded-lg border border-amber-200 bg-amber-50 p-3">
                      <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                      <p className="text-sm text-amber-900">
                        Lo sconto e&apos; stato ridotto: al {sc.sconto_percentuale}% pieno il prezzo sarebbe
                        sceso sotto quanto paghiamo a Grenke.
                      </p>
                    </div>
                  )}
                </>
              ) : (
                <>
                  {sc.richiesto_il && (
                    <div className="mb-4 flex gap-2 items-start rounded-lg border border-flex/30 bg-paper p-3">
                      <Sparkles className="w-4 h-4 text-flex shrink-0 mt-0.5" />
                      <p className="text-sm text-graphite">
                        Il cliente ha dichiarato il <strong>{formatDate(sc.richiesto_il)}</strong> che
                        attiver&agrave; un nuovo noleggio.
                      </p>
                    </div>
                  )}
                  <p className="text-sm text-stone mb-4">
                    Confermi che la finanziaria ha approvato il nuovo noleggio e che il cliente lo ha firmato?
                    Da quel momento l&apos;acquisto scende da <strong>{eur(sc.listino)}</strong>, e il prezzo
                    scontato compare subito nella sua area riservata e nella richiesta di pagamento.
                  </p>
                  <div className="mb-5">
                    <label className="block text-sm font-medium text-graphite mb-1">Data della firma</label>
                    <input
                      type="date"
                      value={dataSpedizione}
                      onChange={(e) => setDataSpedizione(e.target.value)}
                      className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30"
                    />
                    <p className="text-xs text-stone mt-2">
                      Il limite per questa pratica e&apos; il{' '}
                      <strong>{sc.data_limite ? formatDate(sc.data_limite) : '—'}</strong>. Fa fede la
                      firma del contratto, non l&apos;ordine.
                    </p>
                  </div>
                </>
              )}
              <div className="flex justify-end gap-3">
                <button onClick={() => setModalOpen(null)} className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper">
                  Chiudi
                </button>
                {sc.spedito_il ? (
                  <button
                    disabled={actionLoading}
                    onClick={() => doAction(`/api/backoffice/pratiche-dettaglio/${id}/nuovo-noleggio-spedito`, { annulla: true })}
                    className="px-4 py-2 text-sm rounded-lg border border-red-200 text-red-600 hover:bg-red-50 disabled:opacity-50 flex items-center gap-2"
                  >
                    {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
                    Revoca lo sconto
                  </button>
                ) : (
                  <button
                    disabled={actionLoading || !dataSpedizione}
                    onClick={() => doAction(`/api/backoffice/pratiche-dettaglio/${id}/nuovo-noleggio-spedito`, { data: dataSpedizione })}
                    className="px-4 py-2 text-sm rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 flex items-center gap-2"
                  >
                    {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
                    Conferma la spedizione
                  </button>
                )}
              </div>
            </>
          );
        })()}
      </Modal>

      {/* Richiesta di pagamento su iniziativa dell'operatore */}
      <Modal open={modalOpen === 'invito-pagamento'} title="Richiesta di pagamento" onClose={() => setModalOpen(null)}>
        <p className="text-sm text-stone mb-4">
          Manda subito a <strong>{pratica.cliente.ragione_sociale}</strong> ({pratica.cliente.email}) la richiesta
          di pagamento che lo scheduler manderebbe 26 giorni prima della scadenza. &Egrave; la stessa mail, con
          link di pagamento funzionante.
        </p>

        {pratica.invito_pagamento_inviato && (
          <div className="mb-4 flex gap-2 items-start rounded-lg border border-amber-200 bg-amber-50 p-3">
            <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
            <p className="text-sm text-amber-900">
              Una richiesta &egrave; gi&agrave; partita il <strong>{formatDate(pratica.invito_pagamento_inviato)}</strong>.
              Mandarne un&apos;altra &egrave; possibile, ma il cliente ricever&agrave; due volte la stessa cosa:
              valuta il promemoria, che dice di ignorare la mail se ha gi&agrave; pagato.
            </p>
          </div>
        )}

        {pratica.ambiente === 'TEST' ? (
          <div className="mb-5 flex gap-2 items-start rounded-lg border border-border bg-paper p-3">
            <FlaskConical className="w-4 h-4 text-stone shrink-0 mt-0.5" />
            <p className="text-sm text-stone">
              Pratica in ambiente <strong>TEST</strong>: la mail non raggiunge il cliente, viene dirottata sulla
              casella di raccolta. Si pu&ograve; ripetere quante volte serve.
            </p>
          </div>
        ) : (
          <div className="mb-5 flex gap-2 items-start rounded-lg border border-red-200 bg-red-50 p-3">
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
            <p className="text-sm text-red-900">
              Pratica <strong>LIVE</strong>: la mail parte davvero al cliente e gli chiede di pagare.
              Non si annulla.
            </p>
          </div>
        )}

        {/* Il link da dare al cliente al telefono: e' lo stesso che finisce
            nella mail, non un secondo indirizzo che vive di vita propria. */}
        <div className="mb-5">
          <p className="text-sm font-medium text-graphite mb-2">Link di pagamento</p>
          {linkErrore ? (
            <p className="text-sm text-red-600">{linkErrore}</p>
          ) : linkPagamento ? (
            <div className="flex gap-2 items-center">
              <input
                readOnly
                value={linkPagamento}
                onFocus={(e) => e.currentTarget.select()}
                className="flex-1 min-w-0 px-3 py-2 text-xs font-mono border border-border rounded-lg bg-paper"
              />
              <button
                onClick={copiaLinkPagamento}
                className="shrink-0 px-3 py-2 text-sm rounded-lg border border-border hover:bg-paper flex items-center gap-1.5"
              >
                {copiatoLink ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                {copiatoLink ? 'Copiato' : 'Copia'}
              </button>
            </div>
          ) : (
            <p className="text-sm text-stone flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" /> Recupero il link…
            </p>
          )}
          <p className="text-xs text-stone mt-2">
            &Egrave; lo stesso link contenuto nella mail. Puoi darlo al cliente al telefono o per messaggio,
            anche senza mandare la comunicazione.
          </p>
        </div>

        <div className="flex justify-end gap-3">
          <button
            onClick={() => setModalOpen(null)}
            className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper"
          >
            Chiudi
          </button>
          <button
            disabled={actionLoading}
            onClick={() => doAction(`/api/backoffice/pratiche-dettaglio/${id}/invito-pagamento`, { promemoria: true })}
            className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper disabled:opacity-50"
          >
            Manda il promemoria
          </button>
          <button
            disabled={actionLoading}
            onClick={() => doAction(`/api/backoffice/pratiche-dettaglio/${id}/invito-pagamento`)}
            className="px-4 py-2 text-sm rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 flex items-center gap-2"
          >
            {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
            Manda la richiesta
          </button>
        </div>
      </Modal>

      {/* Proposta di nuovo noleggio */}
      <Modal open={modalOpen === 'proposta-noleggio'} title="Proposta di nuovo noleggio" onClose={() => setModalOpen(null)}>
        {pratica.proposta_noleggio_inviata ? (
          <p className="text-sm text-stone mb-5">
            A <strong>{pratica.cliente.ragione_sociale}</strong> la proposta &egrave; gi&agrave; stata inviata il{' '}
            <strong>{formatDate(pratica.proposta_noleggio_inviata)}</strong>. Si manda una volta sola per cliente:
            un secondo invio verr&agrave; rifiutato.
          </p>
        ) : (
          <>
            <p className="text-sm text-stone mb-4">
              Mandiamo a <strong>{pratica.cliente.ragione_sociale}</strong> ({pratica.cliente.email}) la mail che
              propone di attivare un nuovo noleggio, indipendentemente da come decider&agrave; per il contratto in
              scadenza. Solo email, niente PEC. Lo stato della pratica non cambia.
            </p>
            {!pratica.cliente.email && (
              <p className="text-sm text-red-600 mb-4">Il cliente non ha un indirizzo email: l&apos;invio non e&apos; possibile.</p>
            )}
          </>
        )}
        <div className="flex justify-end gap-3">
          <button
            onClick={() => setModalOpen(null)}
            className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper"
          >
            {pratica.proposta_noleggio_inviata ? 'Chiudi' : 'Annulla'}
          </button>
          {!pratica.proposta_noleggio_inviata && (
            <button
              disabled={actionLoading || !pratica.cliente.email}
              onClick={() => doAction(`/api/backoffice/pratiche-dettaglio/${id}/proposta-noleggio`)}
              className="px-4 py-2 text-sm rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 flex items-center gap-2"
            >
              {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
              Invia la proposta
            </button>
          )}
        </div>
      </Modal>

      {/* Agenzia e agente (dall'export NSM) */}
      <Modal open={modalOpen === 'rete-commerciale'} title="Agenzia e agente" onClose={() => setModalOpen(null)}>
        <p className="text-sm text-stone mb-4">
          Come arrivano dall&apos;export NSM: agenzia dalla colonna A, agente dalla colonna B.
          Sono etichette descrittive e non spostano task o notifiche, che restano legate
          all&apos;agente assegnato.
        </p>
        <div className="space-y-3 mb-5">
          <div>
            <label className="block text-sm font-medium text-graphite mb-1">Agenzia</label>
            <input
              type="text"
              value={retAgenzia}
              onChange={(e) => setRetAgenzia(e.target.value)}
              placeholder="Vuoto per togliere il valore"
              className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-graphite mb-1">Agente</label>
            <input
              type="text"
              value={retAgente}
              onChange={(e) => setRetAgente(e.target.value)}
              placeholder="Vuoto per togliere il valore"
              className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30"
            />
          </div>
        </div>
        <div className="flex justify-end gap-3">
          <button
            onClick={() => setModalOpen(null)}
            className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper"
          >
            Annulla
          </button>
          <button
            disabled={actionLoading}
            onClick={() =>
              doAction(`/api/backoffice/pratiche-dettaglio/${id}/rete-commerciale`, {
                agenzia: retAgenzia,
                agente: retAgente,
              })
            }
            className="px-4 py-2 text-sm rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 flex items-center gap-2"
          >
            {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
            Salva
          </button>
        </div>
      </Modal>

      {/* Termine per la scelta: conferma del giorno comunicato (Sprint 1A) */}
      <Modal open={modalOpen === 'termine-scelta'} title="Termine per la scelta" onClose={() => setModalOpen(null)}>
        <p className="text-sm text-stone mb-4">
          Indica il giorno che <strong>{pratica.cliente.ragione_sociale}</strong> ha letto come ultimo utile nella
          comunicazione davvero inviata (email, PEC o sollecito: si trovano nella Timeline). La scelta resta possibile
          fino alla fine di quel giorno, ora di Roma; dopo, lo scheduler potrà marcare il silenzio.
        </p>
        <div className="space-y-3 mb-4">
          <div>
            <label className="block text-sm font-medium text-graphite mb-1">Ultimo giorno comunicato *</label>
            <input
              type="date"
              value={giornoTermine}
              onChange={(e) => setGiornoTermine(e.target.value)}
              className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-graphite mb-1">Dove è scritto *</label>
            <textarea
              value={motivazione}
              onChange={(e) => setMotivazione(e.target.value)}
              rows={3}
              placeholder="Es. PEC del 10/09/2026: 'Termine per la scelta: 11/12/2026'"
              className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30 resize-none"
            />
          </div>
        </div>
        <div className="flex justify-end gap-3">
          <button
            onClick={() => setModalOpen(null)}
            className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper"
          >
            Annulla
          </button>
          <button
            disabled={actionLoading || !/^\d{4}-\d{2}-\d{2}$/.test(giornoTermine) || motivazione.trim().length < 5}
            onClick={() =>
              doAction(`/api/backoffice/pratiche-dettaglio/${id}/termine-scelta`, {
                giorno: giornoTermine,
                motivazione: motivazione.trim(),
              })
            }
            className="px-4 py-2 text-sm rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 flex items-center gap-2"
          >
            {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
            Conferma termine
          </button>
        </div>
      </Modal>

      {/* Prezzo di riacquisto su misura */}
      <Modal open={modalOpen === 'prezzo-riacquisto'} title="Prezzo di riacquisto" onClose={() => setModalOpen(null)}>
        {(() => {
          const nuovo = parseFloat(prezzoSuMisura.replace(',', '.'));
          const valido = Number.isFinite(nuovo) && nuovo > 0;
          const nuovoMargine = valido ? nuovo - pratica.pricing_grenke : null;
          const eur = (n: number) =>
            n.toLocaleString('it-IT', { style: 'currency', currency: 'EUR' });
          return (
            <>
              <p className="text-sm text-stone mb-4">
                Prezzo calcolato per questa pratica: <strong>{eur(pratica.pricing_riacquisto)}</strong> (IVA esclusa),
                a fronte di un costo Grenke di <strong>{eur(pratica.pricing_grenke)}</strong>. Qui puoi proporre
                un importo diverso a <strong>{pratica.cliente.ragione_sociale}</strong>, in deroga alle mensilita
                configurate nelle Impostazioni.
              </p>
              <div className="space-y-3 mb-4">
                <div>
                  <label className="block text-sm font-medium text-graphite mb-1">Nuovo prezzo al cliente (IVA esclusa) *</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    value={prezzoSuMisura}
                    onChange={(e) => setPrezzoSuMisura(e.target.value)}
                    className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30"
                  />
                  {nuovoMargine !== null && (
                    <p className={`text-xs mt-1 ${nuovoMargine < 0 ? 'text-red-600 font-medium' : 'text-stone'}`}>
                      Margine risultante: {eur(nuovoMargine)}
                      {nuovoMargine < 0 && ' — venderesti sotto il costo Grenke'}
                    </p>
                  )}
                </div>
                <div>
                  <label className="block text-sm font-medium text-graphite mb-1">Motivazione *</label>
                  <textarea
                    value={motivazione}
                    onChange={(e) => setMotivazione(e.target.value)}
                    rows={3}
                    placeholder="Perche questo cliente ha un prezzo diverso..."
                    className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30 resize-none"
                  />
                </div>
              </div>
              <p className="text-xs text-stone mb-4">
                Resta modificabile solo finche la comunicazione al cliente non e partita. Verso Grenke non cambia
                nulla: il contratto si riacquista comunque per intero.
              </p>
              <div className="flex justify-end gap-3">
                <button
                  onClick={() => setModalOpen(null)}
                  className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper"
                >
                  Annulla
                </button>
                <button
                  disabled={actionLoading || !valido || !motivazione.trim()}
                  onClick={() =>
                    doAction(`/api/backoffice/pratiche-dettaglio/${id}/prezzo-riacquisto`, {
                      pricing_riacquisto: nuovo,
                      motivazione: motivazione.trim(),
                    })
                  }
                  className="px-4 py-2 text-sm rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 flex items-center gap-2"
                >
                  {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
                  Salva prezzo
                </button>
              </div>
            </>
          );
        })()}
      </Modal>

      {/* Sblocca pagamento */}
      <Modal open={modalOpen === 'sblocca'} title="Sblocca pagamento" onClose={() => setModalOpen(null)}>
        <p className="text-sm text-stone mb-5">
          Confermi di voler sbloccare il pagamento per il riacquisto di{' '}
          <strong>{pratica.cliente.ragione_sociale}</strong>?
        </p>
        <div className="flex justify-end gap-3">
          <button
            onClick={() => setModalOpen(null)}
            className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper"
          >
            Annulla
          </button>
          <button
            disabled={actionLoading}
            onClick={() => doAction(`/api/backoffice/pratiche/${id}/sblocca-pagamento`)}
            className="px-4 py-2 text-sm rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 flex items-center gap-2"
          >
            {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
            Conferma
          </button>
        </div>
      </Modal>

      {/* Beni del riacquisto: concessione di acquisto parziale (solo backoffice) */}
      <Modal open={modalOpen === 'beni-riacquisto'} title="Beni del riacquisto" onClose={() => setModalOpen(null)}>
        <p className="text-sm text-stone mb-3">
          Di norma il cliente acquista <strong>tutti</strong> i dispositivi del contratto. Deselezionandone
          qualcuno gli concedi un acquisto parziale: i dispositivi esclusi dovrà restituirli con la procedura
          di reso ordinaria.
        </p>
        <div className="rounded-lg bg-amber-50 border border-amber-200 p-3 mb-4 text-sm text-amber-900">
          Da Grenke acquistiamo comunque <strong>l&apos;intero contratto</strong>
          {pricingGrenke != null && <> (€ {pricingGrenke.toFixed(2)})</>}: la lista trasmessa a Grenke non cambia,
          cambia solo quanto paga il cliente. Per questo il prezzo al cliente non può scendere sotto
          quella cifra{pricingGrenke != null && <> — <strong>minimo € {pricingGrenke.toFixed(2)}</strong></>}.
        </div>

        {beniRiacquisto === null ? (
          <p className="text-sm text-stone">Caricamento…</p>
        ) : (
          <>
            <div className="space-y-2 mb-4">
              {beniRiacquisto.map(b => (
                <label key={b.indice} className="flex items-start gap-3 p-2 rounded-lg border border-border hover:bg-paper cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={b.incluso}
                    onChange={e => setBeniRiacquisto(beniRiacquisto.map(x =>
                      x.indice === b.indice ? { ...x, incluso: e.target.checked } : x))}
                  />
                  <span className="text-sm">
                    <span className="font-medium text-graphite">{b.descrizione}</span>
                    {b.seriale && <span className="text-stone"> — S/N {b.seriale}</span>}
                    {b.canone_unitario != null && <span className="text-stone"> — canone € {b.canone_unitario}</span>}
                  </span>
                </label>
              ))}
            </div>

            <div className="mb-4">
              <label className="block text-sm font-medium text-graphite mb-1">Prezzo al cliente (netto, €)</label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={prezzoParziale}
                onChange={e => setPrezzoParziale(e.target.value)}
                className="w-full px-3 py-2 border border-border rounded-lg text-sm"
              />
              <p className="text-xs text-stone mt-1">
                {beniRiacquisto.every(b => b.incluso)
                  ? <>Tutti i dispositivi inclusi: al salvataggio viene ripristinato il prezzo pieno{pricingPieno != null && <> di € {pricingPieno.toFixed(2)}</>}.</>
                  : <>Prezzo concordato per i soli dispositivi selezionati. Il prezzo pieno del contratto{pricingPieno != null && <> è € {pricingPieno.toFixed(2)}</>}.</>}
              </p>
            </div>

            {/* Margine in tempo reale: da Grenke paghiamo comunque tutto, quindi
                un prezzo parziale troppo basso porta la pratica in perdita. */}
            {pricingGrenke != null && Number.isFinite(Number(prezzoParziale)) && prezzoParziale !== '' && (() => {
              const margine = Number(prezzoParziale) - pricingGrenke;
              return (
                <div className={`rounded-lg border p-3 mb-4 text-sm ${margine < 0 ? 'bg-red-50 border-red-200 text-red-800' : 'bg-emerald-50 border-emerald-200 text-emerald-800'}`}>
                  Margine risultante: <strong>€ {margine.toFixed(2)}</strong>
                  {margine < 0 && <> — <strong>non salvabile</strong>: da Grenke paghiamo € {pricingGrenke.toFixed(2)} per l&apos;intero contratto,
                    e l&apos;acquisto parziale non può costare meno. Il prezzo minimo è € {pricingGrenke.toFixed(2)}.</>}
                </div>
              );
            })()}

            {beniRiacquisto.every(b => !b.incluso) && (
              <p className="text-sm text-loss mb-3">
                Non puoi escludere tutti i dispositivi: sarebbe una restituzione, non un riacquisto.
              </p>
            )}

            <div className="flex justify-end gap-3">
              <button onClick={() => setModalOpen(null)} className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper">
                Annulla
              </button>
              <button
                disabled={
                  actionLoading ||
                  beniRiacquisto.every(b => !b.incluso) ||
                  // Sotto il costo Grenke non si salva: lo blocca anche il
                  // server, ma scoprirlo dopo aver compilato tutto irrita.
                  (beniRiacquisto.some(b => !b.incluso) &&
                    pricingGrenke != null &&
                    Number(prezzoParziale) < pricingGrenke)
                }
                onClick={() => doAction(`/api/backoffice/pratiche-dettaglio/${id}/beni-riacquisto`, {
                  esclusi: beniRiacquisto.filter(b => !b.incluso).map(b => b.indice),
                  pricing_riacquisto: Number(prezzoParziale),
                })}
                className="px-4 py-2 text-sm rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 flex items-center gap-2"
              >
                {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
                Salva
              </button>
            </div>
          </>
        )}
      </Modal>

      {/* Registra pagamento (bonifico verificato) */}
      <Modal open={modalOpen === 'registra-pagamento'} title="Registra pagamento ricevuto" onClose={() => setModalOpen(null)}>
        <p className="text-sm text-stone mb-4">
          Confermi di aver <strong>verificato l'accredito del bonifico</strong> per il riacquisto di{' '}
          <strong>{pratica.cliente.ragione_sociale}</strong>? La pratica passerà in stato
          "Riacquisto pagato" e il cliente riceverà la ricevuta via email.
        </p>
        <div className="mb-4">
          <label className="block text-sm font-medium text-graphite mb-1">Riferimento bonifico (CRO/TRN, opzionale)</label>
          <input
            type="text"
            value={riferimentoBonifico}
            onChange={(e) => setRiferimentoBonifico(e.target.value)}
            placeholder="Es. TRN 1234567890"
            className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30"
          />
        </div>
        <div className="flex justify-end gap-3">
          <button
            onClick={() => setModalOpen(null)}
            className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper"
          >
            Annulla
          </button>
          <button
            disabled={actionLoading}
            onClick={async () => {
              const ok = await doAction(`/api/backoffice/pratiche-dettaglio/${id}/registra-pagamento`, {
                riferimento: riferimentoBonifico.trim() || undefined,
              });
              if (ok) festeggiaIncasso();
            }}
            className="px-4 py-2 text-sm rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 flex items-center gap-2"
          >
            {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
            Conferma incasso
          </button>
        </div>
      </Modal>

      {/* Decisione manuale */}
      <Modal open={modalOpen === 'decisione-manuale'} title="Decisione manuale" onClose={() => setModalOpen(null)}>
        <div className="space-y-3 mb-4">
          <div>
            <label className="block text-sm font-medium text-graphite mb-2">Opzione</label>
            <div className="space-y-2">
              {(['RINNOVO', 'RIACQUISTO', 'CONTATTO', 'RESTITUZIONE'] as const).map((opt) => (
                <label
                  key={opt}
                  className={`flex items-center gap-2.5 px-3 py-2 rounded-lg border cursor-pointer transition-colors ${
                    decisioneScelta === opt ? 'border-flex bg-flex/5' : 'border-border hover:bg-paper'
                  }`}
                >
                  <input
                    type="radio"
                    name="decisione"
                    value={opt}
                    checked={decisioneScelta === opt}
                    onChange={() => setDecisioneScelta(opt)}
                    className="accent-flex"
                  />
                  <span className="text-sm">{opt.charAt(0) + opt.slice(1).toLowerCase()}</span>
                </label>
              ))}
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium text-graphite mb-1">Note (facoltative)</label>
            <textarea
              value={decisioneNote}
              onChange={(e) => setDecisioneNote(e.target.value)}
              rows={2}
              placeholder="Note aggiuntive..."
              className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30 resize-none"
            />
          </div>
        </div>
        <div className="flex justify-end gap-3">
          <button
            onClick={() => setModalOpen(null)}
            className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper"
          >
            Annulla
          </button>
          <button
            disabled={actionLoading || !decisioneScelta}
            onClick={() =>
              doAction(`/api/backoffice/pratiche-dettaglio/${id}/decisione-manuale`, {
                decisione: decisioneScelta,
                ...(decisioneNote.trim() ? { note: decisioneNote.trim() } : {}),
              })
            }
            className="px-4 py-2 text-sm rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 flex items-center gap-2"
          >
            {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
            Conferma
          </button>
        </div>
      </Modal>

      {/* Modifica email / PEC */}
      <Modal open={modalOpen === 'modifica-contatti'} title="Modifica email / PEC" onClose={() => setModalOpen(null)}>
        <p className="text-sm text-stone mb-4">
          I contatti appartengono al cliente <strong>{pratica.cliente.ragione_sociale}</strong>:
          la modifica vale per tutte le sue pratiche e per le prossime comunicazioni.
        </p>
        <div className="space-y-3 mb-5">
          <div>
            <label className="block text-sm font-medium text-graphite mb-1">Email</label>
            <input
              type="email"
              value={contattiEmail}
              onChange={(e) => setContattiEmail(e.target.value)}
              placeholder="nome@azienda.it"
              className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-graphite mb-1">PEC</label>
            <input
              type="email"
              value={contattiPec}
              onChange={(e) => setContattiPec(e.target.value)}
              placeholder="nome@pec.azienda.it (vuoto = nessuna PEC)"
              className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30"
            />
          </div>
        </div>
        <div className="flex justify-end gap-3">
          <button
            onClick={() => setModalOpen(null)}
            className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper"
          >
            Annulla
          </button>
          <button
            disabled={actionLoading || !contattiEmail.trim()}
            onClick={() =>
              doAction(`/api/backoffice/pratiche-dettaglio/${id}/modifica-contatti`, {
                email: contattiEmail.trim(),
                pec: contattiPec.trim(),
              })
            }
            className="px-4 py-2 text-sm rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 flex items-center gap-2"
          >
            {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
            Salva contatti
          </button>
        </div>
      </Modal>

      {/* Elimina pratica */}
      <Modal open={modalOpen === 'elimina-pratica'} title="Elimina pratica" onClose={() => setModalOpen(null)}>
        <p className="text-sm text-stone mb-3">
          Eliminare definitivamente la pratica <strong className="font-mono">{pratica.contratto_nsm_id}</strong> di{' '}
          <strong>{pratica.cliente.ragione_sociale}</strong>?
        </p>
        <p className="text-sm text-red-600 mb-5">
          Verranno cancellati anche comunicazioni, decisioni, richieste di contatto e storico.
          L'operazione non è reversibile. Le pratiche con pagamento completato non sono eliminabili.
        </p>
        <div className="flex justify-end gap-3">
          <button
            onClick={() => setModalOpen(null)}
            className="px-4 py-2 text-sm rounded-lg border border-border hover:bg-paper"
          >
            Annulla
          </button>
          <button
            disabled={actionLoading}
            onClick={handleEliminaPratica}
            className="px-4 py-2 text-sm rounded-lg bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 flex items-center gap-2"
          >
            {actionLoading && <Loader2 className="w-4 h-4 animate-spin" />}
            Elimina definitivamente
          </button>
        </div>
      </Modal>
    </div>
  );
}

/* ================================================================== */
/*  Action button                                                      */
/* ================================================================== */

function ActionBtn({
  icon,
  label,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className="w-full flex items-center gap-2 px-3 py-2 text-sm rounded-lg border border-border bg-card hover:bg-paper text-graphite transition-colors"
    >
      {icon}
      {label}
    </button>
  );
}

/* ================================================================== */
/*  Tab: Panoramica                                                    */
/* ================================================================== */

function TabPanoramica({
  pratica,
  beni,
  badge,
  note,
  setNote,
  salvaNote,
  salvandoNote,
}: {
  pratica: Pratica;
  beni: string[];
  badge: { bg: string; label: string };
  note: string;
  setNote: (v: string) => void;
  salvaNote: () => void;
  salvandoNote: boolean;
}) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
      {/* Dati cliente */}
      <div className="bg-card rounded-xl border border-border p-5">
        <h3 className="text-sm font-semibold text-graphite mb-3">Dati cliente</h3>
        <dl className="space-y-2 text-sm">
          <Row label="Ragione sociale" value={pratica.cliente.ragione_sociale} />
          <Row label="P.IVA" value={pratica.cliente.piva} />
          <Row label="Codice fiscale" value={pratica.cliente.codice_fiscale} />
          <Row label="Email" value={pratica.cliente.email} />
          <Row label="PEC" value={pratica.cliente.pec} />
          <Row label="Telefono" value={pratica.cliente.telefono} />
          <Row
            label="Indirizzo"
            value={
              [pratica.cliente.indirizzo_sede, pratica.cliente.cap, pratica.cliente.citta, pratica.cliente.provincia]
                .filter(Boolean)
                .join(', ') || '—'
            }
          />
        </dl>
      </div>

      {/* Dati contratto */}
      <div className="bg-card rounded-xl border border-border p-5">
        <h3 className="text-sm font-semibold text-graphite mb-3">Calcolo economico</h3>
        <dl className="space-y-2 text-sm">
          <Row label="Ns. costo (acquisto da Grenke)" value={formatEur(pratica.pricing_grenke)} />
          <Row label="Prezzo riacquisto cliente" value={formatEur(pratica.pricing_riacquisto)} prezzo />
          <Row label="Margine lordo" value={formatEur(pratica.margine_lordo)} highlight />
          {/* Le tre righe dello sconto per nuovo contratto: sono le cifre da
              dire al cliente al telefono, prima che la firma ci sia. Se lo
              sconto non e' applicabile restano vuote, invece di far credere a
              un'offerta che non possiamo fare. */}
          {(() => {
            const sc = pratica.sconto_nuovo_noleggio;
            const vuoto = '\u2014';
            return (
              <>
                <Row
                  label={`Valore sconto in caso di sottoscrizione nuovo contratto${sc.applicabile ? ` (${sc.percentuale_corrente}%)` : ''}`}
                  value={sc.applicabile ? formatEur(sc.sconto_euro_potenziale) : vuoto}
                  highlight={sc.applicabile}
                />
                <Row
                  label="Prezzo al cliente in caso di sottoscrizione nuovo contratto"
                  value={sc.applicabile ? formatEur(sc.netto_potenziale) : vuoto}
                  prezzo={sc.applicabile}
                />
                <Row
                  label="Margine lordo in caso di sottoscrizione nuovo contratto"
                  value={sc.applicabile ? formatEur(sc.margine_scontato) : vuoto}
                  highlight={sc.applicabile}
                />
              </>
            );
          })()}
        </dl>
        {!pratica.sconto_nuovo_noleggio.applicabile && (
          <p className="text-xs text-stone mt-3">
            {pratica.sconto_nuovo_noleggio.prezzo_concordato
              ? 'Prezzo concordato a mano: lo sconto per nuovo contratto non si applica.'
              : "Data limite superata: lo sconto per nuovo contratto non \u00e8 pi\u00f9 proponibile."}
          </p>
        )}
      </div>


      {/* Appunti: esito di una telefonata, un accordo preso, un promemoria.
          In cima perche' e' cio' che serve sapere prima di richiamare. */}
      <div className="bg-card rounded-xl border border-border p-5">
        <div className="flex items-center justify-between mb-3">
          <h3 className="text-sm font-semibold text-graphite">Note</h3>
          {note !== (pratica.note ?? '') && (
            <button
              onClick={salvaNote}
              disabled={salvandoNote}
              className="px-3 py-1.5 text-xs rounded-lg bg-flex text-white hover:bg-flex-dark disabled:opacity-50 flex items-center gap-1.5"
            >
              {salvandoNote ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
              Salva
            </button>
          )}
        </div>
        <textarea
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={4}
          maxLength={5000}
          placeholder="Esito della telefonata, accordi presi, cosa fare al prossimo contatto…"
          className="w-full border border-border rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-flex/30 resize-y"
        />
        <p className="text-xs text-stone mt-2">
          Le vedono tutti quelli che aprono la pratica, e nella lista l&apos;icona diventa gialla.
          Ogni modifica resta nel registro attivit&agrave;.
        </p>
      </div>

      {/* Contratto */}
      <div className="bg-card rounded-xl border border-border p-5">
        <h3 className="text-sm font-semibold text-graphite mb-3">Dati contratto</h3>
        <dl className="space-y-2 text-sm">
          <Row label="Contratto NSM" value={pratica.contratto_nsm_id} mono />
          <Row label="Contratto Grenke" value={pratica.contratto_grenke_id} mono />
          <Row label="Data stipula" value={formatDate(pratica.data_stipula)} />
          <Row label="Scadenza" value={formatDate(pratica.data_scadenza)} />
          <Row label="Canone mensile" value={formatEur(pratica.canone_mensile)} />
          <Row label="Numero mesi" value={String(pratica.numero_mesi)} />
          <Row label="Monte canoni" value={formatEur(pratica.monte_canoni)} />
          <Row label="Agenzia" value={pratica.agenzia || '—'} />
          <Row label="Agente" value={pratica.agente || '—'} />
          {beni.length > 0 && (
            <div className="flex flex-col sm:flex-row sm:gap-3 pt-1">
              <dt className="text-stone sm:w-40 shrink-0">Beni</dt>
              <dd className="text-graphite">
                <ul className="list-disc list-inside">
                  {beni.map((b, i) => (
                    <li key={i}>{b}</li>
                  ))}
                </ul>
              </dd>
            </div>
          )}
        </dl>
      </div>

      {/* Stato corrente */}
      <div className="bg-card rounded-xl border border-border p-5">
        <h3 className="text-sm font-semibold text-graphite mb-3">Stato corrente</h3>
        <div className="space-y-3 text-sm">
          <div>
            <span className="text-stone text-xs uppercase tracking-wide">Stato</span>
            <div className="mt-1">
              <span className={`inline-flex items-center px-3 py-1 rounded-full text-xs font-medium ${badge.bg}`}>
                {badge.label}
              </span>
            </div>
          </div>
          <div>
            <span className="text-stone text-xs uppercase tracking-wide">Origine</span>
            <p className="text-graphite mt-0.5">{pratica.origine || '—'}</p>
          </div>
          <div>
            <span className="text-stone text-xs uppercase tracking-wide">Agente assegnato</span>
            <p className="text-graphite mt-0.5">
              {pratica.agente_assegnato
                ? `${pratica.agente_assegnato.nome} ${pratica.agente_assegnato.cognome}`
                : '— Nessuno —'}
            </p>
            {pratica.agente_assegnato?.email && (
              <p className="text-stone text-xs">{pratica.agente_assegnato.email}</p>
            )}
          </div>
          {pratica.agente_originario && (
            <div>
              <span className="text-stone text-xs uppercase tracking-wide">Agente originario</span>
              <p className="text-graphite mt-0.5">
                {pratica.agente_originario.nome} {pratica.agente_originario.cognome}
              </p>
            </div>
          )}

          {/* Decisioni */}
          {pratica.decisioni.length > 0 && (
            <div className="pt-2 border-t">
              <span className="text-stone text-xs uppercase tracking-wide">Decisioni registrate</span>
              <div className="mt-2 space-y-2">
                {pratica.decisioni.map((d, i) => (
                  <div key={i} className="bg-paper rounded-lg p-3 text-xs">
                    <div className="flex justify-between items-center">
                      <span className="font-medium text-graphite">{d.opzione_scelta}</span>
                      <span className="text-stone">{formatDateTime(d.created_at)}</span>
                    </div>
                    <div className="text-stone mt-1">
                      OTP: {d.otp_verificato ? 'verificato' : 'non verificato'} ({d.otp_metodo})
                    </div>
                    {d.note_cliente && <p className="text-graphite mt-1 italic">{d.note_cliente}</p>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Pagamenti */}
          {pratica.pagamenti.length > 0 && (
            <div className="pt-2 border-t">
              <span className="text-stone text-xs uppercase tracking-wide">Pagamenti</span>
              <div className="mt-2 space-y-2">
                {pratica.pagamenti.map((p, i) => (
                  <div key={i} className="bg-paper rounded-lg p-3 text-xs flex justify-between items-center">
                    <div>
                      <span className="font-medium text-graphite">{formatEur(p.importo_totale)}</span>
                      <span className="text-stone ml-2">{p.metodo}</span>
                    </div>
                    <div className="text-right">
                      <span
                        className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${
                          p.stato === 'COMPLETATO'
                            ? 'bg-ok text-ok-text'
                            : p.stato === 'FALLITO'
                            ? 'bg-danger text-danger-text'
                            : 'bg-warn text-warn-text'
                        }`}
                      >
                        {p.stato}
                      </span>
                      <div className="text-stone mt-0.5">{formatDateTime(p.data_iniziato)}</div>
                      {linkStripe(p) && (
                        <a
                          href={linkStripe(p)!}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 mt-1 text-flex hover:underline"
                          title="Apre la transazione sulla dashboard Stripe"
                        >
                          Verifica su Stripe
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/* ================================================================== */
/*  Tab: Timeline                                                      */
/* ================================================================== */

function TabTimeline({ timeline }: { timeline: TimelineEntry[] }) {
  if (!timeline || timeline.length === 0) {
    return (
      <div className="bg-card rounded-xl border border-border p-8 text-center text-stone text-sm">
        Nessun evento nella timeline.
      </div>
    );
  }

  return (
    <div className="relative">
      {/* Vertical line */}
      <div className="absolute left-5 top-0 bottom-0 w-px bg-border" />

      <div className="space-y-4">
        {timeline.map((entry, i) => (
          <div key={i} className="relative pl-12">
            {/* Icon bubble */}
            <div className="absolute left-2.5 top-3 w-5 h-5 flex items-center justify-center rounded-full bg-white border border-border">
              {timelineIcon(entry.tipo)}
            </div>

            <div className={`rounded-lg border p-4 ${timelineColor(entry.tipo)}`}>
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 mb-1">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wide text-stone">{entry.tipo}</span>
                  {entry.sottotipo && (
                    <span className="text-xs text-stone">/ {entry.sottotipo}</span>
                  )}
                </div>
                <span className="text-xs text-stone">{formatDateTime(entry.data)}</span>
              </div>
              <p className="text-sm text-graphite">{entry.dettaglio}</p>
              {entry.canale && (
                <p className="text-xs text-stone mt-1">Canale: {entry.canale}</p>
              )}
              {entry.esito && (
                <p className="text-xs text-stone mt-1">
                  <strong>Esito:</strong> {entry.esito}
                </p>
              )}
              {entry.note && (
                <p className="text-xs text-stone mt-1 italic">Note: {entry.note}</p>
              )}
              {entry.assegnato && (
                <p className="text-xs text-stone mt-1">Assegnato a: {entry.assegnato}</p>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ================================================================== */
/*  Tab: Richieste contatto                                            */
/* ================================================================== */

function TabRichieste({
  richieste,
  onSegnaRichiamato,
  richiamatoLoading,
}: {
  richieste: RichiestaContatto[];
  onSegnaRichiamato: (id: string) => void;
  richiamatoLoading: string | null;
}) {
  if (!richieste || richieste.length === 0) {
    return (
      <div className="bg-card rounded-xl border border-border p-8 text-center text-stone text-sm">
        Nessuna richiesta di contatto.
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {richieste.map((r) => {
        const isRichiamato = r.stato === 'RICHIAMATO';
        return (
          <div key={r.id} className="bg-card rounded-xl border border-border p-5">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-3">
              <div className="flex items-center gap-2">
                <Phone className="w-4 h-4 text-gray-400" />
                <span className="font-medium text-graphite">{r.nome_referente || 'Referente non specificato'}</span>
              </div>
              <span
                className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                  isRichiamato
                    ? 'bg-ok text-ok-text'
                    : 'bg-warn text-warn-text'
                }`}
              >
                {r.stato}
              </span>
            </div>

            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5 text-sm mb-3">
              {r.telefono && <Row label="Telefono" value={r.telefono} />}
              {r.fascia_oraria && <Row label="Fascia oraria" value={r.fascia_oraria} />}
              {r.modalita_preferita && <Row label="Modalita" value={r.modalita_preferita} />}
              {r.origine && <Row label="Origine" value={r.origine} />}
              {r.agente_assegnato && (
                <Row
                  label="Agente assegnato"
                  value={`${r.agente_assegnato.nome} ${r.agente_assegnato.cognome}`}
                />
              )}
              {r.data_richiamato && <Row label="Data richiamato" value={formatDateTime(r.data_richiamato)} />}
            </dl>

            {r.note && (
              <p className="text-xs text-stone italic mb-3">Note: {r.note}</p>
            )}

            <button
              disabled={isRichiamato || richiamatoLoading === r.id}
              onClick={() => onSegnaRichiamato(r.id)}
              className={`flex items-center gap-2 px-3 py-1.5 text-sm rounded-lg transition-colors ${
                isRichiamato
                  ? 'bg-gray-100 text-gray-400 cursor-not-allowed'
                  : 'bg-flex text-white hover:bg-flex-dark disabled:opacity-50'
              }`}
            >
              {richiamatoLoading === r.id && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {isRichiamato ? 'Gia richiamato' : 'Segna come richiamato'}
            </button>
          </div>
        );
      })}
    </div>
  );
}

/* ================================================================== */
/*  Tab: Audit log                                                     */
/* ================================================================== */

function TabAudit({ contrattoId }: { contrattoId: string }) {
  const [eventi, setEventi] = useState<any[]>([]);
  const [verifica, setVerifica] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  useEffect(() => {
    const headers: Record<string, string> = {};
    const raw = localStorage.getItem('nsm_user');
    if (raw) { try { headers['x-user-id'] = JSON.parse(raw).id; } catch {} }

    Promise.all([
      fetch(`/api/backoffice/pratiche-dettaglio/${contrattoId}/audit`, { headers, credentials: 'include' }).then(r => r.ok ? r.json() : []),
      fetch(`/api/backoffice/pratiche-dettaglio/${contrattoId}/audit/verify`, { headers, credentials: 'include' }).then(r => r.ok ? r.json() : null),
    ]).then(([ev, ver]) => {
      setEventi(ev);
      setVerifica(ver);
      setLoading(false);
    }).catch(() => setLoading(false));
  }, [contrattoId]);

  const toggleExpand = (id: string) => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  if (loading) return <div className="text-center py-8 text-stone text-sm">Caricamento audit log...</div>;

  return (
    <div className="space-y-4">
      {verifica && (
        <div className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium ${
          verifica.integra
            ? 'bg-ok text-ok-text border border-ok-border'
            : 'bg-danger text-danger-text border border-danger-border'
        }`}>
          <span>{verifica.integra ? '✓' : '⚠'}</span>
          <span>
            {verifica.integra
              ? `Catena verificata — ${verifica.eventi} eventi`
              : `Catena rotta — ${verifica.errore_al_evento_N}`}
          </span>
        </div>
      )}

      {eventi.length === 0 ? (
        <div className="bg-paper rounded-xl border border-dashed border-border p-8 text-center">
          <p className="text-stone text-sm">Nessun evento audit registrato</p>
        </div>
      ) : (
        <div className="border border-border rounded-xl overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-paper border-b text-left text-stone">
                <th className="px-4 py-2 font-medium">Timestamp</th>
                <th className="px-4 py-2 font-medium">Attore</th>
                <th className="px-4 py-2 font-medium">Azione</th>
                <th className="px-4 py-2 font-medium">Dati</th>
              </tr>
            </thead>
            <tbody>
              {eventi.map((ev: any) => {
                const isOpen = expanded.has(ev.id);
                let dati: Record<string, unknown> = {};
                try { dati = JSON.parse(ev.dati_json); } catch {}
                return (
                  <tr key={ev.id} className="border-b last:border-b-0 hover:bg-paper">
                    <td className="px-4 py-2 text-stone whitespace-nowrap font-mono text-xs">
                      {new Date(ev.timestamp).toLocaleString('it-IT')}
                    </td>
                    <td className="px-4 py-2">
                      <span className={`inline-block px-2 py-0.5 rounded text-xs font-medium ${
                        ev.attore_tipo === 'CLIENTE' ? 'bg-flex-light text-flex-dark' :
                        ev.attore_tipo === 'BACKOFFICE' ? 'bg-outlier text-outlier-text' :
                        'bg-paper text-stone'
                      }`}>{ev.attore_tipo}</span>
                    </td>
                    <td className="px-4 py-2 font-medium text-graphite">{ev.azione}</td>
                    <td className="px-4 py-2">
                      <button
                        onClick={() => toggleExpand(ev.id)}
                        className="text-flex hover:text-flex-dark text-xs underline"
                      >
                        {isOpen ? 'Nascondi' : 'Mostra'}
                      </button>
                      {isOpen && (
                        <pre className="mt-2 text-xs bg-paper rounded p-2 max-w-md overflow-x-auto whitespace-pre-wrap font-mono">
                          {JSON.stringify(dati, null, 2)}
                        </pre>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="flex justify-end">
        <a
          href={`/api/admin/audit/export/${contrattoId}`}
          className="text-sm text-flex hover:text-flex-dark underline"
          target="_blank"
          rel="noreferrer"
        >
          Esporta PDF audit
        </a>
      </div>
    </div>
  );
}

/* ================================================================== */
/*  Shared row component                                               */
/* ================================================================== */

function Row({
  label,
  value,
  mono,
  highlight,
  prezzo,
}: {
  label: string;
  value: string;
  mono?: boolean;
  highlight?: boolean;
  // I due prezzi di acquisto, prima e dopo lo sconto: vanno letti insieme e
  // devono saltare all'occhio fra le altre righe del riquadro.
  prezzo?: boolean;
}) {
  return (
    <div className="flex flex-col sm:flex-row sm:gap-3">
      <dt className="text-stone sm:w-40 shrink-0">{label}</dt>
      {/* min-w-0 permette alla cella di restringersi sotto la larghezza del
          contenuto (in flex non accade da sola), break-words spezza le stringhe
          senza spazi: PEC ed email lunghe uscivano dal riquadro. */}
      <dd
        className={`min-w-0 break-words ${mono ? 'font-mono text-xs' : ''} ${
          prezzo ? 'font-bold text-loss' : highlight ? 'font-semibold text-ok-text' : 'text-graphite'
        }`}
      >
        {value || '—'}
      </dd>
    </div>
  );
}
