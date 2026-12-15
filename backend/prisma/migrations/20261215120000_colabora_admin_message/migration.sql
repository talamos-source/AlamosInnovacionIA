-- Colabora: mensaje de Álamos Innovación al autor al rechazar o retirar un anuncio
-- (lo ve en «Mis anuncios» y le llega por correo). Idempotente.
ALTER TABLE colabora.listings ADD COLUMN IF NOT EXISTS admin_message text;
ALTER TABLE colabora.listings ADD COLUMN IF NOT EXISTS admin_message_at timestamptz;
