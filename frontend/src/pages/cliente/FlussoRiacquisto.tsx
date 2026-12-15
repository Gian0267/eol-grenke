import { useEffect, useReducer, useRef, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import {
  ArrowLeft,
  CheckCircle2,
  XCircle,
  Download,
  Loader2,
  Shield,
  Mail,
  Smartphone,
  CreditCard,
  Landmark,
  MessageCircleQuestion,
  Phone,
  CalendarClock,
} from 'lucide-react';

const API_BASE = '';

// ---- Types ----
interface PraticaData {
  cliente: { ragione_sociale: string };
  contratto: { numero_nsm: string; numero_grenke: string; data_scadenza: string; beni: string[]; stato: string; riacquisto_parziale: boolean; beni_riacquisto: string[]; beni_da_restituire: string[] };
  economica: { pricing_riacquisto: number; pricing_riacquisto_iva: number; pricing_riacquisto_totale: number };
}

interface ConfigPagamento {
  pagamento_intestatario?: string;
  pagamento_iban?: string;
  pagamento_banca?: string;
}

type Step = 'STEP_A' | 'STEP_A_CONTATTO' | 'STEP_B_OTP_SCELTA' | 'STEP_B_OTP_VERIFICA' | 'STEP_DIFFERITO' | 'STEP_TERMINE_SCADUTO' | 'STEP_C' | 'STEP_D' | 'STEP_BONIFICO_OK' | 'STEP_E_SUCCESSO' | 'STEP_E_FALLIMENTO';

type Action =
  | { type: 'SCEGLI_CONTATTATEMI' }
  | { type: 'CONTATTO_INVIATO' }
  | { type: 'SCEGLI_PROCEDI' }
  | { type: 'OTP_INVIATO'; metodo: 'EMAIL' }
  | { type: 'OTP_VERIFICATO'; decisione_id: string }
  | { type: 'PAGAMENTO_DIFFERITO'; data_pagamento: string }
  | { type: 'TERMINE_PAGAMENTO_SCADUTO'; ultimo_giorno: string | null }
  | { type: 'PAGAMENTO_DISPONIBILE'; decisione_id: string }
  | { type: 'SCEGLI_METODO'; metodo: 'FABRICK' | 'STRIPE'; session_id: string }
  | { type: 'PAGAMENTO_SUCCESSO'; pagamento_id: string; fattura_path: string }
  | { type: 'PAGAMENTO_FALLITO' }
  | { type: 'BONIFICO_DICHIARATO' }
  | { type: 'RIPROVA' };

interface State {
  step: Step;
  tcAccettati: boolean;
  metodoOtp: 'EMAIL' | null;
  decisione_id: string | null;
  data_pagamento: string | null;
  /** Ultimo giorno per pagare (AAAA-MM-GG, ora di Roma), quando e' trascorso. */
  termine_scaduto: string | null;
  metodo_pagamento: 'FABRICK' | 'STRIPE' | null;
  session_id: string | null;
  pagamento_id: string | null;
  fattura_path: string | null;
}

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'SCEGLI_CONTATTATEMI':
      return { ...state, step: 'STEP_A_CONTATTO' };
    case 'CONTATTO_INVIATO':
      return { ...state, step: 'STEP_A_CONTATTO' };
    case 'SCEGLI_PROCEDI':
      return { ...state, step: 'STEP_B_OTP_SCELTA' };
    case 'OTP_INVIATO':
      return { ...state, step: 'STEP_B_OTP_VERIFICA', metodoOtp: action.metodo };
    case 'OTP_VERIFICATO':
      return { ...state, step: 'STEP_C', decisione_id: action.decisione_id };
    case 'PAGAMENTO_DIFFERITO':
      return { ...state, step: 'STEP_DIFFERITO', data_pagamento: action.data_pagamento };
    case 'TERMINE_PAGAMENTO_SCADUTO':
      return { ...state, step: 'STEP_TERMINE_SCADUTO', termine_scaduto: action.ultimo_giorno };
    case 'PAGAMENTO_DISPONIBILE':
      return { ...state, step: 'STEP_C', decisione_id: action.decisione_id };
    case 'SCEGLI_METODO':
      return { ...state, step: 'STEP_D', metodo_pagamento: action.metodo, session_id: action.session_id };
    case 'PAGAMENTO_SUCCESSO':
      return { ...state, step: 'STEP_E_SUCCESSO', pagamento_id: action.pagamento_id, fattura_path: action.fattura_path };
    case 'PAGAMENTO_FALLITO':
      return { ...state, step: 'STEP_E_FALLIMENTO' };
    case 'BONIFICO_DICHIARATO':
      return { ...state, step: 'STEP_BONIFICO_OK' };
    case 'RIPROVA':
      return { ...state, step: 'STEP_C', session_id: null, metodo_pagamento: null };
    default:
      return state;
  }
}

const initialState: State = {
  step: 'STEP_A',
  tcAccettati: false,
  metodoOtp: null,
  decisione_id: null,
  data_pagamento: null,
  termine_scaduto: null,
  metodo_pagamento: null,
  session_id: null,
  pagamento_id: null,
  fattura_path: null,
};

/** '2026-12-15' → '15/12/2026', senza passare da un istante (niente fuso orario). */
function giornoIt(giorno: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(giorno);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : giorno;
}

function formatEur(n: number): string {
  return n.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ---- Step labels for progress bar ----
const STEP_MAP: Record<Step, number> = {
  STEP_A: 1, STEP_A_CONTATTO: 1,
  STEP_B_OTP_SCELTA: 2, STEP_B_OTP_VERIFICA: 2,
  STEP_DIFFERITO: 3,
  STEP_TERMINE_SCADUTO: 3,
  STEP_C: 3, STEP_D: 4,
  STEP_BONIFICO_OK: 5,
  STEP_E_SUCCESSO: 5, STEP_E_FALLIMENTO: 5,
};

export default function FlussoRiacquisto() {
  const { token } = useParams<{ token: string }>();
  const [state, dispatch] = useReducer(reducer, initialState);
  const [pratica, setPratica] = useState<PraticaData | null>(null);
  const [configPagamento, setConfigPagamento] = useState<ConfigPagamento | null>(null);
  const [ibanCopiato, setIbanCopiato] = useState(false);
  const [loading, setLoading] = useState(true);
  const [errore, setErrore] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Se la carta e' disponibile il cliente sceglie prima carta o bonifico,
  // altrimenti va dritto alla schermata del bonifico.
  const [metodoScelto, setMetodoScelto] = useState<'CARTA' | 'BONIFICO' | null>(null);
  // Lo decide il server, pratica per pratica. null = risposta non ancora arrivata.
  const [cartaDisponibile, setCartaDisponibile] = useState<boolean | null>(null);
  // Ultimo giorno per pagare, deroga del backoffice compresa (dal server)
  const [terminePagamento, setTerminePagamento] = useState<string | null>(null);

  // Contatto form
  const [contattoNome, setContattoNome] = useState('');
  const [contattoTel, setContattoTel] = useState('');
  const [contattoFascia, setContattoFascia] = useState<'MATTINA' | 'POMERIGGIO' | 'INDIFFERENTE'>('INDIFFERENTE');
  const [contattoInviato, setContattoInviato] = useState(false);

  // T&C + OTP
  const [tcAccettati, setTcAccettati] = useState(false);
  const [codiceOtp, setCodiceOtp] = useState('');
  const [countdown, setCountdown] = useState(600);
  const otpInputRef = useRef<HTMLInputElement>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Fetch pratica + config pagamento + check stato riacquisto
  useEffect(() => {
    if (!token) return;
    const headers = { Authorization: `Bearer ${token}` };

    fetch(`${API_BASE}/api/cliente/configurazione`, { headers })
      .then(r => r.ok ? r.json() as Promise<ConfigPagamento> : null)
      .then(cfg => { if (cfg) setConfigPagamento(cfg); })
      .catch(() => {});

    fetch(`${API_BASE}/api/cliente/pratica`, { headers })
      .then(r => r.ok ? r.json() : Promise.reject(new Error('Errore caricamento')))
      .then(data => {
        setPratica(data);
        // Decisione di riacquisto gia' presa: si riprende da dove si era rimasti,
        // saltando la schermata di prenotazione. DECISIONE_RIACQUISTO_IN_CORSO lo
        // imposta il flusso cliente, DECISIONE_RIACQUISTO il backoffice quando
        // registra la decisione al posto del cliente: considerarne solo uno
        // rimandava questi clienti alla prenotazione, dove il backend rifiutava
        // lo stato con "Stato pratica non valido per riacquisto".
        if (data.contratto.stato === 'DECISIONE_RIACQUISTO_IN_CORSO'
          || data.contratto.stato === 'DECISIONE_RIACQUISTO') {
          fetch(`${API_BASE}/api/cliente/decisione/riacquisto/stato`, { headers })
            .then(r => r.ok ? r.json() : null)
            .then(statoData => {
              if (!statoData) return;
              if (statoData.stato === 'PAGAMENTO_DISPONIBILE') {
                dispatch({ type: 'PAGAMENTO_DISPONIBILE', decisione_id: statoData.decisione_id });
              } else if (statoData.stato === 'PAGAMENTO_DIFFERITO') {
                dispatch({ type: 'PAGAMENTO_DIFFERITO', data_pagamento: statoData.data_pagamento });
              } else if (statoData.stato === 'BONIFICO_DICHIARATO') {
                dispatch({ type: 'BONIFICO_DICHIARATO' });
              } else if (statoData.stato === 'TERMINE_PAGAMENTO_SCADUTO') {
                dispatch({ type: 'TERMINE_PAGAMENTO_SCADUTO', ultimo_giorno: statoData.termine_pagamento?.ultimo_giorno ?? null });
              }
            });
        }
      })
      .catch(err => setErrore(err.message))
      .finally(() => setLoading(false));
  }, [token]);

  // Alla schermata di pagamento si chiede al server se per QUESTA pratica la
  // carta e' disponibile. Si chiede qui, e non al caricamento, perche' ci si
  // arriva anche subito dopo l'OTP, quando la decisione e' appena nata.
  // Se la richiesta fallisce resta il bonifico.
  useEffect(() => {
    if (!token || state.step !== 'STEP_C') return;
    let superata = false;
    fetch(`${API_BASE}/api/cliente/decisione/riacquisto/stato`, { headers: { Authorization: `Bearer ${token}` } })
      .then(r => r.ok ? r.json() : null)
      .then(d => {
        if (superata) return;
        setCartaDisponibile(d?.carta_disponibile === true);
        setTerminePagamento(d?.termine_pagamento?.ultimo_giorno ?? null);
      })
      .catch(() => { if (!superata) setCartaDisponibile(false); });
    return () => { superata = true; };
  }, [token, state.step]);

  // OTP timer
  useEffect(() => {
    if (state.step === 'STEP_B_OTP_VERIFICA') {
      timerRef.current = setInterval(() => {
        setCountdown(prev => {
          if (prev <= 1) { if (timerRef.current) clearInterval(timerRef.current); return 0; }
          return prev - 1;
        });
      }, 1000);
      otpInputRef.current?.focus();
    }
    return () => { if (timerRef.current) clearInterval(timerRef.current); };
  }, [state.step]);

  // ---- API calls ----
  const apiCall = async (url: string, body: object) => {
    const res = await fetch(`${API_BASE}${url}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.errore || 'Errore');
    return data;
  };

  const handleIniziaContattatemi = async () => {
    if (!contattoNome.trim() || !contattoTel.trim()) {
      setErrore('Nome e telefono sono obbligatori');
      return;
    }
    setSubmitting(true); setErrore(null);
    try {
      await apiCall('/api/cliente/decisione/riacquisto/inizia', {
        choice: 'contattatemi',
        nome: contattoNome,
        telefono: contattoTel,
        fascia_oraria: contattoFascia,
      });
      setContattoInviato(true);
      dispatch({ type: 'CONTATTO_INVIATO' });
    } catch (err: any) { setErrore(err.message); }
    finally { setSubmitting(false); }
  };

  const handleIniziaProcedi = async () => {
    setSubmitting(true); setErrore(null);
    try {
      await apiCall('/api/cliente/decisione/riacquisto/inizia', { choice: 'procedi' });
      dispatch({ type: 'SCEGLI_PROCEDI' });
    } catch (err: any) { setErrore(err.message); }
    finally { setSubmitting(false); }
  };

  const handleInviaOtp = async (metodo: 'EMAIL') => {
    setSubmitting(true); setErrore(null);
    try {
      await apiCall('/api/cliente/decisione/riacquisto/richiedi-otp', { metodo });
      setCountdown(600);
      dispatch({ type: 'OTP_INVIATO', metodo });
    } catch (err: any) { setErrore(err.message); }
    finally { setSubmitting(false); }
  };

  const handleVerificaOtp = async () => {
    if (codiceOtp.length !== 6 || !state.metodoOtp) return;
    setSubmitting(true); setErrore(null);
    try {
      const data = await apiCall('/api/cliente/decisione/riacquisto/conferma-tc', {
        codice: codiceOtp,
        metodo: state.metodoOtp,
      });
      if (timerRef.current) clearInterval(timerRef.current);
      if (data.pagamento_differito) {
        dispatch({ type: 'PAGAMENTO_DIFFERITO', data_pagamento: data.data_pagamento });
      } else if (data.pagamento_scaduto) {
        dispatch({ type: 'TERMINE_PAGAMENTO_SCADUTO', ultimo_giorno: data.termine_pagamento?.ultimo_giorno ?? null });
      } else {
        dispatch({ type: 'OTP_VERIFICATO', decisione_id: data.decisione_id });
      }
    } catch (err: any) { setErrore(err.message); }
    finally { setSubmitting(false); }
  };

  const handleScegliMetodo = async (metodo: 'FABRICK' | 'STRIPE') => {
    setSubmitting(true); setErrore(null);
    try {
      const data = await apiCall('/api/cliente/decisione/riacquisto/scegli-metodo', { metodo });
      if (data.redirect_url && /^https?:\/\//.test(data.redirect_url)) {
        // Stripe reale: si prosegue sulla pagina ospitata da loro, dove il
        // cliente inserisce la carta. L'esito lo conferma il webhook.
        window.location.href = data.redirect_url;
        return;
      }
      dispatch({ type: 'SCEGLI_METODO', metodo, session_id: data.session_id });
    } catch (err: any) { setErrore(err.message); }
    finally { setSubmitting(false); }
  };

  const handleBonificoDichiarato = async () => {
    setSubmitting(true); setErrore(null);
    try {
      await apiCall('/api/cliente/decisione/riacquisto/bonifico-dichiarato', {});
      dispatch({ type: 'BONIFICO_DICHIARATO' });
    } catch (err: any) { setErrore(err.message); }
    finally { setSubmitting(false); }
  };

  const handleCopiaIban = () => {
    const iban = configPagamento?.pagamento_iban || '';
    navigator.clipboard?.writeText(iban).then(() => {
      setIbanCopiato(true);
      setTimeout(() => setIbanCopiato(false), 2500);
    }).catch(() => {});
  };

  const handleSimulaPagamento = async (esito: 'success' | 'failure') => {
    if (!state.session_id || !state.metodo_pagamento) return;
    setSubmitting(true); setErrore(null);
    try {
      const res = await fetch(
        `${API_BASE}/api/pagamenti/callback/${state.metodo_pagamento.toLowerCase()}/${state.session_id}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ esito }),
        },
      );
      const data = await res.json();
      if (!res.ok) throw new Error(data.errore || 'Errore callback');

      if (data.stato === 'COMPLETATO') {
        dispatch({ type: 'PAGAMENTO_SUCCESSO', pagamento_id: data.pagamento_id || '', fattura_path: data.fattura_path || '' });
      } else {
        dispatch({ type: 'PAGAMENTO_FALLITO' });
      }
    } catch (err: any) { setErrore(err.message); }
    finally { setSubmitting(false); }
  };

  const formatCountdown = () => {
    const m = Math.floor(countdown / 60);
    const s = countdown % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  };

  // ---- Render ----
  if (loading) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <div className="animate-pulse text-gray-500">Caricamento...</div>
      </div>
    );
  }

  if (!pratica) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-xl border p-8 max-w-md text-center">
          <p className="text-red-600">{errore || 'Impossibile caricare la pratica'}</p>
        </div>
      </div>
    );
  }

  const currentStep = STEP_MAP[state.step];

  return (
    <div className="min-h-screen bg-gray-50">
      <header className="bg-[#1a3a52] text-white">
        <div className="max-w-2xl mx-auto px-4 py-4 flex items-center gap-3">
          <Link to={`/pratica/${token}`} className="text-white/70 hover:text-white">
            <ArrowLeft className="w-5 h-5" />
          </Link>
          <div>
            <h1 className="text-lg font-semibold">Riacquisto del bene</h1>
            <p className="text-sm text-white/70">{pratica.cliente.ragione_sociale}</p>
          </div>
        </div>
      </header>

      {/* Progress bar — nascosta nella schermata "Scelta confermata" (pagamento
          differito): il cliente ha finito la sua parte, gli step residui
          riprenderanno quando si aprirà la finestra di pagamento */}
      {state.step !== 'STEP_DIFFERITO' && (
        <div className="max-w-2xl mx-auto px-4 pt-6">
          <div className="flex items-center gap-1 mb-6">
            {[1, 2, 3, 4, 5].map(s => (
              <div key={s} className={`h-1.5 flex-1 rounded-full transition-colors ${s <= currentStep ? 'bg-[#2563eb]' : 'bg-gray-200'}`} />
            ))}
          </div>
        </div>
      )}

      <main className={`max-w-2xl mx-auto px-4 pb-12 ${state.step === 'STEP_DIFFERITO' ? 'pt-6' : ''}`}>
        {errore && (
          <div className="bg-red-50 border border-red-200 text-red-700 rounded-lg p-3 text-sm mb-4">{errore}</div>
        )}

        {/* ===== STEP A — Hai dubbi? ===== */}
        {state.step === 'STEP_A' && (
          <div className="space-y-6">
            <div className="bg-white rounded-xl border p-6">
              <h2 className="font-semibold text-[#1a3a52] text-lg mb-4">Stai prenotando l'acquisto di</h2>
              <ul className="space-y-2 mb-6">
                {/* Con l'acquisto parziale il cliente compra solo i dispositivi
                    concordati: mostrarli tutti gli farebbe credere il contrario. */}
                {(pratica.contratto.riacquisto_parziale ? pratica.contratto.beni_riacquisto : pratica.contratto.beni).map((bene, i) => (
                  <li key={i} className="flex items-center gap-2 text-sm">
                    <CreditCard className="w-4 h-4 text-blue-400 flex-shrink-0" />
                    <span>{bene}</span>
                  </li>
                ))}
              </ul>

              {pratica.contratto.riacquisto_parziale && (
                <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 mb-6 text-sm">
                  <p className="font-semibold text-amber-900 mb-1">Da restituire a fine contratto</p>
                  <p className="text-amber-900 mb-2">{pratica.contratto.beni_da_restituire.join(', ')}</p>
                  <p className="text-amber-900">
                    Questi dispositivi non rientrano nell'acquisto e vanno spediti a Integra Systems Srl,
                    Via Tunisia 5, 10093 Collegno (TO), previa disattivazione di Find My iPhone o Samsung Knox
                    e reset del dispositivo. Le spese di spedizione sono a carico del cliente.
                  </p>
                </div>
              )}

              <div className="bg-blue-50 rounded-lg p-4 space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="text-gray-600">Prezzo netto</span>
                  <span className="font-medium">&euro; {formatEur(pratica.economica.pricing_riacquisto)}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-gray-600">IVA 22%</span>
                  <span className="font-medium">&euro; {formatEur(pratica.economica.pricing_riacquisto_iva)}</span>
                </div>
                <div className="border-t border-blue-200 pt-2 flex justify-between">
                  <span className="font-semibold text-[#1a3a52]">Totale</span>
                  <span className="font-bold text-[#2563eb] text-lg">&euro; {formatEur(pratica.economica.pricing_riacquisto_totale)}</span>
                </div>
              </div>
            </div>

            {/* Box Hai dubbi? */}
            <div className="bg-white rounded-xl border-2 border-blue-200 p-6">
              <div className="flex items-start gap-3 mb-4">
                <MessageCircleQuestion className="w-7 h-7 text-[#2563eb] flex-shrink-0 mt-0.5" />
                <div>
                  <h3 className="font-semibold text-[#1a3a52] text-lg">Hai dubbi?</h3>
                  <p className="text-sm text-gray-600 mt-1">
                    Sappiamo che potresti volerci conoscere meglio prima di completare il pagamento.
                    Vuoi chiarire qualcosa prima di procedere?
                  </p>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  onClick={() => dispatch({ type: 'SCEGLI_CONTATTATEMI' })}
                  className="border-2 border-[#ca8a04] text-[#ca8a04] font-medium py-3 px-4 rounded-lg hover:bg-yellow-50 transition-colors flex items-center justify-center gap-2"
                >
                  <Phone className="w-4 h-4" /> Si, contattatemi prima
                </button>
                <button
                  onClick={handleIniziaProcedi}
                  disabled={submitting}
                  className="bg-[#2563eb] text-white font-medium py-3 px-4 rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                  No, confermo la prenotazione
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ===== STEP A — Form contatto ===== */}
        {state.step === 'STEP_A_CONTATTO' && !contattoInviato && (
          <div className="space-y-6">
            <div className="bg-white rounded-xl border p-6">
              <h2 className="font-semibold text-[#1a3a52] text-lg mb-4">Richiedi un contatto</h2>
              <p className="text-sm text-gray-600 mb-6">
                Un nostro consulente ti richiamera per chiarire tutti i tuoi dubbi prima del pagamento.
              </p>

              <div className="space-y-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Nome referente *</label>
                  <input
                    type="text"
                    value={contattoNome}
                    onChange={e => setContattoNome(e.target.value)}
                    className="w-full border rounded-lg px-3 py-2 text-sm focus:border-[#2563eb] focus:outline-none"
                    placeholder="Mario Rossi"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-1">Telefono *</label>
                  <input
                    type="tel"
                    value={contattoTel}
                    onChange={e => setContattoTel(e.target.value)}
                    className="w-full border rounded-lg px-3 py-2 text-sm focus:border-[#2563eb] focus:outline-none"
                    placeholder="+39 333 1234567"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 mb-2">Fascia oraria preferita</label>
                  <div className="flex gap-3">
                    {(['MATTINA', 'POMERIGGIO', 'INDIFFERENTE'] as const).map(f => (
                      <label key={f} className="flex items-center gap-1.5 text-sm cursor-pointer">
                        <input
                          type="radio"
                          name="fascia"
                          checked={contattoFascia === f}
                          onChange={() => setContattoFascia(f)}
                          className="w-4 h-4"
                        />
                        {f === 'MATTINA' ? 'Mattina' : f === 'POMERIGGIO' ? 'Pomeriggio' : 'Indifferente'}
                      </label>
                    ))}
                  </div>
                </div>
              </div>
            </div>

            <button
              onClick={handleIniziaContattatemi}
              disabled={submitting}
              className="w-full bg-[#ca8a04] text-white py-3 rounded-lg font-medium hover:bg-yellow-700 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Phone className="w-4 h-4" />}
              Invia richiesta di contatto
            </button>
          </div>
        )}

        {state.step === 'STEP_A_CONTATTO' && contattoInviato && (
          <div className="space-y-6">
            <div className="bg-white rounded-xl border p-6 text-center">
              <CheckCircle2 className="w-16 h-16 text-[#16a34a] mx-auto mb-4" />
              <h2 className="font-semibold text-[#1a3a52] text-xl mb-2">Richiesta inviata</h2>
              <p className="text-sm text-gray-600">
                Ti contatteremo a breve. Riceverai un'email per riprendere il pagamento quando vorrai.
              </p>
            </div>
          </div>
        )}

        {/* ===== STEP B — T&C + OTP ===== */}
        {state.step === 'STEP_B_OTP_SCELTA' && (
          <div className="space-y-6">
            <div className="bg-white rounded-xl border p-6">
              <h2 className="font-semibold text-[#1a3a52] text-lg mb-4">Termini e condizioni di riacquisto</h2>
              <div className="bg-gray-50 rounded-lg p-4 max-h-48 overflow-y-auto text-xs text-gray-600 leading-relaxed mb-4">
                <p className="mb-2"><strong>CONDIZIONI GENERALI DI RIACQUISTO BENI</strong></p>
                <p className="mb-2">Con la presente accettazione, il Cliente conferma la volonta di riacquistare i beni oggetto del contratto di locazione operativa, al prezzo indicato (acconto), con le seguenti condizioni:</p>
                <p className="mb-2">1. Il pagamento dell'acconto non comporta l'immediato trasferimento di proprieta del bene, che avverra alla data T+11 dalla scadenza del contratto Grenke.</p>
                <p className="mb-2">2. La fattura elettronica sara emessa tramite Sistema di Interscambio (SDI) dall'ERP aziendale entro i termini di legge.</p>
                <p className="mb-2">3. Alla conferma del pagamento verra generata una ricevuta di conferma (non fiscale).</p>
                <p className="mb-2">4. I beni vengono ceduti nello stato di fatto in cui si trovano al momento della scadenza del contratto.</p>
                <p className="mb-2">5. Integra Systems Srl non presta garanzia sui beni ceduti, fatta salva la garanzia di legge per vizi occulti.</p>
                <p>6. Il presente accordo e soggetto alla legge italiana. Per qualsiasi controversia sara competente il Foro di Torino.</p>
              </div>

              <label className="flex items-start gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={tcAccettati}
                  onChange={e => setTcAccettati(e.target.checked)}
                  className="mt-0.5 w-5 h-5 rounded border-gray-300"
                />
                <span className="text-sm text-gray-700">
                  Dichiaro di aver letto e accettato le condizioni generali di riacquisto.
                </span>
              </label>
            </div>

            {tcAccettati && (
              <div className="bg-white rounded-xl border p-6 text-center">
                <Shield className="w-12 h-12 text-[#1a3a52] mx-auto mb-4" />
                <h2 className="font-semibold text-[#1a3a52] text-lg mb-2">Verifica la tua identita</h2>
                <p className="text-sm text-gray-600 mb-6">
                  Per confermare il riacquisto, inviamo un codice di verifica a 6 cifre.
                </p>

                <div className="w-full">
                  <button
                    onClick={() => handleInviaOtp('EMAIL')}
                    disabled={submitting}
                    className="w-full border-2 border-[#2563eb] rounded-xl p-5 text-center hover:bg-blue-50 transition-colors disabled:opacity-50"
                  >
                    <Mail className="w-8 h-8 text-[#2563eb] mx-auto mb-2" />
                    <p className="font-semibold text-[#2563eb]">Ricevi via Email</p>
                  </button>
                </div>

                {submitting && (
                  <div className="flex items-center justify-center gap-2 text-sm text-gray-500 mt-4">
                    <Loader2 className="w-4 h-4 animate-spin" /> Invio in corso...
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* STEP B — OTP verifica */}
        {state.step === 'STEP_B_OTP_VERIFICA' && (
          <div className="space-y-6">
            <div className="bg-white rounded-xl border p-6 text-center">
              <h2 className="font-semibold text-[#1a3a52] text-lg mb-2">Inserisci il codice</h2>
              <p className="text-sm text-gray-600 mb-6">
                Abbiamo inviato un codice a 6 cifre via email.
              </p>

              <input
                ref={otpInputRef}
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={6}
                value={codiceOtp}
                onChange={e => { setCodiceOtp(e.target.value.replace(/\D/g, '').slice(0, 6)); setErrore(null); }}
                className="w-64 mx-auto block text-center text-3xl tracking-[0.4em] pl-[0.4em] font-mono border-2 border-gray-300 rounded-lg py-3 focus:border-[#2563eb] focus:outline-none"
                placeholder="______"
              />

              <div className={`mt-4 text-sm ${countdown <= 60 ? 'text-red-500' : 'text-gray-500'}`}>
                {countdown > 0 ? `Codice valido per ${formatCountdown()}` : 'Codice scaduto'}
              </div>

              {import.meta.env.DEV && (
                <div className="mt-3 bg-amber-50 border border-amber-200 rounded-lg p-2 text-xs text-amber-700">
                  Modalita test: usa il codice <strong>123456</strong>
                </div>
              )}
            </div>

            <button
              onClick={handleVerificaOtp}
              disabled={codiceOtp.length !== 6 || submitting}
              className="w-full bg-[#2563eb] text-white py-3 rounded-lg font-medium disabled:opacity-40 disabled:cursor-not-allowed hover:bg-blue-700 transition-colors flex items-center justify-center gap-2"
            >
              {submitting ? <><Loader2 className="w-4 h-4 animate-spin" /> Verifica in corso...</> : 'Verifica codice'}
            </button>
          </div>
        )}

        {/* ===== STEP TERMINE SCADUTO — Decisione registrata, termine per pagare trascorso ===== */}
        {state.step === 'STEP_TERMINE_SCADUTO' && (
          <div className="bg-white rounded-xl border p-6 text-center">
            <CalendarClock className="w-16 h-16 text-amber-500 mx-auto mb-4" />
            <h2 className="font-semibold text-[#1a3a52] text-xl mb-2">Termine per il pagamento trascorso</h2>
            <p className="text-sm text-gray-600 mt-2">
              {state.termine_scaduto
                ? <>Il termine per il pagamento era il <strong>{giornoIt(state.termine_scaduto)}</strong> e non è più possibile pagare online.</>
                : <>Il termine per il pagamento è trascorso e non è più possibile pagare online.</>}
            </p>
            <p className="text-sm text-gray-600 mt-4">
              La tua decisione di acquisto resta registrata. Per assistenza contatta Noleggio Su Misura allo <strong>011 4557949</strong>.
            </p>
          </div>
        )}

        {/* ===== Termine per il pagamento (stesso giorno della mail di invito) ===== */}
        {state.step === 'STEP_C' && terminePagamento && (
          <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            Termine per il pagamento: <strong>{giornoIt(terminePagamento)}</strong> (entro fine giornata)
          </div>
        )}

        {/* ===== STEP DIFFERITO — Decisione confermata, pagamento a T-21 ===== */}
        {state.step === 'STEP_DIFFERITO' && (
          <div className="space-y-6">
            <div className="bg-white rounded-xl border p-6 text-center">
              <CalendarClock className="w-16 h-16 text-[#2563eb] mx-auto mb-4" />
              <h2 className="font-semibold text-[#1a3a52] text-xl mb-2">Scelta confermata</h2>
              <p className="text-sm text-gray-600 mt-2">
                La tua decisione di acquisto è stata registrata con successo.
              </p>
              <p className="text-sm text-gray-600 mt-4">
                Ti invieremo le <strong>istruzioni per il pagamento</strong> quando sarà disponibile, il giorno
                {' '}<strong className="text-[#2563eb]">
                  {state.data_pagamento ? new Date(state.data_pagamento).toLocaleDateString('it-IT', { day: '2-digit', month: 'long', year: 'numeric' }) : ''}
                </strong>,
                {' '}26 giorni prima della scadenza del contratto.
              </p>
            </div>

            <div className="bg-blue-50 rounded-xl border border-blue-200 p-5">
              <h3 className="font-semibold text-[#1a3a52] text-sm mb-3">Perche' il pagamento non e' immediato?</h3>
              <p className="text-sm text-gray-600">
                Per tua comodita, non ti chiediamo di pagare con largo anticipo.
                {' '}Ti invieremo una email con le istruzioni per completare il pagamento pochi giorni prima della scadenza del contratto.
              </p>
            </div>

            <div className="bg-white rounded-xl border p-5">
              <h3 className="font-semibold text-[#1a3a52] text-sm mb-3">Riepilogo</h3>
              <ul className="space-y-2 text-sm text-gray-700">
                <li className="flex justify-between">
                  <span>Prezzo netto</span>
                  <span className="font-medium">&euro; {formatEur(pratica.economica.pricing_riacquisto)}</span>
                </li>
                <li className="flex justify-between">
                  <span>IVA 22%</span>
                  <span className="font-medium">&euro; {formatEur(pratica.economica.pricing_riacquisto_iva)}</span>
                </li>
                <li className="flex justify-between border-t pt-2">
                  <span className="font-semibold">Totale</span>
                  <span className="font-bold text-[#2563eb]">&euro; {formatEur(pratica.economica.pricing_riacquisto_totale)}</span>
                </li>
              </ul>
            </div>
          </div>
        )}

        {state.step === 'STEP_C' && cartaDisponibile === null && (
          <div className="flex items-center justify-center gap-2 text-sm text-gray-500 py-8">
            <Loader2 className="w-4 h-4 animate-spin" /> Caricamento metodi di pagamento...
          </div>
        )}

        {/* ===== STEP C (bonifico) — Dati bancari per il pagamento ===== */}
        {state.step === 'STEP_C' && (cartaDisponibile === false || metodoScelto === 'BONIFICO') && (
          <div className="space-y-6">
            <div className="bg-white rounded-xl border p-6 text-center">
              <Landmark className="w-12 h-12 text-[#2563eb] mx-auto mb-3" />
              <h2 className="font-semibold text-[#1a3a52] text-lg mb-2">Paga con bonifico bancario</h2>
              <p className="text-sm text-gray-600">
                Totale da pagare: <strong className="text-[#2563eb]">&euro; {formatEur(pratica.economica.pricing_riacquisto_totale)}</strong>
              </p>
            </div>

            <div className="bg-white rounded-xl border p-6">
              <h3 className="font-semibold text-[#1a3a52] text-sm mb-4 uppercase tracking-wide">Coordinate bancarie</h3>
              <dl className="space-y-3 text-sm">
                <div>
                  <dt className="text-gray-400">Intestatario</dt>
                  <dd className="font-medium text-[#1a3a52]">{configPagamento?.pagamento_intestatario || 'Integra Systems S.r.l.'}</dd>
                </div>
                <div>
                  <dt className="text-gray-400">IBAN</dt>
                  <dd className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono font-semibold text-[#1a3a52] text-base break-all">{configPagamento?.pagamento_iban || 'IT96S0853001002000000267119'}</span>
                    <button
                      onClick={handleCopiaIban}
                      className="text-xs px-2 py-1 rounded border border-[#2563eb] text-[#2563eb] hover:bg-blue-50 transition-colors"
                    >
                      {ibanCopiato ? 'Copiato ✓' : 'Copia'}
                    </button>
                  </dd>
                </div>
                <div>
                  <dt className="text-gray-400">Banca</dt>
                  <dd className="font-medium text-[#1a3a52]">{configPagamento?.pagamento_banca || 'Banca d\'Alba'}</dd>
                </div>
                <div>
                  <dt className="text-gray-400">Importo</dt>
                  <dd className="font-medium text-[#1a3a52]">&euro; {formatEur(pratica.economica.pricing_riacquisto_totale)}</dd>
                </div>
                <div>
                  <dt className="text-gray-400">Causale</dt>
                  <dd className="font-medium text-[#1a3a52]">Riacquisto contratto {pratica.contratto.numero_grenke}</dd>
                </div>
              </dl>
            </div>

            <div className="bg-blue-50 rounded-xl border border-blue-200 p-5 text-sm text-gray-700">
              Esegui il bonifico dalla tua banca con i dati indicati sopra, poi premi il pulsante qui sotto.
              Verificheremo l'accredito e ti invieremo la ricevuta via email.
            </div>

            <button
              onClick={handleBonificoDichiarato}
              disabled={submitting}
              className="w-full bg-[#2563eb] text-white py-3 rounded-lg font-medium hover:bg-blue-700 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
              Ho effettuato il bonifico
            </button>
          </div>
        )}

        {/* ===== STEP BONIFICO OK — Bonifico dichiarato, in attesa di verifica ===== */}
        {state.step === 'STEP_BONIFICO_OK' && (
          <div className="space-y-6">
            <div className="bg-white rounded-xl border p-6 text-center">
              <CheckCircle2 className="w-16 h-16 text-[#16a34a] mx-auto mb-4" />
              <h2 className="font-semibold text-[#1a3a52] text-xl mb-2">Grazie, bonifico registrato</h2>
              <p className="text-sm text-gray-600">
                Abbiamo registrato la tua dichiarazione di pagamento di
                {' '}<strong>&euro; {formatEur(pratica.economica.pricing_riacquisto_totale)}</strong>.
              </p>
              <p className="text-sm text-gray-600 mt-3">
                Verificheremo l'accredito sul nostro conto nei prossimi giorni lavorativi:
                appena confermato riceverai la <strong>ricevuta di pagamento via email</strong>.
              </p>
            </div>

            <Link
              to={`/pratica/${token}`}
              className="block text-center text-sm text-gray-500 hover:underline"
            >
              Torna alla tua pratica
            </Link>
          </div>
        )}

        {/* ===== STEP C (online) — Scelta metodo pagamento ===== */}
        {state.step === 'STEP_C' && cartaDisponibile === true && metodoScelto === null && (
          <div className="space-y-6">
            <div className="bg-white rounded-xl border p-6 text-center">
              <h2 className="font-semibold text-[#1a3a52] text-lg mb-2">Scegli il metodo di pagamento</h2>
              <p className="text-sm text-gray-600">
                Totale da pagare: <strong className="text-[#2563eb]">&euro; {formatEur(pratica.economica.pricing_riacquisto_totale)}</strong>
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <button
                onClick={() => handleScegliMetodo('STRIPE')}
                disabled={submitting}
                className="bg-white border-2 border-[#7c3aed] rounded-xl p-6 text-center hover:bg-purple-50 transition-colors disabled:opacity-50"
              >
                <CreditCard className="w-10 h-10 text-[#7c3aed] mx-auto mb-3" />
                <p className="font-bold text-[#7c3aed] text-lg">Carta di credito</p>
                <p className="text-sm text-gray-500 mt-1">Pagamento immediato</p>
                <p className="text-xs text-gray-400 mt-2">Visa, Mastercard, American Express</p>
              </button>

              <button
                onClick={() => setMetodoScelto('BONIFICO')}
                disabled={submitting}
                className="bg-white border-2 border-[#2563eb] rounded-xl p-6 text-center hover:bg-blue-50 transition-colors disabled:opacity-50"
              >
                <Landmark className="w-10 h-10 text-[#2563eb] mx-auto mb-3" />
                <p className="font-bold text-[#2563eb] text-lg">Bonifico bancario</p>
                <p className="text-sm text-gray-500 mt-1">Ti mostriamo l'IBAN</p>
                <p className="text-xs text-gray-400 mt-2">Conferma entro 1-2 giorni lavorativi</p>
              </button>
            </div>

            {submitting && (
              <div className="flex items-center justify-center gap-2 text-sm text-gray-500">
                <Loader2 className="w-4 h-4 animate-spin" /> Inizializzazione pagamento...
              </div>
            )}
          </div>
        )}

        {/* ===== STEP D — Mock pagamento ===== */}
        {state.step === 'STEP_D' && (
          <div className="space-y-6">
            <div className="bg-white rounded-xl border p-6 text-center">
              <div className={`w-16 h-16 rounded-full mx-auto mb-4 flex items-center justify-center ${
                state.metodo_pagamento === 'FABRICK' ? 'bg-blue-100' : 'bg-purple-100'
              }`}>
                {state.metodo_pagamento === 'FABRICK'
                  ? <Landmark className="w-8 h-8 text-[#2563eb]" />
                  : <CreditCard className="w-8 h-8 text-[#7c3aed]" />
                }
              </div>
              <h2 className="font-semibold text-[#1a3a52] text-lg mb-1">
                {state.metodo_pagamento === 'FABRICK' ? 'Pagamento Fabrick' : 'Pagamento Stripe'}
              </h2>
              <p className="text-sm text-gray-500 mb-2">
                {state.metodo_pagamento === 'FABRICK' ? 'Bonifico istantaneo' : 'Carta di credito / debito'}
              </p>
              <p className="text-2xl font-bold text-[#1a3a52] mb-6">
                &euro; {formatEur(pratica.economica.pricing_riacquisto_totale)}
              </p>

              {/* Mock UI */}
              <div className="bg-gray-50 rounded-lg p-4 mb-6">
                <p className="text-xs text-gray-400 mb-3 uppercase tracking-wider">Simulazione ambiente di test</p>
                {state.metodo_pagamento === 'FABRICK' ? (
                  <div className="space-y-2 text-sm text-left">
                    <div className="bg-white border rounded p-2"><span className="text-gray-400">IBAN:</span> IT60X0542811101000000123456</div>
                    <div className="bg-white border rounded p-2"><span className="text-gray-400">Beneficiario:</span> Integra Systems Srl</div>
                    <div className="bg-white border rounded p-2"><span className="text-gray-400">Causale:</span> Riacquisto {pratica.contratto.numero_nsm}</div>
                  </div>
                ) : (
                  <div className="space-y-2 text-sm text-left">
                    <div className="bg-white border rounded p-2"><span className="text-gray-400">Numero carta:</span> 4242 4242 4242 4242</div>
                    <div className="flex gap-2">
                      <div className="bg-white border rounded p-2 flex-1"><span className="text-gray-400">Scadenza:</span> 12/28</div>
                      <div className="bg-white border rounded p-2 flex-1"><span className="text-gray-400">CVC:</span> 123</div>
                    </div>
                  </div>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <button
                  onClick={() => handleSimulaPagamento('success')}
                  disabled={submitting}
                  className="bg-[#16a34a] text-white py-3 rounded-lg font-medium hover:bg-green-700 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                  Simula successo
                </button>
                <button
                  onClick={() => handleSimulaPagamento('failure')}
                  disabled={submitting}
                  className="bg-[#dc2626] text-white py-3 rounded-lg font-medium hover:bg-red-700 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <XCircle className="w-4 h-4" />}
                  Simula fallimento
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ===== STEP E — Successo ===== */}
        {state.step === 'STEP_E_SUCCESSO' && (
          <div className="space-y-6">
            <div className="bg-white rounded-xl border p-6 text-center">
              <CheckCircle2 className="w-16 h-16 text-[#16a34a] mx-auto mb-4" />
              <h2 className="font-semibold text-[#1a3a52] text-xl mb-2">Pagamento completato</h2>
              <p className="text-sm text-gray-600">
                Il pagamento di <strong>&euro; {formatEur(pratica.economica.pricing_riacquisto_totale)}</strong> e' stato registrato con successo.
              </p>
            </div>

            <a
              href={`${API_BASE}/api/cliente/decisione/pdf?token=${token}`}
              className="w-full bg-[#2563eb] text-white py-3 rounded-lg font-medium hover:bg-blue-700 transition-colors flex items-center justify-center gap-2"
            >
              <Download className="w-5 h-5" /> Scarica ricevuta di pagamento
            </a>

            <div className="bg-white rounded-xl border p-6">
              <h3 className="font-semibold text-[#1a3a52] mb-3">Prossimi passi</h3>
              <ul className="space-y-3 text-sm text-gray-700">
                <li className="flex gap-3">
                  <span className="w-6 h-6 rounded-full bg-blue-100 text-blue-600 text-xs font-bold flex items-center justify-center flex-shrink-0">1</span>
                  <span>Riceverai la fattura elettronica tramite SDI entro i termini di legge.</span>
                </li>
                <li className="flex gap-3">
                  <span className="w-6 h-6 rounded-full bg-blue-100 text-blue-600 text-xs font-bold flex items-center justify-center flex-shrink-0">2</span>
                  <span>Il bene sara tuo alla scadenza del contratto (T+11 dalla data di scadenza).</span>
                </li>
              </ul>
            </div>
          </div>
        )}

        {/* ===== STEP E — Fallimento ===== */}
        {state.step === 'STEP_E_FALLIMENTO' && (
          <div className="space-y-6">
            <div className="bg-white rounded-xl border p-6 text-center">
              <XCircle className="w-16 h-16 text-[#dc2626] mx-auto mb-4" />
              <h2 className="font-semibold text-[#1a3a52] text-xl mb-2">Pagamento non riuscito</h2>
              <p className="text-sm text-gray-600">
                Il pagamento non e' andato a buon fine. Nessun addebito e' stato effettuato.
              </p>
            </div>

            <button
              onClick={() => dispatch({ type: 'RIPROVA' })}
              className="w-full bg-[#2563eb] text-white py-3 rounded-lg font-medium hover:bg-blue-700 transition-colors flex items-center justify-center gap-2"
            >
              Riprova il pagamento
            </button>

            <Link
              to={`/pratica/${token}`}
              className="block text-center text-sm text-gray-500 hover:underline"
            >
              Torna all'area cliente
            </Link>
          </div>
        )}
      </main>
    </div>
  );
}
