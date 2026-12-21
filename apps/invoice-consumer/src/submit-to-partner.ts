import { submitInvoice, type SubmitInvoiceInput } from '@receivables/partner-client';
import { claimPendingSubmissions, markSubmitted, recordSubmissionFailure } from './invoice-repository';

const RESUBMIT_BATCH_SIZE = 20;

// Envia a nota ao parceiro. A chave de acesso é a Idempotency-Key: a mesma nota nunca vira duas
// submissões, mesmo com retry por timeout, evento repetido ou réplicas concorrentes.
// Se falhar, registra a tentativa e a nota continua em RECEIVED para o reenvio periódico.
export async function submitToPartner(invoiceId: string, input: SubmitInvoiceInput): Promise<boolean> {
  try {
    const submission = await submitInvoice(input, input.externalId);
    await markSubmitted(invoiceId, submission.id);
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const { attempts, exhausted } = await recordSubmissionFailure(invoiceId, message);
    if (exhausted) {
      console.error(`nota ${input.externalId} esgotou ${attempts} tentativas de envio ao parceiro; precisa de análise`, error);
    } else {
      console.warn(`falha ao enviar a nota ${input.externalId} ao parceiro (tentativa ${attempts}); será reenviada: ${message}`);
    }
    return false;
  }
}

// Outbox: reenvia, na ordem de emissão, as notas gravadas que ainda não chegaram ao parceiro.
export async function resubmitPendingInvoices() {
  const pending = await claimPendingSubmissions(RESUBMIT_BATCH_SIZE);

  for (const { id, submission } of pending) {
    if (await submitToPartner(id, submission)) {
      console.log(`nota ${submission.externalId} reenviada ao parceiro`);
    }
  }
}
