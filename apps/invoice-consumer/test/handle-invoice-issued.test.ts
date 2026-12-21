import { beforeEach, describe, expect, it, vi } from 'vitest';
import { submitInvoice } from '@receivables/partner-client';
import { handleInvoiceIssued } from '../src/handle-invoice-issued';
import { markSubmitted, recordIssuedInvoice, recordSubmissionFailure } from '../src/invoice-repository';
import type { InvoiceIssuedEvent } from '../src/types';

vi.mock('@receivables/partner-client', () => ({ submitInvoice: vi.fn() }));
vi.mock('../src/invoice-repository', () => ({
  recordIssuedInvoice: vi.fn(),
  markSubmitted: vi.fn(),
  recordSubmissionFailure: vi.fn(),
  claimPendingSubmissions: vi.fn(),
}));

const event: InvoiceIssuedEvent = {
  eventId: '6f1d2c1e-5b8a-4f4e-9d3c-2a7b9e0c4d11',
  occurredAt: '2026-12-17T14:03:11-03:00',
  invoice: {
    accessKey: '41261211222333000181550010000018661147768542',
    number: '1866',
    issuer: { taxId: '11222333000181', name: 'Estúdio Lumen Fotografia Ltda' },
    customer: { taxId: '12345678000101', name: 'Padaria Estrela do Sul' },
    amountCents: 245000,
    dueDate: '2027-01-25',
    issuedAt: '2026-12-17T14:03:11-03:00',
  },
};

describe('handleInvoiceIssued', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(submitInvoice).mockResolvedValue({ id: 'sub_1', externalId: event.invoice.accessKey, status: 'RECEIVED' });
    vi.mocked(recordSubmissionFailure).mockResolvedValue({ attempts: 1, exhausted: false });
  });

  it('grava a nota e envia ao parceiro com a chave de acesso como Idempotency-Key', async () => {
    vi.mocked(recordIssuedInvoice).mockResolvedValue({ kind: 'recorded', id: 'invoice-1', status: 'RECEIVED', partnerSubmissionId: null });

    await handleInvoiceIssued(event);

    expect(recordIssuedInvoice).toHaveBeenCalledWith(event);
    expect(submitInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ externalId: event.invoice.accessKey, amountCents: 245000 }),
      event.invoice.accessKey,
    );
    expect(markSubmitted).toHaveBeenCalledWith('invoice-1', 'sub_1');
  });

  it('não faz nada com um eventId já processado', async () => {
    vi.mocked(recordIssuedInvoice).mockResolvedValue({ kind: 'duplicate' });

    await handleInvoiceIssued(event);

    expect(submitInvoice).not.toHaveBeenCalled();
  });

  it('não reenvia nota que já foi enviada (outro evento da mesma nota)', async () => {
    vi.mocked(recordIssuedInvoice).mockResolvedValue({ kind: 'recorded', id: 'invoice-1', status: 'APPROVED', partnerSubmissionId: 'sub_1' });

    await handleInvoiceIssued(event);

    expect(submitInvoice).not.toHaveBeenCalled();
    expect(markSubmitted).not.toHaveBeenCalled();
  });

  it('não falha o consumo quando o parceiro falha: registra a tentativa para o reenvio', async () => {
    vi.mocked(recordIssuedInvoice).mockResolvedValue({ kind: 'recorded', id: 'invoice-1', status: 'RECEIVED', partnerSubmissionId: null });
    vi.mocked(submitInvoice).mockRejectedValue(new Error('parceiro respondeu 503'));

    await expect(handleInvoiceIssued(event)).resolves.toBeUndefined();

    expect(recordSubmissionFailure).toHaveBeenCalledWith('invoice-1', expect.stringContaining('503'));
    expect(markSubmitted).not.toHaveBeenCalled();
  });
});
