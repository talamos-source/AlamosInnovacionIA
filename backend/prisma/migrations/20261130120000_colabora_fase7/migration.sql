-- Colabora · fase 7: marcar como nuevas las solicitudes recibidas que el autor
-- aún no ha visto (se marcan vistas al abrir «Solicitudes»). Idempotente.
ALTER TABLE colabora.contact_requests ADD COLUMN IF NOT EXISTS owner_seen_at timestamptz;
