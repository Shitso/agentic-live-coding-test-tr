import { pool } from '@receivables/db';

export type AnticipationSummary = {
  availableAmountCents: number;
  availableCount: number;
};

// Soma direto das notas aprovadas, a mesma fonte da lista da tela. O total que era mantido à parte
// (somado a cada webhook de aprovação) divergia com webhook repetido ou fora de ordem.
// Não custa mais que antes: a contagem já lia essas mesmas linhas.
// companies.available_amount_cents deixou de ser usada (remover depois do deploy).
export async function getAnticipationSummary(taxId: string): Promise<AnticipationSummary | undefined> {
  const { rows } = await pool.query<AnticipationSummary>(
    `SELECT COALESCE(sum(i.amount_cents), 0)::bigint AS "availableAmountCents",
            count(i.id)::int                         AS "availableCount"
       FROM companies c
       LEFT JOIN invoices i ON i.issuer_tax_id = c.tax_id AND i.status = 'APPROVED'
      WHERE c.tax_id = $1
      GROUP BY c.tax_id`,
    [taxId],
  );
  return rows[0];
}
