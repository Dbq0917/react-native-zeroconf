global.IS_REACT_ACT_ENVIRONMENT = true

const React = require('react')
const TestRenderer = require('react-test-renderer')
const RN = require('react-native')
const {
  ScanCatalog,
  clearScanCatalogs,
  createMemoryStorage,
  decodeJournal,
  groupServicesByDevice,
  useZeroconf,
} = require('../src')

const { act } = TestRenderer

beforeEach(() => {
  RN.reset()
  clearScanCatalogs()
})

function renderHook(options) {
  const result = {}
  function Probe({ options: probeOptions }) {
    Object.assign(result, useZeroconf(probeOptions))
    return null
  }
  let root
  act(() => {
    root = TestRenderer.create(React.createElement(Probe, { options }))
  })
  return {
    result,
    unmount: () => act(() => root.unmount()),
  }
}

test('hooks scanning the same type read and mutate one result', () => {
  const left = renderHook({ type: 'ipp' })
  const right = renderHook({ type: 'ipp' })

  act(() =>
    RN.emit('RNZeroconfResolved', {
      name: 'Office printer',
      host: 'office.local.',
      port: 631,
      addresses: ['192.168.1.20'],
      txt: {},
    }),
  )
  expect(left.result.services).toHaveLength(1)
  expect(right.result.services).toHaveLength(1)
  expect(right.result.devices).toHaveLength(1)

  act(() => RN.emit('RNZeroconfRemove', { name: 'Office printer' }))
  expect(left.result.services).toEqual([])
  expect(right.result.services).toEqual([])

  left.unmount()
  right.unmount()
})

test('a device keeps one row and its newest address replaces the old one', () => {
  const { result, unmount } = renderHook({ type: 'ipp' })

  act(() =>
    RN.emit('RNZeroconfResolved', {
      name: 'Office printer',
      host: 'office.local.',
      port: 631,
      addresses: ['192.168.1.20'],
      txt: {},
    }),
  )
  act(() =>
    RN.emit('RNZeroconfResolved', {
      name: 'Office printer',
      host: 'office.local.',
      port: 631,
      addresses: ['192.168.1.50'],
      txt: {},
    }),
  )

  expect(result.services).toHaveLength(1)
  expect(result.services[0].addresses).toEqual(['192.168.1.50'])
  expect(result.devices).toHaveLength(1)
  expect(result.devices[0].address).toBe('192.168.1.50')

  unmount()
})

test('services advertised by the same device are grouped into one row', () => {
  const devices = groupServicesByDevice([
    {
      name: 'Office printer',
      host: 'office.local.',
      addresses: ['192.168.1.20'],
      txt: {},
      type: 'ipp',
      port: 631,
    },
    {
      name: 'Office speaker',
      host: 'office.local.',
      addresses: ['192.168.1.21'],
      txt: {},
      type: 'raop',
      port: 7000,
    },
  ])

  expect(devices).toHaveLength(1)
  expect(devices[0].services).toHaveLength(2)
  expect(devices[0].address).toBe('192.168.1.21')
})

test('a remounted hook sees the result of the previous scan', () => {
  const storage = createMemoryStorage()
  const first = renderHook({ type: 'ipp', storage })

  act(() =>
    RN.emit('RNZeroconfResolved', {
      name: 'Office printer',
      host: 'office.local.',
      port: 631,
      addresses: ['192.168.1.20'],
      txt: {},
    }),
  )
  expect(storage.getItem('react-native-zeroconf:services:ipp:tcp:local.::')).toContain('Office printer')

  first.unmount()
  clearScanCatalogs()

  const reopened = renderHook({ type: 'ipp', storage })
  expect(reopened.result.services).toHaveLength(1)
  expect(reopened.result.services[0].name).toBe('Office printer')
  reopened.unmount()
})

test('late callbacks after unmount do not write to storage', () => {
  const storage = createMemoryStorage()
  const setItem = jest.spyOn(storage, 'setItem')
  const { unmount } = renderHook({ type: 'ipp', storage })

  unmount()
  act(() =>
    RN.emit('RNZeroconfResolved', {
      name: 'Late printer',
      host: 'late.local.',
      addresses: ['192.168.1.99'],
      txt: {},
    }),
  )

  expect(setItem).not.toHaveBeenCalled()
})

test('simultaneous saves merge instead of dropping one side', () => {
  const storage = createMemoryStorage()
  const key = 'shared-scan'
  const left = new ScanCatalog({ storage, storageKey: key, context: { type: 'ipp', protocol: 'tcp' } })
  const right = new ScanCatalog({ storage, storageKey: key, context: { type: 'raop', protocol: 'tcp' } })

  left.upsert({ name: 'Printer', host: 'printer.local.', addresses: ['192.168.1.20'] })
  right.upsert({ name: 'Speaker', host: 'speaker.local.', addresses: ['192.168.1.21'] })

  const reopened = new ScanCatalog({ storage, storageKey: key, context: { type: 'ipp', protocol: 'tcp' } })
  expect(reopened.read()).toHaveLength(2)
  expect(reopened.read().map(service => service.name).sort()).toEqual(['Printer', 'Speaker'])
})

test('simultaneous async saves also merge', async () => {
  const values = new Map()
  const storage = {
    getItem: async key => values.get(key) ?? null,
    setItem: async (key, value) => {
      await Promise.resolve()
      values.set(key, value)
    },
  }
  const key = 'async-shared-scan'
  const left = new ScanCatalog({ storage, storageKey: key, context: { type: 'ipp', protocol: 'tcp' } })
  const right = new ScanCatalog({ storage, storageKey: key, context: { type: 'raop', protocol: 'tcp' } })

  left.upsert({ name: 'Printer', host: 'printer.local.', addresses: ['192.168.1.20'] })
  right.upsert({ name: 'Speaker', host: 'speaker.local.', addresses: ['192.168.1.21'] })
  await Promise.all([left.flush(), right.flush()])

  const journal = values.get(key)
  expect(journal).toContain('Printer')
  expect(journal).toContain('Speaker')
})

test('only the truncated final journal entry is lost', () => {
  const service = (name, address) => ({
    key: `${name}`,
    item: { name, host: `${name}.local.`, addresses: [address], txt: {} },
    revision: 1,
  })
  const first = JSON.stringify({ version: 1, snapshot: [service('A', '10.0.0.1')] })
  const second = JSON.stringify({
    version: 1,
    snapshot: [service('A', '10.0.0.1'), service('B', '10.0.0.2')],
  })
  const truncated = '{"version":1,"snapshot":[{"key":"C","item":{"name":"C"'

  const records = decodeJournal(`${first}\n${second}\n${truncated}`)
  expect(records).toHaveLength(2)

  const storage = createMemoryStorage()
  storage.setItem('journal', `${first}\n${second}\n${truncated}`)
  const catalog = new ScanCatalog({ storage, storageKey: 'journal' })
  expect(catalog.read().map(entry => entry.name).sort()).toEqual(['A', 'B'])
})

test('a legacy array cut short keeps its complete entries', () => {
  const storage = createMemoryStorage()
  storage.setItem(
    'legacy',
    '[{"name":"A","host":"a.local.","addresses":["10.0.0.1"],"txt":{}},{"name":"B","host":"b.local.","addresses":["10.0.0.2"],"txt":{}},{"name":"C","host":"c.local.","addr',
  )
  const catalog = new ScanCatalog({ storage, storageKey: 'legacy' })
  expect(catalog.read().map(entry => entry.name).sort()).toEqual(['A', 'B'])
})
