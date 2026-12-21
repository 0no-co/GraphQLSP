import { ChildProcess, fork } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import ts from 'typescript/lib/tsserverlibrary';

type Command = `${ts.server.protocol.CommandTypes}`;

type WatchEventKind = 'created' | 'updated' | 'deleted';

interface Watcher {
  path: string;
  directory: boolean;
  recursive: boolean;
  ignoreUpdate: boolean;
}

/** Converts a path to tsserver's normalized (forward-slash) form */
const toServerPath = (file: string) =>
  path.resolve(file).split(path.sep).join('/');

export class TSServer {
  #server: ChildProcess;
  #seq = 0;
  #resolvePromise: (() => void) | undefined;
  #waitFor:
    | ((
        response: ts.server.protocol.Response | ts.server.protocol.Event
      ) => boolean)
    | undefined;

  responses: Array<ts.server.protocol.Response | ts.server.protocol.Event> = [];

  /** File system watchers tsserver asked the client to create, when it runs
   * with `--canUseWatchEvents` */
  #watchers = new Map<number, Watcher>();

  constructor(
    public projectPath: string,
    public options: { debugLog?: boolean; args?: string[] } = {}
  ) {
    const tsserverPath = require.resolve('typescript/lib/tsserver');

    const server = fork(
      tsserverPath,
      ['--logVerbosity', 'verbose', ...(options.args || [])],
      {
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        cwd: projectPath,
        env: {
          TSS_LOG:
            '-level verbose -traceToConsole false -logToFile true -file ./tsserver.log',
        },
      }
    );

    if (!server?.stdout) {
      throw new Error('Failed to start tsserver');
    }

    server.stdout.setEncoding('utf-8');
    readline.createInterface({ input: server.stdout }).on('line', line => {
      if (!line.startsWith('{')) return;

      try {
        const data = JSON.parse(line);

        // tsserver emits normalized (forward-slash) paths; convert them to
        // platform-native paths so tests can compare against path.join output
        if (typeof data?.body?.file === 'string') {
          data.body.file = path.normalize(data.body.file);
        }

        if (data?.type === 'event') this.#trackWatcher(data);

        this.responses.push(data);

        if (this.#resolvePromise && this.#waitFor?.(data)) {
          this.#resolvePromise();
          this.#waitFor = undefined;
          this.#resolvePromise = undefined;
        }

        if (options.debugLog) {
          console.log(data);
        }
      } catch (e) {
        console.error(e);
      }
    });

    this.#server = server;
  }

  #trackWatcher(event: ts.server.protocol.Event) {
    const body = event.body as any;
    switch (event.event) {
      case 'createFileWatcher':
        this.#watchers.set(body.id, {
          path: body.path,
          directory: false,
          recursive: false,
          ignoreUpdate: false,
        });
        break;
      case 'createDirectoryWatcher':
        this.#watchers.set(body.id, {
          path: body.path,
          directory: true,
          recursive: !!body.recursive,
          ignoreUpdate: !!body.ignoreUpdate,
        });
        break;
      case 'closeFileWatcher':
        this.#watchers.delete(body.id);
        break;
    }
  }

  /** Notifies tsserver's watchers of a file system change, like editors do
   * when they start tsserver with `--canUseWatchEvents`.
   *
   * @remarks
   * Change notifications from the OS arrive with an unbounded delay (e.g.
   * FSEvents on macOS under load), so tests that rely on tsserver's own
   * watchers race them. Requests sent after this see the change. */
  notifyWatchers(kind: WatchEventKind, file: string) {
    const filePath = toServerPath(file);
    const changes: ts.server.protocol.WatchChangeRequestArgs[] = [];
    for (const [id, watcher] of this.#watchers) {
      if (watcher.directory && kind === 'updated' && watcher.ignoreUpdate) {
        continue;
      }
      const matches = !watcher.directory
        ? watcher.path === filePath
        : watcher.recursive
          ? filePath.startsWith(`${watcher.path}/`)
          : path.posix.dirname(filePath) === watcher.path;
      if (matches) changes.push({ id, [kind]: [filePath] });
    }
    if (!changes.length) {
      throw new Error(
        `No watcher for ${file}; start tsserver with --canUseWatchEvents`
      );
    }
    this.sendCommand('watchChange', changes as any);
  }

  sendCommand(command: Command, args?: Record<string, unknown>) {
    this.send({ command, arguments: args });
  }

  send(data: {}) {
    const request = JSON.stringify({
      seq: ++this.#seq,
      type: 'request',
      ...data,
    });

    this.#server.stdin?.write(`${request}\n`);
  }

  waitForResponse = (
    cb: (
      response: ts.server.protocol.Response | ts.server.protocol.Event
    ) => boolean,
    checkExisting = false
  ) => {
    if (checkExisting && this.responses.some(cb)) {
      return Promise.resolve();
    }

    this.#waitFor = cb;
    return new Promise<void>(resolve => {
      this.#resolvePromise = resolve;
    });
  };

  close() {
    this.#server.kill();
  }
}
