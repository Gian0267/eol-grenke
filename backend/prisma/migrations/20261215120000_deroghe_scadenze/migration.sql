-- Sprint 1D: deroghe alle scadenze per singola pratica, e la loro storia.
-- Solo colonne facoltative e una tabella nuova, nessun dato: finche' nessuno
-- imposta una deroga ogni pratica si comporta esattamente come prima.
ALTER TABLE "Contratto_EOL" ADD COLUMN "deroga_termine_scelta_giorno" TEXT;
ALTER TABLE "Contratto_EOL" ADD COLUMN "deroga_termine_pagamento_giorno" TEXT;
ALTER TABLE "Contratto_EOL" ADD COLUMN "deroga_limite_sconto_giorno" TEXT;

CREATE TABLE "Scadenza_Modifica" (
    "id" TEXT NOT NULL,
    "contratto_eol_id" TEXT NOT NULL,
    "voce" TEXT NOT NULL,
    "azione" TEXT NOT NULL,
    "valore_precedente" TEXT,
    "valore_nuovo" TEXT,
    "effettivo_precedente" TEXT,
    "effettivo_nuovo" TEXT,
    "motivazione" TEXT NOT NULL,
    "operatore_id" TEXT NOT NULL,
    "operatore_ruolo" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Scadenza_Modifica_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "Scadenza_Modifica_contratto_eol_id_created_at_idx" ON "Scadenza_Modifica"("contratto_eol_id", "created_at");

ALTER TABLE "Scadenza_Modifica" ADD CONSTRAINT "Scadenza_Modifica_contratto_eol_id_fkey" FOREIGN KEY ("contratto_eol_id") REFERENCES "Contratto_EOL"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Come tutte le tabelle su Supabase: niente accesso dalle API pubbliche.
-- Prisma si collega come proprietario e non e' soggetto alle policy.
ALTER TABLE "Scadenza_Modifica" ENABLE ROW LEVEL SECURITY;
