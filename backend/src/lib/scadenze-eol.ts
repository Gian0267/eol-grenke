const formatoRoma = new Intl.DateTimeFormat('it-IT', {
  timeZone: 'Europe/Rome',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export const GIORNI_PRIMA_PER_SCELTA = 30;

export interface TermineScelta {
  ultimoGiorno: string;
  chiusuraEsclusiva: Date;
}

function dataIstante(d: Date): number {
  const ms = d.getTime();
  if (!Number.isFinite(ms)) throw new RangeError('Data non valida');
  return ms;
}

function partiRoma(d: Date) {
  dataIstante(d);
  const parti = new Map(formatoRoma.formatToParts(d).map(({ type, value }) => [type, value]));
  return {
    giorno: `${parti.get('year')}-${parti.get('month')}-${parti.get('day')}`,
    ora: `${parti.get('hour')}:${parti.get('minute')}:${parti.get('second')}`,
  };
}

function giornoCivileUtc(giorno: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(giorno)) throw new RangeError('Giorno non valido');
  const data = new Date(`${giorno}T00:00:00.000Z`);
  if (!Number.isFinite(data.getTime()) || data.toISOString().slice(0, 10) !== giorno) {
    throw new RangeError('Giorno non valido');
  }
  return data;
}

export function giornoRoma(data: Date): string {
  return partiRoma(data).giorno;
}

// Si sommano giorni di calendario su una rappresentazione UTC del solo giorno.
// Il risultato rappresenta una data civile e non un istante del server.
export function spostaGiorno(giorno: string, giorni: number): string {
  if (!Number.isSafeInteger(giorni)) throw new RangeError('Numero di giorni non valido');
  const data = giornoCivileUtc(giorno);
  data.setUTCDate(data.getUTCDate() + giorni);
  return data.toISOString().slice(0, 10);
}

/**
 * L'istante in cui a Roma sono `ora` del `giorno` ('2026-12-12', '03:00:00').
 * RangeError per un orario che a Roma non esiste (l'ora saltata al passaggio
 * all'ora legale).
 */
export function istanteRoma(giorno: string, ora = '00:00:00'): Date {
  if (!/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(ora)) throw new RangeError('Ora non valida');
  const atteso = giornoCivileUtc(giorno).getTime() + Date.parse(`1970-01-01T${ora}Z`);
  let candidato = atteso;

  // Correggiamo lo scarto fra l'orario osservato a Roma e quello desiderato.
  // La correzione usa l'offset del giorno, anche al cambio d'ora.
  for (let tentativo = 0; tentativo < 3; tentativo++) {
    const data = new Date(candidato);
    const locale = partiRoma(data);
    if (locale.giorno === giorno && locale.ora === ora) return data;
    const osservato = Date.parse(`${locale.giorno}T${locale.ora}Z`);
    candidato += atteso - osservato;
  }
  throw new RangeError(ora === '00:00:00' ? 'Mezzanotte di Roma non determinabile' : 'Orario di Roma non determinabile');
}

function mezzanotteRoma(giorno: string): Date {
  return istanteRoma(giorno, '00:00:00');
}

export function termineDaGiornoComunicato(ultimoGiorno: string): TermineScelta {
  return { ultimoGiorno, chiusuraEsclusiva: mezzanotteRoma(spostaGiorno(ultimoGiorno, 1)) };
}

export function terminePerNuovoInvio(dataScadenza: Date): TermineScelta {
  const ultimoGiorno = spostaGiorno(giornoRoma(dataScadenza), -GIORNI_PRIMA_PER_SCELTA);
  return termineDaGiornoComunicato(ultimoGiorno);
}

export function termineRaggiunto(termine: TermineScelta, ora: Date): boolean {
  return dataIstante(ora) >= dataIstante(termine.chiusuraEsclusiva);
}
