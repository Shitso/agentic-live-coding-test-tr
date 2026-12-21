import { pool, withTransaction } from '@receivables/db';
import { decideTransition, type PartnerStatus } from './invoice-lifecycle';
import type { InvoiceStatus } from './types';

export type InvoiceView = {
  accessKey: string;
  number: string;
  customerName: string;
  amountCents: number;
  dueDate: string;
  status: InvoiceStatus;
  rejectionReason: string | null;
};

export async function listInvoices(issuerTaxId: string): Promise<InvoiceView[]> {
  const { rows } = await pool.query<InvoiceView>(
    `SELECT access_key       AS "accessKey",
            number,
            customer_name    AS "customerName",
            amount_cents     AS "amountCents",
            due_date         AS "dueDate",
            status,
            rejection_reason AS "rejectionReason"
       FROM invoices
      WHERE issuer_tax_id = $1
      ORDER BY issued_at DESC`,
    [issuerTaxId],
  );
  return rows;
}

export type PartnerEventInput = {
  eventId: string | null; // null quando o status vem da consulta ao parceiro (reconciliação), sem evento
  accessKey: string;
  status: PartnerStatus;
  occurredAt: Date;
  createdAt: string;
  rejectionReason: string | null;
};

export type ApplyOutcome =
  | { kind: 'duplicate' }
  | { kind: 'unknown_invoice' }
  | { kind: 'applied'; anomaly: boolean }
  | { kind: 'ignored'; reason: 'stale' | 'lifecycle'; anomaly: boolean };

// Aplica um evento do parceiro numa transação:
// 1. trava a nota (FOR UPDATE): eventos da mesma nota, em qualquer réplica, são aplicados um de cada vez;
// 2. registra o evento no inbox; se já estava lá, é repetido e nada muda;
// 3. decide pela data e pelo ciclo de vida (decideTransition) e só então atualiza a nota.
// Nota desconhecida não entra no inbox, para o evento poder ser aplicado se chegar de novo.
export async function applyPartnerEvent(event: PartnerEventInput): Promise<ApplyOutcome> {
  return withTransaction(async (client) => {
    const { rows } = await client.query<{ id: string; status: InvoiceStatus; statusEventAt: Date | null }>(
      `SELECT id, status, status_event_at AS "statusEventAt"
         FROM invoices
        WHERE access_key = $1
          FOR UPDATE`,
      [event.accessKey],
    );
    const invoice = rows[0];
    if (!invoice) return { kind: 'unknown_invoice' };

    if (event.eventId !== null) {
      const { rowCount } = await client.query(
        `INSERT INTO processed_events (source, event_id, occurred_at) VALUES ('partner', $1, $2)
         ON CONFLICT (source, event_id) DO NOTHING`,
        [event.eventId, event.occurredAt],
      );
      if (rowCount === 0) return { kind: 'duplicate' };
    }

    const decision = decideTransition(invoice, event);
    if (!decision.apply) return { kind: 'ignored', reason: decision.reason, anomaly: decision.anomaly };

    await client.query(
      `UPDATE invoices
          SET status = $2,
              rejection_reason = $3,
              status_updated_at = $4,
              status_event_at = GREATEST(status_event_at, $5),
              updated_at = now()
        WHERE id = $1`,
      [invoice.id, event.status, event.rejectionReason, event.createdAt, event.occurredAt],
    );
    return { kind: 'applied', anomaly: decision.anomaly };
  });
}
