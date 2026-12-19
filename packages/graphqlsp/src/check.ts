import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

import { ts, init } from './ts';
import { templates } from './ast/templates';
import { loadSchema } from './graphql/getSchema';
import {
  clearGraphQLDiagnosticsCache,
  getGraphQLDiagnostics,
} from './diagnostics';
import type { GraphQLSPHost, HostProgram } from './host';
import { loadCompiler } from './ts7/modules';
import type {
  CompilerModules,
  CompilerName,
  LegacyCompiler,
} from './ts7/modules';
import { createTypeScriptNamespace } from './ts7/namespace';
import { createChecker } from './ts7/checker';
import { readPluginConfig } from './ts7/config';
import type { ReadConfigFile } from './ts7/config';
import { toCheckDiagnostics, getSourcePosition } from './ts7/report';
import type { CheckDiagnostic, SourcePosition } from './ts7/report';

export type { CompilerName };
export type {
  CheckDiagnostic,
  CheckSeverity,
  SourcePosition,
} from './ts7/report';
export { createLanguageServerSession } from './session';
// Re-exported so they share the `ts` namespace `withProject` initializes,
// even when `./api` is loaded as a separate (e.g. CommonJS) module instance
export {
  findAllCallExpressions,
  findAllPersistedCallExpressions,
  getDocumentReferenceFromDocumentNode,
  getDocumentReferenceFromTypeQuery,
  unrollTadaFragments,
} from './api';
export type { FindAllCallExpressionsOptions } from './api';
export type { GraphQLSPHost } from './host';
export type {
  LanguageServerCheckResult,
  LanguageServerFeatureResult,
  LanguageServerSession,
  LanguageServerSessionOptions,
} from './session';

export interface CheckProjectOptions {
  /** Path of the `tsconfig.json` to check. */
  tsconfigPath: string;
  /** Which compiler to check with: `typescript` (5, 6, or 7.1+) or `tsrs`.
   * @defaultValue `'typescript'` */
  compiler?: CompilerName;
  /** Path of the compiler's `package.json` or package directory. By default,
   * `compiler` is resolved from the `tsconfigPath`. */
  compilerPath?: string;
  /** Files to check. Defaults to all of the project's non-declaration files
   * outside of `node_modules`. */
  files?: readonly string[];
  /** Receives GraphQLSP's log messages. */
  logger?: (message: string) => void;
  /** Runs the project's content mappers (`contentMappers` in its `tsconfig.json`),
   * like `tsc --runExternalCode`, so documents imported from mapped files (e.g.
   * `.graphql` files) are part of the program. Mappers are external processes,
   * so this is opt-in. Only applies to TypeScript 7.1+ and tsrs.
   * @defaultValue `false` */
  runExternalCode?: boolean;
}

export interface WithProjectOptions extends Omit<CheckProjectOptions, 'files'> {
  /** Contents to read files as instead of their contents on disk, keyed by
   * absolute path. This only replaces files the project already includes or
   * imports; it doesn't add files to the project. */
  fileOverrides?: Readonly<Record<string, string>>;
}

/** The type checker methods `withProject` supports on all compilers. */
export type ProjectChecker = Pick<
  ts.TypeChecker,
  | 'getSymbolAtLocation'
  | 'getAliasedSymbol'
  | 'getTypeAtLocation'
  | 'getTypeOfSymbol'
  | 'getTypeOfSymbolAtLocation'
  | 'getPropertiesOfType'
  | 'getPropertyOfType'
  | 'getIndexInfosOfType'
  | 'getTypeArguments'
  | 'getNonNullableType'
  | 'typeToString'
>;

/** A project loaded by `withProject`, with GraphQLSP initialized for it. */
export interface GraphQLSPProject {
  compiler: { name: CompilerName; version: string };
  /** Absolute path of the loaded `tsconfig.json`. */
  tsconfigPath: string;
  /** The GraphQLSP plugin entry's configuration. */
  config: Record<string, any>;
  /** Path of the `tsconfig.json` declaring the plugin entry, which may be an
   * extended configuration. Relative schema paths resolve from its directory. */
  configPath: string;
  /** The `typescript` namespace GraphQLSP runs with. On TypeScript 7.1+ and
   * tsrs, this adapts the TypeScript 7.1 API's AST utilities. */
  typescript: typeof ts;
  /** The host GraphQLSP's API functions (e.g. `findAllCallExpressions`) take. */
  host: GraphQLSPHost;
  /** The project's type checker. On TypeScript 7.1+ and tsrs, this is the
   * TypeScript 7.1 API's checker, with the symbols, types and index infos it
   * returns adapted to TypeScript 5/6 shapes. Only these methods are supported. */
  checker: ProjectChecker;
  /** The project's parsed compiler options. Enum options are numeric, and have
   * the same values on TypeScript 5/6 and the TypeScript 7.1 API. */
  compilerOptions: ts.CompilerOptions;
  /** Absolute paths of the project's non-declaration script files outside of
   * `node_modules`, including files that are only imported. */
  fileNames: string[];
  /** Absolute paths of the files the `tsconfig.json` includes (its root files),
   * filtered like `fileNames`. */
  rootFileNames: string[];
  /** Resolves an import's module specifier like the program did, to the
   * resolved file's absolute path. */
  resolveModule(
    moduleSpecifier: ts.StringLiteralLike,
    sourceFile: ts.SourceFile
  ): string | undefined;
  /** Converts an offset in a source file to a 1-based position. In
   * content-mapped files (TypeScript 7.1+, e.g. `.vue`), the offset is mapped
   * back to the original file. */
  getSourcePosition(
    sourceFile: ts.SourceFile,
    position: number
  ): SourcePosition;
  /** Parses a TypeScript file outside of the project, e.g. to read a generated file. */
  parseSourceFile(fileName: string, text: string): ts.SourceFile;
  getSourceFile(fileName: string): ts.SourceFile | undefined;
}

export interface CheckProjectResult {
  compiler: { name: CompilerName; version: string };
  /** Absolute path of the checked `tsconfig.json`. */
  tsconfigPath: string;
  /** Absolute paths of the checked files. */
  files: string[];
  diagnostics: CheckDiagnostic[];
}

// Content-mapped files are part of the program as virtual TypeScript. Mapped
// GraphQL files (e.g. `.graphql`) aren't checked, since their mappers report
// their diagnostics, but other mapped files (e.g. `.vue` or `.svelte`) contain
// `graphql()` calls in their virtual TypeScript, so they're checked, and their
// diagnostics are mapped back to the original file. JSON files are never checked
const isCheckableFile = (fileName: string) =>
  !/\.(?:json|graphql|gql)$/i.test(fileName);

const isCheckedFile = (fileName: string) =>
  isCheckableFile(fileName) &&
  !/\.d\.[cm]?ts$/.test(fileName) &&
  !/[\\/]node_modules[\\/]/.test(fileName);

// GraphQLSP's modules share a single `ts` namespace, so checks run one at a time
let queue: Promise<unknown> = Promise.resolve();

/** Checks a project's GraphQL documents with TypeScript (5, 6, or 7.1+) or tsrs.
 *
 * @remarks
 * TypeScript 7 doesn't load language service plugins, so this runs
 * GraphQLSP's diagnostics on the TypeScript 7.1 API instead, reporting the
 * same diagnostics the TypeScript 5/6 plugin reports in editors. With
 * TypeScript 5/6, the project is loaded with its compiler API instead.
 *
 * The project's GraphQLSP plugin entry is read from its `tsconfig.json`.
 * Schemas are loaded once, without watching them, and gql.tada typings
 * aren't written.
 */
export function checkProject(
  options: CheckProjectOptions
): Promise<CheckProjectResult> {
  return withProject(options, project => runCheck(project, options));
}

/** Loads a project with TypeScript (5, 6, or 7.1+) or tsrs and initializes
 * GraphQLSP for it, for the duration of `callback`.
 *
 * @remarks
 * This lets tools run GraphQLSP's API functions (re-exported from this
 * module) and the project's type checker on the TypeScript 7.1 API, which
 * has no compiler API to create programs with. GraphQLSP's modules share a
 * single `ts` namespace, so only one project is open at a time, and the
 * project is disposed when `callback` settles. Schemas aren't loaded.
 */
export function withProject<T>(
  options: WithProjectOptions,
  callback: (project: GraphQLSPProject) => T | Promise<T>
): Promise<T> {
  // NOTE: A nested call would wait on the queue entry of the callback it's called from
  const active = activeProject.getStore();
  if (active && active.open) {
    return Promise.reject(
      new Error(
        "`withProject` and `checkProject` can't be called while a project is open. " +
          'Call them after the current `withProject` callback has settled.'
      )
    );
  }
  const result = queue.then(() => {
    // Async work the callback schedules inherits this context, and may outlive
    // the callback, so it's marked as closed once the project is disposed
    const context = { open: true };
    return activeProject.run(context, async () => {
      try {
        return await runWithProject(options, callback);
      } finally {
        context.open = false;
      }
    });
  });
  queue = result.catch(() => {});
  return result;
}

const activeProject = new AsyncLocalStorage<{ open: boolean }>();

interface OpenedProject {
  /** The `typescript` namespace GraphQLSP's modules run with. */
  typescript: typeof ts;
  program: HostProgram;
  compilerOptions: ts.CompilerOptions;
  parseSourceFile(fileName: string, text: string): ts.SourceFile;
  /** The project's files that are checked by default. */
  fileNames: string[];
  /** The project's root files, filtered like `fileNames`. */
  rootFileNames: string[];
  resolveModule(
    moduleSpecifier: ts.StringLiteralLike,
    sourceFile: ts.SourceFile
  ): string | undefined;
  dispose(): void;
}

interface ProjectLoader {
  readConfigFile: ReadConfigFile;
  open(tsconfigPath: string): OpenedProject;
  dispose(): void;
}

interface FileOverrides {
  get(fileName: string): string | undefined;
}

const realpath = (fileName: string): string | undefined => {
  try {
    return fs.realpathSync.native(fileName);
  } catch (_error) {
    return undefined;
  }
};

// Like TypeScript, case sensitivity is detected by checking whether a
// differently cased path of an existing file also exists
const isCaseSensitive = (fileName: string): boolean => {
  const swapped = fileName.replace(/\w/g, char => {
    const upper = char.toUpperCase();
    return upper === char ? char.toLowerCase() : upper;
  });
  return swapped === fileName || !fs.existsSync(swapped);
};

const toFileOverrides = (
  overrides: WithProjectOptions['fileOverrides'],
  tsconfigPath: string
): FileOverrides | undefined => {
  if (!overrides) return undefined;
  const caseSensitive = isCaseSensitive(tsconfigPath);
  const toKey = (fileName: string) =>
    caseSensitive ? fileName : fileName.toLowerCase();
  const map = new Map<string, string>();
  for (const [fileName, contents] of Object.entries(overrides)) {
    const resolved = path.resolve(fileName);
    map.set(toKey(resolved), contents);
    // Files are also matched by their real path, e.g. when they're symlinked
    const real = realpath(resolved);
    if (real && !map.has(toKey(real))) map.set(toKey(real), contents);
  }
  if (!map.size) return undefined;
  return {
    get(fileName) {
      const resolved = path.resolve(fileName);
      let contents = map.get(toKey(resolved));
      if (contents === undefined) {
        const real = realpath(resolved);
        if (real) contents = map.get(toKey(real));
      }
      return contents;
    },
  };
};

const SCRIPT_KINDS: Record<string, 'TS' | 'TSX' | 'JS' | 'JSX'> = {
  '.ts': 'TS',
  '.mts': 'TS',
  '.cts': 'TS',
  '.tsx': 'TSX',
  '.js': 'JS',
  '.mjs': 'JS',
  '.cjs': 'JS',
  '.jsx': 'JSX',
};

const getScriptKind = (fileName: string) =>
  SCRIPT_KINDS[path.extname(fileName).toLowerCase()] || 'TS';

const isScriptFile = (fileName: string) =>
  path.extname(fileName).toLowerCase() in SCRIPT_KINDS;

const createApiLoader = (
  modules: CompilerModules,
  tsconfigPath: string,
  runExternalCode: boolean,
  fileOverrides: FileOverrides | undefined
): ProjectLoader => {
  let fsCallbacks: object | undefined;
  if (fileOverrides) {
    const serverFS = modules.fs && modules.fs.serverFS;
    if (!serverFS) {
      throw new Error(
        `"${modules.name}@${modules.version}" doesn't support filesystem callbacks, which overriding files requires.`
      );
    }
    fsCallbacks = {
      directoryExists: serverFS.useOS,
      fileExists: serverFS.useOS,
      getAccessibleEntries: serverFS.useOS,
      realpath: serverFS.useOS,
      stat: serverFS.useOS,
      writeFile: serverFS.noop,
      removeFile: serverFS.noop,
      readFile(fileName: string) {
        const override = fileOverrides.get(path.resolve(fileName));
        return override !== undefined ? override : serverFS.useOS;
      },
    };
  }
  const api = new modules.sync.API({
    cwd: path.dirname(tsconfigPath),
    runExternalCode,
    fs: fsCallbacks,
  });
  return {
    readConfigFile: configPath => api.readConfigFile(configPath),
    open(tsconfigPath) {
      const snapshot = api.createSnapshot({ openProjects: [tsconfigPath] });
      const project = snapshot.getConfiguredProject(tsconfigPath);
      if (!project) {
        throw new Error(`Could not load the project of "${tsconfigPath}".`);
      }
      const checker = createChecker(project.checker, project);
      const retained: { dispose(): void }[] = [];
      // NOTE: Without runExternalCode, TypeScript 7.1.2+ still includes files
      // matching a content mapper's extensions (e.g. `.vue`), but with empty
      // contents, since the mapper doesn't run. They aren't checked
      const isProjectFile = (fileName: string) =>
        isCheckedFile(fileName) && (runExternalCode || isScriptFile(fileName));
      return {
        parseSourceFile(fileName, text) {
          const file = api.createSourceFile(fileName, text, {
            scriptKind: modules.ast.ScriptKind[getScriptKind(fileName)],
          });
          retained.push(file);
          return file.sourceFile;
        },
        typescript: createTypeScriptNamespace(modules),
        program: {
          getSourceFile: fileName => project.program.getSourceFile(fileName),
          getTypeChecker: () => checker,
        },
        compilerOptions: project.parsedCommandLine.options,
        fileNames: project.program.getSourceFileNames().filter(isProjectFile),
        rootFileNames:
          project.parsedCommandLine.fileNames.filter(isProjectFile),
        resolveModule(moduleSpecifier, sourceFile) {
          const resolved = project.program.getResolvedModuleFromModuleSpecifier(
            moduleSpecifier as any,
            sourceFile.fileName
          );
          return resolved ? resolved.resolvedFileName : undefined;
        },
        dispose() {
          try {
            for (const file of retained.splice(0)) file.dispose();
          } finally {
            snapshot.dispose();
          }
        },
      };
    },
    dispose() {
      api.close();
    },
  };
};

const createLegacyLoader = (
  compiler: LegacyCompiler,
  fileOverrides: FileOverrides | undefined
): ProjectLoader => {
  const typescript: typeof ts = compiler.typescript;
  return {
    readConfigFile: configPath =>
      typescript.readConfigFile(configPath, typescript.sys.readFile),
    open(tsconfigPath) {
      const parsed = typescript.getParsedCommandLineOfConfigFile(
        tsconfigPath,
        {},
        {
          ...typescript.sys,
          onUnRecoverableConfigFileDiagnostic(diagnostic) {
            throw new Error(
              typescript.flattenDiagnosticMessageText(
                diagnostic.messageText,
                '\n'
              )
            );
          },
        }
      );
      if (!parsed) {
        throw new Error(`Could not load the project of "${tsconfigPath}".`);
      }
      let host: ts.CompilerHost | undefined;
      if (fileOverrides) {
        host = typescript.createCompilerHost(parsed.options);
        const { readFile, getSourceFile } = host;
        host.readFile = fileName => {
          const override = fileOverrides.get(path.resolve(fileName));
          return override !== undefined ? override : readFile(fileName);
        };
        host.getSourceFile = (fileName, languageVersion, ...rest) => {
          const override = fileOverrides.get(path.resolve(fileName));
          return override !== undefined
            ? typescript.createSourceFile(fileName, override, languageVersion)
            : getSourceFile(fileName, languageVersion, ...rest);
        };
      }
      const program = typescript.createProgram({
        rootNames: parsed.fileNames,
        options: parsed.options,
        projectReferences: parsed.projectReferences,
        host,
      });
      return {
        typescript,
        program,
        compilerOptions: parsed.options,
        parseSourceFile: (fileName, text) =>
          typescript.createSourceFile(
            fileName,
            text,
            typescript.ScriptTarget.Latest,
            /*setParentNodes*/ true,
            typescript.ScriptKind[getScriptKind(fileName)]
          ),
        fileNames: program
          .getSourceFiles()
          .map(source => source.fileName)
          .filter(isCheckedFile),
        rootFileNames: parsed.fileNames.filter(isCheckedFile),
        resolveModule(moduleSpecifier, sourceFile) {
          const resolved = typescript.resolveModuleName(
            moduleSpecifier.text,
            sourceFile.fileName,
            parsed.options,
            host || typescript.sys,
            /*cache*/ undefined,
            /*redirectedReference*/ undefined,
            // NOTE: `getModeForUsageLocation` was added to programs in TypeScript 5.3
            program.getModeForUsageLocation
              ? program.getModeForUsageLocation(sourceFile, moduleSpecifier)
              : undefined
          ).resolvedModule;
          return resolved ? resolved.resolvedFileName : undefined;
        },
        dispose() {},
      };
    },
    dispose() {},
  };
};

async function runWithProject<T>(
  options: WithProjectOptions,
  callback: (project: GraphQLSPProject) => T | Promise<T>
): Promise<T> {
  const tsconfigPath = path.resolve(options.tsconfigPath);
  const logger = options.logger || (() => {});
  const compiler = await loadCompiler(options.compiler || 'typescript', {
    from: tsconfigPath,
    packagePath: options.compilerPath,
  });

  const fileOverrides = toFileOverrides(
    'fileOverrides' in options ? options.fileOverrides : undefined,
    tsconfigPath
  );
  const loader =
    compiler.kind === 'api'
      ? createApiLoader(
          compiler,
          tsconfigPath,
          !!options.runExternalCode,
          fileOverrides
        )
      : createLegacyLoader(compiler, fileOverrides);
  const previousTypeScript = ts;
  let project: OpenedProject | undefined;
  let template: string | undefined;
  try {
    const plugin = readPluginConfig(loader.readConfigFile, tsconfigPath);
    if (!plugin) {
      throw new Error(
        `No GraphQLSP plugin entry was found in "${tsconfigPath}". ` +
          'Add "@0no-co/graphqlsp" or "gql.tada/ts-plugin" to its "compilerOptions.plugins".'
      );
    }

    project = loader.open(tsconfigPath);
    init({ typescript: project.typescript });
    clearGraphQLDiagnosticsCache();
    if (plugin.config.template && !templates.has(plugin.config.template)) {
      template = plugin.config.template;
      templates.add(template!);
    }

    const { program } = project;
    const host: GraphQLSPHost = {
      config: plugin.config,
      languageService: { getProgram: () => program },
      project: {
        getProjectName: () => tsconfigPath,
        projectService: { logger: { info: logger } },
      },
    };

    return await callback({
      compiler: { name: compiler.name, version: compiler.version },
      tsconfigPath,
      config: plugin.config,
      configPath: plugin.configPath,
      typescript: project.typescript,
      host,
      checker: program.getTypeChecker() as unknown as ProjectChecker,
      compilerOptions: project.compilerOptions,
      parseSourceFile: project.parseSourceFile,
      fileNames: project.fileNames,
      rootFileNames: project.rootFileNames,
      resolveModule: project.resolveModule,
      getSourcePosition,
      getSourceFile: fileName => program.getSourceFile(fileName),
    });
  } finally {
    if (template) templates.delete(template);
    init({ typescript: previousTypeScript });
    try {
      if (project) project.dispose();
    } finally {
      loader.dispose();
    }
  }
}

async function runCheck(
  project: GraphQLSPProject,
  options: CheckProjectOptions
): Promise<CheckProjectResult> {
  const { host } = project;
  const logger = options.logger || (() => {});
  const schema = loadSchema(host, logger, {
    rootPath: path.dirname(project.configPath),
    watch: false,
    persist: false,
  });
  await schema.ready;

  const files = options.files
    ? options.files.map(file => path.resolve(file)).filter(isCheckableFile)
    : project.fileNames;

  const diagnostics: CheckDiagnostic[] = [];
  const lineStartsByFile = new Map<string, number[]>();
  for (const file of files) {
    let fileDiagnostics: ts.Diagnostic[] | undefined;
    try {
      fileDiagnostics = getGraphQLDiagnostics(file, schema, host);
    } catch (error) {
      throw new Error(`Failed to check "${file}": ${error}`, {
        cause: error,
      });
    }

    diagnostics.push(
      ...toCheckDiagnostics(file, fileDiagnostics || [], lineStartsByFile)
    );
  }

  return {
    compiler: project.compiler,
    tsconfigPath: project.tsconfigPath,
    files,
    diagnostics,
  };
}
