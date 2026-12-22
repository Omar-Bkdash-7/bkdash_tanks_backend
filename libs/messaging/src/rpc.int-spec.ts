import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as amqp from 'amqplib';
import type { Channel, ChannelModel } from 'amqplib';
import { startRabbitMq, type StartedRabbitMq } from '@bkdash/testing';
import { RpcClient } from './rpc-client.js';
import { RpcServer } from './rpc-server.js';

describe('RPC integration', () => {
  let rabbit: StartedRabbitMq;
  let connection: ChannelModel;
  let clientChannel: Channel;
  let serverChannel: Channel;
  let client: RpcClient;
  let server: RpcServer;

  beforeAll(async () => {
    rabbit = await startRabbitMq();
    connection = await amqp.connect(rabbit.url);
    clientChannel = await connection.createChannel();
    serverChannel = await connection.createChannel();

    client = new RpcClient(clientChannel, 5000);
    server = new RpcServer(serverChannel);

    await client.start();
  }, 30000);

  afterAll(async () => {
    try {
      await client?.stop();
    } catch { }
    try {
      await clientChannel?.close();
    } catch { }
    try {
      await serverChannel?.close();
    } catch { }
    try {
      await connection?.close();
    } catch { }
    try {
      await rabbit?.stop();
    } catch { }
  });

  it('times out when no server exists', async () => {
    const requestPromise = client.request(
      '',
      'nonexistent.queue',
      { data: 'request' },
      { timeoutMs: 500 },
    );

    await expect(requestPromise).rejects.toThrow(/timeout after 500ms/);
  }, 10000);

  it('receives correct reply for successful request', async () => {
    const consumerTag = await server.serve<
      { value: number },
      { doubled: number }
    >('test.rpc.double', async (req) => {
      return { doubled: req.value * 2 };
    });

    const response = await client.request<{ doubled: number }>(
      '',
      'test.rpc.double',
      { value: 21 },
    );

    expect(response).toEqual({ doubled: 42 });

    await server.stop(consumerTag);
  }, 10000);

  it('concurrent RPC calls each get correct reply', async () => {
    const consumerTag = await server.serve<{ id: number }, { result: string }>(
      'test.rpc.echo',
      async (req) => {
        // Simulate varying processing time
        await new Promise((resolve) =>
          setTimeout(resolve, Math.random() * 100),
        );
        return { result: `response-${req.id}` };
      },
    );

    const promises = [
      client.request<{ result: string }>('', 'test.rpc.echo', { id: 1 }),
      client.request<{ result: string }>('', 'test.rpc.echo', { id: 2 }),
      client.request<{ result: string }>('', 'test.rpc.echo', { id: 3 }),
      client.request<{ result: string }>('', 'test.rpc.echo', { id: 4 }),
    ];

    const results = await Promise.all(promises);

    expect(results).toEqual([
      { result: 'response-1' },
      { result: 'response-2' },
      { result: 'response-3' },
      { result: 'response-4' },
    ]);

    await server.stop(consumerTag);
  }, 10000);

  it('concurrent RPC calls sharing one trace correlationId each get their own reply', async () => {
    const seen: Array<string | undefined> = [];
    const consumerTag = await server.serve<{ id: number }, { result: string }>(
      'test.rpc.same-trace',
      async (req, ctx) => {
        seen.push(ctx.correlationId);
        await new Promise((resolve) =>
          setTimeout(resolve, Math.random() * 50),
        );
        return { result: `answer-${req.id}` };
      },
    );

    const trace = 'trace-shared-int';
    const results = await Promise.all(
      [1, 2, 3, 4].map((id) =>
        client.request<{ result: string }>(
          '',
          'test.rpc.same-trace',
          { id },
          { correlationId: trace },
        ),
      ),
    );

    expect(results).toEqual([
      { result: 'answer-1' },
      { result: 'answer-2' },
      { result: 'answer-3' },
      { result: 'answer-4' },
    ]);
    expect(seen).toEqual([trace, trace, trace, trace]);

    await server.stop(consumerTag);
  }, 10000);

  it('rejects when server handler throws error', async () => {
    const consumerTag = await server.serve<{ fail: boolean }, unknown>(
      'test.rpc.failing',
      async (req) => {
        if (req.fail) {
          throw new Error('Server handler failed');
        }
        return { success: true };
      },
    );

    const requestPromise = client.request('', 'test.rpc.failing', {
      fail: true,
    });

    await expect(requestPromise).rejects.toThrow('Server handler failed');

    await server.stop(consumerTag);
  }, 10000);

  it('multiple clients and servers can coexist', async () => {
    let client2: RpcClient | undefined;
    let client2Channel: Channel | undefined;

    try {
      // Start a second client
      client2Channel = await connection.createChannel();
      client2 = new RpcClient(client2Channel, 5000);
      await client2.start();

      // Start a service
      const consumerTag = await server.serve<{ msg: string }, { echo: string }>(
        'test.rpc.multi',
        async (req) => {
          return { echo: req.msg };
        },
      );

      // Both clients make requests
      const [response1, response2] = await Promise.all([
        client.request<{ echo: string }>('', 'test.rpc.multi', {
          msg: 'from-client-1',
        }),
        client2.request<{ echo: string }>('', 'test.rpc.multi', {
          msg: 'from-client-2',
        }),
      ]);

      expect(response1).toEqual({ echo: 'from-client-1' });
      expect(response2).toEqual({ echo: 'from-client-2' });

      await server.stop(consumerTag);
    } finally {
      if (client2) await client2.stop().catch(() => { });
      if (client2Channel) await client2Channel.close().catch(() => { });
    }
  }, 10000);
});
