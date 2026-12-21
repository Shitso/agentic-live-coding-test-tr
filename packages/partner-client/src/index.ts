const TIMEOUT_MS = 3_000;
const MAX_ATTEMPTS = 3;

export type SubmitInvoiceInput = {
  externalId: string;
  number: string;
  issuerTaxId: string;
  customerTaxId: string;
  customerName: string;
  amountCents: number;
  dueDate: string;
};

export type Submission = {
  id: string;
  externalId: string;
  status: string;
};

export class PartnerError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`parceiro respondeu ${status}: ${body}`);
  }
}

export type SubmissionDetails = Submission & {
  reason: string | null;
  createdAt: string;
  decidedAt: string | null;
};

// A mesma idempotencyKey em todas as tentativas: se a primeira criou a submissão mas a resposta
// não chegou (timeout), o parceiro devolve a submissão original em vez de criar outra.
export async function submitInvoice(input: SubmitInvoiceInput, idempotencyKey: string): Promise<Submission> {
  return withRetry(() => request<Submission>('POST', '/v1/submissions', input, { 'idempotency-key': idempotencyKey }));
}

export async function getSubmission(id: string): Promise<SubmissionDetails> {
  return withRetry(() => request<SubmissionDetails>('GET', `/v1/submissions/${encodeURIComponent(id)}`));
}

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<T> {
  const response = await fetch(`${process.env.PARTNER_BASE_URL}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${process.env.PARTNER_API_KEY}`,
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  if (!response.ok) throw new PartnerError(response.status, await response.text());
  return (await response.json()) as T;
}

async function withRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
    }
  }
}
