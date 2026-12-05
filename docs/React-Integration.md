# React Integration

Scan and publish from React components, and clean up when they unmount.

- [The `useZeroconf` hook](#the-usezeroconf-hook)
- [Listing service types](#listing-service-types)
- [Cleanup in React components](#cleanup-in-react-components)
- [Recipe: publish while a screen is mounted](#recipe-publish-while-a-screen-is-mounted)

## The `useZeroconf` hook

The easiest way to scan from a component. It scans while mounted, scans again when the options change, and stops and cleans up on unmount.

```tsx
import { useZeroconf } from 'react-native-zeroconf'

function Printers() {
  const { devices, isScanning, error, restart } = useZeroconf({ type: 'ipp' })

  return (
    <FlatList
      data={devices}
      keyExtractor={device => device.key}
      ListHeaderComponent={error ? <Text>{error.message}</Text> : null}
      renderItem={({ item }) => <Text>{item.name}: {item.address}</Text>}
      refreshing={isScanning}
      onRefresh={restart}
    />
  )
}
```

`devices` groups the resolved services into one row per physical device, while `services` keeps the individual advertisements. Every component scanning the same type reads the same catalog: a device found in one list appears in the other, and a removal made in one list disappears from both. The last result is kept in AsyncStorage when it is installed, otherwise in `localStorage` on web or in memory during the session. Pass `storage` to use another adapter, or `persist: false` to keep results in memory only:

```tsx
const { devices } = useZeroconf({
  type: 'ipp',
  storage: {
    getItem: key => AsyncStorage.getItem(key),
    setItem: (key, value) => AsyncStorage.setItem(key, value),
  },
})
```

The persisted format is an append-only journal. If a write is cut short, the incomplete final entry is dropped and the previous complete result is used.

Pass `enabled: false` to scan only when needed, for example while a screen is focused:

```tsx
const isFocused = useIsFocused()
const { services } = useZeroconf({ type: 'http', enabled: isFocused })
```

Each hook runs its own scan, so several hooks can scan different types at the same time. Hooks scanning the same type also share one result:

```tsx
function Devices() {
  const printers = useZeroconf({ type: 'ipp' })
  const speakers = useZeroconf({ type: 'raop' })

  return <DeviceList printers={printers.services} speakers={speakers.services} />
}
```
## Listing service types

`useServiceTypes` lists the service types on the network, and each type can be scanned by its own component:

```tsx
import { useServiceTypes, useZeroconf } from 'react-native-zeroconf'

function Network() {
  const { serviceTypes } = useServiceTypes()
  return serviceTypes.map(t => <ServicesOfType key={`${t.type}.${t.protocol}`} {...t} />)
}

function ServicesOfType({ type, protocol }) {
  const { services } = useZeroconf({ type, protocol })
  return services.map(service => <Text key={service.name}>{service.name} ({type})</Text>)
}
```

Listing service types works on Android. On iOS it requires the multicast entitlement, see [Listing service types](Scanning#listing-service-types).

## Cleanup in React components

When you use a `Zeroconf` instance directly, clean up when the component unmounts:

1. `stop()` the scan it started,
2. unpublish the services it published,
3. call `removeDeviceListeners()` so the instance stops receiving native events.

`subscribe()` returns a function that removes the listener, which fits `useEffect` cleanups:

```javascript
useEffect(() => {
  const zeroconf = new Zeroconf()
  const unsubscribe = zeroconf.subscribe('resolved', service => console.log(service.name))
  zeroconf.scan({ type: 'http' })

  return () => {
    unsubscribe()
    zeroconf.stop()
    zeroconf.removeDeviceListeners()
  }
}, [])
```
## Recipe: publish while a screen is mounted

```typescript
useEffect(() => {
  const zeroconf = new Zeroconf()
  let publishedName: string | null = null
  let cancelled = false

  zeroconf
    .publishService({ type: 'http', protocol: 'tcp', name: 'My Device', port: 8080 })
    .then(service => {
      publishedName = service.name
      if (cancelled) zeroconf.unpublishService(service.name).catch(() => {})
    })
    .catch(error => console.warn(error.code, error.message))

  return () => {
    cancelled = true
    if (publishedName) zeroconf.unpublishService(publishedName).catch(() => {})
    zeroconf.removeDeviceListeners()
  }
}, [])
```

---

Next: [Error Handling](Error-Handling)
