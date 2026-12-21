# Runbook: deploy da correção e backfill do SUP-4821

| | |
|---|---|
| **Scripts** | [`scripts/sup-4821/01-levantamento.sql`](../../scripts/sup-4821/01-levantamento.sql) (somente leitura) e [`scripts/sup-4821/02-backfill.ts`](../../scripts/sup-4821/02-backfill.ts) (simulação por padrão) |
| **Fonte da verdade** | API do parceiro (`GET /v1/submissions?externalId=`) |
| **Quando** | **Depois** do deploy da correção, nunca antes (ver "Por que nessa ordem") |
| **Ensaio** | Executado no ambiente local a partir do seed, em 21/12/2026. Resultados nos quadros abaixo. |

## O que cada parte resolve

| Caso | Resolvido por | Como |
|---|---|---|
| Total errado na tela (Lumen, Horizonte) | **Deploy** | A tela passa a somar as notas `APPROVED` em vez de ler o contador |
| Nota que nunca chegou ao parceiro (1882) | **Deploy** | O worker do outbox envia sozinho as notas em `RECEIVED`, minutos depois de subir |
| Status regredido por `under_review` atrasado (1876) | **Backfill** | Aplica o status que o parceiro tem |
| Webhook perdido, nota parada em análise (1880) | **Backfill** | Aplica o status que o parceiro tem |
| Submissões duplicadas no parceiro (5521, 5523) | **Comunicação com o parceiro** | Não há API para cancelar. O relatório do backfill lista as duplicadas |
| Contador `companies.available_amount_cents` | **Backfill** (opcional) | A tela não usa mais. Recalcular deixa o contador certo caso seja preciso voltar o deploy |

## Por que nessa ordem

1. **Com o código antigo no ar, o backfill não se sustenta.** O próximo webhook repetido ou fora de ordem estraga de novo o que ele corrigiu.
2. **O deploy já resolve o "nunca enviada" sozinho.** Rodar o backfill com `--resubmit` antes ou junto do deploy pode **duplicar** a nota no parceiro (ver o ajuste 1 abaixo).

## Pré-requisitos

- O PR do SUP-4821 em produção (as 3 réplicas de cada app) e a migration `002_event_state.sql` aplicada.
- Um lugar com acesso ao banco e à API do parceiro (job, pod de manutenção ou bastion), com Node 22 e `npm ci` rodado no repositório.
- As variáveis abaixo. Em produção, pegue os valores do cofre de segredos; não grave a chave em arquivo nem no histórico do shell.

```bash
export DATABASE_URL='postgres://…/receivables'   # primário (o passo 3 escreve)
export PARTNER_BASE_URL='https://…'              # local: http://localhost:4010
export PARTNER_API_KEY='…'                       # local: sandbox_sk_5f2c9a
```

## Passo a passo

### 0. Conferir que o deploy está saudável (cerca de 5 min depois de subir)

```sql
-- a migration foi aplicada
SELECT name FROM schema_migrations ORDER BY name;          -- precisa listar 002_event_state.sql

-- o outbox esvaziou as notas paradas (1882 e similares)
SELECT count(*) FROM invoices WHERE status = 'RECEIVED' AND created_at < now() - interval '5 minutes';  -- esperado: 0
SELECT number, submission_attempts, last_submission_error
  FROM invoices WHERE status = 'RECEIVED' AND submission_attempts > 0;                                  -- esperado: vazio
```

Nos logs do `invoice-consumer` deve aparecer `nota <chave> reenviada ao parceiro`; no ensaio, apareceu a da 1882.

### 1. Levantamento (somente leitura)

Pode rodar na réplica de leitura.

```bash
psql "$DATABASE_URL" -f scripts/sup-4821/01-levantamento.sql
# limitar período / mudar o tempo de "parada":
psql "$DATABASE_URL" -v since=2026-11-01 -v stale_minutes=120 -f scripts/sup-4821/01-levantamento.sql
```

Como ler, depois do deploy:
- **Seção 1, coluna `total_tela`:** é o contador antigo, **que a tela não usa mais**. O que o cliente vê é a `soma_aprovadas_hoje`.
- **`APROVACAO_DUPLICADA`:** depois do deploy pode ser **falso positivo**. O log guarda cada entrega, e a correção ignora a repetida. No ensaio, a 1882 apareceu com essa marca porque o sandbox reenviou o `approved`, e o total não foi afetado. Só importa se vier com outra ação no passo 2.

Resultado do ensaio: 6 notas, que são as do ticket. A 1876 com `STATUS_DIVERGENTE`, a 1880 com `PARADA_SEM_DECISAO`, a 5521 e a 5523 com `SUBMISSAO_DUPLICADA`, e a 1870 e a 1882 com `APROVACAO_DUPLICADA`.

### 2. Backfill em simulação (padrão, não grava nada)

```bash
npx tsx scripts/sup-4821/02-backfill.ts --report=/tmp/sup-4821-simulacao.csv
# opções úteis: --since=2026-11-01  --stale-minutes=120  --concurrency=5
```

Antes de aplicar, confira:
- **`status corrigido`:** são as notas que vão mudar. Cada linha mostra `de` e `para`; confira no CSV.
- **`reenviar ao parceiro` deve ser 0.** Se não for, o outbox ainda não terminou: espere e rode de novo. **Não** use `--resubmit` (ajuste 1).
- **`tratar manualmente` e `erros`:** investigue antes de seguir.
- **`com submissão duplicada no parceiro`:** são os IDs para o e-mail ao parceiro (passo 5).

Ensaio: 2 notas a corrigir (1876 e 1880, de `UNDER_REVIEW`/`SUBMITTED` para `APPROVED`), 0 a reenviar e 2 com duplicata.

### 3. Aplicar

```bash
npx tsx scripts/sup-4821/02-backfill.ts --apply --report=/tmp/sup-4821-aplicado.csv
```

- Cada nota é gravada numa transação curta, com trava otimista. Se um webhook mudar a nota no meio, ela sai como `conflito`: basta rodar o passo 3 de novo.
- **Pode rodar de novo sem risco:** uma segunda execução não encontra mais nada para corrigir.

Ensaio: `status corrigido 2`, `conflitos 0`, `erros 0`.

### 4. Verificar

**4a. Nada mais divergente em relação ao parceiro.** Rode a simulação com `--all`, que confere **todas** as notas do período, não só as suspeitas (cerca de 1 chamada ao parceiro por nota):

```bash
npx tsx scripts/sup-4821/02-backfill.ts --all --since=2026-11-01 --report=/tmp/sup-4821-verificacao.csv
```

Esperado: `status corrigido 0`, `reenviar 0`, `tratar manualmente 0`, `erros 0`. Só as duplicatas conhecidas continuam no relatório. No ensaio: 15 notas conferidas, 0 correções.

**4b. A tela soma o que a lista mostra**, para cada empresa do ticket:

```bash
for c in 11222333000181 44555666000199; do
  curl -s "$API/companies/$c/anticipation-summary"
  curl -s "$API/companies/$c/invoices" | jq '[.invoices[] | select(.status=="APPROVED") | .amountCents] | {total: add, notas: length}'
done
```

| Empresa | Antes (tela) | Depois do deploy | Depois do backfill |
|---|---|---|---|
| Lumen `11222333000181` | R$ 22.100,00 | R$ 17.130,00 (1882 aprovada) | **R$ 21.230,00** (+ 1876 e 1880) |
| Horizonte `44555666000199` | R$ 47.600,00 | **R$ 26.500,00** | R$ 26.500,00 |

**4c. Casos do ticket:**

```sql
SELECT number, status, partner_submission_id, submission_attempts
  FROM invoices WHERE number IN ('1870','1876','1880','1882','5521','5523') ORDER BY issuer_tax_id, number;
```

Esperado: todas `APPROVED`, com a submissão "nossa" e `submission_attempts = 0`.

**4d. O fluxo novo continua protegendo as notas corrigidas.** Nos logs da `anticipation-api` deve aparecer `repetido, ignorado` e `fora de ordem, ignorado`, e **nenhuma** mudança de status regressiva.

No ensaio, um `under_review` atrasado foi enviado para a 1876 já corrigida. A nota continuou `APPROVED`, com o log `fora de ordem, ignorado`.

Para acompanhar nos próximos dias:

```sql
-- notas presas no outbox (alerta se > 0 por mais de 30 min)
SELECT count(*) FROM invoices WHERE status = 'RECEIVED' AND created_at < now() - interval '30 minutes';
-- eventos processados por dia e origem (o inbox está funcionando)
SELECT source, date_trunc('day', processed_at) AS dia, count(*) FROM processed_events GROUP BY 1, 2 ORDER BY 2 DESC, 1;
-- notas paradas em análise há mais de 1 h (webhook perdido: rodar o backfill de novo até existir o job de reconciliação)
SELECT number, status, updated_at FROM invoices
 WHERE status IN ('SUBMITTED', 'UNDER_REVIEW') AND updated_at < now() - interval '1 hour';
```

E nos logs: `anomalia de ordenação` deve ser raro. No ensaio não apareceu nenhuma vez.

### 5. Comunicar o parceiro

Envie as submissões duplicadas que estão no relatório, coluna `submissoes_duplicadas`. As do ticket:

| Nota | Nossa submissão (canônica) | Duplicada (desconsiderar) |
|---|---|---|
| 5521 | `sub_2896a0b471475fe1` | `sub_54815aee26c67270` |
| 5523 | `sub_f168fd2b30320ac8` | `sub_55780e3352849aa7` |

### 6. Rollback

- **Do backfill:** o CSV do passo 3 tem `status_atual` e `submissao_atual` de cada nota alterada, então dá para reverter com um `UPDATE` por nota.
- **Do deploy:** o código antigo volta a ler `available_amount_cents`. O passo 3 deixa esse contador certo, mas o código antigo volta a somar errado a partir dos próximos webhooks.

## Ajustes recomendados no `02-backfill.ts`

O ensaio mostrou que nenhum destes bloqueia a execução se a ordem acima for seguida.

1. **A `Idempotency-Key` do `--resubmit` é diferente da do código novo.** Na linha 284 está `sup-4821:${accessKey}`; o `invoice-consumer` usa `accessKey`. Se o backfill e o worker do outbox enviarem a mesma nota, o parceiro cria **duas** submissões. O mais simples é não usar `--resubmit`, porque o outbox já reenvia. Se quiser manter a opção, troque por `idempotencyKey: invoice.accessKey`.
2. **`updateInvoice` não grava `status_event_at`.** Não causa erro, porque o ciclo de vida já impede regressão. Para a ordenação ficar completa, adicione `status_event_at = GREATEST(status_event_at, $5::timestamptz)` (usando o `decidedAt`).
3. **`reconcileTotals` corrige um contador que a tela não lê mais.** Vale manter enquanto existir a possibilidade de rollback. Retire quando a coluna for removida.
4. **`APROVACAO_DUPLICADA` depois do deploy:** o script e o SQL contam todas as entregas do log, inclusive as que a correção já ignorou. Uma opção `--until=<data do deploy>` (filtrando `received_at`) eliminaria o falso positivo. Até lá, ignore as linhas que têm só essa marca e ação `NENHUMA`.
