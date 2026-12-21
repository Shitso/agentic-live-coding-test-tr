# Antecipação de recebíveis de notas fiscais

Monorepo do squad de Crédito PJ.

Uma empresa emite uma nota fiscal no Domínio Empresas. A nota vai para o parceiro de crédito, que decide se aceita antecipar o valor. A tela mostra ao cliente as notas disponíveis para antecipar e o valor total.

## Como funciona

```
 time de Gestão de Notas          nosso sistema                             parceiro de crédito
 (outro time)

 ┌────────────────────┐ RabbitMQ  ┌──────────────────┐   HTTP POST    ┌──────────────────────┐
 │ publica o evento   │ ────────► │ invoice-consumer │ ─────────────► │                      │
 │ "nota emitida"     │           └────────┬─────────┘                │                      │
 └────────────────────┘                    │ grava                    │   partner-sandbox    │
                                           ▼                          │   (simula o parceiro)│
                                     ┌──────────┐                     │                      │
                                     │ Postgres │                     │                      │
                                     └──────────┘                     │                      │
                                           ▲                          │                      │
 ┌────────────────────┐ HTTP GET  ┌────────┴─────────┐    webhook     │                      │
 │ tela (front)       │ ────────► │ anticipation-api │ ◄───────────── │                      │
 └────────────────────┘           └──────────────────┘                └──────────────────────┘
```

| Pasta | O que é |
|---|---|
| `apps/invoice-consumer` | Consome o evento de nota emitida, grava a nota e envia ao parceiro. |
| `apps/anticipation-api` | API da tela (lista e total) e recebimento dos webhooks do parceiro. |
| `apps/partner-sandbox` | Simula o sandbox do parceiro. **Não é nosso código: não altere.** |
| `packages/db` | Conexão, migrations e dados de exemplo do Postgres. |
| `packages/partner-client` | Cliente HTTP do parceiro. |

## Onde começa a nossa responsabilidade

O evento "nota emitida" é publicado pelo time de Gestão de Notas. Não temos acesso ao sistema deles. O contrato do evento está em [docs/contratos/evento-nota-emitida.md](docs/contratos/evento-nota-emitida.md).

Nossa parte começa no consumo da fila.

## Rodar

```bash
docker compose up --build
```

Sobe Postgres, RabbitMQ, as migrations com dados de exemplo e as três aplicações. O código em `apps/` e `packages/` recarrega sozinho quando você salva.

Para voltar ao estado inicial dos dados:

```bash
docker compose down
docker compose up
```

| Serviço | Endereço |
|---|---|
| anticipation-api | http://localhost:3000 |
| partner-sandbox | http://localhost:4010 |
| RabbitMQ (AMQP) | `amqp://guest:guest@localhost:5673` |
| RabbitMQ (painel) | http://localhost:15673 (usuário `guest`, senha `guest`) |
| Postgres | `postgres://app:app@localhost:5433/receivables` |

Exemplo:

```bash
curl localhost:3000/companies/11222333000181/anticipation-summary
curl localhost:3000/companies/11222333000181/invoices
```

## Testes

```bash
npm install
npm test
```

Os testes de integração com o Postgres (idempotência em paralelo, ordenação, outbox) rodam com os containers no ar:

```bash
TEST_DATABASE_URL=postgres://app:app@localhost:5433/receivables npm test
```

## Documentação

- [docs/contratos/evento-nota-emitida.md](docs/contratos/evento-nota-emitida.md): evento publicado pelo time de Gestão de Notas.
- [docs/contratos/api-tela.md](docs/contratos/api-tela.md): API usada pelo front.
- [docs/parceiro/api.md](docs/parceiro/api.md): API e webhooks do parceiro.
- [docs/arquitetura/sup-4821.md](docs/arquitetura/sup-4821.md): idempotência e ordenação dos eventos (inbox/outbox) e melhorias mapeadas.
- [docs/testes/sup-4821-curls.md](docs/testes/sup-4821-curls.md): curls para testar o fluxo (Postman) e evidências do SUP-4821.
- [docs/runbooks/sup-4821-backfill.md](docs/runbooks/sup-4821-backfill.md): deploy da correção e backfill dos casos impactados.

## Produção

- Cerca de 150 mil notas por mês.
- Cada aplicação roda com 3 réplicas.
