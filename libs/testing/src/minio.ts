import {
  GenericContainer,
  Wait,
  type StartedTestContainer,
} from 'testcontainers';

/**
 * Pinned by tag — the steering rules forbid `latest` image tags. Same mirror
 * and release as deploy/compose and the Kubernetes manifests; it bundles both
 * `minio` and `mc`, and `docker.io/minio/minio` no longer publishes this tag.
 */
export const DEFAULT_MINIO_IMAGE =
  'coollabsio/minio:RELEASE.2025-04-22T22-12-26Z';

export interface StartMinioOptions {
  image?: string;
  accessKey?: string;
  secretKey?: string;
}

export interface StartedMinio {
  container: StartedTestContainer;
  host: string;
  /** S3 API port (container 9000 mapped to a random host port). */
  port: number;
  accessKey: string;
  secretKey: string;
  /** Ready-to-use `http://` S3 endpoint from the test process. */
  endpoint: string;
  stop(): Promise<void>;
}

/**
 * Starts an ephemeral MinIO container for integration tests: a private S3
 * object store with a known root credential. The bucket is left for the test
 * (or the storage adapter) to create. Callers own the lifecycle and must call
 * `stop()` (e.g. in `afterAll`); `stop()` is idempotent.
 */
export async function startMinio(
  options: StartMinioOptions = {},
): Promise<StartedMinio> {
  const {
    image = DEFAULT_MINIO_IMAGE,
    accessKey = 'bkdash_test',
    secretKey = 'bkdash_test_secret',
  } = options;

  const container = await new GenericContainer(image)
    .withEnvironment({
      MINIO_ROOT_USER: accessKey,
      MINIO_ROOT_PASSWORD: secretKey,
    })
    .withCommand(['server', '/data'])
    .withExposedPorts(9000)
    .withWaitStrategy(
      Wait.forHttp('/minio/health/ready', 9000)
        .forStatusCode(200)
        .withStartupTimeout(60_000),
    )
    .start();

  const host = container.getHost();
  const port = container.getMappedPort(9000);

  let stopped = false;
  return {
    container,
    host,
    port,
    accessKey,
    secretKey,
    endpoint: `http://${host}:${port}`,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await container.stop();
    },
  };
}
