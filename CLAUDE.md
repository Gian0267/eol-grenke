# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

NSM EOL Grenke — end-of-lease management platform for Grenke FLEX contracts, built for Integra Systems / Noleggio Su Misura. Manages the full lifecycle: Excel import → automatic reconciliation → client communication → client decision → payment → closure.

**Status: LIVE at https://eol.noleggiosumisura.it (Hostinger), currently in TEST PHASE** — real cloud infra (Supabase DB+Storage, Resend, Aruba PEC) but with test-only helpers active (see "Test phase" section). Company renamed to **Integra Systems Srl** (was Smartcom Solutions Srl; same P.IVA 12711040019 and sede Via Tunisia 5, Collegno TO). **Domain cutover done on 15/09/2026**: the app moved from `eol.smartcomgroup.it` to `eol.noleggiosumisura.it` (hPanel "Cambia dominio" replaces the hostname — Node web apps accept only one), `FRONTEND_URL`, the Stripe live webhook and every logo URL were switched over. The old hostname now returns 403; the "Fine Noleggio EOL" card in the smartcomgroup.it area riservata still points at it and needs updating (other project). Linked from the smartcomgroup.it area riservata ("Fine Noleggio EOL" card, separate login — no SSO by explicit choice).

## Commands

```bash
# Development (starts backend + frontend concurrently)
npm run dev                # both workspaces
npm run dev:backend        # backend only (Express on :3001)
npm run dev:frontend       # frontend only (Vite on :5173)

# Database
npm run db:setup           # prisma generate + migrate dev
npm run db:seed            # seed with test data (tsx prisma/seed.ts)
npm run db:reset           # migrate reset --force + re-seed
npm run db:studio          # Prisma Studio GUI

# Type checking
npm run typecheck          # runs tsc --noEmit across workspaces

# Backend tests (node:test). --test-concurrency=1 is deliberate: the payment
# integration suites share the flags.abilita_pagamento_online row in the same
# test DB, so running files in parallel makes them overwrite each other's value.
# Integration suites are SKIPPED unless these point to a disposable local Postgres
# loaded from schema.prisma (never the shared Supabase DB):
#   EOL_PAGAMENTI_TEST_DB_URL=postgresql://postgres@127.0.0.1:<port>/eol_pagamenti_test
#   EOL_ADMIN_TEST_DB_URL=postgresql://postgres@127.0.0.1:<port>/eol_admin_test
#   EOL_TERMINI_TEST_DB_URL=postgresql://postgres@127.0.0.1:<port>/eol_termini_test
#   EOL_INVITI_TEST_DB_URL=postgresql://postgres@127.0.0.1:<port>/eol_inviti_test
#   EOL_ANTEPRIMA_TEST_DB_URL=postgresql://postgres@127.0.0.1:<port>/eol_anteprima_test
#   EOL_DEROGHE_TEST_DB_URL=postgresql://postgres@127.0.0.1:<port>/eol_deroghe_test
#   EOL_NUOVO_NOLEGGIO_TEST_DB_URL=postgresql://postgres@127.0.0.1:<port>/eol_nuovo_noleggio_test
# The termini, inviti, anteprima, deroghe and nuovo-noleggio suites run the whole scheduler, which processes every
# pratica in the database: give each one its own database.
npm test

# Mailpit (local SMTP for dev — requires Docker)
docker compose up -d mailpit   # SMTP on :1025, UI on http://localhost:8025
docker compose down            # stop

# Generate sample Excel for testing import
npx tsx data-samples/generate-sample.ts

# Production build (what Hostinger runs)
npm run build              # backend: tsc → backend/dist; frontend: vite build → frontend/dist
node backend/dist/index.js # serves API + built frontend (NODE_ENV=production)
```

## Deployment (Hostinger)

- **Live URL**: https://eol.noleggiosumisura.it — Hostinger shared "Web app Node.js" (hPanel), **auto-deploys on every push to `main`** of GitHub repo `Gian0267/eol-grenke`.
- **Build**: `npm run build` (package manager npm). **Entry file**: `backend/dist/index.js`. Node version: **22.x** (NOT 20 — see gotchas). Env vars are set in hPanel ("Variabili d'ambiente"); local reference copy with real values in `HOSTINGER_ENV.txt` (gitignored).
- **Single deploy**: in production the backend serves the built frontend (`frontend/dist`) with SPA fallback — same origin, no CORS, session cookie flows automatically.
- **Entry bootstrap**: `backend/src/index.ts` only registers `uncaughtException`/`unhandledRejection` handlers (printing to **stdout** — Hostinger runtime logs don't show stderr) and dynamically imports `app.ts` (the real server). A final Express error middleware also logs `[ERROR] <method> <path>` to stdout. Keep this structure: it's the only way to see crash causes in the hPanel "Log di runtime".
- **Listen**: honors `LSNODE_SOCKET` (LiteSpeed Unix socket) with fallback to `BACKEND_PORT`/`PORT`. The `EROFS` socket-cleanup error in logs is harmless noise.
- **Scheduler in production**: shared hosting may suspend idle apps, so the nightly cron (02:00) may not fire. `GET /api/admin/run-scheduler?secret=$SCHEDULER_TRIGGER_SECRET` exists to trigger it from an external cron (e.g. cron-job.org) — NOT yet configured (deliberately, test phase).
- **Scheduler preview (read-only, Sprint 1C)**: `GET /api/admin/scheduler/anteprima?riferimento=2026-12-12T03:00[&formato=testo]` (ADMIN/BACKOFFICE_INTERNO session; a reference without a zone is Rome time) or `npx tsx --env-file=backend/.env backend/scripts/anteprima-scheduler.ts --riferimento=... [--json]` (locally that reads PRODUCTION). Shows what the nightly run would do — silenzio, inviti/promemoria di pagamento, solleciti, escalation, skipped actions with the reason — without doing it. Works with `DISABLE_SCHEDULER=1`. The real run and the preview share the same plan (`scheduler-piano.service.ts`): runScheduler plans, then executes. The preview reads inside a `READ ONLY` transaction, so the database refuses any write; it signs no token, writes no audit, sends nothing.
- **Scadenze e deroghe (Sprint 1D)**: one section of the pratica detail (`SezioneScadenze.tsx`, service `scadenze-pratica.service.ts`, routes `GET /pratiche-dettaglio/:id/scadenze`, `POST .../scadenze/anteprima`, `POST .../scadenze/applica`). Five distinct actions, ADMIN/BACKOFFICE_INTERNO only: DEROGA/REVOCA per pratica of the termine di scelta, termine di pagamento and data limite sconto nuovo noleggio (columns `deroga_*_giorno`, Rome civil day valid to end of day); RETTIFICA_SCADENZA (replaces the old `modifica-deadline`, which any role could call without preview); CONFERMA_TERMINE (the Sprint 1A "Conferma/Correggi termine"; the old `/termine-scelta` route stays as a compat wrapper); RIEMISSIONE_LINK (signs a link up to the effective window and returns it — never sends it). Every save needs the preview's `impronta` (409 if the pratica changed) and a motivazione, writes a `Scadenza_Modifica` row and an audit event in the same transaction (audit failure = nothing saved), and sends nothing, changes no state, touches no decision or payment. Effective value = deroga ?? rule, read by `termineDellaPratica`, `terminePagamentoPratica`, `scadenzaLinkPratica`, `dataLimiteScontoPratica` — the same functions used by the client area, emails, the scheduler and its preview. `termine_scelta_giorno` stays the day COMMUNICATED; the dates the client actually read are parsed from the sent communications (storia). Since 1D the client area also refuses a new online checkout after the effective payment deadline (before, only the link expiry closed it); a declared bank transfer is still accepted. Reading a link never reissues it: `GET .../link-pagamento` returns the SAVED token with its real expiry (`piu_corto` if shorter than the window, 409 `da_riemettere` if expired) and signs nothing. The sconto data limite (rule or deroga) is a civil day valid until Rome midnight: check it with `scontoAncoraInTempo` / `giorniAlLimiteSconto` (pricing.service), never `limite >= now`. **Silenzio e nuovo noleggio dichiarato (Sprint 1E)**: a pratica without a choice whose client declared a new rental (`nuovo_noleggio_richiesto_il`) and whose signature is not yet confirmed (`nuovo_noleggio_spedito_il` null) is never put in silence: the shared planner skips it with the reason «Nuovo noleggio dichiarato, verifica in corso» (counter `silenzio_sospesi_nuovo_noleggio`) and the final silence UPDATE re-checks it (`silenzio_evitati_nuovo_noleggio` when the declaration arrives after the plan). Helpers `nuovoNoleggioInVerifica` / `whereNuovoNoleggioDaVerificare` (termine-scelta.service). The verification ends ONLY through existing flows: signature confirmed («Nuovo noleggio firmato», then normal silence rules — deliberately unchanged) or a registered decision (incl. decisione-manuale). «Revoca lo sconto» puts it back to pending. There is NO action to reject a declaration. Backoffice sees them in the list filter «Nuovo noleggio da verificare», a dashboard banner and the Scadenze section. **Pagamento dopo il termine ordinario (Sprint 2A)**: «Richiesta di pagamento» (`inviaRichiestaPagamento`) applies the SAME check as the nightly run (`motivoPerNonInvitare`: effective payment deadline incl. deroga, bonifico already declared, payment completed) and checks the link read-only (`statoLinkCliente`): a refused request writes and signs nothing; the link is signed only when the email actually leaves. Before, it looked only at the link window (which also follows the choice deadline), so it could ask a client to pay when the checkout was closed. «Riemetti link» on a pratica in DECISIONE_RIACQUISTO(_IN_CORSO) returns `/pratica/<token>/riacquisto`, the same page as the invitation email and «Link di pagamento». Operator path after the ordinary deadline: decision registered → Scadenze: deroga TERMINE_PAGAMENTO → «Riemetti link» → «Richiesta di pagamento» (or copy the link). Success only if the email provider ACCEPTED the send: an explicit refusal or an exception answers 424 with a plain message (raw error only in the server log) and the attempt is recorded (Comunicazione `esito_invio` ERRORE, audit `INVITO_PAGAMENTO_INVIATO` + `MODIFICA_BACKOFFICE/INVITO_PAGAMENTO_MANUALE` with `esito_invio` and `causa` RIFIUTO_PROVIDER/ECCEZIONE_PROVIDER). When the saved link is shorter than the window, the request reissues it BEFORE sending through the same «Riemetti link» transaction (token + `Scadenza_Modifica` + `LINK_CLIENTE_RIEMESSO`, no token in audit); a failed email leaves the new link in place, the old one valid until its expiry, and a retry reuses it without another reissue. `pagamento_anticipato_il` / audit `finestra_pagamento_aperta` mean «the client can pay online now», NOT «the email arrived»: that is `esito_invio` (the detail's `invito_pagamento_inviato` reads only INVIATO communications). **Provider outcome (Sprint 2A, both paths)**: a payment invite/reminder is recorded in `Comunicazione.esito_invio` and the audit `esito` as INVIATO (accepted), RIFIUTATO (documented explicit refusal: SMTP reply 4xx/5xx, Resend 4xx; causa RIFIUTO_PROVIDER) or INCERTO (exception, dropped connection, timeout, Resend without status or 5xx — the provider MAY have accepted it; causa ECCEZIONE_PROVIDER). ERRORE on these types is HISTORICAL only (before 2A a failure was not classified): refusal or timeout, unknown. The real providers set `SendResult.esitoIncerto` (`esitoIncertoSmtp` / `esitoIncertoResend`); a thrown exception is always INCERTO. One decision point, `statoInvitiPagamento` (scheduler-piano.service), shared by the nightly run, its preview and the dashboard «Prossimi invii»: the reminder needs a first invite INVIATO; only RIFIUTATO is retried automatically (first invite or reminder, same T-26/T-23/T-21 windows); an INCERTO attempt or a historical ERRORE SUSPENDS both resend and reminder (skipped with the reason in the preview and listed under «Prossimi invii» → `sospese`; counters `inviti_pagamento_sospesi_esito_incerto` / `inviti_pagamento_da_verificare`) until the backoffice, after hearing the client, sends «Richiesta di pagamento» and the provider accepts it. Deadline/bonifico/payment reasons (`motivoPerNonInvitare`) come first, also in the dashboard. The nightly run counts only INVIATO in `inviti_pagamento_inviati` (+ `inviti_pagamento_rifiutati`, `inviti_pagamento_esito_incerto`; provider exceptions are no longer `report.errori`). Manual request with an uncertain outcome: 424 «Non e' certo che la mail sia partita… prima di riprovare chiedi al cliente». Suite `pagamento-con-deroga.integration.test.ts` (uses `EOL_PAGAMENTI_TEST_DB_URL`). **Coda riacquisti (Sprint 2B)**: tab «Coda riacquisti» of the pratiche list (`/backoffice/pratiche?vista=riacquisti`, `CodaRiacquisti.tsx`; route `GET /api/backoffice/pratiche-riacquisti`, service `coda-riacquisti.service.ts`), read-only, **BACKOFFICE_INTERNO/ADMIN only** (`RUOLI_CODA_RIACQUISTI`): the route answers 403 to every other role before reading filters or the DB (no rows, counts or totals), and the tab is shown only to those two roles (direct `?vista=riacquisti` shows the normal list with a notice). The pratiche list itself has NO per-agenzia/per-assegnatario visibility limits — only the ambiente; agenzia/agente are optional filters and the `superiore_id` hierarchy scopes nothing. States `STATI_DA_INCASSARE` + RIACQUISTO_PAGATO. Per row: expected amount VAT incl. from `importiRiacquisto` (same as client area/email/checkout), effective payment deadline from `terminePagamentoPratica` + `termineRaggiunto` (deroga-aware, Rome midnight), last payment request (latest INVITO/PROMEMORIA and its `esito_invio`), incasso: INCASSO_REGISTRATO (a COMPLETATO payment or stato RIACQUISTO_PAGATO) > BONIFICO_DA_VERIFICARE (DICHIARATO bonifico) > NESSUN_INCASSO; a FALLITO card payment is not an incasso. NESSUN_INCASSO with the deadline passed shows «Verificare accredito in banca» (filter `incasso=VERIFICARE_ACCREDITO`). No actions in the queue: each row opens the pratica detail (registra pagamento, deroga, riemetti link stay there, BACKOFFICE_INTERNO/ADMIN); «Torna alla lista» goes back to the filtered queue via router state. Suite `coda-riacquisti.integration.test.ts` (uses `EOL_PAGAMENTI_TEST_DB_URL`).

### Hostinger deploy gotchas (each one cost a broken deploy)
1. **`NPM_CONFIG_INCLUDE=dev` env var is REQUIRED**: with `NODE_ENV=production`, npm omits devDependencies (typescript, @types/*, vite) and the build fails with TS7016 errors.
2. **Node must be ≥22**: `@supabase/supabase-js` needs native WebSocket; on Node 20 the app crash-loops at import with "Node.js 20 detected without native WebSocket support".
3. **Prisma must use `engineType = "binary"`** (set in schema.prisma generator): the default library engine panics with `PANIC: timer has gone away` on every query because LiteSpeed forks workers after module load. Binary engine = separate process, immune to fork.
4. Login has a rate limiter (~5 attempts/15min per IP) → repeated probing gets HTTP 429.

## Architecture

**Monorepo** with npm workspaces: `backend/` and `frontend/`.

### Backend (`@nsm-eol/backend`)
- **Runtime**: Express 5, TypeScript (ESM via tsx), Node ≥ 20
- **ORM**: Prisma with **PostgreSQL on Supabase** (eu-west-1) — schema at `backend/prisma/schema.prisma`. Datasource uses `DATABASE_URL` (pooled, port 6543, `?pgbouncer=true`) + `directUrl`/`DIRECT_URL` (port 5432, for migrations). RLS enabled deny-by-default on all tables (Prisma connects as owner, bypasses RLS). Migrated from SQLite; old SQLite migrations archived in `backend/prisma/_migrations_sqlite_backup/`.
- **8 entities**: Contratto_EOL, Cliente, Decisione_Cliente, Pagamento, Comunicazione, Richiesta_Contatto, Audit_Event, Utente_NSM
- **Routes**: `/api/backoffice` (import, pratiche, invio comunicazioni, dashboard, advanced queries, outlier, reports), `/api/clienti` (opt-out)
- **Dashboard routes** (`backoffice-dashboard.routes.ts`): risk-silence-counts, KPI, pratiche-recenti
- **Advanced routes** (`backoffice-advanced.routes.ts`): paginated pratiche list with filters, CSV export, pratica detail with timeline, actions (cambia-agente, scadenze — see below, decisione-manuale, reinvia-comunicazione, segna-richiamato, sblocca-pagamento), outlier management, reporting (sintesi, perdite-silenzio, performance-agenti)
- **Auth**: passport-local sessions (`auth.routes.ts`: login/logout/me, bcrypt, express-session cookie `Secure`+`HttpOnly`; `app.set('trust proxy', 1)` is required for the Secure cookie behind Hostinger's proxy). The `x-user-id` header path in `verifyBackofficeToken` is a **dev-only shortcut, disabled when `NODE_ENV=production`** (returns 401 "Sessione non valida"). Allowed backoffice roles: AGENTE, JUNIOR_AGENT, CAPO_AREA, GROUP_MANAGER, AGENZIA, BACKOFFICE_INTERNO, ADMIN. Seed users' `test1234` passwords were changed manually in production.
- **Services**: `reconciliation.service.ts` (Excel parsing + DB matching), `pricing.service.ts` (canone calculations + valore Sconto Bronze), `email.service.ts` (comunicazione iniziale via SMTP), `storage.service.ts` (document storage abstraction), `codice-sconto.service.ts` (codici Sconto Copertura Bronze: generazione idempotente, marca utilizzato, annulla, scadenza)
- **Premio Fedeltà: Sconto Copertura Bronze** (replaced the gift card, June 2026): renewal incentive = discount on the BRONZE accidental-damage coverage of the new FLEX contract. On renewal confirmation (both `/decisione/rinnovo/conferma` and the compound `/decisione/rinnovo-completo/conferma` used by the wizard, plus backoffice `decisione-manuale` RINNOVO) the app generates an opaque single-use discount code `NSM-XXXX-XXXX` (crypto.randomBytes, charset without 0/O/1/I/L, table `Codice_Sconto`, states GENERATO/UTILIZZATO/SCADUTO/ANNULLATO, value from `contratto.valore_gift_card`, validity from `pricing.gift_card_validita_mesi`). Code shown in client flow step 4, conferma_rinnovo + notifica_agente emails (conditional `{{#if codice_sconto}}` blocks), conferma rinnovo PDF, PraticaDettaglio card, and managed in the backoffice "Codici Sconto" page (`codici-sconto.routes.ts`, BACKOFFICE_INTERNO/ADMIN, CSV export). Daily scheduler expires overdue codes. All state transitions audited (CODICE_SCONTO_*). The rate-reduction calculation (value vs finance coefficient, floor at zero) lives on the external rental platform — OUT OF SCOPE here. **IMPORTANT — internal keys were deliberately NOT renamed** for backward compat: `valore_gift_card` (DB column/API field/Handlebars var), `pricing.gift_card_tagli`, `pricing.gift_card_validita_mesi`, `flags.abilita_gift_card`, `[VALORE_GIFT_CARD]` script placeholder. Only labels/visible texts changed; `{{valore_sconto_bronze}}` is an alias of `{{valore_gift_card}}`. To update texts on an existing install run `npx tsx backend/scripts/aggiorna-testi-sconto-bronze.ts` (smart upsert: preserves admin-customized values).
- **Document storage** (`storage.service.ts`): PDFs (verbale restituzione, conferma rinnovo, ricevuta pagamento, audit export) are generated in-memory as Buffers and saved via `saveDocument(buffer, filename)`. Backend auto-selected: **Supabase Storage** when `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` set (private bucket `SUPABASE_BUCKET`, default `documenti`; DB ref stored as `supabase:<key>`), else **local disk** fallback (`backend/storage/pdfs/`, ref = absolute path). `loadDocument(ref)` auto-detects ref type, so legacy local paths still resolve. PDF gen functions return `{ pdfPath, hash, buffer }` — callers use the returned `buffer` directly. The mock FEA signature provider takes a Buffer (not a path). PDF content notes: verbale restituzione has the "divisione rental di Integra Systems" subtitle and a bold non-return charge clause = pricing_grenke × 1.2; the yellow "modalità MOCK" box was removed from verbale and conferma rinnovo (the FEA signature is STILL a mock under the hood — integrating a certified eIDAS FEA provider remains an open pre-production decision).
- **Providers**: `providers/notification/email.provider.ts` — email via `createEmailProvider()` factory: **Resend** (`ResendEmailProvider`) when `RESEND_API_KEY` set, else **SMTP/nodemailer** (`SmtpEmailProvider`, Mailpit in dev). Both implement the same `EmailProvider` interface (`send`, `sendWithAttachment`). Sender = `RESEND_FROM` (`info@noleggiosumisura.it`, domain `noleggiosumisura.it` verified on Resend). Instantiate via `createEmailProvider()`, never `new SmtpEmailProvider()` directly.
- **PEC** (`PecEmailProvider` + `createPecProvider()`): Posta Elettronica Certificata via Aruba SMTP (`smtps.pec.aruba.it:465`). Used in `email.service.ts` only for the `PEC` channel of the comunicazione iniziale (sent to `cliente.pec`); the `EMAIL` channel still uses the normal provider. `createPecProvider()` returns the provider when `PEC_USER` + `PEC_PASSWORD` set, else `null` (PEC channel falls back to the email provider — no legal value). Legal value only PEC→PEC. Sender (`PEC_FROM`) must include the authenticated PEC address.
- **Email templates**: `templates/email/` — Handlebars HTML templates with inline CSS. **The live template is the DB copy** (Impostazione rows, read via `configService.getHtml('email.<nome>')`); the file is only a fallback and the seed source. Editing a template file does NOT change production — update the Impostazione row too (or via the Impostazioni admin UI). The PEC channel of the comunicazione iniziale uses a dedicated institutional template (`comunicazione_iniziale_pec.html` / key `email.comunicazione_iniziale_pec`): sober serif style, no emoji/colored boxes. Branding on all templates: header "Integra Systems Srl" with small "Noleggio Su Misura — Divisione Rental di Integra Systems Srl". No colored-circle emojis in option headings (removed from comunicazione iniziale + 4 solleciti; colored left borders remain).
- **OTP** (`otp.service.ts`): 6-digit code, 10-min validity, stored in OtpCode and **actually emailed** via the email provider. **EMAIL is the only channel**: the SMS option was removed from the 3 client flows and the zod schemas accept only `EMAIL` (no SMS provider was ever integrated). Test backdoor `123456` works only when `NODE_ENV !== 'production'` + feature flag; the matching amber banner in the 3 client flows renders only in dev builds (`import.meta.env.DEV`).
- **Excel parsing**: SheetJS (xlsx) with `{ cellDates: true }` — Italian DD/MM/YYYY dates handled by custom `parseDate()`

### Frontend (`@nsm-eol/frontend`)
- **Stack**: React 19, Vite 8, Tailwind CSS v4 (via `@tailwindcss/vite` plugin), TypeScript
- **UI**: lucide-react icons, sonner toasts, recharts (LineChart, BarChart), date-fns (Italian locale), no component library (vanilla Tailwind)
- **Layout**: `BackofficeLayout.tsx` wraps all `/backoffice/*` routes with `BackofficeSidebar.tsx` (collapsible desktop sidebar, hamburger mobile overlay) + `<Outlet />`
- **Routing**: react-router-dom with nested routes under `/backoffice`:
  - `/dashboard` — Dashboard (risk-silence cards, 6 KPIs, pratiche recenti)
  - `/pratiche` — ListaPratiche (filters, sortable table, server-side pagination, CSV export)
  - `/pratiche/:id` — PraticaDettaglio (4 tabs: Panoramica/Timeline/Richieste contatto/Audit log + action sidebar with modals)
  - `/miei-task` — MieiTask (agent-only task list)
  - `/task-escalation` — TaskEscalation (phone escalation workflow)
  - `/riacquisti-in-attesa` — RiacquistiInAttesa (label "Clienti in attesa": buyback unlock + info requests awaiting a call; route name kept for compatibility)
  - `/import` — ImportLista "Importa contratti": COMBINED guided import — upload Grenke file (9 cols), then NSM platform export; match by numero contratto Grenke (file-to-file, NOT against DB); NSM records absent from the Grenke file are discarded (counted); Grenke rows without NSM data are non-importable exceptions; confirm creates complete pratiche (real NSM number, devices+serials, canone NSM, scadenza/importo/origine Grenke). Margine ≤ 0 highlighted red. Backend: combined-import.service.ts (preview+confirm re-upload both files, fields `grenke` + `nsm`); reconciliation.service.ts is now a pure Grenke-file parser; nsm-import.service.ts a pure NSM-export parser.
  - `/outlier` — GestioneOutlier (fuzzy matching, associa/crea/scarta — BACKOFFICE_INTERNO/ADMIN only)
  - `/reportistica` — Reportistica (period selector, Recharts graphs, perdite silenzio, performance agenti, CSV export)
  - `/export-grenke` — EsportaListaGrenke; `/utenti` — GestioneUtenti (ADMIN); `/impostazioni` — Impostazioni (ADMIN)
  - `/login` — Login (outside layout)
- **Area cliente** (`/pratica/:token`, JWT link): AreaPratica (dati contratto incl. Durata, 4 option cards with configurable texts) + FlussoRinnovo (4-step wizard: scelta beni → preferenze → OTP → conferma; device options: Prodotti Apple / Prodotti Samsung / Computer Windows / Laptop Windows / Altro; NO budget field — removed by request), FlussoRiacquisto, FlussoRestituzione, contatto personalizzato.
- **API proxy**: Vite proxies `/api` → `http://localhost:3001`

### Config (`config/`)
JSON-driven business rules read at startup by backend services:
- `pricing_rules.json` — legacy percentages (grenke/riacquisto % are OBSOLETE — see Pricing; `iva_percentuale` still used)
- `loyalty_program.json` — Premio Fedeltà / Sconto Bronze standard cuts (internal key still `gift_card`)
- `excel_mapping.json` — column name → DB field mapping + required fields (includes mandatory "Prezzo Riacquisto Grenke" → `pricing_grenke`)
- `timeline.json`, `assignment_rules.json`, `feature_flags.json` — future missions

## Test phase (TEMPORARY — remove before real production)

All marked `SOLO FASE DI TEST` in code. Removal checklist also in auto-memory (`project_eol_fase_test.md`):
- **Reset button** in sidebar ("Reset dati test (15)", ADMIN/BACKOFFICE_INTERNO, TEST view only) → `POST /api/admin/test/reset-pratiche` → `test-data.service.ts`: wipes the operational data of `ambiente = 'TEST'` only (LIVE data, Utente_NSM and Impostazione are untouched), **keeps all OTP codes** (OtpCode is shared between TEST and LIVE; codes just expire) and returns JSON with TWO base64 Excel files the frontend downloads: lista Grenke (15 contracts + 1 senza-NSM exception) and NSM export (same 15 + 2 extra that must be discarded). No contracts are pre-created — everything enters via the combined import.
- **`TEST_MAIL_REDIRECT` env var** (NOT set in hPanel as of 04/09/2026 — verified from the runtime log, which does not print the "MODALITÀ TEST" line at startup: **LIVE-ambiente pratiche send for real to clients, and have done so for months**. Still set in local .env = g.ciardo@gmail.com): `TestRedirectEmailProvider` reroutes EVERY outgoing email to that address with subject prefix `(mail cliente)` / `(pec cliente)` and an amber banner showing the original recipient. With it set, the PEC channel does NOT touch Aruba (zero real PEC consumed). Remove the var → real sending resumes. **Independently of this var, pratiche with `ambiente = 'TEST'` are ALWAYS redirected** by `emailProviderPerAmbiente` ([email.provider.ts](backend/src/providers/notification/email.provider.ts)), falling back to a hardcoded `g.ciardo@gmail.com`: that, not the env var, is what keeps the 15 test pratiche from writing to anyone.
- Test clients use Gmail aliases `g.ciardo+eolNN@gmail.com` (email) and `g.ciardo+eolNNpec@gmail.com` (PEC field) so everything lands in the owner's real inbox even without the redirect.

## Key Domain Concepts

- **Reconciliation**: match Excel rows to existing DB contracts via `contratto_grenke_id`. Unmatched = OUTLIER_DA_GESTIRE with fuzzy suggestions by P.IVA / ragione_sociale.
- **Pricing**: monte_canoni = canone × mesi; **pricing_grenke** (what Grenke charges Smartcom) comes from the Grenke Excel file (column "Prezzo Riacquisto Grenke", REQUIRED — missing/invalid → row ERRORE at import); **pricing_riacquisto** (price charged to the client) = canone_mensile × (numero_mesi / 12) × **mensilità per anno**, configurable per origin in Impostazioni → Pricing: `pricing.mensilita_per_anno` (default 1, everything except Italiaonline) and `pricing.mensilita_per_anno_iol` (default 1.5), the origin matched tolerantly against `iol.diciture_origine` via `lib/origine.ts`. Changing them affects **future imports only** — existing pratiche are never recalculated. For a one-off price on a single client, BACKOFFICE_INTERNO/ADMIN can override `pricing_riacquisto` from the pratica detail ("Prezzo di riacquisto"), but **only while stato = LISTA_RICEVUTA**, i.e. before the comunicazione iniziale goes out; afterwards the only lever is the partial buyback. `pricing.riacquisto_percentuale` was deleted (dead config); margine_lordo = riacquisto − grenke (real difference, no fixed %); Sconto Bronze (ex gift card, field `valore_gift_card`) = floor of margine to nearest standard cut. **IVA: ordinary 22% on the full taxable amount** (`iva_percentuale` in pricing_rules.json). The previous *IVA a margine* (VAT on the margin only, used-goods regime) was dropped on 04/09/2026 by business decision, before any payment had been registered — so no receipt needed correcting. It also removed an inconsistency: the payment-invitation email already charged full VAT while the client area and the receipt used margin VAT. The old 5%/8% percentages in pricing_rules.json / Impostazioni are obsolete (only legacy fallbacks).
- **Outlier actions**: SCARTA (discard with motivazione), CREA (new client), ASSOCIA (link to existing client).
- **Comunicazione iniziale**: email + PEC to each client with JWT link to area cliente, 4 options, deadline warning. GDPR-compliant subject line required.
- **Opt-out**: `GET /api/clienti/opt-out?token=...` sets `opt_out_comunicazioni` flag, blocks future automated communications.
- **Test user ID**: `00000000-0000-0000-0000-000000000001` (backoffice user for x-user-id header — dev only, header disabled in production).
- **Silence risk monitoring**: T-50 (41–50 days), T-40 (36–40 days), T-35 (31–35 days) before contract expiry. KPI target: tasso non-silenzio > 85%.
- **Deferred buyback payment**: the payment link is sent at **T-21** (21 days before expiry; was T-7 — config key `timeline.pagamento_riacquisto`, default 21 in code and `config/timeline.json`). Within T-21 the payment is immediate.
- **Role-based UI**: sidebar menu items are conditionally visible based on user role (e.g., "I miei Task" for agents only, "Outlier"/"Importa lista" for BACKOFFICE_INTERNO/ADMIN only).

## Gotchas

- **Zod v4**: use `.issues` not `.errors` on ZodError. `z.coerce.date()` can fail on Date objects in server context — use `z.union([z.date(), z.string(), z.number()]).transform(parseDate)` instead.
- **SQLite JSON**: `beni_json`, `allegati_json`, `dati_json` are stored as String columns (SQLite has no native JSON type).
- **Italian dates**: JS `new Date("17/06/2023")` is invalid. Always use the custom DD/MM/YYYY regex parser.
- **Prisma dangerous actions under Claude Code**: requires `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="si"` env var for `migrate reset`.
- **Backend port**: use `BACKEND_PORT` env var (not `PORT`) — `PORT` can conflict with Vite when started via concurrently. Dotenv loads from `backend/.env` using explicit path.
- **Email service env vars**: `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM` (Mailpit fallback), `RESEND_API_KEY` + `RESEND_FROM` (Resend, production), `JWT_SECRET`, `JWT_EXPIRES_OFFSET_DAYS`, `FRONTEND_URL` — all in `backend/.env`. With `RESEND_API_KEY` empty, emails go through Mailpit; set it to activate real sending via Resend.
- **PEC env vars**: `PEC_SMTP_HOST` (default `smtps.pec.aruba.it`), `PEC_SMTP_PORT` (465), `PEC_USER`, `PEC_PASSWORD`, `PEC_FROM`. Current mailbox: `integra@pec.integrasystems.it` (custom PEC domain — confirm the SMTP host with the provider, `smtps.pec.aruba.it` only applies if it is Aruba-hosted). **Aruba PEC 2FA gotcha**: if the mailbox has 2-step verification, normal SMTP login fails with `535 Authentication failed` — you must generate an app-specific password ("password per email clients" in the Aruba panel) and use it as `PEC_PASSWORD`. Repeated failed logins can temporarily lock SMTP access.
- **Storage env vars**: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_BUCKET` — when set, PDFs go to Supabase Storage; else local disk. The service-role key is admin-level (bypasses RLS) — backend-only, never expose to frontend.

## Regole di business — Fine Noleggio Grenke (FLEX)

- **Formula FLEX**: contratti di locazione operativa finanziati da Grenke, durate 12–48 mesi
- **Early termination**: possibile solo dopo 12 mesi dall'attivazione del contratto
- **Opzione riscatto**: a fine contratto il cliente può riscattare i beni (a differenza della formula PLUS, che prevede reso obbligatorio)
- **Transizione automatica**: lo stato del contratto passa a "In Chiusura" automaticamente 3 mesi prima della data di scadenza
- **Workflow stati**: `Attivo → In Chiusura → Chiuso`
- **Processo di reso** (se il cliente non riscatta), 5 step obbligatori:
  1. Disattivazione Find My iPhone / Samsung Knox
  2. Reset del dispositivo (factory reset)
  3. Integrity check (verifica funzionamento e danni)
  4. Packaging originale (imballo adeguato)
  5. Spedizione a Collegno (spese a carico del cliente)
- **Comunicazioni cliente**: notifica automatica all'ingresso in "In Chiusura" + promemoria periodici fino alla scadenza
- **Edge cases da gestire**:
  - Cliente irreperibile (escalation e tentativi di contatto multipli)
  - Dispositivo non restituito entro i termini
  - Richiesta di riscatto tardiva (dopo scadenza deadline)

## Gotchas (continued)

- **PraticaDettaglio infinite loop**: avoid `useCallback` chains depending on objects created at render time (e.g. `getUtente()` returns new object each render). Use `useState` with lazy init or simple `useEffect` with primitive deps like `[id]`.
- **Recharts**: use `recharts` (not Chart.js). `ReferenceLine` for target lines, `Tooltip` with Italian formatters.

## Mission Progress

Development follows MISSIONS.md (10 missions total). Missions 1–9 completed. The platform is now deployed and in test phase (June 2026): users test the real flows on eol.noleggiosumisura.it and request adjustments. The operations manual (`manuale/`) is STALE — it will be updated in one batch (with fresh screenshots) at the end of the test phase; recent renames/changes (Clienti in attesa, rinnovo form, PEC template, pricing) are not yet reflected there.
