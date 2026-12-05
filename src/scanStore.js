/* global setTimeout, clearTimeout */
import { NativeModules } from 'react-native'

/**
 * Canonical scan results and their persistence.
 *
 * The same scan (service type, protocol, domain...) writes to one catalog, no
 * matter how many components consume it. Found/resolved/remove events all
 * mutate that catalog, and every subscriber reads the same snapshot.
 */

const isThenable = value => value != null && typeof value.then === 'function'

const isIPv6 = address => address.includes(':')

const sortAddresses = addresses => {
  const list = Array.isArray(addresses) ? addresses.filter(address => typeof address === 'string') : []
  const unique = [...new Set(list)]
  const ipv4 = unique.filter(address => !isIPv6(address))
  const ipv6 = unique.filter(isIPv6)
  return [...ipv4, ...ipv6]
}

export const withAddressFamilies = service => {
  const addresses = sortAddresses(service.addresses)
  const ipv4 = addresses.filter(address => !isIPv6(address))
  const ipv6 = addresses.filter(isIPv6)
  return { ...service, addresses, ipv4, ipv6 }
}

export const normalizeService = service => {
  if (!service || typeof service !== 'object' || !service.name) {
    return null
  }
  return withAddressFamilies(service)
}

const normalizeHost = host =>
  typeof host === 'string' ? host.trim().toLowerCase().replace(/\.$/, '') : ''

const normalizeName = name =>
  typeof name === 'string' ? name.trim().toLowerCase().replace(/\.$/, '') : ''

const MAC_PREFIX = /^([0-9a-f]{2}(?::[0-9a-f]{2}){5}|[0-9a-f]{12})@/i

/**
 * A stable identity for a device, independent from the address it currently uses.
 * TXT records win when they expose an id, then the host, then the service name.
 */
export const deviceKeyOf = service => {
  if (!service || typeof service !== 'object') {
    return ''
  }
  const txt = service.txt && typeof service.txt === 'object' ? service.txt : {}
  const txtValues = Object.fromEntries(
    Object.entries(txt).map(([key, value]) => [key.toLowerCase().replace(/_/g, '-'), value]),
  )
  for (const key of ['deviceid', 'device-id', 'deviceuuid', 'device-uuid', 'uuid', 'serial', 'serialnumber', 'mac', 'macaddress', 'id']) {
    const value = txtValues[key]
    if (value != null && String(value).trim()) {
      return `id:${String(value).trim().toLowerCase()}`
    }
  }

  const serviceName = typeof service.name === 'string' ? service.name.trim() : ''
  const mac = MAC_PREFIX.exec(serviceName)
  if (mac) {
    return `mac:${mac[1].replace(/:/g, '').toLowerCase()}`
  }
  if (service.host) {
    return `host:${normalizeHost(service.host)}`
  }
  if (serviceName) {
    return `name:${normalizeName(serviceName)}`
  }
  const address = Array.isArray(service.addresses) ? service.addresses[0] : null
  return address ? `address:${address}` : ''
}

/**
 * Identity of one advertised service (a device can advertise several).
 * The scan type is passed in by the catalog when native code doesn't include it.
 */
export const serviceKeyOf = (service, context = {}) => {
  if (!service || !service.name) {
    return ''
  }
  const type = context.type || service.type || (service.serviceType && service.serviceType.type) || ''
  const protocol = context.protocol || service.protocol || (service.serviceType && service.serviceType.protocol) || 'tcp'
  if (service.fullName) {
    return `${type}:${protocol}:${service.fullName}`
  }
  return `${type}:${protocol}:${service.name}`
}

/**
 * Add or replace one service. A newer resolution replaces the old addresses
 * instead of appending them, so a moved device never has two addresses side by side.
 */
export const upsertService = (services, service, context = {}) => {
  const normalized = normalizeService(service)
  if (!normalized) {
    return services
  }
  const key = serviceKeyOf(normalized, context)
  if (!key) {
    return services
  }

  const previous = services.get(key)
  if (!normalized.addresses.length && previous) {
    return services
  }

  const next = previous ? { ...previous, ...normalized } : normalized
  services.delete(key)
  services.set(key, next)
  return services
}

/**
 * Remove by service key, full name or name. Resolved events update by key,
 * remove events from native code only carry the name.
 */
export const removeService = (services, keyOrName) => {
  const removed = []
  for (const [key, service] of services) {
    if (key === keyOrName || service.fullName === keyOrName || service.name === keyOrName) {
      services.delete(key)
      removed.push({ key, service })
    }
  }
  return removed
}

const isLoopbackOrLinkLocal = address => /^(127\.|169\.254\.|::1$|fe80:)/i.test(address)

const displayAddress = service => {
  const addresses = Array.isArray(service.addresses) ? service.addresses : []
  return addresses.find(address => !isLoopbackOrLinkLocal(address)) ?? addresses[0]
}

const deviceName = (host, services, context) => {
  for (const service of services) {
    const type =
      service.type || (service.serviceType && service.serviceType.type) || context.type
    if (type === 'googlecast' && service.txt && service.txt.fn) {
      return service.txt.fn
    }
    if (type === 'airplay' || type === 'companion-link') {
      return service.name
    }
    if (type === 'raop' && service.name.includes('@')) {
      return service.name.split('@').slice(1).join('@')
    }
  }
  return String(host || '').replace(/\.local\.?$/, '')
}

/**
 * One row per device. Services advertised by the same host (or by the same
 * stable id) are merged, and the address comes from the most recent resolution.
 */
export const groupServicesByDevice = (services, context = {}) => {
  const list = Array.isArray(services) ? services : [...services].map(entry => entry[1])
  const byDevice = new Map()

  for (const service of list) {
    if (!service || !service.name) {
      continue
    }
    if (!Array.isArray(service.addresses) || !service.addresses.length) {
      continue
    }
    const key = deviceKeyOf(service) || serviceKeyOf(service, context)
    if (!key) {
      continue
    }
    const servicesOfDevice = byDevice.get(key) || new Map()
    servicesOfDevice.delete(serviceKeyOf(service, context))
    servicesOfDevice.set(serviceKeyOf(service, context), service)
    byDevice.set(key, servicesOfDevice)
  }

  const devices = []
  for (const [key, servicesOfDevice] of byDevice) {
    const deviceServices = [...servicesOfDevice.values()]
    const newest = deviceServices[deviceServices.length - 1]
    const host = newest.host || deviceServices.find(service => service.host)?.host || ''
    devices.push({
      key,
      host,
      name: deviceName(host, deviceServices, context),
      address: displayAddress(newest),
      addresses: sortAddresses(deviceServices.flatMap(service => service.addresses)),
      services: deviceServices,
    })
  }

  return devices.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Lazily parsed JSON array: if the tail was truncated, complete earlier
 * elements still survive instead of taking the whole file down with it.
 */
const parseTruncatedArray = text => {
  const source = String(text).trim()
  const start = source.indexOf('[')
  if (start < 0) {
    return []
  }

  const elements = []
  let current = ''
  let depth = 0
  let inString = false
  let escaped = false

  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index]
    current += char
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
    } else if (char === '{' || char === '[') {
      depth += 1
    } else if (char === '}' || char === ']') {
      if (depth === 0 && char === ']') {
        current = current.slice(0, -1)
        break
      }
      depth -= 1
    } else if (char === ',' && depth === 0) {
      current = current.slice(0, -1)
      try {
        elements.push(JSON.parse(current.trim()))
      } catch (error) {
        // A truncated element only loses that element.
      }
      current = ''
    }
  }

  const tail = current.trim()
  if (tail) {
    try {
      elements.push(JSON.parse(tail))
    } catch (error) {
      // The last element may be the truncated one.
    }
  }
  return elements
}

const parseLine = line => {
  try {
    return JSON.parse(line)
  } catch (error) {
    return null
  }
}

/**
 * Decode the append-only journal. Every complete line is independent, so a
 * truncated final line drops only itself. A legacy JSON array is accepted too.
 */
export const decodeJournal = text => {
  if (typeof text !== 'string' || !text.trim()) {
    return []
  }
  const source = text.trim()
  const whole = parseLine(source)
  if (whole != null) {
    if (Array.isArray(whole)) {
      const looksLikeServices = whole.every(item => item && typeof item === 'object' && !Array.isArray(item) && item.name)
      return looksLikeServices ? [{ version: 1, snapshot: whole }] : whole
    }
    if (whole && typeof whole === 'object' && !whole.snapshot && !whole.op && !whole.name) {
      const values = Object.values(whole)
      if (values.length && values.every(item => item && typeof item === 'object' && item.name)) {
        return [{ version: 1, snapshot: values }]
      }
    }
    return [whole]
  }

  if (source.startsWith('[')) {
    return parseTruncatedArray(source)
  }

  const lines = source.split(/\r?\n/)
  const records = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) {
      continue
    }
    const record = parseLine(trimmed)
    if (record != null) {
      records.push(record)
      continue
    }
    // A legacy file may be one pretty-printed JSON array.
    if (trimmed.startsWith('[')) {
      records.push(...parseTruncatedArray(trimmed))
    }
  }
  return records
}

const serviceTypeKey = serviceType => `${serviceType.type}:${serviceType.protocol}`

const typeRecords = record => {
  if (!record || typeof record !== 'object') {
    return null
  }
  if (record.type && record.protocol && !record.service && !record.snapshot) {
    return { key: serviceTypeKey(record), item: { type: record.type, protocol: record.protocol }, revision: record.revision }
  }
  if (record.service && record.service.type && record.service.protocol) {
    const item = { type: record.service.type, protocol: record.service.protocol }
    return { key: serviceTypeKey(item), item, revision: record.revision }
  }
  return null
}

const serviceEntriesFromSnapshot = (snapshot, context) => {
  if (!Array.isArray(snapshot)) {
    return []
  }
  return snapshot
    .map(entry => {
      if (entry && (entry.service || entry.item)) {
        const normalized = normalizeService(entry.service || entry.item)
        return normalized
          ? {
              key: entry.key || serviceKeyOf(normalized, context),
              item: normalized,
              revision: Number(entry.revision) || 0,
            }
          : null
      }
      const normalized = normalizeService(entry)
      return normalized
        ? {
            key: serviceKeyOf(normalized, context),
            item: normalized,
            revision: Number(entry?.revision) || 0,
          }
        : null
    })
    .filter(Boolean)
}

const stateFromRecords = (records, kind, context) => {
  const entries = new Map()
  const tombstones = new Map()
  let revision = 0

  const remove = (key, at) => {
    entries.delete(key)
    tombstones.set(key, Math.max(tombstones.get(key) || 0, Number(at) || 0))
    revision = Math.max(revision, Number(at) || 0)
  }

  for (const record of records) {
    if (!record || typeof record !== 'object') {
      continue
    }

    if (kind === 'types') {
      if (record.snapshot) {
        entries.clear()
        tombstones.clear()
        for (const entry of record.snapshot) {
          const parsed = typeRecords(entry)
          if (parsed) {
            entries.set(parsed.key, parsed)
            revision = Math.max(revision, parsed.revision || 0)
          }
        }
      } else if (record.op === 'remove') {
        remove(record.key, record.revision)
      } else {
        const parsed = typeRecords(record) || typeRecords(record.service)
        if (parsed) {
          tombstones.delete(parsed.key)
          entries.set(parsed.key, parsed)
          revision = Math.max(revision, parsed.revision || 0)
        }
      }
      continue
    }

    if (record.snapshot) {
      entries.clear()
      tombstones.clear()
      for (const parsed of serviceEntriesFromSnapshot(record.snapshot, context)) {
        entries.set(parsed.key, parsed)
        revision = Math.max(revision, parsed.revision || 0)
      }
      if (Array.isArray(record.tombstones)) {
        for (const tombstone of record.tombstones) {
          const key = typeof tombstone === 'string' ? tombstone : tombstone && tombstone.key
          if (key) {
            remove(key, typeof tombstone === 'object' ? tombstone.revision : 0)
          }
        }
      }
      continue
    }

    if (record.op === 'remove' || record.deleted) {
      const key = record.key || record.name
      if (key) {
        remove(key, record.revision)
      }
      continue
    }

    if (record.op === 'upsert' || record.service || record.name) {
      const service = normalizeService(record.service || record)
      if (!service) {
        continue
      }
      const key = record.key || serviceKeyOf(service, context)
      const at = Number(record.revision) || 0
      if ((tombstones.get(key) || 0) > at) {
        continue
      }
      tombstones.delete(key)
      entries.set(key, { key, item: service, revision: at })
      revision = Math.max(revision, at)
    }
  }

  return { entries, tombstones, revision }
}

const validJournalLines = text => {
  if (typeof text !== 'string' || !text.trim()) {
    return []
  }
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && parseLine(line) != null)
}

const serializeSnapshot = state =>
  JSON.stringify({
    version: 1,
    snapshot: [...state.entries.values()].map(entry => ({
      key: entry.key,
      service: entry.item,
      revision: entry.revision,
    })),
    tombstones: [...state.tombstones.entries()].map(([key, revision]) => ({ key, revision })),
  })

const MAX_JOURNAL_LINES = 4

export const appendJournalLine = (text, state) => {
  const lines = validJournalLines(text)
  const next = [...lines, serializeSnapshot(state)]
  return `${next.slice(-MAX_JOURNAL_LINES).join('\n')}\n`
}

export const mergeJournal = (text, localState) => {
  const stored = stateFromRecords(decodeJournal(text), 'services')
  const entries = new Map(stored.entries)
  const tombstones = new Map(stored.tombstones)
  let revision = Math.max(stored.revision, localState.revision || 0)

  for (const [key, tombstone] of localState.tombstones || []) {
    const local = Number(tombstone) || 0
    if (local >= (entries.get(key)?.revision || 0)) {
      entries.delete(key)
      tombstones.set(key, Math.max(tombstones.get(key) || 0, local))
    }
  }

  for (const [key, entry] of localState.entries || []) {
    const local = Number(entry.revision) || 0
    const tombstone = tombstones.get(key) || 0
    if (tombstone > local) {
      continue
    }
    tombstones.delete(key)
    entries.set(key, entry)
    revision = Math.max(revision, local)
  }

  return { entries, tombstones, revision }
}

export const createMemoryStorage = () => {
  const values = new Map()
  return {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => {
      values.set(key, String(value))
    },
    removeItem: key => {
      values.delete(key)
    },
  }
}

const FALLBACK_STORAGE_KEY = '__reactNativeZeroconfStorage__'

const nativeAsyncStorage = () => {
  const native = NativeModules && NativeModules.RNCAsyncStorage
  if (!native || typeof native.multiGet !== 'function' || typeof native.multiSet !== 'function') {
    return null
  }
  return {
    getItem: key =>
      new Promise(resolve => {
        native.multiGet([key], (errors, result) => {
          const failed = Array.isArray(errors) ? errors.length > 0 : Boolean(errors)
          if (!failed && result && result[0]) {
            resolve(result[0][1] ?? null)
          } else {
            resolve(null)
          }
        })
      }),
    setItem: (key, value) =>
      new Promise((resolve, reject) => {
        native.multiSet([[key, value]], errors => {
          if (Array.isArray(errors) ? errors.length > 0 : Boolean(errors)) {
            reject(new Error(String(errors)))
          } else {
            resolve()
          }
        })
      }),
  }
}

const getDefaultStorage = () => {
  const asyncStorage = nativeAsyncStorage()
  if (asyncStorage) {
    return asyncStorage
  }
  if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
    return globalThis.localStorage
  }
  if (typeof globalThis !== 'undefined') {
    if (!globalThis[FALLBACK_STORAGE_KEY]) {
      globalThis[FALLBACK_STORAGE_KEY] = createMemoryStorage()
    }
    return globalThis[FALLBACK_STORAGE_KEY]
  }
  return createMemoryStorage()
}

const persistenceQueues = new Map()

const enqueuePersistence = (key, work) => {
  const previous = persistenceQueues.get(key) || Promise.resolve()
  const next = previous.then(work, work)
  persistenceQueues.set(key, next.catch(() => {}))
  return next
}

const maxRevision = state =>
  Math.max(
    Number(state.revision) || 0,
    ...[...state.entries.values()].map(entry => Number(entry.revision) || 0),
    ...[...state.tombstones.values()].map(revision => Number(revision) || 0),
    0,
  )

/**
 * One catalog per scan. Mutations are serialized before they reach storage:
 * two screens saving at the same time merge their records instead of
 * overwriting each other, and the journal keeps a previous complete snapshot
 * for a write cut short by a power loss.
 */
export class ScanCatalog {
  constructor({ kind = 'services', context = {}, storage, storageKey, persist = true } = {}) {
    this.kind = kind
    this.context = context
    this.storage = persist === false ? null : storage || getDefaultStorage()
    this.storageKey = storageKey || 'react-native-zeroconf:scan'
    this.entries = new Map()
    this.tombstones = new Map()
    this.revision = 0
    this.listeners = new Set()
    this.disposed = false
    this.flushTimer = null
    this.loadFromStorage()
  }

  loadFromStorage() {
    if (!this.storage) {
      return
    }
    let stored
    try {
      stored = this.storage.getItem(this.storageKey)
    } catch (error) {
      return
    }
    if (isThenable(stored)) {
      stored
        .then(text => {
          if (!this.disposed && text) {
            this.applyText(text)
            this.notify()
          }
        })
        .catch(() => {})
      return
    }
    if (stored) {
      this.applyText(stored)
    }
  }

  applyText(text) {
    const state = stateFromRecords(decodeJournal(text), this.kind, this.context)
    if (this.kind === 'services') {
      // Hydration can finish after native results already arrived. Keep the
      // newer local records instead of replacing them with the stored ones.
      const merged = mergeJournal(text, this.snapshot())
      this.entries = merged.entries
      this.tombstones = merged.tombstones
      this.revision = maxRevision(merged)
      return
    }
    this.entries = state.entries
    this.tombstones = state.tombstones
    this.revision = Math.max(this.revision, state.revision)
  }

  snapshot() {
    return {
      entries: this.entries,
      tombstones: this.tombstones,
      revision: this.revision,
    }
  }

  read() {
    if (this.kind === 'types') {
      return [...this.entries.values()].map(entry => entry.item)
    }
    return [...this.entries.values()]
      .map(entry => entry.item)
      .filter(service => Array.isArray(service.addresses) && service.addresses.length > 0)
  }

  devices() {
    return this.kind === 'services' ? groupServicesByDevice(this.read(), this.context) : []
  }

  upsert(service) {
    const normalized = normalizeService(service)
    if (!normalized) {
      return false
    }
    const key = serviceKeyOf(normalized, this.context)
    if (!key) {
      return false
    }
    const previous = this.entries.get(key)
    if (!normalized.addresses.length && previous) {
      return false
    }
    this.revision += 1
    this.tombstones.delete(key)
    this.entries.set(key, {
      key,
      item: previous ? { ...previous.item, ...normalized } : normalized,
      revision: this.revision,
    })
    this.changed()
    return true
  }

  upsertType(serviceType) {
    if (!serviceType || !serviceType.type || !serviceType.protocol) {
      return false
    }
    const key = serviceTypeKey(serviceType)
    this.revision += 1
    this.tombstones.delete(key)
    this.entries.set(key, {
      key,
      item: { type: serviceType.type, protocol: serviceType.protocol },
      revision: this.revision,
    })
    this.changed()
    return true
  }

  remove(keyOrName) {
    let removed = 0
    for (const [key, entry] of this.entries) {
      const item = entry.item
      if (key === keyOrName || item.name === keyOrName || item.fullName === keyOrName) {
        this.entries.delete(key)
        this.revision += 1
        this.tombstones.set(key, this.revision)
        removed += 1
      }
    }
    if (removed) {
      this.changed()
    }
    return removed
  }

  removeType(serviceType) {
    if (!serviceType) {
      return false
    }
    const key = serviceTypeKey(serviceType)
    if (!this.entries.has(key)) {
      return false
    }
    this.entries.delete(key)
    this.revision += 1
    this.tombstones.set(key, this.revision)
    this.changed()
    return true
  }

  changed() {
    this.notify()
    this.schedulePersist()
  }

  subscribe(listener) {
    this.listeners.add(listener)
    listener()
    return () => {
      this.listeners.delete(listener)
    }
  }

  notify() {
    if (this.disposed) {
      return
    }
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (error) {
        // One consumer must not break the others.
      }
    }
  }

  schedulePersist() {
    if (!this.storage || this.flushTimer) {
      return
    }
    let stored
    try {
      stored = this.storage.getItem(this.storageKey)
    } catch (error) {
      stored = null
    }
    if (!isThenable(stored)) {
      // Synchronous storages (memory, localStorage) are written before the
      // event returns, which also makes a concurrent second write merge.
      this.flush()
      return
    }
    if (typeof setTimeout === 'function') {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null
        this.flush()
      }, 0)
      if (this.flushTimer && typeof this.flushTimer.unref === 'function') {
        this.flushTimer.unref()
      }
    } else {
      this.flush()
    }
  }

  flush() {
    if (!this.storage || this.disposed) {
      return Promise.resolve()
    }
    const local = this.snapshot()
    const storage = this.storage
    const key = this.storageKey
    const write = storedText => {
      if (this.disposed) {
        return Promise.resolve()
      }
      const merged = mergeJournal(storedText || '', local)
      const text = appendJournalLine(storedText || '', merged)
      return Promise.resolve(storage.setItem(key, text)).then(() => {
        this.entries = merged.entries
        this.tombstones = merged.tombstones
        this.revision = maxRevision(merged)
      })
    }

    let stored
    try {
      stored = storage.getItem(key)
    } catch (error) {
      stored = null
    }
    if (!isThenable(stored)) {
      try {
        const result = write(stored)
        if (isThenable(result)) {
          result.catch(() => {})
        }
        return result
      } catch (error) {
        return Promise.resolve()
      }
    }
    // Read again once we own the queue: the previous write may have merged
    // records from another screen after the first read.
    return enqueuePersistence(key, () =>
      Promise.resolve(storage.getItem(key)).then(text => write(text)),
    ).catch(() => {})
  }

  dispose() {
    this.disposed = true
    this.listeners.clear()
    if (this.flushTimer && typeof clearTimeout === 'function') {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
  }
}

/**
 * Storage key of a scan, so the same scan before and after an app restart
 * reads the same persisted result.
 */
export const scanStorageKey = (kind, options = {}) =>
  [
    'react-native-zeroconf',
    kind,
    options.type || 'http',
    options.protocol || 'tcp',
    options.domain || 'local.',
    options.subtype || '',
    options.networkInterface || '',
  ].join(':')
