/* ============================================================
   Correo saliente del CRM (restablecer contraseña)
   ------------------------------------------------------------
   1) Brevo, la misma cuenta que usa la web (Colabora y el
      formulario de contacto): basta con BREVO_API_KEY.
   2) Si no hay clave de Brevo, o falla, Gmail API con GMAIL_*
      (lo de siempre).
   Motivo (dic. 2026): Google dejó de aceptar el token de Gmail
   (invalid_grant). Esos tokens caducan o se revocan solos (meses
   sin uso, cambio de contraseña de la cuenta…) y el correo de
   «Forgot password» dejaba de salir sin avisar.
   ============================================================ */

/** fromName: nombre del remitente (p. ej. «Colabora · Álamos Innovación»); la dirección es siempre la misma. */
export type Mail = { to: string; subject: string; html: string; text: string; fromName?: string }

export type MailConfig = {
  brevo?: { apiKey: string; senderEmail: string; senderName: string }
  gmail?: { clientId: string; clientSecret: string; refreshToken: string; sender: string; redirectUri: string }
}

export const mailConfigFromEnv = (env: NodeJS.ProcessEnv = process.env): MailConfig => {
  const cfg: MailConfig = {}
  if (env.BREVO_API_KEY) {
    cfg.brevo = {
      apiKey: env.BREVO_API_KEY,
      senderEmail: env.MAIL_FROM_EMAIL || 'contacto@alamosinnovacion.com',
      senderName: env.MAIL_FROM_NAME || 'Álamos Innovación',
    }
  }
  if (env.GMAIL_CLIENT_ID && env.GMAIL_CLIENT_SECRET && env.GMAIL_REFRESH_TOKEN && env.GMAIL_SENDER) {
    cfg.gmail = {
      clientId: env.GMAIL_CLIENT_ID,
      clientSecret: env.GMAIL_CLIENT_SECRET,
      refreshToken: env.GMAIL_REFRESH_TOKEN,
      sender: env.GMAIL_SENDER,
      redirectUri: env.GMAIL_REDIRECT_URI || 'https://developers.google.com/oauthplayground',
    }
  }
  return cfg
}

const errorText = (err: unknown): string => {
  const e = err as { message?: string; response?: { data?: { error?: string; error_description?: string } } }
  const data = e?.response?.data
  if (data?.error) return `${data.error}${data.error_description ? ` (${data.error_description})` : ''}`
  return (e?.message || String(err)).slice(0, 300)
}

export const sendViaBrevo = async (cfg: NonNullable<MailConfig['brevo']>, mail: Mail, doFetch: typeof fetch = fetch) => {
  const res = await doFetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'api-key': cfg.apiKey },
    body: JSON.stringify({
      sender: { name: mail.fromName || cfg.senderName, email: cfg.senderEmail },
      to: [{ email: mail.to }],
      subject: mail.subject,
      htmlContent: mail.html,
      textContent: mail.text,
    }),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Brevo ${res.status}: ${body.slice(0, 200)}`)
  }
}

/**
 * Brevo desactiva una clave que lleva 90 días sin ninguna llamada correcta. Consulta ligera
 * (una plantilla de correo transaccional): vale con el permiso «Transactional email».
 * null = no hay clave de Brevo configurada.
 */
export const brevoKeepAlive = async (
  cfg: MailConfig = mailConfigFromEnv(),
  doFetch: typeof fetch = fetch,
): Promise<{ ok: boolean; status: number } | null> => {
  if (!cfg.brevo) return null
  try {
    const res = await doFetch('https://api.brevo.com/v3/smtp/templates?limit=1&offset=0', {
      headers: { Accept: 'application/json', 'api-key': cfg.brevo.apiKey },
    })
    return { ok: res.ok, status: res.status }
  } catch {
    return { ok: false, status: 0 }
  }
}

/** Asunto con tildes u otros caracteres: codificado para la cabecera (RFC 2047). */
const encodeHeader = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`)

export const gmailRawMessage = (sender: string, mail: Mail): string => {
  const message = [
    `From: ${sender}`,
    `To: ${mail.to}`,
    `Subject: ${encodeHeader(mail.subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/html; charset="UTF-8"',
    '',
    mail.html,
  ].join('\n')
  return Buffer.from(message).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export const sendViaGmail = async (cfg: NonNullable<MailConfig['gmail']>, mail: Mail) => {
  // googleapis pesa mucho (carga cientos de APIs): solo se importa cuando hace falta
  const { google } = await import('googleapis')
  const oAuth2Client = new google.auth.OAuth2(cfg.clientId, cfg.clientSecret, cfg.redirectUri)
  oAuth2Client.setCredentials({ refresh_token: cfg.refreshToken })
  const gmail = google.gmail({ version: 'v1', auth: oAuth2Client })
  await gmail.users.messages.send({ userId: 'me', requestBody: { raw: gmailRawMessage(cfg.sender, mail) } })
}

export type Senders = {
  brevo: (cfg: NonNullable<MailConfig['brevo']>, mail: Mail) => Promise<void>
  gmail: (cfg: NonNullable<MailConfig['gmail']>, mail: Mail) => Promise<void>
}

/** Envía por Brevo y, si no se puede, por Gmail. Devuelve el proveedor usado. */
export const sendMail = async (
  mail: Mail,
  cfg: MailConfig = mailConfigFromEnv(),
  senders: Senders = { brevo: sendViaBrevo, gmail: sendViaGmail },
): Promise<'brevo' | 'gmail'> => {
  const failures: string[] = []
  if (cfg.brevo) {
    try {
      await senders.brevo(cfg.brevo, mail)
      return 'brevo'
    } catch (err) {
      failures.push(`Brevo: ${errorText(err)}`)
    }
  }
  if (cfg.gmail) {
    try {
      await senders.gmail(cfg.gmail, mail)
      return 'gmail'
    } catch (err) {
      failures.push(`Gmail: ${errorText(err)}`)
    }
  }
  if (failures.length === 0) throw new Error('No email provider configured (set BREVO_API_KEY or GMAIL_*).')
  throw new Error(failures.join(' | '))
}

/**
 * Qué hacer según el error (se enseña en Admin → Email). El texto del error viene de
 * sendMail: «Brevo: …» si se intentó Brevo, «Gmail: …» si se intentó Gmail.
 */
export const mailErrorHint = (error: string): string | undefined => {
  const brevoTried = /Brevo:/.test(error)
  if (/No email provider configured/.test(error)) {
    return 'No email service is set up on the server: add BREVO_API_KEY in Render → Environment.'
  }
  if (/unrecogni[sz]ed IP/i.test(error)) {
    return 'Brevo blocked the server\'s IP address. In Brevo, open Security → Authorised IPs and authorise it, or turn that restriction off.'
  }
  if (brevoTried && /Brevo 401/.test(error)) {
    return 'Brevo did not accept the key. In Render, BREVO_API_KEY must be a Brevo API key (it starts with xkeysib-), not an SMTP key (xsmtpsib-).'
  }
  if (brevoTried && /sender/i.test(error)) {
    return 'Brevo did not accept the sender contacto@alamosinnovacion.com: check it is validated in Brevo (Senders & domains).'
  }
  if (brevoTried && /Brevo 40[23]/.test(error)) {
    return 'Brevo refused to send the email: check the Brevo account (plan, transactional emails enabled).'
  }
  if (!brevoTried && /invalid_grant/.test(error)) {
    return 'BREVO_API_KEY is not set on the server, and the Gmail backup permission has expired: add BREVO_API_KEY in Render → Environment.'
  }
  return undefined
}

/**
 * Adónde lleva el enlace del correo de contraseña. El CRM está en privado.alamosinnovacion.com
 * (APP_BASE_URL apuntaba a www…/private, la web antigua, y el enlace daba 404). Se usa el origen
 * de la petición solo si es el propio CRM: nunca uno cualquiera, para que nadie pueda pedir un
 * correo con un enlace (y su token) hacia otra web.
 */
export const CRM_URL = 'https://privado.alamosinnovacion.com'
const CRM_ORIGINS = new Set([CRM_URL, 'http://localhost:5173', 'http://localhost:5174'])

export const resetLinkBase = (origin?: string | string[]): string => {
  const value = (Array.isArray(origin) ? origin[0] : origin || '').trim().replace(/\/+$/, '').toLowerCase()
  return CRM_ORIGINS.has(value) ? value : CRM_URL
}

/** Correo de prueba (Admin → Email → Send test email). */
export const testMail = (to: string): Mail => ({
  to,
  subject: 'Test email · Álamos Innovación CRM',
  text: 'This is a test email from the Álamos Innovación CRM. If you received it, password reset emails work.',
  html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.55;color:#1a1325;max-width:560px">
    <p>Hello,</p>
    <p>This is a test email from the Álamos Innovación CRM. If you received it, password reset emails work.</p>
  </div>`,
})

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))

export const passwordResetMail = (to: string, resetLink: string, minutes: number): Mail => {
  const link = escapeHtml(resetLink)
  return {
    to,
    subject: 'Reset your password · Álamos Innovación CRM',
    text: `Hello,\n\nUse this link to reset your password (valid for ${minutes} minutes):\n${resetLink}\n\nIf you did not request this, ignore this email.`,
    html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.55;color:#1a1325;max-width:560px">
    <p>Hello,</p>
    <p>Use this button to reset your password for the Álamos Innovación CRM. The link is valid for ${minutes} minutes.</p>
    <p style="margin:28px 0"><a href="${link}" style="background:#5C358F;color:#FCF7ED;padding:14px 24px;border-radius:6px;text-decoration:none;font-weight:600">Reset password</a></p>
    <p style="color:#6b6475;font-size:13px">If the button does not work, copy this link into your browser:<br><a href="${link}" style="color:#5C358F;word-break:break-all">${link}</a></p>
    <p style="color:#6b6475;font-size:13px">If you did not request this, ignore this email: your password stays the same.</p>
  </div>`,
  }
}
