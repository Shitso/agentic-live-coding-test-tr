import pg from 'pg';

const DATE_OID = 1082;
const INT8_OID = 20;

// date fica como 'YYYY-MM-DD' e bigint (centavos) vira number
pg.types.setTypeParser(DATE_OID, (value) => value);
pg.types.setTypeParser(INT8_OID, Number);

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 });

export type DbClient = pg.PoolClient;

// Executa fn numa transação: COMMIT se terminar, ROLLBACK se lançar erro.
export async function withTransaction<T>(fn: (client: DbClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
