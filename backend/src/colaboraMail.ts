/* ============================================================
   Colabora · correo al autor cuando Álamos Innovación rechaza o
   retira su anuncio desde el CRM (con el mensaje que se escribió).
   Mismo aspecto que los correos de la web (lib/colabora/email.js).
   ============================================================ */

import type { Mail } from './mailer.js'

export type ModerationKind = 'reject' | 'retire'

/** Motivos predefinidos al rechazar o retirar (el texto lo escribe/edita quien revisa). */
export const MODERATION_REASONS = ['es_oferta', 'es_demanda', 'datos_identificativos', 'convocatoria', 'otro'] as const
export type ModerationReason = (typeof MODERATION_REASONS)[number]

export const validModerationReason = (r: unknown): ModerationReason =>
  (MODERATION_REASONS as readonly string[]).includes(String(r)) ? (r as ModerationReason) : 'otro'

/** Mensaje al autor: texto plano, sin espacios sobrantes, máx. 1.500 caracteres (null si vacío). */
export const cleanAdminMessage = (m: unknown): string | null => {
  if (typeof m !== 'string') return null
  const s = m.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 1500)
  return s || null
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))

export const COLABORA_FROM_NAME = 'Colabora · Álamos Innovación'

export const moderationMail = (opts: {
  to: string
  lang?: string | null
  kind: ModerationKind
  title: string
  callTitle?: string | null
  message: string
}): Mail => {
  const en = opts.lang === 'en'
  const title = escapeHtml(opts.title || (en ? 'your post' : 'tu anuncio'))
  const call = opts.callTitle ? escapeHtml(opts.callTitle) : ''
  const link = `https://www.alamosinnovacion.com/${en ? 'en' : 'es'}/colabora/mis-anuncios`
  const reject = opts.kind === 'reject'
  const subject = en
    ? reject ? 'Your Colabora post has not been published' : 'Your Colabora post has been withdrawn'
    : reject ? 'Tu anuncio de Colabora no se ha publicado' : 'Hemos retirado tu anuncio de Colabora'
  const lead = en
    ? `We have reviewed your post «${title}»${call ? ` for ${call}` : ''} and ${reject ? 'have not published it' : 'have withdrawn it from Colabora'}.`
    : `Hemos revisado tu anuncio «${title}»${call ? ` para ${call}` : ''} y ${reject ? 'no lo hemos publicado' : 'lo hemos retirado de Colabora'}.`
  const reasonLabel = en ? 'Why' : 'Motivo'
  const message = escapeHtml(opts.message).replace(/\n/g, '<br>')
  const cta = en ? 'See my posts' : 'Ver mis anuncios'
  const after = en
    ? 'You can post a new one taking it into account. If you have any questions, reply to this email.'
    : 'Puedes publicar un anuncio nuevo teniéndolo en cuenta. Si tienes dudas, responde a este correo.'
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.55;color:#1a1325;max-width:560px">
    <p>${en ? 'Hello,' : 'Hola:'}</p>
    <p>${lead}</p>
    <div style="margin:18px 0;padding:14px 16px;border-left:3px solid #5C358F;background:#F6F2FA">
      <p style="margin:0 0 6px;font-weight:600">${reasonLabel}</p>
      <p style="margin:0">${message}</p>
    </div>
    <p>${after}</p>
    <p style="margin:28px 0"><a href="${link}" style="background:#5C358F;color:#FCF7ED;padding:14px 24px;border-radius:6px;text-decoration:none;font-weight:600">${cta}</a></p>
    <p style="color:#6b6475;font-size:13px">Álamos Innovación · alamosinnovacion.com</p>
  </div>`
  const text = [
    en ? 'Hello,' : 'Hola:',
    '',
    lead.replace(/&[a-z#0-9]+;/g, (e) => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" }[e] || e)),
    '',
    `${reasonLabel}: ${opts.message}`,
    '',
    after,
    link,
  ].join('\n')
  return { to: opts.to, subject, html, text, fromName: COLABORA_FROM_NAME }
}
