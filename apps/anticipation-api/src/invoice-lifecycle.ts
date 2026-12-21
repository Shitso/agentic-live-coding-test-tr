import type { InvoiceStatus } from './types';

export type PartnerStatus = 'UNDER_REVIEW' | 'APPROVED' | 'REJECTED';

export type Decision =
  | { apply: true; anomaly: boolean }
  | { apply: false; reason: 'stale' | 'lifecycle'; anomaly: boolean };

// Ciclo de vida da nota: RECEIVED/SUBMITTED → UNDER_REVIEW → APPROVED ou REJECTED (final).
const STAGE: Record<InvoiceStatus, number> = {
  RECEIVED: 0,
  SUBMITTED: 1,
  UNDER_REVIEW: 2,
  APPROVED: 3,
  REJECTED: 3,
};

// Decide se um evento do parceiro muda a nota. Os eventos chegam repetidos e fora de ordem.
//
// - A ordem vem da data do evento (createdAt já convertido para Date, então UTC e horário de
//   Brasília se comparam certo): evento mais antigo que o último aplicado não muda nada.
// - O ciclo de vida é a trava: a nota só avança. Se a data e o ciclo discordarem (empate no mesmo
//   segundo, relógios diferentes entre os motores do parceiro), vale o ciclo, porque uma decisão
//   nunca pode voltar para análise nem se perder. A discordância é marcada como anomalia para log.
export function decideTransition(
  current: { status: InvoiceStatus; statusEventAt: Date | null },
  next: { status: PartnerStatus; occurredAt: Date },
): Decision {
  const olderThanCurrent = current.statusEventAt !== null && next.occurredAt < current.statusEventAt;

  if (STAGE[next.status] > STAGE[current.status]) {
    return { apply: true, anomaly: olderThanCurrent };
  }

  const newerThanCurrent = current.statusEventAt !== null && next.occurredAt > current.statusEventAt;
  const anomaly = newerThanCurrent && next.status !== current.status;
  return { apply: false, reason: anomaly ? 'lifecycle' : 'stale', anomaly };
}
