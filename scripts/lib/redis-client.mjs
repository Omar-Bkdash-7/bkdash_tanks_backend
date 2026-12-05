// A minimal RESP client for the one-shot operations scripts.
//
// The migrate image intentionally carries no redis-cli and the ops scripts
// must not grow a dependency tree, so the handful of commands they need
// (AUTH, FLUSHALL, SET, GET) speak RESP directly over node:net.

import net from 'node:net';

const INCOMPLETE = Symbol('incomplete');

function encode(args) {
  return (
    `*${args.length}\r\n` +
    args
      .map((value) => {
        const text = String(value);
        return `$${Buffer.byteLength(text)}\r\n${text}\r\n`;
      })
      .join('')
  );
}

export function connectRedis({
  host = 'redis',
  port = 6379,
  password = '',
  timeoutMs = 5_000,
}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let buffer = Buffer.alloc(0);
    const waiting = [];
    let closed = false;
    let opened = false;
    let client;

    const shutdown = (error) => {
      if (closed) return;
      closed = true;
      socket.destroy();
      const reason = error ?? new Error('Redis connection is closed');
      while (waiting.length > 0) waiting.shift().reject(reason);
      if (!opened) reject(reason);
    };

    const readReply = () => {
      if (buffer.length === 0) return INCOMPLETE;
      const type = String.fromCharCode(buffer[0]);
      const lineEnd = buffer.indexOf('\r\n');
      if (lineEnd === -1) return INCOMPLETE;
      const line = buffer.subarray(1, lineEnd).toString();
      if (type === '+' || type === ':' || type === '-') {
        buffer = buffer.subarray(lineEnd + 2);
        if (type === '-') throw new Error(`Redis error: ${line}`);
        return line;
      }
      if (type === '$') {
        const length = Number(line);
        if (length === -1) {
          buffer = buffer.subarray(lineEnd + 2);
          return null;
        }
        if (buffer.length < lineEnd + 2 + length + 2) return INCOMPLETE;
        const value = buffer
          .subarray(lineEnd + 2, lineEnd + 2 + length)
          .toString();
        buffer = buffer.subarray(lineEnd + 2 + length + 2);
        return value;
      }
      throw new Error(`unsupported Redis reply type ${JSON.stringify(type)}`);
    };

    const pump = () => {
      if (closed || waiting.length === 0) return;
      let reply;
      try {
        reply = readReply();
      } catch (error) {
        waiting.shift().reject(error);
        return pump();
      }
      if (reply === INCOMPLETE) return;
      waiting.shift().resolve(reply);
      pump();
    };

    const command = (...args) =>
      new Promise((commandResolve, commandReject) => {
        if (closed) {
          commandReject(new Error('Redis connection is closed'));
          return;
        }
        waiting.push({ resolve: commandResolve, reject: commandReject });
        socket.write(encode(args));
        pump();
      });

    socket.setTimeout(timeoutMs, () => {
      shutdown(new Error(`Redis ${host}:${port} timed out`));
    });
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      pump();
    });
    socket.on('error', (error) => shutdown(error));
    socket.on('close', () => shutdown(new Error('Redis connection closed')));
    socket.once('connect', () => {
      client = {
        command,
        close() {
          shutdown();
        },
      };
      (async () => {
        if (password) await command('AUTH', password);
        opened = true;
        resolve(client);
      })().catch((error) => shutdown(error));
    });
  });
}

export async function withRedis(options, callback) {
  const client = await connectRedis(options);
  try {
    return await callback(client);
  } finally {
    client.close();
  }
}
