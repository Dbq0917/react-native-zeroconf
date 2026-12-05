import Zeroconf, { useZeroconf, Device, Service, ZeroconfError } from 'react-native-zeroconf'
const storage = { getItem: (key: string) => localStorage.getItem(key), setItem: (key: string, value: string) => localStorage.setItem(key, value) }
const r = useZeroconf({ type: 'http', implType: 'DNSSD', enabled: true, storage, persist: true })
const s: Service[] = r.services; const d: Device[] = r.devices; const e: ZeroconfError | null = r.error; const b: boolean = r.isScanning
r.stop(); r.restart()
const z = new Zeroconf(); const off: () => void = z.subscribe('resolved', (x: Service) => x.name); off()
z.on('found', () => {}).on('remove', () => {})
// @ts-expect-error unknown option
useZeroconf({ tipe: 'http' })
export { s, d, e, b }
