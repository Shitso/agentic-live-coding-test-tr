import { recordIssuedInvoice } from './invoice-repository';
import { submitToPartner } from './submit-to-partner';
import type { InvoiceIssuedEvent } from './types';

export async function handleInvoiceIssued(event: InvoiceIssuedEvent) {
  const recorded = await recordIssuedInvoice(event);

  // Entrega "pelo menos uma vez": evento repetido, ou nota que já seguiu para o parceiro, não reenvia.
  if (recorded.kind === 'duplicate') return;
  if (recorded.partnerSubmissionId !== null || recorded.status !== 'RECEIVED') return;

  const { invoice } = event;
  await submitToPartner(recorded.id, {
    externalId: invoice.accessKey,
    number: invoice.number,
    issuerTaxId: invoice.issuer.taxId,
    customerTaxId: invoice.customer.taxId,
    customerName: invoice.customer.name,
    amountCents: invoice.amountCents,
    dueDate: invoice.dueDate,
  });
}
