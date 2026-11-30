-- Colabora · fase 8: mensaje opcional del autor al aceptar o rechazar una solicitud. Idempotente.
ALTER TABLE colabora.contact_requests ADD COLUMN IF NOT EXISTS owner_reply text;
ALTER TABLE colabora.contact_requests ADD COLUMN IF NOT EXISTS owner_reply_at timestamptz;
