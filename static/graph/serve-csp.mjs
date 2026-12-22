// Local test server: serves a build directory (default build-demo) with a strict CSP that approximates a Forge Custom UI
// iframe WITHOUT unsafe-inline. This is an EMULATION: Forge's real policy is not published in full, so a pass here is
// not proof of a pass in Forge. Usage: node serve-csp.mjs [dir] [port]
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
const dir = process.argv[2] ?? 'build-demo';
const port = Number(process.argv[3] ?? 4173);
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
createServer(async (req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  try {
    const file = join(dir, normalize(p === '/' ? 'index.html' : p).replace(/^(\.\.[/\\])+/, ''));
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream', 'content-security-policy': CSP });
    res.end(body);
  } catch { res.writeHead(404); res.end('not found'); }
}).listen(port, '127.0.0.1', () => console.log(`csp server on ${port}, serving ${dir}`));
