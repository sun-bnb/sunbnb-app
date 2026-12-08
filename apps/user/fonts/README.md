# Self-hosted fonts

Loaded with `next/font/local` so no build or dev start depends on fonts.googleapis.com
(Google intermittently serves `fonts.gstatic.com/l/font?kit=…` URLs that Turbopack's
next/font cannot process). Latin subset, variable woff2, fetched from the Google Fonts
CSS API (2026-12-08). All four families are licensed under the SIL Open Font License 1.1
(https://openfontlicense.org); the licence permits bundling and redistribution.

| Folder | Family | Files | Used by |
|---|---|---|---|
| `bricolage-grotesque/` | Bricolage Grotesque (wght 500-800) | roman | `brands/alcudia` |
| `source-serif-4/` | Source Serif 4 (wght 400-600) | roman + italic | `brands/alcudia` |
| `spline-sans-mono/` | Spline Sans Mono (wght 400-500) | roman | `brands/alcudia` |
| `fraunces/` | Fraunces (opsz, wght 100-900, SOFT, WONK) | roman | `fonts/fraunces.ts` |

Sources: https://fonts.google.com/specimen/Bricolage+Grotesque, /Source+Serif+4,
/Spline+Sans+Mono, /Fraunces (see each family's OFL.txt on github.com/google/fonts).
