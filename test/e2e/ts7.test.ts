import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';
import url from 'node:url';

import {
  checkProject,
  findAllCallExpressions,
  withProject,
  type CheckDiagnostic,
  type CompilerName,
} from '../../packages/graphqlsp/src/check';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));

const projectPath = path.resolve(__dirname, 'fixture-project-ts7');
const tsconfigPath = path.join(projectPath, 'tsconfig.json');
// The fixture project installs TypeScript 7 (as `typescript-7`) and tsrs,
// while the workspace's own `typescript` is TypeScript 5/6
const require = createRequire(tsconfigPath);
const workspaceRequire = createRequire(import.meta.url);

interface Compiler {
  label: string;
  name: CompilerName;
  packagePath: string;
}

// The TypeScript 7.1 API implementations to check with. CI installs other
// versions of these packages, and `GRAPHQLSP_TS7_COMPILER` selects one of them
const compilers: Compiler[] = [
  {
    label: 'TypeScript 7',
    name: 'typescript' as const,
    packagePath: require.resolve('typescript-7/package.json'),
  },
  {
    label: 'tsrs',
    name: 'tsrs' as const,
    packagePath: require.resolve('tsrs/package.json'),
  },
].filter(
  compiler =>
    (compiler.name !== 'tsrs' || process.platform !== 'win32') &&
    (!process.env.GRAPHQLSP_TS7_COMPILER ||
      process.env.GRAPHQLSP_TS7_COMPILER === compiler.name)
);

const toSnapshot = (diagnostics: CheckDiagnostic[]) =>
  diagnostics
    .map(({ file, ...diagnostic }) => ({
      file: path.relative(projectPath, file).replace(/\\/g, '/'),
      ...diagnostic,
    }))
    .sort((a, b) => a.file.localeCompare(b.file) || a.start - b.start);

// The workspace's TypeScript 5/6 runs the same diagnostics through its
// compiler API, which TypeScript 7 has to report identically
const legacyDiagnostics = checkProject({
  tsconfigPath,
  compilerPath: workspaceRequire.resolve('typescript/package.json'),
}).then(result => toSnapshot(result.diagnostics));

describe('checkProject with TypeScript 5/6', () => {
  it('reports diagnostics for the fixture project', async () => {
    expect(await legacyDiagnostics).toMatchInlineSnapshot(`
      [
        {
          "code": 52003,
          "column": 25,
          "file": "src/colocation.ts",
          "length": 15,
          "line": 2,
          "message": "Unused co-located fragment definition(s) "pokemonFields" in './fragment.js'",
          "severity": "warning",
          "start": 64,
        },
        {
          "code": 52005,
          "column": 5,
          "file": "src/field-usage.ts",
          "length": 7,
          "line": 11,
          "message": "Field(s) 'pokemon.fleeRate' are not used.",
          "severity": "warning",
          "start": 302,
        },
        {
          "code": 52005,
          "column": 7,
          "file": "src/field-usage.ts",
          "length": 6,
          "line": 15,
          "message": "Field(s) 'pokemon.weight.maximum' are not used.",
          "severity": "warning",
          "start": 362,
        },
        {
          "code": 52001,
          "column": 7,
          "file": "src/invalid.ts",
          "length": 5,
          "line": 7,
          "message": "Cannot query field "nmae" on type "Pokemon". Did you mean "name"?",
          "severity": "error",
          "start": 145,
        },
        {
          "code": 52004,
          "column": 7,
          "file": "src/invalid.ts",
          "length": 15,
          "line": 8,
          "message": "The field Pokemon.classification is deprecated. And this is the reason why",
          "severity": "warning",
          "start": 156,
        },
        {
          "code": 52001,
          "column": 10,
          "file": "src/invalid.ts",
          "length": 16,
          "line": 9,
          "message": "Unknown fragment "missingFragment".",
          "severity": "error",
          "start": 180,
        },
      ]
    `);
  }, 60_000);
});

describe.each(compilers)('checkProject with $label', compiler => {
  it('reports the same diagnostics as TypeScript 5/6', async () => {
    const result = await checkProject({
      tsconfigPath,
      compiler: compiler.name,
      compilerPath: compiler.packagePath,
    });
    expect(result.compiler).toEqual({
      name: compiler.name,
      version: require(compiler.packagePath).version,
    });
    if (compiler.name === 'typescript')
      expect(parseInt(result.compiler.version, 10)).toBeGreaterThanOrEqual(7);
    expect(
      result.files
        .map(file => path.relative(projectPath, file).replace(/\\/g, '/'))
        .sort()
    ).toMatchInlineSnapshot(`
        [
          "src/colocation.ts",
          "src/field-usage.ts",
          "src/fragment.ts",
          "src/graphql.ts",
          "src/invalid.ts",
          "src/valid.ts",
        ]
      `);
    expect(toSnapshot(result.diagnostics)).toEqual(await legacyDiagnostics);
  }, 60_000);

  it('checks only the given files', async () => {
    const result = await checkProject({
      tsconfigPath,
      compiler: compiler.name,
      compilerPath: compiler.packagePath,
      files: [path.join(projectPath, 'src/valid.ts')],
    });
    expect(result.files).toEqual([path.join(projectPath, 'src/valid.ts')]);
    expect(result.diagnostics).toEqual([]);
  }, 60_000);
});

const describeProject = (options: Parameters<typeof withProject>[0]) =>
  withProject(options, project => {
    const ts = project.typescript;
    const sourceFile = project.getSourceFile(
      path.join(projectPath, 'src/valid.ts')
    )!;
    return findAllCallExpressions(sourceFile, project.host, {
      collectFragments: false,
    }).nodes.map(({ node }) => {
      const call = node.parent as import('typescript').CallExpression;
      const type = project.checker.getTypeAtLocation(call);
      return {
        document: ts.isStringLiteralLike(node) ? node.text.trim() : null,
        symbol: type.symbol && type.symbol.getEscapedName(),
        type: project.checker.typeToString(
          type,
          call,
          ts.TypeFormatFlags.NoTruncation |
            ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope
        ),
      };
    });
  });

describe('withProject', () => {
  const legacyProject = describeProject({
    tsconfigPath,
    compilerPath: workspaceRequire.resolve('typescript/package.json'),
  });

  it('loads the project with TypeScript 5/6', async () => {
    const documents = await legacyProject;
    expect(documents.length).toBeGreaterThan(0);
    for (const document of documents) {
      expect(document.symbol).toBe('TadaDocumentNode');
      expect(document.type).toMatch(/^TadaDocumentNode</);
    }
  }, 60_000);

  it.each(compilers)(
    'finds documents and their types with $label',
    async compiler => {
      const documents = await describeProject({
        tsconfigPath,
        compiler: compiler.name,
        compilerPath: compiler.packagePath,
      });
      // NOTE: TypeScript 7 may print members in another order (e.g. symbol-keyed ones first)
      const sortMembers = (type: string) =>
        type
          .split(/[;{}]\s*/)
          .map(member => member.trim())
          .sort();
      const normalize = (documents: Awaited<typeof legacyProject>) =>
        documents.map(document => ({
          ...document,
          type: sortMembers(document.type),
        }));
      expect(normalize(documents)).toEqual(normalize(await legacyProject));
    },
    60_000
  );

  it('disposes the project once the callback settles', async () => {
    await expect(
      withProject({ tsconfigPath, compiler: 'typescript' }, () => {
        throw new Error('callback failed');
      })
    ).rejects.toThrow('callback failed');
    // A failed callback doesn't block later projects
    await expect(legacyProject).resolves.toBeDefined();
  }, 60_000);
});

describe('withProject fileOverrides', () => {
  const graphqlPath = path.join(projectPath, 'src/graphql.ts');
  // Replaces the `graphql()` function, so documents' types reflect the override
  const override = `
    export declare function graphql(document: string, fragments?: readonly unknown[]): 'overridden';
    graphql.persisted = (() => {}) as any;
  `;

  const getDocumentType = (options: Parameters<typeof withProject>[0]) =>
    withProject(options, project => {
      const sourceFile = project.getSourceFile(
        path.join(projectPath, 'src/valid.ts')
      )!;
      // The first call expression is the fixture's `graphql()` call
      let call: any = undefined;
      const visit = (node: any): void => {
        if (!call && project.typescript.isCallExpression(node)) call = node;
        else project.typescript.forEachChild(node, visit);
      };
      visit(sourceFile);
      return project.checker.typeToString(
        project.checker.getTypeAtLocation(call)
      );
    });

  it.each([
    {
      label: 'TypeScript 5/6',
      compilerPath: workspaceRequire.resolve('typescript/package.json'),
      name: 'typescript' as const,
    },
    ...compilers,
  ])(
    'reads overridden files with $label',
    async compiler => {
      const options = {
        tsconfigPath,
        compiler: compiler.name,
        compilerPath:
          'compilerPath' in compiler
            ? compiler.compilerPath
            : compiler.packagePath,
      };
      expect(await getDocumentType(options)).not.toBe('"overridden"');
      expect(
        await getDocumentType({
          ...options,
          fileOverrides: { [graphqlPath]: override },
        })
      ).toBe('"overridden"');
    },
    60_000
  );
});

describe('withProject parseSourceFile', () => {
  it.each([
    {
      label: 'TypeScript 5/6',
      name: 'typescript' as const,
      packagePath: workspaceRequire.resolve('typescript/package.json'),
    },
    ...compilers,
  ])(
    'parses files outside of the project with $label',
    async compiler => {
      const result = await withProject(
        {
          tsconfigPath,
          compiler: compiler.name,
          compilerPath: compiler.packagePath,
        },
        project => {
          const ts = project.typescript;
          const text = '// @hash abc\ninterface setupCache { "a": 1; }\n';
          const sourceFile = project.parseSourceFile(
            '/virtual/cache.d.ts',
            text
          );
          const [statement] = sourceFile.statements;
          const comments =
            ts.getLeadingCommentRanges(text, statement.pos) || [];
          return {
            isInterface: ts.isInterfaceDeclaration(statement),
            text: statement.getText(sourceFile),
            comment: comments.map(c => text.slice(c.pos, c.end)),
          };
        }
      );
      expect(result).toEqual({
        isInterface: true,
        text: 'interface setupCache { "a": 1; }',
        comment: ['// @hash abc'],
      });
    },
    60_000
  );
});
