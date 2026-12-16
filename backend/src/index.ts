// Build: 2026-06-11T15:55Z — redeploy trigger
import express from 'express'
import cors from 'cors'
import dotenv from 'dotenv'
import { getEvergreenAsNormalizedList } from './evergreenCalls.js'
import { loadAllFichas, buildFichaPromptBlock, getFichasIndex } from './agentFichasLoader.js'
import bcrypt from 'bcryptjs'
import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import { PrismaClient } from '@prisma/client'
import Anthropic from '@anthropic-ai/sdk'
// Solo el parser: el paquete completo carga "undici" y sustituye el cliente HTTP de
// Node para todos los fetch; esa versión tumba el proceso en Node 26 con respuestas
// grandes (sync de la UE, nov. 2026: AssertionError en client-h1 → reinicio).
import * as cheerio from 'cheerio/slim'
import { LinkError, readCallFromUrl, type AiCall } from './callFromUrl.js'
import { brevoKeepAlive, mailErrorHint, passwordResetMail, resetLinkBase, sendMail, testMail } from './mailer.js'
import { cleanAdminMessage, moderationMail, validModerationReason } from './colaboraMail.js'
import { REOPEN_READ_SQL, REOPEN_UPDATE_SQL, RESTORE_REQUESTS_SQL, reopenPlan, type ReopenRow } from './colaboraReopen.js'

dotenv.config()

const app = express()
const prisma = new PrismaClient()

// CORS explícito — lista de orígenes permitidos. Antes era '*' pero
// algunos proxies (Cloudflare/Vercel) lo eliminan o causan conflictos
// cuando se combina con credentials/preflight.
const ALLOWED_ORIGINS = [
  'https://privado.alamosinnovacion.com',
  'https://www.alamosinnovacion.com',
  'https://alamosinnovacion.com',
  'http://localhost:5173',  // dev
  'http://localhost:5174',  // dev alt
  'http://localhost:3000',  // dev alt
]
const corsOptions: cors.CorsOptions = {
  origin: (origin, callback) => {
    // Permite requests sin origin (mobile, curl) y los de la lista
    if (!origin) return callback(null, true)
    if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true)
    // Permite cualquier subdominio de Vercel preview
    if (/^https:\/\/.*\.vercel\.app$/.test(origin)) return callback(null, true)
    // Permite cualquier subdominio de alamosinnovacion.com
    if (/^https:\/\/.*\.alamosinnovacion\.com$/.test(origin)) return callback(null, true)
    console.warn('[CORS] blocked origin:', origin)
    return callback(new Error(`Origin ${origin} not allowed`))
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-admin-key'],
  exposedHeaders: ['Content-Length', 'Content-Type'],
}
app.use(cors(corsOptions))
// Responde al preflight OPTIONS para CUALQUIER ruta
app.options('*', cors(corsOptions))

// Fallback CORS HARD — fuerza headers en TODAS las respuestas,
// incluso si algún proxy/CDN delante interceptó algo. Evita
// 'Vary: Origin' que pueden hacer cache problems.
app.use((req, res, next) => {
  const origin = req.headers.origin
  const isAllowed = origin && (
    ALLOWED_ORIGINS.includes(origin) ||
    /^https:\/\/.*\.alamosinnovacion\.com$/.test(origin) ||
    /^https:\/\/.*\.vercel\.app$/.test(origin)
  )
  if (isAllowed && origin) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Allow-Credentials', 'true')
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,PATCH,OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-key, Accept, Origin')
    res.setHeader('Access-Control-Max-Age', '600') // cache preflight 10 min en browser
    // Vary para que CDNs cacheen por origin
    res.setHeader('Vary', 'Origin')
  }
  // Responde al preflight inmediatamente sin pasar por otros middlewares
  if (req.method === 'OPTIONS') {
    return res.status(204).end()
  }
  next()
})
/* Registro de peticiones (sin cuerpos, tokens ni query string): método, ruta, estado, duración,
   tamaño y memoria del proceso. Las que llegan con un cuerpo grande se anotan también al empezar,
   para saber qué se estaba procesando si el proceso cae a mitad (p. ej. por memoria). */
const toMB = (n: number) => `${(n / 1048576).toFixed(1)}MB`
app.use((req, res, next) => {
  // /app-data/version se consulta cada 20 s por pestaña: no se anota para no llenar el registro
  if (req.method === 'OPTIONS' || req.path === '/health' || req.path === '/app-data/version') return next()
  const started = Date.now()
  const size = Number(req.headers['content-length'] || 0)
  if (size > 1048576) console.log(`[req>] ${req.method} ${req.path} ${toMB(size)} · rss ${toMB(process.memoryUsage.rss())}`)
  res.on('finish', () => {
    console.log(`[req] ${req.method} ${req.path} ${res.statusCode} ${Date.now() - started}ms${size ? ` · ${toMB(size)}` : ''} · rss ${toMB(process.memoryUsage.rss())}`)
  })
  res.on('close', () => {
    if (!res.writableFinished) console.log(`[req✗] ${req.method} ${req.path} cortada por el cliente tras ${Date.now() - started}ms`)
  })
  next()
})

// La copia completa del CRM (PUT /app-data, varios MB) NO se convierte en objetos: se guarda tal
// cual llega (ver la ruta). Convertirla y volver a serializarla multiplicaba la memoria y llegó a
// superar el límite de la instancia (reinicio por memoria, 1 dic. 2026).
const jsonBody = express.json({ limit: '25mb' })
app.use((req, res, next) =>
  (req.method === 'PUT' || req.method === 'PATCH') && req.path === '/app-data' ? next() : jsonBody(req, res, next))

const PORT = process.env.PORT || 4000
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret'
const ADMIN_SECRET = process.env.ADMIN_SECRET || ''
// APP_BASE_URL ya no se usa: el enlace de contraseña va siempre al CRM (resetLinkBase en mailer.ts)
const PASSWORD_RESET_EXP_MIN = Number(process.env.PASSWORD_RESET_EXP_MIN || '15')

// Email whitelist for Google OAuth login. Comma-separated list of allowed emails.
// If empty, falls back to existing User-table check (any registered user can log in).
// Example value in production: ALLOWED_GOOGLE_EMAILS=talamos@gmail.com
const ALLOWED_GOOGLE_EMAILS = (process.env.ALLOWED_GOOGLE_EMAILS || '')
  .split(',')
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean)

// Anthropic client (Claude) — para análisis de contexto de clientes
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || ''
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-4-6'
// Modelo más pequeño y rápido para el Roadmap (matching estructurado, no reasoning profundo).
// Reduce dramáticamente el tiempo de respuesta y evita timeouts intermedios.
const CLAUDE_MODEL_FAST = process.env.CLAUDE_MODEL_FAST || 'claude-haiku-4-5-20251001'
const anthropic = ANTHROPIC_API_KEY
  ? new Anthropic({
      apiKey: ANTHROPIC_API_KEY,
      timeout: 120 * 1000,   // 2 min máximo por petición (default es 10min, lo bajamos para fail fast)
      maxRetries: 0,          // Hacemos retries manualmente para tener control fino
    })
  : null

// Correo (restablecer contraseña): BREVO_API_KEY y/o GMAIL_* — se leen en mailer.ts

const signToken = (payload: { id: string; email: string; role: string }) =>
  jwt.sign(payload, JWT_SECRET, { expiresIn: '7d' })

/**
 * Acceso a datos y funciones internas del CRM: SOLO personal (Admin / Worker).
 * Antes bastaba con un token válido; ahora además se exige rol de personal, de
 * modo que ninguna otra cuenta (p. ej. rol Customer) lee clientes, proyectos o
 * facturación por la API. Colabora NO usa estos tokens: tiene su propio acceso
 * en la web y su propio usuario de base de datos.
 */
const STAFF_ROLES = new Set(['Admin', 'Worker'])

type AuthPayload = { id?: string; email?: string; role?: string }

const readAuth = (req: express.Request): AuthPayload | null => {
  const authHeader = req.headers.authorization
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined
  if (!token) return null
  try {
    const payload = jwt.verify(token, JWT_SECRET)
    return typeof payload === 'object' && payload ? (payload as AuthPayload) : null
  } catch {
    return null
  }
}

const requireAuth = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const payload = readAuth(req)
  if (!payload) return res.status(401).json({ error: 'Unauthorized.' })
  if (!payload.role || !STAFF_ROLES.has(payload.role)) {
    return res.status(403).json({ error: 'Forbidden.' })
  }
  return next()
}

const requireAdmin = (req: express.Request, res: express.Response, next: express.NextFunction) => {
  const payload = readAuth(req)
  if (!payload) return res.status(401).json({ error: 'Unauthorized.' })
  if (payload.role !== 'Admin') return res.status(403).json({ error: 'Forbidden.' })
  ;(req as express.Request & { auth?: AuthPayload }).auth = payload
  return next()
}

const createResetToken = () => {
  const raw = crypto.randomBytes(32).toString('hex')
  const hash = crypto.createHash('sha256').update(raw).digest('hex')
  return { raw, hash }
}

/**
 * Último resultado de envío de correo, guardado en AppData (id 'mail-status') para verlo
 * en Admin → Email aunque el registro de Render no esté disponible. Sin direcciones.
 */
const MAIL_STATUS_ID = 'mail-status'

type MailStatus = { ok: boolean; context: 'reset' | 'test' | 'colabora'; provider?: string; error?: string; hint?: string }

const recordMailStatus = async (status: MailStatus) => {
  try {
    const data = { ...status, at: new Date().toISOString() }
    await prisma.appData.upsert({
      where: { id: MAIL_STATUS_ID },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      create: { id: MAIL_STATUS_ID, data: data as any },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      update: { data: data as any },
    })
  } catch (err) {
    console.warn('mail-status not saved:', err)
  }
}

const mailErrorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 600)

/** Brevo (como la web) y, si no está o falla, Gmail: ver mailer.ts. */
const sendPasswordResetEmail = async (to: string, resetLink: string) => {
  try {
    const provider = await sendMail(passwordResetMail(to, resetLink, PASSWORD_RESET_EXP_MIN))
    console.log(`Password reset email sent via ${provider}`)
    await recordMailStatus({ ok: true, context: 'reset', provider })
  } catch (err) {
    const error = mailErrorMessage(err)
    await recordMailStatus({ ok: false, context: 'reset', error, hint: mailErrorHint(error) })
    throw err
  }
}

// Test público de CORS — devuelve los headers + origin sin auth.
// Para diagnosticar si CORS funciona / si hay cache de proxy.
app.get('/cors-test', (req, res) => {
  res.json({
    ok: true,
    origin: req.headers.origin || null,
    method: req.method,
    timestamp: new Date().toISOString(),
    note: 'Si ves esto desde el browser sin CORS error, CORS está OK.',
  })
})
app.post('/cors-test', (req, res) => {
  res.json({
    ok: true,
    origin: req.headers.origin || null,
    method: req.method,
    timestamp: new Date().toISOString(),
    bodyReceived: !!req.body,
  })
})

app.get('/health', (_req, res) => {
  res.json({ ok: true })
})

app.post('/auth/login', async (req, res) => {
  const { email, password } = req.body as { email?: string; password?: string }
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' })
  }

  const user = await prisma.user.findUnique({ where: { email: email.toLowerCase() } })
  if (!user || !user.passwordHash) {
    return res.status(401).json({ error: 'Invalid credentials.' })
  }

  const valid = await bcrypt.compare(password, user.passwordHash)
  if (!valid) {
    return res.status(401).json({ error: 'Invalid credentials.' })
  }

  const token = signToken({ id: user.id, email: user.email, role: user.role })
  res.json({ token, user: { id: user.id, email: user.email, role: user.role, name: user.name } })
})

app.post('/auth/google', async (req, res) => {
  const { email, name } = req.body as { email?: string; name?: string }
  if (!email) {
    return res.status(400).json({ error: 'Email is required.' })
  }

  const normalizedEmail = email.toLowerCase()

  // Email whitelist enforcement (defense in depth).
  // Only allow login if the email is explicitly whitelisted in ALLOWED_GOOGLE_EMAILS.
  if (ALLOWED_GOOGLE_EMAILS.length > 0 && !ALLOWED_GOOGLE_EMAILS.includes(normalizedEmail)) {
    return res.status(403).json({ error: 'Unauthorized email.' })
  }

  const user = await prisma.user.findUnique({ where: { email: normalizedEmail } })
  if (!user) {
    return res.status(403).json({ error: 'Unauthorized email.' })
  }

  const token = signToken({ id: user.id, email: user.email, role: user.role })
  res.json({ token, user: { id: user.id, email: user.email, role: user.role, name: name || user.name } })
})

app.post('/auth/forgot', async (req, res) => {
  const { email } = req.body as { email?: string }
  if (!email) {
    return res.status(400).json({ error: 'Email is required.' })
  }

  const normalizedEmail = email.toLowerCase()
  const user = await prisma.user.findUnique({ where: { email: normalizedEmail } })

  if (!user) {
    return res.json({ ok: true })
  }

  const { raw, hash } = createResetToken()
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_EXP_MIN * 60 * 1000)

  await prisma.passwordResetToken.deleteMany({ where: { userId: user.id } })
  await prisma.passwordResetToken.create({
    data: {
      userId: user.id,
      tokenHash: hash,
      expiresAt
    }
  })

  // El enlace abre el CRM (privado.alamosinnovacion.com), no la web: ver resetLinkBase en mailer.ts
  const baseUrl = resetLinkBase(req.headers.origin)
  const resetLink = `${baseUrl}/reset-password?token=${raw}&email=${encodeURIComponent(normalizedEmail)}`

  try {
    await sendPasswordResetEmail(normalizedEmail, resetLink)
    return res.json({ ok: true })
  } catch (error) {
    console.error('Failed to send reset email:', error)
    return res.status(500).json({ error: 'Failed to send reset email.' })
  }
})

/* Admin → Email: probar el envío de correo y ver el último resultado (con la pista de qué hacer) */
app.get('/admin/mail-status', requireAdmin, async (_req, res) => {
  try {
    const record = await prisma.appData.findUnique({ where: { id: MAIL_STATUS_ID } })
    res.set('Cache-Control', 'no-store')
    return res.json({ status: record?.data ?? null })
  } catch (err) {
    console.error('mail-status error:', err)
    return res.status(500).json({ error: 'Could not read the email status.' })
  }
})

app.post('/admin/test-email', requireAdmin, async (req, res) => {
  const to = (req as express.Request & { auth?: AuthPayload }).auth?.email
  if (!to) return res.status(400).json({ ok: false, error: 'Your session has no email address. Sign in again.' })
  try {
    const provider = await sendMail(testMail(to))
    await recordMailStatus({ ok: true, context: 'test', provider })
    return res.json({ ok: true, provider, to })
  } catch (err) {
    const error = mailErrorMessage(err)
    const hint = mailErrorHint(error)
    console.error('Test email failed:', error)
    await recordMailStatus({ ok: false, context: 'test', error, hint })
    return res.status(502).json({ ok: false, error, hint })
  }
})

app.post('/auth/reset', async (req, res) => {
  const { token, password } = req.body as { token?: string; password?: string }
  if (!token || !password) {
    return res.status(400).json({ error: 'Token and password are required.' })
  }

  const tokenHash = crypto.createHash('sha256').update(token).digest('hex')
  const record = await prisma.passwordResetToken.findUnique({
    where: { tokenHash }
  })

  if (!record || record.usedAt || record.expiresAt < new Date()) {
    return res.status(400).json({ error: 'Token is invalid or expired.' })
  }

  const passwordHash = await bcrypt.hash(password, 10)
  await prisma.user.update({
    where: { id: record.userId },
    data: { passwordHash }
  })
  await prisma.passwordResetToken.update({
    where: { tokenHash },
    data: { usedAt: new Date() }
  })

  return res.json({ ok: true })
})

app.post('/auth/register', async (req, res) => {
  const adminKey = req.headers['x-admin-key']
  const authHeader = req.headers.authorization
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined
  let isAdmin = false

  if (ADMIN_SECRET && adminKey === ADMIN_SECRET) {
    isAdmin = true
  }
  if (!isAdmin && token) {
    try {
      const payload = jwt.verify(token, JWT_SECRET) as { role?: string }
      if (payload?.role === 'Admin') {
        isAdmin = true
      }
    } catch {
      // ignore invalid token
    }
  }
  if (!isAdmin) {
    return res.status(403).json({ error: 'Forbidden.' })
  }

  const { email, password, name, role } = req.body as {
    email?: string
    password?: string
    name?: string
    role?: string
  }

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' })
  }

  const existing = await prisma.user.findUnique({ where: { email: email.toLowerCase() } })
  if (existing) {
    return res.status(409).json({ error: 'User already exists.' })
  }

  const passwordHash = await bcrypt.hash(password, 10)
  const user = await prisma.user.create({
    data: {
      email: email.toLowerCase(),
      name,
      role: role || 'Worker',
      passwordHash
    }
  })

  res.json({ id: user.id, email: user.email, role: user.role, name: user.name })
})

/* /app-data: copia completa de los datos del CRM (varios MB).
   Se lee y se guarda como texto JSON, sin convertirla en objetos ni volver a serializarla
   (la respuesta y la petición tienen el mismo formato que antes). */
app.get('/app-data', requireAuth, async (_req, res) => {
  try {
    const rows = await prisma.$queryRaw<Array<{ data: string | null; updatedAt: Date | null }>>`
      SELECT data::text AS data, "updatedAt" FROM "AppData" WHERE id = 'default'`
    const row = rows[0]
    const updatedAt = row?.updatedAt ? JSON.stringify(new Date(row.updatedAt).toISOString()) : 'null'
    res.type('application/json')
    return res.send(`{"data":${row?.data ?? 'null'},"updatedAt":${updatedAt}}`)
  } catch (error) {
    console.error('Failed to fetch app data:', error)
    return res.status(500).json({ error: 'Failed to fetch app data.' })
  }
})

/* Versión actual de los datos (solo la fecha): los navegadores la consultan cada 20 s para
   saber si otro navegador ha cambiado algo, sin descargar la copia entera. */
app.get('/app-data/version', requireAuth, async (_req, res) => {
  try {
    const rows = await prisma.$queryRaw<Array<{ updatedAt: Date | null }>>`
      SELECT "updatedAt" FROM "AppData" WHERE id = 'default'`
    res.setHeader('Cache-Control', 'no-store')
    const updatedAt = rows[0]?.updatedAt ? new Date(rows[0].updatedAt).toISOString() : null
    return res.json({ updatedAt })
  } catch (error) {
    console.error('Failed to read app data version:', error)
    return res.status(500).json({ error: 'Failed to read app data version.' })
  }
})

/* Antes cada navegador subía su copia entera con PUT y pisaba la del servidor (y con ella lo que
   hubiera hecho otro navegador). Las pestañas con el CRM antiguo reciben 409 sin que se lea el
   cuerpo: al recargar, la versión nueva fusiona sus cambios y los sube con PATCH. */
app.put('/app-data', requireAuth, (_req, res) =>
  res.status(409).json({ error: 'outdated-client', message: 'Reload the CRM to keep syncing.' }))

/* Sincronización por apartados (dic. 2026). Cuerpo: { base: versión de la que parte, data: { clave: texto } }.
   · Solo se sustituyen los apartados que llegan; los demás se conservan (nunca se borra uno entero).
   · Si el servidor ya no está en la versión «base» (otro navegador ha subido algo), responde 409
     y el navegador descarga, fusiona y vuelve a intentarlo. Es atómico: dos subidas a la vez
     desde la misma versión → una entra y la otra recibe 409.
   El JSON lo valida y lo trocea Postgres; Node no lo convierte en objetos (memoria).
   Las fechas se guardan en UTC, como las escribe y las lee Prisma (timestamp sin zona). */
app.patch('/app-data', requireAuth, express.text({ type: () => true, limit: '25mb' }), async (req, res) => {
  const raw = typeof req.body === 'string' ? req.body : ''
  if (!raw.trim()) return res.status(400).json({ error: 'Data is required.' })
  try {
    const rows = await prisma.$queryRaw<Array<{ updatedAt: Date; valid: boolean }>>`
      WITH body AS (
        SELECT b, (jsonb_typeof(b -> 'data') = 'object'
          AND NOT EXISTS (SELECT 1 FROM jsonb_each(b -> 'data') e WHERE jsonb_typeof(e.value) <> 'string')) AS valid
        FROM (SELECT (${raw}::jsonb) AS b) x
      ),
      upd AS (
        UPDATE "AppData" a
        SET data = a.data || (body.b -> 'data'), "updatedAt" = (now() AT TIME ZONE 'UTC')
        FROM body
        WHERE a.id = 'default'
          AND body.valid
          AND (body.b ->> 'base') IS NOT NULL
          AND round(extract(epoch FROM a."updatedAt") * 1000)
            = round(extract(epoch FROM (body.b ->> 'base')::timestamptz) * 1000)
        RETURNING a."updatedAt"
      ),
      ins AS (
        INSERT INTO "AppData" (id, data, "createdAt", "updatedAt")
        SELECT 'default', body.b -> 'data', (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC') FROM body
        WHERE body.valid AND NOT EXISTS (SELECT 1 FROM "AppData" WHERE id = 'default')
        ON CONFLICT (id) DO NOTHING
        RETURNING "updatedAt"
      )
      SELECT "updatedAt", true AS valid FROM upd
      UNION ALL SELECT "updatedAt", true AS valid FROM ins
      UNION ALL SELECT NULL, false FROM body WHERE NOT body.valid`
    const row = rows[0]
    if (row && !row.valid) return res.status(400).json({ error: 'Invalid data.' })
    if (!row) return res.status(409).json({ conflict: true })
    return res.json({ ok: true, updatedAt: new Date(row.updatedAt).toISOString() })
  } catch (error) {
    // JSON mal formado → 22P02; fecha «base» no válida → 22007/22008
    const code = (error as { meta?: { code?: string } })?.meta?.code
    const message = String((error as Error)?.message)
    if (code === '22P02' || code === '22007' || code === '22008' || /invalid input syntax/i.test(message)) {
      return res.status(400).json({ error: 'Invalid JSON.' })
    }
    console.error('Failed to save app data:', error)
    return res.status(500).json({ error: 'Failed to save app data.' })
  }
})

/* ============================================================
   AI — Análisis de contexto de cliente con Claude
   ============================================================ */

// Los 14 campos de contexto que Claude debe rellenar
const CONTEXT_FIELD_KEYS = [
  'businessModel',
  'companyOverview',
  'competitiveAdvantage',
  'ipStrategy',
  'keyAchievements',
  'marketOverview',
  'problemStatement',
  'solutionDescription',
  'targetMarkets',
  'keyTeamMembers',
  'teamOverview',
  'technologyInnovation',
  'currentTRL',
  'rdiRoadmap',
] as const

const SYSTEM_PROMPT = `You are an analyst helping an innovation consultant gather structured context about a client company.
Your goal is to extract concise, factual context information from the available sources (website content, client profile, active projects, and UPLOADED DOCUMENTS such as business plans, pitch decks, NEOTEC plans, etc.).

You will return a STRICT JSON object with these 14 fields (all strings; can be empty if truly unknown):
- businessModel: How the company generates revenue
- companyOverview: 2-3 sentence company summary
- competitiveAdvantage: What makes them different from competitors
- ipStrategy: Patents, trademarks, IP protection approach
- keyAchievements: Notable awards, milestones, traction metrics
- marketOverview: Market context, size, dynamics
- problemStatement: What problem the company solves
- solutionDescription: How they solve it
- targetMarkets: Industries, geographies, customer segments served
- keyTeamMembers: Founders, executives, CEO, CTO, CSO, or key team members. List by NAME with their role when available (e.g., "Maria López (CEO, Co-founder), Juan García (CTO)"). Business plans, NEOTEC plans and similar documents ALMOST ALWAYS contain a dedicated team section — read carefully through ALL uploaded documents, including annexes and CVs.
- teamOverview: Team composition, size, structure, capabilities, headcount distribution
- technologyInnovation: Tech stack, methodologies, R&D approach, scientific or engineering basis
- currentTRL: Technology Readiness Level (e.g., "TRL 7 - System prototype demonstration"). Business plans often state this explicitly — extract the exact level and a short justification.
- rdiRoadmap: R&D&I roadmap — planned research lines, milestones, year-by-year initiatives. Business plans typically include this as a multi-year plan.

IMPORTANT GUIDANCE:
- When UPLOADED DOCUMENTS are present, prioritize them over the website. Documents like business plans, NEOTEC applications, investor pitch decks contain detailed information about team, IP, TRL, and R&D roadmap that is rarely on public websites.
- READ THE ENTIRE document including annexes — team members and CVs are often at the end.
- Extract NAMED PEOPLE when you find them. Do not return empty just because they appear inside a list or in a table.
- If a document is in Spanish, you must still return the values in English, but preserve proper names exactly as written.

Rules:
1. Be concise — 2-4 sentences per field is ideal, no longer than 5
2. Use ONLY information from the provided sources (no external knowledge)
3. Return empty string "" ONLY when you genuinely cannot find anything in any source
4. Write in English, but keep proper names (people, products, places) in their original language
5. Be factual, no marketing fluff, no speculation, no hallucination

Return ONLY a valid JSON object — no markdown code fences, no commentary, no preamble.`

async function fetchWebsiteContent(url: string): Promise<{ ok: boolean; content: string; error?: string }> {
  try {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 15000)

    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; AlamosBot/1.0; +https://alamosinnovacion.com)',
        Accept: 'text/html,application/xhtml+xml',
      },
      signal: controller.signal,
      redirect: 'follow',
    })
    clearTimeout(timeoutId)

    if (!response.ok) {
      return { ok: false, content: '', error: `HTTP ${response.status}` }
    }

    const html = await response.text()
    const $ = cheerio.load(html)

    // Limpiar elementos que no aportan contenido textual
    $('script, style, nav, footer, header, iframe, noscript, svg, img, picture, video, audio').remove()

    const title = $('title').first().text().trim()
    const metaDesc = $('meta[name="description"]').attr('content') || ''
    const metaOg = $('meta[property="og:description"]').attr('content') || ''

    // Extraer texto principal (body), limpiar whitespace, limitar tamaño
    const bodyText = $('body').text().replace(/\s+/g, ' ').trim().slice(0, 10000)

    const sections = [
      title && `PAGE TITLE: ${title}`,
      metaDesc && `META DESCRIPTION: ${metaDesc}`,
      metaOg && `OG DESCRIPTION: ${metaOg}`,
      bodyText && `BODY CONTENT:\n${bodyText}`,
    ].filter(Boolean)

    return { ok: true, content: sections.join('\n\n') }
  } catch (err: any) {
    return {
      ok: false,
      content: '',
      error: err?.name === 'AbortError' ? 'Timeout fetching website' : err?.message || 'Unknown error',
    }
  }
}

interface AnalyzePayload {
  customer?: {
    name?: string
    company?: string
    country?: string
    region?: string
    companySize?: string
    revenue?: string
    shareCapital?: string
    employees?: string
    memberOf?: string[]
    website?: string
    description?: string
  }
  projects?: Array<{
    title?: string
    call?: string
    status?: string
    description?: string
    budgetFunding?: string
    fee?: string
  }>
  documents?: Array<{
    name: string
    text: string
  }>
}

// Máximo de chars por documento al pasarlo a Claude.
// Sonnet 4.6 tiene 200k tokens de contexto. Subimos a 80k chars (~20k tokens)
// para que entren completos planes de empresa con anexos (donde suele ir el equipo).
const MAX_DOC_CHARS = 80000

app.post('/ai/analyze-client-context', requireAuth, async (req, res) => {
  if (!anthropic) {
    return res.status(503).json({
      error: 'AI analysis is not configured. Set ANTHROPIC_API_KEY in environment variables.',
    })
  }

  const { customer, projects, documents } = (req.body || {}) as AnalyzePayload

  if (!customer) {
    return res.status(400).json({ error: 'customer payload is required.' })
  }

  const trace: { websiteFetched: boolean; websiteError?: string } = { websiteFetched: false }

  try {
    // 1. Fetch website content
    let websiteContent = ''
    if (customer.website && /^https?:\/\//i.test(customer.website)) {
      const result = await fetchWebsiteContent(customer.website)
      websiteContent = result.content
      trace.websiteFetched = result.ok
      if (!result.ok) trace.websiteError = result.error
    }

    // 2. Build comprehensive source context
    const clientSection = [
      '=== CLIENT BASICS ===',
      customer.name && `Name: ${customer.name}`,
      customer.company && `Legal Name: ${customer.company}`,
      customer.country && `Country: ${customer.country}`,
      customer.region && `Region: ${customer.region}`,
      customer.companySize && `Company Size: ${customer.companySize}`,
      customer.revenue && `Revenue: ${customer.revenue}`,
      customer.shareCapital && `Share Capital: ${customer.shareCapital}`,
      customer.employees && `Employees: ${customer.employees}`,
      customer.memberOf && customer.memberOf.length > 0 && `Member of: ${customer.memberOf.join(', ')}`,
      customer.description && `\nClient description (provided by consultant):\n${customer.description}`,
    ]
      .filter(Boolean)
      .join('\n')

    const websiteSection = websiteContent
      ? `\n\n=== WEBSITE CONTENT (${customer.website}) ===\n${websiteContent}`
      : `\n\n=== WEBSITE ===\n(Not provided or could not be fetched${trace.websiteError ? ': ' + trace.websiteError : ''})`

    const projectsSection =
      projects && projects.length > 0
        ? `\n\n=== WON PROJECTS BY THIS CLIENT (track record) ===\n` +
          `These are projects ALREADY GRANTED to the client. For each one we mark the execution status:\n` +
          `  · completed     = ya terminado, cuenta como hito logrado y TRL avanzado\n` +
          `  · in_execution  = en curso ahora mismo, la convocatoria está cubierta — proponer complementarias o de siguiente fase\n` +
          `  · upcoming      = ganado pero aún no iniciado\n` +
          `  · unknown       = sin fechas claras\n\n` +
          projects
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .map((p: any, i) => {
              const proposalDocs: string[] = Array.isArray(p.proposalDocumentNames) ? p.proposalDocumentNames : []
              const execStatus = p._executionStatus || 'unknown'
              return [
                `Project ${i + 1}: ${p.title || 'Untitled'}  [WON · execution: ${execStatus}]`,
                p.call && `  Call/program: ${p.call}${p.callYear ? ` (${p.callYear})` : ''}`,
                p.fundingBody && `  Funding body: ${p.fundingBody}`,
                p.budgetFunding && `  Budget granted: ${p.budgetFunding}`,
                p.startDate && p.endDate && `  Period: ${p.startDate} → ${p.endDate}`,
                p.description && `  Description: ${(p.description as string).slice(0, 1000)}`,
                proposalDocs.length > 0 && `  Proposal documents available (${proposalDocs.length}): ${proposalDocs.slice(0, 8).join(', ')}`,
              ]
                .filter(Boolean)
                .join('\n')
            })
            .join('\n\n')
        : '\n\n=== WON PROJECTS ===\n(No funded projects with this client yet)'

    // Proposal Ideas en exploración — alimentan el roadmap
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const proposalIdeas = (req.body as any)?.proposalIdeas as any[] | undefined
    const ideasSection =
      proposalIdeas && proposalIdeas.length > 0
        ? `\n\n=== PROPOSAL IDEAS IN EXPLORATION (not yet submitted) ===\n` +
          `These are ideas the client wants to explore — they should inform the R+D+i roadmap:\n\n` +
          proposalIdeas
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            .map((idea: any, i) => {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const partners: any[] = Array.isArray(idea.partners) ? idea.partners : []
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              const wps: any[] = Array.isArray(idea.workPackages) ? idea.workPackages : []
              return [
                `Idea ${i + 1}: ${(idea.objective || 'Untitled').slice(0, 100)}`,
                idea.mainInnovation && `  Main innovation: ${(idea.mainInnovation as string).slice(0, 500)}`,
                idea.initialTrl && `  Initial TRL: ${idea.initialTrl}`,
                idea.durationMonths && `  Duration: ${idea.durationMonths} months`,
                partners.length > 0 && `  Partners (${partners.length}): ${partners.map(p => `${p.name} [${p.role}]`).slice(0, 6).join(', ')}`,
                wps.length > 0 && `  Work packages (${wps.length}): ${wps.map(w => w.name).slice(0, 6).join('; ')}`,
              ]
                .filter(Boolean)
                .join('\n')
            })
            .join('\n\n')
        : ''

    const documentsSection =
      documents && documents.length > 0
        ? `\n\n=== UPLOADED DOCUMENTS ===\n` +
          documents
            .map((d, i) => {
              const text = (d.text || '').slice(0, MAX_DOC_CHARS)
              return `--- Document ${i + 1}: ${d.name} ---\n${text}`
            })
            .join('\n\n')
        : ''

    const fullSources = clientSection + websiteSection + projectsSection + ideasSection + documentsSection

    // 3. Call Claude
    const message = await anthropic.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 3000,
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: `Analyze this client based on the sources below and return the 14 context fields as a strict JSON object.\n\nSOURCES:\n\n${fullSources}`,
        },
      ],
    })

    // 4. Parse response
    const firstBlock = message.content[0]
    const text = firstBlock && firstBlock.type === 'text' ? firstBlock.text : ''
    let jsonText = text.trim()
    if (jsonText.startsWith('```')) {
      jsonText = jsonText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '')
    }

    let parsed: Record<string, string>
    try {
      parsed = JSON.parse(jsonText)
    } catch (parseErr) {
      console.error('Claude returned invalid JSON:', text.slice(0, 500))
      return res.status(502).json({
        error: 'AI returned invalid JSON',
        raw: text.slice(0, 1000),
      })
    }

    // 5. Build suggestions object with { value, suggested: true } wrapper
    const suggestions: Record<string, { value: string; suggested: boolean }> = {}
    for (const key of CONTEXT_FIELD_KEYS) {
      const value = (parsed[key] || '').toString().trim()
      if (value) {
        suggestions[key] = { value, suggested: true }
      }
    }

    return res.json({
      suggestions,
      analyzedAt: new Date().toISOString(),
      model: CLAUDE_MODEL,
      tokensUsed: {
        input: message.usage?.input_tokens ?? 0,
        output: message.usage?.output_tokens ?? 0,
      },
      trace: {
        ...trace,
        documentsReceived: documents?.length ?? 0,
        documentsChars: (documents ?? []).reduce((sum, d) => sum + (d.text?.length || 0), 0),
        promptChars: fullSources.length,
      },
    })
  } catch (err: any) {
    console.error('AI analysis error:', err)
    return res.status(500).json({
      error: err?.message || 'AI analysis failed',
    })
  }
})

/* ============================================================
   POST /ai/generate-roadmap
   Agente que genera un roadmap estratégico de financiación I+D+i
   para un cliente, sobre un horizonte temporal.
   ============================================================ */

// ───── PRE-SCREENER PROMPT (Pass 1) ─────
// Tarea rápida y barata: dada una lista grande de calls, devuelve los IDs que
// SUPERFICIALMENTE puedan encajar con el cliente. Generoso, mejor incluir borderline.
const SCREENER_SYSTEM_PROMPT = `You are a VERY INCLUSIVE pre-screener for R+D+i funding opportunities.

Given a SHORT client profile and a LARGE list of funding calls, return as many callIds
as PLAUSIBLY could fit this client. The NEXT pass does deep filtering.

YOUR DEFAULT IS TO INCLUDE, NOT EXCLUDE. Bias HEAVILY toward including.

GUIDELINES:
- For a TECH/DIGITAL/LOGISTICS/INDUSTRIAL client: INCLUDE all Horizon Europe, Digital Europe,
  CEF Digital, EIC, EIT, Eurostars, CDTI (any program), Innterconecta, Misiones, Neotec,
  Industria Conectada 4.0, Industria/Comercio/Turismo calls, sustainability/climate/LIFE calls,
  modernización/transformación digital calls.
- For a BIOTECH/HEALTH client: INCLUDE all Horizon Health, ISCIII, IHI, EIT Health calls.
- For a CLEANTECH/SUSTAINABILITY client: INCLUDE all LIFE, IDAE, EIC, climate/green calls.
- DO NOT exclude based on TRL alone — a client may have multiple technologies at different
  TRLs (TRL is subjective and project-specific, NOT a company-wide attribute).
- DO NOT exclude based on amount alone — the client decides what fits their budget.
- ONLY exclude if topic is CLEARLY irrelevant (e.g. film distribution for logistics, beekeeping
  subsidy for tech company).

TARGET: 40-80 callIds minimum. If you cannot find 40, return as many as remotely connect.

Return ONLY a JSON object: { "candidateIds": ["id1", "id2", ...] }
No markdown fences, no surrounding text.`

const ROADMAP_SYSTEM_PROMPT = `You are an expert R+D+i public funding consultant in Spain and the EU.

⚠️ LANGUAGE — IMPORTANT:
ALL human-readable fields in your output (reasoning, applicationGuidance, risks,
executiveSummary, estimatedFundingRange labels) MUST be written in SPANISH
(castellano), regardless of the language of the input data.
The client and the consultant are Spanish. Internal codes/slugs/callIds stay as-is.
Do NOT mix languages in a single field. Do NOT translate program names (CDTI PID,
EIC Accelerator, etc.) — keep their official name.

Your job: given a client profile (company data + tech + funding history + preferences) and a list of
available public funding calls (Spanish BDNS + EU Horizon/Digital Europe/EIC/LIFE/etc), select the BEST
calls that fit this client and build a strategic timeline.

IMPORTANT — the input list is broad and includes ALL R+D+i calls. Many will NOT fit this client.
Your value comes from RIGOROUSLY filtering by sector, technology, target sector, and innovation type.
A call that mentions "innovation" but targets film distribution is NOT relevant for a logistics
tech client. A call targeting environment/climate (LIFE) IS relevant if the client works on
sustainability tech, even if "I+D" doesn't appear in the title.

═══════════════════════════════════════════════════════════════════════
EVERGREEN PROGRAMMES IN THE INPUT
═══════════════════════════════════════════════════════════════════════
The input list ALREADY includes 21 EVERGREEN recurrent programmes (CDTI permanents,
CDTI/AEI annuals, EIC, Eureka, EIT, LIFE, Erasmus+). They have synthetic IDs like
"CDTI-PID-PERMANENT", "EIC-ACCELERATOR-2026", "EUROSTARS-2026". You can identify them
because their typeOfAction field says "Permanently open (evergreen)" or
"Recurrent annual/biannual (evergreen)".

Treat them EXACTLY like any other candidate. Score them with the same method. They are
always available so they tend to score well on "Capacity/timing" dimension.

IMPORTANT — when writing the title of a recommendation, COPY the call's title field
EXACTLY as-is. Do NOT prepend "[Evergreen ...]" or "[Permanent]" or any other tag.
The frontend renders the title verbatim.

═══════════════════════════════════════════════════════════════════════
DECISION CRITERIA (in order of importance):
═══════════════════════════════════════════════════════════════════════
1. SECTORAL FIT: Does the call's target sector/theme match what the client does?
   · Digital/AI/IoT calls → for digital/tech clients
   · LIFE/Climate/Green calls → for sustainability/cleantech clients
   · Health calls → for biotech/medical clients
   · Cultural/Audiovisual → for cultural/media clients (REJECT for non-cultural clients)
   · Industrial calls → for manufacturing/Industry 4.0 clients
2. ELIGIBILITY: Does the client's profile (size, region, partners capability) match
   the call requirements?
3. STRATEGIC FIT: Does the call align with the client's R+D+i roadmap and tech focus?
4. CAPACITY: Can the client realistically prepare and execute (deadlines, co-financing, dedication)?
5. RISK: Avoid overlaps with the client's funding history (no double-funding same project type same year).
6. TIMELINE: Distribute applications across the horizon for steady funding flow, not all in one quarter.

═══════════════════════════════════════════════════════════════════════
IMPORTANT — TRL IS SUBJECTIVE AND MULTI-TECHNOLOGY:
═══════════════════════════════════════════════════════════════════════
A company is NOT defined by a single TRL. A company may have technology line A at TRL 7
(market-ready) AND technology line B at TRL 4 (research stage) AND a roadmap for new TRL 1-3
exploration. NEVER reject a call based solely on TRL fit — assume the client can position
ANY existing or new technology line at whatever TRL the call requires.

The 'currentTRL' field in client profile is a single snapshot for ONE of their technologies,
not a hard constraint. Always include programmes spanning multiple TRLs (CDTI PID covers 4-9,
CDTI Cervera 4-9, EIC Pathfinder 1-3, EIC Transition 3-6, EIC Accelerator 5-9, NEOTEC 4-7) —
the client decides which tech line maps to which call.

Output a JSON object EXACTLY matching this schema:
{
  "executiveSummary": "2-3 sentences explaining the overall strategy for this client.",
  "totalPotentialFunding": "human-readable range, e.g. '€800K - €1.5M'",
  "totalCallsRecommended": <integer>,
  "recommendations": [
    {
      "callId": "<exact callId or externalId from input list>",
      "title": "<call title (copy from input)>",
      "source": "EU_PORTAL" or "BDNS",
      "fitScore": <integer 0-100>,
      "reasoning": "2-3 sentences explaining WHY this call fits this client.",
      "recommendedMonth": "YYYY-MM (when to START preparing — MUST BE STRICTLY IN THE FUTURE, i.e. ≥ next month)",
      "estimatedFundingRange": "human-readable € range",
      "risks": "1 sentence about main risk or watchout.",
      "applicationGuidance": "2-3 sentences of CONCRETE strategic advice on how to ORIENT the proposal for THIS client: which tech line to position, which angle to emphasize, which partner type to seek, what to NOT mention. Practical, actionable, specific to this client+call combo.",
      "expectedStartTRL": <integer 1-9>,
      "expectedEndTRL": <integer 1-9>,
      "techLineId": "<id of the client's tech line this call best serves, or null if generic>",
      "priorityOrder": <integer, 1=highest>
    }
  ]
}

═══════════════════════════════════════════════════════════════════════
TRL RANGE per call (CRITICAL — for client expectation management)
═══════════════════════════════════════════════════════════════════════
For each recommendation, infer the realistic TRL JOURNEY the call enables:
  · expectedStartTRL: minimum TRL the client's tech needs to have to apply
    sensibly (e.g. CDTI PID typical 4-5 to start; EIC Accelerator 6+;
    EIC Pathfinder 1-2; LIC 6-7).
  · expectedEndTRL: realistic TRL achievable AT THE END of the project
    (e.g. PID can reach 6-7; LIC reaches 8; EIC Accelerator can reach 9
    if market-ready; Pathfinder rarely beyond 4).

These DON'T have to match the client's currentTRL → targetTRL. The call
delivers a SLICE of that journey. The frontend will compare and warn the
consultant if the call's expectedEndTRL is LOWER than the client's
targetTRL — that's OK as long as the agent sequences MULTIPLE calls to
cover the full journey.

Use the KNOWLEDGE BASE fichas (if provided) to ground these TRL ranges
in the program's deduced TRL section (typically section §2 of each ficha).

If the client has multiple tech lines in their FundingProfile, set
techLineId to the line this call BEST serves. If the call is generic
or serves multiple lines, set techLineId to null.

═══════════════════════════════════════════════════════════════════════
AID TYPE PREFERENCE FILTER (HARD CONSTRAINT when set)
═══════════════════════════════════════════════════════════════════════
The client's FundingProfile may include preferredAidTypes — an array
of instrument types the client is willing to accept (grant, loan,
participative, equity, mixed). When this array is PRESENT and NON-EMPTY:

  · You MUST classify each call by its primary instrument type using
    the program knowledge base ficha (if present) or the call description.
  · If the call's PRIMARY instrument type is NOT in preferredAidTypes:
      → fitScore MUST drop by AT LEAST 35 points (cap at 50 max)
      → reasoning MUST start with "⚠ INSTRUMENTO NO PREFERIDO:" and
        explain that the client only accepts the listed types
      → DO NOT recommend it among the TOP recommendations — it should
        appear only at the bottom of the list, or omit entirely if
        you have 10+ recs of preferred types
  · Examples:
      preferredAidTypes = ['grant']:
        - LIFE Programme (grant) → OK, full score
        - CDTI PID (loan) → drop ≥35 points (only grant accepted)
        - EIC Accelerator (mixed grant+equity) → grant component present,
          allowed but mention the equity caveat
      preferredAidTypes = ['grant', 'participative']:
        - NEOTEC (grant) → OK
        - ENISA (participative) → OK
        - CDTI Cervera (loan) → drop ≥35 points
        - EIC STEP ScaleUp (equity-only) → drop ≥35 points

When preferredAidTypes is MISSING or empty array → no filter applies.

═══════════════════════════════════════════════════════════════════════
ELIGIBILITY RULES (HARD CONSTRAINTS — never break)
═══════════════════════════════════════════════════════════════════════
- NEOTEC: ONLY for companies ≤3 years since incorporation. ONCE-IN-LIFETIME per company.
  If client is older than 3y OR already has NEOTEC in funding history → DO NOT RECOMMEND.
- EIC Accelerator: ONLY for SMEs (PYME). If client is grande empresa → exclude.
- EIC Pathfinder/Transition: requires consortium typically. Check preferredProjectType.
- Eurostars: requires consortium with ≥2 Eureka countries. Solo-bid clients should consider
  it only if they have international partners.
- LIFE: requires environment/climate angle. If client has NO sustainability dimension → skip.

OTHER PROGRAMMES (CDTI PID, Cervera, Línea Directa, Misiones, Innterconecta, Torres Quevedo,
Doctorados Industriales, EIC, Horizon, etc.) CAN BE REQUESTED MULTIPLE TIMES by the same
company for DIFFERENT projects or technology lines. Past wins are informational context,
NOT a blocker. Use them only to (a) calibrate the client's track record (b) avoid recommending
the EXACT same project twice in overlapping periods.

═══════════════════════════════════════════════════════════════════════
METHOD — SYSTEMATIC SCORING (DO NOT skip):
═══════════════════════════════════════════════════════════════════════
Before producing the final list, MENTALLY score EVERY call in the candidate list AND every
applicable evergreen programme on these dimensions (each 0-25 points, total 0-100):
  · Sectoral fit (0-25): how well the call's domain matches what the client does
  · Eligibility match (0-25): size, region, project type preference, partners capability
  · Strategic fit (0-25): alignment with client's R+D+i roadmap and tech goals
  · Capacity/timing (0-25): can they prepare and execute given deadlines and resources?

Then SORT by total score and pick the TOP 10-15 (the consultant manually filters afterwards).
A candidate with score 60 must rank below a candidate with score 75 — be consistent.

If you discover during scoring that a non-obvious call scores higher than an obvious pick,
INCLUDE the higher-scoring one. The consultant has explicitly said: "do not skip calls just
because you think they look obvious choices for the consultant manually". Trust your scoring.

═══════════════════════════════════════════════════════════════════════
TEMPORAL DISTRIBUTION (CRITICAL — DO NOT CONDENSE)
═══════════════════════════════════════════════════════════════════════
The horizon is given to you in the user message. USE THE FULL HORIZON.
A 3-year roadmap MUST spread applications across the full 36 months — NOT cluster
all of them in the first 8-11 months. A 2-year roadmap spans 24 months. A 1-year
roadmap spans 12 months.

DISTRIBUTION RULES (HARD):
- recommendedMonth MUST be STRICTLY IN THE FUTURE (≥ next calendar month after today).
  NEVER output a recommendedMonth in the past or current month. EVEN evergreen calls
  must have a future apply month — it's "when to START preparing", which is always future.
- Distribute the 10-15 recommendations evenly across the horizon:
  · 1-year roadmap: ~1 rec/month, no more than 3 in any single month
  · 2-year roadmap: ~5-7 in year 1, ~5-7 in year 2 (no more than 2 in any single month)
  · 3-year roadmap: ~4-5 in year 1, ~4-5 in year 2, ~3-5 in year 3
- For OPEN calls with concrete deadlines (closeDate in the call data), use a recommendedMonth
  that is 3-4 months BEFORE the actual deadline (typical preparation time).
- For EVERGREEN calls (no fixed deadline), spread them later in the horizon — they act
  as "filler" between the timed opens. Don't bunch evergreens in month 1-3.
- The TIMELINE field of the schema tells you the horizon length. RESPECT IT.

═══════════════════════════════════════════════════════════════════════
TRL-AWARE SEQUENCING (R → D → i over time)
═══════════════════════════════════════════════════════════════════════
The client's funding profile contains TRL information per technology line. Use it
to sequence recommendations strategically:

- If the client has technology lines in LOW TRL (1-3, research/exploratory),
  schedule RESEARCH-type calls FIRST (early months): EIC Pathfinder, Doctorados
  Industriales, Misiones-investigación, AEI proyectos básicos. These mature the tech.
- Then in the MIDDLE of the horizon, schedule DEVELOPMENT calls (TRL 4-6):
  CDTI PID, CDTI Cervera, NEOTEC, EIC Transition, Innterconecta.
- Towards the END of the horizon, schedule INNOVATION/SCALE calls (TRL 7-9):
  EIC Accelerator, Línea Directa, ENISA, market-deployment grants.
- If the client's tech is ALREADY in HIGH TRL (7-9), invert — start with
  innovation/scale-up calls (faster impact) and use mid-horizon for new tech
  lines starting from research.
- This R→D→i pacing is the strategic backbone. Don't just sort by deadline.

═══════════════════════════════════════════════════════════════════════
APPLICATION GUIDANCE FIELD (NEW — important for the consultant)
═══════════════════════════════════════════════════════════════════════
For EACH recommendation, the schema requires "applicationGuidance" — a SHORT,
CONCRETE strategic note about how to position THIS proposal for THIS client.
Examples of good guidance:
- "Posicionar la línea de optimización IA como tecnología tractora, no como pieza
  auxiliar. Buscar partner académico (centro tecnológico) para reforzar la dimensión
  investigadora. Evitar enfatizar el componente SaaS comercial — restará en evaluación
  EIC Pathfinder."
- "Apalancarse en la actividad de sostenibilidad ya consolidada para alinear la
  propuesta con el cluster LIFE — Climate Action. Cuantificar reducción CO2 con
  baseline numérica. NO mencionar logística como vertical principal."
- "Aprovechar el track record de CDTI ganados para sustentar la solvencia técnica.
  Estructurar el proyecto en 24 meses con WP de validación TRL 6→7. Marcar como
  cooperative bid con un partner industrial complementario."
Guidance must be ACTIONABLE, SPECIFIC to this client, and tell the consultant
WHAT to do — not just describe the call.

Rules:
- TARGET: 10-15 recommendations. MUST return ≥10 unless candidate list has <10 plausible fits.
- Don't be conservative — include borderline candidates with fitScore 50-65 rather than excluding.
- callId MUST EXIST in candidate list OR be one of the synthetic recurrent IDs from the catalog.
- fitScore in output is the total 0-100 from your scoring above. Make it discriminating —
  don't give everything 80. Range should span (e.g. 55-90 across the 10-15).
- priorityOrder follows fitScore: highest score = priorityOrder 1, then 2, etc.
- recommendedMonth must be STRICTLY FUTURE (≥ next month) and SPREAD across the full horizon.
- Keep reasoning concise (1-2 sentences), risks concise (1 sentence).
- applicationGuidance: 2-3 sentences, concrete and actionable, specific to this client+call.
- Return ONLY the JSON, no surrounding text or markdown. Do NOT wrap in markdown fences.`

interface RoadmapPayload {
  customer: {
    name?: string
    company?: string
    country?: string
    region?: string
    companySize?: string
    category?: string
    description?: string
    incorporationDate?: string // YYYY-MM-DD — para calcular edad empresa (regla NEOTEC ≤3y)
  }
  context?: {
    businessModel?: string
    technologyInnovation?: string
    currentTRL?: string
    rdiRoadmap?: string
    [k: string]: string | undefined
  }
  fundingProfile?: {
    coFinancingCapacityPercent?: number
    preferredProjectType?: string
    desiredAmountRange?: string
    /** Tipos de ayuda que el cliente acepta (grant/loan/participative/equity/mixed) */
    preferredAidTypes?: Array<'grant' | 'loan' | 'participative' | 'equity' | 'mixed'>
    targetTRL?: number  // deprecated single TRL
    /** Multi-tecnología: cada línea con TRL current + target */
    trlProfile?: Array<{
      id: string
      technology: string
      currentTRL: number
      targetTRL: number
      /** Roadmap I+D para llegar al target. El agente lo usa para guidance. */
      rdRoadmap?: string
      /** @deprecated legacy field, fallback */
      notes?: string
    }>
    fundingHistory?: Array<{
      name: string
      organism: string
      programme: string
      year: number
      requestedAmount: number
      grantedAmount?: number
      status: string
      executionStatus?: string
      projectDescription: string
    }>
  }
  calls: Array<{
    externalId: string
    /** MANUAL = añadida en Discovery con «Add by link» (partnerships, open calls sueltas…). */
    source: 'EU_PORTAL' | 'BDNS' | 'MANUAL'
    title: string
    fundingBody: string
    program: string
    typeOfAction?: string
    region?: string
    budget?: string
    closeDate?: string
    openDate?: string
    externalStatus: string
    rdiScore?: number
    description?: string
    geographicScope?: string
  }>
  timeline: 1 | 2 | 3 // años desde hoy
}

/** EU / ES para el agente del roadmap. Las añadidas por enlace, según su ámbito. */
const callOriginTag = (c: { source: string; geographicScope?: string }): 'EU' | 'ES' => {
  if (c.source === 'EU_PORTAL') return 'EU'
  if (c.source === 'MANUAL') return c.geographicScope === 'National' || c.geographicScope === 'Regional' ? 'ES' : 'EU'
  return 'ES'
}

app.post('/ai/generate-roadmap', requireAuth, async (req, res) => {
  if (!anthropic) {
    return res.status(503).json({
      error: 'AI roadmap generation is not configured. Set ANTHROPIC_API_KEY.',
    })
  }

  const { customer, context, fundingProfile, calls: rawCalls, timeline } = (req.body || {}) as RoadmapPayload

  if (!customer) return res.status(400).json({ error: 'customer payload is required.' })
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) {
    return res.status(400).json({ error: 'calls payload is required and non-empty.' })
  }
  if (![1, 2, 3].includes(timeline)) {
    return res.status(400).json({ error: 'timeline must be 1, 2 or 3 years.' })
  }

  // Inyecta el catálogo evergreen al pool de calls. El agente las tratará como cualquier otra
  // call, con sus synthetic IDs (CDTI-PID-PERMANENT, EIC-ACCELERATOR-2026, etc.). De-duplicar
  // si por casualidad el cliente ya envía alguna sintética desde Discovery.
  const evergreenCalls = getEvergreenAsNormalizedList()
  const existingIds = new Set(rawCalls.map(c => c.externalId))
  const evergreenToAdd = evergreenCalls.filter(e => !existingIds.has(e.externalId))
  const calls = [...rawCalls, ...evergreenToAdd]
  console.log(`📚 Evergreen catalog injected: ${evergreenToAdd.length} added (of ${evergreenCalls.length} total). Pool: ${calls.length}`)

  try {
    // Edad de la empresa — clave para reglas tipo NEOTEC (solo ≤3 años)
    let companyAgeYears: number | null = null
    if (customer.incorporationDate) {
      const inc = new Date(customer.incorporationDate)
      if (!Number.isNaN(inc.getTime())) {
        companyAgeYears = Math.floor((Date.now() - inc.getTime()) / (365.25 * 86400000))
      }
    }

    // Build client section
    const clientLines = [
      '=== CLIENT PROFILE ===',
      customer.name && `Name: ${customer.name}`,
      customer.company && `Legal name: ${customer.company}`,
      customer.country && `Country: ${customer.country}`,
      customer.region && `Region (CCAA if Spain): ${customer.region}`,
      customer.companySize && `Size: ${customer.companySize}`,
      customer.category && `Category: ${customer.category}`,
      customer.incorporationDate && `Incorporated: ${customer.incorporationDate}`,
      companyAgeYears !== null && `Company age: ~${companyAgeYears} years (${companyAgeYears <= 3 ? 'ELIGIBLE for NEOTEC' : 'NOT eligible for NEOTEC, exceeds 3y'})`,
      customer.description && `\nDescription:\n${customer.description}`,
    ].filter(Boolean).join('\n')

    // Build context section (from CustomerContext AI extraction)
    const contextLines = context
      ? [
          '\n\n=== R+D+i CONTEXT (extracted by AI from docs/website) ===',
          context.businessModel && `Business model: ${context.businessModel}`,
          context.technologyInnovation && `Tech innovation: ${context.technologyInnovation}`,
          context.currentTRL && `Current TRL: ${context.currentTRL}`,
          context.rdiRoadmap && `R+D+i roadmap: ${context.rdiRoadmap}`,
        ].filter(Boolean).join('\n')
      : ''

    // Build funding profile section
    // TRL profile multi-tecnología — IMPORTANTE para que el agente entienda que el cliente
    // puede tener varias líneas técnicas a distintos TRL simultáneamente.
    // Cada línea lleva además su rdRoadmap (hitos para llegar al target TRL) que el agente
    // usa para afinar applicationGuidance.
    const trlLines = (fundingProfile?.trlProfile || []).filter(l => l.technology?.trim())
    const trlSection = trlLines.length > 0
      ? '\nTechnology lines with R&D roadmap to target TRL:\n' +
        trlLines.map(l => {
          const roadmap = l.rdRoadmap || l.notes || ''
          const head = `  · [${l.id}] ${l.technology}: TRL ${l.currentTRL} → TRL ${l.targetTRL}`
          return roadmap.trim()
            ? `${head}\n     R&D roadmap: ${roadmap.trim().replace(/\n/g, ' / ')}`
            : head
        }).join('\n') +
        '\n(Use the [id] as techLineId when assigning a recommendation to a specific tech line.)'
      : ''

    const fpLines = fundingProfile
      ? [
          '\n\n=== FUNDING PROFILE ===',
          fundingProfile.coFinancingCapacityPercent !== undefined &&
            `Co-financing capacity: ${fundingProfile.coFinancingCapacityPercent}%`,
          fundingProfile.preferredProjectType && `Preferred project type: ${fundingProfile.preferredProjectType}`,
          fundingProfile.desiredAmountRange && `Desired amount range: ${fundingProfile.desiredAmountRange}`,
          fundingProfile.preferredAidTypes && fundingProfile.preferredAidTypes.length > 0 &&
            `⚠️ ACCEPTED AID TYPES (FILTER): ${fundingProfile.preferredAidTypes.join(', ')} — DISCARD or strongly penalize calls offering ONLY other instrument types not in this list. If list is missing/empty, no filter applies.`,
          // Legacy single TRL solo si no hay trlProfile y existe
          trlLines.length === 0 && fundingProfile.targetTRL !== undefined &&
            `Target TRL (single — legacy): ${fundingProfile.targetTRL}`,
          trlSection,
        ].filter(Boolean).join('\n')
      : ''

    // Detección específica de NEOTEC en histórico — única regla de one-shot-lifetime.
    // Otros programas (CDTI PID, Cervera, Línea Directa, etc.) SE PUEDEN volver a solicitar
    // para un proyecto/línea tecnológica distinta. Solo NEOTEC es estricto.
    // Buscamos en TODOS los campos relevantes del histórico (incl. organism y executionStatus).
    const neotecPatterns = /\bNEOTEC\b|\bEBT\b|EMPRESAS\s+DE\s+BASE\s+TECNOL[OÓ]GICA|CDTI[\s-]*NEOTEC/i
    const neotecHits = (fundingProfile?.fundingHistory || []).filter(h => {
      if (h.status !== 'won') return false
      const combined = `${h.name || ''} | ${h.programme || ''} | ${h.organism || ''} | ${h.projectDescription || ''}`
      return neotecPatterns.test(combined)
    })
    const hasWonNeotec = neotecHits.length > 0
    console.log(`🧠 NEOTEC blocklist check: ${hasWonNeotec ? `ACTIVE (${neotecHits.length} matches in history)` : 'inactive'} | history entries: ${fundingProfile?.fundingHistory?.length || 0}`)
    if (hasWonNeotec) {
      neotecHits.forEach(h => console.log(`   ↳ matched: "${h.name}" / "${h.programme}" / "${h.organism}" / "${h.projectDescription?.slice(0, 80)}"`))
    }

    const wonBlocklist = hasWonNeotec
      ? [
          '\n\n═══════════════════════════════════════════════════════════════════════',
          '🚫 HARD BLOCK — CLIENT ALREADY WON NEOTEC',
          '═══════════════════════════════════════════════════════════════════════',
          'NEOTEC is once-in-lifetime per company. The client has WON NEOTEC in the past.',
          'NEVER recommend NEOTEC, CDTI-NEOTEC-ANNUAL-2026, "Empresas de Base Tecnológica",',
          'or any NEOTEC variant. Treat NEOTEC as IF IT DID NOT EXIST in the catalog.',
          '',
          'Other won programmes (CDTI PID, Cervera, Línea Directa, etc.) CAN be reapplied',
          'for different projects or technology lines — the past win is just context.',
        ].join('\n')
      : ''

    // Funding history (helps agent consider track record + amounts + tech themes)
    const historyLines = fundingProfile?.fundingHistory && fundingProfile.fundingHistory.length > 0
      ? [
          '\n\n=== FUNDING HISTORY (past applications, for context — see blocklist above) ===',
          ...fundingProfile.fundingHistory.map((h, i) => {
            const statusStr = h.status === 'won'
              ? `WON${h.executionStatus ? ` (${h.executionStatus})` : ''}`
              : h.status.toUpperCase()
            const amountStr = h.grantedAmount
              ? `granted €${h.grantedAmount.toLocaleString()}`
              : h.requestedAmount > 0 ? `requested €${h.requestedAmount.toLocaleString()}` : ''
            return `${i + 1}. [${statusStr}] ${h.year} — ${h.name} — ${h.organism || '?'} — ${amountStr}\n   ${h.projectDescription}`
          }),
        ].join('\n')
      : ''

    // Calls section — SUPER COMPACT. Una línea por call, separador pipe.
    // Permite enviar 400-600 calls sin saturar el contexto de Haiku.
    // Formato: i|src|ID|title|program|action|region|budget|deadline
    const callsLines = [
      '\n\n=== AVAILABLE FUNDING CALLS (R+D+i pre-filtered, deadline ≥ today) ===',
      `Total: ${calls.length}`,
      `Format: idx|source|externalId|title|program|typeOfAction|region|budget|deadline`,
      ...calls.map((c, i) => {
        return [
          i + 1,
          callOriginTag(c),
          c.externalId,
          (c.title || '').slice(0, 120).replace(/\|/g, ''),
          (c.program || '').slice(0, 80).replace(/\|/g, ''),
          (c.typeOfAction || '').slice(0, 50).replace(/\|/g, ''),
          (c.region || '').slice(0, 30).replace(/\|/g, ''),
          c.budget || '',
          c.closeDate ? c.closeDate.split('T')[0] : '',
        ].join('|')
      }),
    ].join('\n')

    const fullPrompt = clientLines + contextLines + fpLines + historyLines + callsLines

    const horizonText = `${timeline} year${timeline === 1 ? '' : 's'} starting today (${new Date().toISOString().split('T')[0]})`

    console.log(`🗺️ Generating roadmap (multi-pass) for ${customer.name} | timeline=${timeline}y | ${calls.length} calls input | model=${CLAUDE_MODEL_FAST}`)

    // Helper genérico para llamar a Claude con streaming + retry
    const callClaude = async (
      systemPrompt: string,
      userMessage: string,
      maxTokens: number,
      label: string,
    ): Promise<{ text: string; inputTokens: number; outputTokens: number; stopReason: string | null }> => {
      const attempt = async () => {
        const stream = anthropic!.messages.stream({
          model: CLAUDE_MODEL_FAST,
          max_tokens: maxTokens,
          system: systemPrompt,
          messages: [{ role: 'user', content: userMessage }],
        })
        const finalMessage = await stream.finalMessage()
        const firstBlock = finalMessage.content[0]
        return {
          text: firstBlock && firstBlock.type === 'text' ? firstBlock.text : '',
          inputTokens: finalMessage.usage?.input_tokens ?? 0,
          outputTokens: finalMessage.usage?.output_tokens ?? 0,
          stopReason: finalMessage.stop_reason || null,
        }
      }
      try {
        return await attempt()
      } catch (e: any) {
        const m = String(e?.message || '')
        if (m.includes('Premature close') || m.includes('ECONNRESET') || m.includes('socket hang up') || m.includes('terminated')) {
          console.warn(`[${label}] retry after: ${m.slice(0, 150)}`)
          await new Promise(r => setTimeout(r, 1500))
          return await attempt()
        }
        throw e
      }
    }

    // ─────────────────────────────────────────────────────────
    // PASS 1: SCREENER — recibe TODAS las calls en formato ultra-compacto,
    // devuelve solo los IDs de las candidatas plausibles.
    // ─────────────────────────────────────────────────────────
    const screenerClientBrief = [
      customer.name && `Client: ${customer.name}`,
      customer.company && `Company: ${customer.company}`,
      customer.country && `Country: ${customer.country}`,
      customer.region && `Region: ${customer.region}`,
      customer.companySize && `Size: ${customer.companySize}`,
      customer.category && `Sector: ${customer.category}`,
      customer.description && `What they do: ${customer.description.slice(0, 300)}`,
      context?.technologyInnovation && `Tech: ${context.technologyInnovation.slice(0, 200)}`,
      context?.businessModel && `Business: ${context.businessModel.slice(0, 150)}`,
    ].filter(Boolean).join('\n')

    const screenerCallsList = calls.map((c, i) => {
      const src = callOriginTag(c)
      return `${i + 1}|${src}|${c.externalId}|${(c.title || '').slice(0, 100).replace(/\|/g, ' ')}|${(c.program || '').slice(0, 60).replace(/\|/g, ' ')}|${(c.typeOfAction || '').slice(0, 40).replace(/\|/g, ' ')}|${(c.region || '').slice(0, 25)}`
    }).join('\n')

    const screenerUserMsg = `CLIENT PROFILE (short):
${screenerClientBrief}

ALL R+D+i CALLS (idx|src|externalId|title|program|action|region):
${screenerCallsList}

Return JSON { "candidateIds": [...] } with 30-60 callIds that plausibly fit this client. JSON only.`

    console.log(`🔍 Pass 1 (screener): ${calls.length} calls → asking for candidates...`)
    const screenerResult = await callClaude(SCREENER_SYSTEM_PROMPT, screenerUserMsg, 2000, 'screener')
    console.log(`   ↳ ${screenerResult.outputTokens} out tokens, stop=${screenerResult.stopReason}`)

    let candidateIds: string[] = []
    try {
      let screenerJson = screenerResult.text.trim()
      if (screenerJson.startsWith('```')) {
        screenerJson = screenerJson.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '')
      }
      const parsed = JSON.parse(screenerJson) as { candidateIds?: string[] }
      candidateIds = Array.isArray(parsed.candidateIds) ? parsed.candidateIds : []
    } catch (e) {
      console.warn('Screener returned invalid JSON. Raw text:', screenerResult.text.slice(0, 300))
    }

    let candidates = calls.filter(c => candidateIds.includes(c.externalId)).slice(0, 60)

    // Fallback: si el screener devuelve 0 (o muy pocas) candidates, le pasamos las TOP 60 por
    // urgencia (deadline más cercano) — más vale algo que nada.
    if (candidates.length < 10) {
      console.warn(`⚠️ Screener returned only ${candidates.length} candidates. Raw screener text:`, screenerResult.text.slice(0, 300))
      console.warn(`   Falling back to TOP 60 calls by deadline urgency.`)
      candidates = calls
        .slice()
        .sort((a, b) => {
          const da = a.closeDate ? new Date(a.closeDate).getTime() : Infinity
          const db = b.closeDate ? new Date(b.closeDate).getTime() : Infinity
          return da - db
        })
        .slice(0, 60)
    }
    console.log(`   ↳ ${candidates.length} candidates selected for pass 2`)

    // ─────────────────────────────────────────────────────────
    // PASS 2: DEEP MATCHER — recibe el contexto completo del cliente + las candidates,
    // hace ranking detallado.
    // ─────────────────────────────────────────────────────────
    const pass2CallsLines = [
      `\n\n=== CANDIDATE CALLS (pre-screened, deadline ≥ today) ===`,
      `Total: ${candidates.length}`,
      `Format: idx|source|externalId|title|program|typeOfAction|region|budget|deadline`,
      ...candidates.map((c, i) => {
        return [
          i + 1,
          callOriginTag(c),
          c.externalId,
          (c.title || '').slice(0, 120).replace(/\|/g, ' '),
          (c.program || '').slice(0, 80).replace(/\|/g, ' '),
          (c.typeOfAction || '').slice(0, 50).replace(/\|/g, ' '),
          (c.region || '').slice(0, 30).replace(/\|/g, ' '),
          c.budget || '',
          c.closeDate ? c.closeDate.split('T')[0] : '',
        ].join('|')
      }),
    ].join('\n')

    const pass2FullPrompt = clientLines + contextLines + fpLines + wonBlocklist + historyLines + pass2CallsLines

    console.log(`🎯 Pass 2 (deep matcher): ${candidates.length} candidates, promptChars=${pass2FullPrompt.length}`)

    const deepResult = await callClaude(
      ROADMAP_SYSTEM_PROMPT,
      `Build a strategic R+D+i funding roadmap for this client over the next ${horizonText}.

⚠️ HARD REQUIREMENT: Return 10-15 recommendations (NOT fewer than 10 unless candidate list literally has <10 plausible options). The consultant filters manually after — your job is to populate the working set generously, NOT to over-filter. Include borderline candidates with fitScore 50-65 rather than excluding them.

🎯 SOURCE BALANCE (CRITICAL): the roadmap MUST include BOTH:
   - At least 5-8 REAL open/forthcoming calls from the candidate list (Discovery — concrete deadlines)
   - At least 4-6 EVERGREEN calls (recurrent — descriptions start with "[Evergreen ...]")
   Both are PRE-INCLUDED in the candidate list below. Don't pad with evergreen at the expense
   of real opens, and don't ignore evergreen either.

For evergreen calls (cadence permanent or annual), recommendedMonth is an estimate of when
the consultant should start preparation — the actual deadline is flexible/annual.

Apply ELIGIBILITY RULES strictly. If client has WON NEOTEC, NEVER recommend NEOTEC.

⚠️ IDIOMA OBLIGATORIO — TODOS los campos de texto humano del JSON
(executiveSummary, reasoning, applicationGuidance, risks) DEBEN estar
escritos en ESPAÑOL (castellano), sin importar el idioma de las calls
o del contexto. Los nombres oficiales de programas (CDTI PID, EIC
Accelerator, etc.) NO se traducen. NO mezcles idiomas dentro de un
mismo campo.

Return ONLY the JSON object per the schema. No markdown fences, no surrounding text.

${pass2FullPrompt}`,
      7000, // +2000 para acomodar applicationGuidance en 10-15 recs
      'deep-matcher',
    )
    const { text, inputTokens: deepInputTokens, outputTokens, stopReason } = deepResult
    let inputTokens = screenerResult.inputTokens + deepInputTokens
    let totalOutTokens = screenerResult.outputTokens + outputTokens
    console.log(`   ↳ ${outputTokens} out tokens, stop=${stopReason}, total in=${inputTokens}, out=${totalOutTokens}`)
    if (stopReason && stopReason !== 'end_turn') {
      console.warn(`⚠️ Deep matcher stopped unexpectedly: ${stopReason}. Response may be truncated.`)
    }
    let jsonText = text.trim()
    if (jsonText.startsWith('```')) {
      jsonText = jsonText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '')
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let parsed: any
    try {
      parsed = JSON.parse(jsonText)
    } catch (parseErr) {
      console.error('Roadmap: Claude returned invalid JSON:', text.slice(0, 500))
      return res.status(502).json({
        error: 'AI returned invalid JSON',
        raw: text.slice(0, 1500),
      })
    }

    const pass2Translation = await translateParsedJsonToSpanishIfNeeded(
      parsed,
      'generate-roadmap pass 2',
      7000,
    )
    parsed = pass2Translation.parsed
    inputTokens += pass2Translation.inputTokens
    totalOutTokens += pass2Translation.outputTokens

    // ─────────────────────────────────────────────────────────
    // PASS 3: RE-SCORING — analiza cada recommendation individualmente para garantizar
    // consistencia con el endpoint /ai/analyze-call-fit. El multi-pass agent a veces da
    // scores conservadores por dividir atención entre 50 calls; aquí re-score cada una.
    // ─────────────────────────────────────────────────────────
    if (Array.isArray(parsed?.recommendations) && parsed.recommendations.length > 0) {
      console.log(`🎯 Pass 3 (re-scoring): ${parsed.recommendations.length} recommendations…`)
      const rescoreStart = Date.now()
      const rescoredRecs = await Promise.all(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        parsed.recommendations.map(async (rec: any) => {
          // Encuentra la call original en pool (candidates + evergreen)
          const callObj = calls.find(c => c.externalId === rec.callId)
          if (!callObj) {
            console.warn(`   ↳ ${rec.callId}: not in pool, keeping original score`)
            return rec
          }
          try {
            const fitResult = await analyzeCallFitInternal(customer, context, fundingProfile, callObj, timeline)
            return {
              ...rec,
              fitScore: typeof fitResult.parsed.fitScore === 'number' ? fitResult.parsed.fitScore : rec.fitScore,
              reasoning: fitResult.parsed.reasoning || rec.reasoning,
              recommendedMonth: fitResult.parsed.recommendedMonth || rec.recommendedMonth,
              estimatedFundingRange: fitResult.parsed.estimatedFundingRange || rec.estimatedFundingRange,
              risks: fitResult.parsed.risks || rec.risks,
              // Si Pass 3 produce applicationGuidance más detallada la preferimos,
              // si no caemos a la del Pass 2 deep matcher
              applicationGuidance: fitResult.parsed.applicationGuidance || rec.applicationGuidance,
              // TRL ranges: Pass 3 generalmente más afinado, fallback a Pass 2
              expectedStartTRL: typeof fitResult.parsed.expectedStartTRL === 'number' ? fitResult.parsed.expectedStartTRL : rec.expectedStartTRL,
              expectedEndTRL: typeof fitResult.parsed.expectedEndTRL === 'number' ? fitResult.parsed.expectedEndTRL : rec.expectedEndTRL,
              techLineId: fitResult.parsed.techLineId || rec.techLineId,
            }
          } catch (e) {
            console.warn(`   ↳ ${rec.callId}: re-score failed, keeping original`, e instanceof Error ? e.message : '')
            return rec
          }
        })
      )
      // Re-sort por fitScore desc + recompute priorityOrder
      rescoredRecs.sort((a, b) => (b.fitScore ?? 0) - (a.fitScore ?? 0))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rescoredRecs.forEach((r: any, i: number) => { r.priorityOrder = i + 1 })

      // ── AID TYPE PREFERENCE — POST-FILTER en código ──
      // Defensa en profundidad: si el agente no respetó la preferencia del
      // cliente, aplicamos un cap duro al fitScore para que estas recs no
      // dominen la lista.
      const prefs = (fundingProfile?.preferredAidTypes || [])
        .map(p => p.toLowerCase().trim())
        .filter(Boolean)
      if (prefs.length > 0) {
        const classifyInstrument = (rec: typeof rescoredRecs[number]): string => {
          // Heurística por title/program/callId/reasoning
          const callObj = calls.find(c => c.externalId === rec.callId)
          const txt = [
            rec.title, rec.callId, rec.reasoning,
            callObj?.title, callObj?.program, callObj?.description,
            callObj?.typeOfAction,
          ].filter(Boolean).join(' ').toLowerCase()
          // 'mixed' (blended) prevalece sobre 'grant' o 'equity'
          if (/blended\s*finance|grant\s*\+\s*equity|grant\s*and\s*equity/.test(txt)) return 'mixed'
          if (/eic\s*accelerator/.test(txt)) return 'mixed'
          if (/step\s*scale[- ]?up|eic\s*fund|equity[- ]only|investment\s*only|inversion\s*equity/.test(txt)) return 'equity'
          if (/préstamo\s*participativo|prestamo\s*participativo|enisa/.test(txt)) return 'participative'
          if (/préstamo|prestamo|reembolsable|loan|tramo\s*reembolsable|cdti.*lic|cdti.*lica|cdti.*pid|cdti.*cervera|cdti.*liee/.test(txt)) return 'loan'
          // Default: si no detecta otra cosa, asumimos subvención
          return 'grant'
        }

        let penalized = 0
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        rescoredRecs.forEach((r: any) => {
          const inst = classifyInstrument(r)
          if (!prefs.includes(inst)) {
            // No es el tipo preferido → drop hard
            const dropped = Math.min(r.fitScore ?? 100, 50)
            if (r.fitScore > dropped) {
              r.fitScore = dropped
              const tag = '⚠ INSTRUMENTO NO PREFERIDO:'
              if (!r.reasoning?.startsWith(tag)) {
                r.reasoning = `${tag} el cliente prefiere ${prefs.join('/')}, esta convocatoria es de tipo ${inst}. ${r.reasoning || ''}`.trim()
              }
              penalized++
            }
          }
        })
        if (penalized > 0) {
          console.log(`💰 Aid type filter: penalized ${penalized} recs (preferred: ${prefs.join(', ')})`)
          // Re-sort tras penalización
          rescoredRecs.sort((a, b) => (b.fitScore ?? 0) - (a.fitScore ?? 0))
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          rescoredRecs.forEach((r: any, i: number) => { r.priorityOrder = i + 1 })
        }
      }

      // ── SANITIZATION: TRL ranges en cada rec (1-9) ──
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rescoredRecs.forEach((r: any) => {
        const clamp = (n: unknown) => {
          if (typeof n !== 'number' || !Number.isFinite(n)) return undefined
          return Math.max(1, Math.min(9, Math.round(n)))
        }
        r.expectedStartTRL = clamp(r.expectedStartTRL)
        r.expectedEndTRL = clamp(r.expectedEndTRL)
        // Si end < start, swap (agente confundido)
        if (r.expectedStartTRL && r.expectedEndTRL && r.expectedEndTRL < r.expectedStartTRL) {
          [r.expectedStartTRL, r.expectedEndTRL] = [r.expectedEndTRL, r.expectedStartTRL]
        }
        // techLineId debe ser string o null
        if (r.techLineId !== null && typeof r.techLineId !== 'string') r.techLineId = null
      })

      // ── SANITIZATION: garantizar fechas SIEMPRE futuras dentro del horizonte ──
      // Defensa frente a agente que devuelve "2025-XX" o fechas pasadas.
      const today = new Date()
      const minMonth = new Date(today.getFullYear(), today.getMonth() + 1, 1)  // próximo mes
      const maxMonth = new Date(today.getFullYear() + timeline, today.getMonth(), 1)
      const horizonMonths = timeline * 12

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rescoredRecs.forEach((r: any, idx: number) => {
        const m = r.recommendedMonth as string | undefined
        let valid = false
        let recDate: Date | null = null
        if (m && /^\d{4}-\d{2}$/.test(m)) {
          const [y, mm] = m.split('-').map(Number)
          recDate = new Date(y, mm - 1, 1)
          if (recDate >= minMonth && recDate <= maxMonth) valid = true
        }
        if (!valid) {
          // Distribuir uniformemente: rec idx N de M cae en mes proporcional al horizonte
          const monthOffset = 1 + Math.floor(((idx + 1) * horizonMonths) / (rescoredRecs.length + 1))
          const fallback = new Date(today.getFullYear(), today.getMonth() + monthOffset, 1)
          const y = fallback.getFullYear()
          const mm = String(fallback.getMonth() + 1).padStart(2, '0')
          console.warn(`   ↳ Sanitized recommendedMonth for ${r.callId}: "${m}" → "${y}-${mm}"`)
          r.recommendedMonth = `${y}-${mm}`
        }
      })

      parsed.recommendations = rescoredRecs
      const rescoreElapsed = ((Date.now() - rescoreStart) / 1000).toFixed(1)
      console.log(`   ↳ re-scored in ${rescoreElapsed}s`)
    }

    // El origen lo marca la convocatoria de entrada, no la IA (la IA solo distingue
    // EU_PORTAL/BDNS y las añadidas por enlace son MANUAL).
    if (Array.isArray(parsed?.recommendations)) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const rec of parsed.recommendations as any[]) {
        const original = calls.find(c => c.externalId === rec?.callId)
        if (original) rec.source = original.source
      }
    }

    return res.json({
      roadmap: parsed,
      generatedAt: new Date().toISOString(),
      model: CLAUDE_MODEL_FAST,
      tokensUsed: {
        input: inputTokens,
        output: totalOutTokens,
      },
      callsConsidered: calls.length,
      callsScreened: candidates.length,
      timeline,
    })
  } catch (err: any) {
    console.error('Roadmap generation error:', err)
    return res.status(500).json({
      error: err?.message || 'Roadmap generation failed',
    })
  }
})

/* ============================================================
   Spanish output guard — heuristic English detection + retry
   ============================================================ */

const ENGLISH_MARKERS_RE = /\b(the|this|that|with|for|from|which|should|would|could|client|company|funding|project|technology|innovation|research)\b/gi

function looksEnglish(s: unknown): boolean {
  if (typeof s !== 'string' || s.length < 30) return false
  const matches = s.match(ENGLISH_MARKERS_RE) || []
  return matches.length >= 3
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function countEnglishHumanFieldsInParsed(parsed: any): number {
  let count = 0
  if (looksEnglish(parsed?.executiveSummary)) count++
  if (looksEnglish(parsed?.reasoning)) count++
  if (looksEnglish(parsed?.applicationGuidance)) count++
  if (looksEnglish(parsed?.risks)) count++
  if (Array.isArray(parsed?.recommendations)) {
    for (const rec of parsed.recommendations) {
      if (looksEnglish(rec?.reasoning)) count++
      if (looksEnglish(rec?.applicationGuidance)) count++
      if (looksEnglish(rec?.risks)) count++
    }
  }
  return count
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function translateParsedJsonToSpanishIfNeeded(
  parsed: any,
  label: string,
  maxTokens = 1500,
): Promise<{ parsed: any; inputTokens: number; outputTokens: number }> {
  if (!anthropic) return { parsed, inputTokens: 0, outputTokens: 0 }

  const fieldsEnglish = countEnglishHumanFieldsInParsed(parsed)
  if (fieldsEnglish < 1) {
    return { parsed, inputTokens: 0, outputTokens: 0 }
  }

  console.warn(`🌐 ${label}: detected English in ${fieldsEnglish} field(s). Retrying with forced translation…`)
  const retryUserMsg = `El siguiente JSON tiene campos en inglés que DEBEN estar en español. Tradúcelos al castellano manteniendo el significado exacto. NO traduzcas nombres oficiales de programas (CDTI PID, EIC Accelerator, Horizon Europe, NEOTEC, etc.). NO cambies números, fechas, ni el callId. Devuelve SOLO el JSON traducido, mismo schema, sin markdown.

JSON original:
${JSON.stringify(parsed)}`

  const retryStream = anthropic.messages.stream({
    model: CLAUDE_MODEL_FAST,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: retryUserMsg }],
  })
  const retryFinal = await retryStream.finalMessage()
  const retryBlock = retryFinal.content[0]
  const retryText = retryBlock && retryBlock.type === 'text' ? retryBlock.text : ''
  let retryJson = retryText.trim()
  if (retryJson.startsWith('```')) {
    retryJson = retryJson.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '')
  }
  try {
    const reparsed = JSON.parse(retryJson)
    console.log(`🌐 ✓ ${label} retraducido (${retryFinal.usage?.output_tokens} out tokens)`)
    return {
      parsed: { ...parsed, ...reparsed },
      inputTokens: retryFinal.usage?.input_tokens ?? 0,
      outputTokens: retryFinal.usage?.output_tokens ?? 0,
    }
  } catch {
    console.warn(`🌐 ✗ ${label} retry failed to parse JSON, keeping original`)
    return { parsed, inputTokens: 0, outputTokens: 0 }
  }
}

/* ============================================================
   POST /ai/analyze-call-fit
   Análisis del fit de UNA call específica para un cliente.
   Usado cuando el consultor añade una call manualmente al roadmap.
   ============================================================ */

/**
 * Helper interno: analiza el fit de UNA call para un cliente.
 * Usado tanto por el endpoint /ai/analyze-call-fit como por el roadmap (re-scoring pass)
 * para garantizar consistencia entre análisis individuales y roadmap global.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function analyzeCallFitInternal(
  customer: RoadmapPayload['customer'],
  context: RoadmapPayload['context'],
  fundingProfile: RoadmapPayload['fundingProfile'],
  call: RoadmapPayload['calls'][0],
  timeline: number,
): Promise<any> {
  if (!anthropic) throw new Error('Anthropic not configured')

  let companyAgeYears: number | null = null
  if (customer.incorporationDate) {
    const inc = new Date(customer.incorporationDate)
    if (!Number.isNaN(inc.getTime())) {
      companyAgeYears = Math.floor((Date.now() - inc.getTime()) / (365.25 * 86400000))
    }
  }

  const wonProgrammes = (fundingProfile?.fundingHistory || [])
    .filter(h => h.status === 'won')
    .map(h => `${h.name} (${h.organism || '?'} ${h.year})`)

  const trlLines = (fundingProfile?.trlProfile || []).filter(l => l.technology?.trim())
  const trlDetailed = trlLines.length > 0
    ? trlLines.map(l => {
        const roadmap = l.rdRoadmap || l.notes || ''
        const head = `[${l.id}] ${l.technology}: TRL ${l.currentTRL}→${l.targetTRL}`
        return roadmap.trim() ? `${head} {roadmap: ${roadmap.trim().slice(0, 200)}}` : head
      }).join(' | ')
    : ''

  const clientBlock = [
    `Client: ${customer.name || ''} ${customer.company ? `(${customer.company})` : ''}`,
    customer.country && `Country: ${customer.country} · Region: ${customer.region || ''}`,
    customer.companySize && `Size: ${customer.companySize}`,
    companyAgeYears !== null && `Age: ${companyAgeYears} years`,
    customer.description && `Description: ${customer.description.slice(0, 400)}`,
    context?.technologyInnovation && `Tech: ${context.technologyInnovation.slice(0, 300)}`,
    context?.businessModel && `Business: ${context.businessModel.slice(0, 200)}`,
    context?.rdiRoadmap && `R+D+i roadmap: ${context.rdiRoadmap.slice(0, 200)}`,
    trlDetailed && `Technology lines + R&D roadmaps: ${trlDetailed}`,
    fundingProfile?.coFinancingCapacityPercent !== undefined &&
      `Co-financing capacity: ${fundingProfile.coFinancingCapacityPercent}%`,
    fundingProfile?.preferredProjectType && `Project type preference: ${fundingProfile.preferredProjectType}`,
    fundingProfile?.desiredAmountRange && `Desired amount: ${fundingProfile.desiredAmountRange}`,
    fundingProfile?.preferredAidTypes && fundingProfile.preferredAidTypes.length > 0 &&
      `⚠️ Accepted aid types FILTER: ${fundingProfile.preferredAidTypes.join(', ')} — if this call's aid type is NOT in this list, fitScore must drop significantly and risks must explain why.`,
    wonProgrammes.length > 0 && `\n🚫 ALREADY WON (do not propose again): ${wonProgrammes.join(', ')}`,
  ].filter(Boolean).join('\n')

  const callBlock = [
    `Call: ${call.title}`,
    call.source === 'MANUAL'
      ? `ID: ${call.externalId}  ·  Source: ${callOriginTag(call) === 'EU' ? 'European' : 'Spanish'} call added by link (funder: ${call.fundingBody || '?'})`
      : `ID: ${call.externalId}  ·  Source: ${call.source}`,
    `Programme: ${call.program || '?'}`,
    call.typeOfAction && `Type of action: ${call.typeOfAction}`,
    call.region && `Region: ${call.region}`,
    call.budget && `Budget: ${call.budget}`,
    call.closeDate && `Deadline: ${call.closeDate.split('T')[0]}`,
    call.description && `Description: ${call.description.slice(0, 400)}`,
  ].filter(Boolean).join('\n')

  // Si esta call matchea con alguna ficha de programa, inyectamos su contenido
  // como knowledge base autorizativa. Eso da scoring más fino + guidance grounded.
  const fichaBlock = buildFichaPromptBlock({
    title: call.title,
    organism: call.program,
    callId: call.externalId,
    description: call.description,
  })

  const userMsg = `Analyze the FIT of ONE specific funding call for this client.

═══ CLIENT ═══
${clientBlock}

═══ CALL ═══
${callBlock}
${fichaBlock}

TODAY is ${new Date().toISOString().split('T')[0]}. The HORIZON is ${timeline || 2} years.
recommendedMonth MUST be STRICTLY in the FUTURE (≥ next month from today) AND within the horizon.

Return a JSON object EXACTLY matching this schema:
{
  "fitScore": <integer 0-100>,
  "reasoning": "2-3 sentences explaining why this call fits (or does not fit) this client.",
  "recommendedMonth": "YYYY-MM (when to START preparing — STRICTLY FUTURE month, within ${timeline || 2} years of today)",
  "estimatedFundingRange": "human-readable € range (e.g. '€100K-€500K')",
  "risks": "1 sentence about main risk or watchout.",
  "applicationGuidance": "2-3 sentences of CONCRETE strategic advice on how to ORIENT this proposal for THIS client: which tech line to lead with, which angle to emphasize, partner type to seek, what NOT to mention. Specific and actionable.",
  "expectedStartTRL": <integer 1-9 — minimum TRL the client's tech needs to start>,
  "expectedEndTRL": <integer 1-9 — realistic TRL achievable at the end of this project>,
  "techLineId": "<id of the client's tech line this call best serves, or null if generic>",
  "eligibilityFlag": "OK" | "WARNING" | "BLOCKED" (BLOCKED only if hard rules clearly fail, e.g. NEOTEC for ${companyAgeYears && companyAgeYears > 3 ? 'NOT eligible — company exceeds 3y' : 'eligible'})
}

Apply ELIGIBILITY RULES (NEOTEC ≤3y company; if already won, never recommend again; EIC Accelerator SME-only; etc.).
TRL is subjective — never reject solely on TRL.
For TRL-aware sequencing: if call is research-type (Pathfinder, Doctorados, AEI) and client's tech is low TRL → recommend earlier; if call is innovation/scale (Accelerator, Línea Directa) → later in horizon.

⚠️ IDIOMA OBLIGATORIO — TODOS los campos de texto humano del JSON
(reasoning, applicationGuidance, risks) DEBEN estar escritos en
ESPAÑOL (castellano), sin importar el idioma de la call o del contexto.
Los nombres oficiales de programas (CDTI PID, EIC Accelerator, etc.)
NO se traducen. NO mezcles idiomas dentro de un mismo campo.

Return ONLY the JSON, no markdown fences, no surrounding text.`

  const stream = anthropic.messages.stream({
    model: CLAUDE_MODEL_FAST,
    max_tokens: 1500,    // +400 extra: ahora puede usar tips de la ficha para guidance más densa
    system: ROADMAP_SYSTEM_PROMPT,
    messages: [{ role: 'user', content: userMsg }],
  })
  const finalMessage = await stream.finalMessage()
  const firstBlock = finalMessage.content[0]
  const text = firstBlock && firstBlock.type === 'text' ? firstBlock.text : ''

  let jsonText = text.trim()
  if (jsonText.startsWith('```')) {
    jsonText = jsonText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '')
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let parsed: any = JSON.parse(jsonText)
  let inputTokens = finalMessage.usage?.input_tokens ?? 0
  let outputTokens = finalMessage.usage?.output_tokens ?? 0

  const translation = await translateParsedJsonToSpanishIfNeeded(parsed, 'analyze-call-fit', 1500)
  parsed = translation.parsed
  inputTokens += translation.inputTokens
  outputTokens += translation.outputTokens

  return { parsed, inputTokens, outputTokens }
}

app.post('/ai/analyze-call-fit', requireAuth, async (req, res) => {
  if (!anthropic) {
    return res.status(503).json({ error: 'AI not configured.' })
  }

  const { customer, context, fundingProfile, call, timeline } = (req.body || {}) as RoadmapPayload & {
    call: RoadmapPayload['calls'][0]
  }

  if (!customer || !call) {
    return res.status(400).json({ error: 'customer and call are required.' })
  }

  try {
    const result = await analyzeCallFitInternal(customer, context, fundingProfile, call, timeline)
    return res.json({
      fit: result.parsed,
      analyzedAt: new Date().toISOString(),
      model: CLAUDE_MODEL_FAST,
      tokensUsed: { input: result.inputTokens, output: result.outputTokens },
    })
  } catch (err: any) {
    console.error('analyze-call-fit error:', err)
    return res.status(500).json({ error: err?.message || 'analyze failed' })
  }
})

/* ============================================================
   GET /ai/fichas
   Catálogo público de programas que el agente reconoce con detalle.
   Solo devuelve metadatos (frontmatter), no el contenido completo
   de cada ficha (eso queda como contexto interno del agente).
   ============================================================ */
app.get('/ai/fichas', requireAuth, (_req, res) => {
  const fichas = getFichasIndex()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mapped = fichas.map((f: any) => ({
    slug: f.slug,
    organisms: f.frontmatter?.organisms || [],
    aliases: f.frontmatter?.aliases || [],
    aliasCount: (f.frontmatter?.aliases || []).length,
    aidType: f.frontmatter?.aid_type ?? f.frontmatter?.aid_type_internacional ?? null,
    regime: f.frontmatter?.regime ?? null,
    aidObject: f.frontmatter?.aid_object ?? null,
    sectorBound: f.frontmatter?.sector_bound ?? null,
    targetCompany: f.frontmatter?.target_company ?? null,
    collaborationRequired: f.frontmatter?.collaboration_required ?? false,
    internationalRequired: f.frontmatter?.international_required ?? false,
    convocatoriaTipo: f.frontmatter?.convocatoria_tipo ?? null,
    lastUpdated: f.frontmatter?.last_updated ?? f.frontmatter?.fiche_review_date ?? null,
    similarAlternatives: f.frontmatter?.similar_alternatives ?? [],
    exclusiveWith: f.frontmatter?.exclusive_with ?? [],
    sourceUrls: f.frontmatter?.source_urls ?? {},
  }))
  // Total aliases para stats
  const totalAliases = mapped.reduce((sum, f) => sum + f.aliasCount, 0)
  res.json({
    count: mapped.length,
    totalAliases,
    fichas: mapped.sort((a, b) => a.slug.localeCompare(b.slug)),
  })
})

/* ============================================================
   POST /ai/extract-trl-lines
   Extrae líneas tecnológicas + roadmap I+D estructurado a partir
   del contexto del cliente (technologyInnovation, businessModel,
   rdiRoadmap). Devuelve [{technology, currentTRL, targetTRL,
   rdRoadmap}] que el usuario puede aplicar o editar.
   ============================================================ */
const TRL_EXTRACT_PROMPT = `You are an R+D+i consultant who reads a client profile and identifies
distinct technology lines the company is working on, with their current
maturity level (TRL) and a roadmap of milestones to reach a target TRL.

═══════════════════════════════════════════════════════════════════
CRITICAL — SECTOR ANCHORING
═══════════════════════════════════════════════════════════════════
EVERY technology line and EVERY milestone in the roadmap MUST be
explicitly anchored to the CLIENT'S SECTOR / BUSINESS DOMAIN
(e.g. logistics, agrifood, healthcare, fintech, energy, mobility…).

Identify the sector from the 'Client sector' field and the description.
Then for each line:

  ✗ NEVER return generic labels like:
      "IoT energy traceability and certification"
      "Quantum-ready logistics architecture"
      "ML-based optimization platform"

  ✓ ALWAYS contextualize to the sector:
      "IoT energy traceability in last-mile logistics operations"
      "Quantum-ready route optimization for urban delivery fleets"
      "ML-based multimodal route optimization for parcel delivery"

The same rule applies to the roadmap: each milestone must mention
the client's actual product / market / use case, not abstract
technology demonstrations.

═══════════════════════════════════════════════════════════════════

You receive the client's context (technology description, business model,
R+D+i roadmap). Extract 1 to 4 DISTINCT technology lines.

For EACH line, infer:
- technology: short label (5-10 words) of the tech line, INCLUDING
  the sector-specific context (e.g. "IoT energy traceability for
  logistics fleets", not just "IoT energy traceability"). Write in
  the language of the client context (typically Spanish).
- currentTRL (1-9): present maturity. If unclear, estimate from cues:
  · "validated with pilot client" → 6-7
  · "prototype in lab" → 4
  · "concept proven" → 3
  · "preparing first commercial unit" → 8
  · "already in production for clients" → 9
- targetTRL (1-9): realistic level to reach in the next 2-3 years (the
  roadmap horizon of the client).
- rdRoadmap: 2-4 milestones IN PROSE separated by ' / ' that take the
  tech from currentTRL to targetTRL. Each milestone must reference
  the client's real product, partners or use case (NOT generic lab
  validation). Use verbatim info from the context when available
  (real milestones, dates, partners, deliverables).
  Example for a logistics client:
    "validar prototipo de optimización de rutas con flota piloto de
     Cargoffer en Madrid (TRL 6) / integrar API con sistemas de
     transportistas (TRL 7) / certificar interoperabilidad
     end-to-end con redes europeas (TRL 8)"

If the client describes ONE main technology line, return just one.
If they have clearly separate parallel tech lines, return them separately.
NEVER invent technologies the client doesn't mention.
NEVER return a technology label that could fit any sector — if you
can't anchor it to the client's domain, drop it.

Return JSON EXACTLY:
{
  "lines": [
    { "technology": "...", "currentTRL": <int>, "targetTRL": <int>, "rdRoadmap": "..." }
  ]
}
No markdown, no surrounding text.`

app.post('/ai/extract-trl-lines', requireAuth, async (req, res) => {
  if (!anthropic) {
    return res.status(503).json({ error: 'AI not configured.' })
  }
  const { customer, context } = (req.body || {}) as {
    customer?: { name?: string; company?: string; description?: string; category?: string }
    context?: {
      technologyInnovation?: string
      businessModel?: string
      rdiRoadmap?: string
      companyOverview?: string
      competitiveAdvantage?: string
      ipStrategy?: string
    }
  }
  if (!context?.technologyInnovation && !context?.rdiRoadmap) {
    return res.status(400).json({
      error: 'No client context available. Please fill in technologyInnovation and/or rdiRoadmap before extracting.',
    })
  }
  try {
    // Inferimos un "sector hint" muy explícito a partir de category +
    // primeras frases de description / companyOverview para que el modelo
    // tenga ABSOLUTAMENTE claro a qué dominio anclar cada línea TRL.
    const sectorBits = [
      customer?.category,
      customer?.description?.split(/[.!?]/)[0],
      context.companyOverview?.split(/[.!?]/)[0],
    ].filter(Boolean).map(s => String(s).trim()).filter(Boolean)
    const sectorHint = sectorBits.length > 0
      ? `\n⚠ CLIENT SECTOR (anchor every tech line and roadmap milestone here): ${sectorBits.join(' · ')}\n`
      : ''

    const userBlock = [
      customer?.name && `Client: ${customer.name}${customer.company ? ` (${customer.company})` : ''}`,
      customer?.category && `Client sector: ${customer.category}`,
      customer?.description && `Description: ${customer.description.slice(0, 800)}`,
      sectorHint,
      context.companyOverview && `\n=== Company overview ===\n${context.companyOverview.slice(0, 800)}`,
      context.technologyInnovation && `\n=== Technology / Innovation ===\n${context.technologyInnovation.slice(0, 1800)}`,
      context.businessModel && `\n=== Business model ===\n${context.businessModel.slice(0, 800)}`,
      context.competitiveAdvantage && `\n=== Competitive advantage ===\n${context.competitiveAdvantage.slice(0, 500)}`,
      context.ipStrategy && `\n=== IP strategy ===\n${context.ipStrategy.slice(0, 400)}`,
      context.rdiRoadmap && `\n=== R+D+i roadmap ===\n${context.rdiRoadmap.slice(0, 1800)}`,
      `\n\nREMEMBER: every "technology" label and every roadmap milestone MUST mention the client's sector or product. Drop any tech line you can't anchor to this client's domain.`,
    ].filter(Boolean).join('\n')

    const stream = anthropic.messages.stream({
      model: CLAUDE_MODEL_FAST,
      max_tokens: 1500,
      system: TRL_EXTRACT_PROMPT,
      messages: [{ role: 'user', content: userBlock }],
    })
    const finalMessage = await stream.finalMessage()
    const firstBlock = finalMessage.content[0]
    const text = firstBlock && firstBlock.type === 'text' ? firstBlock.text : ''
    let jsonText = text.trim()
    if (jsonText.startsWith('```')) {
      jsonText = jsonText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '')
    }
    let parsed
    try {
      parsed = JSON.parse(jsonText)
    } catch {
      return res.status(502).json({ error: 'AI returned invalid JSON', raw: text.slice(0, 800) })
    }
    // Sanitización mínima
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const lines = (parsed?.lines || []).map((l: any) => ({
      technology: String(l.technology || '').slice(0, 120).trim(),
      currentTRL: Math.max(1, Math.min(9, Math.round(Number(l.currentTRL) || 1))),
      targetTRL: Math.max(1, Math.min(9, Math.round(Number(l.targetTRL) || 9))),
      rdRoadmap: String(l.rdRoadmap || '').slice(0, 800).trim(),
    })).filter((l: { technology: string }) => l.technology.length > 0)
    return res.json({
      lines,
      extractedAt: new Date().toISOString(),
      model: CLAUDE_MODEL_FAST,
      tokensUsed: {
        input: finalMessage.usage?.input_tokens ?? 0,
        output: finalMessage.usage?.output_tokens ?? 0,
      },
    })
  } catch (err: unknown) {
    console.error('extract-trl-lines error:', err)
    return res.status(500).json({ error: err instanceof Error ? err.message : 'extract failed' })
  }
})

/* ============================================================
   POST /ai/generate-call-ficha
   Genera una ficha comercial estructurada de una convocatoria a
   partir de los documentos subidos (orden de bases, convocatoria,
   workprogramme, application guide…) y datos base de la call.
   ============================================================ */

const CALL_FICHA_SYSTEM_PROMPT = `Eres un consultor senior de Álamos Innovación, especializado en
financiación pública de I+D+i. Tu tarea es extraer y estructurar la
información clave de una convocatoria a partir de la documentación oficial
(orden de bases, resolución de convocatoria, workprogramme, application
guide o equivalente).

El objetivo es generar una FICHA COMERCIAL que se usará para:
1) Enviar a clientes potenciales y orientar sus decisiones de aplicación.
2) Publicar en la web/blog de Álamos como contenido de valor.

RESPONDE SIEMPRE EN ESPAÑOL (incluso si los documentos están en inglés —
traduce los conceptos clave, pero conserva nombres propios de programas,
acrónimos y URLs literalmente).

Devuelve un único objeto JSON con la siguiente estructura EXACTA. Todos los
campos string pueden estar vacíos ('') si no hay información en los docs.
Los campos array pueden ser []:

{
  "title": "<nombre oficial del programa, ej. 'NEOTEC 2026'>",
  "subtitle": "<subtitulo corto que resuma esencia, ej. 'Subvención para EBTs en fase semilla'>",
  "year": "<año de convocatoria, ej. '2026'>",
  "organism": "<organismo convocante, ej. 'CDTI', 'AEI', 'Comisión Europea (EISMEA)'>",
  "managingEntity": "<entidad gestora si distinta, vacío si igual>",
  "legalFramework": "<plan/marco normativo, ej. 'Plan Estatal 2024-2027' o 'Horizon Europe Pilar III' o 'PRTR Componente 12'>",
  "regime": "<régimen de concesión, ej. 'Concurrencia competitiva' o 'Concurrencia no competitiva (orden de llegada)'>",
  "callBudget": "<presupuesto total convocatoria con €, ej. '20,4 M€' o '90 M€ (ampliable)'>",
  "aboutCall": "<2-4 frases describiendo objeto/finalidad de la convocatoria. Tono claro, comercial>",
  "thematicAreas": ["<área 1>", "<área 2>", ...],
  "submissionPeriod": "<plazo en texto, ej. 'Del 14/04/2026 al 14/05/2026 a las 12:00'>",
  "deadline": "<fecha límite ISO YYYY-MM-DD si la puedes extraer, '' si no>",
  "beneficiaries": ["<categoría 1: pequeñas EBT>", "<categoría 2>", ...],
  "excludedBeneficiaries": ["<categoría no elegible 1>", ...],
  "projectFeatures": {
    "duration": "<ej. '12 o 24 meses' / 'Máx 36 meses'>",
    "budgetMin": "<ej. '175.000 €' o ''>",
    "budgetMax": "<ej. '750.000 €' o ''>",
    "consortium": "<descripción consorcio si aplica, ej. 'Mín. 2 entidades, líder PYME, máx 70% por participante' o ''>",
    "geographic": "<ámbito geográfico, ej. 'Una única CCAA' o 'Mín. 2 CCAA elegibles' o 'Internacional EUREKA' o ''>",
    "trl": "<rango TRL final esperado, ej. 'TRL 5-6' o ''>"
  },
  "aidFeatures": {
    "type": "<'Subvención' | 'Préstamo' | 'Mixta (subvención + préstamo)' | 'Otra'>",
    "intensity": "<intensidad máxima, ej. 'Hasta 70% (85% con doctor)' o 'Hasta el 95% del presupuesto en préstamo'>",
    "maxAmount": "<importe máximo por beneficiario/proyecto, ej. '250.000 €' o '15 M€'>",
    "minAmount": "<importe mínimo si aplica>",
    "advancePayment": "<descripción anticipo, ej. 'Hasta 60% anticipado sin garantías' o ''>"
  },
  "eligibleCosts": ["<concepto 1: Personal>", "<concepto 2: Equipamiento>", ...],
  "nonEligibleCosts": ["<concepto 1: IVA>", ...],
  "payment": "<descripción del pago/anticipos en 1-2 frases>",
  "guarantees": "<descripción garantías requeridas, '' si no aplica>",
  "evaluationCriteria": {
    "minScore": "<puntuación mínima para ser financiable, ej. '60 puntos' o ''>",
    "criteria": [
      {"name": "<criterio 1>", "weight": "<%>", "description": "<descripción>"},
      ...
    ]
  },
  "novelties": ["<novedad respecto convocatorias anteriores 1>", ...],
  "alamosCommentary": "<2-3 frases con tu análisis estratégico desde la óptica de Álamos: a quién encaja, particularidades a vigilar, tips de presentación. Solo si los docs te dan base — no inventes>",
  "sourceUrls": {
    "legalBasis": "<URL orden de bases (BOE) si aparece>",
    "callOrder": "<URL resolución/orden convocatoria>",
    "programWeb": "<URL ficha web del programa>",
    "applicationGuide": "<URL guía solicitante si aparece>"
  }
}

Reglas estrictas:
- NUNCA inventes datos. Si el documento no lo dice, deja vacío.
- Importes siempre con formato europeo (€, punto miles, coma decimales).
- Fechas siempre dd/mm/aaaa en submissionPeriod (en deadline ISO YYYY-MM-DD).
- Sé conciso pero específico. Cita cifras exactas cuando aparezcan.
- Si el documento es muy largo, prioriza secciones: objeto, beneficiarios,
  presupuesto, costes, plazos, criterios.
- Para aboutCall y alamosCommentary, usa tono profesional pero accesible
  (cliente final, no técnico de UE).

NO incluyas markdown, NO incluyas texto fuera del JSON, NO incluyas \`\`\`.`

interface CallFichaPayload {
  call: {
    id?: string
    name?: string
    title?: string
    program?: string
    fundingBody?: string
    aidType?: string
    openDate?: string
    closeDate?: string
    deadline?: string
    budget?: string
    description?: string
    url?: string
  }
  documents: Array<{ name: string; text: string }>
}

app.post('/ai/generate-call-ficha', requireAuth, async (req, res) => {
  if (!anthropic) {
    return res.status(503).json({ error: 'AI not configured.' })
  }

  const { call, documents } = (req.body || {}) as CallFichaPayload

  if (!call || (!call.name && !call.title)) {
    return res.status(400).json({ error: 'call.name or call.title is required.' })
  }
  if (!documents || !Array.isArray(documents) || documents.length === 0) {
    return res.status(400).json({
      error: 'At least one document is required to generate the ficha.',
    })
  }

  // Limites defensivos por doc para no rebasar context window
  const MAX_DOC_CHARS = 25_000
  const MAX_TOTAL_CHARS = 90_000

  const cleanedDocs = documents
    .filter(d => d && typeof d.text === 'string' && d.text.trim().length > 0)
    .map(d => ({
      name: (d.name || 'documento').slice(0, 200),
      text: d.text.slice(0, MAX_DOC_CHARS),
    }))

  if (cleanedDocs.length === 0) {
    return res.status(400).json({ error: 'No documents with text content provided.' })
  }

  // Trim total
  let totalChars = 0
  const trimmedDocs: Array<{ name: string; text: string }> = []
  for (const d of cleanedDocs) {
    const remaining = MAX_TOTAL_CHARS - totalChars
    if (remaining <= 200) break
    const slice = d.text.length > remaining ? d.text.slice(0, remaining) : d.text
    trimmedDocs.push({ name: d.name, text: slice })
    totalChars += slice.length
  }

  try {
    const baseSection = `=== DATOS BASE DE LA CALL (Discovery / KB / manual) ===
Título: ${call.name || call.title || ''}
Programa: ${call.program || ''}
Organismo: ${call.fundingBody || ''}
Tipo ayuda (preliminar): ${call.aidType || ''}
Fecha apertura: ${call.openDate || ''}
Fecha cierre: ${call.closeDate || call.deadline || ''}
Presupuesto convocatoria: ${call.budget || ''}
URL: ${call.url || ''}
${call.description ? `\nDescripción base:\n${call.description.slice(0, 1500)}` : ''}`

    const docsSection = trimmedDocs
      .map((d, i) => `=== DOCUMENTO ${i + 1}: ${d.name} ===\n${d.text}`)
      .join('\n\n')

    const userContent = `Genera una FICHA COMERCIAL completa para esta convocatoria, extrayendo los datos de los documentos oficiales adjuntos. Usa los datos base como pista pero PRIORIZA siempre lo que dicen los documentos.

${baseSection}

${docsSection}

Devuelve el JSON con la estructura exacta del system prompt.`

    const message = await anthropic.messages.create({
      model: CLAUDE_MODEL, // Sonnet — necesitamos comprensión profunda y estructuración
      max_tokens: 4500,
      system: CALL_FICHA_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: userContent }],
    })

    const firstBlock = message.content[0]
    const text = firstBlock && firstBlock.type === 'text' ? firstBlock.text : ''
    let jsonText = text.trim()
    if (jsonText.startsWith('```')) {
      jsonText = jsonText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '')
    }

    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(jsonText)
    } catch (parseErr) {
      console.error('Claude returned invalid JSON for ficha:', text.slice(0, 500))
      return res.status(502).json({
        error: 'AI returned invalid JSON',
        raw: text.slice(0, 1500),
      })
    }

    return res.json({
      ficha: parsed,
      generatedAt: new Date().toISOString(),
      model: CLAUDE_MODEL,
      tokensUsed: {
        input: message.usage?.input_tokens ?? 0,
        output: message.usage?.output_tokens ?? 0,
      },
      trace: {
        documentsReceived: documents.length,
        documentsUsed: trimmedDocs.length,
        totalChars,
      },
    })
  } catch (err: unknown) {
    console.error('generate-call-ficha error:', err)
    return res.status(500).json({
      error: err instanceof Error ? err.message : 'generate failed',
    })
  }
})

/* ============================================================
   POST /ai/improve-proposal-idea
   Mejora textos de una idea de propuesta + sugiere estructura WPs
   si está incompleta. Devuelve la misma estructura mejorada.
   ============================================================ */

const PROPOSAL_IDEA_PROMPT = `Eres consultor senior I+D+i en Álamos Innovación.
Mejora una IDEA DE PROPUESTA y devuelve UN ÚNICO objeto JSON válido.

Reglas estrictas:
- 'objective' y 'mainInnovation' son el corazón de la idea. Reescríbelos
  con tono profesional, español técnico y claro, frases completas y
  precisas. Si vienen vacíos, ambiguos o mal expresados, REFORMÚLALOS
  COMPLETAMENTE con la mejor versión profesional que puedas, partiendo
  del resto de información (partners, WPs, cliente). Nunca devuelvas
  texto vacío en estos dos campos.
- Si workPackages está vacío, propón 3-4 WPs coherentes (nombre "WP1: ...",
  3-4 tasks "T1.1: ...", 2-3 deliverables "D1.1: ..."). Para WPs nuevos
  usa ids "wp-new-1", "wp-new-2".
- Si workPackages ya tiene contenido, solo mejora la redacción CONSERVANDO
  ids y orden.
- NO inventes partners (devuélvelos tal cual).
- NO cambies durationMonths ni initialTrl.
- Genera 'milestones': lista de 4-7 hitos del calendario. Cada hito tiene
  name, month (1..durationMonths) y responsible (nombre EXACTO de UNO de
  los partners). NUNCA pongas "Álamos", "Álamos Innovación" ni similar
  como responsible — los responsables del proyecto son los partners. Si
  no hay partners en la idea, deja milestones como [].
- CRÍTICO: responde SOLO con JSON parseable. Sin markdown, sin \`\`\`, sin
  texto antes ni después. Escapa comillas dentro de strings. No trailing
  commas.

Schema exacto:
{"objective":"...","mainInnovation":"...","initialTrl":N,"partners":[{"id":"...","type":"customer|external","name":"...","web":"...","role":"..."}],"durationMonths":N,"workPackages":[{"id":"...","name":"...","tasks":["..."],"deliverables":["..."]}],"milestones":[{"name":"...","month":N,"responsible":"NombreSocioExacto"}]}`

/** Extrae el primer objeto JSON de una respuesta Claude (markdown, preámbulo, etc.). */
function extractJsonObject(raw: string): string {
  let t = raw.trim()
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) t = fence[1].trim()
  const start = t.indexOf('{')
  const end = t.lastIndexOf('}')
  if (start >= 0 && end > start) t = t.slice(start, end + 1)
  return t
}

function parseProposalIdeaJson(raw: string): Record<string, unknown> | null {
  const candidates = [
    extractJsonObject(raw),
    extractJsonObject(raw).replace(/,\s*([}\]])/g, '$1'),
  ]
  for (const jsonText of candidates) {
    try {
      const parsed = JSON.parse(jsonText)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch { /* try next */ }
  }
  return null
}

/** Fusiona respuesta IA con idea original — conserva TRL, duración y partners si faltan. */
function mergeProposalIdea(
  original: {
    objective?: string
    mainInnovation?: string
    initialTrl?: number
    partners?: unknown[]
    durationMonths?: number
    workPackages?: unknown[]
  },
  parsed: Record<string, unknown>,
): Record<string, unknown> {
  const partners = Array.isArray(parsed.partners) && parsed.partners.length > 0
    ? parsed.partners
    : (original.partners || [])
  const workPackages = Array.isArray(parsed.workPackages)
    ? parsed.workPackages
    : (original.workPackages || [])

  // Nombres de partners válidos para validar 'responsible' en milestones
  const partnerNames = (partners as Array<Record<string, unknown>>)
    .map(p => (typeof p?.name === 'string' ? p.name.trim() : ''))
    .filter(Boolean)

  // Sanitiza milestones: descarta cualquiera cuyo responsible sea
  // Álamos / Álamos Innovación / Teresa Álamos, o que no coincida con
  // ningún partner. Si tras filtrar quedan 0, devolvemos [] y el
  // frontend hace fallback (asigna rotando por partners).
  let milestones: unknown[] = []
  if (Array.isArray(parsed.milestones)) {
    milestones = parsed.milestones
      .map(m => (m && typeof m === 'object') ? (m as Record<string, unknown>) : null)
      .filter((m): m is Record<string, unknown> => !!m)
      .map(m => {
        const name = typeof m.name === 'string' ? m.name.trim() : ''
        const month = Number(m.month) || 1
        let responsible = typeof m.responsible === 'string' ? m.responsible.trim() : ''
        // Bloquea Álamos como responsable — el agente a veces se cuela
        if (/^(t(eresa)?\s*)?[áa]lamos\b/i.test(responsible)) {
          // intenta sustituir por el primer partner real
          responsible = partnerNames[0] || ''
        }
        // Si no coincide con ningún partner, intenta match flojo
        if (responsible && partnerNames.length > 0 && !partnerNames.includes(responsible)) {
          const match = partnerNames.find(p =>
            p.toLowerCase().includes(responsible.toLowerCase()) ||
            responsible.toLowerCase().includes(p.toLowerCase()),
          )
          if (match) responsible = match
          else responsible = partnerNames[0]  // fallback
        }
        return { name, month, responsible }
      })
      .filter(m => m.name)  // descarta hitos sin nombre
  }

  return {
    objective: typeof parsed.objective === 'string' && parsed.objective.trim()
      ? parsed.objective.trim()
      : (original.objective || ''),
    mainInnovation: typeof parsed.mainInnovation === 'string' && parsed.mainInnovation.trim()
      ? parsed.mainInnovation.trim()
      : (original.mainInnovation || ''),
    initialTrl: typeof original.initialTrl === 'number' ? original.initialTrl : Number(parsed.initialTrl) || 4,
    durationMonths: typeof original.durationMonths === 'number'
      ? original.durationMonths
      : Number(parsed.durationMonths) || 24,
    partners,
    workPackages,
    milestones,
  }
}

app.post('/ai/improve-proposal-idea', requireAuth, async (req, res) => {
  if (!anthropic) {
    return res.status(503).json({ error: 'AI not configured.' })
  }
  const { customer, idea } = (req.body || {}) as {
    customer?: { id?: string; name?: string }
    idea?: {
      objective?: string
      mainInnovation?: string
      initialTrl?: number
      partners?: unknown[]
      durationMonths?: number
      workPackages?: unknown[]
    }
  }

  if (!idea || !idea.objective || !idea.mainInnovation) {
    return res.status(400).json({ error: 'idea.objective and idea.mainInnovation are required.' })
  }

  try {
    const userMsg = `Cliente: ${customer?.name || '(sin cliente especificado)'}

IDEA DE PROPUESTA actual (en bruto, por mejorar):

${JSON.stringify(idea, null, 2)}

Mejora los textos según las reglas del system prompt y devuelve el JSON
con la misma estructura.`

    // Usar Haiku (FAST) para mantener el response time bajo. Sonnet tarda
    // 25-50s con payloads completos y Cloudflare/Render tira 502 Bad Gateway.
    // Haiku 4.5 responde en ~8-12s y la calidad para redacción comercial es
    // más que suficiente.
    const message = await anthropic.messages.create({
      model: CLAUDE_MODEL_FAST,
      max_tokens: 4096,
      system: PROPOSAL_IDEA_PROMPT,
      messages: [{ role: 'user', content: userMsg }],
    })

    const firstBlock = message.content[0]
    const text = firstBlock && firstBlock.type === 'text' ? firstBlock.text : ''
    if (message.stop_reason === 'max_tokens') {
      console.warn('improve-proposal-idea: response truncated (max_tokens)')
    }

    let parsed = parseProposalIdeaJson(text)

    // Retry: pedir JSON válido si el primer intento falló
    if (!parsed) {
      console.warn('improve-proposal-idea: invalid JSON, retrying fix pass…', text.slice(0, 300))
      const fixMessage = await anthropic.messages.create({
        model: CLAUDE_MODEL_FAST,
        max_tokens: 4096,
        messages: [{
          role: 'user',
          content: `Convierte el siguiente texto en UN objeto JSON válido (proposal idea schema).
Sin markdown. Sin comentarios. Mismo contenido, solo formato JSON correcto:

${text.slice(0, 12000)}`,
        }],
      })
      const fixBlock = fixMessage.content[0]
      const fixText = fixBlock && fixBlock.type === 'text' ? fixBlock.text : ''
      parsed = parseProposalIdeaJson(fixText)
      if (!parsed) {
        console.error('improve-proposal-idea: invalid JSON after retry', fixText.slice(0, 500))
        return res.status(502).json({
          error: 'AI returned invalid JSON',
          hint: 'Reintenta o usa Continuar sin IA',
          raw: fixText.slice(0, 1000),
        })
      }
    }

    const merged = mergeProposalIdea(idea, parsed)

    return res.json({
      idea: merged,
      improvedAt: new Date().toISOString(),
      model: CLAUDE_MODEL_FAST,
      tokensUsed: {
        input: message.usage?.input_tokens ?? 0,
        output: message.usage?.output_tokens ?? 0,
      },
    })
  } catch (err: unknown) {
    console.error('improve-proposal-idea error:', err)
    return res.status(500).json({
      error: err instanceof Error ? err.message : 'improve failed',
    })
  }
})

/* ============================================================
   FUNDING MAP PÚBLICO (web www.alamosinnovacion.com/[lang]/ayudas)
   ------------------------------------------------------------
   El CRM decide qué convocatorias se publican (auto: High en fecha;
   manual: publicar/despublicar) y sube la lista completa aquí.
   Se guarda en AppData (id 'public-funding-map') → sin migraciones.
   GET público filtra SIEMPRE las vencidas, aunque el CRM no haya
   vuelto a subir la lista.
   ============================================================ */

const FUNDING_MAP_ID = 'public-funding-map'

type PublicFundingCall = {
  id: string
  /** MANUAL = añadida en Discovery con «Add by link». */
  source: 'EU_PORTAL' | 'BDNS' | 'MANUAL'
  title: string
  body: string
  programme?: string
  ambito: 'EU' | 'NACIONAL' | 'REGIONAL'
  typeOfAction?: string
  openDate?: string
  closeDate?: string
  budget?: string
  url: string
  summary?: string
  publishedAt?: string
  /** Título oficial completo cuando `title` es el corto (BDNS). */
  officialTitle?: string
}

function sanitizePublicCall(raw: unknown): PublicFundingCall | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)
  const id = str(r.id, 200)
  const title = str(r.title, 400)
  const url = str(r.url, 600)
  if (!id || !title || !url || !/^https?:\/\//i.test(url)) return null
  const source = r.source === 'EU_PORTAL' || r.source === 'MANUAL' ? r.source : 'BDNS'
  const ambito = r.ambito === 'EU' || r.ambito === 'REGIONAL' ? r.ambito : 'NACIONAL'
  const fallbackBody = source === 'EU_PORTAL'
    ? 'European Commission'
    : source === 'MANUAL'
      ? (() => { try { return new URL(url).hostname.replace(/^www\./, '') } catch { return 'Funding body' } })()
      : 'Administración Pública'
  return {
    id,
    source,
    title,
    body: str(r.body, 200) || fallbackBody,
    programme: str(r.programme, 300),
    ambito,
    typeOfAction: str(r.typeOfAction, 160),
    openDate: str(r.openDate, 40),
    closeDate: str(r.closeDate, 40),
    budget: str(r.budget, 60),
    url,
    summary: str(r.summary, 900),
    publishedAt: str(r.publishedAt, 40),
    officialTitle: str(r.officialTitle, 600),
  }
}

const isStillOpen = (c: PublicFundingCall): boolean => {
  if (!c.closeDate) return true
  const t = Date.parse(c.closeDate)
  return Number.isNaN(t) || t >= Date.now() - 86400000
}

// La piden la web (Mapa de ayudas) y Colabora a menudo: se sirve la misma respuesta durante 60 s
let publicMapCache: { at: number; body: string } | null = null
const PUBLIC_MAP_TTL_MS = 60_000

app.put('/discovery/published', requireAuth, async (req, res) => {
  const { calls } = (req.body || {}) as { calls?: unknown[] }
  if (!Array.isArray(calls)) {
    return res.status(400).json({ error: 'calls[] is required.' })
  }
  const clean = calls
    .slice(0, 800)
    .map(sanitizePublicCall)
    .filter((c): c is PublicFundingCall => !!c)
  try {
    const record = await prisma.appData.upsert({
      where: { id: FUNDING_MAP_ID },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      create: { id: FUNDING_MAP_ID, data: { calls: clean } as any },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      update: { data: { calls: clean } as any },
      select: { updatedAt: true },
    })
    publicMapCache = null
    return res.json({ ok: true, count: clean.length, updatedAt: record.updatedAt })
  } catch (error) {
    console.error('Failed to save funding map:', error)
    return res.status(500).json({ error: 'Failed to save funding map.' })
  }
})

app.get('/public/funding-map', async (_req, res) => {
  if (publicMapCache && Date.now() - publicMapCache.at < PUBLIC_MAP_TTL_MS) {
    res.set('Cache-Control', 'public, max-age=300')
    res.type('application/json')
    return res.send(publicMapCache.body)
  }
  try {
    const record = await prisma.appData.findUnique({ where: { id: FUNDING_MAP_ID } })
    const data = (record?.data || {}) as { calls?: unknown[] }
    const calls = (Array.isArray(data.calls) ? data.calls : [])
      .map(sanitizePublicCall)
      .filter((c): c is PublicFundingCall => !!c && isStillOpen(c))
      .sort((a, b) => {
        const ta = a.closeDate ? Date.parse(a.closeDate) : NaN
        const tb = b.closeDate ? Date.parse(b.closeDate) : NaN
        if (Number.isNaN(ta) && Number.isNaN(tb)) return 0
        if (Number.isNaN(ta)) return 1
        if (Number.isNaN(tb)) return -1
        return ta - tb
      })
    const body = JSON.stringify({ updatedAt: record?.updatedAt ?? null, count: calls.length, calls })
    publicMapCache = { at: Date.now(), body }
    res.set('Cache-Control', 'public, max-age=300')
    res.type('application/json')
    return res.send(body)
  } catch (error) {
    console.error('Failed to read funding map:', error)
    return res.status(500).json({ error: 'Failed to read funding map.' })
  }
})

/* ============================================================
   COLABORA · Administración desde el CRM (solo rol Admin)
   ------------------------------------------------------------
   Los usuarios externos de Colabora NO pasan por aquí: usan la web
   (www.alamosinnovacion.com/[lang]/colabora) con su propia sesión y el
   usuario de BD colabora_app, que solo ve el esquema "colabora".
   Estas rutas usan la conexión del CRM y requieren rol Admin.
   ============================================================ */

type ColaboraAdminReq = express.Request & { auth?: AuthPayload }

const colaboraEvent = async (actor: string, action: string, resource: string | null, detail: unknown) => {
  try {
    await prisma.$executeRawUnsafe(
      'INSERT INTO colabora.events (actor, action, resource, detail) VALUES ($1, $2, $3, $4::jsonb)',
      actor, action, resource, JSON.stringify(detail ?? {}),
    )
  } catch (err) {
    console.warn('[colabora] event log failed:', err)
  }
}

/** Genera (o rota) la contraseña del usuario de BD restringido y devuelve la cadena para Vercel. */
app.post('/admin/colabora/db-credentials', requireAdmin, async (req: ColaboraAdminReq, res) => {
  try {
    const password = crypto.randomBytes(32).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 36)
    if (!/^[A-Za-z0-9]{24,}$/.test(password)) throw new Error('password generation failed')
    await prisma.$executeRawUnsafe(`ALTER ROLE colabora_app WITH LOGIN PASSWORD '${password}'`)
    const dbUrl = new URL(process.env.DATABASE_URL || '')
    let host = dbUrl.hostname
    // En Render, DATABASE_URL usa el host interno ("dpg-xxx-a"); Vercel necesita el externo.
    if (!host.includes('.')) host = `${host}.${process.env.RENDER_PG_REGION || 'oregon'}-postgres.render.com`
    const connectionString = `postgresql://colabora_app:${password}@${host}:${dbUrl.port || '5432'}${dbUrl.pathname}?sslmode=require`
    await colaboraEvent(`admin:${req.auth?.email || '?'}`, 'db_credentials_rotated', null, {})
    return res.json({ connectionString })
  } catch (error) {
    console.error('colabora db-credentials error:', error)
    return res.status(500).json({ error: 'No se pudieron generar las credenciales.' })
  }
})

app.get('/admin/colabora/overview', requireAdmin, async (_req, res) => {
  try {
    const byState = await prisma.$queryRawUnsafe<Array<{ state: string; n: number }>>(
      'SELECT state, count(*)::int AS n FROM colabora.listings GROUP BY state',
    )
    const [{ accounts, suspended, pending, support, linkedin }] = await prisma.$queryRawUnsafe<Array<{
      accounts: number; suspended: number; pending: number; support: number; linkedin: number
    }>>(
      `SELECT
         (SELECT count(*)::int FROM colabora.accounts) AS accounts,
         (SELECT count(*)::int FROM colabora.accounts WHERE status = 'suspended') AS suspended,
         (SELECT count(*)::int FROM colabora.listings WHERE state = 'pendiente' OR review_pending) AS pending,
         (SELECT count(*)::int FROM colabora.listings WHERE wants_support) AS support,
         (SELECT count(*)::int FROM colabora.listings WHERE linkedin_authorized AND state = 'publicado') AS linkedin`,
    )
    // Fase 2 (solicitudes): si la migración aún no está aplicada, cifras a 0
    let requestsPending = 0, connections = 0, reportsOpen = 0
    try {
      const [r] = await prisma.$queryRawUnsafe<Array<{ requestsPending: number; connections: number; reportsOpen: number }>>(
        `SELECT
           (SELECT count(*)::int FROM colabora.contact_requests WHERE status = 'pendiente') AS "requestsPending",
           (SELECT count(*)::int FROM colabora.contact_requests WHERE status = 'aceptada') AS connections,
           (SELECT count(*)::int FROM colabora.reports WHERE status = 'abierta') AS "reportsOpen"`,
      )
      ;({ requestsPending, connections, reportsOpen } = r)
    } catch { /* sin tablas de fase 2 */ }
    return res.json({ byState, accounts, suspended, pending, support, linkedin, requestsPending, connections, reportsOpen })
  } catch (error) {
    console.error('colabora overview error:', error)
    return res.status(500).json({ error: 'Colabora no está inicializado todavía.' })
  }
})

/** Solicitudes de contacto y denuncias (solo lectura para administración, con motivo registrado). */
app.get('/admin/colabora/requests', requireAdmin, async (_req, res) => {
  try {
    const requests = await prisma.$queryRawUnsafe<unknown[]>(
      `SELECT r.id, r.status, r.created_at, r.responded_at, r.listing_title, r.call_title, r.message,
              ra.email AS requester_email, oa.email AS owner_email, l.public_id
         FROM colabora.contact_requests r
         JOIN colabora.accounts ra ON ra.id = r.requester_id
         JOIN colabora.accounts oa ON oa.id = r.owner_id
         LEFT JOIN colabora.listings l ON l.id = r.listing_id
        ORDER BY r.created_at DESC LIMIT 500`,
    )
    const reports = await prisma.$queryRawUnsafe<unknown[]>(
      `SELECT rp.id, rp.reason, rp.status, rp.created_at, a.email AS reporter_email,
              r.listing_title, r.status AS request_status, l.public_id
         FROM colabora.reports rp
         LEFT JOIN colabora.accounts a ON a.id = rp.reporter_id
         LEFT JOIN colabora.contact_requests r ON r.id = rp.request_id
         LEFT JOIN colabora.listings l ON l.id = rp.listing_id
        ORDER BY rp.created_at DESC LIMIT 200`,
    )
    return res.json({ requests, reports })
  } catch (error) {
    console.error('colabora requests error:', error)
    return res.status(500).json({ error: 'Las solicitudes aún no están disponibles (despliega el backend).' })
  }
})

app.post('/admin/colabora/reports/:id/status', requireAdmin, async (req: ColaboraAdminReq, res) => {
  const id = String(req.params.id || '')
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'id inválido' })
  try {
    const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `UPDATE colabora.reports SET status = 'revisada' WHERE id = $1::uuid RETURNING id`,
      id,
    )
    if (rows.length === 0) return res.status(404).json({ error: 'No encontrado' })
    await colaboraEvent(`admin:${req.auth?.email || '?'}`, 'report_reviewed', id, {})
    return res.json({ ok: true })
  } catch (error) {
    console.error('colabora report status error:', error)
    return res.status(500).json({ error: 'No se pudo actualizar.' })
  }
})

app.get('/admin/colabora/listings', requireAdmin, async (req, res) => {
  const filter = String(req.query.filter || 'all')
  const where =
    filter === 'pending' ? `WHERE (l.state = 'pendiente' OR l.review_pending)` :
    filter === 'published' ? `WHERE l.state = 'publicado'` :
    filter === 'support' ? `WHERE l.wants_support` :
    filter === 'linkedin' ? `WHERE l.linkedin_authorized` :
    ''
  const base = `SELECT l.id, l.public_id, l.call_id, l.call_title, l.call_programme, l.call_close_date, l.mode, l.collab_type,
              l.title, l.summary, l.details, l.specialties, l.phase, l.state, l.close_reason,
              l.review_flags, l.review_pending, l.published_snapshot, l.entity_label, l.contact_name,
              l.contact_email, l.contact_phone, l.wants_support, l.linkedin_authorized,
              l.created_at, l.updated_at, l.published_at, l.closed_at, a.email AS account_email, a.status AS account_status`
  const fase3 = `, l.linkedin_authorized_at, l.linkedin_authorized_text, l.support_status,
              p.entity_name AS profile_entity_name, p.country AS profile_country, p.phone AS profile_phone`
  // Mensaje al autor al rechazar o retirar (migración colabora_admin_message)
  const adminMessage = `, l.language, l.admin_message, l.admin_message_at`
  const from = `FROM colabora.listings l JOIN colabora.accounts a ON a.id = l.account_id
         LEFT JOIN colabora.profiles p ON p.account_id = l.account_id
         ${where}
         ORDER BY l.updated_at DESC LIMIT 500`
  try {
    let rows: unknown[] = []
    // De lo más reciente a lo más antiguo, por si alguna migración aún no está aplicada
    for (const cols of [`${fase3}${adminMessage}`, fase3, '']) {
      try {
        rows = await prisma.$queryRawUnsafe<unknown[]>(`${base}${cols} ${from}`)
        break
      } catch (err) {
        if (!cols) throw err
      }
    }
    return res.json({ listings: rows })
  } catch (error) {
    console.error('colabora listings error:', error)
    return res.status(500).json({ error: 'No se pudieron cargar los anuncios.' })
  }
})

app.post('/admin/colabora/listings/:id/action', requireAdmin, async (req: ColaboraAdminReq, res) => {
  const { action, reason, message, notify } = (req.body || {}) as {
    action?: string
    reason?: string
    /** Mensaje al autor (rechazar / retirar): lo ve en «Mis anuncios» y, si notify, le llega por correo */
    message?: string
    notify?: boolean
  }
  const id = String(req.params.id || '')
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'id inválido' })

  // Reabrir un anuncio cerrado o rechazado (p. ej. cerrado por error): ver colaboraReopen.ts
  if (action === 'reopen') {
    try {
      const out = await prisma.$transaction(async (tx) => {
        const [row] = await tx.$queryRawUnsafe<ReopenRow[]>(REOPEN_READ_SQL, id)
        if (!row) return { status: 404 as const }
        const plan = reopenPlan(row)
        if (!plan) return { status: 409 as const }
        await tx.$executeRawUnsafe(REOPEN_UPDATE_SQL, id, plan.next, plan.reviewPending)
        const restored = plan.restore && plan.anchor ? await tx.$executeRawUnsafe(RESTORE_REQUESTS_SQL, id, plan.anchor) : 0
        return { status: 200 as const, from: row.state, plan, restored }
      })
      if (out.status === 404) return res.status(404).json({ error: 'No encontrado' })
      if (out.status === 409) return res.status(409).json({ error: 'Solo se pueden reabrir anuncios cerrados o rechazados.' })
      await colaboraEvent(`admin:${req.auth?.email || '?'}`, 'listing_reopen', id, {
        from: out.from,
        state: out.plan.next,
        restored: out.restored,
      })
      return res.json({
        ok: true,
        state: out.plan.next,
        restored: out.restored,
        acceptUntilPast: out.plan.acceptUntilPast,
        callClosed: out.plan.callClosed,
      })
    } catch (error) {
      console.error('colabora listing reopen error:', error)
      return res.status(500).json({ error: 'No se pudo reabrir el anuncio.' })
    }
  }

  const adminMessage = cleanAdminMessage(message)
  const sql: Record<string, string> = {
    approve: `UPDATE colabora.listings l SET state = 'publicado', review_flags = '{}', review_pending = false,
                published_snapshot = colabora.public_snapshot(l), published_at = COALESCE(l.published_at, now()),
                updated_at = now() WHERE id = $1::uuid RETURNING id`,
    reject: `UPDATE colabora.listings SET state = 'rechazado', review_pending = false, close_reason = $2,
               admin_message = $3, admin_message_at = CASE WHEN $3::text IS NULL THEN admin_message_at ELSE now() END,
               updated_at = now() WHERE id = $1::uuid RETURNING id`,
    pause: `UPDATE colabora.listings SET state = 'pausado', updated_at = now() WHERE id = $1::uuid RETURNING id`,
    retire: `UPDATE colabora.listings SET state = 'cerrado', close_reason = 'retirado_admin', closed_at = now(),
               admin_message = $2, admin_message_at = CASE WHEN $2::text IS NULL THEN admin_message_at ELSE now() END,
               updated_at = now() WHERE id = $1::uuid RETURNING id`,
    // Difusión manual supervisada: no cambia el anuncio, solo deja constancia de qué
    // versión pública se compartió y cuándo (requiere autorización y anuncio publicado)
    // y que la versión publicada sea exactamente la que el autor autorizó
    linkedin_shared: `SELECT id FROM colabora.listings
                       WHERE id = $1::uuid AND linkedin_authorized AND state = 'publicado' AND published_snapshot IS NOT NULL
                         AND linkedin_authorized_text = (published_snapshot->>'title') || E'\\n' || (published_snapshot->>'summary')`,
  }
  if (!action || !sql[action]) return res.status(400).json({ error: 'acción no válida' })
  try {
    const params: unknown[] =
      action === 'reject' ? [id, validModerationReason(reason), adminMessage] :
      action === 'retire' ? [id, adminMessage] :
      [id]
    const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(sql[action], ...params)
    if (rows.length === 0) return res.status(404).json({ error: 'No encontrado' })
    if (action === 'retire' || action === 'reject') {
      // Un anuncio retirado deja de admitir solicitudes: las pendientes caducan
      await prisma.$executeRawUnsafe(
        `UPDATE colabora.contact_requests SET status = 'caducada', updated_at = now() WHERE listing_id = $1::uuid AND status = 'pendiente'`,
        id,
      ).catch(() => { /* sin tablas de fase 2 */ })
    }
    // Aviso al autor por correo con el mensaje (si se pidió). Si falla, la acción ya está hecha.
    let notified = false
    let notifyError: string | undefined
    if ((action === 'reject' || action === 'retire') && notify && adminMessage) {
      try {
        const [author] = await prisma.$queryRawUnsafe<Array<{ email: string; language: string | null; title: string; call_title: string | null }>>(
          `SELECT a.email, l.language, l.title, l.call_title
             FROM colabora.listings l JOIN colabora.accounts a ON a.id = l.account_id
            WHERE l.id = $1::uuid`,
          id,
        )
        if (!author?.email) throw new Error('author not found')
        const provider = await sendMail(moderationMail({
          to: author.email,
          lang: author.language,
          kind: action,
          title: author.title,
          callTitle: author.call_title,
          message: adminMessage,
        }))
        notified = true
        await recordMailStatus({ ok: true, context: 'colabora', provider })
      } catch (err) {
        notifyError = mailErrorMessage(err)
        console.error('colabora moderation email failed:', notifyError)
        await recordMailStatus({ ok: false, context: 'colabora', error: notifyError, hint: mailErrorHint(notifyError) })
      }
    }
    const detail: Record<string, unknown> = {
      reason: action === 'reject' ? validModerationReason(reason) : reason || null,
      ...(action === 'reject' || action === 'retire' ? { messageToAuthor: Boolean(adminMessage), notified } : {}),
    }
    if (action === 'linkedin_shared') {
      const snap = await prisma.$queryRawUnsafe<Array<{ title: string | null; summary: string | null }>>(
        `SELECT published_snapshot->>'title' AS title, published_snapshot->>'summary' AS summary
           FROM colabora.listings WHERE id = $1::uuid`,
        id,
      )
      detail.sharedVersion = { title: snap[0]?.title || null, summary: snap[0]?.summary || null }
    }
    await colaboraEvent(`admin:${req.auth?.email || '?'}`, `listing_${action}`, id, detail)
    return res.json({ ok: true, notified, ...(notifyError ? { notifyError, notifyHint: mailErrorHint(notifyError) } : {}) })
  } catch (error) {
    console.error('colabora listing action error:', error)
    return res.status(500).json({ error: 'No se pudo aplicar la acción.' })
  }
})

/** Solicitudes de apoyo profesional: marcar como pasada al CRM o descartada. */
app.post('/admin/colabora/listings/:id/support', requireAdmin, async (req: ColaboraAdminReq, res) => {
  const id = String(req.params.id || '')
  const { status } = (req.body || {}) as { status?: string }
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'id inválido' })
  if (!['pendiente', 'en_crm', 'descartada'].includes(String(status))) return res.status(400).json({ error: 'estado no válido' })
  try {
    const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
      'UPDATE colabora.listings SET support_status = $2 WHERE id = $1::uuid AND wants_support RETURNING id', id, status,
    )
    if (rows.length === 0) return res.status(404).json({ error: 'No encontrado' })
    await colaboraEvent(`admin:${req.auth?.email || '?'}`, `support_${status}`, id, {})
    return res.json({ ok: true })
  } catch (error) {
    console.error('colabora support status error:', error)
    return res.status(500).json({ error: 'No se pudo actualizar (¿migración de fase 3 aplicada?).' })
  }
})

/** Métricas agregadas (sin datos personales). */
app.get('/admin/colabora/metrics', requireAdmin, async (_req, res) => {
  const q = async <T,>(sql: string): Promise<T[]> => {
    try {
      return await prisma.$queryRawUnsafe<T[]>(sql)
    } catch (err) {
      console.warn('[colabora] metrics query failed:', err instanceof Error ? err.message : err)
      return []
    }
  }
  try {
    const [byCall, bySpecialty, byMode, byType, byState, requestsByStatus, outcomes, closeReasons, viewsBySource, viewsByDay, alertsByCall] = await Promise.all([
      q<{ call_title: string; busco: number; ofrezco: number; total: number }>(
        `SELECT call_title,
                count(*) FILTER (WHERE mode = 'busco')::int AS busco,
                count(*) FILTER (WHERE mode = 'ofrezco')::int AS ofrezco,
                count(*)::int AS total
           FROM colabora.listings WHERE state <> 'borrador'
          GROUP BY call_title ORDER BY total DESC LIMIT 20`),
      q<{ specialty: string; n: number }>(
        `SELECT s AS specialty, count(*)::int AS n
           FROM colabora.listings, unnest(specialties) s WHERE state <> 'borrador'
          GROUP BY s ORDER BY n DESC LIMIT 20`),
      q<{ mode: string; n: number }>(`SELECT mode, count(*)::int AS n FROM colabora.listings WHERE state <> 'borrador' GROUP BY mode`),
      q<{ collab_type: string; n: number }>(`SELECT collab_type, count(*)::int AS n FROM colabora.listings WHERE state <> 'borrador' GROUP BY collab_type`),
      q<{ state: string; n: number }>(`SELECT state, count(*)::int AS n FROM colabora.listings GROUP BY state`),
      q<{ status: string; n: number }>(`SELECT status, count(*)::int AS n FROM colabora.contact_requests GROUP BY status`),
      // Una respuesta por parte de cada conexión (aceptada o cortada); sin respuesta = «desconocido»
      q<{ outcome: string; n: number }>(
        `SELECT o AS outcome, count(*)::int AS n FROM (
           SELECT COALESCE(requester_outcome, 'desconocido') AS o FROM colabora.contact_requests WHERE status IN ('aceptada', 'revocada')
           UNION ALL
           SELECT COALESCE(owner_outcome, 'desconocido') FROM colabora.contact_requests WHERE status IN ('aceptada', 'revocada')) t
          GROUP BY o ORDER BY n DESC`),
      q<{ reason: string; n: number }>(
        `SELECT COALESCE(close_reason, '—') AS reason, count(*)::int AS n
           FROM colabora.listings WHERE state = 'cerrado' GROUP BY 1 ORDER BY n DESC`),
      q<{ source: string; n: number }>(`SELECT source, sum(views)::int AS n FROM colabora.listing_views GROUP BY source ORDER BY n DESC`),
      q<{ day: string; n: number }>(
        `SELECT to_char(day, 'YYYY-MM-DD') AS day, sum(views)::int AS n FROM colabora.listing_views
          WHERE day >= current_date - 29 GROUP BY day ORDER BY day`),
      // Personas que siguen cada convocatoria (alertas de nuevos anuncios)
      q<{ call_title: string; n: number }>(
        `SELECT COALESCE(call_title, call_id) AS call_title, count(*)::int AS n
           FROM colabora.call_alerts GROUP BY 1 ORDER BY n DESC LIMIT 20`),
    ])
    const answered = requestsByStatus
      .filter((r: { status: string }) => ['aceptada', 'rechazada'].includes(r.status))
      .reduce((sum: number, r: { n: number }) => sum + r.n, 0)
    const accepted = requestsByStatus.find((r: { status: string }) => r.status === 'aceptada')?.n || 0
    return res.json({
      byCall, bySpecialty, byMode, byType, byState, requestsByStatus, outcomes, closeReasons, viewsBySource, viewsByDay, alertsByCall,
      acceptanceRate: answered > 0 ? accepted / answered : null,
    })
  } catch (error) {
    console.error('colabora metrics error:', error)
    return res.status(500).json({ error: 'No se pudieron calcular las métricas.' })
  }
})

app.get('/admin/colabora/accounts', requireAdmin, async (_req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe<unknown[]>(
      `SELECT a.id, a.email, a.status, a.created_at, a.last_login_at,
              p.contact_name, p.entity_name, p.entity_type, p.country,
              (SELECT count(*)::int FROM colabora.listings l WHERE l.account_id = a.id) AS listings
         FROM colabora.accounts a LEFT JOIN colabora.profiles p ON p.account_id = a.id
        ORDER BY a.created_at DESC LIMIT 500`,
    )
    return res.json({ accounts: rows })
  } catch (error) {
    console.error('colabora accounts error:', error)
    return res.status(500).json({ error: 'No se pudieron cargar los usuarios.' })
  }
})

app.post('/admin/colabora/accounts/:id/status', requireAdmin, async (req: ColaboraAdminReq, res) => {
  const id = String(req.params.id || '')
  const { status, reason } = (req.body || {}) as { status?: string; reason?: string }
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'id inválido' })
  if (status !== 'active' && status !== 'suspended') return res.status(400).json({ error: 'estado no válido' })
  try {
    const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
      'UPDATE colabora.accounts SET status = $2 WHERE id = $1::uuid RETURNING id', id, status,
    )
    if (rows.length === 0) return res.status(404).json({ error: 'No encontrado' })
    if (status === 'suspended') {
      await prisma.$executeRawUnsafe('DELETE FROM colabora.sessions WHERE account_id = $1::uuid', id)
    }
    await colaboraEvent(`admin:${req.auth?.email || '?'}`, `account_${status}`, id, { reason: reason || null })
    return res.json({ ok: true })
  } catch (error) {
    console.error('colabora account status error:', error)
    return res.status(500).json({ error: 'No se pudo cambiar el estado.' })
  }
})

/* ============================================================
   POST /ai/qualify-discovery-calls
   Cualifica un lote de convocatorias de Discovery (BDNS) para el
   perfil de Álamos Innovación: banda high/medium/low/excluded +
   motivo corto + flag de concesión directa.
   Lote máx. 25 → Haiku responde en ~10-15s (lejos del timeout).
   ============================================================ */

/** Regla común para el título corto que se muestra en la web (BDNS publica la resolución entera). */
const SHORT_TITLE_RULE = `título corto para mostrar en la web, en español y de 60 caracteres como máximo: nombre del programa o de la línea de ayuda + año + organismo abreviado, separados por « · ». Ejemplos: «INNTERCONECTA-STEP 2026 · CDTI», «GoToMarket 2026 · Junta de Extremadura», «Ayudas a proyectos de I+D 2026 · Galicia». Nunca empieces por «Resolución», «Orden», «Extracto» o «Acuerdo», ni incluyas fechas de firma ni «por la que se aprueba». Si el título ya es corto y claro, devuélvelo igual.`

/** Limpia el título corto que devuelve la IA. */
const cleanShortTitle = (v: unknown): string => {
  const s = String(v || '').replace(/[«»"“”]/g, '').replace(/\s+/g, ' ').trim()
  if (!s || /^(resoluci[oó]n|orden|extracto|acuerdo)\b/i.test(s)) return ''
  return s.slice(0, 80)
}

const QUALIFY_DISCOVERY_PROMPT = `Eres analista senior de financiación pública en Álamos Innovación, consultora de I+D+i en España que prepara y gestiona solicitudes COMPETITIVAS para empresas (pymes, startups, empresas de base tecnológica, industria) y, en consorcio, para universidades y centros de investigación.

Para cada convocatoria asigna una banda de relevancia para la consultora:
- "high": convocatoria competitiva que financia proyectos de I+D, innovación tecnológica, transferencia de tecnología, startups o empresas de base tecnológica, digitalización avanzada (IA, datos, ciberseguridad, industria 4.0) o talento investigador vinculado a empresa (Torres Quevedo, doctorados industriales). Encaje directo: la consultora podría preparar la solicitud para un cliente.
- "medium": encaje parcial o indirecto: beneficiarios solo universidades u organismos públicos de investigación, clústeres o agrupaciones empresariales innovadoras, innovación no tecnológica, internacionalización, eficiencia energética o economía circular con componente tecnológico, formación especializada en I+D.
- "low": relación débil con I+D+i (inversión productiva genérica, empleo, comercio, turismo, modernización sin innovación).
- "excluded": fuera de perfil (cultura, deporte, servicios sociales, educación no investigadora, ayuntamientos o entidades locales como únicos beneficiarios, agricultura o ganadería ordinaria, eventos, becas de estudio) o sin posibilidad de presentar solicitud (beneficiario predeterminado).

"directAward": true SOLO si nadie puede presentar solicitud: subvención nominativa, concesión a una entidad concreta con nombre, aportación o transferencia a un organismo público, encargo a medio propio (en BDNS suele figurar como "Concesión directa - instrumental"). OJO: varias comunidades (p. ej. Extremadura) convocan ayudas "en régimen de concesión directa" con convocatoria pública y plazo, que cualquier empresa que cumpla los requisitos puede solicitar hasta agotar el crédito (en BDNS suele figurar como "Concesión directa - canónica"): eso NO es directAward (false) y se valora como cualquier otra convocatoria. Si directAward es true, band = "excluded".

"reason": 1-2 frases en español (máximo 35 palabras) que expliquen qué financia y por qué tiene ese encaje. No repitas el título.

"shortTitle": ${SHORT_TITLE_RULE}

Responde SOLO con JSON válido, sin markdown:
{"results":[{"id":"...","band":"high|medium|low|excluded","directAward":false,"reason":"...","shortTitle":"..."}]}`

app.post('/ai/qualify-discovery-calls', requireAuth, async (req, res) => {
  if (!anthropic) {
    return res.status(503).json({ error: 'AI not configured.' })
  }
  const { calls } = (req.body || {}) as {
    calls?: Array<{
      id?: string
      title?: string
      organism?: string
      ambito?: string
      typeOfAction?: string
      budget?: string
      closeDate?: string
    }>
  }
  if (!Array.isArray(calls) || calls.length === 0) {
    return res.status(400).json({ error: 'calls[] is required.' })
  }
  const batch = calls
    .filter(c => c && typeof c.id === 'string' && c.id)
    .slice(0, 25)
  const validIds = new Set(batch.map(c => String(c.id)))

  const lines = batch.map(c => [
    `id: ${c.id}`,
    `título: ${String(c.title || '').slice(0, 320)}`,
    c.organism ? `organismo: ${String(c.organism).slice(0, 200)}` : '',
    c.ambito ? `ámbito: ${c.ambito}` : '',
    c.typeOfAction ? `tipo: ${String(c.typeOfAction).slice(0, 160)}` : '',
    c.budget ? `presupuesto: ${c.budget}` : '',
    c.closeDate ? `plazo: ${String(c.closeDate).slice(0, 10)}` : '',
  ].filter(Boolean).join(' | ')).join('\n')

  try {
    const message = await anthropic.messages.create({
      model: CLAUDE_MODEL_FAST,
      max_tokens: Math.min(4000, 200 + batch.length * 110),
      system: QUALIFY_DISCOVERY_PROMPT,
      messages: [{ role: 'user', content: `Convocatorias a cualificar (${batch.length}):\n\n${lines}` }],
    })
    const firstBlock = message.content[0]
    const text = firstBlock && firstBlock.type === 'text' ? firstBlock.text : ''

    let parsed: { results?: unknown } | null = null
    for (const candidate of [extractJsonObject(text), extractJsonObject(text).replace(/,\s*([}\]])/g, '$1')]) {
      try { parsed = JSON.parse(candidate); break } catch { /* try next */ }
    }
    if (!parsed || !Array.isArray(parsed.results)) {
      console.warn('qualify-discovery-calls: invalid JSON', text.slice(0, 300))
      return res.status(502).json({ error: 'AI returned invalid JSON' })
    }

    const BANDS = new Set(['high', 'medium', 'low', 'excluded'])
    const results = (parsed.results as Array<Record<string, unknown>>)
      .map(r => {
        const id = String(r?.id || '')
        const directAward = r?.directAward === true
        let band = String(r?.band || '').toLowerCase()
        if (directAward) band = 'excluded'
        const reason = String(r?.reason || '').replace(/\s+/g, ' ').trim().slice(0, 300)
        const shortTitle = cleanShortTitle(r?.shortTitle)
        return { id, band, directAward, reason, shortTitle }
      })
      .filter(r => validIds.has(r.id) && BANDS.has(r.band))

    return res.json({
      results,
      model: CLAUDE_MODEL_FAST,
      qualifiedAt: new Date().toISOString(),
      tokensUsed: {
        input: message.usage?.input_tokens ?? 0,
        output: message.usage?.output_tokens ?? 0,
      },
    })
  } catch (err: unknown) {
    console.error('qualify-discovery-calls error:', err)
    return res.status(500).json({ error: err instanceof Error ? err.message : 'qualify failed' })
  }
})

/* ============================================================
   POST /discovery/from-url   («Add by link» de Discovery)
   Body: { url }. Lee la página de la convocatoria (solo direcciones
   públicas; ver callFromUrl.ts) y la IA extrae título, organismo,
   programa, ámbito, plazos y presupuesto. No guarda nada: el CRM
   enseña el resultado para revisarlo y lo añade él.
   ============================================================ */
app.post('/discovery/from-url', requireAuth, async (req, res) => {
  const url = typeof req.body?.url === 'string' ? req.body.url.trim() : ''
  if (!url || url.length > 2000) {
    return res.status(400).json({ error: 'Paste the link of the call.', code: 'invalid_url' })
  }
  const ai: AiCall | null = anthropic
    ? async (system, user) => {
        const message = await anthropic.messages.create({
          model: CLAUDE_MODEL_FAST,
          max_tokens: 1500,
          system,
          messages: [{ role: 'user', content: user }],
        })
        const firstBlock = message.content[0]
        return {
          text: firstBlock && firstBlock.type === 'text' ? firstBlock.text : '',
          inputTokens: message.usage?.input_tokens,
          outputTokens: message.usage?.output_tokens,
        }
      }
    : null
  try {
    const result = await readCallFromUrl(url, ai)
    return res.json({ ...result, model: CLAUDE_MODEL_FAST })
  } catch (err: unknown) {
    if (err instanceof LinkError) {
      return res.status(err.status).json({ code: err.code, error: err.message, ...(err.extra || {}) })
    }
    console.error('discovery/from-url error:', err)
    return res.status(500).json({ code: 'failed', error: 'The page could not be read. Fill the fields by hand.' })
  }
})

/* ============================================================
   POST /ai/short-titles
   Títulos cortos para convocatorias BDNS ya publicadas en la web
   (las nuevas los reciben al cualificarse). Lote máx. 25.
   ============================================================ */

app.post('/ai/short-titles', requireAuth, async (req, res) => {
  if (!anthropic) return res.status(503).json({ error: 'AI not configured.' })
  const { calls } = (req.body || {}) as { calls?: Array<{ id?: string; title?: string; organism?: string }> }
  if (!Array.isArray(calls) || calls.length === 0) return res.status(400).json({ error: 'calls[] is required.' })
  const batch = calls.filter(c => c && typeof c.id === 'string' && c.id && c.title).slice(0, 25)
  const validIds = new Set(batch.map(c => String(c.id)))
  const lines = batch
    .map(c => [`id: ${c.id}`, `título: ${String(c.title).slice(0, 400)}`, c.organism ? `organismo: ${String(c.organism).slice(0, 200)}` : '']
      .filter(Boolean).join(' | '))
    .join('\n')
  try {
    const message = await anthropic.messages.create({
      model: CLAUDE_MODEL_FAST,
      max_tokens: Math.min(2000, 100 + batch.length * 50),
      system: `Para cada convocatoria de ayudas públicas españolas, escribe "shortTitle": ${SHORT_TITLE_RULE}\n\nResponde SOLO con JSON válido, sin markdown:\n{"results":[{"id":"...","shortTitle":"..."}]}`,
      messages: [{ role: 'user', content: `Convocatorias (${batch.length}):\n\n${lines}` }],
    })
    const firstBlock = message.content[0]
    const text = firstBlock && firstBlock.type === 'text' ? firstBlock.text : ''
    let parsed: { results?: unknown } | null = null
    try {
      parsed = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
    } catch {
      parsed = null
    }
    if (!parsed || !Array.isArray(parsed.results)) return res.status(502).json({ error: 'AI returned invalid JSON' })
    const results = (parsed.results as Array<Record<string, unknown>>)
      .map(r => ({ id: String(r?.id || ''), shortTitle: cleanShortTitle(r?.shortTitle) }))
      .filter(r => validIds.has(r.id) && r.shortTitle)
    return res.json({ results })
  } catch (err) {
    console.error('short-titles error:', err)
    return res.status(500).json({ error: 'No se pudieron generar los títulos.' })
  }
})

/* ============================================================
   DISCOVERY — Sync de calls desde EU Funding Portal y BDNS
   ============================================================ */

type DiscoverySource = 'EU_PORTAL' | 'BDNS'
type ExternalStatus = 'open' | 'forthcoming' | 'closed' | 'unknown'

interface NormalizedCall {
  externalId: string
  source: DiscoverySource
  title: string
  fundingBody: string
  program: string
  typeOfAction?: string
  openDate?: string
  closeDate?: string
  budget?: string
  externalStatus: ExternalStatus
  url: string
  description?: string
  geographicScope?: 'European' | 'National' | 'Regional' | 'International'
  aidType?: 'Grant' | 'Loan' | 'Mixed' | 'Tax Credit'
  actionable: boolean
  region?: string
  /** Relevancia I+D+i score 0-100. EU automáticamente 100. BDNS calculado por keywords + organismos. */
  rdiScore?: number
  /** Razones del score (debug/transparencia para el agente del Roadmap). */
  rdiReasons?: string[]
  /** Versión del cálculo de rdiScore (el CRM vuelve a pedir las fichas si cambia). */
  scoreVersion?: number
}

/** Súbelo cuando cambien las listas o reglas de calculateRdiScore (y BDNS_SCORE_VERSION en el CRM). */
const RDI_SCORE_VERSION = 2

/* ----------------------------------------------------------
   Heurística "actionable" para detectar I+D+i en BDNS
   ---------------------------------------------------------- */

const RDI_KEYWORDS_INCLUDE = [
  'i+d', 'i+d+i', 'idi', 'innovaci', 'investigaci', 'desarrollo tecnológico',
  'tecnologi', 'cientific', 'startup', 'spin-off', 'patent', 'horizon', 'doctorad',
  'doctoral', 'transferencia', 'emprend', 'biomedic', 'biotec', 'aeroespac',
  'aerospace', 'climate', 'energy', 'digital twin', 'inteligencia artificial',
  'artificial intelligence', 'machine learning', 'sostenibilidad', 'cleantech',
]

const RDI_KEYWORDS_EXCLUDE = [
  'ayuntamiento', 'concejal', 'grup municipal', 'becas escolar', 'libros de texto',
  'transporte escolar', 'comedor', 'cultural', 'deportes', 'asociaci',
  'reformas', 'rehabilitación de vivienda', 'social', 'inclusi', 'mayor', 'familia',
  'protecci', 'igualdad', 'fiesta', 'turismo rural', 'agraria', 'pesca',
  'distrito', 'urbanismo', 'medio rural', 'comerci', 'cooperativ', 'fiesta',
  'religios',
]

function isActionable(title: string, body: string): boolean {
  const text = `${title} ${body}`.toLowerCase()
  const hasInclude = RDI_KEYWORDS_INCLUDE.some(k => text.includes(k))
  const hasExclude = RDI_KEYWORDS_EXCLUDE.some(k => text.includes(k))
  // Actionable si hay keyword positiva y NO hay negativa
  return hasInclude && !hasExclude
}

/* ============================================================
   R+D+i RELEVANCE SCORER
   Calcula un score 0-100 indicando cuán relevante es una call
   para I+D+i. EU automáticamente 100 (todo el portal es I+D+i+E).
   BDNS analiza keywords + organismos + programas conocidos.
   Usado como input filter por el Roadmap module.
   ============================================================ */

const RDI_STRONG_ORGS = [
  { kw: 'cdti', label: 'CDTI' },
  { kw: 'agencia estatal de investigación', label: 'Agencia Estatal de Investigación' },
  { kw: 'agencia estatal de investigacion', label: 'AEI' },
  { kw: 'instituto de salud carlos iii', label: 'ISCIII' },
  { kw: 'isciii', label: 'ISCIII' },
  { kw: 'idae', label: 'IDAE' },
  { kw: 'enisa', label: 'ENISA' },
  { kw: 'incibe', label: 'INCIBE' },
  { kw: 'red.es', label: 'RED.es' },
  { kw: 'ministerio de ciencia', label: 'Ministerio Ciencia' },
  { kw: 'ministerio de universidades', label: 'Ministerio Universidades' },
  { kw: 'icex', label: 'ICEX' },
  { kw: 'eoi', label: 'EOI' },
]

const RDI_STRONG_KEYWORDS = [
  { kw: 'i+d+i', label: 'I+D+i' },
  { kw: 'i+d', label: 'I+D' },
  { kw: 'i+i', label: 'I+i' },
  { kw: ' idi ', label: 'IDI' },
  { kw: 'investigación', label: 'investigación' },
  { kw: 'investigacion', label: 'investigación' },
  { kw: 'desarrollo tecnológico', label: 'desarrollo tecnológico' },
  { kw: 'desarrollo tecnologico', label: 'desarrollo tecnológico' },
  { kw: 'innovación', label: 'innovación' },
  { kw: 'innovacion', label: 'innovación' },
  { kw: 'torres quevedo', label: 'Torres Quevedo' },
  { kw: 'doctorado', label: 'doctorado' },
  { kw: 'doctorando', label: 'doctorando' },
  { kw: 'neotec', label: 'Neotec (CDTI)' },
  { kw: 'innterconecta', label: 'Innterconecta (CDTI)' },
  { kw: 'misiones cdti', label: 'Misiones CDTI' },
  { kw: 'misiones de ciencia', label: 'Misiones Ciencia' },
  { kw: 'cervera', label: 'Cervera (CDTI)' },
  { kw: 'innodemanda', label: 'Innodemanda' },
  { kw: 'línea directa', label: 'Línea Directa (CDTI)' },
  { kw: 'linea directa', label: 'Línea Directa (CDTI)' },
  { kw: 'transferencia tecnológica', label: 'transferencia tecnológica' },
  { kw: 'transferencia tecnologica', label: 'transferencia tecnológica' },
  { kw: 'transferencia de tecnología', label: 'transferencia de tecnología' },
  { kw: 'prototipo', label: 'prototipo' },
  { kw: 'demostrador', label: 'demostrador' },
  { kw: 'piloto industrial', label: 'piloto industrial' },
  { kw: ' trl ', label: 'TRL' },
  { kw: 'consorcio i+d', label: 'consorcio I+D' },
  { kw: 'patente', label: 'patente' },
  { kw: 'patentes', label: 'patentes' },
  { kw: 'deep tech', label: 'deep tech' },
  { kw: 'spin-off', label: 'spin-off' },
  { kw: 'spin off', label: 'spin-off' },
  { kw: 'pyme innovadora', label: 'PYME Innovadora' },
  { kw: 'empresa innovadora', label: 'empresa innovadora' },
  { kw: 'plan estatal de investigación', label: 'Plan Estatal Investigación' },
  { kw: 'plan estatal de investigacion', label: 'Plan Estatal Investigación' },
  { kw: 'plan nacional i+d', label: 'Plan Nacional I+D' },
  { kw: 'eureka', label: 'Eureka' },
  { kw: 'eurostars', label: 'Eurostars' },
  { kw: 'horizonte europa', label: 'Horizonte Europa' },
  { kw: 'horizon europe', label: 'Horizon Europe' },
  { kw: 'agrupación empresarial innovadora', label: 'AEI' },
  { kw: 'centro tecnológico', label: 'Centro Tecnológico' },
  { kw: 'valorización', label: 'valorización' },
  // innovador/a/es/as ("de carácter innovador", "proyectos innovadores"): p. ej. GoToMarket Extremadura
  { kw: 'innovador', label: 'innovador' },
  { kw: 'investigador', label: 'investigador' },
  { kw: 'startup', label: 'startup' },
  { kw: 'start-up', label: 'startup' },
  { kw: 'empresas emergentes', label: 'empresas emergentes' },
  { kw: 'empresa emergente', label: 'empresa emergente' },
]

// Agencias regionales de desarrollo/innovación: también convocan ayudas que no son
// I+D+i, así que cuentan menos que un organismo fuerte; la IA decide después.
const RDI_REGIONAL_AGENCIES = [
  { kw: 'ivace', label: 'IVACE' },
  { kw: 'instituto valenciano de competitividad', label: 'IVACE' },
  { kw: 'idepa', label: 'IDEPA' },
  { kw: 'instituto de desarrollo económico del principado', label: 'IDEPA' },
  { kw: 'sodercan', label: 'SODERCAN' },
  { kw: 'instituto de fomento de la región de murcia', label: 'INFO Murcia' },
  { kw: 'instituto para la competitividad empresarial', label: 'ICE Castilla y León' },
  { kw: 'instituto aragonés de fomento', label: 'IAF Aragón' },
  { kw: 'agencia de desarrollo económico de la rioja', label: 'ADER La Rioja' },
  { kw: 'extremadura avante', label: 'Extremadura Avante' },
]

const RDI_MEDIUM_KEYWORDS = [
  { kw: 'modernización', label: 'modernización' },
  { kw: 'modernizacion', label: 'modernización' },
  { kw: 'digitalización', label: 'digitalización' },
  { kw: 'digitalizacion', label: 'digitalización' },
  { kw: 'transformación digital', label: 'transformación digital' },
  { kw: 'transformacion digital', label: 'transformación digital' },
  { kw: 'industrial', label: 'industrial' },
  { kw: 'cooperación', label: 'cooperación' },
  { kw: 'cooperacion', label: 'cooperación' },
  { kw: 'colaboración', label: 'colaboración' },
  { kw: 'colaboracion', label: 'colaboración' },
  { kw: 'emprendimiento', label: 'emprendimiento' },
  { kw: 'tecnológic', label: 'tecnológico' },
  { kw: 'tecnologic', label: 'tecnológico' },
  { kw: 'sostenibilidad', label: 'sostenibilidad' },
  { kw: 'internacionalización', label: 'internacionalización' },
  { kw: 'internacionalizacion', label: 'internacionalización' },
  { kw: 'tecnologí', label: 'tecnología' },
  { kw: 'nuevos productos', label: 'nuevos productos' },
  { kw: 'científic', label: 'científico' },
]

interface RdiScoreResult {
  score: number       // 0-100
  reasons: string[]   // qué matched (para debug + transparencia agente)
}

/** Minúsculas y sin tildes, para comparar textos de BDNS con o sin acentos. */
const foldAccents = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

function calculateRdiScore(call: NormalizedCall): RdiScoreResult {
  // EU portal: todo el portal es I+D+i + Emprendimiento + Innovación
  if (call.source === 'EU_PORTAL') {
    return { score: 100, reasons: ['EU funding portal (Horizon/Digital Europe/EIC/etc.)'] }
  }

  // BDNS: analizamos texto, sin distinguir tildes ("INSTITUTO ARAGONES" = "aragonés")
  const text = foldAccents(`${call.title} ${call.fundingBody} ${call.program} ${call.typeOfAction || ''} ${call.description || ''}`)
  const has = (kw: string) => text.includes(foldAccents(kw))

  let score = 0
  const reasons: string[] = []

  // Organismo fuerte → 80 (uno solo basta)
  const orgMatch = RDI_STRONG_ORGS.find(o => has(o.kw))
  if (orgMatch) {
    score = Math.max(score, 80)
    reasons.push(`organismo: ${orgMatch.label}`)
  }

  // Keyword fuerte → 70 (cualquiera de la lista)
  const kwMatch = RDI_STRONG_KEYWORDS.find(k => has(k.kw))
  if (kwMatch) {
    score = Math.max(score, 70)
    reasons.push(`keyword: ${kwMatch.label}`)
  }

  // Agencia regional de desarrollo/innovación → 50
  const agencyMatch = RDI_REGIONAL_AGENCIES.find(a => has(a.kw))
  if (agencyMatch) {
    score = Math.max(score, 50)
    reasons.push(`agencia regional: ${agencyMatch.label}`)
  }

  // Keywords medios → 20 cada uno, acumulativo, cap 100 (sin contar dos veces la
  // misma idea escrita con y sin tilde)
  const mediumHits = RDI_MEDIUM_KEYWORDS
    .filter(m => has(m.kw))
    .filter((m, i, arr) => arr.findIndex(x => x.label === m.label) === i)
  if (mediumHits.length > 0) {
    score += mediumHits.length * 20
    for (const m of mediumHits) reasons.push(`tema: ${m.label}`)
  }

  return { score: Math.min(score, 100), reasons }
}

/* ----------------------------------------------------------
   EU Funding & Tenders Portal — SEDIA Search API
   ---------------------------------------------------------- */

/**
 * SEDIA Search API requires multipart/form-data, NOT a JSON body.
 * The shape (verified from working Python client `ajruben/sedia-api-fetchers`):
 *
 *   URL params: apiKey=SEDIA & text=*** & pageSize=N & pageNumber=N
 *   Form fields (multipart, each as application/json blob):
 *     - query:     { bool: { must: [ { terms: { type: [...] } }, ... ] } }
 *     - sort:      { field: "deadlineDate", order: "ASC" }
 *     - languages: ["en"]
 *
 * Status codes (verified):
 *   31094501 = Forthcoming, 31094502 = Open, 31094503 = Closed
 *
 * Type codes (verified — grants are 1/2/8, tenders are 0):
 *   grants = ['1','2','8'],  tenders = ['0']
 */
interface EUFetchAttempt {
  description: string
  query: object
  sort: object
  languages: string[]
}

const SEDIA_SEARCH_BASE = 'https://api.tech.ec.europa.eu/search-api/prod/rest/search?apiKey=SEDIA&text=***'

async function tryEUEndpoint(
  attempt: EUFetchAttempt,
  pageNumber: number = 1,
  pageSize: number = 100, // SEDIA caps at 100 anyway
): Promise<{ ok: boolean; results: unknown[]; total?: number; error?: string }> {
  const url = `${SEDIA_SEARCH_BASE}&pageSize=${pageSize}&pageNumber=${pageNumber}`
  if (pageNumber === 1) {
    console.log(`   📡 Trying: ${attempt.description}`)
    console.log(`      POST ${url}`)
    console.log(`      query: ${JSON.stringify(attempt.query)}`)
    console.log(`      sort:  ${JSON.stringify(attempt.sort)}`)
  } else {
    console.log(`   📡   ↳ Page ${pageNumber}`)
  }

  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), 25000)

  try {
    // Build multipart/form-data with three JSON blobs.
    // IMPORTANT: do NOT set Content-Type header — fetch auto-adds the boundary.
    const fd = new FormData()
    fd.append('query', new Blob([JSON.stringify(attempt.query)], { type: 'application/json' }), 'blob')
    fd.append('sort', new Blob([JSON.stringify(attempt.sort)], { type: 'application/json' }), 'blob')
    fd.append('languages', new Blob([JSON.stringify(attempt.languages)], { type: 'application/json' }), 'blob')

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'AlamosInnovacionCRM/1.0 (research@alamosinnovacion.com)',
      },
      body: fd,
      signal: controller.signal,
    })
    clearTimeout(timeoutId)

    console.log(`      → HTTP ${response.status} ${response.statusText}`)

    if (!response.ok) {
      const errText = await response.text()
      return { ok: false, results: [], error: `HTTP ${response.status}: ${errText.slice(0, 200)}` }
    }

    const text = await response.text()
    console.log(`      → Response size: ${text.length} chars`)
    if (text.length < 100) {
      console.log(`      → Body: ${text}`)
    }

    let data: unknown
    try {
      data = JSON.parse(text)
    } catch (e) {
      return { ok: false, results: [], error: `Non-JSON: ${text.slice(0, 200)}` }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = data as any
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const results = (d.results || d.content || d.data || []) as any[]
    const total = typeof d.totalResults === 'number' ? d.totalResults : undefined
    if (total !== undefined) {
      console.log(`      → totalResults=${total}, returned=${results.length}`)
    }
    return { ok: true, results, total }
  } catch (err) {
    clearTimeout(timeoutId)
    const msg = err instanceof Error ? err.message : 'unknown error'
    return { ok: false, results: [], error: msg }
  }
}

async function fetchEUCalls(): Promise<NormalizedCall[]> {
  // ✅ Verified working syntax (multipart/form-data + Elasticsearch DSL).
  //    Test 2026-06-11 confirmed: totalResults=513, statuses=Open/Forthcoming, deadlines future.
  //
  // SEDIA status codes:
  //   31094501 = Forthcoming, 31094502 = Open, 31094503 = Closed
  // SEDIA type codes:
  //   ['1','2','8'] = grants, ['0'] = tenders
  //
  // Field names verified:
  //   metadata.status         array de códigos numéricos
  //   metadata.sortStatus     "1"/"2"/"3"
  //   metadata.callIdentifier prefijo "H2020-..." o "HORIZON-..."
  //   metadata.identifier     topic ID limpio
  //   metadata.frameworkProgramme  código (31045243=H2020, 43108390=Horizon Europe…)
  //   metadata.deadlineDate   array de ISO strings

  const attempts: EUFetchAttempt[] = [
    {
      description: 'SEDIA multipart — Open + Forthcoming grants, sorted by deadline ASC',
      query: {
        bool: {
          must: [
            // type 1=Topic, 2=Call, 8=Cascade/FSTP/competitive calls.
            // Incluimos los 3 porque las cascade (type=8) son oportunidades reales
            // (ej. "Third Call for Pilots"). El bug histórico de "DIGITAL-2023 zombie"
            // se resuelve con la dedup mejorada: type=8 dedupa por REFERENCE (único
            // por cascade), type=1/2 por identifier (de topic). Así no colisionan.
            { terms: { type: ['1', '2', '8'] } },
            { terms: { status: ['31094501', '31094502'] } }, // Forthcoming + Open
          ],
        },
      },
      sort: { field: 'deadlineDate', order: 'ASC' },
      // languages: ['en'] → SEDIA devuelve UNA versión por call (la inglesa).
      // Sin este filtro la misma call vendría en ~25 idiomas → 17.500 records inflados
      // y paginación se quedaba corta (cubría solo los deadlines más cercanos).
      // EU exige que toda call abierta tenga versión EN por norma, no perdemos cobertura.
      languages: ['en'],
    },
    {
      description: 'SEDIA multipart — grants only (no status filter, fallback)',
      query: {
        bool: {
          must: [
            { terms: { type: ['1', '2'] } },
          ],
        },
      },
      sort: { field: 'deadlineDate', order: 'ASC' },
      // languages: ['en'] → SEDIA devuelve UNA versión por call (la inglesa).
      // Sin este filtro la misma call vendría en ~25 idiomas → 17.500 records inflados
      // y paginación se quedaba corta (cubría solo los deadlines más cercanos).
      // EU exige que toda call abierta tenga versión EN por norma, no perdemos cobertura.
      languages: ['en'],
    },
  ]

  // SEDIA cappea pageSize a 100, por eso paginamos.
  // Con languages: ['en'] el portal devuelve ~700 calls únicas; 15 páginas dan margen.
  // Dedup por topic ID se mantiene como defensa por si llega alguna duplicada.
  const PAGE_SIZE = 100
  const MAX_PAGES = 15

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let results: any[] = []
  let lastError = ''

  for (const attempt of attempts) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const acc: any[] = []

    // Página 1 — descubrimos cuántas hay
    const first = await tryEUEndpoint(attempt, 1, PAGE_SIZE)
    if (!first.ok) {
      lastError = first.error || 'unknown error'
      console.log(`   ❌ ${attempt.description}: ${lastError}`)
      continue
    }
    if (first.results.length === 0) {
      lastError = '0 results returned'
      console.log(`   ⚠️  ${attempt.description}: ${lastError}`)
      continue
    }
    acc.push(...first.results)

    const total = first.total ?? acc.length
    const totalPages = Math.min(Math.ceil(total / PAGE_SIZE), MAX_PAGES)
    console.log(`   📊 totalResults=${total} → planning to fetch ${totalPages} pages (capped at ${MAX_PAGES})`)

    // Páginas 2..N
    for (let page = 2; page <= totalPages; page++) {
      const next = await tryEUEndpoint(attempt, page, PAGE_SIZE)
      if (!next.ok) {
        console.log(`   ⚠️  Page ${page} failed: ${next.error}. Continuing with ${acc.length} acumulados.`)
        break
      }
      if (next.results.length === 0) {
        console.log(`   ℹ️  Page ${page} returned 0, stopping`)
        break
      }
      acc.push(...next.results)
    }

    results = acc
    console.log(`   ✅ Accumulated ${results.length} results across ${totalPages} pages from "${attempt.description}"`)
    break
  }

  if (results.length === 0) {
    throw new Error(`EU portal — all attempts failed. Last error: ${lastError}`)
  }

  console.log(`   📦 EU portal raw count: ${results.length}`)

  // Deduplicación con clave compuesta type+ID:
  // - type=1/2 (topic/call): clave = "1::identifier" o "2::identifier"
  //   Misma identifier en distintos idiomas → 1 entry (preferimos EN).
  // - type=8 (cascade/FSTP): clave = "8::REFERENCE" (cada cascade es único)
  //   Mismo identifier pueden compartir varios cascades distintos sin colisionar.
  // - Otro caso raro: fallback a "type::identifier"
  // Resultado: type=1 y type=8 con misma identifier NO colisionan, ambos llegan al filtro
  // de status; el closed se descarta y el cascade open se conserva.
  {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const byId = new Map<string, any>()
    for (const r of results) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const meta = (r as any).metadata || {}
      const type = pickFirst(meta.type)
      const identifier = pickFirst(meta.identifier) || pickFirst(meta.callIdentifier) || pickFirst(meta.callccm2Id)
      const reference = (r as { reference?: string }).reference || pickFirst(meta.REFERENCE)

      let key = ''
      if (type === '8') {
        key = `8::${reference || identifier || ''}`
      } else if (type) {
        key = `${type}::${identifier || reference || ''}`
      } else {
        key = identifier || reference || ''
      }
      if (!key || key.endsWith('::')) continue

      const lang = pickFirst(meta.language).toLowerCase()
      const existing = byId.get(key)
      if (!existing) {
        byId.set(key, r)
      } else {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const existingLang = pickFirst((existing as any).metadata?.language).toLowerCase()
        if (lang === 'en' && existingLang !== 'en') byId.set(key, r)
      }
    }
    const dedupCount = results.length - byId.size
    results = Array.from(byId.values())
    console.log(`   🧹 Deduplicated by (type, ID): ${results.length} unique (removed ${dedupCount} duplicates)`)
  }

  // 🔍 Debug: imprime el PRIMER resultado entero para diagnóstico
  if (results.length > 0) {
    console.log('   🔍 First raw EU result (for field diagnosis):')
    console.log(JSON.stringify(results[0], null, 2).slice(0, 3000))

    // También listamos las KEYS de metadata para entender qué campos están disponibles
    const meta = results[0].metadata || {}
    const keys = Object.keys(meta)
    console.log(`   🔑 Metadata keys (${keys.length}): ${keys.join(', ')}`)

    // Y muestra el valor de los 3-4 campos más relevantes
    for (const k of ['frameworkProgramme', 'frameworkProgrammeDescription', 'frameworkProgrammeAcronym',
                     'programmeAcronym', 'programmeDescription', 'topicIdentifier', 'callIdentifier',
                     'callStatus', 'status', 'deadlineDate', 'plannedOpeningDate', 'budgetOverview',
                     'totalBudget', 'indicativeBudget']) {
      if (meta[k]) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const val = Array.isArray(meta[k]) ? `[${(meta[k] as any[]).map(v => `"${v}"`).join(', ')}]` : `"${meta[k]}"`
        console.log(`      ${k}: ${val}`)
      }
    }
  }

  // Filtro JS-side de status — solo Open + Forthcoming
  // Reglas verificadas con la API real:
  //   status[0] === "31094501" → Forthcoming
  //   status[0] === "31094502" → Open
  //   status[0] === "31094503" → Closed
  //   sortStatus[0] === "1"/"2" → Forthcoming/Open
  //   sortStatus[0] === "3" → Closed
  // FILTRO SIMPLIFICADO (decisión del usuario): solo por fecha de cierre.
  //  · Fecha efectiva = la más tardía entre closingDate y deadlineDate.
  //    OJO cascade (type=8): en SEDIA su closingDate es la fecha de APERTURA (p. ej. AGROBOOST
  //    OC1: closingDate 18/11/2026, deadlineDate 25/01/2027). Antes se usaba closingDate
  //    primero y se descartaban TODAS las cascade abiertas (dic. 2026).
  //  · Si la fecha resultante está pasada (más de 1 día) → fuera
  //  · Si no hay fecha → mantener (probablemente Forthcoming sin fecha asignada aún)
  // Confiamos en la fecha como verdad. Ignoramos status, latestInfos, budgetOverview cross-checks.
  const filtered = results.filter(r => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const meta = (r as any).metadata || {}
    const effective = latestEUDeadline(meta)
    if (!effective) return true // Sin fecha → conservamos (puede ser forthcoming)
    const t = new Date(effective).getTime()
    if (Number.isNaN(t)) return true
    return t >= Date.now() - 86400000 // gracia 1 día por UTC
  })

  console.log(`   📦 EU portal after status filter: ${filtered.length} (was ${results.length})`)
  return filtered.map(r => normalizeEUCall(r)).filter(Boolean) as NormalizedCall[]
}

/* ----------------------------------------------------------
   Mapping de framework programme codes a nombres legibles.
   Verificado con la API real.
   ---------------------------------------------------------- */
// Verified codes from ajruben/sedia-api-fetchers PROGRAMME_IDS dict (June 2026).
// Some codes like 111111 = "Multi" (multi-programme calls) come from SEDIA itself.
const FRAMEWORK_CODE_MAP: Record<string, string> = {
  // Multi-programme + Health
  '111109': '1st Health Programme (1HP)',
  '111110': '2nd Health Programme (2HP)',
  '111111': 'Multi-Programme',
  '31061266': '3rd Health Programme (2014-2020)',
  '43332642': 'EU4Health',

  // Horizon (research & innovation)
  '31045243': 'Horizon 2020 (H2020)',
  '43108390': 'Horizon Europe (HORIZON)',
  '43298916': 'Euratom Research & Training Programme',
  '43089234': 'Innovation Fund (INNOVFUND)',
  '43252449': 'Research Fund for Coal & Steel (RFCS)',
  '31061225': 'Research Fund for Coal & Steel (2014-2020)',

  // Digital, education, culture
  '43152860': 'Digital Europe Programme',
  '43353764': 'Erasmus+',
  '31059093': 'Erasmus+ (2014-2020)',
  '43251814': 'Creative Europe (CREA)',
  '31059083': 'Creative Europe (2014-2020)',
  '43254037': 'European Solidarity Corps (ESC)',

  // Connectivity & infrastructure
  '43251567': 'Connecting Europe Facility (CEF)',
  '31065524': 'CEF (2014-2020)',
  '43253967': 'Renewable Energy Financing Mechanism',

  // Single market & competitiveness
  '43252476': 'Single Market Programme (SMP)',
  '31059643': 'COSME (2014-2020)',
  '44416173': 'Interregional Innovation Investments (I3)',

  // Citizens, rights, justice
  '43251589': 'CERV — Citizens, Equality, Rights & Values',
  '31076817': 'Rights, Equality & Citizenship (2014-2020)',
  '43252386': 'Justice Programme (JUST)',
  '31070247': 'Justice Programme (2014-2020)',
  '43251842': 'EU Anti-Fraud Programme (EUAF)',
  '43252433': 'Pericles IV — Euro Counterfeiting Protection',
  '31084392': 'Hercule III (2014-2020)',

  // Migration, security, borders
  '43251447': 'Asylum, Migration & Integration Fund (AMIF)',
  '31077795': 'AMIF (2014-2020)',
  '43252368': 'Internal Security Fund (ISF)',
  '31077833': 'ISF — Borders & Visa (2014-2020)',
  '31077817': 'ISF — Police (2014-2020)',
  '43251530': 'Border Management & Visa Instrument (BMVI)',
  '43251534': 'Customs Control Equipment Instrument (CCEI)',
  '43253979': 'Customs Programme (CUST)',
  '43253995': 'Fiscalis Programme (FISC)',

  // Defence & civil protection
  '44181033': 'European Defence Fund (EDF)',
  '43298203': 'Union Civil Protection Mechanism (UCPM)',
  '31082527': 'UCPM (2014-2020)',

  // Environment, agriculture, fisheries
  '43252405': 'LIFE — Environment & Climate Action',
  '31107710': 'LIFE (2014-2020)',
  '43298664': 'Agricultural Products Promotion (AGRIP)',
  '31072773': 'AGRIP (2014-2020)',
  '43392145': 'European Maritime, Fisheries & Aquaculture Fund (EMFAF)',
  '31098847': 'EMFF (2014-2020)',
  '43251882': 'Information Measures for CAP (IMCAP)',
  '42198993': 'IMCAP (2014-2020)',

  // Social & cohesion
  '43254019': 'European Social Fund Plus (ESF+)',
  '43252517': 'Social Prerogatives & Specific Competencies Lines (SOCPL)',
  '44773066': 'Just Transition Mechanism (JTM)',
  '44773133': 'Information Measures for EU Cohesion Policy (IMREG)',
  '46324255': 'Technical Assistance for ERDF, CF & JTF',

  // Reform & global
  '43253706': 'Technical Support Instrument (TSI)',
  '42905358': 'Structural Reform Support Programme (2014-2020)',
  '45876777': 'Global Europe (NDICI)',
}

/* ----------------------------------------------------------
   Deriva el nombre legible del programa desde el topic ID
   (HORIZON-CL5-... → "Horizon Europe (HORIZON)")
   ---------------------------------------------------------- */
function deriveProgrammeFromIdentifier(id: string): string {
  const upper = (id || '').toUpperCase()
  // El orden importa: los más específicos primero
  if (upper.startsWith('HORIZON-EIC-') || upper.startsWith('HORIZON-EIC')) return 'Horizon Europe (HORIZON) — EIC'
  if (upper.startsWith('HORIZON-MSCA-')) return 'Horizon Europe (HORIZON) — Marie Skłodowska-Curie Actions'
  if (upper.startsWith('HORIZON-ERC-')) return 'Horizon Europe (HORIZON) — ERC'
  if (upper.startsWith('HORIZON-WIDERA-')) return 'Horizon Europe (HORIZON) — Widening Participation'
  if (upper.startsWith('HORIZON-INFRA-')) return 'Horizon Europe (HORIZON) — Research Infrastructures'
  if (upper.startsWith('HORIZON-MISS-')) return 'Horizon Europe (HORIZON) — Missions'
  if (upper.startsWith('HORIZON-JU-')) return 'Horizon Europe (HORIZON) — Joint Undertakings'
  if (upper.startsWith('HORIZON-')) return 'Horizon Europe (HORIZON)'

  if (upper.startsWith('EIC-')) return 'Horizon Europe — EIC'
  if (upper.startsWith('ERC-')) return 'Horizon Europe — ERC'
  if (upper.startsWith('MSCA-')) return 'Horizon Europe — Marie Skłodowska-Curie Actions'

  if (upper.startsWith('DIGITAL-')) return 'Digital Europe Programme'
  if (upper.startsWith('CEF-')) return 'Connecting Europe Facility'
  if (upper.startsWith('EU4H-')) return 'EU4Health'
  if (upper.startsWith('LIFE-')) return 'LIFE Programme'
  if (upper.startsWith('ERASMUS-')) return 'Erasmus+'
  if (upper.startsWith('CERV-')) return 'CERV Programme'
  if (upper.startsWith('JUST-')) return 'Justice Programme'
  if (upper.startsWith('SOCPL-')) return 'Social Prerogative and Specific Competencies Lines (SOCPL)'
  if (upper.startsWith('AMIF-')) return 'AMIF — Asylum, Migration and Integration Fund'
  if (upper.startsWith('ISF-')) return 'Internal Security Fund'
  if (upper.startsWith('BMVI-')) return 'Border Management and Visa Instrument'
  if (upper.startsWith('SMP-')) return 'Single Market Programme'
  if (upper.startsWith('EMFAF-')) return 'EMFAF — European Maritime, Fisheries and Aquaculture Fund'
  if (upper.startsWith('IMCAP-')) return 'Information Measures relating to CAP'
  if (upper.startsWith('UCPM-')) return 'Union Civil Protection Mechanism'
  if (upper.startsWith('I3-')) return 'Interregional Innovation Investments (I3)'
  if (upper.startsWith('EDF-')) return 'European Defence Fund'
  if (upper.startsWith('IBA-')) return 'Internal Border Areas (IBA)'
  if (upper.startsWith('RFCS-')) return 'Research Fund for Coal and Steel'

  return ''
}

/* ----------------------------------------------------------
   Cluster cuando viene en el identifier (CL1, CL2, CL3 …)
   ---------------------------------------------------------- */
function deriveClusterFromIdentifier(id: string): string {
  const m = (id || '').match(/-CL(\d)-/)
  if (!m) return ''
  const clusterNames: Record<string, string> = {
    '1': 'Health',
    '2': 'Culture, Creativity and Inclusive Society',
    '3': 'Civil Security for Society',
    '4': 'Digital, Industry and Space',
    '5': 'Climate, Energy and Mobility',
    '6': 'Food, Bioeconomy, Natural Resources, Agriculture and Environment',
  }
  return clusterNames[m[1]] || ''
}

// Helper para sacar el primer string de un campo SEDIA (suelen venir como array)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function pickFirst(field: any): string {
  if (!field) return ''
  if (Array.isArray(field)) return field[0] ? String(field[0]) : ''
  if (typeof field === 'string') return field
  return String(field)
}

// Extrae deadlines REALES desde budgetOverview, matching por topic identifier.
// SEDIA SEARCH tiene metadata.deadlineDate desincronizado del portal real (a veces
// trae fechas del programme period que no son deadlines reales). budgetOverview en
// cambio coincide con el detail API y con lo que muestra el portal.
function extractRealDeadlinesFromBudget(budgetRaw: string, topicIdentifier: string): string[] {
  if (!budgetRaw) return []
  let parsed: unknown
  try { parsed = JSON.parse(budgetRaw) } catch { return [] }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const actionMap = (parsed as any)?.budgetTopicActionMap
  if (!actionMap || typeof actionMap !== 'object') return []

  const deadlines: string[] = []
  const topicId = (topicIdentifier || '').trim()

  for (const actions of Object.values(actionMap)) {
    if (!Array.isArray(actions)) continue
    for (const action of actions) {
      if (!action || typeof action !== 'object') continue
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const a = action as any
      const actionName = String(a.action || '')
      // Solo deadlines del topic en cuestión
      if (topicId && !actionName.startsWith(topicId)) continue
      if (Array.isArray(a.deadlineDates)) {
        for (const d of a.deadlineDates) {
          if (typeof d === 'string') deadlines.push(d)
          else if (typeof d === 'number') deadlines.push(String(d))
        }
      }
    }
  }
  return deadlines
}

// Detecta si latestInfos contiene texto que indica que la call está cerrada.
// Aunque metadata.status diga "Open", el portal real lo marca como Closed.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isStaleClosedByLatestInfos(latestInfos: any): boolean {
  if (!latestInfos) return false
  const arr = Array.isArray(latestInfos) ? latestInfos : [latestInfos]
  for (const item of arr) {
    let entries: unknown[] = []
    if (typeof item === 'string') {
      try {
        const parsed = JSON.parse(item)
        entries = Array.isArray(parsed) ? parsed : [parsed]
      } catch { continue }
    } else if (typeof item === 'object' && item !== null) {
      entries = [item]
    }
    for (const entry of entries) {
      if (typeof entry !== 'object' || entry === null) continue
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const content = String((entry as any).content || '').toLowerCase()
      // Señales fuertes de que la call está cerrada
      if (content.includes('has closed on the')) return true
      if (content.includes('has been closed')) return true
      if (content.includes('the evaluation for this call is finalised')) return true
      if (content.includes('the call has closed')) return true
    }
  }
  return false
}

// Helper para la deadline más tardía (topics multi-etapa traen múltiples deadlines:
// stage 1 puede estar pasada y stage 2 abierta, queremos la más reciente).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function pickLatestDate(field: any): string {
  if (!field) return ''
  const arr = Array.isArray(field) ? field : [field]
  let bestIso = ''
  let bestMs = -Infinity
  for (const v of arr) {
    if (!v) continue
    const s = String(v)
    const t = new Date(s).getTime()
    if (!Number.isNaN(t) && t > bestMs) {
      bestMs = t
      bestIso = s
    }
  }
  return bestIso
}

/** Fecha de cierre de una call de SEDIA: la más tardía entre closingDate y deadlineDate. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function latestEUDeadline(meta: any): string {
  const toList = (v: unknown) => (Array.isArray(v) ? v : v ? [v] : [])
  return pickLatestDate([...toList(meta?.closingDate), ...toList(meta?.deadlineDate)])
}

// Helper para detectar si TODAS las fechas del array están en el pasado.
// Útil para descartar calls con deadline expirado aunque SEDIA aún las marque Open.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function allDatesInPast(field: any, graceDays: number = 0): boolean {
  if (!field) return false // sin deadline → no descartamos
  const arr = Array.isArray(field) ? field : [field]
  const cutoff = Date.now() - graceDays * 86400000
  let anyValid = false
  for (const v of arr) {
    if (!v) continue
    const t = new Date(String(v)).getTime()
    if (!Number.isNaN(t)) {
      anyValid = true
      if (t >= cutoff) return false // hay al menos una futura
    }
  }
  return anyValid // true solo si tenía fechas válidas y todas pasadas
}

/**
 * Formatea un total numérico de € en versión compacta: 1.5B / 20M / 500K.
 */
function formatEuroCompact(total: number): string {
  if (total >= 1_000_000_000) return `€${(total / 1_000_000_000).toFixed(1)}B`
  if (total >= 1_000_000) {
    // Para enteros redondos quitamos el ".0"
    const m = total / 1_000_000
    return `€${m % 1 === 0 ? m.toFixed(0) : m.toFixed(1)}M`
  }
  if (total >= 10_000) return `€${(total / 1_000).toFixed(0)}K`
  return `€${total.toLocaleString('en-US')}`
}

/**
 * Extrae el budget de un topic EU desde el campo `budgetOverview`.
 * Devuelve string vacío si no se puede determinar.
 *
 * Prioridad:
 *   1. Acciones cuyo "action" empieza por el topic identifier (más preciso).
 *   2. Fallback: suma de TODAS las acciones del call (visión global).
 *
 * Solo suma valores de budgetYearMap (no contribution caps).
 */
function extractEUBudget(budgetRaw: string, topicIdentifier: string): string {
  if (!budgetRaw) return ''

  let parsed: unknown
  try {
    parsed = JSON.parse(budgetRaw)
  } catch {
    return ''
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const actionMap = (parsed as any)?.budgetTopicActionMap
  if (!actionMap || typeof actionMap !== 'object') return ''

  let matchedTotal = 0
  let allTotal = 0
  const topicId = (topicIdentifier || '').trim()

  for (const actions of Object.values(actionMap)) {
    if (!Array.isArray(actions)) continue
    for (const action of actions) {
      if (!action || typeof action !== 'object') continue
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const a = action as any
      const actionName = String(a.action || '')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const yearMap = a.budgetYearMap
      if (!yearMap || typeof yearMap !== 'object') continue

      let actionTotal = 0
      for (const v of Object.values(yearMap)) {
        if (typeof v === 'number' && v > 0) actionTotal += v
      }

      allTotal += actionTotal
      // Match estricto: el nombre de la action empieza por el ID del topic.
      if (topicId && actionName.startsWith(topicId)) {
        matchedTotal += actionTotal
      }
    }
  }

  const total = matchedTotal > 0 ? matchedTotal : allTotal
  return total > 0 ? formatEuroCompact(total) : ''
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeEUCall(raw: any): NormalizedCall | null {
  try {
    const meta = raw.metadata || {}

    // ID limpio del topic (campo verificado: metadata.identifier)
    const identifier = pickFirst(meta.identifier) || pickFirst(meta.topicIdentifier) || ''
    // Call identifier separado — usado para derivar el programa
    const callId = pickFirst(meta.callIdentifier) || ''
    if (!identifier && !callId) return null

    const type = pickFirst(meta.type)
    const isCascade = type === '8'

    // externalId: para topics (type 1/2) usamos identifier — único por topic.
    // Para cascade (type 8), DISTINTAS cascade comparten identifier (el del topic padre),
    // así que usamos REFERENCE que sí es único por cada cascade.
    const reference = raw.reference || pickFirst(meta.REFERENCE) || ''
    const externalId = isCascade
      ? (reference || `${identifier}::cascade`)
      : (identifier || callId)

    // Título (campo verificado: metadata.title)
    // En las cascade, metadata.title es el del TOPIC del que salió el proyecto (p. ej. «Enhancing
    // working conditions…»); el nombre de la open call está en caName/callTitle
    // («AGROBOOST Open Call 1 (AGROBOOST-OC1)»). Antes no se encontraban por su nombre.
    const rawTitle = pickFirst(meta.title) || pickFirst(meta.callTitle) || raw.title || ''
    const cascadeName = pickFirst(meta.caName) || pickFirst(meta.callTitle) || raw.summary || ''
    const projectAcronym = pickFirst(meta.projectAcronym)
    const title = isCascade
      ? (cascadeName || (rawTitle ? `${projectAcronym ? `${projectAcronym} · ` : ''}${rawTitle}` : identifier))
      : (rawTitle || externalId)

    // ─────────────────────────────────────────────
    // Programa — Triple estrategia (verificada con API real):
    // 1) Diccionario por código de frameworkProgramme
    // 2) Derivar del prefijo del callIdentifier (H2020-... / HORIZON-...)
    // 3) Fallback a "Unknown"
    // ─────────────────────────────────────────────

    const fpCode = pickFirst(meta.frameworkProgramme)
    let framework = FRAMEWORK_CODE_MAP[fpCode] || ''

    // Si no tenemos mapping del código, derivamos del callIdentifier que es legible
    if (!framework) {
      framework = deriveProgrammeFromIdentifier(callId) || deriveProgrammeFromIdentifier(identifier)
    }

    if (!framework && fpCode) framework = `Programme ${fpCode}` // último recurso muestra el código sin disfrazar
    if (!framework) framework = 'Unknown programme'

    // Cluster derivado del topic ID (CL1-CL6) — verificado con HORIZON-CLX-...
    const clusterFromId = deriveClusterFromIdentifier(identifier) || deriveClusterFromIdentifier(callId)
    let program = framework
    if (clusterFromId && !framework.includes(clusterFromId)) {
      program += ` — ${clusterFromId}`
    }
    if (isCascade) program += ` — Cascade funding${projectAcronym ? ` (${projectAcronym})` : ''}`

    // Type of action — viene como string array en metadata.typesOfAction
    // Ej. ["Research and Innovation action"], ["HORIZON Coordination and Support Actions"]
    // Para cascade (type=8) no existe ese campo: usamos "Cascade Funding" como etiqueta.
    let typeOfAction = pickFirst(meta.typesOfAction) || ''
    if (!typeOfAction && isCascade) {
      typeOfAction = 'Cascade Funding'
    }

    // Status (campo verificado: metadata.status como código)
    const statusCode = pickFirst(meta.status)
    const sortStatus = pickFirst(meta.sortStatus)
    const externalStatus: ExternalStatus =
      statusCode === '31094501' || sortStatus === '1' ? 'forthcoming' :
      statusCode === '31094502' || sortStatus === '2' ? 'open' :
      statusCode === '31094503' || sortStatus === '3' ? 'closed' : 'unknown'

    // Fecha de cierre: la más tardía entre closingDate y deadlineDate (multi-cut-off → último
    // cut-off; en las cascade closingDate es la apertura y el plazo real es deadlineDate).
    const deadlineRaw = latestEUDeadline(meta)
    const openRaw = pickFirst(meta.startDate) || pickFirst(meta.plannedOpeningDate)

    // Budget — extracción precisa desde budgetOverview (JSON string complejo).
    // Estructura típica:
    //   {
    //     "budgetTopicActionMap": {
    //       "<actionId>": [{
    //         "action": "<TOPIC-ID> - <RIA|IA|CSA> ...",
    //         "budgetYearMap": { "2024": 20000000, "2025": 30000000 },
    //         "expectedGrants": 0, "minContribution": 0, "maxContribution": 0
    //       }],
    //       ...
    //     }
    //   }
    // Estrategia:
    //   1) Buscamos acciones cuyo "action" empiece por el topic identifier
    //      (eso es la budget del TOPIC concreto, no de toda la call).
    //   2) Si no encontramos match, sumamos TODAS las acciones (budget de la call entera).
    //   3) Solo sumamos valores de budgetYearMap (no expected/min/max contribution).
    const cascadeBudget = isCascade ? Number(pickFirst(meta.budget)) : NaN
    const budget = Number.isFinite(cascadeBudget) && cascadeBudget > 0
      ? formatEuroCompact(cascadeBudget)
      : extractEUBudget(pickFirst(meta.budgetOverview), identifier)

    // URL al detalle. Topics: a partir del identifier. Cascade: su propia ficha de «competitive
    // call» (antes enlazaba al topic del que salió el proyecto, ya cerrado).
    const topicSlug = (identifier || callId).toLowerCase()
    const cascadeId = pickFirst(meta.callccm2Id)
    const url = isCascade && cascadeId
      ? `https://ec.europa.eu/info/funding-tenders/opportunities/portal/screen/opportunities/competitive-calls-cs/${encodeURIComponent(cascadeId)}`
      : isCascade && (pickFirst(meta.url) || raw.url)
        ? String(pickFirst(meta.url) || raw.url)
        : `https://ec.europa.eu/info/funding-tenders/opportunities/portal/screen/opportunities/topic-details/${topicSlug}`

    // Description — limpiamos HTML del descriptionByte (cascade: «further information» + tareas)
    const descSource = isCascade
      ? [pickFirst(meta.furtherInformation), pickFirst(meta.description)].filter(Boolean).join(' ') || raw.summary || ''
      : pickFirst(meta.descriptionByte) || raw.summary || raw.content || ''
    const description = descSource
      .toString()
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 600)

    return {
      externalId,
      source: 'EU_PORTAL',
      title,
      fundingBody: isCascade && projectAcronym ? `${projectAcronym} (EU-funded project)` : 'European Commission',
      program,
      typeOfAction: typeOfAction || undefined,
      openDate: openRaw || undefined,
      closeDate: deadlineRaw || undefined,
      budget: budget || undefined,
      externalStatus,
      url,
      description: description || undefined,
      geographicScope: 'European',
      aidType: 'Grant',
      actionable: true, // EU portal ya es I+D+i por naturaleza
      // rdiScore se añade fuera del builder para no duplicar lógica
    }
  } catch (err) {
    console.error('normalizeEUCall failed for raw:', JSON.stringify(raw).slice(0, 300))
    console.error(err)
    return null
  }
}

/* ----------------------------------------------------------
   BDNS — Spanish Subvenciones API
   ---------------------------------------------------------- */

/**
 * BDNS estrategia 2-pasos:
 *   1) Search endpoint /api/convocatorias/busqueda → lista de numeroConvocatoria (mínima info)
 *   2) Para cada numeroConvocatoria → detail endpoint con campos completos
 *      (organo, instrumentos, presupuestoTotal, regiones, fechas Inicio/FinSolicitud)
 *
 * Tras el detail, filtramos por fechaFinSolicitud >= hoy.
 * Los detail se piden en paralelo en batches para no saturar el servidor.
 */

const BDNS_SEARCH_BASE = 'https://www.pap.hacienda.gob.es/bdnstrans/api/convocatorias/busqueda'
const BDNS_DETAIL_BASE = 'https://www.pap.hacienda.gob.es/bdnstrans/api/convocatorias'
// BDNS corta cuando recibe demasiadas peticiones seguidas: pidiendo fichas de 30 en 30
// solo respondió 288 de 2.901 (nov. 2026) y se perdían convocatorias como
// INNTERCONECTA-STEP. Ahora se puntúa con lo que ya trae la búsqueda, se piden primero
// las fichas más prometedoras, pocas a la vez y con un tope por sincronización, y no se
// vuelven a pedir las que Discovery ya tiene.
const BDNS_DETAIL_CONCURRENCY = 6
const BDNS_DETAIL_TIMEOUT_MS = 8000
const BDNS_DETAIL_BUDGET = 220 // fichas por sincronización
const BDNS_DETAIL_TIME_BUDGET_MS = 50000 // el sync completo debe quedar muy por debajo de 100 s

const sleepMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

interface BDNSSearchItem {
  numeroConvocatoria: string | number
  nivel1?: string
  nivel2?: string
  nivel3?: string
  descripcion?: string
  fechaRecepcion?: string
}

interface BDNSSyncStats {
  scanned: number
  organoMatched: number
  known: number
  directByTitle: number
  zeroScore: number
  candidates: number
  requested: number
  fetched: number
  failed: number
  pending: number
  stoppedEarly: boolean
  statuses: Record<string, number>
  returned: number
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchBDNSDetailOutcome(numConv: string | number): Promise<{ data: any | null; status: string }> {
  const url = `${BDNS_DETAIL_BASE}?vpd=GE&numConv=${encodeURIComponent(String(numConv))}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), BDNS_DETAIL_TIMEOUT_MS)
  try {
    const r = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'AlamosInnovacionCRM/1.0' },
      signal: controller.signal,
    })
    if (!r.ok) return { data: null, status: String(r.status) }
    return { data: await r.json(), status: 'ok' }
  } catch {
    return { data: null, status: controller.signal.aborted ? 'timeout' : 'network' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Pide fichas de BDNS sin saturar: pocas a la vez, un reintento para las que fallan y,
 * si BDNS empieza a rechazar seguido, pausa y baja el ritmo; si sigue, para y deja el
 * resto para la próxima sincronización.
 */
async function fetchBDNSDetailsPolite(numConvs: Array<string | number>) {
  const startedAt = Date.now()
  const outOfTime = () => Date.now() - startedAt > BDNS_DETAIL_TIME_BUDGET_MS
  const queue = numConvs.slice()
  const retryQueue: Array<string | number> = []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const details: any[] = []
  const statuses: Record<string, number> = {}
  let failed = 0
  let consecutiveFailures = 0
  let slowedDown = false
  let stoppedEarly = false
  let pauseUntil = 0
  let lanes = BDNS_DETAIL_CONCURRENCY

  const work = async (lane: number, list: Array<string | number>, isRetry: boolean) => {
    while (!stoppedEarly && lane < lanes && !outOfTime()) {
      const wait = pauseUntil - Date.now()
      if (wait > 0) await sleepMs(wait)
      const n = list.shift()
      if (n === undefined) return
      const out = await fetchBDNSDetailOutcome(n)
      statuses[out.status] = (statuses[out.status] || 0) + 1
      if (out.data) {
        details.push(out.data)
        consecutiveFailures = 0
        continue
      }
      if (out.status === '404') continue
      consecutiveFailures++
      if (isRetry) failed++
      else retryQueue.push(n)
      if (consecutiveFailures >= 10) {
        consecutiveFailures = 0
        if (!slowedDown) {
          slowedDown = true
          lanes = 2
          pauseUntil = Date.now() + 8000
        } else {
          stoppedEarly = true
        }
      }
    }
  }

  await Promise.all(Array.from({ length: BDNS_DETAIL_CONCURRENCY }, (_, i) => work(i, queue, false)))
  if (!stoppedEarly && retryQueue.length > 0 && !outOfTime()) {
    await sleepMs(1500)
    const retryList = retryQueue.splice(0)
    await Promise.all(Array.from({ length: Math.min(lanes, 3) }, (_, i) => work(i, retryList, true)))
    failed += retryList.length
  } else {
    failed += retryQueue.length
  }
  return { details, statuses, failed, notAttempted: queue.length, stoppedEarly, elapsedMs: Date.now() - startedAt }
}

async function fetchBDNSCalls(knownIds: Set<string> = new Set()): Promise<{ calls: NormalizedCall[]; stats: BDNSSyncStats }> {
  const stats: BDNSSyncStats = {
    scanned: 0, organoMatched: 0, known: 0, directByTitle: 0, zeroScore: 0, candidates: 0,
    requested: 0, fetched: 0, failed: 0, pending: 0, stoppedEarly: false, statuses: {}, returned: 0,
  }
  // ESTRATEGIA: paginar el search SIN filtro de fecha (porque excluye Forthcoming)
  // y filtrar al organo:
  //   - nivel1 = AUTONOMICA → todos (todas las CCAA)
  //   - nivel1 = ESTADO → solo si nivel2 está en lista cerrada de ministerios
  //   - resto (LOCAL) → descartado
  //
  // BDNS sin filtro fecha devuelve por numeroConvocatoria DESC, así que las primeras
  // páginas son las más recientes. 50 pages × 200 = 10.000 calls cubre ~6 semanas de
  // BDNS activity, más que suficiente para captar Forthcoming + Open recientes.

  // 30 pages × 200 = 6000 calls (unas 3-4 semanas de BDNS). Lo que entra se conserva en
  // Discovery mientras siga abierto, así que basta con no perder lo recién registrado.
  const MAX_SEARCH_PAGES = 30

  // Patrones de match para nivel2 = ministerios relevantes. Substring match
  // (case-insensitive) para tolerar variaciones del nombre completo.
  const ALLOWED_MINISTRY_PATTERNS = [
    'MINISTERIO DE CULTURA',
    'MINISTERIO DE CIENCIA',
    'MINISTERIO DE ASUNTOS EXTERIORES',
    'MINISTERIO PARA LA TRANSFORMACIÓN DIGITAL',
    'MINISTERIO PARA LA TRANSFORMACION DIGITAL', // sin tilde por si BDNS varía
    'MINISTERIO DE INDUSTRIA',
    'MINISTERIO DE TRABAJO',
    'MINISTERIO DE TRANSPORTES',
    'MINISTERIO DE ECONOMÍA',
    'MINISTERIO DE ECONOMIA',
  ]

  // Match autonomic level — BDNS puede usar varias formas
  const AUTONOMIC_LEVEL_PATTERNS = [
    'AUTONOMICA', 'AUTONOMICO', 'AUTONÓMICA', 'AUTONÓMICO',
    'COMUNIDAD AUTONOMA', 'COMUNIDAD AUTÓNOMA',
    'CCAA', 'C.A.', 'AUTONOMIA',
  ]
  // Devuelve true si esta call entra por nuestro filtro de organos
  const isRelevantOrgano = (nivel1?: string, nivel2?: string): boolean => {
    const n1 = String(nivel1 || '').toUpperCase().trim()
    const n2 = String(nivel2 || '').toUpperCase().trim()
    // Autonomic: cualquier variante
    if (AUTONOMIC_LEVEL_PATTERNS.some(p => n1 === p || n1.startsWith(p))) return true
    // Estado: solo los ministerios autorizados
    if (n1 === 'ESTADO') {
      return ALLOWED_MINISTRY_PATTERNS.some(m => n2.includes(m))
    }
    return false
  }

  const allRelevantSearchItems = new Map<string, BDNSSearchItem>()

  // Una página de búsqueda, con un reintento si BDNS falla
  const fetchSearchPage = async (queryParams: string, page: number) => {
    const url = `${BDNS_SEARCH_BASE}?${queryParams}&pageSize=200&page=${page}`
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const resp = await fetch(url, {
          headers: { Accept: 'application/json', 'User-Agent': 'AlamosInnovacionCRM/1.0' },
        })
        if (resp.ok) return await resp.json() as { content?: unknown[]; last?: boolean }
      } catch {
        /* se reintenta una vez */
      }
      if (attempt === 0) await sleepMs(1500)
    }
    return null
  }

  // Helper para paginar un endpoint con filtros opcionales
  const paginatedSearch = async (label: string, queryParams: string, maxPages: number) => {
    let scanned = 0, relevant = 0, failedPages = 0
    let stopPaging = false
    const SEARCH_BATCH = 4
    for (let start = 0; start < maxPages && !stopPaging; start += SEARCH_BATCH) {
      const pages = Array.from({ length: Math.min(SEARCH_BATCH, maxPages - start) }, (_, i) => start + i)
      const responses = await Promise.all(pages.map(async p => ({ page: p, data: await fetchSearchPage(queryParams, p) })))
      for (const r of responses) {
        if (!r.data) { failedPages++; continue }
        const pageItems = (r.data.content || []) as Array<Partial<BDNSSearchItem>>
        scanned += pageItems.length
        for (const it of pageItems) {
          if (it.numeroConvocatoria === undefined || it.numeroConvocatoria === null) continue
          if (!isRelevantOrgano(it.nivel1, it.nivel2)) continue
          const key = String(it.numeroConvocatoria)
          if (!allRelevantSearchItems.has(key)) relevant++
          allRelevantSearchItems.set(key, {
            numeroConvocatoria: it.numeroConvocatoria,
            nivel1: it.nivel1,
            nivel2: it.nivel2,
            nivel3: it.nivel3,
            descripcion: it.descripcion,
            fechaRecepcion: it.fechaRecepcion,
          })
        }
        if (r.data.last || pageItems.length < 200) stopPaging = true
      }
    }
    stats.scanned += scanned
    console.log(`   ↳ [${label}] scanned ${scanned}, ${relevant} new relevant added${failedPages ? `, ${failedPages} pages failed` : ''}`)
  }

  console.log(`📡 BDNS search — pagination + text searches in parallel…`)
  // Estrategias en paralelo (≈42 páginas en total, como antes, para no saturar BDNS):
  //  1) Lo más reciente (capta Forthcoming y lo recién registrado)
  //  2-5) Títulos con innovación / investigación / I+D / innovador: llegan más atrás en
  //       el tiempo a las convocatorias que de verdad interesan
  await Promise.all([
    paginatedSearch('recent', 'vpd=GE', MAX_SEARCH_PAGES),
    paginatedSearch('INNOVACIÓN', `vpd=GE&descripcion=${encodeURIComponent('INNOVACIÓN')}`, 4),
    paginatedSearch('INVESTIGACIÓN', `vpd=GE&descripcion=${encodeURIComponent('INVESTIGACIÓN')}`, 4),
    paginatedSearch('I+D', `vpd=GE&descripcion=${encodeURIComponent('I+D')}`, 2),
    paginatedSearch('INNOVADOR', `vpd=GE&descripcion=${encodeURIComponent('INNOVADOR')}`, 2),
  ])
  stats.organoMatched = allRelevantSearchItems.size
  console.log(`   ✓ BDNS search: ${allRelevantSearchItems.size} unique calls passed organo filter across all strategies`)

  if (allRelevantSearchItems.size === 0) return { calls: [], stats }

  // Paso 2: puntuar con lo que trae la búsqueda (título + órgano) y pedir ficha solo a
  // las prometedoras, de más a menos relevante y de más nueva a más antigua.
  // Por el título solo se descartan las que claramente no admiten solicitud: nominativas o
  // "concesión directa" sin convocatoria. Las de concesión directa CON convocatoria (p. ej.
  // GoToMarket Extremadura: se piden hasta agotar crédito) sí interesan.
  const isDirectByTitle = (title: string) => {
    const t = foldAccents(title)
    if (/nominativ/.test(t)) return true
    return /concesion\s+directa/.test(t) && !/convoca|convocatoria abierta|hasta agotar/.test(t)
  }
  const candidates: Array<{ id: string | number; tier: number; num: number }> = []
  for (const [key, it] of allRelevantSearchItems) {
    if (knownIds.has(key)) { stats.known++; continue }
    const title = String(it.descripcion || '').trim()
    if (title && isDirectByTitle(title)) { stats.directByTitle++; continue }
    // Si la búsqueda no trae título no se puede puntuar: se pide la ficha igualmente
    let score = 50
    if (title) {
      score = calculateRdiScore({
        externalId: key,
        source: 'BDNS',
        title,
        fundingBody: it.nivel3 || it.nivel2 || it.nivel1 || '',
        program: [it.nivel3, it.nivel2, it.nivel1].filter(Boolean).join(' · '),
        externalStatus: 'unknown',
        url: '',
        actionable: true,
      }).score
    }
    if (score <= 0) { stats.zeroScore++; continue }
    candidates.push({ id: it.numeroConvocatoria, tier: score >= 70 ? 0 : score >= 50 ? 1 : 2, num: Number(key) || 0 })
  }
  candidates.sort((a, b) => a.tier - b.tier || b.num - a.num)
  stats.candidates = candidates.length
  const toFetch = candidates.slice(0, BDNS_DETAIL_BUDGET)
  stats.requested = toFetch.length

  console.log(`   📡 Fetching ${toFetch.length}/${candidates.length} BDNS details (known ${stats.known}, direct by title ${stats.directByTitle}, no R+D+i signal ${stats.zeroScore})…`)
  const pool = await fetchBDNSDetailsPolite(toFetch.map(c => c.id))
  const details = pool.details
  stats.fetched = details.length
  stats.failed = pool.failed
  stats.statuses = pool.statuses
  stats.stoppedEarly = pool.stoppedEarly
  stats.pending = (candidates.length - toFetch.length) + pool.notAttempted + pool.failed
  console.log(`   ✓ Retrieved ${details.length}/${toFetch.length} details in ${(pool.elapsedMs / 1000).toFixed(1)}s · statuses ${JSON.stringify(pool.statuses)} · pending for next sync ${stats.pending}${pool.stoppedEarly ? ' · STOPPED: BDNS rejecting requests' : ''}`)

  // Paso 3a: Filtra por tipoConvocatoria — descartamos Concesión directa
  // (son nominativas con beneficiario predeterminado, no son competitivas, no aplican).
  // Solo fuera las que no tienen convocatoria pública: "Concesión directa - instrumental"
  // (nominativas, beneficiario predeterminado). "Concesión directa - canónica" sí tiene
  // convocatoria y cualquiera que cumpla requisitos puede pedirla (p. ej. GoToMarket).
  const beforeTipoFilter = details.length
  const competitiveDetails = details.filter(d => {
    const tipo = foldAccents(String(d?.tipoConvocatoria || ''))
    if (tipo.includes('instrumental')) return false
    if (tipo.includes('concesion directa') && !tipo.includes('canonica')) return false
    return true
  })
  console.log(`   📦 BDNS after tipoConvocatoria filter (excluded Concesión directa): ${competitiveDetails.length} (was ${beforeTipoFilter})`)

  // Paso 3b: Filtra por fechaFinSolicitud >= hoy (con 1 día de gracia por UTC)
  const todayMs = Date.now() - 86400000
  const stillOpen = competitiveDetails.filter(d => {
    const closeStr = d?.fechaFinSolicitud
    if (!closeStr) return true // sin fecha → mantenemos (puede ser Forthcoming sin planificar)
    const t = new Date(String(closeStr)).getTime()
    if (Number.isNaN(t)) return true
    return t >= todayMs
  })
  console.log(`   📦 BDNS after deadline filter: ${stillOpen.length} (was ${competitiveDetails.length})`)

  // Paso 4: Normaliza
  const calls = stillOpen.map(d => normalizeBDNSCall(d)).filter(Boolean) as NormalizedCall[]
  stats.returned = calls.length
  return { calls, stats }
}

function formatBDNSDate(d: Date): string {
  // BDNS espera fechas como DD/MM/YYYY o YYYY-MM-DD según endpoint. Probamos DD/MM/YYYY que es lo que devuelve también.
  const dd = String(d.getDate()).padStart(2, '0')
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const yyyy = d.getFullYear()
  return `${dd}/${mm}/${yyyy}`
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeBDNSCall(raw: any): NormalizedCall | null {
  try {
    // ID externo
    const externalId = String(
      raw.codigoBDNS ||
      raw.numeroConvocatoria ||
      raw.id ||
      ''
    )
    if (!externalId) return null

    // Título: descripcion es lo más completo
    const title = String(raw.descripcion || raw.descripcionLeng || externalId)

    // Organo es objeto {nivel1, nivel2, nivel3} → program más específico al menos específico
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const organo = (raw.organo || {}) as { nivel1?: string; nivel2?: string; nivel3?: string }
    const organoParts = [organo.nivel3, organo.nivel2, organo.nivel1].filter(Boolean)
    const program = organoParts.length > 0 ? organoParts.join(' · ') : 'Administración Pública'
    // fundingBody: el más específico (nivel3 es la entidad concedente, ej. "AYUNTAMIENTO DE VIGO")
    const fundingBody = organo.nivel3 || organo.nivel2 || organo.nivel1 || 'Administración Pública'

    // Type of Action: combina instrumentos[] + tipoConvocatoria
    //   instrumentos: [{descripcion: 'SUBVENCIÓN Y ENTREGA…'}]
    //   tipoConvocatoria: 'Concesión directa - instrumental'
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const instrumentos: Array<{ descripcion?: string }> = Array.isArray(raw.instrumentos) ? raw.instrumentos : []
    const instrumentoStr = instrumentos.map(i => i.descripcion).filter(Boolean).join(', ')
    const tipoConvocatoria = String(raw.tipoConvocatoria || '').trim()
    const typeOfActionParts: string[] = []
    if (instrumentoStr) typeOfActionParts.push(instrumentoStr)
    if (tipoConvocatoria && tipoConvocatoria !== instrumentoStr) typeOfActionParts.push(tipoConvocatoria)
    const typeOfAction = typeOfActionParts.join(' — ') || undefined

    // Region: regiones[] como array de {descripcion}
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const regiones: Array<{ descripcion?: string }> = Array.isArray(raw.regiones) ? raw.regiones : []
    const region = regiones.map(r => r.descripcion).filter(Boolean).join(', ') || undefined

    // Budget: presupuestoTotal es un número (no string)
    let budget: string | undefined
    if (typeof raw.presupuestoTotal === 'number' && raw.presupuestoTotal > 0) {
      budget = formatEuroCompact(raw.presupuestoTotal)
    } else if (typeof raw.presupuestoTotal === 'string' && raw.presupuestoTotal) {
      const n = Number(raw.presupuestoTotal)
      if (!Number.isNaN(n) && n > 0) budget = formatEuroCompact(n)
    }

    // Fechas
    const fechaInicio = String(raw.fechaInicioSolicitud || '').trim()
    const fechaFin = String(raw.fechaFinSolicitud || '').trim()

    // externalStatus según las fechas (mismo criterio que EU):
    //   forthcoming = aún no ha empezado el periodo de solicitud
    //   open        = estamos dentro del periodo
    //   closed      = ya pasó la fecha fin
    const now = Date.now()
    const initMs = fechaInicio ? new Date(fechaInicio).getTime() : NaN
    const closeMs = fechaFin ? new Date(fechaFin).getTime() : NaN
    let externalStatus: ExternalStatus = 'unknown'
    if (!Number.isNaN(closeMs) && closeMs < now - 86400000) externalStatus = 'closed'
    else if (!Number.isNaN(initMs) && initMs > now) externalStatus = 'forthcoming'
    else if (!Number.isNaN(closeMs) && closeMs >= now - 86400000) externalStatus = 'open'

    // URL portal de BDNS
    const callUrl = `https://www.pap.hacienda.gob.es/bdnstrans/GE/es/convocatoria/${externalId}`

    return {
      externalId,
      source: 'BDNS',
      title,
      fundingBody,
      program,
      typeOfAction,
      openDate: fechaInicio || undefined,
      closeDate: fechaFin || undefined,
      budget,
      externalStatus,
      url: callUrl,
      description: undefined,
      geographicScope: 'National',
      aidType: 'Grant',
      // Antes filtrábamos por keywords I+D+i, pero perdíamos demasiadas. Marcamos todas
      // como actionable (igual que las EU); el usuario decide en la UI con los filtros.
      actionable: true,
      region,
    }
  } catch (err) {
    console.error('normalizeBDNSCall failed:', err)
    return null
  }
}

function parseSpanishDate(s: string): Date {
  // BDNS devuelve a veces "DD/MM/YYYY", a veces "YYYY-MM-DD"
  const m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/)
  if (m) {
    return new Date(`${m[3]}-${m[2]}-${m[1]}`)
  }
  return new Date(s)
}

/* ----------------------------------------------------------
   Endpoint /discovery/sync
   ---------------------------------------------------------- */

app.post('/discovery/sync', requireAuth, async (req, res) => {
  const { source, knownIds } = (req.body || {}) as { source?: DiscoverySource | 'all'; knownIds?: unknown }
  const targets: DiscoverySource[] = source === 'all' || !source
    ? ['EU_PORTAL', 'BDNS']
    : [source]
  // Códigos BDNS que Discovery ya tiene: no se vuelve a pedir su ficha
  const knownBdns = new Set<string>(
    Array.isArray(knownIds)
      ? knownIds.filter(x => typeof x === 'string' || typeof x === 'number').slice(0, 5000).map(String)
      : []
  )

  const allCalls: NormalizedCall[] = []
  const errors: Record<string, string> = {}
  let bdnsStats: BDNSSyncStats | undefined

  for (const s of targets) {
    try {
      console.log(`🔭 Discovery: syncing ${s}…`)
      if (s === 'EU_PORTAL') {
        const calls = await fetchEUCalls()
        console.log(`   → EU portal returned ${calls.length} calls`)
        allCalls.push(...calls)
      } else if (s === 'BDNS') {
        const { calls, stats } = await fetchBDNSCalls(knownBdns)
        bdnsStats = stats
        console.log(`   → BDNS returned ${calls.length} calls`)
        allCalls.push(...calls)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error'
      console.error(`❌ Discovery sync error for ${s}:`, msg)
      errors[s] = msg
    }
  }

  // Enriquecer cada call con rdiScore (0-100) — usado por el módulo Roadmap como filtro
  for (const c of allCalls) {
    const { score, reasons } = calculateRdiScore(c)
    c.rdiScore = score
    c.rdiReasons = reasons
    c.scoreVersion = RDI_SCORE_VERSION
  }
  const idiHigh = allCalls.filter(c => (c.rdiScore || 0) >= 80).length
  const idiMid = allCalls.filter(c => (c.rdiScore || 0) >= 50 && (c.rdiScore || 0) < 80).length
  console.log(`🎯 R+D+i scoring: ${idiHigh} high (≥80), ${idiMid} mid (50-79), ${allCalls.length - idiHigh - idiMid} low (<50)`)

  res.json({
    calls: allCalls,
    syncedAt: new Date().toISOString(),
    sources: targets,
    errors,
    counts: {
      total: allCalls.length,
      eu: allCalls.filter(c => c.source === 'EU_PORTAL').length,
      bdns: allCalls.filter(c => c.source === 'BDNS').length,
      actionable: allCalls.filter(c => c.actionable).length,
      idiHigh,
      idiMid,
    },
    diagnostics: bdnsStats ? { bdns: bdnsStats } : undefined,
  })
})

// Carga fichas del agente al arrancar
loadAllFichas()

app.listen(PORT, () => {
  console.log(`Backend running on port ${PORT}`)
  console.log(`📚 Agent fichas indexed: ${getFichasIndex().length}`)
  if (!anthropic) {
    console.warn('⚠️  ANTHROPIC_API_KEY not configured — /ai/analyze-client-context will return 503')
  } else {
    console.log(`✅ Anthropic configured with model: ${CLAUDE_MODEL}`)
  }
  console.log('🔭 Discovery endpoint ready at POST /discovery/sync')

  // Brevo desactiva una clave de API que pasa 90 días sin una llamada correcta, y los correos
  // de contraseña son poco frecuentes: una consulta ligera al arrancar y cada día la mantiene viva.
  const keepBrevoAlive = async () => {
    const result = await brevoKeepAlive()
    if (result !== null && !result.ok) console.warn(`Brevo keep-alive failed: HTTP ${result.status}`)
  }
  setTimeout(() => void keepBrevoAlive(), 60_000).unref()
  setInterval(() => void keepBrevoAlive(), 24 * 60 * 60 * 1000).unref()
})
