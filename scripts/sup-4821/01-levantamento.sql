-- SUP-4821 · Levantamento dos casos impactados (SOMENTE LEITURA)
--
-- Roda só no nosso banco (receivables), sem criar nada: pode rodar numa réplica de leitura.
-- O que não dá para ver daqui é confirmado na API do parceiro pelo 02-backfill.ts em modo
-- simulação (o padrão): notas que o parceiro decidiu mas cujo webhook nunca chegou e a lista
-- completa de submissões duplicadas.
--
--   psql "$DATABASE_URL" -f scripts/sup-4821/01-levantamento.sql
--   psql "$DATABASE_URL" -v since=2026-11-01 -v stale_minutes=120 -f scripts/sup-4821/01-levantamento.sql
--   psql "$DATABASE_URL" --csv -f scripts/sup-4821/01-levantamento.sql > levantamento.csv
--
-- Parâmetros:
--   since          considera só notas criadas a partir desta data (padrão: todas)
--   stale_minutes  tempo sem resposta do parceiro para considerar a nota parada (padrão: 60)
--
-- Problemas por nota (coluna "problemas" da seção 2):
--   STATUS_DIVERGENTE     o status não bate com o que o parceiro informou nos webhooks
--                         (decisão sobrescrita por under_review atrasado ou pelo markSubmitted)
--   APROVACAO_DUPLICADA   o mesmo invoice.approved chegou mais de uma vez e somou de novo no total
--   SUBMISSAO_DUPLICADA   o parceiro tem mais de uma submissão da nota (timeout + retry sem
--                         Idempotency-Key, ou reentrega do evento na fila)
--   NUNCA_ENVIADA         RECEIVED sem submissão e sem webhook: o consumer descartou a mensagem
--   PARADA_SEM_DECISAO    em análise há mais de stale_minutes sem decisão recebida (webhook perdido?)

\set ON_ERROR_STOP on
\if :{?since}
\else
  \set since '-infinity'
\endif
\if :{?stale_minutes}
\else
  \set stale_minutes 60
\endif

BEGIN TRANSACTION READ ONLY;

\echo
\echo '== 1. Empresas com total da tela diferente da soma das notas aprovadas'
\echo '   total_correto considera o status que o parceiro informou nos webhooks (seção 2).'
\echo '   Notas com webhook perdido (PARADA_SEM_DECISAO) só entram no total depois do 02-backfill.ts.'
WITH events AS (
  -- deduplicado pelo id do evento; createdAt lido COM fuso (under_review vem em UTC,
  -- a decisão vem em -03:00, e a coluna status_updated_at, sem fuso, compara errado)
  SELECT l.event_id,
         min(l.event_type)                                AS event_type,
         min(l.payload -> 'data' ->> 'externalId')        AS access_key,
         min(l.payload -> 'data' ->> 'submissionId')      AS submission_id,
         min(l.payload -> 'data' ->> 'reason')            AS reason,
         min((l.payload ->> 'createdAt')::timestamptz)    AS occurred_at,
         count(*)                                         AS receipts
    FROM partner_webhook_log l
   WHERE l.received_at >= :'since'::timestamptz
   GROUP BY l.event_id
),
canonical AS (
  -- submissão "nossa": a gravada na nota ou, se nenhuma foi gravada (todas as tentativas deram
  -- timeout mas o parceiro criou a submissão), a primeira vista nos webhooks
  SELECT i.*,
         coalesce(i.partner_submission_id, (
           SELECT e.submission_id FROM events e
            WHERE e.access_key = i.access_key
            ORDER BY e.occurred_at LIMIT 1)) AS canonical_submission_id
    FROM invoices i
   WHERE i.created_at >= :'since'::timestamptz
),
expected AS (
  -- decisão (approved/rejected) é final: under_review que chega depois não volta a nota para análise
  SELECT c.*,
         CASE d.decision
           WHEN 'invoice.approved' THEN 'APPROVED'
           WHEN 'invoice.rejected' THEN 'REJECTED'
           ELSE CASE WHEN d.has_under_review THEN 'UNDER_REVIEW' END
         END AS expected_status
    FROM canonical c
    LEFT JOIN LATERAL (
      SELECT (array_agg(e.event_type ORDER BY e.occurred_at DESC)
                FILTER (WHERE e.event_type <> 'invoice.under_review'))[1] AS decision,
             bool_or(e.event_type = 'invoice.under_review')               AS has_under_review
        FROM events e
       WHERE e.access_key = c.access_key
         AND e.submission_id = c.canonical_submission_id
    ) d ON true
),
totals AS (
  SELECT co.tax_id,
         co.name,
         co.available_amount_cents                                                       AS total_tela,
         coalesce(sum(x.amount_cents) FILTER (WHERE x.status = 'APPROVED'), 0)           AS soma_aprovadas_hoje,
         coalesce(sum(x.amount_cents)
                    FILTER (WHERE coalesce(x.expected_status, x.status) = 'APPROVED'), 0) AS total_correto
    FROM companies co
    LEFT JOIN expected x ON x.issuer_tax_id = co.tax_id
   GROUP BY co.tax_id, co.name, co.available_amount_cents
)
SELECT tax_id,
       name,
       total_tela,
       soma_aprovadas_hoje,
       total_correto,
       total_tela - total_correto AS diferenca
  FROM totals
 WHERE total_tela <> total_correto
    OR total_tela <> soma_aprovadas_hoje
 ORDER BY abs(total_tela - total_correto) DESC;

\echo
\echo '== 2. Notas impactadas'
WITH events AS (
  SELECT l.event_id,
         min(l.event_type)                                AS event_type,
         min(l.payload -> 'data' ->> 'externalId')        AS access_key,
         min(l.payload -> 'data' ->> 'submissionId')      AS submission_id,
         min(l.payload -> 'data' ->> 'reason')            AS reason,
         min((l.payload ->> 'createdAt')::timestamptz)    AS occurred_at,
         count(*)                                         AS receipts
    FROM partner_webhook_log l
   WHERE l.received_at >= :'since'::timestamptz
   GROUP BY l.event_id
),
canonical AS (
  SELECT i.*,
         coalesce(i.partner_submission_id, (
           SELECT e.submission_id FROM events e
            WHERE e.access_key = i.access_key
            ORDER BY e.occurred_at LIMIT 1)) AS canonical_submission_id
    FROM invoices i
   WHERE i.created_at >= :'since'::timestamptz
),
analysis AS (
  SELECT c.*,
         CASE d.decision
           WHEN 'invoice.approved' THEN 'APPROVED'
           WHEN 'invoice.rejected' THEN 'REJECTED'
           ELSE CASE WHEN d.has_under_review THEN 'UNDER_REVIEW' END
         END                AS expected_status,
         d.decision,
         d.decision_reason,
         d.decided_at,
         a.submission_ids,
         a.approved_receipts
    FROM canonical c
    LEFT JOIN LATERAL (
      SELECT (array_agg(e.event_type ORDER BY e.occurred_at DESC)
                FILTER (WHERE e.event_type <> 'invoice.under_review'))[1] AS decision,
             (array_agg(e.reason ORDER BY e.occurred_at DESC)
                FILTER (WHERE e.event_type <> 'invoice.under_review'))[1] AS decision_reason,
             max(e.occurred_at) FILTER (WHERE e.event_type <> 'invoice.under_review') AS decided_at,
             bool_or(e.event_type = 'invoice.under_review')               AS has_under_review
        FROM events e
       WHERE e.access_key = c.access_key
         AND e.submission_id = c.canonical_submission_id
    ) d ON true
    LEFT JOIN LATERAL (
      SELECT array_agg(DISTINCT e.submission_id)                           AS submission_ids,
             coalesce(sum(e.receipts) FILTER (WHERE e.event_type = 'invoice.approved'), 0) AS approved_receipts
        FROM events e
       WHERE e.access_key = c.access_key
    ) a ON true
),
flagged AS (
  SELECT x.*,
         array_remove(ARRAY[
           CASE WHEN x.expected_status IS NOT NULL
                 AND (x.status <> x.expected_status
                      OR x.rejection_reason IS DISTINCT FROM
                         CASE WHEN x.expected_status = 'REJECTED' THEN x.decision_reason END)
                THEN 'STATUS_DIVERGENTE' END,
           CASE WHEN x.approved_receipts > 1 THEN 'APROVACAO_DUPLICADA' END,
           CASE WHEN cardinality(x.submission_ids) > 1 THEN 'SUBMISSAO_DUPLICADA' END,
           CASE WHEN x.status = 'RECEIVED'
                 AND x.canonical_submission_id IS NULL
                 AND x.created_at < now() - make_interval(mins => :stale_minutes)
                THEN 'NUNCA_ENVIADA' END,
           CASE WHEN x.status IN ('SUBMITTED', 'UNDER_REVIEW')
                 AND x.decision IS NULL
                 AND x.canonical_submission_id IS NOT NULL
                 AND x.updated_at < now() - make_interval(mins => :stale_minutes)
                THEN 'PARADA_SEM_DECISAO' END
         ], NULL) AS problemas
    FROM analysis x
)
SELECT issuer_tax_id,
       number,
       access_key,
       amount_cents,
       array_to_string(problemas, ', ')           AS problemas,
       status                                     AS status_atual,
       expected_status                            AS status_pelos_webhooks,
       rejection_reason                           AS motivo_atual,
       decision_reason                            AS motivo_pelos_webhooks,
       partner_submission_id,
       canonical_submission_id,
       array_to_string(submission_ids, ', ')      AS submissoes_vistas,
       created_at
  FROM flagged
 WHERE cardinality(problemas) > 0
 ORDER BY issuer_tax_id, created_at;

ROLLBACK;
