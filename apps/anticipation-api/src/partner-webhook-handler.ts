import type { PartnerStatus } from './invoice-lifecycle';
import { applyPartnerEvent } from './invoice-repository';
import type { PartnerEventType, PartnerWebhookEvent } from './types';
import { saveWebhookLog } from './webhook-log-repository';

const STATUS_BY_EVENT: Record<PartnerEventType, PartnerStatus> = {
  'invoice.under_review': 'UNDER_REVIEW',
  'invoice.approved': 'APPROVED',
  'invoice.rejected': 'REJECTED',
};

// O parceiro entrega cada evento pelo menos uma vez e fora de ordem: o mesmo evento pode chegar
// repetido e o invoice.under_review pode chegar depois da decisão. applyPartnerEvent deduplica
// pelo id do evento e ordena pela data do evento (ver decideTransition).
export async function handlePartnerWebhook(event: PartnerWebhookEvent) {
  await saveWebhookLog(event);

  const status = STATUS_BY_EVENT[event.type];
  if (!status) return;

  const outcome = await applyPartnerEvent({
    eventId: event.id,
    accessKey: event.data.externalId,
    status,
    occurredAt: new Date(event.createdAt),
    createdAt: event.createdAt,
    rejectionReason: event.data.reason ?? null,
  });

  const description = `webhook ${event.id} (${event.type}, ${event.createdAt}) da nota ${event.data.externalId}`;
  if (outcome.kind === 'unknown_invoice') console.warn(`${description}: nota desconhecida`);
  if (outcome.kind === 'duplicate') console.info(`${description}: repetido, ignorado`);
  if (outcome.kind === 'ignored' && !outcome.anomaly) console.info(`${description}: fora de ordem, ignorado`);
  if ('anomaly' in outcome && outcome.anomaly) {
    console.warn(`${description}: anomalia de ordenação, a data e o ciclo de vida discordam (${outcome.kind})`);
  }
}
