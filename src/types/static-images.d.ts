// Types for imported image files (`import logo from "…/logo.png"`). Next.js
// normally gets these from next-env.d.ts, which it writes during a build and
// which is not committed — so on a fresh clone `npm run typecheck` failed
// until a build had run. Referencing them here makes a fresh clone check
// cleanly; with next-env.d.ts present the same reference is simply repeated.
/// <reference types="next/image-types/global" />
