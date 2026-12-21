import { afterEach, describe, expect, it, vi } from 'vitest';
import { submitInvoice } from '../src';

const input = {
  externalId: '41261211222333000181550010000018661147768542',
  number: '1866',
  issuerTaxId: '11222333000181',
  customerTaxId: '12345678000101',
  customerName: 'Padaria Estrela do Sul',
  amountCents: 245000,
  dueDate: '2027-01-25',
};

const idempotencyKey = input.externalId;

function created(id: string) {
  return new Response(JSON.stringify({ id, externalId: input.externalId, status: 'RECEIVED' }), { status: 201 });
}

function idempotencyKeysSent(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.map(([, init]) => (init.headers as Record<string, string>)['idempotency-key']);
}

describe('submitInvoice', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('envia a nota para o parceiro com a Idempotency-Key', async () => {
    const fetchMock = vi.fn().mockResolvedValue(created('sub_1'));
    vi.stubGlobal('fetch', fetchMock);

    const submission = await submitInvoice(input, idempotencyKey);

    expect(submission.id).toBe('sub_1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(idempotencyKeysSent(fetchMock)).toEqual([idempotencyKey]);
  });

  it('tenta de novo com a MESMA Idempotency-Key quando o parceiro falha (ex.: timeout)', async () => {
    const fetchMock = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(created('sub_2'));
    vi.stubGlobal('fetch', fetchMock);

    const submission = await submitInvoice(input, idempotencyKey);

    expect(submission.id).toBe('sub_2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(idempotencyKeysSent(fetchMock)).toEqual([idempotencyKey, idempotencyKey]);
  });
});
