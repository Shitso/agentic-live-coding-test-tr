-- SUP-4821: idempotência e ordenação dos eventos, e envio confiável ao parceiro.

-- Inbox: todo evento recebido (nota emitida e webhook do parceiro) é registrado uma vez só.
-- O INSERT acontece na mesma transação que aplica o evento: repetido = conflito na PK = ignorado.
CREATE TABLE processed_events (
  source       text        NOT NULL,  -- 'tax-invoice' (nota emitida) ou 'partner' (webhook)
  event_id     text        NOT NULL,
  occurred_at  timestamptz NOT NULL,  -- data do evento informada por quem enviou, já com o fuso
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, event_id)
);

-- Ordenação: data (com fuso) do último evento aplicado em cada nota.
-- status_updated_at (timestamp sem fuso) mistura UTC e horário de Brasília e não serve para comparar.
ALTER TABLE invoices
  ADD COLUMN status_event_at timestamptz,
  ADD COLUMN issued_event_at timestamptz;

-- Outbox: nota em RECEIVED ainda não chegou ao parceiro; o worker reenvia com backoff.
ALTER TABLE invoices
  ADD COLUMN submission_attempts   int  NOT NULL DEFAULT 0,
  ADD COLUMN next_submission_at    timestamptz,
  ADD COLUMN last_submission_error text;

CREATE INDEX invoices_pending_submission_idx ON invoices (issued_at) WHERE status = 'RECEIVED';
