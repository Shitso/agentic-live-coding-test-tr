import { pool, withTransaction } from '@receivables/db';
import type { SubmitInvoiceInput } from '@receivables/partner-client';
import type { InvoiceIssuedEvent } from './types';

// Envio ao parceiro: limite de tentativas e intervalo crescente entre elas (30 s, 1 min, 2 min... até 30 min).
export const MAX_SUBMISSION_ATTEMPTS = 20;
// Nota nova só fica elegível para o reenvio depois disso: dá tempo de o consumo normal enviar.
const FIRST_RESUBMIT_AFTER = '1 minute';
// Reserva da nota durante uma rodada do reenvio: outras réplicas não pegam a mesma nota.
const CLAIM_LEASE = '2 minutes';

export type RecordOutcome =
  | { kind: 'duplicate' }
  | { kind: 'recorded'; id: string; status: string; partnerSubmissionId: string | null };

export type PendingSubmission = { id: string; submission: SubmitInvoiceInput };

// Grava a nota numa transação, com idempotência e ordenação pelo evento:
// - o eventId vai para o inbox; se já estava lá, o evento é repetido e nada muda;
// - os dados da nota só são atualizados por um evento com occurredAt mais novo que o último
//   aplicado (comparado com fuso). Um evento antigo entregue atrasado não sobrescreve o novo.
export async function recordIssuedInvoice(event: InvoiceIssuedEvent): Promise<RecordOutcome> {
  const { invoice } = event;
  const occurredAt = new Date(event.occurredAt);

  return withTransaction(async (client) => {
    const { rowCount } = await client.query(
      `INSERT INTO processed_events (source, event_id, occurred_at) VALUES ('tax-invoice', $1, $2)
       ON CONFLICT (source, event_id) DO NOTHING`,
      [event.eventId, occurredAt],
    );
    if (rowCount === 0) return { kind: 'duplicate' };

    await client.query('INSERT INTO companies (tax_id, name) VALUES ($1, $2) ON CONFLICT (tax_id) DO NOTHING', [
      invoice.issuer.taxId,
      invoice.issuer.name,
    ]);

    const columns = `id, status, partner_submission_id AS "partnerSubmissionId"`;
    const upserted = await client.query<{ id: string; status: string; partnerSubmissionId: string | null }>(
      `INSERT INTO invoices (
         access_key, number, issuer_tax_id, customer_tax_id, customer_name, amount_cents, due_date, issued_at,
         status, issued_event_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'RECEIVED', $9)
       ON CONFLICT (access_key) DO UPDATE SET
         customer_name = EXCLUDED.customer_name,
         amount_cents = EXCLUDED.amount_cents,
         due_date = EXCLUDED.due_date,
         issued_event_at = EXCLUDED.issued_event_at,
         updated_at = now()
       WHERE invoices.issued_event_at IS NULL OR invoices.issued_event_at < EXCLUDED.issued_event_at
       RETURNING ${columns}`,
      [
        invoice.accessKey,
        invoice.number,
        invoice.issuer.taxId,
        invoice.customer.taxId,
        invoice.customer.name,
        invoice.amountCents,
        invoice.dueDate,
        invoice.issuedAt,
        occurredAt,
      ],
    );

    // Sem linha devolvida: a nota já existia com um evento mais novo; os dados ficam como estão.
    const row =
      upserted.rows[0] ??
      (await client.query(`SELECT ${columns} FROM invoices WHERE access_key = $1`, [invoice.accessKey])).rows[0];
    return { kind: 'recorded', ...row };
  });
}

// Só sai de RECEIVED: o webhook do parceiro pode chegar antes da resposta do POST
// (ex.: resposta lenta) e a nota já estar em UNDER_REVIEW ou decidida, que não podem voltar.
// Mantém a primeira submissão registrada.
export async function markSubmitted(invoiceId: string, submissionId: string) {
  await pool.query(
    `UPDATE invoices
        SET partner_submission_id = COALESCE(partner_submission_id, $2),
            status = CASE WHEN status = 'RECEIVED' THEN 'SUBMITTED' ELSE status END,
            next_submission_at = NULL,
            last_submission_error = NULL,
            updated_at = now()
      WHERE id = $1`,
    [invoiceId, submissionId],
  );
}

export async function recordSubmissionFailure(
  invoiceId: string,
  error: string,
): Promise<{ attempts: number; exhausted: boolean }> {
  const { rows } = await pool.query<{ attempts: number }>(
    `UPDATE invoices
        SET submission_attempts = submission_attempts + 1,
            last_submission_error = $2,
            next_submission_at = now() + make_interval(secs => LEAST(30 * power(2, submission_attempts), 1800)),
            updated_at = now()
      WHERE id = $1
      RETURNING submission_attempts AS attempts`,
    [invoiceId, error],
  );
  const attempts = rows[0]?.attempts ?? 0;
  return { attempts, exhausted: attempts >= MAX_SUBMISSION_ATTEMPTS };
}

// Outbox: notas gravadas que ainda não chegaram ao parceiro, na ordem de emissão.
// SKIP LOCKED + a reserva em next_submission_at evitam que duas réplicas peguem a mesma nota.
export async function claimPendingSubmissions(limit: number, maxAttempts = MAX_SUBMISSION_ATTEMPTS): Promise<PendingSubmission[]> {
  const { rows } = await pool.query<{ id: string; issuedAt: Date } & SubmitInvoiceInput>(
    `WITH due AS (
       SELECT id
         FROM invoices
        WHERE status = 'RECEIVED'
          AND partner_submission_id IS NULL
          AND submission_attempts < $2
          AND COALESCE(next_submission_at, created_at + interval '${FIRST_RESUBMIT_AFTER}') <= now()
        ORDER BY issued_at
        LIMIT $1
          FOR UPDATE SKIP LOCKED
     )
     UPDATE invoices i
        SET next_submission_at = now() + interval '${CLAIM_LEASE}'
       FROM due
      WHERE i.id = due.id
     RETURNING i.id,
               i.issued_at       AS "issuedAt",
               i.access_key      AS "externalId",
               i.number,
               i.issuer_tax_id   AS "issuerTaxId",
               i.customer_tax_id AS "customerTaxId",
               i.customer_name   AS "customerName",
               i.amount_cents    AS "amountCents",
               i.due_date        AS "dueDate"`,
    [limit, maxAttempts],
  );

  // RETURNING não garante ordem: ordena de novo pela emissão.
  return rows
    .sort((a, b) => a.issuedAt.getTime() - b.issuedAt.getTime())
    .map(({ id, issuedAt: _issuedAt, ...submission }) => ({ id, submission }));
}
