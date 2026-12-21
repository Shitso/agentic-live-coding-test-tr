import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyPartnerEvent } from '../src/invoice-repository';
import { handlePartnerWebhook } from '../src/partner-webhook-handler';
import type { PartnerWebhookEvent } from '../src/types';
import { saveWebhookLog } from '../src/webhook-log-repository';

vi.mock('../src/webhook-log-repository', () => ({ saveWebhookLog: vi.fn() }));
vi.mock('../src/invoice-repository', () => ({ applyPartnerEvent: vi.fn() }));

const accessKey = '41261211222333000181550010000018661147768542';

function webhook(type: PartnerWebhookEvent['type'], reason?: string): PartnerWebhookEvent {
  return {
    id: 'evt_01',
    type,
    createdAt: '2026-12-17T14:03:15-03:00',
    data: { submissionId: 'sub_1', externalId: accessKey, reason },
  };
}

describe('handlePartnerWebhook', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(applyPartnerEvent).mockResolvedValue({ kind: 'applied', anomaly: false });
  });

  it('registra o webhook e aplica o evento com a data normalizada (fuso considerado)', async () => {
    await handlePartnerWebhook(webhook('invoice.approved'));

    expect(saveWebhookLog).toHaveBeenCalled();
    expect(applyPartnerEvent).toHaveBeenCalledWith({
      eventId: 'evt_01',
      accessKey,
      status: 'APPROVED',
      occurredAt: new Date('2026-12-17T17:03:15Z'),
      createdAt: '2026-12-17T14:03:15-03:00',
      rejectionReason: null,
    });
  });

  it('repassa o motivo da reprovação', async () => {
    await handlePartnerWebhook(webhook('invoice.rejected', 'PRAZO_INSUFICIENTE'));

    expect(applyPartnerEvent).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'REJECTED', rejectionReason: 'PRAZO_INSUFICIENTE' }),
    );
  });

  it('avisa quando a data e o ciclo de vida discordam', async () => {
    vi.mocked(applyPartnerEvent).mockResolvedValue({ kind: 'ignored', reason: 'lifecycle', anomaly: true });

    await handlePartnerWebhook(webhook('invoice.under_review'));

    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('anomalia'));
  });

  it('não aplica tipo de evento desconhecido', async () => {
    await handlePartnerWebhook({ ...webhook('invoice.approved'), type: 'invoice.cancelled' as PartnerWebhookEvent['type'] });

    expect(applyPartnerEvent).not.toHaveBeenCalled();
  });
});
