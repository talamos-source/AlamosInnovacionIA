/* ============================================================
   Fusión a tres bandas de la copia del CRM (dic. 2026)
   ------------------------------------------------------------
   Cada navegador guarda una copia completa de los datos. Para
   juntar la copia local con la del servidor se compara cada una
   con la «base»: la última versión que ambos tenían en común.
     · lo que solo cambió en local      → se queda lo local
     · lo que solo cambió en el servidor → se toma del servidor
       (incluidos los borrados: ya no «resucitan»)
     · lo que cambió en los dos          → se fusiona por dentro, a
       cualquier profundidad (listas por id, objetos campo a campo:
       p. ej. dos tareas nuevas en el mismo proyecto se quedan las
       dos); si chocan en el mismo dato gana la entidad más reciente
       (updatedAt) o, si no hay fechas, lo local (o el servidor, si
       se pide)
   Sin base (primera vez) se hace la unión: no se pierde nada.
   ============================================================ */

export type Snapshot = Record<string, string>

export type MergeOptions = {
  /** En un choque sin fechas para decidir, gana el servidor (por defecto gana lo local). */
  preferServer?: boolean
}

type Json = unknown
type Obj = Record<string, unknown>
type Side = 'local' | 'server'

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

// Texto canónico ya calculado de cada objeto (las comparaciones se repiten en cada nivel)
const canonicalMemo = new WeakMap<object, string>()

/** JSON con las claves ordenadas: dos copias con el mismo contenido dan el mismo texto. */
export const canonical = (v: Json): string => {
  if (!v || typeof v !== 'object') return JSON.stringify(v) ?? 'null'
  const cached = canonicalMemo.get(v)
  if (cached !== undefined) return cached
  let out: string
  if (Array.isArray(v)) out = `[${v.map(canonical).join(',')}]`
  else {
    const o = v as Obj
    out = `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`
  }
  canonicalMemo.set(v, out)
  return out
}

const same = (a: Json | undefined, b: Json | undefined) =>
  a === undefined || b === undefined ? a === b : a === b || canonical(a) === canonical(b)

const parse = (raw: string | undefined): Json | undefined => {
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/** Identificador de una entidad dentro de una lista: id (o email, para los usuarios). */
const keyOf = (v: unknown): string | null => {
  if (!isObj(v)) return null
  const id = v.id ?? v.email
  return typeof id === 'string' || typeof id === 'number' ? String(id) : null
}

/**
 * Lista de entidades con identificador único (clientes, propuestas, tareas, contactos…).
 * La lista vacía también vale. Con identificadores repetidos o sin ellos no se fusiona por
 * entidad (se perderían elementos): se trata como un valor entero.
 */
const isEntityList = (v: unknown): v is Obj[] => {
  if (!Array.isArray(v)) return false
  const seen = new Set<string>()
  for (const e of v) {
    const id = keyOf(e)
    if (id === null || seen.has(id)) return false
    seen.add(id)
  }
  return true
}

const timeOf = (v: unknown): number => {
  if (!isObj(v)) return Number.NaN
  const t = v.updatedAt ?? v.lastModified
  return typeof t === 'string' ? Date.parse(t) : Number.NaN
}

/** Quién gana los choques dentro de esta entidad: la más reciente si ambas tienen fecha. */
const winnerOf = (local: Json, server: Json, inherited: Side): Side => {
  const lt = timeOf(local)
  const st = timeOf(server)
  if (Number.isFinite(lt) && Number.isFinite(st) && lt !== st) return lt > st ? 'local' : 'server'
  return inherited
}

const indexByKey = (list: Obj[] | undefined) => {
  const map = new Map<string, Obj>()
  for (const e of list || []) {
    const id = keyOf(e)
    if (id !== null && !map.has(id)) map.set(id, e)
  }
  return map
}

/** Fusiona un valor cualquiera (undefined = no existe: borrado o nunca creado). */
const mergeAny = (b: Json | undefined, l: Json | undefined, s: Json | undefined, winner: Side): Json | undefined => {
  if (same(l, s)) return l
  if (same(l, b)) return s // solo cambió (o se borró) en el servidor
  if (same(s, b)) return l // solo cambió (o se borró) en local
  // cambió en los dos lados
  if (l === undefined) return s // borrado aquí pero modificado allí: se conserva la modificación
  if (s === undefined) return l
  if (isEntityList(l) && isEntityList(s) && (b === undefined || isEntityList(b))) {
    return mergeLists(b as Obj[] | undefined, l, s, winner)
  }
  if (isObj(l) && isObj(s) && (b === undefined || isObj(b))) {
    return mergeObjects(b as Obj | undefined, l, s, winnerOf(l, s, winner))
  }
  return winner === 'server' ? s : l
}

/** Objetos campo a campo; el orden de los campos sigue al local. */
const mergeObjects = (b: Obj | undefined, l: Obj, s: Obj, winner: Side): Obj => {
  const out: Obj = {}
  const keys = [...Object.keys(l), ...Object.keys(s).filter((k) => !(k in l))]
  for (const k of keys) {
    const v = mergeAny(b?.[k], l[k], s[k], winner)
    if (v !== undefined) out[k] = v
  }
  return out
}

/**
 * Listas de entidades: cada una por separado. El orden sigue al del servidor y las creadas
 * solo en local se colocan detrás de la que tenían delante en local.
 */
const mergeLists = (base: Obj[] | undefined, local: Obj[], server: Obj[], winner: Side): Obj[] => {
  const B = indexByKey(base)
  const L = indexByKey(local)
  const S = indexByKey(server)
  const result = new Map<string, Obj>()
  for (const id of new Set([...S.keys(), ...L.keys()])) {
    const v = mergeAny(B.get(id), L.get(id), S.get(id), winner)
    if (v !== undefined) result.set(id, v as Obj)
  }
  const order: string[] = [...S.keys()].filter((id) => result.has(id))
  const placed = new Set(order)
  let prev: string | null = null
  for (const id of L.keys()) {
    if (!result.has(id)) continue
    if (!placed.has(id)) {
      const at = prev === null ? 0 : order.indexOf(prev) + 1
      order.splice(at, 0, id)
      placed.add(id)
    }
    prev = id
  }
  return order.map((id) => result.get(id) as Obj)
}

/**
 * Fusiona el valor de una clave (texto JSON) en las tres copias. Devuelve el texto resultante
 * (el mismo texto de una de las copias cuando no hay nada que fusionar).
 */
export const mergeValue3 = (
  baseRaw: string | undefined,
  localRaw: string | undefined,
  serverRaw: string | undefined,
  opts: MergeOptions = {},
): string | undefined => {
  if (localRaw === serverRaw) return localRaw
  if (localRaw === undefined) return serverRaw // nunca se borra una clave entera
  if (serverRaw === undefined) return localRaw
  if (localRaw === baseRaw) return serverRaw
  if (serverRaw === baseRaw) return localRaw
  const b = parse(baseRaw)
  const l = parse(localRaw)
  const s = parse(serverRaw)
  if (same(l, s)) return localRaw
  const merged = mergeAny(b, l, s, opts.preferServer ? 'server' : 'local')
  if (merged === l) return localRaw
  if (merged === s) return serverRaw
  return JSON.stringify(merged)
}

/** Fusiona dos copias completas a partir de la base común (o la unión si no hay base). */
export const mergeSnapshots = (
  base: Snapshot | null,
  local: Snapshot,
  server: Snapshot,
  opts: MergeOptions = {},
  keys?: readonly string[],
): Snapshot => {
  const out: Snapshot = {}
  const all = keys ? [...keys] : [...new Set([...Object.keys(server), ...Object.keys(local)])]
  for (const key of all) {
    const v = mergeValue3(base ? base[key] : undefined, local[key], server[key], opts)
    if (v !== undefined) out[key] = v
  }
  return out
}
