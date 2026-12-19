// A minimal content mapper for tests: maps `.vue` and `.svelte` files to the
// TypeScript in their `<script>` block, verbatim. It implements the content
// mapper protocol (JSON-RPC over stdio, with `Content-Length` headers) without
// dependencies.
'use strict';

const send = message => {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message });
  process.stdout.write(
    `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
  );
};

const SCRIPT = /<script\b[^>]*>([\s\S]*?)<\/script>/;

const transform = ({ content }) => {
  const match = SCRIPT.exec(content);
  if (!match) return { text: 'export {};\n', extension: '.ts', mappings: [] };
  const start = match.index + match[0].indexOf('>') + 1;
  const text = match[1];
  // [virtualStart, virtualLength, originalStart, originalLength, SpanMapKind.Verbatim]
  return {
    text,
    extension: '.ts',
    mappings: [[0, text.length, start, text.length, 0]],
  };
};

const handlers = {
  initialize: () => ({
    protocolVersion: 1,
    positionEncoding: 'utf-16',
    diagnosticSource: 'script-mapper',
  }),
  openProject: () => ({}),
  closeProject: () => null,
  transform,
  shutdown: () => null,
};

const handle = message => {
  if (message.method === 'exit') process.exit(0);
  if (message.id === undefined) return;
  const handler = handlers[message.method];
  if (handler) {
    send({ id: message.id, result: handler(message.params || {}) });
  } else {
    send({
      id: message.id,
      error: { code: -32601, message: `Unknown method: ${message.method}` },
    });
  }
};

let buffer = Buffer.alloc(0);
process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd < 0) return;
    const header = /Content-Length: *(\d+)/i.exec(
      buffer.subarray(0, headerEnd).toString()
    );
    const start = headerEnd + 4;
    const length = header ? Number(header[1]) : 0;
    if (buffer.length < start + length) return;
    const body = buffer.subarray(start, start + length).toString();
    buffer = buffer.subarray(start + length);
    handle(JSON.parse(body));
  }
});
