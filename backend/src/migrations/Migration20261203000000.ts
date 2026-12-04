import { Migration } from '@mikro-orm/migrations';

export class Migration20261203000000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      DROP INDEX IF EXISTS wt_one_reversal_per_reference_kind;

      CREATE UNIQUE INDEX wt_one_reversal_per_reference
        ON wager_transactions (reference_transaction_id)
        WHERE kind IN ('REFUND', 'ROLLBACK')
          AND status = 'PROCESSED';
    `);
  }

  override async down(): Promise<void> {
    this.addSql(`
      DROP INDEX IF EXISTS wt_one_reversal_per_reference;

      CREATE UNIQUE INDEX wt_one_reversal_per_reference_kind
        ON wager_transactions (reference_transaction_id, kind)
        WHERE kind IN ('REFUND', 'ROLLBACK')
          AND status = 'PROCESSED';
    `);
  }
}
