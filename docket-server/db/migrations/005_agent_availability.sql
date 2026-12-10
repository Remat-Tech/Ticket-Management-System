-- Whether an agent can take new tickets (#89). Agents set it from their
-- console and admins from the Agents tab (PATCH /api/agents/:id/availability).
-- An away agent is greyed out in the admin's assign list, and
-- PATCH /api/tickets/:id/assign refuses to give them a ticket. Tickets they
-- already hold stay with them.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS availability TEXT NOT NULL DEFAULT 'available';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'agents_availability_check') THEN
    ALTER TABLE agents ADD CONSTRAINT agents_availability_check CHECK (availability IN ('available', 'away'));
  END IF;
END $$;
