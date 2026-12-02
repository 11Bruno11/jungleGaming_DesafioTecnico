import { Migration } from '@mikro-orm/migrations';

export class Migration20261202010000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      DROP INDEX IF EXISTS wt_one_reversal_per_reference;

      CREATE UNIQUE INDEX wt_one_reversal_per_reference_kind
        ON wager_transactions (reference_transaction_id, kind)
        WHERE kind IN ('REFUND','ROLLBACK')
          AND status = 'PROCESSED';
    `);
  }

  override async down(): Promise<void> {
    this.addSql(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT reference_transaction_id
          FROM wager_transactions
          WHERE reference_transaction_id IS NOT NULL
            AND kind IN ('REFUND', 'ROLLBACK')
            AND status = 'PROCESSED'
          GROUP BY reference_transaction_id
          HAVING COUNT(DISTINCT kind) > 1
        ) THEN
          RAISE EXCEPTION
            'Não é possível reverter: existem referências com REFUND e ROLLBACK processados.';
        END IF;
      END $$;

      DROP INDEX IF EXISTS wt_one_reversal_per_reference_kind;

      CREATE UNIQUE INDEX wt_one_reversal_per_reference
        ON wager_transactions (reference_transaction_id)
        WHERE kind IN ('REFUND','ROLLBACK')
          AND status = 'PROCESSED';
    `);
  }
}
