import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';

import { checkProject } from '../../packages/graphqlsp/src/check';

// PROTOTYPE: checks `.vue` and `.svelte` files mapped to TypeScript by a content
// mapper (gql.tada's `packages/sfc-content-mapper`). The fixture project lives
// outside this repository, since it depends on that mapper, and is passed in
// with `GRAPHQLSP_SFC_FIXTURE` (the directory containing its `tsconfig.json`)
const projectPath = process.env.GRAPHQLSP_SFC_FIXTURE;

describe.skipIf(!projectPath)('checkProject with .vue/.svelte mappers', () => {
  const tsconfigPath = path.join(projectPath || '', 'tsconfig.json');

  const check = async (runExternalCode: boolean) => {
    const result = await checkProject({
      tsconfigPath,
      compilerPath: createRequire(tsconfigPath).resolve(
        'typescript/package.json'
      ),
      runExternalCode,
    });
    return {
      files: result.files.map(file => path.relative(projectPath!, file)).sort(),
      diagnostics: result.diagnostics.map(diagnostic => ({
        file: path.relative(projectPath!, diagnostic.file),
        line: diagnostic.line,
        column: diagnostic.column,
        length: diagnostic.length,
        code: diagnostic.code,
        message: diagnostic.message,
      })),
    };
  };

  it('reports diagnostics in mapped files at their original positions', async () => {
    const result = await check(true);
    expect(result.files).toEqual([
      path.join('src', 'Pokemon.svelte'),
      path.join('src', 'Pokemon.vue'),
      path.join('src', 'graphql.ts'),
      path.join('src', 'valid.ts'),
    ]);
    expect(result.diagnostics).toEqual([
      {
        file: path.join('src', 'Pokemon.svelte'),
        line: 10,
        column: 9,
        // GraphQLSP's spans for fields include one trailing character, like in `.ts` files
        length: 'alsoNotAField'.length + 1,
        code: 52001,
        message: expect.stringContaining('alsoNotAField'),
      },
      {
        file: path.join('src', 'Pokemon.vue'),
        line: 14,
        column: 7,
        length: 'notAField'.length + 1,
        code: 52001,
        message: expect.stringContaining('notAField'),
      },
    ]);
  });

  it("doesn't check mapped files without runExternalCode", async () => {
    const result = await check(false);
    expect(result.files).toEqual([
      path.join('src', 'graphql.ts'),
      path.join('src', 'valid.ts'),
    ]);
    expect(result.diagnostics).toEqual([]);
  });
});
