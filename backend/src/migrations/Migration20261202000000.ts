import { Migration } from '@mikro-orm/migrations';

export class Migration20261202000000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`
      CREATE TABLE wallets (
        id uuid PRIMARY KEY,
        player_id uuid NOT NULL,
        currency char(3) NOT NULL,
        balance numeric(19,2) NOT NULL,
        version integer NOT NULL DEFAULT 1,
        created_at timestamptz NOT NULL,
        updated_at timestamptz NOT NULL,
        CONSTRAINT wallets_player_currency_uq UNIQUE (player_id, currency),
        CONSTRAINT wallets_balance_non_negative CHECK (balance >= 0)
      );

      CREATE TABLE wager_transactions (
        id uuid PRIMARY KEY,
        provider_id text NOT NULL,
        external_transaction_id text NOT NULL,
        idempotency_key text NOT NULL,
        payload_hash text NOT NULL,
        wallet_id uuid NOT NULL REFERENCES wallets(id),
        player_id uuid NOT NULL,
        round_id text NOT NULL,
        game_id text NOT NULL,
        kind text NOT NULL CHECK (kind IN ('OPENING','BET','WIN','LOSS','REFUND','ROLLBACK')),
        amount numeric(19,2) NOT NULL CHECK (amount > 0),
        currency char(3) NOT NULL,
        reference_external_transaction_id text,
        reference_transaction_id uuid REFERENCES wager_transactions(id),
        status text NOT NULL CHECK (status IN ('PENDING','PENDING_REFERENCE','PROCESSED','REJECTED','FAILED')),
        failure_code text,
        observed_balance numeric(19,2),
        attempts integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz,
        created_at timestamptz NOT NULL,
        processed_at timestamptz,
        CONSTRAINT wt_idempotency_uq UNIQUE (idempotency_key),
        CONSTRAINT wt_provider_external_uq UNIQUE (provider_id, external_transaction_id),
        CONSTRAINT wt_reference_required CHECK (
          kind NOT IN ('REFUND','ROLLBACK') OR reference_external_transaction_id IS NOT NULL
        ),
        CONSTRAINT wt_failure_code_required CHECK (
          status NOT IN ('REJECTED','FAILED') OR failure_code IS NOT NULL
        )
      );

      -- Uma reversão por referência (interpretação documentada da regra 4).
      CREATE UNIQUE INDEX wt_one_reversal_per_reference
        ON wager_transactions (reference_transaction_id)
        WHERE kind IN ('REFUND','ROLLBACK') AND status = 'PROCESSED';

      CREATE INDEX wt_pending_reference_idx
        ON wager_transactions (next_attempt_at)
        WHERE status = 'PENDING_REFERENCE';

      -- Transação terminal não pode mudar de estado, nem por UPDATE direto no banco.
      CREATE FUNCTION wt_block_terminal_update() RETURNS trigger AS $$
      BEGIN
        IF OLD.status IN ('PROCESSED','REJECTED','FAILED') THEN
          RAISE EXCEPTION 'transação terminal é imutável';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql;

      CREATE TRIGGER wt_terminal_guard
        BEFORE UPDATE ON wager_transactions
        FOR EACH ROW EXECUTE FUNCTION wt_block_terminal_update();

      CREATE TABLE wallet_ledger_entries (
        id uuid PRIMARY KEY,
        wallet_id uuid NOT NULL REFERENCES wallets(id),
        transaction_id uuid NOT NULL REFERENCES wager_transactions(id),
        direction text NOT NULL CHECK (direction IN ('DEBIT','CREDIT')),
        amount numeric(19,2) NOT NULL CHECK (amount > 0),
        currency char(3) NOT NULL,
        balance_before numeric(19,2) NOT NULL CHECK (balance_before >= 0),
        balance_after numeric(19,2) NOT NULL CHECK (balance_after >= 0),
        created_at timestamptz NOT NULL,
        CONSTRAINT ledger_one_entry_per_tx_wallet UNIQUE (transaction_id, wallet_id),
        CONSTRAINT ledger_arithmetic CHECK (
          (direction = 'DEBIT'  AND balance_after = balance_before - amount) OR
          (direction = 'CREDIT' AND balance_after = balance_before + amount)
        )
      );

      CREATE INDEX ledger_wallet_idx ON wallet_ledger_entries (wallet_id, id);

      -- Ledger é append-only: nenhum UPDATE ou DELETE.
      CREATE FUNCTION ledger_block_mutation() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'wallet_ledger_entries é imutável';
      END $$ LANGUAGE plpgsql;

      CREATE TRIGGER ledger_immutable
        BEFORE UPDATE OR DELETE ON wallet_ledger_entries
        FOR EACH ROW EXECUTE FUNCTION ledger_block_mutation();

      CREATE TABLE inbox_messages (
        consumer_name text NOT NULL,
        message_id text NOT NULL,
        payload_hash text NOT NULL,
        received_at timestamptz NOT NULL,
        processed_at timestamptz,
        PRIMARY KEY (consumer_name, message_id)
      );

      CREATE TABLE outbox_messages (
        id uuid PRIMARY KEY,
        aggregate_id uuid NOT NULL,
        event_type text NOT NULL,
        payload jsonb NOT NULL,
        occurred_at timestamptz NOT NULL,
        attempts integer NOT NULL DEFAULT 0,
        next_attempt_at timestamptz,
        published_at timestamptz
      );

      CREATE INDEX outbox_pending_idx
        ON outbox_messages (occurred_at)
        WHERE published_at IS NULL;
    `);
  }

  override async down(): Promise<void> {
    this.addSql(`
      DROP TABLE IF EXISTS outbox_messages;
      DROP TABLE IF EXISTS inbox_messages;
      DROP TABLE IF EXISTS wallet_ledger_entries;
      DROP FUNCTION IF EXISTS ledger_block_mutation();
      DROP TABLE IF EXISTS wager_transactions;
      DROP FUNCTION IF EXISTS wt_block_terminal_update();
      DROP TABLE IF EXISTS wallets;
    `);
  }
}