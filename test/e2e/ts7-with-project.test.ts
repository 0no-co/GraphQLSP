import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

import {
  checkProject,
  withProject,
  type CompilerName,
} from '../../packages/graphqlsp/src/check';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const fixturePath = path.resolve(__dirname, 'fixture-project-ts7');
// NOTE: Inside the fixture, so that its `node_modules` resolve
const projectPath = path.join(fixturePath, '.tmp-with-project');
const tsconfigPath = path.join(projectPath, 'tsconfig.json');
const require = createRequire(path.join(fixturePath, 'tsconfig.json'));
const workspaceRequire = createRequire(import.meta.url);

const compilers: { label: string; name: CompilerName; packagePath: string }[] =
  [
    {
      label: 'TypeScript 5/6',
      name: 'typescript',
      packagePath: workspaceRequire.resolve('typescript/package.json'),
    },
    {
      label: 'TypeScript 7',
      name: 'typescript',
      packagePath: require.resolve('typescript-7/package.json'),
    },
    {
      label: 'tsrs',
      name: 'tsrs',
      packagePath: require.resolve('tsrs/package.json'),
    },
  ];

const INVALID = `import { graphql } from '../graphql.js';

export const Query = graphql(\`
  query { pokemons { id nmae } }
\`);
`;

beforeAll(() => {
  fs.rmSync(projectPath, { recursive: true, force: true });
  fs.mkdirSync(path.join(projectPath, 'src/a'), { recursive: true });
  fs.mkdirSync(path.join(projectPath, 'src/b'), { recursive: true });
  fs.mkdirSync(path.join(projectPath, 'actual'), { recursive: true });
  fs.mkdirSync(path.join(projectPath, 'outside'), { recursive: true });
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
  fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig));
  // Two files with identical text, which mustn't share cached diagnostics
  fs.writeFileSync(path.join(projectPath, 'src/a/query.ts'), INVALID);
  fs.writeFileSync(path.join(projectPath, 'src/b/query.ts'), INVALID);
  // A file imported through a symlink
  fs.writeFileSync(
    path.join(projectPath, 'actual/value.ts'),
    'export const value = "disk" as const;\n'
  );
  fs.symlinkSync(
    path.join(projectPath, 'actual'),
    path.join(projectPath, 'src/linked'),
    'dir'
  );
  fs.writeFileSync(
    path.join(projectPath, 'src/use.ts'),
    "import { value } from './linked/value.js';\nexport const used = value;\n"
  );
  // A file outside of the tsconfig's `include` that's only imported, and an ambient module
  fs.writeFileSync(
    path.join(projectPath, 'outside/extra.ts'),
    'export const extra = 1;\n'
  );
  fs.writeFileSync(
    path.join(projectPath, 'src/ambient.d.ts'),
    "declare module 'virtual:*' {\n  const value: string;\n  export default value;\n}\n"
  );
  fs.writeFileSync(
    path.join(projectPath, 'src/imports.ts'),
    "import { extra } from '../outside/extra.js';\n" +
      "import label from 'virtual:label';\n" +
      'export const values = [extra, label];\n'
  );
}, 60_000);

afterAll(() => {
  fs.rmSync(projectPath, { recursive: true, force: true });
});

describe.each(compilers)('withProject with $label', compiler => {
  const options = {
    tsconfigPath,
    compiler: compiler.name,
    compilerPath: compiler.packagePath,
  };

  it('reports diagnostics of files with identical text in their own file', async () => {
    const result = await checkProject(options);
    const files = result.diagnostics
      .map(diagnostic => path.relative(projectPath, diagnostic.file))
      .sort();
    expect(files).toEqual(['src/a/query.ts', 'src/b/query.ts']);
  }, 60_000);

  it('rejects nested calls and recovers afterwards', async () => {
    await expect(
      withProject(options, () => checkProject(options))
    ).rejects.toThrow("can't be called while a project is open");
    // A project opened after the rejection isn't blocked
    await expect(
      withProject(options, project => project.fileNames.length)
    ).resolves.toBeGreaterThan(0);
  }, 60_000);

  it('allows async work scheduled by a callback to open a project after it settles', async () => {
    let later!: Promise<number>;
    await withProject(options, () => {
      later = new Promise(resolve => setTimeout(resolve, 10)).then(() =>
        withProject(options, project => project.fileNames.length)
      );
    });
    await expect(later).resolves.toBeGreaterThan(0);
  }, 60_000);

  it('overrides files that are imported through symlinks', async () => {
    const getValueType = (fileOverrides?: Record<string, string>) =>
      withProject({ ...options, fileOverrides }, project => {
        const sourceFile = project.getSourceFile(
          path.join(projectPath, 'src/use.ts')
        )!;
        const statement = sourceFile.statements[1] as any;
        const declaration = statement.declarationList.declarations[0];
        return project.checker.typeToString(
          project.checker.getTypeAtLocation(declaration.name)
        );
      });
    expect(await getValueType()).toBe('"disk"');
    // The override is keyed by the symlinked path, while TypeScript reads the real path
    expect(
      await getValueType({
        [path.join(projectPath, 'src/linked/value.ts')]:
          'export const value = "override" as const;\n',
      })
    ).toBe('"override"');
  }, 60_000);

  it('lists root files and resolves imports like the program', async () => {
    const result = await withProject(options, project => {
      const importsPath = path.join(projectPath, 'src/imports.ts');
      const sourceFile = project.getSourceFile(importsPath)!;
      const relative = (fileName: string | undefined) =>
        fileName && path.relative(projectPath, fileName);
      return {
        rootFileNames: project.rootFileNames.map(relative).sort(),
        fileNames: project.fileNames.map(relative).sort(),
        resolved: sourceFile.statements
          .filter(statement =>
            project.typescript.isImportDeclaration(statement)
          )
          .map((statement: any) =>
            relative(
              project.resolveModule(statement.moduleSpecifier, sourceFile)
            )
          ),
      };
    });
    expect(result.fileNames).toContain('outside/extra.ts');
    expect(result.rootFileNames).toContain('src/imports.ts');
    expect(result.rootFileNames).not.toContain('outside/extra.ts');
    expect(result.rootFileNames).not.toContain('src/ambient.d.ts');
    // Ambient modules aren't resolved to a file, even though their symbol has a declaration
    expect(result.resolved).toEqual(['outside/extra.ts', undefined]);
  }, 60_000);

  it('converts offsets to 1-based positions', async () => {
    const position = await withProject(options, project => {
      const sourceFile = project.getSourceFile(
        path.join(projectPath, 'src/imports.ts')
      )!;
      return project.getSourcePosition(
        sourceFile,
        sourceFile.text.indexOf('label]')
      );
    });
    expect(position).toEqual({
      fileName: path.join(projectPath, 'src/imports.ts'),
      line: 3,
      col: 31,
    });
  }, 60_000);

  it('parses .tsx files outside of the project as TSX', async () => {
    const isJsx = await withProject(options, project => {
      const sourceFile = project.parseSourceFile(
        '/virtual/View.tsx',
        'export const view = <div />;\n'
      );
      const statement = sourceFile.statements[0] as any;
      const initializer = statement.declarationList.declarations[0].initializer;
      return project.typescript.isJsxSelfClosingElement(initializer);
    });
    expect(isJsx).toBe(true);
  }, 60_000);
});
