-- Which Bull agreement contract a task's escrow lives on. Bull moved to a new contract on
-- 2026-12-01; agreements stay where they were created, so release and refund must go there.
ALTER TABLE tasks ADD COLUMN agreement_contract TEXT;
UPDATE tasks SET agreement_contract = '0x7AB58fAAe65eFCF0037635382cAA546EaC233DA6' WHERE agreement_id IS NOT NULL;
