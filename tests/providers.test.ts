import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProviderCancelledError,
  ProviderConnectionError,
  ProviderInputError,
  ProviderStore,
} from '../server/providers.ts';
import {
  MAX_PROVIDER_CONTEXT_TOKENS,
  MAX_PROVIDER_OUTPUT_TOKENS,
  type ProviderProfile,
} from '../src/providerProfiles.ts';

const mockedLookup = vi.hoisted(() => vi.fn());
vi.mock('node:dns/promises', () => ({ lookup: mockedLookup }));

const temporaryRoots: string[] = [];
const temporaryServers: ReturnType<typeof createServer>[] = [];

type ServerHandler = (request: IncomingMessage, response: ServerResponse) => void;

const startServer = async (handler: ServerHandler) => {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Mock provider did not bind.');
  temporaryServers.push(server);
  return { server, baseUrl: `http://127.0.0.1:${address.port}/v1` };
};

const profileAt = (baseUrl: string, overrides: Partial<ProviderProfile> = {}): ProviderProfile => ({
  id: 'test-provider',
  name: 'Test Provider',
  kind: 'openai-compatible',
  baseUrl,
  modelId: 'test-model',
  maxContext: 128000,
  maxOutput: 8192,
  ...overrides,
});

const makeStore = async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'story-provider-'));
  temporaryRoots.push(root);
  return new ProviderStore(path.join(root, 'providers.json'));
};

afterEach(async () => {
  await Promise.all(temporaryServers.splice(0).map((server) => new Promise<void>((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  })));
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  mockedLookup.mockReset();
  vi.restoreAllMocks();
});

describe('local provider store', () => {
  it('requires safe positive integer limits within the configured caps', async () => {
    const store = await makeStore();
    const invalidContextLimits = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_PROVIDER_CONTEXT_TOKENS + 1];
    const invalidOutputLimits = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, MAX_PROVIDER_OUTPUT_TOKENS + 1];

    for (const maxContext of invalidContextLimits) {
      await expect(store.save(profileAt('https://provider.synthetic/v1', { maxContext })))
        .rejects.toThrow('正整数');
    }
    for (const maxOutput of invalidOutputLimits) {
      await expect(store.save(profileAt('https://provider.synthetic/v1', { maxOutput })))
        .rejects.toThrow('正整数');
    }

    const saved = await store.save(profileAt('https://provider.synthetic/v1', {
      maxContext: MAX_PROVIDER_CONTEXT_TOKENS,
      maxOutput: MAX_PROVIDER_OUTPUT_TOKENS,
    }), 'limit-test-key');
    expect(saved.maxContext).toBe(MAX_PROVIDER_CONTEXT_TOKENS);
    expect(saved.maxOutput).toBe(MAX_PROVIDER_OUTPUT_TOKENS);
  });

  it.skipIf(process.platform === 'win32')('writes and replaces provider config with POSIX mode 0600', async () => {
    const store = await makeStore();
    const profile = profileAt('https://provider.synthetic/v1');
    await store.save(profile, 'mode-test-key');
    expect((await stat(store.file)).mode & 0o777).toBe(0o600);
    await store.save({ ...profile, name: 'Replaced Provider' }, 'mode-test-key-2');
    expect((await stat(store.file)).mode & 0o777).toBe(0o600);
  });

  it('keeps credentials server-side and uses them for test and generation', async () => {
    const requests: Array<{ url: string; authorization: string; body: string }> = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        requests.push({
          url: request.url ?? '',
          authorization: request.headers.authorization ?? '',
          body: Buffer.concat(chunks).toString('utf8'),
        });
        response.setHeader('content-type', 'application/json');
        if (request.url === '/v1/models') {
          response.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
          return;
        }
        response.end(JSON.stringify({
          model: 'test-model',
          choices: [{ message: { content: '续写正文' } }],
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Mock provider did not bind.');
      const root = await mkdtemp(path.join(tmpdir(), 'story-provider-'));
      temporaryRoots.push(root);
      const file = path.join(root, 'providers.json');
      const store = new ProviderStore(file);
      const profile: ProviderProfile = {
        id: 'test-provider',
        name: 'Test Provider',
        kind: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        modelId: 'test-model',
        maxContext: 128000,
        maxOutput: 8192,
      };

      await store.save(profile, 'private-test-key');
      expect((await store.list()).find((item) => item.id === profile.id)).toEqual(profile);
      expect(await store.test(profile)).toEqual({ ok: true, modelId: 'test-model' });
      const messages = [
        { role: 'system' as const, content: 'synthetic system contract', blockIds: ['system:block'] },
        { role: 'user' as const, content: JSON.stringify({ target: 'synthetic-target', text: '继续写' }), blockIds: ['user:block'] },
        { role: 'assistant' as const, content: 'Write the reunion after arrival.', blockIds: ['section-a:note'] },
      ];
      expect(await store.generate(profile.id, messages)).toEqual({ draft: '续写正文', finishReason: 'unknown' });
      expect(requests.map(({ url, authorization }) => ({ url, authorization }))).toEqual([
        { url: '/v1/models', authorization: 'Bearer private-test-key' },
        { url: '/v1/chat/completions', authorization: 'Bearer private-test-key' },
      ]);
      const generationBody = JSON.parse(requests[1]?.body ?? '{}') as { messages?: unknown };
      expect(generationBody.messages).toEqual(messages.map(({ role, content }) => ({ role, content })));
      expect(JSON.stringify(generationBody)).not.toContain('blockIds');
      expect(JSON.stringify(generationBody)).not.toContain('private-test-key');
      expect(await readFile(file, 'utf8')).toContain('private-test-key');
      expect(JSON.stringify(await store.list())).not.toContain('private-test-key');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it('propagates an external cancellation to the Provider fetch', async () => {
    const store = await makeStore();
    const profile = profileAt('http://127.0.0.1:4311/v1');
    await store.save(profile, 'cancel-test-key');
    const controller = new AbortController();
    let resolveStarted: (signal: AbortSignal) => void = () => undefined;
    const fetchStarted = new Promise<AbortSignal>((resolve) => {
      resolveStarted = resolve;
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error('Provider fetch did not receive an AbortSignal.');
      resolveStarted(signal);
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    });

    const pending = store.generate(profile.id, [{ role: 'user', content: 'synthetic request', blockIds: [] }], controller.signal);
    const providerSignal = await fetchStarted;
    controller.abort();

    await expect(pending).rejects.toBeInstanceOf(ProviderCancelledError);
    expect(providerSignal.aborted).toBe(true);
  });

  it('maps JSON finish reasons and only uses explicit refusal fields', async () => {
    let choice: Record<string, unknown> = {};
    const { baseUrl } = await startServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [choice] }));
    });
    const store = await makeStore();
    const profile = profileAt(baseUrl);
    await store.save(profile, 'synthetic-json-reason-key');
    const generate = async (nextChoice: Record<string, unknown>) => {
      choice = nextChoice;
      return store.generate(profile.id, [{ role: 'user', content: 'Synthetic request.', blockIds: [] }]);
    };

    await expect(generate({ message: { content: 'Normal completed prose.' }, finish_reason: 'stop' }))
      .resolves.toEqual({ draft: 'Normal completed prose.', finishReason: 'stop' });
    await expect(generate({ message: { content: 'Legacy provider prose.' } }))
      .resolves.toEqual({ draft: 'Legacy provider prose.', finishReason: 'unknown' });
    await expect(generate({ message: { content: 'Unknown reason prose.' }, finish_reason: 'synthetic_new_reason' }))
      .resolves.toEqual({ draft: 'Unknown reason prose.', finishReason: 'unknown' });
    await expect(generate({ message: { content: '' }, finish_reason: 'length' }))
      .resolves.toEqual({ draft: '', finishReason: 'length' });
    await expect(generate({ message: { content: null }, finish_reason: 'content_filter' }))
      .resolves.toEqual({ draft: '', finishReason: 'content-filter' });
    await expect(generate({ message: { refusal: 'Synthetic explicit refusal details' }, finish_reason: 'stop' }))
      .resolves.toEqual({ draft: '', finishReason: 'refusal' });
    await expect(generate({ message: { content: 'The character refused the invitation, then continued the scene.' }, finish_reason: 'stop' }))
      .resolves.toEqual({
        draft: 'The character refused the invitation, then continued the scene.',
        finishReason: 'stop',
      });
    await expect(generate({ message: { content: null }, finish_reason: 'tool_calls' }))
      .resolves.toEqual({ draft: '', finishReason: 'unsupported' });
    await expect(generate({ message: { content: null }, finish_reason: 'function_call' }))
      .resolves.toEqual({ draft: '', finishReason: 'unsupported' });
    await expect(generate({ message: { content: '' }, finish_reason: 'stop' }))
      .rejects.toThrow('没有返回可写入正文的文本');
    await expect(generate({ message: { content: '' }, finish_reason: 'synthetic_new_reason' }))
      .rejects.toThrow('没有返回可写入正文的文本');
  });

  it('lets long generations continue until the caller cancels', async () => {
    vi.useFakeTimers();
    try {
      const store = await makeStore();
      const profile = profileAt('http://127.0.0.1:4311/v1');
      await store.save(profile, 'timeout-test-key');
      let resolveStarted: (signal: AbortSignal) => void = () => undefined;
      const fetchStarted = new Promise<AbortSignal>((resolve) => {
        resolveStarted = resolve;
      });
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
        const signal = init?.signal;
        if (!signal) throw new Error('Provider fetch did not receive an AbortSignal.');
        resolveStarted(signal);
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('Timed out', 'AbortError')), { once: true });
        });
      });

      const controller = new AbortController();
      const pending = store.generate(profile.id, [{ role: 'user', content: 'synthetic request', blockIds: [] }], controller.signal);
      const providerSignal = await fetchStarted;
      const result = expect(pending).rejects.toBeInstanceOf(ProviderCancelledError);
      await vi.advanceTimersByTimeAsync(240_000);
      expect(providerSignal.aborted).toBe(false);
      controller.abort();
      await result;

      expect(providerSignal.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reuses a key only for the same provider identity', async () => {
    const requests: string[] = [];
    const { baseUrl } = await startServer((request, response) => {
      requests.push(request.headers.authorization ?? '');
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
    });
    const store = await makeStore();
    const profile = profileAt(baseUrl);
    await store.save(profile, 'identity-test-key');

    const changed = { ...profile, baseUrl: `${baseUrl}/other` };
    let error: unknown;
    try {
      await store.test(changed);
    } catch (caught) {
      error = caught;
    }
    expect(String(error)).toContain('API Key');
    expect(String(error)).not.toContain('identity-test-key');
    await expect(store.save(changed)).rejects.toThrow('API Key');
    expect(requests).toEqual([]);

    const sameIdentity = { ...profile, baseUrl: `${baseUrl}/` };
    expect(await store.test(sameIdentity)).toEqual({ ok: true, modelId: 'test-model' });
    expect(requests).toEqual(['Bearer identity-test-key']);
    expect(JSON.stringify(await store.list())).not.toContain('identity-test-key');
  });

  it('allows a temporary profile only with its current key and drops fake secrets', async () => {
    const requests: string[] = [];
    const { baseUrl } = await startServer((request, response) => {
      requests.push(request.headers.authorization ?? '');
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
    });
    const store = await makeStore();
    const temporaryProfile = profileAt(baseUrl);
    expect(await store.test(temporaryProfile, 'temporary-test-key')).toEqual({
      ok: true,
      modelId: 'test-model',
    });
    expect(requests).toEqual(['Bearer temporary-test-key']);
    expect(JSON.stringify(await store.list())).not.toContain('temporary-test-key');
    await expect(readFile(store.file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

    await store.save(temporaryProfile, 'saved-test-key');
    const persisted = await readFile(store.file, 'utf8');
    await expect(store.test(temporaryProfile, 'override-temporary-test-key')).resolves.toEqual({ ok: true, modelId: 'test-model' });
    expect(requests).toEqual(['Bearer temporary-test-key', 'Bearer override-temporary-test-key']);
    expect(await readFile(store.file, 'utf8')).toBe(persisted);
    await store.save({ ...temporaryProfile, kind: 'fake' });
    expect(await store.test({ ...temporaryProfile, kind: 'fake' })).toEqual({
      ok: true,
      modelId: 'test-model',
    });
    expect(await readFile(store.file, 'utf8')).not.toContain('saved-test-key');
  });

  it('rejects embedded credentials and metadata targets', async () => {
    const store = await makeStore();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const blocked = [
      'https://user:password@example.com/v1',
      'https://169.254.169.254/v1',
      'https://100.100.100.200/v1',
    ];
    for (const baseUrl of blocked) {
      await expect(store.test(profileAt(baseUrl), 'synthetic-test-key')).rejects.toThrow();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('allows configured HTTP and private-network providers without an opt-in flag', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ data: [{ id: 'test-model' }] })),
    );
    const store = await makeStore();
    for (const baseUrl of ['https://192.168.1.10/v1', 'http://192.168.1.10/v1', 'http://8.8.8.8/v1',
      'https://[fd12::10]/v1', 'http://[::ffff:192.168.1.10]/v1']) {
      await expect(store.test(profileAt(baseUrl), 'synthetic-test-key')).resolves.toEqual({ ok: true, modelId: 'test-model' });
    }
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    mockedLookup.mockResolvedValue([
      { address: '8.8.8.8', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ] as never);
    await expect(store.test(profileAt('https://provider.synthetic/v1'), 'synthetic-test-key')).rejects.toThrow();
    expect(fetchSpy).toHaveBeenCalledTimes(5);
  });

  it('allows public HTTPS and fails closed when DNS resolution fails', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'test-model' }] }), {
        headers: { 'content-type': 'application/json' },
      }),
    );
    mockedLookup.mockResolvedValue([
      { address: '8.8.8.8', family: 4 },
      { address: '1.1.1.1', family: 4 },
    ] as never);
    const store = await makeStore();
    expect(await store.test(profileAt('https://provider.synthetic/v1'), 'synthetic-test-key'))
      .toEqual({ ok: true, modelId: 'test-model' });
    expect(fetchSpy).toHaveBeenCalledOnce();

    mockedLookup.mockRejectedValue(new Error('synthetic DNS failure'));
    await expect(store.test(profileAt('https://unresolvable.synthetic/v1'), 'synthetic-test-key'))
      .rejects.toThrow();
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('allows HTTP endpoints while checking every DNS result', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'test-model' }] }), {
        headers: { 'content-type': 'application/json' },
      }),
    );
    mockedLookup.mockResolvedValue([
      { address: '127.0.0.1', family: 4 },
      { address: '::1', family: 6 },
    ] as never);
    const store = await makeStore();
    expect(await store.test(profileAt('http://localhost/v1'), 'localhost-test-key'))
      .toEqual({ ok: true, modelId: 'test-model' });
    expect(mockedLookup).toHaveBeenCalledWith('localhost', { all: true, verbatim: true });
    expect(fetchSpy).toHaveBeenCalledOnce();

    fetchSpy.mockClear();
    mockedLookup.mockResolvedValue([
      { address: '127.0.0.1', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ] as never);
    await expect(store.test(profileAt('http://localhost/v1'), 'localhost-test-key')).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('applies the IPv6 policy, including mapped IPv4 private addresses', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'test-model' }] }), {
        headers: { 'content-type': 'application/json' },
      }),
    );
    const store = await makeStore();
    const blocked = [
      'https://[fe80::1]/v1',
      'https://[fd00:ec2::254]/v1',
    ];
    for (const baseUrl of blocked) {
      await expect(store.test(profileAt(baseUrl), 'ipv6-test-key')).rejects.toThrow();
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    expect(await store.test(profileAt('https://[2001:4860:4860::8888]/v1'), 'ipv6-test-key'))
      .toEqual({ ok: true, modelId: 'test-model' });
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('does not follow redirects or send a key to the redirect target', async () => {
    let firstAuthorization = '';
    let secondRequests = 0;
    const { baseUrl } = await startServer((request, response) => {
      if (request.url === '/v1/models') {
        firstAuthorization = request.headers.authorization ?? '';
        response.statusCode = 302;
        response.setHeader('location', '/second');
        response.end();
        return;
      }
      secondRequests += 1;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
    });
    const store = await makeStore();
    await expect(store.test(profileAt(baseUrl), 'redirect-test-key')).rejects.toThrow();
    expect(firstAuthorization).toBe('Bearer redirect-test-key');
    expect(secondRequests).toBe(0);
  });

  it('accepts large model lists and generated text without truncation', async () => {
    const content = '合成输出。'.repeat(150_000);
    const { baseUrl } = await startServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(request.url === '/v1/models'
        ? { data: [{ id: 'test-model', description: content }] }
        : { choices: [{ message: { content } }] }));
    });
    const store = await makeStore();
    const profile = profileAt(baseUrl);
    await store.save(profile, 'synthetic-test-key');
    await expect(store.test(profile)).resolves.toEqual({ ok: true, modelId: 'test-model' });
    await expect(store.generate(profile.id, [{ role: 'user', content: 'Continue.', blockIds: [] }]))
      .resolves.toEqual({ draft: content, finishReason: 'unknown' });
  });

  it('keeps internal config fields out of public profiles while passing generation settings to the client', async () => {
    const store = await makeStore();
    const profile = profileAt('https://provider.synthetic/v1');
    const stored = {
      ...profile,
      apiKey: 'synthetic-config-key',
      temperature: 0.6,
      topP: 0.7,
      frequencyPenalty: 0.2,
      presencePenalty: 0.3,
      reasoningEffort: 'low',
      verbosity: 'low',
    };
    await writeFile(store.file, JSON.stringify({ profiles: [stored] }), 'utf8');
    mockedLookup.mockResolvedValue([{ address: '203.0.113.10', family: 4 }]);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'Synthetic completion.' }, finish_reason: 'stop' }],
    })));

    await expect(store.list()).resolves.toEqual([{ ...profile, reasoningEffort: 'low' }]);
    await expect(store.getContextLimits(profile.id)).resolves.toEqual({ maxContext: profile.maxContext, maxOutput: profile.maxOutput });
    await expect(store.generate(profile.id, [{ role: 'user', content: 'Synthetic input.', blockIds: ['synthetic-block'] }]))
      .resolves.toEqual({ draft: 'Synthetic completion.', finishReason: 'stop' });
    const request = fetchSpy.mock.calls[0]?.[1];
    expect(JSON.parse(String(request?.body))).toEqual({
      model: profile.modelId,
      messages: [{ role: 'user', content: 'Synthetic input.' }],
      max_tokens: profile.maxOutput,
      temperature: 0.6,
      top_p: 0.7,
      frequency_penalty: 0.2,
      presence_penalty: 0.3,
      reasoning_effort: 'low',
      verbosity: 'low',
    });
    expect(new Headers(request?.headers).get('authorization')).toBe('Bearer synthetic-config-key');
    expect(String(request?.body)).not.toContain('synthetic-config-key');
  });

  it('keeps the chosen reasoning effort through list, save and generation', async () => {
    const store = await makeStore();
    const profile = profileAt('https://provider.synthetic/v1', { reasoningEffort: 'xhigh' });
    await expect(store.save(profile, 'synthetic-effort-key')).resolves.toEqual(profile);
    const listed = (await store.list()).find((item) => item.id === profile.id)!;
    expect(listed).toEqual(profile);
    await store.save({ ...listed, name: 'Renamed' });
    expect((await store.list()).find((item) => item.id === profile.id)?.reasoningEffort).toBe('xhigh');

    const { reasoningEffort: _removed, ...withoutEffort } = listed;
    await store.save(withoutEffort);
    expect((await store.list()).find((item) => item.id === profile.id)).not.toHaveProperty('reasoningEffort');
    await expect(store.save({ ...profile, reasoningEffort: 3 as unknown as string })).rejects.toThrow(ProviderInputError);
  });

  it('reads reasoning efforts from the model list without calling generation', async () => {
    const urls: string[] = [];
    const { baseUrl } = await startServer((request, response) => {
      urls.push(request.url ?? '');
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: [{
        id: 'test-model', reasoning: { supported_efforts: ['max', 'high', 'low', 'none', 7] },
      }] }));
    });
    const store = await makeStore();
    await expect(store.test(profileAt(baseUrl), 'synthetic-test-key'))
      .resolves.toEqual({ ok: true, modelId: 'test-model', reasoningEfforts: ['low', 'high', 'max'] });
    expect(urls).toEqual(['/v1/models']);
  });

  const probeEfforts = async (statusFor: (effort: string) => number) => {
    const bodies: Array<Record<string, unknown>> = [];
    const { baseUrl } = await startServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        bodies.push(body);
        response.statusCode = statusFor(String(body.reasoning_effort));
        response.end('{}');
      });
    });
    const store = await makeStore();
    return { result: await store.reasoningEfforts(profileAt(baseUrl), 'synthetic-test-key'), bodies };
  };

  it('probes generation for supported reasoning efforts when the model list has none', async () => {
    const { result, bodies } = await probeEfforts((effort) => ['low', 'medium', 'high'].includes(effort) ? 200 : 400);
    expect(result).toEqual({ reasoningEfforts: ['low', 'medium', 'high'] });
    expect(bodies.every((body) => Number(body.max_tokens) <= 16)).toBe(true);
  });

  it('reports no efforts when the service accepts an unknown value or rejects every level', async () => {
    expect((await probeEfforts(() => 200)).result.reasoningEfforts).toEqual([]);
    expect((await probeEfforts(() => 400)).result.reasoningEfforts).toEqual([]);
  });

  it('leaves efforts unknown on rate limits instead of hiding levels', async () => {
    const limited = await probeEfforts(() => 429);
    expect(limited.result).toEqual({});
    const partly = await probeEfforts((effort) => effort === 'high' ? 429 : ['low', 'medium'].includes(effort) ? 200 : 400);
    expect(partly.result.reasoningEfforts).toEqual(['low', 'medium', 'high']);
  });

  it('refuses to probe a blocked destination', async () => {
    const store = await makeStore();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(store.reasoningEfforts(profileAt('http://169.254.169.254/v1'), 'synthetic-test-key')).rejects.toThrow(ProviderInputError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('omits penalty fields when the profile does not set them', async () => {
    const store = await makeStore();
    const profile = profileAt('https://provider.synthetic/v1');
    await store.save(profile, 'synthetic-penalty-key');
    mockedLookup.mockResolvedValue([{ address: '203.0.113.10', family: 4 }]);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { content: 'Synthetic completion.' }, finish_reason: 'stop' }],
    })));

    await expect(store.generate(profile.id, [{ role: 'user', content: 'Synthetic input.', blockIds: [] }]))
      .resolves.toEqual({ draft: 'Synthetic completion.', finishReason: 'stop' });
    const body = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty('frequency_penalty');
    expect(body).not.toHaveProperty('presence_penalty');
    expect(body).toMatchObject({ temperature: 1, top_p: 1 });
  });

  it('preserves the typed generic failure for invalid persisted Provider config', async () => {
    const store = await makeStore();
    const content = JSON.stringify({ profiles: [{ ...profileAt('https://provider.synthetic/v1'), id: 'invalid id', apiKey: 'synthetic-untrusted-config-key' }] });
    await writeFile(store.file, content, 'utf8');

    for (const action of [() => store.list(), () => store.save(profileAt('https://provider.synthetic/v1'), 'synthetic-new-key')]) {
      const error = await action().catch((value: unknown) => value);
      expect(error).toBeInstanceOf(ProviderInputError);
      expect(error).toMatchObject({ statusCode: 400, message: '本机 Provider 配置无效。' });
    }
    expect(await readFile(store.file, 'utf8')).toBe(content);
  });

  it.each([401, 403, 429, 502])('filters HTTP %s Provider payloads without retries in test and generation', async (status) => {
    const store = await makeStore();
    const profile = profileAt('https://provider.synthetic/v1');
    await store.save(profile, 'synthetic-error-key');
    mockedLookup.mockResolvedValue([{ address: '203.0.113.10', family: 4 }]);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({
      error: { message: 'synthetic-untrusted-provider-payload' },
    }), { status }));
    const message = status === 401 || status === 403 ? 'Provider 拒绝了本机凭据。' : `Provider 返回 HTTP ${status}。`;

    for (const action of [
      () => store.test(profile),
      () => store.generate(profile.id, [{ role: 'user', content: 'Synthetic input.', blockIds: [] }]),
    ]) {
      const error = await action().catch((value: unknown) => value);
      expect(error).toBeInstanceOf(ProviderConnectionError);
      expect(error).toMatchObject({ statusCode: 502, message });
      expect(String(error)).not.toContain('synthetic-untrusted-provider-payload');
    }
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
