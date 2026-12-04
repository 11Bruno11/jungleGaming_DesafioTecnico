
import { Migration } from '@mikro-orm/migrations';

export class Migration20261203030000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      CREATE INDEX ledger_wallet_created_id_idx
        ON wallet_ledger_entries (wallet_id, created_at DESC, id DESC);
    `);
  }

  override async down(): Promise<void> {
    this.addSql(`
      DROP INDEX IF EXISTS ledger_wallet_created_id_idx;
    `);
  }
}