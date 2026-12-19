---
'@0no-co/graphqlsp': patch
---

Fix `graphqlsp --stdio --typescript <tsrs>` crashing on startup, since tsrs's binary is named `tsrs` rather than `tsc`.
