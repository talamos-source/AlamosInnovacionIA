/**
 * Colabora · reabrir desde el CRM un anuncio cerrado (por su autor o retirado por
 * Álamos Innovación) o rechazado.
 *
 *  · Cerrado → vuelve la última versión aprobada ('publicado'); si nunca se publicó,
 *    vuelve a revisión (si tenía avisos) o a borrador.
 *  · Rechazado → deshace el rechazo: si había una versión aprobada, vuelve a publicarse
 *    y la edición rechazada queda otra vez pendiente de revisión; si no, vuelve a revisión.
 *  · Las solicitudes que caducaron justo al cerrar o rechazar vuelven a estar pendientes
 *    (solo si el anuncio vuelve a admitir solicitudes).
 *
 * La web tiene su propia versión para el autor (app/api/colabora/me/listings/[id]).
 */

export type ReopenRow = {
  state: string
  has_public_version: boolean
  review_flags: string[] | null
  review_pending: boolean
  closed_at: Date | string | null
  updated_at: Date | string | null
  accept_until: Date | string | null
  call_close_date: string | null
}

export type ReopenPlan = {
  next: 'publicado' | 'pendiente' | 'borrador'
  reviewPending: boolean
  /** Momento del cierre o del rechazo: las solicitudes que caducaron entonces se recuperan */
  anchor: string | null
  restore: boolean
  acceptUntilPast: boolean
  callClosed: boolean
}

const DAY_MS = 86_400_000

const time = (v: Date | string | null | undefined): number => {
  if (v == null || v === '') return NaN
  return v instanceof Date ? v.getTime() : Date.parse(String(v))
}

/** Qué pasa al reabrir (null si el anuncio no está cerrado ni rechazado). */
export function reopenPlan(l: ReopenRow, now = Date.now()): ReopenPlan | null {
  if (l.state !== 'cerrado' && l.state !== 'rechazado') return null
  const rejected = l.state === 'rechazado'
  const hasFlags = Array.isArray(l.review_flags) && l.review_flags.length > 0
  const next = l.has_public_version ? 'publicado' : rejected || hasFlags ? 'pendiente' : 'borrador'
  const reviewPending = rejected && l.has_public_version ? true : Boolean(l.review_pending)
  const anchorMs = time(rejected ? l.updated_at : l.closed_at)
  const untilMs = time(l.accept_until)
  const acceptUntilPast = Number.isFinite(untilMs) && untilMs <= now
  const closeMs = time(l.call_close_date)
  return {
    next,
    reviewPending,
    anchor: Number.isFinite(anchorMs) ? new Date(anchorMs).toISOString() : null,
    restore: next === 'publicado' && !acceptUntilPast && Number.isFinite(anchorMs),
    acceptUntilPast,
    // Mismo margen que la web (un día tras la fecha de cierre)
    callClosed: Number.isFinite(closeMs) && closeMs < now - DAY_MS,
  }
}

/** Lee y bloquea el anuncio (dentro de la transacción). */
export const REOPEN_READ_SQL = `SELECT state, published_snapshot IS NOT NULL AS has_public_version, review_flags, review_pending,
         closed_at, updated_at, accept_until, call_close_date
    FROM colabora.listings WHERE id = $1::uuid FOR UPDATE`

/** $1 id · $2 estado nuevo · $3 edición pendiente de revisión */
export const REOPEN_UPDATE_SQL = `UPDATE colabora.listings
     SET state = $2, review_pending = $3, close_reason = NULL, closed_at = NULL,
         admin_message = NULL, admin_message_at = NULL, updated_at = now()
   WHERE id = $1::uuid AND state IN ('cerrado', 'rechazado')`

/**
 * $1 anuncio · $2 momento del cierre o rechazo. Solo las que caducaron entonces, una por
 * persona, sin chocar con otra activa, de cuentas activas y sin bloqueos entre las partes.
 */
export const RESTORE_REQUESTS_SQL = `UPDATE colabora.contact_requests SET status = 'pendiente', updated_at = now()
   WHERE id IN (
     SELECT DISTINCT ON (c.requester_id) c.id
       FROM colabora.contact_requests c
       JOIN colabora.accounts ra ON ra.id = c.requester_id AND ra.status = 'active'
      WHERE c.listing_id = $1::uuid AND c.status = 'caducada'
        AND c.updated_at BETWEEN $2::timestamptz - interval '5 seconds' AND $2::timestamptz + interval '2 minutes'
        AND NOT EXISTS (
          SELECT 1 FROM colabora.contact_requests x
           WHERE x.listing_id = c.listing_id AND x.requester_id = c.requester_id AND x.status IN ('pendiente', 'aceptada'))
        AND NOT EXISTS (
          SELECT 1 FROM colabora.blocks b
           WHERE (b.blocker_id = c.owner_id AND b.blocked_id = c.requester_id) OR (b.blocker_id = c.requester_id AND b.blocked_id = c.owner_id))
      ORDER BY c.requester_id, c.created_at DESC)`
