---
'@0no-co/graphqlsp': minor
---

Add `withProject` to `@0no-co/graphqlsp/check`, which loads a project with TypeScript (5, 6, or 7.1+) or tsrs and initializes GraphQLSP for it, so tools like the gql.tada CLI can run GraphQLSP's API and the project's type checker on TypeScript 7.1, which has no compiler API. The project exposes its files (`fileNames` and `rootFileNames`), type checker, compiler options, module resolution (`resolveModule`) and source positions (`getSourcePosition`), and `fileOverrides` replaces the contents of files it reads. GraphQLSP's API functions (e.g. `findAllCallExpressions`) are re-exported from `@0no-co/graphqlsp/check` for use with it.

`checkProject` now checks files mapped to TypeScript by content mappers (e.g. `.vue` and `.svelte` files) with `runExternalCode`, and reports their diagnostics at their positions in the original file.
