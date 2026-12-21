// SUP-4821 · Backfill dos casos impactados
//
// Usa a API do parceiro como fonte da verdade (GET /v1/submissions?externalId=...) e corrige o
// nosso banco. Por padrão só SIMULA: consulta o parceiro, mostra o que mudaria e grava o relatório,
// sem escrever nada.
//
//   DATABASE_URL=... PARTNER_BASE_URL=... PARTNER_API_KEY=... \
//     npx tsx scripts/sup-4821/02-backfill.ts [opções]
//
// Opções:
//   --apply            grava as correções no banco (sem isso, só simula)
//   --resubmit         envia ao parceiro as notas que ele não tem (exige --apply; usa Idempotency-Key)
//   --since=AAAA-MM-DD considera só notas criadas a partir desta data
//   --stale-minutes=N  nota sem resposta do parceiro há mais de N minutos é verificada (padrão 60)
//   --all              verifica no parceiro TODAS as notas do período, não só as suspeitas
//                      (acha submissões duplicadas que não mandaram webhook; ~1 chamada por nota)
//   --concurrency=N    chamadas simultâneas ao parceiro (padrão 5)
//   --report=arquivo   onde gravar o relatório CSV (padrão scripts/sup-4821/relatorio-<data>.csv)
//
// O que corrige, por nota (cada nota numa transação curta, com trava otimista no status lido):
//   - status/motivo/partner_submission_id conforme a submissão canônica no parceiro
//     (a gravada na nota; se não houver, a mais antiga)
//   - nota que o parceiro não tem: reenvia (--resubmit) e marca SUBMITTED
// Depois, recalcula companies.available_amount_cents = soma das notas APPROVED, por empresa.
//
// O que NÃO corrige (sai no relatório para tratar com o parceiro):
//   - submissões duplicadas no parceiro: não há API para cancelar
//   - nota que nós temos com submissão mas o parceiro não conhece
//
// Rode DEPOIS do deploy da correção da causa raiz. Com o código antigo no ar, webhooks
// concorrentes continuam somando no total enquanto ele é recalculado.
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import pg from 'pg';

pg.types.setTypeParser(20, Number); // bigint (centavos) -> number
pg.types.setTypeParser(1082, (value) => value); // date -> 'YYYY-MM-DD'

type PartnerStatus = 'RECEIVED' | 'UNDER_REVIEW' | 'APPROVED' | 'REJECTED';
type InvoiceStatus = 'RECEIVED' | 'SUBMITTED' | 'UNDER_REVIEW' | 'APPROVED' | 'REJECTED';

type Submission = {
  id: string;
  externalId: string;
  status: PartnerStatus;
  reason: string | null;
  createdAt: string;
  decidedAt: string | null;
};

type InvoiceRow = {
  id: string;
  accessKey: string;
  number: string;
  issuerTaxId: string;
  customerTaxId: string;
  customerName: string;
  amountCents: number;
  dueDate: string;
  status: InvoiceStatus;
  rejectionReason: string | null;
  partnerSubmissionId: string | null;
  suspeitas: string[];
};

type Action = 'NENHUMA' | 'CORRIGIR_STATUS' | 'REENVIAR' | 'MANUAL';

type Result = {
  invoice: InvoiceRow;
  action: Action;
  problems: string[];
  expectedStatus: InvoiceStatus | null;
  expectedReason: string | null;
  canonical: Submission | null;
  duplicates: Submission[];
  applied: 'sim' | 'nao' | 'conflito' | 'erro';
  note: string;
};

const args = parseArgs(process.argv.slice(2));
const apply = args.has('apply');
const resubmit = args.has('resubmit');
const scanAll = args.has('all');
const since = args.get('since') ?? '-infinity';
const staleMinutes = Number(args.get('stale-minutes') ?? 60);
const concurrency = Number(args.get('concurrency') ?? 5);
const reportPath =
  args.get('report') ?? `scripts/sup-4821/relatorio-${new Date().toISOString().replace(/[:.]/g, '-')}.csv`;
const runId = randomUUID();

if (resubmit && !apply) fail('--resubmit só faz sentido junto com --apply');
for (const name of ['DATABASE_URL', 'PARTNER_BASE_URL', 'PARTNER_API_KEY']) {
  if (!process.env[name]) fail(`variável ${name} não definida`);
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: Math.max(concurrency, 2) });

console.log(`SUP-4821 backfill | execução ${runId} | modo: ${apply ? 'APLICAR' : 'SIMULAÇÃO (nada é gravado)'}`);
console.log(`since=${since} stale-minutes=${staleMinutes} all=${scanAll} resubmit=${resubmit}\n`);

const candidates = await loadCandidates();
console.log(`${candidates.length} notas para verificar no parceiro`);

const results = await mapWithConcurrency(candidates, concurrency, reconcile);
const companies = await reconcileTotals(results);

await writeReport(results);
printSummary(results, companies);

await pool.end();

// ---------------------------------------------------------------------------------------------

// Mesmos critérios do 01-levantamento.sql, mais "--all" para varrer o período inteiro.
async function loadCandidates(): Promise<InvoiceRow[]> {
  const { rows } = await pool.query<InvoiceRow>(
    `WITH events AS (
       SELECT l.event_id,
              min(l.event_type)                             AS event_type,
              min(l.payload -> 'data' ->> 'externalId')     AS access_key,
              min(l.payload -> 'data' ->> 'submissionId')   AS submission_id,
              min(l.payload -> 'data' ->> 'reason')         AS reason,
              min((l.payload ->> 'createdAt')::timestamptz) AS occurred_at,
              count(*)                                      AS receipts
         FROM partner_webhook_log l
        WHERE l.received_at >= $1::timestamptz
        GROUP BY l.event_id
     ),
     per_invoice AS (
       SELECT i.*,
              (SELECT array_agg(DISTINCT e.submission_id) FROM events e WHERE e.access_key = i.access_key) AS submission_ids,
              (SELECT (array_agg(e.event_type ORDER BY e.occurred_at DESC))[1] FROM events e
                WHERE e.access_key = i.access_key
                  AND e.submission_id = i.partner_submission_id
                  AND e.event_type <> 'invoice.under_review')                                           AS decision,
              (SELECT (array_agg(e.reason ORDER BY e.occurred_at DESC))[1] FROM events e
                WHERE e.access_key = i.access_key
                  AND e.submission_id = i.partner_submission_id
                  AND e.event_type <> 'invoice.under_review')                                           AS decision_reason,
              (SELECT coalesce(sum(e.receipts), 0) FROM events e
                WHERE e.access_key = i.access_key AND e.event_type = 'invoice.approved')                AS approved_receipts
         FROM invoices i
        WHERE i.created_at >= $1::timestamptz
     ),
     flagged AS (
       SELECT p.*,
              array_remove(ARRAY[
                CASE WHEN p.decision IS NOT NULL
                      AND (p.status <> CASE p.decision WHEN 'invoice.approved' THEN 'APPROVED' ELSE 'REJECTED' END
                           OR p.rejection_reason IS DISTINCT FROM p.decision_reason)
                     THEN 'STATUS_DIVERGENTE' END,
                CASE WHEN p.partner_submission_id IS NULL AND p.submission_ids IS NOT NULL
                     THEN 'SEM_SUBMISSAO_VINCULADA' END,
                CASE WHEN p.approved_receipts > 1 THEN 'APROVACAO_DUPLICADA' END,
                CASE WHEN cardinality(p.submission_ids) > 1 THEN 'SUBMISSAO_DUPLICADA' END,
                CASE WHEN p.status = 'RECEIVED' AND p.partner_submission_id IS NULL AND p.submission_ids IS NULL
                      AND p.created_at < now() - make_interval(mins => $2)
                     THEN 'NUNCA_ENVIADA' END,
                CASE WHEN p.status IN ('SUBMITTED', 'UNDER_REVIEW') AND p.decision IS NULL
                      AND p.updated_at < now() - make_interval(mins => $2)
                     THEN 'PARADA_SEM_DECISAO' END
              ], NULL) AS suspeitas
         FROM per_invoice p
     )
     SELECT id,
            access_key            AS "accessKey",
            number,
            issuer_tax_id         AS "issuerTaxId",
            customer_tax_id       AS "customerTaxId",
            customer_name         AS "customerName",
            amount_cents          AS "amountCents",
            due_date              AS "dueDate",
            status,
            rejection_reason      AS "rejectionReason",
            partner_submission_id AS "partnerSubmissionId",
            suspeitas
       FROM flagged
      WHERE $3 OR cardinality(suspeitas) > 0
      ORDER BY created_at`,
    [since, staleMinutes, scanAll],
  );
  return rows;
}

async function reconcile(invoice: InvoiceRow): Promise<Result> {
  const result: Result = {
    invoice,
    action: 'NENHUMA',
    // as demais suspeitas do banco são confirmadas (ou descartadas) pela resposta do parceiro
    problems: invoice.suspeitas.filter((problem) => problem === 'APROVACAO_DUPLICADA'),
    expectedStatus: null,
    expectedReason: null,
    canonical: null,
    duplicates: [],
    applied: 'nao',
    note: '',
  };

  try {
    const submissions = await listSubmissions(invoice.accessKey);

    if (submissions.length === 0) {
      if (invoice.status === 'RECEIVED' && !invoice.partnerSubmissionId) {
        // nota recente pode estar sendo processada pelo consumer agora: não reenvia
        if (!invoice.suspeitas.includes('NUNCA_ENVIADA')) return result;
        result.action = 'REENVIAR';
        addProblem(result, 'NUNCA_ENVIADA');
        if (resubmit) await resubmitInvoice(invoice, result);
        else result.note = apply ? 'rode com --resubmit para reenviar' : '';
      } else {
        result.action = 'MANUAL';
        addProblem(result, 'DESCONHECIDA_NO_PARCEIRO');
        result.note = `temos ${invoice.partnerSubmissionId ?? 'nenhuma submissão'}, parceiro não tem nenhuma`;
      }
      return result;
    }

    const canonical =
      submissions.find((submission) => submission.id === invoice.partnerSubmissionId) ??
      [...submissions].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    result.canonical = canonical;
    result.duplicates = submissions.filter((submission) => submission.id !== canonical.id);
    if (result.duplicates.length > 0) addProblem(result, 'SUBMISSAO_DUPLICADA');
    if (invoice.partnerSubmissionId && canonical.id !== invoice.partnerSubmissionId) {
      // a submissão gravada na nota não existe no parceiro
      result.action = 'MANUAL';
      addProblem(result, 'DESCONHECIDA_NO_PARCEIRO');
      result.note = `${invoice.partnerSubmissionId} não existe no parceiro`;
      return result;
    }

    result.expectedStatus = canonical.status === 'RECEIVED' ? 'SUBMITTED' : canonical.status;
    result.expectedReason = canonical.status === 'REJECTED' ? canonical.reason : null;

    const statusWrong =
      invoice.status !== result.expectedStatus || invoice.rejectionReason !== result.expectedReason;
    const submissionMissing = invoice.partnerSubmissionId !== canonical.id;
    if (!statusWrong && !submissionMissing) return result;

    result.action = 'CORRIGIR_STATUS';
    if (statusWrong) addProblem(result, 'STATUS_DIVERGENTE');
    if (submissionMissing) addProblem(result, 'SEM_SUBMISSAO_VINCULADA');
    if (statusWrong && invoice.suspeitas.includes('PARADA_SEM_DECISAO')) addProblem(result, 'WEBHOOK_PERDIDO');
    if (apply) await updateInvoice(invoice, canonical, result);
    return result;
  } catch (error) {
    result.applied = 'erro';
    result.note = error instanceof Error ? error.message : String(error);
    return result;
  }
}

async function updateInvoice(invoice: InvoiceRow, canonical: Submission, result: Result) {
  // trava otimista: só grava se a nota ainda estiver como lemos (um webhook pode ter chegado)
  const { rowCount } = await pool.query(
    `UPDATE invoices
        SET status = $2,
            rejection_reason = $3,
            partner_submission_id = $4,
            status_updated_at = coalesce($5::timestamptz AT TIME ZONE 'UTC', status_updated_at),
            updated_at = now()
      WHERE id = $1
        AND status = $6
        AND rejection_reason IS NOT DISTINCT FROM $7
        AND partner_submission_id IS NOT DISTINCT FROM $8`,
    [
      invoice.id,
      result.expectedStatus,
      result.expectedReason,
      canonical.id,
      canonical.decidedAt,
      invoice.status,
      invoice.rejectionReason,
      invoice.partnerSubmissionId,
    ],
  );
  result.applied = rowCount === 1 ? 'sim' : 'conflito';
  if (rowCount !== 1) result.note = 'a nota mudou durante o backfill; rode de novo';
}

async function resubmitInvoice(invoice: InvoiceRow, result: Result) {
  // chave estável por nota: rodar o backfill de novo devolve a mesma submissão em vez de duplicar
  const submission = await partnerRequest<Submission>('POST', '/v1/submissions', {
    idempotencyKey: `sup-4821:${invoice.accessKey}`,
    body: {
      externalId: invoice.accessKey,
      number: invoice.number,
      issuerTaxId: invoice.issuerTaxId,
      customerTaxId: invoice.customerTaxId,
      customerName: invoice.customerName,
      amountCents: invoice.amountCents,
      dueDate: invoice.dueDate,
    },
  });
  result.canonical = submission;
  result.expectedStatus = 'SUBMITTED';

  const { rowCount } = await pool.query(
    `UPDATE invoices
        SET status = 'SUBMITTED', partner_submission_id = $2, updated_at = now()
      WHERE id = $1 AND status = 'RECEIVED' AND partner_submission_id IS NULL`,
    [invoice.id, submission.id],
  );
  result.applied = rowCount === 1 ? 'sim' : 'conflito';
  result.note = rowCount === 1 ? `reenviada como ${submission.id}` : `reenviada como ${submission.id}, mas a nota mudou no banco`;
}

type CompanyTotal = { taxId: string; name: string; before: number; after: number; applied: boolean };

// Total correto = soma das notas APPROVED depois das correções acima (simuladas ou aplicadas).
async function reconcileTotals(results: Result[]): Promise<CompanyTotal[]> {
  const deltas = new Map<string, number>();
  if (!apply) {
    // na simulação, projeta o efeito das correções que seriam feitas
    for (const r of results) {
      if (r.action !== 'CORRIGIR_STATUS') continue;
      const was = r.invoice.status === 'APPROVED' ? r.invoice.amountCents : 0;
      const will = r.expectedStatus === 'APPROVED' ? r.invoice.amountCents : 0;
      deltas.set(r.invoice.issuerTaxId, (deltas.get(r.invoice.issuerTaxId) ?? 0) + will - was);
    }
  }

  const client = await pool.connect();
  try {
    // aplicando: trava as empresas para o total não mudar entre a leitura e a escrita.
    // simulação: só lê, sem travar nada.
    await client.query(apply ? 'BEGIN' : 'BEGIN TRANSACTION READ ONLY');
    const { rows } = await client.query<{ taxId: string; name: string; before: number; approvedSum: number }>(
      `SELECT c.tax_id                 AS "taxId",
              c.name,
              c.available_amount_cents AS before,
              coalesce((SELECT sum(i.amount_cents) FROM invoices i
                         WHERE i.issuer_tax_id = c.tax_id AND i.status = 'APPROVED'), 0)::bigint AS "approvedSum"
         FROM companies c
        ORDER BY c.tax_id
        ${apply ? 'FOR UPDATE' : ''}`,
    );

    const divergent = rows
      .map((row) => ({ ...row, after: row.approvedSum + (deltas.get(row.taxId) ?? 0), applied: false }))
      .filter((row) => row.before !== row.after);

    if (apply) {
      for (const company of divergent) {
        await client.query('UPDATE companies SET available_amount_cents = $2 WHERE tax_id = $1', [
          company.taxId,
          company.after,
        ]);
        company.applied = true;
      }
    }
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    return divergent.map(({ taxId, name, before, after, applied }) => ({ taxId, name, before, after, applied }));
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function listSubmissions(externalId: string) {
  const { data } = await partnerRequest<{ data: Submission[] }>(
    'GET',
    `/v1/submissions?externalId=${encodeURIComponent(externalId)}`,
  );
  return data;
}

async function partnerRequest<T>(
  method: 'GET' | 'POST',
  path: string,
  options: { body?: unknown; idempotencyKey?: string } = {},
): Promise<T> {
  // GET é seguro repetir; POST só é repetido porque vai com Idempotency-Key
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(`${process.env.PARTNER_BASE_URL}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${process.env.PARTNER_API_KEY}`,
          ...(options.idempotencyKey ? { 'idempotency-key': options.idempotencyKey } : {}),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok) return (await response.json()) as T;
      const retryable = response.status === 503 || response.status === 429 || response.status >= 500;
      if (!retryable || attempt >= 5) throw new Error(`parceiro respondeu ${response.status}: ${await response.text()}`);
    } catch (error) {
      if (attempt >= 5) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
  }
}

async function writeReport(results: Result[]) {
  const header = [
    'emissor',
    'numero',
    'chave_acesso',
    'valor_centavos',
    'problemas',
    'acao',
    'status_atual',
    'status_correto',
    'motivo_atual',
    'motivo_correto',
    'submissao_atual',
    'submissao_canonica',
    'submissoes_duplicadas',
    'aplicado',
    'observacao',
  ];
  const lines = results
    .filter((r) => r.action !== 'NENHUMA' || r.problems.length > 0)
    .map((r) =>
      [
        r.invoice.issuerTaxId,
        r.invoice.number,
        r.invoice.accessKey,
        r.invoice.amountCents,
        r.problems.join(' '),
        r.action,
        r.invoice.status,
        r.expectedStatus ?? '',
        r.invoice.rejectionReason ?? '',
        r.expectedReason ?? '',
        r.invoice.partnerSubmissionId ?? '',
        r.canonical?.id ?? '',
        r.duplicates.map((d) => d.id).join(' '),
        apply ? r.applied : 'simulacao',
        r.note,
      ]
        .map(csv)
        .join(','),
    );
  await writeFile(reportPath, [header.join(','), ...lines].join('\n') + '\n');
}

function printSummary(results: Result[], companies: CompanyTotal[]) {
  const impacted = results.filter((r) => r.action !== 'NENHUMA' || r.problems.length > 0);
  console.log('\n== Notas');
  console.table(
    impacted.map((r) => ({
      emissor: r.invoice.issuerTaxId,
      nota: r.invoice.number,
      problemas: r.problems.join(' '),
      acao: r.action,
      de: r.invoice.status,
      para: r.expectedStatus ?? '',
      duplicadas: r.duplicates.map((d) => d.id).join(' '),
      aplicado: apply ? r.applied : '-',
      obs: r.note,
    })),
  );

  console.log('\n== Total da tela por empresa');
  console.table(
    companies.map((c) => ({
      empresa: c.taxId,
      nome: c.name,
      antes: brl(c.before),
      depois: brl(c.after),
      diferenca: brl(c.before - c.after),
      aplicado: apply ? (c.applied ? 'sim' : 'não') : '-',
    })),
  );

  const count = (predicate: (r: Result) => boolean) => results.filter(predicate).length;
  console.log('\n== Resumo');
  console.table({
    'notas verificadas no parceiro': results.length,
    'status corrigido': count((r) => r.action === 'CORRIGIR_STATUS'),
    'reenviar ao parceiro': count((r) => r.action === 'REENVIAR'),
    'com submissão duplicada no parceiro': count((r) => r.duplicates.length > 0),
    'tratar manualmente': count((r) => r.action === 'MANUAL'),
    'conflitos (rodar de novo)': count((r) => r.applied === 'conflito'),
    erros: count((r) => r.applied === 'erro'),
    'empresas com total corrigido': companies.length,
  });
  console.log(`\nrelatório: ${reportPath}`);
  if (!apply) console.log('SIMULAÇÃO: nada foi gravado. Rode com --apply para aplicar.');
  if (count((r) => r.applied === 'erro') > 0) process.exitCode = 1;
}

function addProblem(result: Result, problem: string) {
  if (!result.problems.includes(problem)) result.problems.push(problem);
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const output: R[] = new Array(items.length);
  let next = 0;
  let done = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      output[index] = await fn(items[index]);
      if (++done % 500 === 0) console.log(`  ${done}/${items.length}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return output;
}

function parseArgs(argv: string[]) {
  const map = new Map<string, string | undefined>();
  for (const arg of argv) {
    const match = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    if (!match) fail(`argumento inválido: ${arg}`);
    map.set(match[1], match[2]);
  }
  return { has: (key: string) => map.has(key), get: (key: string) => map.get(key) };
}

function csv(value: string | number) {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function brl(cents: number) {
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}
