# SUP-4821 · Testes manuais do fluxo e evidências

Requests para testar o fluxo de ponta a ponta e reproduzir os problemas do [TICKET.md](../../TICKET.md).

- **Postman:** cole cada curl em *Import → Raw text*.
- **Teste de carga e consistência:** `npx tsx scripts/e2e-consistencia.ts [notas=60] [espera_s=25]`.
- **Voltar ao seed:** `docker compose down && docker compose up -d`.

Valores usados abaixo:

| | |
|---|---|
| Empresa | Estúdio Lumen, `11222333000181` |
| Nota 1880 | chave `41261211222333000181550010000018801148877204`, submissão `sub_9594b2d4488c7b49` (está em `SUBMITTED` no seed) |
| Chave do parceiro | `sandbox_sk_5f2c9a` |

---

## 1. Fluxo

### 1.1 Tela (anticipation-api)

```bash
curl localhost:3000/health
curl localhost:3000/companies/11222333000181/anticipation-summary
curl localhost:3000/companies/11222333000181/invoices
```

### 1.2 Publicar o evento "nota emitida"

O Postman não publica em AMQP. Por isso, o evento passa pela API HTTP do painel do RabbitMQ, que coloca a mensagem na mesma exchange usada pelo time de Gestão de Notas.

O campo `payload` é o JSON do evento **em texto**, com aspas escapadas. Troque a `accessKey` (44 dígitos) e o `eventId` a cada nota nova.

```bash
curl -u guest:guest -X POST "localhost:15673/api/exchanges/%2F/tax-invoice.events/publish" \
  -H "Content-Type: application/json" -d '{
  "properties": {"content_type": "application/json"},
  "routing_key": "tax-invoice.issued",
  "payload_encoding": "string",
  "payload": "{\"eventId\":\"teste-0001\",\"occurredAt\":\"2026-12-21T10:00:00-03:00\",\"invoice\":{\"accessKey\":\"41261211222333000181550010000099011000000001\",\"number\":\"9901\",\"issuer\":{\"taxId\":\"11222333000181\",\"name\":\"Estúdio Lumen Fotografia Ltda\"},\"customer\":{\"taxId\":\"12345678000101\",\"name\":\"Cliente Teste\"},\"amountCents\":100000,\"dueDate\":\"2027-02-28\",\"issuedAt\":\"2026-12-21T10:00:00-03:00\"}}"
}'
```

A resposta esperada é `{"routed":true}`. Para conferir a fila:

```bash
curl -u guest:guest localhost:15673/api/queues/%2F/receivables.tax-invoice-issued
```

### 1.3 Parceiro (partner-sandbox)

```bash
# submissões de uma nota
curl "localhost:4010/v1/submissions?externalId=41261211222333000181550010000099011000000001" \
  -H "Authorization: Bearer sandbox_sk_5f2c9a"

# uma submissão
curl localhost:4010/v1/submissions/sub_9594b2d4488c7b49 -H "Authorization: Bearer sandbox_sk_5f2c9a"

# enviar uma submissão direto (repita com o mesmo Idempotency-Key: volta 200 com o mesmo id)
curl -X POST localhost:4010/v1/submissions -H "Authorization: Bearer sandbox_sk_5f2c9a" \
  -H "Content-Type: application/json" -H "Idempotency-Key: teste-idem-1" -d '{
  "externalId": "TESTE-IDEM-1", "number": "9001", "issuerTaxId": "11222333000181",
  "customerTaxId": "12345678000101", "customerName": "Teste", "amountCents": 100000, "dueDate": "2027-02-28"}'

# simular indisponibilidade por 30 s
curl -X POST localhost:4010/sandbox/outage -H "Content-Type: application/json" -d '{"seconds": 30}'
```

### 1.4 Webhook do parceiro (simulado)

O parceiro assina o webhook com `X-Partner-Signature: t=<unix>,v1=<HMAC-SHA256 hex de "<t>.<corpo>">`, usando o segredo `whsec_sandbox_7d1e4b`. **Hoje a API não valida a assinatura** (ver backlog), mas o comando abaixo já manda o header correto:

```bash
BODY='{"id":"evt_teste_1","type":"invoice.approved","createdAt":"2026-12-21T14:00:02-03:00","data":{"submissionId":"sub_9594b2d4488c7b49","externalId":"41261211222333000181550010000018801148877204"}}'
T=$(date +%s); SIG=$(printf '%s' "$T.$BODY" | openssl dgst -sha256 -hmac whsec_sandbox_7d1e4b | sed 's/.* //')
curl -X POST localhost:3000/webhooks/partner -H "Content-Type: application/json" \
  -H "X-Partner-Signature: t=$T,v1=$SIG" -d "$BODY"
```

No Postman, a assinatura muda a cada envio, porque o `t` muda. Calcule o header num pre-request script:

```js
const body = pm.variables.replaceIn(pm.request.body.raw);
const t = Math.floor(Date.now() / 1000);
const v1 = CryptoJS.HmacSHA256(`${t}.${body}`, 'whsec_sandbox_7d1e4b').toString(CryptoJS.enc.Hex);
pm.request.headers.upsert({ key: 'X-Partner-Signature', value: `t=${t},v1=${v1}` });
```

### 1.5 Mudar o comportamento do sandbox

Para isso existe o override [`docker-compose.repro.yml`](../../docker-compose.repro.yml), que só muda variáveis de ambiente:

```bash
SLOW_RESPONSE_RATE=1 WEBHOOK_DUPLICATE_RATE=0 WEBHOOK_OUT_OF_ORDER_RATE=0 \
  docker compose -f docker-compose.yml -f docker-compose.repro.yml up -d partner-sandbox
docker compose up -d partner-sandbox   # volta ao padrão
```

---

## 2. Evidências: reprodução no código original (21/12/2026)

O ambiente partiu do seed (`docker compose down && up`), no commit `039b0ab`, sem nenhuma correção aplicada.

### H1: webhook `approved` repetido soma duas vezes no total. **Confirmada.**

Webhook `invoice.approved` da nota 1880 enviado 2 vezes com o mesmo `id` (`evt_repro_h1`):

| Momento | Summary (`availableAmountCents`) | Soma das APPROVED na lista |
|---|---|---|
| antes | 2.210.000 | 1.508.000 |
| 1º webhook | 2.308.000 | 1.606.000 |
| 2º webhook, **mesmo id** | **2.406.000** | 1.606.000 |

O mesmo evento somou R$ 980 duas vezes.

### H2: `under_review` atrasado volta a nota para "em análise". **Confirmada.**

Em seguida, enviamos o `invoice.under_review` com `createdAt` 2 s **anterior** à decisão:

- a nota 1880 voltou para `UNDER_REVIEW`;
- a lista caiu para 1.508.000;
- o summary **continuou em 2.406.000**, porque o contador nunca é desfeito.

No teste de carga aconteceu o mesmo com uma nota **reprovada**: o `under_review` chegou 7 ms depois do `rejected` e a nota ficou em `UNDER_REVIEW` enquanto o parceiro a tinha como `REJECTED`.

Também observado: os 3 webhooks foram aceitos **sem** `X-Partner-Signature`.

### H3a: timeout de 3 s, resposta de 5 s e retry sem `Idempotency-Key` duplicam a submissão. **Confirmada.**

Com `SLOW_RESPONSE_RATE=1`, publicamos 1 nota de R$ 1.000:

- **3 submissões** no parceiro (`sub_ad4c…`, `sub_0426…`, `sub_75d8…`), criadas com cerca de 3,3 s de intervalo (timeout + backoff);
- as 3 foram aprovadas e o summary subiu **R$ 3.000**;
- o consumer desistiu (`TimeoutError`) e a mensagem foi descartada. A nota ficou `APPROVED` (pelos webhooks), mas **sem `partner_submission_id`**.

### H3b: evento reentregue reenvia a nota e regride o status. **Confirmada.**

Com o sandbox sem lentidão, publicamos o **mesmo** evento (mesmo `eventId`) duas vezes, com 6 s de intervalo:

- depois do 1º: `APPROVED`, `sub_5c5b…`;
- logo depois do 2º: **`SUBMITTED`** ("em análise") e `partner_submission_id` sobrescrito para `sub_a418…`;
- em seguida, `APPROVED` de novo, com **2 submissões** no parceiro e o summary subindo R$ 2.000 por uma nota de R$ 1.000.

### H4: falha do parceiro faz a nota nunca ser enviada. **Confirmada.**

Com o parceiro indisponível por 30 s, publicamos 1 nota:

- o consumer registrou `parceiro respondeu 503` e a mensagem foi descartada;
- a fila ficou com 0 mensagens, **sem dead-letter configurado**;
- 60 s depois do fim da indisponibilidade, a nota continuava em `RECEIVED`, com **0 submissões** no parceiro.

É o caso da nota 1882.

### H5a: ordenar pelo `createdAt`, com fuso, é confiável? **Sim, no sandbox.**

Teste de carga com 60 notas e taxas padrão, analisando 123 pares `under_review`/decisão:

| Comparando o `createdAt` como `timestamptz` (com fuso) | |
|---|---|
| `under_review` antes da decisão | **123 / 123** |
| empates no mesmo segundo | 0 |
| inversões | 0 |
| diferença entre os dois | de 2 a 4 s |

A data com fuso reflete a ordem real. O ciclo de vida do status continua como trava para empates ou relógios dessincronizados em produção.

### H5b: sem fuso, a ordem fica invertida. **Confirmada.**

Na mesma amostra, comparando como `timestamp` sem fuso (o tipo da coluna `status_updated_at`), **123 / 123** pares têm o `under_review` (UTC) "depois" da decisão (horário de Brasília). Na 1880, o `under_review` das 17:00:00Z foi gravado como `2026-12-21 17:00:00`, enquanto a aprovação real foi às 17:00:02Z.

Ordenar pela coluna atual inverteria todos os pares.

### H5c: "nota emitida" antigo sobrescreve dados mais novos. **Confirmada.**

Dois eventos da mesma nota, com `eventId` diferentes:

- o mais novo (11:00, R$ 1.200) chegou primeiro;
- o mais antigo (10:00, R$ 1.000) chegou depois, e a nota ficou com **R$ 1.000**;
- de quebra, houve 2 submissões no parceiro (H3b).

### Carga: 60 notas, cada evento publicado 2x, taxas padrão do sandbox

| Medida | Resultado |
|---|---|
| Webhooks duplicados enviados pelo sandbox | 23 |
| `under_review` enviado depois da decisão | 11 |
| Notas com mais de 1 submissão no parceiro | **60 / 60** |
| Status local diferente do parceiro | 1 / 60 (H2 em nota reprovada) |
| Summary × soma da lista | **15.660.000 × 7.050.000** (inflado 2,2x) |

---

## 3. Evidências: os mesmos cenários depois da correção (21/12/2026)

| Cenário | Antes | Depois |
|---|---|---|
| H1: `approved` repetido (mesmo `id`) | Somou 2 vezes | Somou 1 vez; log `repetido, ignorado` |
| H2: `under_review` atrasado | Nota voltou para `UNDER_REVIEW` | Continua `APPROVED`; log `fora de ordem, ignorado` |
| H3a: toda resposta em 5 s | 3 submissões, total +3x, nota sem `partner_submission_id` | **1 submissão** (o retry recebeu a mesma pela `Idempotency-Key`), total +1x |
| H3b: mesmo evento reentregue | 2 submissões, nota regrediu para `SUBMITTED` | **1 submissão**, nota continua `APPROVED` (o evento repetido foi barrado no inbox) |
| H4: parceiro fora do ar 30 s | Nota parada em `RECEIVED` para sempre | Tentativa 1 registrada (`503`); **reenviada sozinha** depois da indisponibilidade e aprovada |
| H5c: "nota emitida" antigo por último | Sobrescreveu o valor (R$ 1.200 → R$ 1.000) | Valor mantido em R$ 1.200; 1 submissão |
| Carga: 60 notas × 2, taxas padrão | 60/60 duplicadas; summary 2,2x a lista | **0 duplicadas, 0 status divergente, summary = soma da lista** (17 webhooks repetidos e 3 fora de ordem ignorados) |

Ordenação (H5a), somando as duas cargas: em 183 de 183 pares, o `under_review` vem **antes** da decisão quando a data é lida com fuso. Foram 0 empates e 0 inversões, com 2 a 4 s de diferença. Sem fuso, 183 de 183 aparecem invertidos.

Testes automatizados:
- `npm test`: 22 testes de unidade.
- `TEST_DATABASE_URL=postgres://app:app@localhost:5433/receivables npm test`: mais 9 testes de integração com o Postgres real, entre eles o mesmo evento entregue 5x **em paralelo** aplicando 1 vez só e duas réplicas do outbox sem pegar a mesma nota.

O ensaio do deploy com o backfill está no [runbook](../runbooks/sup-4821-backfill.md).
