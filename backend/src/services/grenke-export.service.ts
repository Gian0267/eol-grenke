import XLSX from 'xlsx';
import { writeFileSync, readdirSync, statSync, mkdirSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { registraEvento } from './audit.service.js';
import { parseBeni, parseEsclusi } from '../lib/beni.js';
import pricingRules from '../../../config/pricing_rules.json' with { type: 'json' };
import { prisma } from '../lib/db.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const exportDir = resolve(__dirname, '../../../backend/storage/grenke-exports');

/**
 * Chi puo' usare l'export Grenke (anteprima, controlli, generazione, storico,
 * download): le rotte /grenke-export/* lo verificano lato server, non basta
 * nascondere la voce di menu.
 */
export const RUOLI_EXPORT_GRENKE = ['BACKOFFICE_INTERNO', 'ADMIN'];

/** Il nome esatto che generaExcel da' ai file LIVE: lista_riacquisti_AAAAMM_AAAA-MM-GGTHH-MM-SS.xlsx */
const NOME_FILE_EXPORT = /^lista_riacquisti_\d{6}_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.xlsx$/;

/**
 * Percorso di un file dell'export da scaricare, o null se il nome non e' uno
 * di quelli che l'export genera. Niente separatori, niente "..": il file si
 * prende solo dalla cartella degli export (che non e' servita come statica).
 */
export function percorsoFileExport(filename: string): string | null {
  if (!NOME_FILE_EXPORT.test(filename)) return null;
  const percorso = resolve(exportDir, filename);
  return dirname(percorso) === exportDir ? percorso : null;
}

export interface GrenkeExportRow {
  contratto_id: string;
  contratto_grenke_id: string;
  contratto_nsm_id: string;
  ragione_sociale: string;
  piva: string;
  data_scadenza: string;
  importo_netto: number;
  importo_iva: number;
  importo_totale: number;
  stato_pagamento: string;
  note: string;
}

/**
 * Quali pratiche entrano nel file per Grenke: riacquisti pagati dell'ambiente
 * con scadenza nel periodo. Condivisa con l'anteprima dei controlli
 * (grenke-export-anteprima.service.ts), cosi' le due liste non divergono.
 */
export function whereSelezioneExport(da: string, a: string, ambiente: 'TEST' | 'LIVE') {
  return {
    stato: 'RIACQUISTO_PAGATO',
    ambiente,
    data_scadenza: { gte: new Date(da), lte: new Date(a) },
  };
}

type PraticaPerRiga = {
  id: string; contratto_grenke_id: string; contratto_nsm_id: string; data_scadenza: Date | null;
  pricing_grenke: unknown; beni_json: string; beni_esclusi_json: string | null;
  cliente: { ragione_sociale: string; piva: string };
};

/**
 * La riga del file per una pratica. Gli importi verso Grenke sono SEMPRE quelli
 * dell'intero contratto (pricing_grenke), mai quanto ha pagato il cliente: se al
 * cliente e' stato concesso di riscattare solo una parte dei dispositivi, noi
 * acquistiamo comunque tutto. Usare l'importo del pagamento cliente
 * sottostimerebbe il dovuto proprio nei casi in cui i due valori divergono.
 */
export function rigaExport(p: PraticaPerRiga, statoPagamento: string): GrenkeExportRow {
  const iva = Number(pricingRules.iva_percentuale) || 0;
  const netto = Number(p.pricing_grenke);
  const importo_iva = Math.round(netto * iva * 100) / 100;
  const esclusi = parseEsclusi(p.beni_esclusi_json);
  const totBeni = parseBeni(p.beni_json).length;
  return {
    contratto_id: p.id,
    contratto_grenke_id: p.contratto_grenke_id,
    contratto_nsm_id: p.contratto_nsm_id,
    ragione_sociale: p.cliente.ragione_sociale,
    piva: p.cliente.piva,
    data_scadenza: new Date(p.data_scadenza!).toLocaleDateString('it-IT'),
    importo_netto: netto,
    importo_iva,
    importo_totale: Math.round((netto + importo_iva) * 100) / 100,
    stato_pagamento: statoPagamento,
    note: esclusi.length > 0
      ? `Riacquisto cliente parziale (${totBeni - esclusi.length} di ${totBeni} dispositivi): acquisto da Grenke integrale`
      : '',
  };
}

export async function previewExport(da: string, a: string, ambiente: 'TEST' | 'LIVE' = 'LIVE'): Promise<GrenkeExportRow[]> {
  const pratiche = await prisma.contratto_EOL.findMany({
    where: whereSelezioneExport(da, a, ambiente),
    include: {
      cliente: true,
      pagamenti: { where: { stato: 'COMPLETATO' }, orderBy: { data_completato: 'desc' }, take: 1 },
    },
    orderBy: { data_scadenza: 'asc' },
  });

  return pratiche.map(p => rigaExport(p, p.pagamenti[0]?.stato || 'N/D'));
}

export async function generaExcel(
  da: string,
  a: string,
  esclusi: string[],
  operatoreId: string,
  ambiente: 'TEST' | 'LIVE' = 'LIVE',
): Promise<{ filename: string; filepath: string; righe: number }> {
  const all = await previewExport(da, a, ambiente);
  const rows = all.filter(r => !esclusi.includes(r.contratto_id));

  const wsData = [
    ['Numero contratto Grenke', 'Contratto NSM', 'Ragione sociale', 'P.IVA', 'Data scadenza', 'Importo riacquisto netto', 'IVA', 'Totale', 'Stato pagamento cliente', 'Note'],
    ...rows.map(r => [
      r.contratto_grenke_id,
      r.contratto_nsm_id,
      r.ragione_sociale,
      r.piva,
      r.data_scadenza,
      r.importo_netto,
      r.importo_iva,
      r.importo_totale,
      r.stato_pagamento,
      r.note,
    ]),
  ];

  const ws = XLSX.utils.aoa_to_sheet(wsData);

  ws['!cols'] = [
    { wch: 25 }, { wch: 22 }, { wch: 35 }, { wch: 15 }, { wch: 14 },
    { wch: 18 }, { wch: 10 }, { wch: 12 }, { wch: 16 }, { wch: 20 },
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Riacquisti');

  const now = new Date();
  const ym = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
  const ts = now.toISOString().replace(/[:.]/g, '-').substring(0, 19);
  const filename = ambiente === 'TEST' ? `TEST_lista_riacquisti_${ym}_${ts}.xlsx` : `lista_riacquisti_${ym}_${ts}.xlsx`;
  // La cartella non e' in git e ogni deploy ricrea la directory dell'app da
  // zero: senza questa riga writeFileSync fallisce con ENOENT e l'export
  // restituisce "Errore nella generazione del file".
  mkdirSync(exportDir, { recursive: true });

  const filepath = resolve(exportDir, filename);

  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  writeFileSync(filepath, buffer);

  for (const r of rows) {
    await registraEvento(r.contratto_id, 'BACKOFFICE', operatoreId, 'LISTA_RIACQUISTI_GENERATA', {
      filename,
      periodo: { da, a },
    });
  }

  return { filename, filepath, righe: rows.length };
}

export function getStorico(): Array<{ filename: string; data: string; size: number }> {
  try {
    const files = readdirSync(exportDir)
      .filter(f => f.startsWith('lista_riacquisti_') && f.endsWith('.xlsx'))
      .sort()
      .reverse();

    return files.map(f => {
      const stat = statSync(resolve(exportDir, f));
      return {
        filename: f,
        data: stat.mtime.toISOString(),
        size: stat.size,
      };
    });
  } catch {
    return [];
  }
}
