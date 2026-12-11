-- Sprint 1A: termine per la scelta del cliente, con la sua provenienza.
-- Solo colonne facoltative e nessun dato: le pratiche gia' comunicate NON
-- ricevono qui un termine calcolato (sarebbe il T-30, diverso dalla data che
-- hanno letto). Lo ricostruisce, dalle comunicazioni inviate, lo script
-- backend/scripts/ricostruisci-termini-scelta.ts; finche' manca, la pratica
-- resta fuori dalla marcatura automatica del silenzio.
ALTER TABLE "Contratto_EOL" ADD COLUMN "termine_scelta_giorno" TEXT;
ALTER TABLE "Contratto_EOL" ADD COLUMN "termine_scelta_fonte" TEXT;
ALTER TABLE "Contratto_EOL" ADD COLUMN "termine_scelta_nota" TEXT;
ALTER TABLE "Contratto_EOL" ADD COLUMN "termine_scelta_fissato_il" TIMESTAMP(3);
