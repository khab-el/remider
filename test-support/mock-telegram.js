import { appendFileSync, readFileSync } from 'node:fs';

const originalFetch = globalThis.fetch;
let getMeFailures = Number(process.env.TELEGRAM_GETME_FAILURES || 0);
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith('https://api.telegram.org/')) return originalFetch(url, options);
  if (String(url).endsWith('/getUpdates')) {
    if (!process.env.TELEGRAM_UPDATES) return new Promise(() => {});
    await new Promise(resolve => setTimeout(resolve, 30));
    const offset = JSON.parse(options.body).offset;
    const updates = JSON.parse(readFileSync(process.env.TELEGRAM_UPDATES, 'utf8')).filter(update => update.update_id >= offset);
    return new Response(JSON.stringify({ ok: true, result: updates }), { status: 200 });
  }
  if (String(url).endsWith('/getMe') && getMeFailures > 0) {
    getMeFailures--;
    return new Response(JSON.stringify({ ok: false, description: 'Unavailable' }), { status: 503 });
  }
  if (String(url).endsWith('/getMe') && process.env.TELEGRAM_BOT_USERNAME) {
    return new Response(JSON.stringify({ ok: true, result: { username: process.env.TELEGRAM_BOT_USERNAME } }), { status: 200 });
  }
  let body;
  if (String(url).endsWith('/sendVoice')) {
    const request = new Request(url, options);
    const form = await request.formData();
    const voice = form.get('voice');
    body = {
      ...Object.fromEntries(form),
      reply_markup: JSON.parse(form.get('reply_markup')),
      voice: { name: voice.name, type: voice.type, contents: await voice.text() },
    };
  } else {
    body = JSON.parse(options.body);
  }
  appendFileSync(process.env.TELEGRAM_LOG, `${JSON.stringify({ url, body })}\n`);
  return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
};
