import { appendFileSync } from 'node:fs';

const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith('https://api.telegram.org/')) return originalFetch(url, options);
  if (String(url).endsWith('/getUpdates')) return new Promise(() => {});
  appendFileSync(process.env.TELEGRAM_LOG, `${JSON.stringify({ url, body: JSON.parse(options.body) })}\n`);
  return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
};
