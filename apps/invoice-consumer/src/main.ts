import amqp from 'amqplib';
import { handleInvoiceIssued } from './handle-invoice-issued';
import { resubmitPendingInvoices } from './submit-to-partner';
import type { InvoiceIssuedEvent } from './types';

const EXCHANGE = 'tax-invoice.events';
const ROUTING_KEY = 'tax-invoice.issued';
const QUEUE = 'receivables.tax-invoice-issued';
const RESUBMIT_INTERVAL_MS = 30_000;

const connection = await amqp.connect(process.env.RABBITMQ_URL!);
const channel = await connection.createChannel();

await channel.assertExchange(EXCHANGE, 'topic', { durable: true });
await channel.assertQueue(QUEUE, { durable: true });
await channel.bindQueue(QUEUE, EXCHANGE, ROUTING_KEY);

await channel.consume(QUEUE, async (message) => {
  if (!message) return;

  try {
    const event = JSON.parse(message.content.toString()) as InvoiceIssuedEvent;
    await handleInvoiceIssued(event);
    channel.ack(message);
  } catch (error) {
    console.error('falha ao processar nota emitida', error);
    // sem requeue: mensagem com erro voltando para a fila trava o consumo.
    // Falha no envio ao parceiro não chega aqui: a nota fica gravada e o reenvio abaixo a envia.
    channel.nack(message, false, false);
  }
});

console.log(`consumindo a fila ${QUEUE}`);

// Reenvio das notas que não chegaram ao parceiro (outbox).
// setTimeout encadeado em vez de setInterval: uma rodada lenta não se sobrepõe à próxima.
async function resubmitLoop() {
  try {
    await resubmitPendingInvoices();
  } catch (error) {
    console.error('falha no reenvio de notas pendentes', error);
  }
  setTimeout(resubmitLoop, RESUBMIT_INTERVAL_MS);
}

void resubmitLoop();
