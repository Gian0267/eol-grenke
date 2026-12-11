import { useEffect, useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { differenceInCalendarDays, format, parseISO } from 'date-fns';
import { it } from 'date-fns/locale';
import { ArrowRight, Gift, ShoppingCart, Phone, RotateCcw, Clock, Building2, Sparkles } from 'lucide-react';

const API_BASE = '';

interface PraticaData {
  cliente: {
    ragione_sociale: string;
    piva: string;
    citta: string | null;
  };
  contratto: {
    numero_nsm: string;
    numero_grenke: string;
    data_scadenza: string;
    beni: string[];
    riacquisto_parziale: boolean;
    beni_riacquisto: string[];
    beni_da_restituire: string[];
    numero_mesi: number;
    stato: string;
  };
  nuovo_noleggio?: {
    disponibile: boolean;
    data_limite: string | null;
    percentuale: number;
    prezzo_scontato: number;
    risparmio: number;
    richiesto_il: string | null;
    link: string | null;
  };
  economica: {
    pricing_riacquisto: number;
    pricing_riacquisto_iva: number;
    pricing_riacquisto_totale: number;
    // Listino e sconto per nuovo noleggio: quando lo sconto e' maturato,
    // pricing_riacquisto E' gia' il prezzo scontato e prezzo_listino serve solo
    // a mostrare da quanto si parte.
    prezzo_listino?: number;
    sconto_euro?: number;
    sconto_attivo?: boolean;
    valore_gift_card: number;
    abilita_gift_card?: boolean;
  };
  // Giorno civile AAAA-MM-GG (ora di Roma) o null se il termine e' da verificare
  deadline_decisione: string | null;
  termine_scelta?: {
    ultimo_giorno: string | null;
    chiusura: string | null;
    scaduto: boolean;
    da_verificare: boolean;
  };
}

interface ConfigPubblica {
  abilita_gift_card: boolean;
  abilita_opzione_rinnovo?: boolean;
  titolo_opzione_rinnovo: string;
  desc_opzione_rinnovo: string;
  titolo_opzione_riacquisto: string;
  desc_opzione_riacquisto: string;
  titolo_opzione_contatto: string;
  desc_opzione_contatto: string;
  titolo_opzione_restituzione: string;
  desc_opzione_restituzione: string;
  testo_widget_chiamami: string;
  testo_avviso_proroga: string;
}

function formatEur(n: number): string {
  return n.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export default function AreaPratica() {
  const { token } = useParams<{ token: string }>();
  const navigate = useNavigate();
  const [data, setData] = useState<PraticaData | null>(null);
  const [config, setConfig] = useState<ConfigPubblica | null>(null);
  const [errore, setErrore] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!token) return;

    const headers = { Authorization: `Bearer ${token}` };

    Promise.all([
      fetch(`${API_BASE}/api/cliente/pratica`, { headers }).then(async (res) => {
        if (res.ok) return res.json();
        const body = await res.json().catch(() => ({}));
        if (body.codice === 'TOKEN_SCADUTO') {
          navigate(`/pratica/scaduta?token=${encodeURIComponent(token || '')}`, { replace: true });
          return null;
        }
        throw new Error(body.messaggio || 'Errore nel caricamento');
      }),
      fetch(`${API_BASE}/api/cliente/configurazione`, { headers })
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null),
    ])
      .then(([praticaJson, configJson]) => {
        if (praticaJson) setData(praticaJson);
        if (configJson) setConfig(configJson);
      })
      .catch((err) => setErrore(err.message))
      .finally(() => setLoading(false));
  }, [token, navigate]);

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <div className="animate-pulse text-muted-foreground">Caricamento pratica...</div>
      </div>
    );
  }

  if (errore || !data) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
        <div className="bg-white rounded-xl border p-8 max-w-md text-center">
          <div className="text-5xl mb-4">&#x274C;</div>
          <h1 className="text-xl font-bold text-[#1a3a52] mb-3">Accesso non valido</h1>
          <p className="text-gray-600">{errore || 'Impossibile caricare i dati della pratica.'}</p>
          <p className="text-sm text-gray-400 mt-6">Contatta NSM al 011 4557949</p>
        </div>
      </div>
    );
  }

  // Il termine e' un giorno civile: parseISO lo legge come data locale, cosi'
  // il cliente vede lo stesso giorno scritto nell'email in qualunque fuso.
  const ultimoGiorno = data.termine_scelta?.ultimo_giorno ?? data.deadline_decisione;
  const deadline = ultimoGiorno ? parseISO(ultimoGiorno) : null;
  const termineScaduto = data.termine_scelta?.scaduto ?? false;
  // Scelta ancora da fare: dopo il termine le opzioni non si offrono piu'
  // (il server le rifiuterebbe). Chi ha gia' scelto continua dal suo flusso.
  const senzaScelta = ['COMUNICAZIONE_INVIATA', 'IN_ATTESA_DECISIONE', 'LISTA_RICEVUTA', 'SILENZIO_PERDITA_DEFINITIVA']
    .includes(data.contratto.stato);
  const scelteChiuse = termineScaduto && senzaScelta;
  const giorniMancanti = deadline ? differenceInCalendarDays(deadline, new Date()) : 0;
  const deadlineColor =
    giorniMancanti > 30 ? 'text-green-600 bg-green-50' :
    giorniMancanti > 15 ? 'text-yellow-600 bg-yellow-50' :
    'text-red-600 bg-red-50';



  // Flag "Opzione Rinnovo attiva": se OFF la card rinnovo non viene mostrata
  // (l'opzione resta nel codice per una futura riattivazione da Impostazioni).
  const opzioneRinnovoAttiva = config?.abilita_opzione_rinnovo ?? true;

  const rinnovoBadges: { testo: string; stile: string }[] = [];

  rinnovoBadges.push({ testo: 'Consigliata', stile: 'bg-[#16a34a] text-white' });

  const opzioni = [
    ...(opzioneRinnovoAttiva ? [{
      id: 'rinnovo',
      titolo: config?.titolo_opzione_rinnovo || 'Fai un nuovo contratto con noi',
      descrizione: config?.desc_opzione_rinnovo || 'Prosegui con un nuovo contratto FLEX scegliendo dispositivi, quantità e durata in base alle tue esigenze.',
      icona: <Gift className="w-6 h-6" />,
      colore: 'border-[#16a34a]',
      bgColore: 'bg-green-50',
      testoColore: 'text-[#16a34a]',
      btnColore: 'bg-[#16a34a] hover:bg-green-700',
      badges: rinnovoBadges,
    }] : []),
    {
      id: 'riacquisto',
      titolo: config?.titolo_opzione_riacquisto || 'Prenota l\'acquisto del bene',
      // Con il riacquisto parziale la clausola "tutti i beni" e' falsa per
      // questo cliente: la sostituiamo con l'elenco effettivo di cosa acquista.
      descrizione: data.contratto.riacquisto_parziale
        ? `Acquisto riservato ai soli dispositivi concordati: ${data.contratto.beni_riacquisto.join(', ')}. NON paghi ora! Il pagamento ti sarà richiesto 26 giorni prima della scadenza del contratto.`
        : (config?.desc_opzione_riacquisto || 'Prenota l\'acquisto dei beni in locazione al prezzo di acquisto indicato. L\'acquisto riguarda tutti i beni del contratto: non è possibile acquistarne solo una parte. NON paghi ora! Il pagamento ti sarà richiesto 26 giorni prima della scadenza del contratto.'),
      icona: <ShoppingCart className="w-6 h-6" />,
      colore: 'border-[#2563eb]',
      bgColore: 'bg-blue-50',
      testoColore: 'text-[#2563eb]',
      btnColore: 'bg-[#2563eb] hover:bg-blue-700',
      badges: data.economica.sconto_attivo
        ? [
            { testo: `€ ${formatEur(data.economica.prezzo_listino ?? 0)}`, stile: 'bg-gray-100 text-gray-500 line-through' },
            { testo: `€ ${formatEur(data.economica.pricing_riacquisto)} + IVA`, stile: 'bg-emerald-100 text-emerald-800 font-semibold' },
            { testo: `risparmi € ${formatEur(data.economica.sconto_euro ?? 0)}`, stile: 'bg-emerald-50 text-emerald-700' },
          ]
        : [
            { testo: `€ ${formatEur(data.economica.pricing_riacquisto)} + IVA`, stile: 'bg-blue-100 text-blue-800' },
          ],
    },
    {
      id: 'contatto',
      titolo: config?.titolo_opzione_contatto || 'Contatto personalizzato',
      descrizione: config?.desc_opzione_contatto || 'Hai dubbi o esigenze particolari? Un nostro consulente ti ricontatterà.',
      icona: <Phone className="w-6 h-6" />,
      colore: 'border-[#ca8a04]',
      bgColore: 'bg-yellow-50',
      testoColore: 'text-[#ca8a04]',
      btnColore: 'bg-[#ca8a04] hover:bg-yellow-700',
      badges: [],
    },
    {
      id: 'restituzione',
      titolo: config?.titolo_opzione_restituzione || 'Restituisci i beni',
      descrizione: config?.desc_opzione_restituzione || 'Concludi il contratto e restituisci i beni alla società di noleggio.',
      icona: <RotateCcw className="w-6 h-6" />,
      colore: 'border-[#6b7280]',
      bgColore: 'bg-gray-50',
      testoColore: 'text-[#6b7280]',
      btnColore: 'bg-[#6b7280] hover:bg-gray-600',
      badges: [],
    },
  ];

  // Quarta opzione: acquisto a prezzo ridotto per chi attiva un nuovo noleggio.
  // Non porta a un flusso di decisione come le altre tre: apre una pagina che
  // registra la dichiarazione e consegna il link. Il link non compare da
  // nessun'altra parte, cosi' ogni registrazione resta attribuibile.
  const nn = data.nuovo_noleggio;
  if (nn?.disponibile) {
    opzioni.push({
      id: 'nuovo-noleggio',
      titolo: 'Acquista a prezzo ridotto e attiva un nuovo noleggio',
      descrizione: nn.data_limite
        ? `Se ordini un nuovo noleggio, la finanziaria lo approva e tu lo firmi entro il ${new Date(nn.data_limite).toLocaleDateString('it-IT')}, il prezzo di acquisto dei beni attuali è di € ${formatEur(nn.prezzo_scontato)} invece di € ${formatEur(data.economica.pricing_riacquisto)}. Fa fede la data della firma.`
        : '',
      icona: <Sparkles className="w-6 h-6" />,
      colore: 'border-[#0B7FA6]',
      bgColore: 'bg-cyan-50',
      testoColore: 'text-[#0B7FA6]',
      btnColore: 'bg-[#0B7FA6] hover:bg-[#075F7D]',
      badges: [
        { testo: `€ ${formatEur(nn.prezzo_scontato)} + IVA`, stile: 'bg-cyan-100 text-cyan-800 font-semibold' },
        { testo: `risparmi € ${formatEur(nn.risparmio)}`, stile: 'bg-cyan-50 text-cyan-700' },
      ],
    });
  }

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Header */}
      <header className="bg-[#1a3a52] text-white">
        <div className="max-w-4xl mx-auto px-4 py-5 flex items-center gap-3">
          <div className="bg-white rounded-lg px-2.5 py-1.5 flex items-center justify-center">
            <img src="/nsm-logo.png" alt="Noleggio Su Misura" className="h-6" />
          </div>
          <div>
            <h1 className="text-lg font-semibold">Area Cliente — Fine Contratto</h1>
            <p className="text-sm text-white/70">{data.cliente.ragione_sociale}</p>
          </div>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-4 py-6 space-y-6 pb-24">
        {/* Card dati pratica */}
        <div className="bg-white rounded-xl border p-5">
          <div className="flex items-center gap-2 mb-4">
            <Building2 className="w-5 h-5 text-[#1a3a52]" />
            <h2 className="font-semibold text-[#1a3a52]">Dati del contratto</h2>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-sm">
            <div>
              <span className="text-gray-500">Contratto NSM</span>
              <p className="font-medium">{data.contratto.numero_nsm}</p>
            </div>
            <div>
              <span className="text-gray-500">Contratto Grenke</span>
              <p className="font-medium">{data.contratto.numero_grenke}</p>
            </div>
            <div>
              <span className="text-gray-500">Scadenza contratto</span>
              <p className="font-medium">
                {format(new Date(data.contratto.data_scadenza), 'dd MMMM yyyy', { locale: it })}
              </p>
            </div>
            <div>
              <span className="text-gray-500">Durata</span>
              <p className="font-medium">{data.contratto.numero_mesi} mesi</p>
            </div>
            <div className="sm:col-span-2">
              <span className="text-gray-500">Beni in locazione</span>
              <p className="font-medium">{data.contratto.beni.join(', ') || 'Come da contratto'}</p>
            </div>
            {data.contratto.riacquisto_parziale && (
              <div className="sm:col-span-2 rounded-lg bg-blue-50 border border-blue-200 p-3">
                <p className="text-sm text-[#1a3a52]">
                  <strong>Acquisto parziale concordato.</strong> Puoi acquistare:{' '}
                  <strong>{data.contratto.beni_riacquisto.join(', ')}</strong>.
                </p>
                <p className="text-sm text-[#1a3a52] mt-1">
                  Da restituire a fine contratto: <strong>{data.contratto.beni_da_restituire.join(', ')}</strong>.
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Countdown: solo con un termine confermato */}
        {deadline && (
          <div className={`rounded-xl border p-4 flex items-center gap-3 ${termineScaduto ? 'text-red-600 bg-red-50' : deadlineColor}`}>
            <Clock className="w-5 h-5 flex-shrink-0" />
            <div>
              <p className="font-semibold">
                {termineScaduto
                  ? 'Il termine per la scelta è scaduto'
                  : giorniMancanti > 0
                    ? `Mancano ${giorniMancanti} giorni al termine per la scelta`
                    : 'Oggi è l\'ultimo giorno per la scelta'}
              </p>
              <p className="text-sm opacity-80">
                Scelta da comunicare entro il {format(deadline, 'dd MMMM yyyy', { locale: it })} (incluso)
              </p>
            </div>
          </div>
        )}

        {scelteChiuse && (
          <div className="bg-white rounded-xl border p-5 text-sm text-gray-700">
            Il termine per comunicare la scelta online è trascorso. Per informazioni sulla tua pratica
            contatta Noleggio Su Misura allo 011 4557949.
          </div>
        )}

        {/* 4 opzioni */}
        {!scelteChiuse && <div>
          <h2 className="font-semibold text-[#1a3a52] mb-4">Scegli cosa fare</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {opzioni.map((opzione) => (
              <div
                key={opzione.id}
                className={`bg-white rounded-xl border-2 ${opzione.colore} p-5 flex flex-col`}
              >
                <div className="flex items-start gap-3 mb-3">
                  <div className={`w-10 h-10 rounded-lg ${opzione.bgColore} ${opzione.testoColore} flex items-center justify-center flex-shrink-0`}>
                    {opzione.icona}
                  </div>
                  <div className="flex-1 min-w-0">
                    <h3 className={`font-semibold ${opzione.testoColore}`}>{opzione.titolo}</h3>
                    {opzione.badges.length > 0 && (
                      <div className="flex flex-wrap gap-1.5 mt-1.5">
                        {opzione.badges.map((badge, i) => (
                          <span
                            key={i}
                            className={`text-xs font-medium px-2 py-0.5 rounded-full ${badge.stile}`}
                          >
                            {badge.testo}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
                <p className="text-sm text-gray-600 mb-4 flex-1">{opzione.descrizione}</p>
                <Link
                  to={`/pratica/${token}/${opzione.id}`}
                  className={`${opzione.btnColore} text-white text-sm font-medium py-2.5 px-4 rounded-lg flex items-center justify-center gap-2 transition-colors`}
                >
                  Scegli <ArrowRight className="w-4 h-4" />
                </Link>
              </div>
            ))}
          </div>
        </div>}

        {/* Footer info */}
        <p className="text-center text-xs text-gray-400 pt-4">
          Noleggio Su Misura — Integra Systems Srl — 011 4557949
        </p>
      </main>
    </div>
  );
}
