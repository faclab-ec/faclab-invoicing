# Faclab Invoicing — Electronic Invoice Service

Event-driven microservice that integrates with Ecuador's **SRI** (Servicio de Rentas Internas) tax authority. It listens to sale confirmation events from Kafka, generates compliant electronic invoice XML, signs it with XAdES-BES, submits it to SRI SOAP endpoints for validation and authorization, and persists the full invoice lifecycle in PostgreSQL. The consumer only stores each sale; a worker takes the invoices from a queue in PostgreSQL and talks to the SRI, so a slow SRI never holds back new sales. Each authorized invoice gets its RIDE (the printable PDF) and goes to the buyer's email with its authorized XML (S4.4).

It is **multi-company**: each company (a faclab-core tenant, one RUC) has its own fiscal profile, certificates, SRI environment and sequences per establishment and emission point. A sale says which company issues it and from where (`sales.confirmed`), and the HTTP API only shows the company of the caller's token (`tid`).

## Table of Contents

- [Architecture Overview](#architecture-overview)
- [Invoice Lifecycle](#invoice-lifecycle)
- [SRI Compliance](#sri-compliance)
- [Delivery to the buyer: RIDE and email](#delivery-to-the-buyer-ride-and-email)
- [Modules](#modules)
- [HTTP API](#http-api)
- [API Response Format](#api-response-format)
- [Kafka Topics](#kafka-topics)
- [Persistence](#persistence)
- [Configuration](#configuration)
- [Observability](#observability)
- [Local Development](#local-development)
- [Docker](#docker)
- [Project Structure](#project-structure)

---

## Architecture Overview

Clean Architecture with CQRS and domain events. Dependencies flow inward: infrastructure → application → domain.

```
┌─────────────────────────────────────────────────────┐
│                    Infrastructure                    │
│     Kafka  │  PostgreSQL  │  SRI SOAP  │  HTTP      │
├─────────────────────────────────────────────────────┤
│                    Application                      │
│      Commands  │  Queries  │  Event Handlers         │
├─────────────────────────────────────────────────────┤
│                      Domain                         │
│   Entities  │  Value Objects  │  Ports  │  Events    │
└─────────────────────────────────────────────────────┘
```

**Key patterns:**
- **Ports & Adapters:** Domain defines interfaces (ports); infrastructure provides implementations.
- **Manual DI:** All wiring done in `src/container.ts` — no framework.
- **Zod validation:** All external inputs (Kafka messages, HTTP bodies) validated at the boundary.
- **Queues in PostgreSQL:** the `invoices` table is also the work queue of the worker (`next_attempt_at`, a lease in `locked_until`/`locked_by`, `FOR UPDATE SKIP LOCKED`), and `invoice_deliveries` the queue of the deliveries to the buyers; both workers are a `QueueWorker` (`src/shared/infra/queue-worker.ts`). The `invoices` Kafka topic only carries the results for faclab-core.
- **Two processes, one image:** `server.ts` serves the API; `worker.ts` runs the consumer of `sales.confirmed`, the worker and the recovery (ADR-0007 in faclab-core). `RUN_BACKGROUND=true` (the default) runs them in the API process too.

---

## Invoice Lifecycle

Triggered by a `SaleConfirmed` event on the `sales.confirmed` Kafka topic:

```
sales.confirmed ──► consumer: ReceiveSale ──► PENDING, due now ──► offset committed
                                                   │
                      ┌──── queue (invoices table) ┘
                      ▼
          worker: PrepareInvoice ──► CREATED   (waits while the issuer isn't ready)
                     SignInvoice ──► SIGNED
                     SendInvoice ──► SENT (or REJECTED)
                AuthorizeInvoice ──► AUTHORIZED (or REJECTED)
                                     authorized XML kept in the object storage
                                          │
                      invoices ◄──────────┘  InvoiceAuthorized / InvoiceRejected, for faclab-core
```

Each transition is an isolated Command. The consumer only stores the sale as a `pending` invoice, due right away, and commits its offset. A worker takes it from the queue and `InvoiceProcessor` runs the command of its stored status, one step after another, until the invoice is authorized or rejected, a step fails or its lease is lost; then it publishes the result on `invoices` and marks it (`result_published_at`).

### Nothing is lost: pending invoices, issues and recovery

- **The sale is stored first.** `ReceiveSale` saves a `pending` invoice of its company, with the sale data and where it was made (establishment, its address and emission point), before looking at the config, so a sale confirmed while the fiscal config or the certificate are missing waits instead of failing. `PrepareInvoice` assigns the sequence (once) and builds the XML when the company's issuer is ready, dated by `INVOICE_EMISSION_DATE` (see [SRI Compliance](#sri-compliance)).
- **Idempotent.** The invoice id is a UUID v5 of the message's `event_id`: the same message twice creates one invoice. A resend from faclab-core (new `event_id`) is ignored while the sale has an invoice in progress; the partial unique index `uq_invoices_active_sale` (company and sale) keeps that true when two resends arrive at the same time. If the sale's invoice is already `authorized` and its result went out, the resend publishes the result again (`result_published_at` cleared, due now): faclab-core only resends a sale that still waits for its result (S4.3), so the first one may never have reached it. Updates check a `version` column (optimistic locking).
- **The queue** is the `invoices` table (S4.2). `next_attempt_at` says when the worker has something to do with an invoice: its next step, a retry after an issue, or telling faclab-core its result. Each transition sets it to now; a transient issue to its backoff; it is null while the invoice waits for its issuer or a manual retry, and once its result is published. A worker takes due invoices with `FOR UPDATE SKIP LOCKED` and holds each with a lease (`locked_until`, `locked_by`, `INVOICE_LOCK_TIMEOUT_MS`, renewed after each step): two workers, in one process or several, never run the same invoice, so it is never sent twice. If a worker dies, its invoices are taken again once their lease runs out; a restart picks up whatever is due. Each worker runs `INVOICE_WORKER_CONCURRENCY` invoices at once and looks for work every `INVOICE_POLL_INTERVAL_MS`. Nothing in the queue changes the invoice's `version`.
- **A failed step is recorded, not thrown.** The invoice keeps its status and gets an `issue` (`code`, `message`, `at`), `attempts` and `nextAttemptAt`; the next transition clears it. A `sales.confirmed` message the consumer can't take (malformed, or still failing after its retries, e.g. a database outage) is kept as a [dead letter](#dead-letters). A job that breaks for another reason (the database) waits `INVOICE_RETRY_INTERVAL_MS` before the queue gives it out again.
  - Issuer problems (`CONFIG_MISSING`, `CONFIG_INVALID`, `ENVIRONMENT_NOT_ALLOWED`, `CERTIFICATE_NOT_SELECTED`, `CERTIFICATE_NOT_FOUND`, `CERTIFICATE_EXPIRED`, `CERTIFICATE_UNREADABLE`, `CERTIFICATE_RUC_MISMATCH`) wait until the company's issuer is ready.
  - `ISSUER_RUC_MISMATCH`: the sale names a RUC other than the company's profile. The invoice waits until the profile has that RUC.
  - `SRI_UNAVAILABLE` (SOAP error or timeout, or an authorization without its number or voucher), `SRI_PROCESSING` (no authorization yet, or `EN PROCESO`), `STORAGE_UNAVAILABLE` (the authorized XML couldn't be kept: the invoice stays `sent`) and `UNEXPECTED_ERROR` are retried after 1, 5, 15 and then every 60 minutes, up to 10 attempts; after that only by hand.
  - `XML_SCHEMA_INVALID` (the XML doesn't pass the SRI's XSD; the message lists the first errors) and `INVOICE_DATA_INVALID` (its payments don't add up to the total) mean the invoice itself is wrong: they are never retried automatically, only by hand (`POST /api/invoices/:id/retry` or "retry all") once the cause is fixed. The invoice keeps its number.
  - A reception `DEVUELTA` whose only messages are 43 (access code already registered) or 70 (access code being processed) means the SRI already has the voucher: the invoice moves on to authorization.
- **Results for faclab-core.** Once authorized or rejected, the worker publishes `InvoiceAuthorized` or `InvoiceRejected` on `invoices` and sets `result_published_at`. If Kafka fails, the invoice stays due and is published again after `INVOICE_RETRY_INTERVAL_MS`; a repeat is harmless (faclab-core ignores it).
- **Recovery** (`InvoiceRecoveryService`) puts back in the queue the invoices that wait for something other than a date: those waiting for their issuer (once it is ready, checked again for each company), and with "retry all" also the transient issues not yet due, the invalid invoices and those past the automatic limit. It only sets their `next_attempt_at`; a worker runs them. It runs in the worker at start and every `INVOICE_RETRY_INTERVAL_MS`, in the API right after a company's config or a certificate changes (only that company's invoices), and from `POST /api/invoices/retry` (the caller's company). Each company's issuer is checked on its own: one that can't invoice doesn't hold back another. It holds no lock: two runs at once only repeat an update. The worker checks the issuer of an invoice released this way again instead of trusting an answer it cached before the change.
- **Manual retry** (`POST /api/invoices/:id/retry`) holds the invoice in the queue, runs one step in the API and lets it go; if a worker is running it at that moment it answers 409 `INVOICE_IN_PROGRESS`. The worker goes on with the next steps and publishes the result.
- **Readiness** (`IssuerReadinessService`, `GET /api/invoicing/status`), per company: config saved and valid (13-digit RUC), an SRI environment this deployment reaches (only `NODE_ENV=production` reaches production), a certificate of its RUC selected, present, not expired and readable with its stored password. Warnings: certificate expiring within 30 days, SRI test environment. Cached for a minute per company and refreshed on that company's config or certificate changes.

### Dead letters

The consumer retries a failing message (3 times, with backoff) and then keeps it in the `dead_letters` table (S4.3; before, the `dlq` topic, which nothing read): consumer group, topic, partition and offset, key, headers, the message as it arrived, its company (`faclab-tenant-id`, when it is a valid id), the error, `error_type` (`NON_RETRYABLE` for malformed messages, `MAX_RETRIES_EXHAUSTED`) and the attempts. Only then is the offset committed; if the message can't be kept either (the database is down), the offset isn't committed and the message comes back once the database does. A message delivered again after a failed commit is kept once (`uq_dead_letters_message`). The pending ones are counted by topic in `faclab.dead_letters.pending` (S7.2; before, the counter `dlq.message.count`).

Processing one again is a platform task, across companies, with the CLI (`npm run cli`, on the compiled code; in the image, which has no npm, `docker run --rm ... faclab-invoicing node dist/cli.js ...`):

```bash
npm run cli -- dead-letters [--limit N]                        # pending ones, oldest first
npm run cli -- dead-letter-reprocess --id 12 --by ana          # one
npm run cli -- dead-letter-reprocess --all --by ana            # every pending one
```

The message goes through the same handler as in the consumer: a `sales.confirmed` becomes a `pending` invoice and the worker invoices it. It is safe to repeat (the same `event_id` gives the same invoice). `--by` is required and stays on the row (`reprocessed_by`, `reprocessed_at`, `status = reprocessed`) and in the log; a message that fails again stays `pending` with `reprocess_error`, and the command exits with 1. Fix the cause first: a malformed message fails the same way, and so does one of a contract version this service no longer accepts (from before the contracts were consolidated in v1): discard those.

A reprocessed dead letter keeps the whole message (a sale with its buyer) for 30 days (`DEAD_LETTER_RETENTION_DAYS`) and the worker then deletes it, hourly (S8.7); the pending ones stay until somebody reprocesses them.

### Personal data: export and termination of a company (S8.7)

The buyers' data is the company's: it can take it out and, when its contract ends, what the law doesn't require us to keep is deleted. The procedure for both services, with the same RUC and in this order, is in faclab-core's `docs/offboarding-runbook.md`; the policy and its dates, in `docs/data-protection.md`. Platform CLI, on the compiled code, `--by` is who does it:

```bash
npm run cli -- tenant-export --ruc R --out DIR --by ana        # a folder: CSVs, issuer.json, xml/, ride/, manifest.json
npm run cli -- tenant-offboard-plan --ruc R                    # what anonymizing would do and what stays
npm run cli -- tenant-offboard-start --ruc R --by ana [--grace-days 30] [--retention-ends 2033-11-25]
npm run cli -- tenant-offboard-cancel --ruc R --by ana         # only before anonymizing
npm run cli -- tenant-anonymize --ruc R --by ana [--execute] [--skip-grace]   # without --execute: the plan
npm run cli -- tenant-purge --ruc R --by ana --confirm-ruc R [--execute]      # after the tax retention
```

- **Export:** the authorized XML and the RIDE of each authorized document (the RIDEs not generated yet are drawn then), the documents with the buyer's data (`invoices.csv`), the deliveries, the sequences, the audit log and the fiscal profile. The certificate comes as metadata (never the `.p12` nor its password). Nothing of another company. The folder is zipped by hand (`zip -r`): no dependency was added for it.
- **Start:** `tenant_offboarding` keeps the dates (grace period, end of the tax retention; core's `retentionEndsAt` goes in `--retention-ends` so both agree) and who started it.
- **Anonymize** (after the grace period, with no document or delivery still in the queue): clears the buyer's email and phone from `invoices.sale` and `credit_note`, the deliveries' address and mail server answers, the SRI's free text, the dead letters, the issuer's email and logo, and the names in `issuer_audit`; deletes the certificates (the private key). **The signed XML and the RIDE are the legal record: never edited.** The invoices, their numbers and the buyer's identification stay.
- **Purge** (after the retention, `--confirm-ruc`): deletes every row of the company and its objects under `tenants/<id>/`; `tenant_offboarding` stays with `purged_at` as the proof of erasure. With the bucket's Object Lock (compliance) a delete only adds a marker: the locked versions go with their own date.
- `issuer_audit` stays append-only for the service: the offboarding's transaction sets `faclab.offboarding = 'on'` (`SET LOCAL`), the only case its trigger lets an entry change.
- **Logs and spans** never carry the buyer's data: `customer`, `buyer`, `address`, `phone`, `taxId` and `email` are redacted by key, and the messages of errors (the SRI's, the XSD's, zod's) lose their emails and identifications (`scrubMessage`, `failSpan`).

### Numbering

The access code's numeric code (8 digits, ficha técnica 5.2) is random (`crypto.randomInt`), drawn when the sequence is assigned and kept with the invoice (`numeric_code`): the code says nothing of the sale and a retry builds the same one.

The SRI number (`secuencial`, 9 digits) is per company, establishment, emission point and document type (`sequences`). `PrepareInvoice` takes it in the same transaction that stores it on the invoice (`INSERT ... ON CONFLICT DO UPDATE SET last_value = last_value + 1 RETURNING`): concurrent invoices of an emission point get consecutive numbers, none twice, and a failed save gives it back. The first invoice of an emission point is `000000001`, unless `PUT /api/sequences/{establishment}/{emissionPoint}` set where it continues (for example after a previous system); that value never goes back (`SEQUENCE_CANNOT_GO_BACK`, 409), and saving the fiscal profile never moves a counter. `uq_invoices_tenant_number` refuses the same number twice in an emission point; a rejected invoice keeps its number.

---

### Credit notes (S4.5)

A credit note (codDoc 04) is a row of `invoices` with `doc_type = '04'`: same steps, queue, worker, signature, sending, authorization, kept XML, RIDE and delivery. What changes per type is in `VoucherKind` (`invoice-voucher.ts`, `credit-note-voucher.ts`): why it can't be issued, what must add up and how its XML is built. `PrepareInvoiceCommand` does the rest.

```
credit_notes.requested ──► consumer: ReceiveCreditNote ──► PENDING, due now ──► offset committed
                                                   │
                      worker: Prepare, Sign, Send, Authorize (like any invoice)
                                                   │
                      credit_notes.results ◄───────┘  CreditNoteAuthorized / CreditNoteRejected
```

- **What it modifies comes from the invoice.** `ReceiveCreditNote` reads the invoice named by `invoice_id` in the company and keeps its number, its date (the first 8 digits of its access code) and its buyer, the only valid receiver. faclab-core only says what to credit, why and from which emission point.
- **Rejected without a number**: an invoice that doesn't exist in the company, isn't authorized, isn't an invoice, or was issued to the final consumer (`customer` null or thirteen nines): NAC-DGERCGC25-00000014, art. 3, and ficha 5.7. faclab-core already refuses such a refund; this is the last barrier.
- **Idempotent.** Id: UUID v5 of the `event_id`. `uq_invoices_active_credit_note` keeps one active document per credit note of faclab-core (`request_id`). Asking again after a rejection issues another one, with another number; if it is authorized, its result is published again.
- **Its own numbering**: `sequences.doc_type`, and `uq_invoices_tenant_number` includes the type. `PUT /api/sequences/:establishment/:emissionPoint` takes an optional `docType`.
- **Its result goes on its own topic.** On `invoices`, faclab-core would mark the sale as invoiced. `VoucherResultProducer` picks the topic by event.
- **The buyer gets it** (reformatoria 1 of the resolution asks to inform any change): a delivery with its RIDE and XML, like an invoice. The RIDE follows the ficha: document modified, its date and the reason, without payments, discount or tip.

## SRI Compliance

Checked against the SRI's offline scheme ficha técnica **2.34** (27/07/2026), the factura and notaCredito XSD and resolutions NAC-DGERCGC25-00000014 and NAC-DGERCGC25-00000017, all from [sri.gob.ec/facturacion-electronica](https://www.sri.gob.ec/facturacion-electronica) (S4.1, 2026-10-29).

- **Credit notes**, `notaCredito` 1.1.0 (section above). They carry no time limit: NAC-DGERCGC25-00000017 replaced art. 5 of the 14 and removed the 12 months. Cancelling online until the 7th of the next month is done by hand in the SRI's portal, and cancelling a credit note needs the receiver's acceptance (art. 4): neither is done here.
- **XML version 1.1.0.** 2.0.0 and 2.1.0 only add the invoice that replaces a remission guide and third-party items. The XSD is in `resources/xsd/` (its README has the source, the hashes and the one local change: the Negocio Popular legend of `contribuyenteRimpe`, required by the ficha but missing from the published XSD).
- **XSD before signing.** `PrepareInvoice` validates every XML with libxml2 (`xmllint-wasm`); a failure stays as a `XML_SCHEMA_INVALID` issue. Free texts are fitted to the schema first: one line, at most 300 characters; a SKU longer than 25 is left out of `codigoAuxiliar`; `pagos` is left out when the sale has no payments.
- **Issuer legends**, from the fiscal profile: `agenteRetencion` (Anexo 21: the resolution number, up to 8 digits without leading zeros), `contribuyenteRimpe` (Anexo 22: `CONTRIBUYENTE RÉGIMEN RIMPE` or `CONTRIBUYENTE NEGOCIO POPULAR - RÉGIMEN RIMPE`) and `contribuyenteEspecial` (3 to 13 letters or digits). `PUT /api/company-config` refuses other formats (422) and readiness reports stored ones that don't fit (`CONFIG_INVALID`).
- **RUC of the provider** (Anexo 26, Res. NAC-DGERCGC26-00000027): with `INVOICING_PROVIDER_RUC`, every invoice carries `<campoAdicional nombre="RUC Proveedor">`, the RUC of whoever runs Faclab. The ficha makes it mandatory 60 days after the resolution's publication for issuers that use third-party systems: set it in production.
- **Emission date** (D-4, `INVOICE_EMISSION_DATE`). `sale` (default): when faclab-core asked to invoice the sale, the `occurred_at` of `sales.confirmed` (the confirmation, or the resend). Since 2026-01-01 vouchers must be transmitted when they are issued (Res. NAC-DGERCGC25-00000014 removed the 4 working days; the SRI answers error 65, *fecha de emisión extemporánea*): an invoice that waited may then be rejected, and a resend from faclab-core dates it again. `prepared`: when the XML is built, as before S4.1. Invoices received before S4.1 have no request date and use the second.
- **Final consumer** (`FINAL_CONSUMER_MAX_TOTAL`, default 50, ficha 9.10): a sale without a customer over the limit is rejected before it takes a number, with the reason in `InvoiceRejected`, so faclab-core shows it. Such invoices can't be annulled nor corrected with a credit note since 2026 (Res. NAC-DGERCGC25-00000014).
- **Payments**: `pagos` must add up to `importeTotal` (faclab-core sends what each payment applied since S3.3); otherwise `INVOICE_DATA_INVALID`. Each method maps to a `formaPago` of Tabla 24 (`PAYMENT_METHOD_CODES`): cash `01`, debit card `16`, credit card `19`, transfer and other `20`.
- **Sales on credit** (S5.5): what the customer owes travels as a `CREDIT` payment with `term_days`, its payment terms (`sales.confirmed`). It is written as `formaPago` `20` (a contractor usually pays by transfer or check) followed by `plazo` and `unidadTiempo` `dias`, in the XSD's order; the RIDE prints the term next to the payment.
- **Authorized invoice.** When the SRI authorizes, the `autorizacion` document (status, `numeroAutorizacion`, `fechaAutorizacion`, environment and the signed voucher in CDATA) goes to the object storage at `tenants/{tenant_id}/invoices/{year of emission}/{access code}.xml` **before** the invoice is marked: an authorized invoice always has its XML. The invoice keeps the number, the date and the key; `GET /api/invoices/:id/authorized-xml` downloads it. `fechaAutorizacion` is in UTC (the SOAP client parses it). Invoices authorized before S4.1 have none. The invoice is saved as authorized together with its delivery to the buyer, in one transaction (see [Delivery to the buyer](#delivery-to-the-buyer-ride-and-email)).

- **Construction materials** (Anexo 23 of the technical sheet 2.34, Res. NAC-DGERCGC24-00000013, S4.6). A line with `construction_material_code` carries that exact code of Table 31 (`F010401`, cement) in `codigoAuxiliar` instead of the SKU. Credit notes carry it in `codigoAdicional`: the annex only names `codigoAuxiliar`, which a credit note doesn't have, but its change log covers "documentos complementarios" (to confirm with the accountant). A line whose code is `null` keeps the SKU. faclab-core keeps the catalog and requires the 5% rate; here it is copied as it comes, so a new code of the SRI doesn't stop an invoice.

Not covered yet: the Gran Contribuyente legend (Anexo 24).

---

## Delivery to the buyer: RIDE and email

Every authorized invoice gets its **RIDE** (Representación Impresa del Documento Electrónico) and, when the buyer has an email, an email with the RIDE and the authorized XML (S4.4).

### The RIDE

- **What it prints** (`src/modules/invoice/domain/ride.ts`, `buildRide`): the issuer (razón social, nombre comercial, RUC, dirección matriz and of the establishment, contribuyente especial, obligado a llevar contabilidad, agente de retención, RIMPE legend); `FACTURA No. 001-001-000000123`, the authorization number and date (Ecuador time), environment (PRUEBAS/PRODUCCIÓN), emission and the **access code as a Code 128 barcode**; the buyer and the emission date; the detail (main and auxiliary code, quantity, description, unit price with up to 6 decimals, discount, total); the subtotals by rate (the general 15%, 0%, not taxed and exempt always, other rates when present), subtotal without taxes, discount, IVA by rate, tip and total; the payments with their names of Tabla 24; and the additional information.
- **Where it comes from:** the signed XML the SRI authorized plus its authorization, never the current profile: the RIDE says exactly what was authorized. Only the **logo** is the company's current one (`PUT /api/company-config/logo`).
- **How:** [pdfkit](https://pdfkit.org) (`PdfKitRideRenderer`, A4, the detail header repeated on each page, "Página n de m") with its standard Helvetica (WinAnsi: characters outside it print as `?`), and [bwip-js](https://github.com/metafloor/bwip-js) for the barcode. Pure JavaScript: no browser in the image.
- **Where it is kept:** next to the authorized XML, `tenants/{tenant_id}/invoices/{year}/{access code}.pdf`. Generated once (`RideService.ensure`): by the delivery, or by `GET /api/invoices/:id/ride` for invoices authorized before S4.4.
- **The logo:** PNG (not interlaced) or JPEG, up to 300 KB and 2000 × 2000 pixels, kept at `tenants/{tenant_id}/issuer/logo`. It is decoded completely when uploaded and before drawing it (`inspectLogo`): pdfkit decodes PNGs with transparency in a callback where a corrupt image would crash the process. One that can't be drawn leaves the RIDE without a logo.

### Deliveries

The authorization creates a delivery (`invoice_deliveries`, kind `authorization`) **in the same transaction** that saves the invoice as authorized: an authorized invoice always has one, and a retried step doesn't create another (`uq_invoice_deliveries_authorization`). `POST /api/invoices/:id/email` creates another one (kind `resend`, `requested_by` from the token); while one is pending (`uq_invoice_deliveries_pending`) it answers that one. The table is the queue of the **delivery worker** (`INVOICE_DELIVERY_CONCURRENCY` slots, a `deliver invoice` span child of the authorization's trace), like the invoices' one. Each delivery:

1. makes sure the RIDE is kept;
2. ends `disabled` when sending is off (`INVOICE_EMAIL_ENABLED=false`), or `no_recipient` when the buyer has no valid email (the final consumer): only the RIDE;
3. sends the email and ends `sent` (with the server's answer and the message id), `bounced` (a 5xx to the envelope or the message: not retried) or stays `pending` after a failure (4xx, connection, timeout, a refused login), retried 1, 5, 15 and then every 60 minutes; after 10 attempts, `failed`.

A storage failure doesn't count as an attempt: the worker gives the delivery out again after `INVOICE_RETRY_INTERVAL_MS`. If the process dies after the server accepted the email and before the delivery is saved, the buyer gets it twice (at least once).

### The email

- **Who to:** only the buyer's email of the sale (`customer.email` of `sales.confirmed`), one valid address. A resend has no body and never takes another address.
- **From:** `"<trade name of the issuer>" <INVOICE_EMAIL_FROM>`, the platform's address (SPF/DKIM only for the platform's domain), and **Reply-To** the issuer's `email` from its fiscal profile, when it has one.
- **What:** subject `Factura electrónica No. 001-001-000000123 de <issuer>`, a short text and HTML body (number, date, total, access code, authorization) and two attachments, `<access code>.xml` and `<access code>.pdf`. An invoice of the SRI's testing environment goes to the buyer too, with `[PRUEBAS]` before the subject and the note *Comprobante emitido en el ambiente de pruebas del SRI, sin validez tributaria*.
- **Any SMTP server** (D-3, [nodemailer](https://nodemailer.com)): the provider is chosen where it is deployed (S8.1). In production, without `SMTP_SECURE=true` the connection must upgrade with STARTTLS. Locally, faclab-infra's Mailpit keeps every email at `http://localhost:8025` and delivers none.
- **Personal data:** the logs carry the delivery and invoice ids and the status, never an address nor the server's text (`email`, `recipient` and `replyTo` are redacted). The send log (`GET /api/invoices/:id/emails`) shows them to the company.
- **Rollback:** `INVOICE_EMAIL_ENABLED=false` stops every send, also of the deliveries already pending, which end `disabled`; RIDEs are still generated.

Each attempt counts in `faclab.invoices.deliveries` by result (`sent`, `bounced`, `retry`, `failed`, `no_recipient`, `disabled`) and the pending ones in `faclab.invoices.pending_deliveries` (S7.2, see [Observability](#observability)).

Not covered yet: bounces that arrive later (DSN or provider webhooks), limits on resends, and the RIDE of other documents (credit notes, S4.5).

---

## Modules

### `invoice`

Core business module. Manages the full invoice lifecycle.

| Layer | Contents |
|-------|----------|
| `domain/` | `Invoice` entity, `AccessCode` VO, `InvoiceIssue`, `ValidationVoucher`, `AuthorizationVoucher`, `InvoiceDelivery`, `buildRide`, `buildInvoiceEmail`, port interfaces (`InvoiceQueue`, `DeliveryQueue`, `RideRenderer`, `InvoiceMailer` among them), result events |
| `app/` | `ReceiveSaleCommand`, `PrepareInvoiceCommand`, `SignInvoiceCommand`, `SendInvoiceCommand`, `AuthorizeInvoiceCommand`, `RetryInvoiceCommand`, `ResendInvoiceEmailCommand`, `SaleConfirmedHandler`, `InvoiceProcessor`, `InvoiceRecoveryService`, `RideService`, `InvoiceDeliveryProcessor`, list/get/status/RIDE/send log queries |
| `infra/` | `PgInvoiceRepository`, `PgInvoiceQueue`, `PgInvoiceDeliveryRepository`, `InvoiceWorker`, `SignerAdapter`, `SriValidationAdapter`, `SriAuthorizationAdapter`, `XadesSigner`, `P12Reader`, `S3DocumentStorage`, `PdfKitRideRenderer`, `NodemailerInvoiceMailer`, Kafka consumer/producer, `RecoveryScheduler`, HTTP routes |

### `certificate`

Manages PKCS#12 digital signing certificates.

| Layer | Contents |
|-------|----------|
| `domain/` | `Certificate` entity, `P12ParserPort`, `SecretCipherPort` |
| `app/` | `UploadCertificateCommand`, `GetCertificateCommand`, `ListCertificatesCommand`, `DeleteCertificateCommand`, `CertificateKeyLoader` |
| `infra/` | `PgCertificateRepository`, `P12ParserAdapter`, HTTP routes |

Each certificate belongs to a company and keeps its `.p12` file and its password in the database, both encrypted (AES-256-GCM, key in `CERTIFICATE_PASSWORD_KEY`); signing uses the certificate the company's profile selects. On upload:

- The company's fiscal profile must exist (`ISSUER_NOT_CONFIGURED`, 409): the certificate is checked against its RUC.
- The RUCs and cédulas the certificate names are read from its subject (`serialNumber`, `UID`, `organizationIdentifier`) and from the CA's private extensions (`1.3.6.1.4.1.*`, where the BCE, Security Data and others write them): `taxIds`. One must be the issuer's RUC, or its cédula when the RUC is the cédula plus `001` (a natural person). Otherwise `CERTIFICATE_RUC_MISMATCH` (422); without any, `CERTIFICATE_RUC_UNKNOWN` (422).
- Expired certificates are rejected (`CERTIFICATE_EXPIRED`, 422); the expiry date (`validTo`) is kept and readiness warns 30 days before.
- A wrong password is `CERTIFICATE_PASSWORD_INVALID` (422) and a file that isn't a `.p12` with its private key `CERTIFICATE_FILE_INVALID` (422), never node-forge's text. Before reading it: no file `CERTIFICATE_FILE_REQUIRED`, another extension `CERTIFICATE_FILE_TYPE_INVALID` (`.p12` in any case), over 64 KB `CERTIFICATE_FILE_TOO_LARGE` (400).
- When the company has no certificate in force (none selected, or the selected one is gone or expired), the uploaded one is selected in the same transaction and the answer says `selected: true`. Replacing one that still works is chosen in the profile.

Selecting a certificate in the profile checks the same: it must be one of the company's certificates and name its RUC. The selected one can't be deleted (`CERTIFICATE_IN_USE`, 409).

### `company-config`

The fiscal profile of each company (RUC, names, main address, SRI environment, special taxpayer and withholding agent resolutions, RIMPE regime, accounting, the email buyers reply to and the logo of its RIDEs) and its invoice sequences. The establishment, its address and the emission point are not in the profile: each sale brings them.

| Layer | Contents |
|-------|----------|
| `domain/` | `CompanyConfig` entity, sequences, readiness types |
| `app/` | `SaveCompanyConfigCommand`, `GetCompanyConfigQuery`, `SetIssuerLogoCommand`, `DeleteIssuerLogoCommand`, `GetIssuerLogoQuery`, `ListSequencesQuery`, `SetNextSequenceCommand`, `IssuerReadinessService` |
| `infra/` | `PgCompanyConfigRepository`, `PgSequenceRepository`, HTTP routes |

---

## HTTP API

Interactive docs available at `http://localhost:3173/docs` (Scalar UI) when the service is running. Every route works on the company of the token (`tid`): another company's invoice, certificate or profile answers as one that doesn't exist.

### Invoices

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/invoicing/status` | Whether the company's issuer can invoice, with issues and counts |
| `GET` | `/api/invoices` | One page of documents (invoices and credit notes; `docType` filters: `01`, `04`), latest first, with `meta.pagination` (`limit` 1-1000, default 100; `offset`; `status`; `fromDate`/`toDate`, days in Ecuador; `attention=true`: only pending or failed ones) |
| `GET` | `/api/invoices/by-sale/:saleId` | Documents of a sale: its invoices and credit notes (`docType`, `sourceInvoiceId`) |
| `GET` | `/api/invoices/:id` | Get invoice by ID, with `authorizationNumber` and `authorizedAt` once authorized |
| `GET` | `/api/invoices/:id/authorized-xml` | The authorized XML as an attachment (`<access code>.xml`); 404 until authorized |
| `GET` | `/api/invoices/:id/ride` | The RIDE as an attachment (`<access code>.pdf`), generated the first time; 404 until authorized |
| `POST` | `/api/invoices/:id/email` | Send it to the buyer's email of the sale again (202, the delivery; no body) |
| `GET` | `/api/invoices/:id/emails` | Its send log, latest first |
| `POST` | `/api/invoices/:id/retry` | Run the next step of an unfinished invoice now; the worker goes on with the rest |
| `POST` | `/api/invoices/retry` | Put back in the queue every invoice that needs attention (202, `queued`: how many) |

### Public API (`/api/v1/invoices`, S6.3)

For faclab-core's integration clients, behind the same domain and token as faclab-core's `/api/v1` (Caddy routes `/api/v1/invoices*` here). Their access token (`sub` `client:…`, `scope`, `bids`) needs `invoices:read`; a person's token answers 403 `PERMISSION_DENIED`, and an integration's token on the routes above 403 `INTEGRATION_NOT_ALLOWED`. A client limited to some branches only sees the documents of those branches (documents received before S6.3 have no branch: only a client without a limit sees them). The contract is `docs/public-api/openapi-v1.json` (`npm run public-openapi` writes it; the CI compares it with the base branch's).

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/v1/invoices` | Invoices and credit notes (`documentType`), with `limit` (1-200, default 50), `offset`, `sort` (`createdAt`, `updatedAt`, `id`, `-` descending), `saleId`, `status` (`PROCESSING`, `AUTHORIZED`, `REJECTED`), `documentType`, `branchId`, `from`/`to` and `updatedSince` (ISO 8601) |
| `GET` | `/api/v1/invoices/:id` | One document: number, access code, authorization, rejection reason, total |
| `GET` | `/api/v1/invoices/:id/xml` | The authorized XML; 404 until authorized |
| `GET` | `/api/v1/invoices/:id/ride` | The RIDE (PDF); 404 until authorized |

Every response carries `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset` and `RateLimit-Policy`; over the client's or the company's limit, 429 `RATE_LIMITED` with `Retry-After` (counters in `api_rate_limits`, purged by the worker). Validation errors answer 422 here. This service can't see a client's revocation: its token works here until it expires (15 minutes at most).

### Certificates

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/certificates` | Upload a `.p12` certificate (`multipart/form-data`) |
| `GET` | `/api/certificates` | List the company's certificates |
| `GET` | `/api/certificates/:id` | Get certificate by ID |
| `DELETE` | `/api/certificates/:id` | Delete certificate |

### Company Config

| Method | Path | Description |
|--------|------|-------------|
| `PUT` | `/api/company-config` | Create or update the company's fiscal profile (`branchCode`, `salePointCode`, `branchAddress` and `invoiceSequence` are ignored). `environment: 2` is refused (`USE_GO_LIVE`): production is entered with `go-live` |
| `POST` | `/api/company-config/go-live` | Move the company from the SRI's test environment to production (S8.5): `{ "confirmRuc", "acknowledge": true }`, a ready issuer and an authorized test invoice; forgets the test invoices, gives their numbers back to the counters (when they are the last ones) and records it in `issuer_audit`. Only where `NODE_ENV=production` |
| `POST` | `/api/invoicing/test-invoice` | Issue the onboarding's test invoice (S8.5): 1 cent to the final consumer through the whole pipeline against the SRI's test environment; its result isn't published to faclab-core. Body `{ establishment?, emissionPoint? }` (default `001`/`001`). Answers the one in progress or authorized instead of a second |
| `GET` | `/api/invoicing/test-invoice` | Its status (`NONE`, `PROCESSING`, `AUTHORIZED`, `REJECTED`), number and the SRI's reason; while processing, why the last attempt failed (`issueCode`), `attempts` and `nextAttemptAt` |
| `GET` | `/api/company-config` | Get the company's fiscal profile, with its `email` and `hasLogo` |
| `PUT` | `/api/company-config/logo` | Upload the logo of its RIDEs (`multipart/form-data`, field `file`: PNG or JPEG, 300 KB, 2000 × 2000 px) |
| `GET` | `/api/company-config/logo` | The logo as uploaded; 404 without one |
| `DELETE` | `/api/company-config/logo` | Remove it (204, also without one) |
| `GET` | `/api/sequences` | The company's invoice counters, by establishment and emission point |
| `PUT` | `/api/sequences/:establishment/:emissionPoint` | Where the numbering of an emission point continues (`{ "nextSequence": 42 }`), never backwards |

### Health

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Service health check. The worker answers it too, on its own `HTTP_PORT`: 503 `stalled` once its slots stop finishing cycles |

---

## API Response Format

All endpoints return a consistent JSON envelope.

### Success

```json
{
  "data": { } ,
  "meta": {
    "requestId": "73e47c92-cfa9-49a6-86c5-c027a0adb6ae",
    "timestamp": "2026-04-08T14:31:02.563Z"
  }
}
```

`data` can be an object (single resource) or an array (collection). `meta` is always present.

### Error

```json
{
  "errors": [
    {
      "code": "NOT_FOUND",
      "message": "Invoice not found"
    }
  ],
  "meta": {
    "requestId": "73e47c92-cfa9-49a6-86c5-c027a0adb6ae",
    "timestamp": "2026-04-08T14:31:02.563Z"
  }
}
```

#### Error codes

| Code | HTTP status | When |
|------|-------------|------|
| `NOT_FOUND` | 404 | Resource does not exist |
| `BAD_REQUEST` | 400 | Invalid input (a logo without its file, etc.) |
| `CERTIFICATE_FILE_REQUIRED` / `CERTIFICATE_FILE_TYPE_INVALID` / `CERTIFICATE_FILE_TOO_LARGE` | 400 | Uploading a certificate without a file, with another extension than `.p12` or over 64 KB |
| `VALIDATION_ERROR` | 422 | Request body fails schema validation, unknown `signingCertId` |
| `CERTIFICATE_PASSWORD_INVALID` | 422 | The password doesn't open the uploaded `.p12` |
| `CERTIFICATE_FILE_INVALID` | 422 | The uploaded file isn't a `.p12` with its certificate and private key |
| `CERTIFICATE_EXPIRED` | 422 | Uploading an expired certificate |
| `CERTIFICATE_RUC_MISMATCH` | 422 | The certificate names another RUC (upload or selection) |
| `CERTIFICATE_RUC_UNKNOWN` | 422 | The certificate names no RUC nor cédula |
| `ISSUER_NOT_CONFIGURED` | 409 | Uploading a certificate or a logo before saving the fiscal profile |
| `LOGO_INVALID` / `LOGO_TOO_LARGE` | 422 | A logo that isn't a PNG (not interlaced) or JPEG of at most 2000 × 2000 px, or weighs over 300 KB |
| `INVOICE_NOT_AUTHORIZED` | 409 | Resending an invoice that isn't authorized |
| `EMAIL_DISABLED` | 409 | Resending while `INVOICE_EMAIL_ENABLED=false` |
| `BUYER_EMAIL_MISSING` | 409 | Resending an invoice whose buyer has no valid email |
| `STORAGE_UNAVAILABLE` | 503 | The object storage failed (RIDE, authorized XML, logo); try again later |
| `CERTIFICATE_IN_USE` | 409 | Deleting the certificate selected in the company config |
| `SEQUENCE_CANNOT_GO_BACK` | 409 | Setting a sequence below a number already issued |
| `INVOICE_NOT_RETRYABLE` | 409 | Retrying an invoice that is already authorized or rejected |
| `INVOICE_IN_PROGRESS` | 409 | Retrying an invoice while a worker runs one of its steps |
| `INTERNAL_ERROR` | 500 | Unexpected server error |

### Request ID propagation

Every response includes a `requestId` in `meta`. If the request carries an `X-Request-ID` header, that value is used as-is (useful for distributed tracing). Otherwise a UUID v4 is generated automatically.

```bash
curl -H "X-Request-ID: my-trace-id" http://localhost:3173/api/invoices
# → meta.requestId will be "my-trace-id"
```

---

## Kafka Topics

| Topic | Direction | Schema |
|-------|-----------|--------|
| `sales.confirmed` | Inbound | Contract `contracts/events/sales.confirmed/v1.schema.json`; validated with `SaleConfirmedMessageSchema` (`messaging/schemas.ts`) |
| `credit_notes.requested` | Inbound | Contract `contracts/events/credit_notes.requested/v1.schema.json`; validated with `CreditNoteRequestedMessageSchema` |
| `credit_notes.results` | Outbound | Contract `contracts/events/credit_notes.results/v1.schema.json`; `CreditNoteAuthorized` and `CreditNoteRejected`, for faclab-core |
| `invoices` | Outbound | Contract `contracts/events/invoices/v1.schema.json`; only the results, `InvoiceAuthorized` and `InvoiceRejected`, sent through `toInvoiceMessage`. `InvoiceRejected` carries the SRI's messages in `reason`, which faclab-core shows in the sale |

Until S4.2 the service also consumed `invoices` to move each invoice to its next step; the queue in PostgreSQL does that now, and the topic only tells faclab-core the result: on `InvoiceAuthorized` it marks the sale as `INVOICED`, on `InvoiceRejected` its invoice as rejected. Each `invoices` message carries the invoice's company as its key and in the `faclab-tenant-id` header (not in the body, whose v1 schema is closed): faclab-core opens that company's context with it.

**Partitions without a committed offset are read from the beginning** (`consumerOptions`), like faclab-core's consumer. With the default, what arrives while the service is down would be lost: the first message of a new topic, or of a company in a partition. Handlers are idempotent, so reading again is safe.

**Which company, from where.** `sales.confirmed` brings `tenant_id` (the company), `issuer_ruc`, `establishment_code`, `establishment_address` and `emission_point_code`. The invoice is issued with that company's profile, certificate and sequence, and the XML's `estab`, `ptoEmi` and `dirEstablecimiento` (left out when the address is `null`) are the message's; `dirMatriz` is the profile's main address.

Each `sales.confirmed` item carries `invoice_discount`, `invoice_base` and `invoice_tax`: the line's `descuento`, `precioTotalSinImpuesto`/`baseImponible` and IVA `valor`, already rounded to cents and with the sale-level discount prorated by faclab-core. The XML uses them as they are (the SRI invoice has no sale-level discount), so the bases plus VAT add up to the sale total. Money is summed in cents and written with two decimals.

**Decimal quantities (S5.1).** A hardware store sells 2.5 m of cable: each `quantity` of `sales.confirmed` and `credit_notes.requested` is decimal text with up to six decimals (`"2.500000"`), as faclab-core's unit of measure allows. `cantidad` and `precioUnitario` are written with `formatDecimal6` (`voucher-xml.ts`): the message's text, never through a float, without trailing zeros (`2.5`, `10`) and never as an exponent, which `xsd:decimal` rejects. The XSD takes up to six decimals in both (factura and notaCredito 1.1.0). Invoices stored before S5.1 keep a JSON number and are written the same way.

### Event contracts

The messages follow versioned JSON Schemas owned by faclab-core (`faclab-core/contracts/`, see its README for the field-by-field contract and the compatibility policy). `contracts/` here is a copy pinned to a faclab-core commit in `contracts/source.json`:

- `npm run contracts:sync -- <commit|branch|tag>` refreshes it from GitHub (`CORE_REPO=../faclab-core` uses a local clone instead, for a branch not pushed yet). Never edit the copy by hand: CI checks it out from faclab-core at the pinned commit and fails on any difference.
- `npm run test:contract` (`test/contract/`) parses every `sales.confirmed` example with zod and builds its invoice XML, checks that the XML and access code use the message's establishment, address and emission point, that a decimal quantity reaches `cantidad` as decimal text the XSD takes, and validates every message this service publishes on `invoices` against its schema (ajv).
- Every message is v1: the contracts were consolidated in a single initial version before the pilot (`contracts/CHANGELOG.md`). A message without `schema_version` or with any other version fails validation and is kept as a dead letter.
- A customer may come without `email`, `phone` or `address` (`null`): the SRI doesn't require them and the XML leaves them out (`infoAdicional` only when there is at least one). A final consumer (`customer: null`) is invoiced as `07` / `9999999999999` / `CONSUMIDOR FINAL`. An item without `sku` has no `codigoAuxiliar`; one without `product_name` (the product no longer exists in faclab-core) is described as `Producto <product_id>`.

When a contract changes, deploy the consumer before the producer (until the pilot, an incompatible change stays on v1 and both services deploy together).

---

## Persistence

PostgreSQL, in a database of its own (`faclab_invoicing`; locally faclab-infra's `invoicing-db` on `localhost:5434`). Repositories use `pg` with plain SQL (`src/modules/*/infra/persistence/pg-*.repository.ts`) and the pool from `src/shared/infra/database.ts`.

| Table | Contents |
|-------|----------|
| `invoices` | One row per invoice: company (`tenant_id`), sale, RUC, establishment, address and emission point of the sale, when faclab-core asked to invoice it (`requested_at`), status, sequence and the access code's `numeric_code` (`ck_invoices_numbered_numeric_code`: together), access code, XML, the SRI's `authorization_number` and `authorized_at` and the `authorized_xml_key` in the object storage, current issue, `version`, and the queue's columns: `next_attempt_at`, the lease (`locked_until`, `locked_by`), `result_published_at` and the `trace_context` of the message that brought the sale. Indexes by company and sale, status and creation date, and `ix_invoices_next_attempt_at` (only rows with something to do) for the worker; `uq_invoices_active_sale` allows one invoice that isn't `rejected` per company and sale; `uq_invoices_tenant_number` one invoice per number of an emission point |
| `invoice_events` | Status history of each invoice, in order (append-only) |
| `tenant_offboarding` | The termination of a company's contract (S8.7): started, grace period, end of the tax retention, anonymized and purged, and who (kept after the purge as the proof) |
| `issuers` | The fiscal profile of each company (key `tenant_id`), with its `email` and where its logo is (`logo_key`, `logo_content_type`) |
| `invoice_deliveries` | The deliveries of each authorized invoice to its buyer, and their queue: kind (`authorization`, `resend`), recipient, who asked, status, attempts, `next_attempt_at`, lease, last error, the mail server's answer and message id. One per authorization (`uq_invoice_deliveries_authorization`) and at most one pending per invoice (`uq_invoice_deliveries_pending`). See [Deliveries](#deliveries) |
| `sequences` | Last number issued per company, establishment, emission point and document type (`'01'` = factura). See [Numbering](#numbering) |
| `dead_letters` | Kafka messages the consumer gave up on, of every company, until someone processes them again. See [Dead letters](#dead-letters) |
| `certificates` | Certificates of each company: metadata, the RUCs and cédulas they name (`tax_ids`), the `.p12` and its password, both encrypted. An issuer can only select one of its company (composite foreign key `fk_issuers_signing_cert_tenant`) |

**Object storage** (D-2): the authorized XML and the RIDE of each invoice and the logo of each issuer, in an S3-compatible bucket (`S3DocumentStorage`, AWS SDK v3, path-style), self-hosted on the VPS. Locally, faclab-infra's `object-storage` (Garage) on `localhost:3900`, bucket `faclab-invoicing`. Which service runs on the VPS is decided with its deployment (S8.1); a copy outside the server, with the backups (S8.3).

**Isolation between companies** is a filter the application never skips: every repository method the API uses takes the company and puts it in the `WHERE`; the pipeline (consumer, worker, recovery) moves invoices by id and uses each invoice's company. The database has a single role for now: separate owner and application roles, and row-level security like faclab-core's, are pending.

**Migrations** are plain SQL files in `migrations/`, applied with [node-pg-migrate](https://salsita.github.io/node-pg-migrate/) (table `pgmigrations`, advisory lock, up and down). They run as a separate step before starting a new version, like faclab-core's `make upgrade`:

```bash
npm run migrate up                                   # apply pending migrations (reads DATABASE_URL)
npm run migrate down                                 # roll back the last one
npm run migrate create <name> -- -j sql              # new SQL migration in migrations/
```

`npm run migrate` reads `DATABASE_URL` from the environment or `.env` (the service's local default doesn't apply to it). The production image includes `migrations/` but not npm: `docker run --rm -e DATABASE_URL=... faclab-invoicing node node_modules/node-pg-migrate/bin/node-pg-migrate.js -m migrations up`.

---

## Configuration

`NODE_ENV` picks the mode: `local` (the default) or `production`; any other value stops the service. Every setting comes from an environment variable, validated with zod in `src/config/` when the process starts:

- **Local:** every variable has a default that points at [faclab-infra](https://github.com/faclab-ec/faclab-infra) from the host.
- **Production:** the variables that depend on where the service runs have no default. If any is missing or invalid, the process exits with code 1 and lists them by name, never by value:

  ```text
  Invalid configuration for NODE_ENV=production:
  - KAFKA_BROKERS is required
  - DATABASE_URL is required
  ```

`npm run dev`, `npm start` and the worker's scripts load `.env` when it exists (`node --env-file-if-exists`); variables already set in the environment win. `.env.example` lists them all.

### Environment Variables

| Variable | Local default | Production | Description |
|----------|---------------|------------|-------------|
| `KAFKA_BROKERS` | `localhost:29092` | **Required** | Comma-separated brokers. A container on `faclab_network` uses `kafka:9092` |
| `DATABASE_URL` | `postgres://faclab_invoicing:faclab_invoicing@localhost:5434/faclab_invoicing` | **Required** | PostgreSQL connection string (`postgres://` or `postgresql://`). A container on `faclab_network` uses `invoicing-db:5432` |
| `CORS_ORIGINS` | `http://localhost:5173` | **Required**, without `*` | Comma-separated origins allowed to call the API (faclab-web) |
| `JWT_JWKS_URL` | `http://localhost:3000/.well-known/jwks.json` (faclab-core's `make dev`) | **Required**, an http(s) URL | faclab-core's public keys, which verify the access tokens. A container on `faclab_network` uses `http://api:3000/.well-known/jwks.json` |
| `CERTIFICATE_PASSWORD_KEY` | Fixed dev key | **Required** | 32 random bytes in base64 (`openssl rand -base64 32`); encrypts the certificate files and passwords. Losing or changing it makes stored certificates unreadable: upload them again |
| `JWT_ISSUER` | `faclab-core` | Optional | faclab-core's `JWT_ISSUER` |
| `JWT_AUDIENCE` | `faclab-invoicing` | Optional | This service's name, which an access token's `aud` must list (faclab-core's `JWT_SERVICE_AUDIENCES`) |
| `SESSION_CHECK_ENABLED` | `true` | Optional | A person's token is checked against its session in faclab-core (S9.4); `false` checks only its signature (rollback switch) |
| `SESSION_CHECK_CACHE_SECONDS` | `5` | Optional, 0 to 60 | How long the answer about a session is kept: a closed session stops working here within it |
| `CORE_SESSION_URL` | `/api/auth/session` on the host of `JWT_JWKS_URL` | Optional, an http(s) URL | faclab-core's session check |
| `HTTP_PORT` | `3173` | Optional | HTTP server port; the worker serves its `/health` on it (locally, give the worker another one: `HTTP_PORT=3174 npm run dev:worker`) |
| `LOG_LEVEL` | `debug` | Optional (`info`) | pino level |
| `SRI_TIMEOUT_MS` | `30000` | Optional | Timeout for each SRI SOAP call |
| `SRI_TEST_RECEPTION_WSDL`, `SRI_TEST_AUTHORIZATION_WSDL` | celcer | Optional | Only for end-to-end tests: the WSDL of an SRI simulator in place of the test environment, both or neither; refused with `NODE_ENV=production` |
| `INVOICE_RETRY_INTERVAL_MS` | `60000` | Optional | How often the worker's recovery runs; also how long a result that couldn't be published, or a job that broke, waits |
| `RUN_BACKGROUND` | `true` | Optional | `true`: the API process also runs the consumer, the worker and the recovery. `false`: only `worker.ts` does (a deployment with a worker of its own) |
| `INVOICE_WORKER_CONCURRENCY` | `4` | Optional | Invoices each worker processes at once (1 to 8) |
| `INVOICE_POLL_INTERVAL_MS` | `1000` | Optional | How often an idle worker slot looks for due invoices |
| `INVOICE_LOCK_TIMEOUT_MS` | `120000` | Optional | How long a worker holds an invoice before another may take it (renewed after each step); at least twice `SRI_TIMEOUT_MS` |
| `WORKER_METRICS_INTERVAL_MS` | `60000` | Optional | How often the worker samples the queue, the deliveries, the dead letters and the signing certificates for the metrics' gauges (at least 30000, the export interval) |
| `OBJECT_STORAGE_ENDPOINT` | `http://localhost:3900` (faclab-infra) | Optional | S3-compatible service; empty means AWS S3 itself. A container on `faclab_network` uses `http://object-storage:3900` |
| `OBJECT_STORAGE_REGION` | `garage` | **Required** | Region of the service (Garage: its `s3_region`) |
| `OBJECT_STORAGE_BUCKET` | `faclab-invoicing` | **Required** | Bucket of the authorized invoices |
| `OBJECT_STORAGE_ACCESS_KEY_ID` / `OBJECT_STORAGE_SECRET_ACCESS_KEY` | faclab-infra's development key | **Required** | Key with read and write access to the bucket |
| `OBJECT_STORAGE_FORCE_PATH_STYLE` | `true` | Optional | `bucket/key` paths instead of bucket subdomains (self-hosted services need them) |
| `INVOICE_EMISSION_DATE` | `sale` | Optional | `sale` or `prepared`: the date an invoice carries (D-4, see [SRI Compliance](#sri-compliance)) |
| `FINAL_CONSUMER_MAX_TOTAL` | `50` | Optional | Highest total in USD of an invoice to the final consumer |
| `INVOICING_PROVIDER_RUC` | — | Set it | RUC of whoever runs Faclab, in every invoice as `RUC Proveedor` (Anexo 26) |
| `INVOICE_EMAIL_ENABLED` | `true` | Optional | `false` stops sending invoices by email (the rollback): deliveries only keep the RIDE and end `disabled` |
| `SMTP_HOST` | `localhost` (faclab-infra's Mailpit) | **Required** while sending is on | Mail server (D-3: any SMTP provider). A container on `faclab_network` uses `mailpit` |
| `SMTP_PORT` | `1025` (Mailpit); otherwise `587` | Optional | Its port |
| `SMTP_SECURE` | `false` | Optional | `true`: TLS from the start (port 465). In production, without it the connection must upgrade with STARTTLS |
| `SMTP_USER` / `SMTP_PASSWORD` | — | Both or neither | Credentials of the mail server |
| `SMTP_TIMEOUT_MS` | `20000` | Optional | Timeout of each step with the mail server (connect, greeting, each command); `INVOICE_LOCK_TIMEOUT_MS` must be at least three times it |
| `INVOICE_EMAIL_FROM` | `facturas@faclab.local` | **Required** while sending is on | The platform's sender address; the issuer's trade name goes as its name |
| `INVOICE_DELIVERY_CONCURRENCY` | `2` | Optional | Deliveries each worker processes at once (1 to 4); with `INVOICE_WORKER_CONCURRENCY`, at most 8 (the database pool has 10 connections) |
| `PUBLIC_API_ENABLED` | `true` | Optional | `false` answers 503 `PUBLIC_API_DISABLED` on `/api/v1` (the rollback switch) |
| `PUBLIC_API_RATE_LIMIT_ENABLED` | `true` | Optional | Rate limits of `/api/v1` |
| `PUBLIC_API_RATE_LIMIT_PER_MINUTE` / `PUBLIC_API_RATE_LIMIT_BURST` | `600` / `50` | Optional | Per integration client: sustained requests per minute and burst |
| `PUBLIC_API_TENANT_RATE_LIMIT_PER_MINUTE` / `PUBLIC_API_TENANT_RATE_LIMIT_BURST` | `1200` / `100` | Optional | Per company, every client of it |
| `SERVICE_VERSION` | `dev` | Set by the image build | Tag or commit SHA: `service.version` in logs and traces, and the API docs version |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4317` | Optional | OTLP gRPC endpoint for traces, metrics and logs, read by `src/instrumentation.ts`. Locally, faclab-infra's OTel Collector (see [Observability](#observability)); never SigNoz directly |
| `OTEL_SDK_DISABLED` | — | Optional | `true` turns OpenTelemetry off |

### Authentication

Every `/api/*` route needs a faclab-core access token (`Authorization: Bearer ...`); `/health` and `/docs` are public. faclab-core signs them with its Ed25519 key (`EdDSA`) and this service verifies them with the public keys faclab-core publishes at `JWT_JWKS_URL`, by the token's `kid`: it holds no secret that could issue a token (S6.1). The key set is kept in memory and fetched again after 10 minutes, and right away (at most every 30 seconds) for a `kid` it doesn't know, so a key rotation in faclab-core needs nothing here; if faclab-core can't be reached the keys already read keep working, and without any the request gets 503 `AUTH_UNAVAILABLE`. Besides the signature, a token needs `JWT_ISSUER`, this service in its `aud` (`JWT_AUDIENCE`; refresh tokens don't have it) and `typ=access`; the token's `tid` is the company the request works on (a token without it gets 401 `TENANT_REQUIRED`, like in faclab-core), and the route's permission must be in its `perms` claim. A person's token is also worth what its session in faclab-core is (S9.4): this service asks faclab-core's `GET /api/auth/session` with the same token and keeps the answer `SESSION_CHECK_CACHE_SECONDS` (5) per session, so a logout, a removed user or a change of role, branches or password stops the token here within seconds (401 `SESSION_ENDED`); if faclab-core can't answer, the request gets 503 `AUTH_UNAVAILABLE` (fails closed). An integration client's token has no session and isn't asked about. Without a token: 401 `AUTHENTICATION_REQUIRED` (`INVALID_TOKEN` under `/api/v1`, as in faclab-core's public API). Every `/api/*` response carries `Cache-Control: no-store` unless the route sets its own (the logo):

| Routes | Permission |
|--------|------------|
| `/api/company-config` (and its logo), `/api/certificates`, `/api/sequences` | `user:manage` |
| `GET /api/invoices` (and `/:id/authorized-xml`, `/:id/ride`, `/:id/emails`), `GET /api/invoicing/status` | `sale:read` |
| `POST /api/invoices/retry`, `POST /api/invoices/:id/retry`, `POST /api/invoices/:id/email` | `sale:write` |

Errors use faclab-core's codes so faclab-web handles them the same way: `AUTHENTICATION_REQUIRED` / `TOKEN_EXPIRED` / `INVALID_TOKEN` / `SESSION_ENDED` / `TENANT_REQUIRED` (401), `PERMISSION_DENIED` / `PASSWORD_CHANGE_REQUIRED` (403), plus `AUTH_UNAVAILABLE` (503) while faclab-core's keys or the token's session can't be read.

### SRI environment

Each issuer has its environment (`environment` in the fiscal profile): it goes into the access code and the XML `ambiente`, and picks the SRI web services its invoices are sent to. The URLs live in a single table, `src/config/sri.ts`:

| `environment` | Host | Invoices |
|---------------|------|----------|
| `1` (testing) | `celcer.sri.gob.ec` | Testing, without tax validity |
| `2` (production) | `cel.sri.gob.ec` | Real, with tax validity |

- `NODE_ENV=production` reaches both; each company picks its own, so one company can test while another invoices for real.
- Local only reaches the test web services: an issuer set to production gets `ENVIRONMENT_NOT_ALLOWED` and its invoices wait.
- Sending and authorizing use the environment of the invoice's access code, so an invoice already prepared finishes where it started even if the profile changes.
- Every startup logs the environments it reaches.

---

## Observability

`src/instrumentation.ts` starts the OpenTelemetry SDK before anything else (`node -r`) and exports traces, metrics and logs over OTLP gRPC. The standard shared with faclab-core is in faclab-core's `docs/architecture/OBSERVABILITY.md`.

- **Resource**: `service.name` (`OTEL_SERVICE_NAME`, default `faclab-invoicing`; the worker process adds `-worker`, `src/shared/telemetry/service-name.ts`), `service.namespace=faclab`, `service.version` (`SERVICE_VERSION`) and `deployment.environment.name` (`NODE_ENV`).
- **Kafka traces**: consuming a message creates `process <topic>` (kind CONSUMER) as a child of the producer's span, and sending one creates `send <topic>` (kind PRODUCER) and injects that span's context; both carry `messaging.kafka.message.key` (the company) when the message has a key. The consumer keeps the context of the message with the invoice (`trace_context`), and each job of the worker is a `process invoice` span (kind CONSUMER) child of it; the delivery of an authorized invoice keeps the authorization step's, and its job is a `deliver invoice` span. A POS sale therefore shows as one trace: faclab-core's `send sales.confirmed` → `process sales.confirmed` here → `process invoice` (one per job, with the SRI calls) → `send invoices` → faclab-core's `process invoices`.
- **Logs**: pino, with `trace_id`, `span_id` and `trace_flags` of the active span added by the logger's own `mixin` (`traceFields`, S7.6; the pino instrumentation only sends the logs over OTLP, `disableLogCorrelation`). The logs of the consumer, the producer, the queue worker and the invoice processor carry `event.name` (`messaging.process.retried`, `invoice.sale.received`, `invoice.result.published`...). Passwords, tokens, `authorization`, cookies, secrets, `p12`, certificates, private keys, XML, signatures and the buyers' email addresses (`email`, `recipient`, `replyTo`) are replaced by `[REDACTED]` at any depth, before the line reaches stdout or OTLP (`src/shared/logger.ts`). Outside `local`, each line carries `service.name`, `service.version` and `deployment.environment.name`.
- **Database**: each query inside a request, a Kafka message or an invoice job gets a span (`@opentelemetry/instrumentation-pg`); the worker's polling and the recovery, outside any span, don't start traces.
- **SRI and signing spans** (S7.2): each call to the SRI is a `sri.recepcion` or `sri.autorizacion` span (kind CLIENT, child of `process invoice`) with `rpc.method`, `server.address`, `faclab.sri.environment` (`pruebas`, `produccion`), `faclab.sri.status` (RECIBIDA, DEVUELTA, AUTORIZADO, NO AUTORIZADO, EN PROCESO) and `error.type` when it got no answer (`timeout` or the error's class); signing is an `invoice.sign` span with `faclab.document.type` (`invoice`, `credit_note`) and the code of what kept it from signing. Neither the XML, the access code nor the buyer's data go into a span (`src/modules/invoice/infra/adapters/sri-call.ts`, `signer.adapter.ts`).
- **Metrics** (S7.2, all in `src/shared/telemetry/metrics.ts`; their attributes are bounded and `test/shared/metric-attributes.test.ts` fails on a metric or an attribute outside its catalog, or on a value that looks like an id):

  | Metric | Type | Attributes |
  |---|---|---|
  | `faclab.sri.request.duration` | Histogram, s | `faclab.sri.operation` (`recepcion`, `autorizacion`), `faclab.sri.outcome` (`ok`, `timeout`, `error`), `faclab.sri.environment` |
  | `faclab.invoices.rejections` | Counter | `faclab.sri.message.code` (the SRI's code of its first error; `other`, `none`), `faclab.sri.operation`: DEVUELTA, except an access code the SRI already has (43, 70), and NO AUTORIZADO |
  | `faclab.invoices.transitions` | Counter | `from`, `to`, `faclab.document.type`: each status change a step saved |
  | `faclab.invoices.time_to_final` | Histogram, s | `result` (`authorized`, `rejected`), `faclab.document.type`: from `requested_at` (the `occurred_at` of the message: the sale's confirmation or a resend; the arrival for documents received before S4.1) to the final status |
  | `faclab.invoices.step.duration` | Histogram, s | `faclab.invoice.step` (`prepare`, `sign`, `send`, `authorize`), `faclab.step.outcome` (`advanced`, `blocked`, `invalid`, `retry`, `conflict`, the classes of the issue it leaves), `faclab.document.type` |
  | `faclab.invoices.pending` | Gauge | `status`, `faclab.issue.type` (the issue's code, `none`), `faclab.document.type`: documents not yet final |
  | `faclab.invoices.oldest_age` | Gauge, s | `status`: the oldest document not yet final (0 without one) |
  | `faclab.invoices.due`, `faclab.invoices.expired_leases` | Gauges | Queue rows whose turn came and nobody holds; held by a worker whose lease ran out |
  | `faclab.invoices.deliveries`, `faclab.invoices.pending_deliveries` | Counter, gauge | `result` (see [Deliveries](#deliveries)) |
  | `faclab.certificates.expiring` | Gauge | `window`: the certificate each issuer selected, `expired`, `7d` (within 7 days) or `30d` (within 8 to 30) |
  | `messaging.process.duration` | Histogram, s | `messaging.*`, `messaging.consumer.group.name`, `error.type` when the handler failed: each attempt, like faclab-core's |
  | `messaging.client.sent.messages` | Counter | `messaging.*`, `error.type` when Kafka refused it |
  | `faclab.dead_letters.pending` | Gauge | `messaging.destination.name` |

  Steps are measured by a decorator of the command map (`measureSteps`, `src/modules/invoice/infra/telemetry/`), so the worker and the manual retry count the same, and only what a step saved. The gauges are observable: the worker samples PostgreSQL every `WORKER_METRICS_INTERVAL_MS`, across companies, and each export (30 s) reads the last sample, which lasts three intervals. Every worker reports its own sample: aggregate them with `max`. Instruments are made on first use: the OpenTelemetry API for JS has no proxy meter, so one made before the SDK registers its provider would stay a no-op.
- **Counters that start at 0** (S7.6): `faclab.invoices.deliveries` exports 0 for each `result` when the worker (or the API with `RUN_BACKGROUND`) starts, so the alert on failed deliveries fires on the first one after a restart (`initializeCounters`).
- **Tests** (S7.6): `test/invoice/invoice-trace.test.ts` follows one trace from faclab-core's `send sales.confirmed` through the consumer, the queue, the real signer and SRI adapters (on canned SOAP answers) to `send invoices`, and checks the logs carry it. `useSpans()` (`test/tracing.ts`), `captureLogs()` (`test/logs.ts`) and `useRecordedMetrics()` (`test/metrics.ts`) read spans, logs and metrics in memory; `simulatedSoap`, `sriAnswering` and `realSigner` are in `test/helpers.ts`. The PR template (`.github/pull_request_template.md`) carries the observability definition of done.
- **Certificates about to expire** (G-23): the worker logs, when it starts and then daily, one line per company whose selected certificate expired (`certificate.expired`, ERROR: its documents wait) or expires within 30 days (`certificate.expiring`, WARN), with `faclab.tenant.id`, `window`, `certificateId`, `validTo` and `daysLeft`; never the certificate's subject, which names a person.
- **Shutdown**: on SIGTERM or SIGINT the API stops taking requests; then the consumer stops, the workers take no more invoices nor deliveries and wait for those in progress (each step is bounded by `SRI_TIMEOUT_MS` or `SMTP_TIMEOUT_MS`), Kafka and the database pool close, and the telemetry still buffered is flushed (up to 5 s) with `Telemetry flushed` before exiting. The worker process does the same without HTTP.

To see it locally, start faclab-infra's OTel Collector (`docker compose up -d collector`) and SigNoz (`scripts/signoz.sh up`, UI at `http://localhost:8080`). The collector forwards to SigNoz, adds host, container, PostgreSQL and Kafka metrics (the consumer lag of `faclab-invoicing` among them) and deletes sensitive attributes (core's S7.4). From the host, the default endpoint (`http://localhost:4317`) already reaches the collector; a container on `faclab_network` uses `http://collector:4317`.

---

## Local Development

### Prerequisites

- Node.js 22.9 or later (CI uses 22)
- Docker, for faclab-infra (Kafka, the invoicing PostgreSQL, the object storage and Mailpit)

### Setup

1. **Install dependencies**

   ```bash
   npm install
   ```

2. **Start faclab-infra** (Kafka; `invoicing-db`, which creates the `faclab_invoicing` and `faclab_invoicing_test` databases; `object-storage`, which creates the bucket and its development key; and `mailpit`, which keeps the emails to the buyers at `http://localhost:8025`)

   ```bash
   cd ../faclab-infra && docker compose up -d
   ```

3. **Configure environment**

   ```bash
   cp .env.example .env
   ```

   The local defaults already point at faclab-infra; `.env` adds `DATABASE_URL` for `npm run migrate` and whatever you override.

4. **Create the tables**

   ```bash
   npm run migrate up
   ```

5. **Run in dev mode**

   ```bash
   npm run dev
   ```

   The service starts on `http://localhost:3173`, with the consumer and the worker in the same process (`RUN_BACKGROUND=true`). To run them apart, as in production:

   ```bash
   RUN_BACKGROUND=false npm run dev
   HTTP_PORT=3174 npm run dev:worker   # in another terminal; more of them don't take the same invoice
   ```

### Available Scripts

```bash
npm run dev           # ts-node-dev with hot reload (loads .env)
npm run dev:worker    # the worker with hot reload: consumer, queue and recovery (loads .env)
npm run build         # tsc → dist/, then tsc-alias rewrites the #/ imports
npm run start         # Run compiled output (loads .env)
npm run worker        # Run the compiled worker (loads .env)
npm run cli           # Platform CLI on the compiled code: dead letters (see Dead letters)
npm run lint          # ESLint check
npm run lint:fix      # ESLint auto-fix
npm run format        # Prettier format
npm run format:check  # Prettier check
npm run typecheck     # tsc over src and test
npm test              # vitest (test/); test/postgres only runs with TEST_DATABASE_URL, and
                      # test/storage with TEST_OBJECT_STORAGE_ENDPOINT=http://localhost:3900
npm run test:postgres # only the PostgreSQL tests
npm run migrate       # node-pg-migrate (up, down, create); reads DATABASE_URL
```

### Tests against PostgreSQL

`test/postgres/` checks the repositories, the single active invoice per sale (concurrent resends), the invoice sequence and the full flow on a real database, and the queue (`invoice-queue.test.ts`): no invoice given to two holders, leases, a consumer that keeps storing sales while the SRI takes 30 s, two workers that never send the same invoice twice, and a restarted worker that takes up the invoices left half done. They are skipped unless `TEST_DATABASE_URL` points at a database whose name ends in `_test` (faclab-infra creates `faclab_invoicing_test`). Each file migrates a schema of its own and drops it at the end; each test starts with empty tables.

```bash
TEST_DATABASE_URL=postgres://faclab_invoicing:faclab_invoicing@localhost:5434/faclab_invoicing_test npm test
```

`test/postgres/invoice-deliveries.test.ts` checks the deliveries: saved with the authorization or not at all, one per authorization, concurrent resends that get the one pending, and no delivery given to two holders. The email itself is tested against a mail server in the process (`smtp-server`, `test/invoice/invoice-delivery.smtp.test.ts`): sent, retried after a 4xx or an unreachable server, bounced on a 5xx, given up after the last attempt; no Docker needed.

`test/storage/` checks `S3DocumentStorage` against a real S3-compatible service: faclab-infra's `object-storage` with `TEST_OBJECT_STORAGE_ENDPOINT=http://localhost:3900` (the key and the bucket default to its development ones; `TEST_OBJECT_STORAGE_*` overrides them). CI doesn't run it.

### Continuous Integration

Every pull request and push to `master` runs `.github/workflows/ci.yml` on GitHub Actions:

- `checks` (Node 22, with a `postgres:17` service and `TEST_DATABASE_URL`, so `test/postgres` runs): `npm ci`, then `lint`, `format:check`, `typecheck`, `test` and `build`.
- `image`: builds the production image without publishing it (a tag publishes it: see Versions and releases), and checks that it refuses to start without `KAFKA_BROKERS`, `DATABASE_URL` and `JWT_JWKS_URL`.

`package-lock.json` is versioned so `npm ci` installs exactly what was tested; commit it whenever dependencies change.

To run the same locally:

```bash
npm ci && npm run lint && npm run format:check && npm run typecheck && npm test && npm run build
```

### Versions and releases

Since S8.2 every version is a `vX.Y.Z` tag ([semantic versioning](https://semver.org/)); until the pilot it starts with 0, so a minor version may break compatibility. `package.json` carries the same version, and [CHANGELOG.md](CHANGELOG.md) says what each one brings (in Spanish, like the rest of the platform's release notes).

1. **Prepare.** On an up-to-date `master`, `scripts/release.sh minor` (or `major`, `patch`, `X.Y.Z`) creates the branch `release/vX.Y.Z` with one commit, `chore(release): vX.Y.Z`: the version's CHANGELOG section (master's commits since the previous version, grouped by conventional type) and `package.json`/`package-lock.json` at X.Y.Z. Review the section, add a **Contratos** line if a message schema changed and a **Migraciones** line if a migration can't be reverted, push it and open the PR with that title.
2. **Tag.** Once merged, `scripts/release.sh tag X.Y.Z` creates the annotated tag on the release commit of `origin/master`; publish it with `git push origin vX.Y.Z`.
3. **Publish.** The tag runs `.github/workflows/release.yml`: it checks that a final version comes from `master` with its CHANGELOG section and `package.json`, builds the `production` stage on one native runner per architecture (amd64 and arm64) with `SERVICE_VERSION=X.Y.Z` (the `service.version` of logs and traces), publishes `ghcr.io/faclab-ec/faclab-invoicing:X.Y.Z`, checks both platforms, `SERVICE_VERSION` and the `org.opencontainers.image.version` label, and creates the GitHub release with the CHANGELOG section.

A **pre-release** (`vX.Y.Z-rc.1`) is published the same way from any pushed commit, without a GitHub release: it is for staging.

Deploying a version is a PR in faclab-infra that changes `deploy/production/versions/<environment>.env`; it doesn't pass unless the combination is in the [compatibility matrix](https://github.com/faclab-ec/faclab-infra/blob/master/deploy/production/COMPATIBILITY.md), where every release of this service adds its row (what it accepts and publishes). Migrations run with the deployment, and its rollback reverts them with `node-pg-migrate down`: every migration keeps its `Down Migration`.

### First-Run Setup

Each company sets up its issuer with a token of its own (`tid`) and the `user:manage` permission. Until this is done, its sales wait as `pending` invoices (see `GET /api/invoicing/status`); finishing it resumes them. The establishments and emission points come from faclab-core (branches and POS terminals).

1. **Save the fiscal profile** (the RUC is the company's, as in faclab-core)

   ```bash
   curl -X PUT http://localhost:3173/api/company-config \
     -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
     -d '{
       "taxId": "1234567890001",
       "name": "ACME S.A.",
       "tradeName": "ACME",
       "mainAddress": "Av. Principal 123",
       "accountingRequired": false,
       "environment": 1,
       "emissionType": 1
     }'
   ```

2. **Upload its signing certificate**: it must name that RUC (or the cédula of a natural person)

   ```bash
   curl -X POST http://localhost:3173/api/certificates \
     -H "Authorization: Bearer $TOKEN" \
     -F "file=@/path/to/certificate.p12" \
     -F "password=your-p12-password"
   # Copy the returned `id`
   ```

3. **Select it**: the same profile with `"signingCertId": "<id from step 2>"`.

4. **Optionally, continue a previous numbering**: `PUT /api/sequences/001/001` with `{ "nextSequence": 1234 }` before the first invoice of that emission point.

---

## Docker

`Dockerfile` builds the production image (`--target production`):

- `node:22-bookworm-slim`, the same Node and glibc as CI, so the prebuilt librdkafka binary of `@confluentinc/kafka-javascript` matches the runtime.
- Stages `build` (`npm ci` and `npm run build`), `deps` (production dependencies only) and `production`.
- Runs as `app` (uid 10001), with the code owned by root.
- Without npm (removed from the base image): the service, the worker, the migrations and the CLI run with `node`, and the image scan doesn't flag npm's own dependencies.
- `NODE_ENV=production`, port `3173`, and a `HEALTHCHECK` on `/health` with Node's `fetch`.
- Starts the API with `node -r ./dist/instrumentation.js dist/server.js`. It doesn't migrate the database: run the migrations with the same image first (below).
- The worker is the same image with another command, `node -r ./dist/instrumentation.js dist/worker.js`, and the API with `RUN_BACKGROUND=false`. The `HEALTHCHECK` serves both: the worker answers `/health` on its `HTTP_PORT`. Give the worker a stop grace period longer than `SRI_TIMEOUT_MS` (Docker's default is 10 s), so the invoices in progress finish; if it is killed anyway, they are taken again once their lease runs out. The production stack declares it (S8.1).
- `SERVICE_VERSION` comes from the build: `--build-arg SERVICE_VERSION=$(git rev-parse --short HEAD)` (CI passes the commit SHA); without it the image reports `dev`.

`.dockerignore` keeps `.env`, `.git`, tests and docs out of the image.

To run it against faclab-infra (Kafka and `invoicing-db` on `faclab_network`), reaching both SRI environments (each issuer picks its own):

```bash
docker build --target production -t faclab-invoicing .

DATABASE_URL=postgres://faclab_invoicing:faclab_invoicing@invoicing-db:5432/faclab_invoicing
docker run --rm --network faclab_network -e DATABASE_URL=$DATABASE_URL faclab-invoicing \
  node node_modules/node-pg-migrate/bin/node-pg-migrate.js -m migrations up

docker run --rm --network faclab_network -p 3173:3173 \
  -e KAFKA_BROKERS=kafka:9092 \
  -e DATABASE_URL=$DATABASE_URL \
  -e CORS_ORIGINS=http://localhost:5173 \
  -e JWT_JWKS_URL=http://api:3000/.well-known/jwks.json \
  -e CERTIFICATE_PASSWORD_KEY='<32 bytes in base64>' \
  -e OTEL_SDK_DISABLED=true \
  faclab-invoicing
```

To run it next to a local faclab-core, use the local defaults instead, including the dev keys. Pass only `-e NODE_ENV=local`, `KAFKA_BROKERS`, `DATABASE_URL` and `JWT_JWKS_URL` (faclab-core's `api` container: `http://api:3000/.well-known/jwks.json`).

---

## Project Structure

```
migrations/                      # SQL migrations (node-pg-migrate)
resources/xsd/                   # SRI's invoice XSD 1.1.0 and the W3C signature schema
src/
├── server.ts                    # Entry point of the API (and of the background with RUN_BACKGROUND)
├── worker.ts                    # Entry point of the worker: consumer, queue and recovery
├── container.ts                 # Composition root (manual DI): HTTP server and background
├── config/
│   ├── index.ts                 # AppConfig and its zod validation (parseConfig)
│   ├── local.ts                 # Local defaults
│   ├── production.ts            # Production defaults and rules
│   └── sri.ts                   # SRI endpoints of each environment
├── modules/
│   ├── invoice/
│   │   ├── domain/
│   │   │   ├── invoice.ts
│   │   │   ├── access-code.ts
│   │   │   ├── access-code-generator.ts
│   │   │   ├── invoice-xml-builder.ts
│   │   │   ├── authorized-xml.ts
│   │   │   ├── issue.ts
│   │   │   ├── sri-catalogs.ts
│   │   │   ├── voucher.ts
│   │   │   ├── events.ts        # result events for faclab-core
│   │   │   ├── queue.ts         # InvoiceQueue port
│   │   │   └── ports.ts
│   │   ├── app/
│   │   │   ├── commands/        # receive, prepare, sign, send, authorize, retry
│   │   │   ├── handlers/        # sale-confirmed
│   │   │   ├── services/        # invoice-processor, invoice-recovery
│   │   │   └── queries/         # get, list
│   │   └── infra/
│   │       ├── adapters/        # signer, sri-clients, sri-call, sri-validation,
│   │       │                    # sri-authorization, xsd-validator, s3-document-storage
│   │       ├── http/            # routes, schemas, mappers
│   │       ├── messaging/       # kafka consumer, producer, schemas, topics
│   │       ├── persistence/     # PostgreSQL repo and queue, row mapper
│   │       ├── queue/           # invoice-worker
│   │       ├── signing/         # xades-signer, p12-reader
│   │       └── telemetry/       # step, queue and delivery metrics
│   ├── certificate/
│   │   ├── domain/
│   │   ├── app/                 # commands, key loader, expiry report
│   │   └── infra/
│   │       ├── adapters/        # p12-parser
│   │       ├── http/
│   │       ├── persistence/
│   │       └── telemetry.ts     # faclab.certificates.expiring
│   └── company-config/
│       ├── domain/
│       ├── app/
│       └── infra/
│           ├── http/
│           └── persistence/
└── shared/
    ├── logger.ts
    ├── telemetry/               # metrics (the catalog), attributes, trace-context, service-name
    └── infra/
        ├── database.ts          # pg pool and transactions
        ├── http-server.ts       # Fastify + Swagger setup
        ├── kafka.ts             # BaseKafkaConsumer
        ├── dead-letters.ts      # dead_letters store and reprocessor
        ├── periodic-task.ts     # the worker's periodic tasks (metrics sampling, certificate report)
        ├── soap-client.ts       # strong-soap wrapper
        ├── worker-health.ts     # the worker's /health
        └── p12.ts               # P12 parsing utilities
```
