// Teste de carga e consistência do fluxo completo (SUP-4821).
// Publica N notas novas no RabbitMQ (cada evento 2x, simulando a reentrega "pelo menos uma vez"),
// espera o processamento e compara: nosso banco x parceiro x API da tela. Mede também a ordenação
// dos webhooks pelo createdAt.
//
//   npx tsx scripts/e2e-consistencia.ts [notas=60] [espera_s=25]
//
// Usa a empresa fictícia 99888777000166 para não misturar com os dados de exemplo.
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const ISSUER = '99888777000166';
const notes = Number(process.argv[2] ?? 60);
const waitSeconds = Number(process.argv[3] ?? 25);
const batch = String(Date.now()).slice(-8);

const ours = new pg.Pool({ connectionString: 'postgres://app:app@localhost:5433/receivables' });
const partner = new pg.Pool({ connectionString: 'postgres://app:app@localhost:5433/partner_sandbox' });

function isoDate(daysFromToday: number) {
  return new Date(Date.now() + daysFromToday * 86_400_000).toISOString().slice(0, 10);
}

async function publish(event: unknown) {
  const response = await fetch('http://localhost:15673/api/exchanges/%2F/tax-invoice.events/publish', {
    method: 'POST',
    headers: {
      authorization: `Basic ${Buffer.from('guest:guest').toString('base64')}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      properties: { content_type: 'application/json', delivery_mode: 2 },
      routing_key: 'tax-invoice.issued',
      payload: JSON.stringify(event),
      payload_encoding: 'string',
    }),
  });
  const result = (await response.json()) as { routed?: boolean };
  if (!result.routed) throw new Error(`evento não roteado: ${JSON.stringify(result)}`);
}

const events = Array.from({ length: notes }, (_, i) => ({
  eventId: randomUUID(),
  occurredAt: new Date().toISOString(),
  invoice: {
    accessKey: `4126129988877700016655001${batch}${String(i).padStart(11, '0')}`,
    number: `E2E-${batch}-${i}`,
    issuer: { taxId: ISSUER, name: 'Empresa Teste E2E Ltda' },
    customer: { taxId: '12345678000101', name: 'Cliente Teste' },
    // mistura aprovadas, PRAZO_INSUFICIENTE (5 dias) e VALOR_ACIMA_DO_LIMITE (R$ 60 mil)
    amountCents: [150_000, 320_000, 6_000_000][i % 3],
    dueDate: isoDate(i % 4 === 3 ? 5 : 30),
    issuedAt: new Date().toISOString(),
  },
}));

await Promise.all(events.flatMap((event) => [publish(event), publish(event)]));
console.log(`lote ${batch}: ${notes} notas publicadas 2x cada; aguardando ${waitSeconds}s...`);
await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));

const keys = events.map((event) => event.invoice.accessKey);

const { rows: local } = await ours.query<{ access_key: string; status: string; partner_submission_id: string | null }>(
  'SELECT access_key, status, partner_submission_id FROM invoices WHERE access_key = ANY($1)',
  [keys],
);
const { rows: submissions } = await partner.query<{ external_id: string; id: string; status: string }>(
  'SELECT external_id, id, status FROM submissions WHERE external_id = ANY($1)',
  [keys],
);
const { rows: [deliveries] } = await partner.query<{ duplicated: number; late_under_review: number }>(
  `SELECT count(*) FILTER (WHERE n > 1)::int AS duplicated,
          count(*) FILTER (WHERE late)::int  AS late_under_review
     FROM (SELECT w.submission_id, w.event_type, count(*) AS n,
                  bool_or(w.event_type = 'invoice.under_review' AND w.created_at > (
                    SELECT min(x.created_at) FROM webhook_deliveries x
                     WHERE x.submission_id = w.submission_id AND x.event_type <> 'invoice.under_review')) AS late
             FROM webhook_deliveries w
             JOIN submissions s ON s.id = w.submission_id
            WHERE s.external_id = ANY($1)
            GROUP BY 1, 2) d`,
  [keys],
);

const localByKey = new Map(local.map((row) => [row.access_key, row]));
const submissionsByKey = new Map<string, typeof submissions>();
for (const submission of submissions) {
  submissionsByKey.set(submission.external_id, [...(submissionsByKey.get(submission.external_id) ?? []), submission]);
}

const duplicatedAtPartner = keys.filter((key) => (submissionsByKey.get(key)?.length ?? 0) > 1);
const neverSent = keys.filter((key) => (submissionsByKey.get(key)?.length ?? 0) === 0);
const statusMismatch = keys.filter((key) => {
  const mine = localByKey.get(key);
  const theirs = submissionsByKey.get(key)?.find((s) => s.id === mine?.partner_submission_id);
  return !mine || !theirs || mine.status !== theirs.status;
});

const summary = (await (await fetch(`http://localhost:3000/companies/${ISSUER}/anticipation-summary`)).json()) as {
  availableAmountCents: number;
  availableCount: number;
};
const { invoices } = (await (await fetch(`http://localhost:3000/companies/${ISSUER}/invoices`)).json()) as {
  invoices: { status: string; amountCents: number }[];
};
const approved = invoices.filter((invoice) => invoice.status === 'APPROVED');
const listTotal = approved.reduce((total, invoice) => total + invoice.amountCents, 0);

// H5: ordenar webhooks pelo createdAt. Compara a ordem real (timestamptz, com fuso) e a ordem
// que a coluna status_updated_at (timestamp sem fuso) enxerga.
const { rows: [ordering] } = await ours.query<Record<string, number>>(
  `WITH events AS (
     SELECT payload->'data'->>'submissionId' AS submission_id,
            bool_or(event_type = 'invoice.under_review') AS has_review,
            max((payload->>'createdAt')::timestamptz) FILTER (WHERE event_type =  'invoice.under_review') AS review_tz,
            max((payload->>'createdAt')::timestamptz) FILTER (WHERE event_type <> 'invoice.under_review') AS decision_tz,
            max((payload->>'createdAt')::timestamp)   FILTER (WHERE event_type =  'invoice.under_review') AS review_naive,
            max((payload->>'createdAt')::timestamp)   FILTER (WHERE event_type <> 'invoice.under_review') AS decision_naive
       FROM partner_webhook_log
      WHERE payload->'data'->>'externalId' = ANY($1)
      GROUP BY 1)
   SELECT count(*)::int                                                      AS pares,
          count(*) FILTER (WHERE review_tz <  decision_tz)::int              AS com_fuso_review_antes,
          count(*) FILTER (WHERE review_tz =  decision_tz)::int              AS com_fuso_empate,
          count(*) FILTER (WHERE review_tz >  decision_tz)::int              AS com_fuso_review_depois,
          min(extract(epoch FROM decision_tz - review_tz))::int              AS com_fuso_dif_min_s,
          max(extract(epoch FROM decision_tz - review_tz))::int              AS com_fuso_dif_max_s,
          count(*) FILTER (WHERE review_naive > decision_naive)::int         AS sem_fuso_review_depois
     FROM events
    WHERE review_tz IS NOT NULL AND decision_tz IS NOT NULL`,
  [keys],
);

console.log('\n== parceiro');
console.log(`webhooks duplicados enviados: ${deliveries.duplicated} | under_review enviado depois da decisão: ${deliveries.late_under_review}`);
console.log(`notas com mais de 1 submissão: ${duplicatedAtPartner.length}/${notes}`);
console.log(`notas nunca enviadas:          ${neverSent.length}/${notes}`);
console.log(`status local != parceiro:      ${statusMismatch.length}/${notes}`);
console.log('\n== tela');
console.log(`summary:          ${summary.availableAmountCents} (${summary.availableCount} notas)`);
console.log(`soma da lista:    ${listTotal} (${approved.length} notas)`);
console.log(`diferença:        ${summary.availableAmountCents - listTotal}`);
console.log('\n== ordenação dos webhooks (H5)');
console.table(ordering);

const problems = duplicatedAtPartner.length + neverSent.length + statusMismatch.length + (summary.availableAmountCents !== listTotal ? 1 : 0);
console.log(problems === 0 ? '\nOK: sem divergências' : '\nDIVERGÊNCIAS ENCONTRADAS');

await ours.end();
await partner.end();
process.exitCode = problems === 0 ? 0 : 1;
