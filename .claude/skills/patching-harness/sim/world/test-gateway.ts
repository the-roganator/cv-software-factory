/**
 * A gateway for the world's own tests, as the runner's is for a run (README.md, "Hosts"): an HTTP server on 127.0.0.1
 * that asks every request for the run's token and answers it from the world's host for the URL it names in `x-sim-url`,
 * or in the path form a client without headers uses. It drops the connection for a host that gives no answer
 * (`NoAnswer`) and refuses a host the world has no handler for with 599. The runner's gateway is the one a simulation
 * runs; this one lets the world's tests run the real code and the shims end to end without it.
 */
import { createServer, type Server } from 'node:http';
import { listenLocal } from '@software-factory/testing';
import { GATEWAY_PREFIX, REFUSED_STATUS, TOKEN_HEADER, URL_HEADER } from '../ports.ts';
import { NoAnswer, type World } from './world.ts';

export interface TestGateway {
  url: string;
  token: string;
  /** Every URL asked, in order. */
  asked: string[];
  close(): Promise<void>;
}

/** Starts a gateway for a world, and tells the world where it is. */
export async function testGateway(world: World, token = 'the-run-token'): Promise<TestGateway> {
  const asked: string[] = [];
  const server: Server = createServer(async (req, res) => {
    const path = req.url ?? '/';
    const prefix = `${GATEWAY_PREFIX}/${token}/`;
    let target = String(req.headers[URL_HEADER] ?? '');
    let allowed = req.headers[TOKEN_HEADER] === token;
    if (path.startsWith(`${GATEWAY_PREFIX}/`)) {
      allowed = path.startsWith(prefix);
      target = `https://${path.slice(prefix.length)}`;
    }
    if (!allowed || !target) {
      res.writeHead(403).end('the run token is missing\n');
      return;
    }
    asked.push(target);
    const handler = world.handlers().get(new URL(target).host);
    if (!handler) {
      res.writeHead(REFUSED_STATUS).end(`${new URL(target).host} is not a host the simulation answers\n`);
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers))
      if (typeof value === 'string' && name !== URL_HEADER && name !== TOKEN_HEADER && name !== 'host')
        headers.set(name, value);
    const method = req.method ?? 'GET';
    try {
      const answer = await handler(
        new Request(target, {
          method,
          headers,
          ...(method === 'GET' || method === 'HEAD' ? {} : { body: Buffer.concat(chunks) }),
        }),
      );
      const body = Buffer.from(await answer.arrayBuffer());
      const out = Object.fromEntries(answer.headers);
      delete out['content-encoding'];
      res.writeHead(answer.status, out);
      res.end(method === 'HEAD' ? undefined : body);
    } catch (error) {
      if (error instanceof NoAnswer) res.destroy();
      else res.writeHead(500).end(String(error));
    }
  });
  const { url } = await listenLocal(server);
  world.setGateway({ url, token });
  return {
    url,
    token,
    asked,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
