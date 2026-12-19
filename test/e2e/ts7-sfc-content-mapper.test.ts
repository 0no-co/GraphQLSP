import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

import { checkProject, withProject } from '../../packages/graphqlsp/src/check';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const fixturePath = path.resolve(__dirname, 'fixture-project-ts7');
// NOTE: Inside the fixture, so that its `node_modules` (and content mapper) resolve
const projectPath = path.join(fixturePath, '.tmp-content-mapper');
const tsconfigPath = path.join(projectPath, 'tsconfig.json');
const require = createRequire(path.join(fixturePath, 'tsconfig.json'));

// The TypeScript 7.1 API implementations to check with, as in ts7.test.ts
const compilers = [
  {
    label: 'TypeScript 7',
    name: 'typescript' as const,
    compilerPath: require.resolve('typescript-7/package.json'),
  },
  {
    label: 'tsrs',
    name: 'tsrs' as const,
    compilerPath: require.resolve('tsrs/package.json'),
  },
].filter(
  compiler =>
    (compiler.name !== 'tsrs' || process.platform !== 'win32') &&
    (!process.env.GRAPHQLSP_TS7_COMPILER ||
      process.env.GRAPHQLSP_TS7_COMPILER === compiler.name)
);

// `fixture-script-mapper` maps `.vue` and `.svelte` files to the TypeScript in
// their `<script>` block, like a framework's content mapper would
const VUE = `<template>
  <div>{{ name }}</div>
</template>

<script setup lang="ts">
import { graphql } from './graphql.js';

const name = 'Pikachu';

export const PokemonQuery = graphql(\`
  query VuePokemon {
    pokemon(id: "1") {
      id
      notAField
    }
  }
\`);
</script>
`;

const SVELTE = `<script lang="ts">
  import { graphql } from './graphql.js';

  export let name: string = 'Bulbasaur';

  const PokemonQuery = graphql(\`
    query SveltePokemon {
      pokemon(id: "1") {
        id
        alsoNotAField
      }
    }
  \`);
</script>

<p>{name}</p>
`;

beforeAll(() => {
  fs.rmSync(projectPath, { recursive: true, force: true });
  fs.mkdirSync(path.join(projectPath, 'src'), { recursive: true });
  for (const file of ['graphql.ts', 'introspection.d.ts'])
    fs.copyFileSync(
      path.join(fixturePath, 'src', file),
      path.join(projectPath, 'src', file)
    );
  fs.copyFileSync(
    path.join(fixturePath, 'schema.graphql'),
    path.join(projectPath, 'schema.graphql')
  );
  const tsconfig = JSON.parse(
    fs.readFileSync(path.join(fixturePath, 'tsconfig.json'), 'utf8')
  );
  tsconfig.compilerOptions.plugins[0].trackFieldUsage = false;
  tsconfig.compilerOptions.plugins[0].shouldCheckForColocatedFragments = false;
  tsconfig.contentMappers = [
    { package: 'fixture-script-mapper', extensions: ['.vue', '.svelte'] },
  ];
  fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig));
  fs.writeFileSync(path.join(projectPath, 'src/Pokemon.vue'), VUE);
  fs.writeFileSync(path.join(projectPath, 'src/Pokemon.svelte'), SVELTE);
}, 60_000);

afterAll(() => {
  fs.rmSync(projectPath, { recursive: true, force: true });
});

describe.each(compilers)('content-mapped files on $label', compiler => {
  const { compilerPath } = compiler;
  const check = async (runExternalCode: boolean) => {
    const result = await checkProject({
      tsconfigPath,
      compiler: compiler.name,
      compilerPath,
      runExternalCode,
    });
    return {
      files: result.files.map(file => path.relative(projectPath, file)).sort(),
      diagnostics: result.diagnostics.map(diagnostic => ({
        file: path.relative(projectPath, diagnostic.file),
        line: diagnostic.line,
        column: diagnostic.column,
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
    ]);
    expect(result.diagnostics).toEqual([
      {
        file: path.join('src', 'Pokemon.svelte'),
        line: 10,
        column: 9,
        code: 52001,
        message: expect.stringContaining('alsoNotAField'),
      },
      {
        file: path.join('src', 'Pokemon.vue'),
        line: 14,
        column: 7,
        code: 52001,
        message: expect.stringContaining('notAField'),
      },
    ]);
  }, 60_000);

  it("doesn't check mapped files without runExternalCode", async () => {
    const result = await check(false);
    expect(result.files).toEqual([path.join('src', 'graphql.ts')]);
    expect(result.diagnostics).toEqual([]);
  }, 60_000);

  it('converts offsets in mapped files to positions in the original file', async () => {
    const position = await withProject(
      {
        tsconfigPath,
        compiler: compiler.name,
        compilerPath,
        runExternalCode: true,
      },
      project => {
        const fileName = path.join(projectPath, 'src/Pokemon.vue');
        expect(project.rootFileNames).toContain(fileName);
        const sourceFile = project.getSourceFile(fileName)!;
        // The source file's text is the mapped TypeScript
        expect(sourceFile.text).not.toContain('<template>');
        return project.getSourcePosition(
          sourceFile,
          sourceFile.text.indexOf('graphql(')
        );
      }
    );
    expect(position).toEqual({
      fileName: path.join(projectPath, 'src/Pokemon.vue'),
      line: 10,
      col: 29,
    });
  }, 60_000);
});
