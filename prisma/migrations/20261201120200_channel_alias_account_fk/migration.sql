-- B140: crm_channel_aliases.account_id gets a foreign key to crm_social_accounts, so an alias can no longer
-- point at a deleted account (ON DELETE SET NULL clears it instead).
-- NOT VALID: existing rows are not checked, so a dangling id already in the table can't fail this migration;
-- new and updated rows are checked. Clear dangling ids and run VALIDATE CONSTRAINT afterwards (see deploy notes).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'crm_channel_aliases_account_id_fkey'
  ) THEN
    ALTER TABLE "crm_channel_aliases"
      ADD CONSTRAINT "crm_channel_aliases_account_id_fkey"
      FOREIGN KEY ("account_id") REFERENCES "crm_social_accounts"("id")
      ON DELETE SET NULL ON UPDATE CASCADE
      NOT VALID;
  END IF;
END $$;
