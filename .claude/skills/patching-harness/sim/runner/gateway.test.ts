import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NO_ANSWER, REFUSED_STATUS, TOKEN_HEADER, URL_HEADER } from '../ports.ts';
import { Gateway, RefusingProxy, route } from './gateway.ts';

/** What each fake was asked, as it arrived. */
const seen: { url: string; method: string; body: string; headers: Record<string, string> }[] = [];
const echo = async (request: Request) => {
  const body = await request.text();
  seen.push({ url: request.url, method: request.method, body, headers: Object.fromEntries(request.headers) });
  return new Response(JSON.stringify({ url: request.url, method: request.method, body }), {
    status: 201,
    headers: { 'content-type': 'application/json', 'x-fake': 'yes' },
  });
};

/** A host that gives no answer at all, as the world's faults throw for one. */
const silent = async (): Promise<Response> => {
  const error = new Error('api.github.com gives no answer');
  error.name = NO_ANSWER;
  throw error;
};

const gateway = new Gateway({
  handlers: new Map([
    ['registry.npmjs.org', echo],
    ['api.github.com', silent],
  ]),
});
const proxy = new RefusingProxy();

beforeAll(async () => {
  await gateway.start();
  await proxy.start();
});
afterAll(async () => {
  await gateway.stop();
  await proxy.stop();
});

/** A raw request line to a server, and the status line and body it answers with. */
function raw(url: string, lines: string): Promise<string> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), hostname, () => socket.write(lines));
    let answer = '';
    socket.on('data', (chunk) => {
      answer += chunk.toString();
    });
    socket.on('end', () => resolve(answer));
    socket.on('close', () => resolve(answer));
    socket.on('error', reject);
  });
}

describe('the gateway', () => {
  it('listens on 127.0.0.1 alone', () => {
    expect(gateway.address.address).toBe('127.0.0.1');
    expect(gateway.url).toBe(`http://127.0.0.1:${gateway.address.port}`);
    expect(proxy.address.address).toBe('127.0.0.1');
  });

  it('keeps an idle connection open for its client, past the time a server closes one after', async () => {
    const { hostname, port } = new URL(gateway.url);
    const ask = `GET /_sim/${gateway.token}/registry.npmjs.org/again HTTP/1.1\r\nhost: x\r\n\r\n`;
    const socket = connect(Number(port), hostname);
    let said = '';
    let closed = false;
    socket.on('data', (chunk) => {
      said += chunk.toString();
    });
    socket.on('close', () => {
      closed = true;
    });
    const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    socket.write(ask);
    await wait(7_000);
    expect(closed).toBe(false);
    socket.write(ask);
    await wait(500);
    socket.destroy();
    expect(said.match(/HTTP\/1\.1 201/g)).toHaveLength(2);
    // What the fake was asked is the other tests' to read afresh.
    seen.splice(0);
  }, 15_000);

  it('refuses a request without the token, or with another', async () => {
    const without = await fetch(`${gateway.url}/`, { headers: { [URL_HEADER]: 'https://registry.npmjs.org/x' } });
    expect(without.status).toBe(403);
    expect(await without.text()).toContain('no token');
    const wrong = await fetch(`${gateway.url}/`, {
      headers: { [URL_HEADER]: 'https://registry.npmjs.org/x', [TOKEN_HEADER]: 'f'.repeat(64) },
    });
    expect(wrong.status).toBe(403);
    const path = await fetch(`${gateway.url}/_sim/${'0'.repeat(64)}/registry.npmjs.org/x`);
    expect(path.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('hands a request in the header form to the fake for its host, as it was sent', async () => {
    const response = await fetch(`${gateway.url}/anything`, {
      method: 'POST',
      body: 'the body',
      headers: {
        [URL_HEADER]: 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk?x=1',
        [TOKEN_HEADER]: gateway.token,
        authorization: 'Bearer abc',
      },
    });
    expect(response.status).toBe(201);
    expect(response.headers.get('x-fake')).toBe('yes');
    expect(await response.json()).toEqual({
      url: 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk?x=1',
      method: 'POST',
      body: 'the body',
    });
    const last = seen.at(-1);
    expect(last?.headers.authorization).toBe('Bearer abc');
    expect(last?.headers[TOKEN_HEADER]).toBeUndefined();
    expect(last?.headers[URL_HEADER]).toBeUndefined();
  });

  it('hands a request in the path form to the fake, as https to its host, its query kept', async () => {
    const response = await fetch(`${gateway.url}/_sim/${gateway.token}/registry.npmjs.org/@scope%2fname?write=true`);
    expect(response.status).toBe(201);
    expect(((await response.json()) as { url: string }).url).toBe(
      'https://registry.npmjs.org/@scope%2fname?write=true',
    );
  });

  it('refuses a host no fake stands for, naming it', async () => {
    const response = await fetch(`${gateway.url}/`, {
      headers: { [URL_HEADER]: 'https://example.com/x', [TOKEN_HEADER]: gateway.token },
    });
    expect(response.status).toBe(REFUSED_STATUS);
    expect(await response.text()).toContain('example.com');
  });

  it('refuses a request in neither form, naming the host it asked for', async () => {
    const answer = await raw(gateway.url, 'GET http://example.org/x HTTP/1.1\r\nHost: example.org\r\n\r\n');
    expect(answer).toMatch(new RegExp(`^HTTP/1.1 ${REFUSED_STATUS}`));
    expect(answer).toContain('example.org');
  });

  it('refuses a CONNECT, naming the host, and makes no tunnel', async () => {
    const answer = await raw(gateway.url, 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
    expect(answer).toMatch(new RegExp(`^HTTP/1.1 ${REFUSED_STATUS}`));
    expect(answer).toContain('example.com:443');
  });

  it('drops the connection for a host that gives no answer, through the server and in process', async () => {
    const through = fetch(`${gateway.url}/`, {
      headers: { [URL_HEADER]: 'https://api.github.com/repos/k3d-io/k3d/releases', [TOKEN_HEADER]: gateway.token },
    });
    await expect(through).rejects.toThrow(TypeError);
    const said = await raw(
      gateway.url,
      `GET /_sim/${gateway.token}/api.github.com/repos/k3d-io/k3d/releases HTTP/1.1\r\nhost: x\r\n\r\n`,
    );
    expect(said).toBe('');
    await expect(gateway.fetch('https://api.github.com/repos/k3d-io/k3d/releases')).rejects.toThrow('fetch failed');
  });

  it('routes in process, with no token, and refuses there too', async () => {
    expect((await gateway.fetch('https://registry.npmjs.org/y')).status).toBe(201);
    const refused = await gateway.fetch('https://ghcr.io/v2/');
    expect(refused.status).toBe(REFUSED_STATUS);
    expect(await refused.text()).toContain('ghcr.io');
  });

  it('routes by host and port first, then by host, and names a fake that throws', async () => {
    const handlers = new Map([
      ['localhost:5000', async () => new Response('port')],
      ['localhost', async () => new Response('host')],
      [
        'broken.example',
        async () => {
          throw new Error('fault in the fake');
        },
      ],
    ]);
    expect(await (await route(handlers, new Request('http://localhost:5000/'))).text()).toBe('port');
    expect(await (await route(handlers, new Request('http://LOCALHOST:6000/'))).text()).toBe('host');
    const broken = await route(handlers, new Request('https://broken.example/'));
    expect(broken.status).toBe(500);
    expect(await broken.text()).toContain('fault in the fake');
  });
});

describe('the refusing proxy', () => {
  it('refuses a proxied request, naming the host', async () => {
    const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const { port } = new URL(proxy.url);
      const request = httpRequest(
        { host: '127.0.0.1', port, path: 'http://example.net/x', headers: { host: 'example.net' } },
        (response) => {
          let body = '';
          response.on('data', (chunk) => {
            body += chunk;
          });
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
        },
      );
      request.on('error', reject);
      request.end();
    });
    expect(answer.status).toBe(REFUSED_STATUS);
    expect(answer.body).toContain('example.net');
  });

  it('refuses a CONNECT, naming the host', async () => {
    const answer = await raw(proxy.url, 'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n');
    expect(answer).toMatch(new RegExp(`^HTTP/1.1 ${REFUSED_STATUS}`));
    expect(answer).toContain('example.com:443');
  });
});
