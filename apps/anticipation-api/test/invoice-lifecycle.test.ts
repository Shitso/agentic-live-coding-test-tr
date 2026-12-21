import { describe, expect, it } from 'vitest';
import { decideTransition } from '../src/invoice-lifecycle';

const at = (iso: string) => new Date(iso);

describe('decideTransition', () => {
  it('aplica o fluxo normal: enviada → em análise → aprovada', () => {
    expect(decideTransition({ status: 'SUBMITTED', statusEventAt: null }, { status: 'UNDER_REVIEW', occurredAt: at('2026-12-21T17:00:00Z') }))
      .toEqual({ apply: true, anomaly: false });
    expect(
      decideTransition(
        { status: 'UNDER_REVIEW', statusEventAt: at('2026-12-21T17:00:00Z') },
        { status: 'APPROVED', occurredAt: at('2026-12-21T14:00:02-03:00') },
      ),
    ).toEqual({ apply: true, anomaly: false });
  });

  it('ignora under_review mais antigo que a decisão, comparando UTC com horário de Brasília', () => {
    // 17:00:00Z é 2 s antes de 14:00:02-03:00 (= 17:00:02Z)
    expect(
      decideTransition(
        { status: 'APPROVED', statusEventAt: at('2026-12-21T14:00:02-03:00') },
        { status: 'UNDER_REVIEW', occurredAt: at('2026-12-21T17:00:00Z') },
      ),
    ).toEqual({ apply: false, reason: 'stale', anomaly: false });
  });

  it('não regride nota reprovada', () => {
    expect(
      decideTransition(
        { status: 'REJECTED', statusEventAt: at('2026-12-21T15:09:52-03:00') },
        { status: 'UNDER_REVIEW', occurredAt: at('2026-12-21T18:09:50Z') },
      ),
    ).toEqual({ apply: false, reason: 'stale', anomaly: false });
  });

  it('não regride mesmo quando a data diz que o evento é mais novo (relógios dessincronizados)', () => {
    expect(
      decideTransition(
        { status: 'APPROVED', statusEventAt: at('2026-12-21T17:00:02Z') },
        { status: 'UNDER_REVIEW', occurredAt: at('2026-12-21T17:00:05Z') },
      ),
    ).toEqual({ apply: false, reason: 'lifecycle', anomaly: true });
  });

  it('aplica a decisão mesmo com data mais antiga que o under_review (a decisão nunca se perde), marcando anomalia', () => {
    expect(
      decideTransition(
        { status: 'UNDER_REVIEW', statusEventAt: at('2026-12-21T17:00:05Z') },
        { status: 'APPROVED', occurredAt: at('2026-12-21T17:00:02Z') },
      ),
    ).toEqual({ apply: true, anomaly: true });
  });

  it('aplica a decisão com empate no mesmo segundo', () => {
    expect(
      decideTransition(
        { status: 'UNDER_REVIEW', statusEventAt: at('2026-12-21T17:00:02Z') },
        { status: 'APPROVED', occurredAt: at('2026-12-21T17:00:02Z') },
      ),
    ).toEqual({ apply: true, anomaly: false });
  });

  it('não troca uma decisão por outra', () => {
    expect(
      decideTransition(
        { status: 'APPROVED', statusEventAt: at('2026-12-21T17:00:02Z') },
        { status: 'REJECTED', occurredAt: at('2026-12-21T17:00:03Z') },
      ),
    ).toEqual({ apply: false, reason: 'lifecycle', anomaly: true });
  });

  it('ignora a repetição da mesma decisão', () => {
    expect(
      decideTransition(
        { status: 'APPROVED', statusEventAt: at('2026-12-21T17:00:02Z') },
        { status: 'APPROVED', occurredAt: at('2026-12-21T17:00:02Z') },
      ),
    ).toEqual({ apply: false, reason: 'stale', anomaly: false });
  });
});
