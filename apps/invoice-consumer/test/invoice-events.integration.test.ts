// Integração com o Postgres real: inbox do "nota emitida", ordenação por occurredAt e reserva do outbox.
// Roda só com TEST_DATABASE_URL (ex.: postgres://app:app@localhost:5433/receivables) e a migration 002 aplicada.
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InvoiceIssuedEvent } from '../src/types';

const databaseUrl = process.env.TEST_DATABASE_URL;
const ISSUER = '99777666000155';
const eventIds: string[] = [];

function accessKey() {
  return `4126${BigInt(`0x${randomBytes(16).toString('hex')}`).toString().padStart(40, '0')}`.slice(0, 44);
}

function issued(key: string, occurredAt: string, amountCents: number, issuedAt = occurredAt): InvoiceIssuedEvent {
  const eventId = randomUUID();
  eventIds.push(eventId);
  return {
    eventId,
    occurredAt,
    invoice: {
      accessKey: key,
      number: 'IT',
      issuer: { taxId: ISSUER, name: 'Teste integração consumer' },
      customer: { taxId: '12345678000101', name: 'Cliente' },
      amountCents,
      dueDate: '2027-02-28',
      issuedAt,
    },
  };
}

describe.skipIf(!databaseUrl)('inbox e outbox do invoice-consumer (Postgres)', () => {
  let db: typeof import('@receivables/db');
  let repo: typeof import('../src/invoice-repository');

  async function invoice(key: string) {
    const { rows } = await db.pool.query('SELECT amount_cents, status FROM invoices WHERE access_key = $1', [key]);
    return rows[0];
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    db = await import('@receivables/db');
    repo = await import('../src/invoice-repository');
  });

  afterAll(async () => {
    await db.pool.query(`DELETE FROM processed_events WHERE source = 'tax-invoice' AND event_id = ANY($1)`, [eventIds]);
    await db.pool.query('DELETE FROM invoices WHERE issuer_tax_id = $1', [ISSUER]);
    await db.pool.query('DELETE FROM companies WHERE tax_id = $1', [ISSUER]);
    await db.pool.end();
  });

  it('grava uma vez só o mesmo evento entregue 5 vezes em paralelo', async () => {
    const event = issued(accessKey(), '2026-12-21T10:00:00-03:00', 100_000);

    const outcomes = await Promise.all(Array.from({ length: 5 }, () => repo.recordIssuedInvoice(event)));

    expect(outcomes.filter((o) => o.kind === 'recorded')).toHaveLength(1);
    expect(outcomes.filter((o) => o.kind === 'duplicate')).toHaveLength(4);
  });

  it('evento mais antigo da mesma nota não sobrescreve os dados do mais novo', async () => {
    const key = accessKey();
    await repo.recordIssuedInvoice(issued(key, '2026-12-21T11:00:00-03:00', 120_000));
    await repo.recordIssuedInvoice(issued(key, '2026-12-21T13:00:00Z', 100_000)); // 10:00 em Brasília

    expect((await invoice(key)).amount_cents).toBe(120_000);
  });

  it('evento mais novo da mesma nota atualiza os dados', async () => {
    const key = accessKey();
    await repo.recordIssuedInvoice(issued(key, '2026-12-21T10:00:00-03:00', 100_000));
    await repo.recordIssuedInvoice(issued(key, '2026-12-21T14:00:00Z', 130_000)); // 11:00 em Brasília

    expect((await invoice(key)).amount_cents).toBe(130_000);
  });

  // Grava notas pendentes já elegíveis para reenvio (created_at no passado).
  async function pendingInvoices(issuedAts: string[]) {
    const keys = issuedAts.map(() => accessKey());
    for (const [i, key] of keys.entries()) {
      await repo.recordIssuedInvoice(issued(key, '2026-12-01T10:00:00-03:00', 100_000, issuedAts[i]));
    }
    await db.pool.query(`UPDATE invoices SET created_at = now() - interval '1 hour' WHERE access_key = ANY($1)`, [keys]);
    return keys;
  }

  const onlyThese = (keys: string[], claimed: { submission: { externalId: string } }[]) =>
    claimed.map((p) => p.submission.externalId).filter((k) => keys.includes(k));

  it('reserva as pendentes na ordem de emissão', async () => {
    const keys = await pendingInvoices([
      '2026-12-01T12:00:00-03:00',
      '2026-12-01T10:00:00-03:00',
      '2026-12-01T11:00:00-03:00',
    ]);

    const claimed = await repo.claimPendingSubmissions(1000, 20);

    expect(onlyThese(keys, claimed)).toEqual([keys[1], keys[2], keys[0]]);
  });

  it('duas rodadas em paralelo (réplicas) não pegam a mesma nota, e a reservada não volta logo em seguida', async () => {
    const keys = await pendingInvoices(['2026-12-01T10:00:00-03:00', '2026-12-01T10:00:01-03:00', '2026-12-01T10:00:02-03:00']);

    const [first, second] = await Promise.all([repo.claimPendingSubmissions(1000, 20), repo.claimPendingSubmissions(1000, 20)]);
    const again = await repo.claimPendingSubmissions(1000, 20);

    expect([...onlyThese(keys, first), ...onlyThese(keys, second)].sort()).toEqual([...keys].sort());
    expect(onlyThese(keys, again)).toEqual([]);
  });
});
