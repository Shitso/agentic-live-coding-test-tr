import { beforeEach, describe, expect, it, vi } from 'vitest';
import { submitInvoice } from '@receivables/partner-client';
import { claimPendingSubmissions, markSubmitted, recordSubmissionFailure } from '../src/invoice-repository';
import { resubmitPendingInvoices } from '../src/submit-to-partner';

vi.mock('@receivables/partner-client', () => ({ submitInvoice: vi.fn() }));
vi.mock('../src/invoice-repository', () => ({
  claimPendingSubmissions: vi.fn(),
  markSubmitted: vi.fn(),
  recordSubmissionFailure: vi.fn(),
}));

function pending(id: string, externalId: string) {
  return {
    id,
    submission: {
      externalId,
      number: '1882',
      issuerTaxId: '11222333000181',
      customerTaxId: '90123456000109',
      customerName: 'Gráfica Ponto Final',
      amountCents: 205000,
      dueDate: '2027-01-29',
    },
  };
}

describe('resubmitPendingInvoices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(recordSubmissionFailure).mockResolvedValue({ attempts: 1, exhausted: false });
  });

  it('reenvia as pendentes na ordem em que vieram (ordem de emissão), com a chave de acesso como Idempotency-Key', async () => {
    vi.mocked(claimPendingSubmissions).mockResolvedValue([pending('invoice-a', 'chave-a'), pending('invoice-b', 'chave-b')]);
    vi.mocked(submitInvoice)
      .mockResolvedValueOnce({ id: 'sub_a', externalId: 'chave-a', status: 'RECEIVED' })
      .mockResolvedValueOnce({ id: 'sub_b', externalId: 'chave-b', status: 'RECEIVED' });

    await resubmitPendingInvoices();

    expect(vi.mocked(submitInvoice).mock.calls.map(([, key]) => key)).toEqual(['chave-a', 'chave-b']);
    expect(markSubmitted).toHaveBeenCalledWith('invoice-a', 'sub_a');
    expect(markSubmitted).toHaveBeenCalledWith('invoice-b', 'sub_b');
  });

  it('registra a falha e continua com as próximas', async () => {
    vi.mocked(claimPendingSubmissions).mockResolvedValue([pending('invoice-a', 'chave-a'), pending('invoice-b', 'chave-b')]);
    vi.mocked(submitInvoice)
      .mockRejectedValueOnce(new Error('parceiro respondeu 503'))
      .mockResolvedValueOnce({ id: 'sub_b', externalId: 'chave-b', status: 'RECEIVED' });

    await resubmitPendingInvoices();

    expect(recordSubmissionFailure).toHaveBeenCalledWith('invoice-a', expect.stringContaining('503'));
    expect(markSubmitted).toHaveBeenCalledTimes(1);
    expect(markSubmitted).toHaveBeenCalledWith('invoice-b', 'sub_b');
  });

  it('loga erro quando a nota esgota as tentativas', async () => {
    vi.mocked(claimPendingSubmissions).mockResolvedValue([pending('invoice-a', 'chave-a')]);
    vi.mocked(submitInvoice).mockRejectedValue(new Error('parceiro respondeu 400'));
    vi.mocked(recordSubmissionFailure).mockResolvedValue({ attempts: 20, exhausted: true });

    await resubmitPendingInvoices();

    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('esgotou'), expect.anything());
  });
});
