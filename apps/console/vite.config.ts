/**
 * Builds the console's browser code: `web/` in, `dist/` out. The Node server serves `dist/` by its manifest.
 *
 * In development (`pnpm dev`), Vite serves the page with hot reloading on :5173 and passes events, artifacts
 * and the health and version endpoints to the Node server on :5174. With ADMIN_URL set, it passes `/admin/` to an admin
 * service there too, as Traefik does in the cluster, so the page can sign in: start `factory admin` with ADMIN_ORIGIN
 * http://localhost:5173. The cluster's ingress has :8443.
 */
import prefresh from '@prefresh/vite';
import { defineConfig, type Plugin, type ProxyOptions } from 'vite';

/**
 * Development only: Vite injects styles as <style> elements and Fast Refresh runs an inline script,
 * which the production policy refuses. The tests run against the production build and its policy.
 */
const DEVELOPMENT_POLICY = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self'",
  "connect-src 'self' ws:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const SERVER = `http://localhost:${process.env.SERVER_PORT ?? 5174}`;

/** An admin service on the host, if one is running: the page finds none otherwise, and offers no sign-in. */
const ADMIN = process.env.ADMIN_URL;

/**
 * To the console's server without `Cookie`, as Traefik's `console-no-cookies` does in the cluster: the session cookie's
 * path is `/`, so the browser sends it to Vite with every request, and the console's server never holds a session.
 */
const WITHOUT_COOKIES: ProxyOptions = {
  target: SERVER,
  configure: (proxy) => proxy.on('proxyReq', (request) => request.removeHeader('cookie')),
};

/**
 * The first read of the events (web/src/first-read.ts) runs from a script element of its own, ahead of the entry's:
 * a module runs once its own files have arrived, so the read begins while the entry's are still on their way, and the
 * entry, which imports the same file, finds it begun.
 */
const FIRST_READ = 'first-read';
const firstRead = (): Plugin => ({
  name: 'console:first-read',
  apply: 'build',
  transformIndexHtml: {
    order: 'post',
    handler(html) {
      // Vite has the entry import the file and the page preload it; the page runs it instead, just before the entry.
      const preload = new RegExp(
        `^ *<link rel="modulepreload" crossorigin href="(/assets/${FIRST_READ}-[^"]+)">\\n`,
        'm',
      );
      const entry = /^ *<script type="module" crossorigin src="\/assets\/index-[^"]+"><\/script>$/m;
      const file = preload.exec(html)?.[1];
      if (!file || !entry.test(html))
        throw new Error(`The build made no ${FIRST_READ} file for the page to run first.`);
      return html
        .replace(preload, '')
        .replace(entry, (script) => `  <script type="module" crossorigin src="${file}"></script>\n${script}`);
    },
  },
});

export default defineConfig({
  root: 'web',
  plugins: [await prefresh(), firstRead()],
  // Preact's JSX, the automatic runtime that web/tsconfig.json checks: Fast Refresh's plugin otherwise assumes `h`.
  oxc: { jsx: { runtime: 'automatic', importSource: 'preact' } },
  // The code is written to React's API and runs on Preact's (ADR 0007), in half the JavaScript. web/tsconfig.json
  // points the type checker the same way.
  resolve: {
    alias: [
      { find: /^react$/, replacement: 'preact/compat' },
      { find: /^react-dom\/client$/, replacement: 'preact/compat/client' },
    ],
  },
  // The commit the build was made from, for the footer: the image passes it in; development says so.
  define: { __BUILD__: JSON.stringify(process.env.GIT_COMMIT ?? 'dev') },
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    manifest: true,
    // Every asset is a file of its own, never inlined as a data: URL, which the policy would refuse.
    assetsInlineLimit: 0,
    target: 'es2024',
    // Everything the first view loads in one chunk, the entry's. Left to itself, Rolldown splits the modules the entry
    // shares with the pages that load later into chunks of their own once there are more than a few such pages, and
    // the first view then waits on five files where one would do.
    // But for the first read, which is a file of its own so that it runs before the entry's has arrived.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: FIRST_READ, test: /\/first-read\.ts$/, priority: 1 },
            { name: 'index', tags: ['$initial'] },
          ],
        },
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    headers: { 'content-security-policy': DEVELOPMENT_POLICY },
    proxy: {
      ...Object.fromEntries(['/api', '/artifacts', '/health', '/version'].map((path) => [path, WITHOUT_COOKIES])),
      // The browser's Origin goes through as it is, which the service matches against its own ADMIN_ORIGIN.
      ...(ADMIN && { '/admin': ADMIN }),
    },
    // The design system's tokens and station live outside web/.
    fs: { allow: ['../../..'] },
  },
});
