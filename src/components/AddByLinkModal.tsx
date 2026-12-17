import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, ExternalLink, Link2, Loader2 } from 'lucide-react'
import Modal from './Modal'
import { getAiApiBase } from '../utils/aiApiBase'
import type { DiscoveryCall } from '../pages/Discovery'
import {
  AID_TYPES,
  SCOPES,
  bareBdnsCode,
  bdnsUrl,
  dayOf,
  draftFromExtraction,
  draftProblems,
  emptyDraft,
  ensureScheme,
  findExistingCall,
  isValidLink,
  knownSourceOf,
  type ExtractedCall,
  type KnownSource,
  type LinkDraft,
} from '../utils/discoveryLink'

/* ============================================================
   «Add by link» — pegas el enlace de una convocatoria, la IA
   rellena los datos y los revisas antes de añadirla a Discovery.
   También sirve para corregir una ya añadida (editCall).
   ============================================================ */

type Stage = 'url' | 'reading' | 'review'

interface Props {
  isOpen: boolean
  onClose: () => void
  /** Convocatorias vigentes de Discovery, para no duplicar. */
  calls: DiscoveryCall[]
  onAdd: (draft: LinkDraft) => void
  onShowExisting: (call: DiscoveryCall) => void
  /** Corregir una convocatoria añadida por enlace. */
  editCall?: DiscoveryCall | null
  onSaveEdit?: (draft: LinkDraft) => void
}

const WARNING_TEXT: Record<string, string> = {
  not_a_call: 'This page does not look like a specific call. Check the fields before adding it.',
  no_deadline: 'No deadline found on the page. Add it if you know it.',
  closed: 'According to the page, this call is already closed.',
  direct_award: 'BDNS marks this as a direct award (no open application). Check it before adding.',
}

/** Lo escrito en el campo: un código BDNS («948002», «BDNS 948002») vale tanto como su enlace. */
const linkOf = (raw: string): string => {
  const code = bareBdnsCode(raw)
  return code ? bdnsUrl(code) : ensureScheme(raw)
}

const SOURCE_NAME: Record<KnownSource['source'], string> = {
  EU_PORTAL: 'EU Funding & Tenders portal',
  BDNS: 'BDNS',
}

const formatDay = (iso: string): string => {
  const d = new Date(`${iso.slice(0, 10)}T12:00:00`)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
}

const draftFromCall = (c: DiscoveryCall): LinkDraft => ({
  ...emptyDraft(c.url, c.title),
  fundingBody: c.fundingBody || '',
  program: c.program || '',
  geographicScope: c.geographicScope || 'European',
  typeOfAction: c.typeOfAction || '',
  aidType: c.aidType || '',
  openDate: dayOf(c.openDate || ''),
  closeDate: c.closeDate || '',
  budget: c.budget || '',
  description: c.description || '',
  pageStatus: c.externalStatus,
})

const isPast = (closeDate: string): boolean => {
  if (!closeDate) return false
  const end = /T\d/.test(closeDate) ? Date.parse(closeDate) : Date.parse(`${closeDate}T23:59:59`)
  return !Number.isNaN(end) && end < Date.now()
}

const AddByLinkModal = ({ isOpen, onClose, calls, onAdd, onShowExisting, editCall, onSaveEdit }: Props) => {
  const [stage, setStage] = useState<Stage>('url')
  const [url, setUrl] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [canFillByHand, setCanFillByHand] = useState(false)
  const [pageTitle, setPageTitle] = useState('')
  const [existing, setExisting] = useState<DiscoveryCall | null>(null)
  const [known, setKnown] = useState<KnownSource | null>(null)
  const [warnings, setWarnings] = useState<string[]>([])
  const [draft, setDraft] = useState<LinkDraft | null>(null)
  const [showProblems, setShowProblems] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  /** Lectura en curso: una respuesta que llega tras cerrar o cancelar se ignora. */
  const requestRef = useRef(0)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const editing = !!editCall

  // Estado limpio cada vez que se abre (o en modo corrección, con los datos de la convocatoria)
  useEffect(() => {
    requestRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    if (!isOpen) return
    setError(null)
    setCanFillByHand(false)
    setPageTitle('')
    setExisting(null)
    setKnown(null)
    setWarnings([])
    setShowProblems(false)
    if (editCall) {
      setUrl(editCall.url)
      setDraft(draftFromCall(editCall))
      setStage('review')
    } else {
      setUrl('')
      setDraft(null)
      setStage('url')
      setTimeout(() => inputRef.current?.focus(), 50)
    }
  }, [isOpen, editCall])

  const resetMessages = () => {
    setError(null)
    setCanFillByHand(false)
    setExisting(null)
    setKnown(null)
  }

  const fillByHand = () => {
    setDraft(emptyDraft(linkOf(url), pageTitle))
    setWarnings([])
    resetMessages()
    setStage('review')
  }

  const readPage = async () => {
    resetMessages()
    const link = linkOf(url)
    if (!isValidLink(link)) {
      setError('Paste the full web address of the call (https://…) or a BDNS code.')
      return
    }
    const already = findExistingCall(calls, link)
    if (already) {
      setExisting(already)
      return
    }
    // Las del portal UE llegan con Sync. Las de la BDNS las lee el servidor al momento.
    const source = knownSourceOf(link)
    if (source && source.source === 'EU_PORTAL') {
      setKnown(source)
      setCanFillByHand(true)
      return
    }

    setStage('reading')
    const controller = new AbortController()
    abortRef.current = controller
    const myRequest = ++requestRef.current
    const timer = setTimeout(() => controller.abort(), 90000)
    try {
      const token = localStorage.getItem('authToken') || ''
      const res = await fetch(`${getAiApiBase()}/discovery/from-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ url: link }),
        signal: controller.signal,
      })
      const body = await res.json().catch(() => ({})) as {
        call?: ExtractedCall
        warnings?: string[]
        error?: string
        code?: string
        pageTitle?: string
      }
      if (requestRef.current !== myRequest) return
      if (!res.ok || !body.call) {
        if (body.pageTitle) setPageTitle(body.pageTitle)
        const message = res.status === 401
          ? 'Your session has expired. Sign in again.'
          : res.status === 403
            ? 'Your account cannot use this feature.'
            : res.status === 404
              ? 'The server does not have this feature yet (deploy pending). Fill it in by hand for now.'
              : body.error || `The page could not be read (HTTP ${res.status}).`
        setError(message)
        setCanFillByHand(res.status !== 401 && res.status !== 403 && body.code !== 'blocked_url' && body.code !== 'invalid_url')
        setStage('url')
        return
      }
      // Tras redirecciones puede ser otra dirección: también se mira si ya está
      const finalUrl = body.call.url || link
      const dup = finalUrl !== link ? findExistingCall(calls, finalUrl) : undefined
      if (dup) {
        setExisting(dup)
        setStage('url')
        return
      }
      setDraft(draftFromExtraction(body.call, link))
      setWarnings((body.warnings || []).filter(w => WARNING_TEXT[w]))
      setStage('review')
    } catch (err) {
      if (requestRef.current !== myRequest) return
      const aborted = err instanceof Error && err.name === 'AbortError'
      setError(aborted
        ? 'The server took too long (it may be waking up). Try again in a minute, or fill it in by hand.'
        : 'Could not reach the server. Try again in a minute, or fill it in by hand.')
      setCanFillByHand(true)
      setStage('url')
    } finally {
      clearTimeout(timer)
      if (abortRef.current === controller) abortRef.current = null
    }
  }

  const cancelReading = () => {
    requestRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    setStage('url')
  }

  const update = (patch: Partial<LinkDraft>) => setDraft(d => (d ? { ...d, ...patch } : d))

  const problems = draft ? draftProblems(draft) : []
  const pastDeadline = draft ? isPast(draft.closeDate) : false

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!draft) return
    if (problems.length > 0 || pastDeadline) {
      setShowProblems(true)
      return
    }
    if (editing) onSaveEdit?.(draft)
    else onAdd(draft)
  }

  const title = editing ? 'Edit call added by link' : 'Add a call by link'

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={title}>
      {stage !== 'review' && (
        <div className="abl">
          <p className="abl-intro">
            For calls that Discovery does not bring in: European partnerships, open calls of EU projects,
            foundations, regional agencies… Paste the page of the call; the AI fills in the title, funder
            and deadlines, and you review them before adding. A BDNS link or code (e.g. «BDNS 948002»)
            is read straight from BDNS.
          </p>
          <form
            className="abl-url"
            onSubmit={e => { e.preventDefault(); if (stage === 'url') void readPage() }}
          >
            <div className="abl-url-input">
              <Link2 size={15} />
              <input
                ref={inputRef}
                type="text"
                inputMode="url"
                placeholder="https://… or BDNS code"
                value={url}
                disabled={stage === 'reading'}
                onChange={e => { setUrl(e.target.value); resetMessages() }}
                aria-label="Link to the call"
              />
            </div>
            {stage === 'reading' ? (
              <button type="button" className="btn-secondary" onClick={cancelReading}>Cancel</button>
            ) : (
              <button type="submit" className="btn-primary" disabled={!url.trim()}>Read page</button>
            )}
          </form>

          {stage === 'reading' && (
            <p className="abl-status">
              <Loader2 size={14} className="dt-spin" /> Reading the page and extracting the details… (up to a minute if the server is waking up)
            </p>
          )}

          {existing && (
            <div className="abl-note">
              <p><strong>Already in Discovery:</strong> «{existing.title}»
                {existing.closeDate ? ` · deadline ${formatDay(existing.closeDate)}` : ''}
                {existing.userStatus === 'dismissed' ? ' · dismissed' : ''}
              </p>
              <button type="button" className="btn-secondary" onClick={() => onShowExisting(existing)}>Show it</button>
            </div>
          )}

          {known && (
            <div className="abl-note">
              <p>
                This is a {SOURCE_NAME[known.source]} page. Those calls
                {known.source === 'EU_PORTAL' ? ' — including cascade open calls —' : ''} come in with
                <strong> Sync</strong>: press «Sync all sources». If it is still missing afterwards, fill it in by hand.
              </p>
              <button type="button" className="btn-secondary" onClick={fillByHand}>Fill in by hand</button>
            </div>
          )}

          {error && (
            <div className="abl-note abl-note--error">
              <p>{error}</p>
              {canFillByHand && (
                <button type="button" className="btn-secondary" onClick={fillByHand}>Fill in by hand</button>
              )}
            </div>
          )}
        </div>
      )}

      {stage === 'review' && draft && (
        <form className="modal-form abl-form" onSubmit={submit}>
          {warnings.length > 0 && (
            <div className="abl-warnings">
              {warnings.map(w => (
                <p key={w}><AlertTriangle size={13} /> {WARNING_TEXT[w]}</p>
              ))}
            </div>
          )}
          {!editing && (
            <p className="abl-review-hint">Check what the AI found and fix anything before adding it.</p>
          )}

          <div className="form-group">
            <label htmlFor="abl-title">Title <span className="required">*</span></label>
            <input
              id="abl-title"
              type="text"
              value={draft.title}
              className={showProblems && problems.includes('title') ? 'error' : ''}
              onChange={e => update({ title: e.target.value })}
            />
          </div>

          <div className="form-row">
            <div className="form-group">
              <label htmlFor="abl-body">Funding body <span className="required">*</span></label>
              <input
                id="abl-body"
                type="text"
                value={draft.fundingBody}
                className={showProblems && problems.includes('fundingBody') ? 'error' : ''}
                onChange={e => update({ fundingBody: e.target.value })}
              />
            </div>
            <div className="form-group">
              <label htmlFor="abl-prog">Programme</label>
              <input id="abl-prog" type="text" value={draft.program} onChange={e => update({ program: e.target.value })} />
            </div>
          </div>

          <div className="form-row">
            <div className="form-group">
              <label htmlFor="abl-scope">Scope</label>
              <select
                id="abl-scope"
                value={draft.geographicScope}
                onChange={e => update({ geographicScope: e.target.value as LinkDraft['geographicScope'] })}
              >
                {SCOPES.map(s => <option key={s} value={s}>{s}</option>)}
              </select>
            </div>
            <div className="form-group">
              <label htmlFor="abl-aid">Aid type</label>
              <select
                id="abl-aid"
                value={draft.aidType}
                onChange={e => update({ aidType: e.target.value as LinkDraft['aidType'] })}
              >
                <option value="">—</option>
                {AID_TYPES.map(a => <option key={a} value={a}>{a}</option>)}
              </select>
            </div>
          </div>

          <div className="form-group">
            <label htmlFor="abl-toa">Type of action</label>
            <input id="abl-toa" type="text" value={draft.typeOfAction} onChange={e => update({ typeOfAction: e.target.value })} />
          </div>

          <div className="form-row">
            <div className="form-group">
              <label htmlFor="abl-open">Opening</label>
              <input id="abl-open" type="date" value={draft.openDate} onChange={e => update({ openDate: e.target.value })} />
            </div>
            <div className="form-group">
              <label htmlFor="abl-close">Deadline</label>
              <input
                id="abl-close"
                type="date"
                value={dayOf(draft.closeDate)}
                className={showProblems && pastDeadline ? 'error' : ''}
                onChange={e => update({ closeDate: e.target.value })}
              />
              {/T\d/.test(draft.closeDate) && (
                <span className="abl-field-hint">
                  {new Date(draft.closeDate).toLocaleString('en-GB', { hour: '2-digit', minute: '2-digit', timeZoneName: 'short' })} (your time)
                </span>
              )}
            </div>
          </div>

          {draft.deadlines.length > 0 && (
            <div className="abl-deadlines">
              <span className="abl-deadlines-label">Deadlines on the page:</span>
              {draft.deadlines.map(d => {
                const value = d.iso || d.date
                const active = draft.closeDate === value
                return (
                  <button
                    key={`${d.label}-${d.date}`}
                    type="button"
                    className={`abl-chip${active ? ' abl-chip--on' : ''}`}
                    onClick={() => update({ closeDate: value })}
                    title="Use this date as the deadline"
                  >
                    {d.label} · {formatDay(d.date)}{d.time ? ` ${d.time}` : ''}{d.timezone ? ` ${d.timezone}` : ''}
                  </button>
                )
              })}
            </div>
          )}
          {pastDeadline && (
            <p className="abl-inline-warning">
              <AlertTriangle size={13} /> This deadline has passed, so the call would not show in Discovery. Pick a later stage or date.
            </p>
          )}

          <div className="form-group">
            <label htmlFor="abl-budget">Budget</label>
            <input id="abl-budget" type="text" value={draft.budget} onChange={e => update({ budget: e.target.value })} />
          </div>

          <div className="form-group">
            <label htmlFor="abl-summary">Summary</label>
            <textarea id="abl-summary" rows={4} value={draft.description} onChange={e => update({ description: e.target.value })} />
          </div>

          <div className="form-group">
            <label htmlFor="abl-url">Link <span className="required">*</span></label>
            <div className="abl-link-row">
              <input
                id="abl-url"
                type="text"
                inputMode="url"
                value={draft.url}
                className={showProblems && problems.includes('url') ? 'error' : ''}
                onChange={e => update({ url: e.target.value })}
              />
              {isValidLink(draft.url) && (
                <a className="dt-link-btn" href={ensureScheme(draft.url)} target="_blank" rel="noopener noreferrer" title="Open the page">
                  <ExternalLink size={12} /> Open
                </a>
              )}
            </div>
          </div>

          {showProblems && problems.length > 0 && (
            <p className="error-message">Fill in the title, the funding body and a valid link.</p>
          )}

          <div className="modal-actions">
            {!editing && (
              <button type="button" className="btn-secondary" onClick={() => { setStage('url'); setShowProblems(false) }}>
                Back
              </button>
            )}
            <button type="button" className="btn-secondary" onClick={onClose}>Cancel</button>
            <button type="submit" className="btn-primary">{editing ? 'Save changes' : 'Add to Discovery'}</button>
          </div>
        </form>
      )}
    </Modal>
  )
}

export default AddByLinkModal
