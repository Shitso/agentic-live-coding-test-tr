// Integração com o Postgres real: idempotência e ordenação dentro da transação.
// Roda só com TEST_DATABASE_URL (ex.: postgres://app:app@localhost:5433/receivables) e a migration 002 aplicada.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)('applyPartnerEvent + summary (Postgres)', () => {
  let db: typeof import('@receivables/db');
  let repo: typeof import('../src/invoice-repository');
  let companies: typeof import('../src/company-repository');

  const taxId = `9${randomBytes(4).readUInt32BE().toString().padStart(13, '0')}`.slice(0, 14);
  let accessKey: string;
  let eventIds: string[] = [];

  async function newInvoice(amountCents: number) {
    accessKey = `4126${randomBytes(20).toString('hex').replace(/\D/g, '').padEnd(40, '0')}`.slice(0, 44);
    await db.pool.query(
      `INSERT INTO invoices (access_key, number, issuer_tax_id, customer_tax_id, customer_name, amount_cents, due_date, issued_at, status)
       VALUES ($1, 'IT', $2, '12345678000101', 'Cliente', $3, current_date + 30, now(), 'SUBMITTED')`,
      [accessKey, taxId, amountCents],
    );
  }

  function event(eventId: string, status: 'UNDER_REVIEW' | 'APPROVED' | 'REJECTED', createdAt: string) {
    eventIds.push(eventId);
    return { eventId, accessKey, status, occurredAt: new Date(createdAt), createdAt, rejectionReason: null };
  }

  async function currentStatus() {
    const { rows } = await db.pool.query('SELECT status FROM invoices WHERE access_key = $1', [accessKey]);
    return rows[0].status;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    db = await import('@receivables/db');
    repo = await import('../src/invoice-repository');
    companies = await import('../src/company-repository');
    await db.pool.query(`INSERT INTO companies (tax_id, name) VALUES ($1, 'Teste integração')`, [taxId]);
  });

  beforeEach(async () => {
    eventIds = [];
    await newInvoice(100_000);
  });

  afterAll(async () => {
    await db.pool.query(`DELETE FROM processed_events WHERE source = 'partner' AND event_id LIKE 'evt_it_%'`);
    await db.pool.query('DELETE FROM invoices WHERE issuer_tax_id = $1', [taxId]);
    await db.pool.query('DELETE FROM companies WHERE tax_id = $1', [taxId]);
    await db.pool.end();
  });

  it('aplica uma vez só o mesmo evento entregue 5 vezes em paralelo', async () => {
    const id = `evt_it_${randomBytes(6).toString('hex')}`;
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () => repo.applyPartnerEvent(event(id, 'APPROVED', '2026-12-21T14:00:02-03:00'))),
    );

    expect(outcomes.filter((o) => o.kind === 'applied')).toHaveLength(1);
    expect(outcomes.filter((o) => o.kind === 'duplicate')).toHaveLength(4);
    expect(await currentStatus()).toBe('APPROVED');
  });

  it('ignora o under_review que chega depois da aprovação', async () => {
    const suffix = randomBytes(6).toString('hex');
    await repo.applyPartnerEvent(event(`evt_it_a_${suffix}`, 'APPROVED', '2026-12-21T14:00:02-03:00'));
    const late = await repo.applyPartnerEvent(event(`evt_it_r_${suffix}`, 'UNDER_REVIEW', '2026-12-21T17:00:00Z'));

    expect(late).toEqual({ kind: 'ignored', reason: 'stale', anomaly: false });
    expect(await currentStatus()).toBe('APPROVED');
  });

  it('o total é a soma das notas aprovadas, sem contar repetição', async () => {
    const before = await companies.getAnticipationSummary(taxId);
    const id = `evt_it_${randomBytes(6).toString('hex')}`;
    await repo.applyPartnerEvent(event(id, 'APPROVED', '2026-12-21T14:00:02-03:00'));
    await repo.applyPartnerEvent(event(id, 'APPROVED', '2026-12-21T14:00:02-03:00'));
    const after = await companies.getAnticipationSummary(taxId);

    expect(after!.availableAmountCents - before!.availableAmountCents).toBe(100_000);
    expect(after!.availableCount - before!.availableCount).toBe(1);
  });

  it('responde que a nota é desconhecida sem marcar o evento como processado', async () => {
    const id = `evt_it_${randomBytes(6).toString('hex')}`;
    const outcome = await repo.applyPartnerEvent({ ...event(id, 'APPROVED', '2026-12-21T14:00:02-03:00'), accessKey: '0'.repeat(44) });

    expect(outcome).toEqual({ kind: 'unknown_invoice' });
    const { rowCount } = await db.pool.query('SELECT 1 FROM processed_events WHERE event_id = $1', [id]);
    expect(rowCount).toBe(0);
  });
});
