# tests/online — rail-generic happy-path specs

Each file exports ONE function that declares the tests of an order type for a rail, driven only
through `RailDriver` (`support/providers/rail.ts`). No project collects this directory (no
`*.spec.ts` here); the thin files in `tests/<rail>/` call the function:

```ts
// tests/mollie/sunbed-web.spec.ts
import { sunbedWebSpecs } from '../online/sunbed-web'
sunbedWebSpecs('mollie')
```

A rail whose prerequisite is missing skips its whole file with the reason (`railReadiness`).
A scenario that cannot exist on a rail is skipped for that rail with a one-line reason.
To add a rail: a driver in `rail.ts`, then one thin file per order type in `tests/<rail>/`.
