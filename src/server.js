import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { networkInterfaces } from 'node:os';
import { app } from './app.js';

// Load .env manually if present (zero extra dependency)
const envPath = resolve(process.cwd(), '.env');
if (existsSync(envPath)) {
  const lines = readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const val = m[2].replace(/^['"]|['"]$/g, '');
    if (!process.env[m[1]]) process.env[m[1]] = val;
  }
}

app.use('/*', serveStatic({ root: './public' }));
app.get('/', (c) => {
  const html = readFileSync(resolve(process.cwd(), 'public', 'index.html'), 'utf8');
  return c.html(html);
});

const port = Number(process.env.PORT || 3000);
serve({ fetch: app.fetch, port, hostname: '0.0.0.0' }, () => {
  console.log(`\n✦ Finora server running:`);
  console.log(`  Local:   http://localhost:${port}`);
  const nets = networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(`  Mobile:  http://${net.address}:${port}`);
      }
    }
  }
  console.log(`  AI LLM:  ${process.env.GEMINI_API_KEY ? 'Enabled (Gemini)' : 'Local quant engine (set GEMINI_API_KEY to enable LLM)'}\n`);
});
