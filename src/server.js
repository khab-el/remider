import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError, completeReminder, createReminder, dueNotifications, editReminder, getSettings, localDate, openDatabase, resetDueRoutines, saveCategory, saveSettings, scheduledNotification, toggleRoutineStep, uncheckReminder, validDate, verifyTelegramData } from './core.js';
import { RateLimiter } from './rate-limit.js';

const token = process.env.BOT_TOKEN;
const webAppUrl = process.env.WEB_APP_URL;
const demoMode = process.env.DEMO_MODE === '1';
const demoHost = process.env.DEMO_LISTEN_HOST || '127.0.0.1';
const listenHost = demoMode ? demoHost : process.env.LISTEN_HOST || '127.0.0.1';
const timeZone = process.env.TIME_ZONE || 'Europe/Moscow';
const notifyTime = process.env.NOTIFY_TIME || '09:00';
const defaults = { notifyTime, timeZone };
const port = Number(process.env.PORT || 3000);
if (!demoMode && (!token || !webAppUrl)) throw new Error('Set BOT_TOKEN and WEB_APP_URL');
if (!demoMode && new URL(webAppUrl).protocol !== 'https:') throw new Error('WEB_APP_URL must use HTTPS');
if (demoMode && !['127.0.0.1', '0.0.0.0'].includes(demoHost)) throw new Error('Invalid DEMO_LISTEN_HOST');
if (!demoMode && !['127.0.0.1', '0.0.0.0'].includes(listenHost)) throw new Error('Invalid LISTEN_HOST');
if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(notifyTime)) throw new Error('Invalid NOTIFY_TIME');
new Intl.DateTimeFormat('en', { timeZone });
const databasePath = demoMode ? './data/demo.sqlite' : process.env.DATABASE_PATH || './data/reminder.sqlite';
await mkdir(dirname(databasePath), { recursive: true });
const db = openDatabase(databasePath);
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const publicOrigin = demoMode ? null : new URL(webAppUrl).origin;
const userRateLimit = new RateLimiter(120, 60000, 10000);
const maxBodyBytes = 16384;

class PayloadTooLargeError extends InputError {}
class UnsupportedMediaTypeError extends InputError {}

async function telegram(method, body) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(`Telegram ${method}: ${result.description || response.status}`);
  return result.result;
}

const keyboard = { inline_keyboard: [[{ text: 'Открыть напоминания', web_app: { url: webAppUrl } }]] };
async function pollBot() {
  let offset = 0;
  while (true) {
    try {
      const updates = await telegram('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] });
      for (const update of updates) {
        const message = update.message;
        if (message?.chat?.type === 'private' && /^\/start(?:@\w+)?(?:\s|$)/.test(message.text || '')) {
          await telegram('sendMessage', {
            chat_id: message.chat.id,
            text: 'Привет! Здесь можно вести повторяющиеся дела. Следующий срок считается от дня выполнения.',
            reply_markup: keyboard,
          });
        }
        offset = update.update_id + 1;
      }
    } catch (error) {
      console.error('Bot polling failed:', error);
      await new Promise(resolve => setTimeout(resolve, 5000));
    }
  }
}

let sending = false;
async function sendNotifications() {
  if (sending) return;
  sending = true;
  try {
    const reminders = dueNotifications(db, new Date(), defaults);
    for (const candidate of reminders) {
      try {
        const current = db.prepare(`SELECT r.*, s.notify_time, s.time_zone FROM reminders r
          LEFT JOIN user_settings s ON s.user_id = r.user_id WHERE r.id = ?`).get(candidate.id);
        const reminder = current && scheduledNotification(current, new Date(), defaults);
        if (!reminder) continue;
        await telegram('sendMessage', {
          chat_id: reminder.user_id,
          text: `${reminder.due_date < reminder.today ? 'Просрочено' : 'Сегодня'}: ${reminder.title}${reminder.group_name ? `\nГруппа: ${reminder.group_name}` : ''}`,
          reply_markup: keyboard,
        });
        db.prepare('UPDATE reminders SET notified_date = ? WHERE id = ? AND due_date = ? AND version = ?')
          .run(reminder.today, reminder.id, reminder.due_date, reminder.version);
      } catch (error) {
        console.error(`Notification ${candidate.id} failed:`, error);
      }
    }
  } finally {
    sending = false;
  }
}

function respond(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    req.resume();
    throw new UnsupportedMediaTypeError('Используйте application/json');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBodyBytes) {
      req.resume();
      throw new PayloadTooLargeError('Слишком большой запрос');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) throw new InputError('Некорректный запрос');
    throw error;
  }
}

function inputErrorStatus(error) {
  if (error instanceof PayloadTooLargeError) return 413;
  if (error instanceof UnsupportedMediaTypeError) return 415;
  return 400;
}

async function handle(req, res) {
  if (demoMode) {
    const host = req.headers.host || '';
    if (!/^(localhost|127\.0\.0\.1)(:\d{1,5})?$/i.test(host) ||
        (req.headers.origin && req.headers.origin !== `http://${host}`) ||
        (req.method !== 'GET' && req.headers.origin !== `http://${host}`)) {
      return respond(res, 403, { error: 'Деморежим доступен только локально' });
    }
  }
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/api/')) {
    const files = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'],
      '/day-list.js': ['day-list.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
    const file = files[url.pathname];
    if (req.method !== 'GET' || !file) return respond(res, 404, { error: 'Not found' });
    let content = await readFile(join(publicDir, file[0]));
    if (demoMode && file[0] === 'index.html') {
      content = content.toString().replace('  <script src="https://telegram.org/js/telegram-web-app.js"></script>\n', '');
    }
    res.writeHead(200, { 'content-type': `${file[1]}; charset=utf-8`, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
    return res.end(content);
  }
  if (!demoMode && req.headers.origin && req.headers.origin !== publicOrigin) {
    return respond(res, 403, { error: 'Недопустимый источник запроса' });
  }
  let userId = 1;
  if (!demoMode) {
    try {
      userId = verifyTelegramData(req.headers['x-telegram-init-data'] || '', token);
    } catch {
      return respond(res, 401, { error: 'Откройте приложение через Telegram' });
    }
  }
  const retryAfter = userRateLimit.retryAfter(userId);
  if (retryAfter) {
    res.setHeader('retry-after', String(retryAfter));
    return respond(res, 429, { error: 'Слишком много запросов. Попробуйте позже' });
  }
  const settings = getSettings(db, userId, defaults);
  const today = localDate(new Date(), settings.timeZone);
  resetDueRoutines(db, userId, today);
  if (req.method === 'GET' && url.pathname === '/api/reminders') {
    const reminders = db.prepare(`SELECT id, title, group_name, interval_days, due_date, is_checked, version,
      kind, repeat_mode, weekdays, reminder_time, missed_policy, last_completion_id
      FROM reminders WHERE user_id = ? ORDER BY due_date, id`).all(userId);
    const steps = db.prepare(`SELECT s.id, s.reminder_id, s.title, s.is_checked FROM routine_steps s
      JOIN reminders r ON r.id = s.reminder_id WHERE r.user_id = ? ORDER BY s.position, s.id`).all(userId);
    for (const reminder of reminders) {
      reminder.weekdays = JSON.parse(reminder.weekdays);
      reminder.steps = steps.filter(step => step.reminder_id === reminder.id);
    }
    const categories = db.prepare('SELECT id, name, color FROM categories WHERE user_id = ? ORDER BY name').all(userId);
    const completions = db.prepare(`SELECT c.id, c.reminder_id, c.completed_date, c.scheduled_date, r.title, r.group_name, r.kind FROM completions c
      JOIN reminders r ON r.id = c.reminder_id WHERE r.user_id = ? ORDER BY c.completed_date DESC`).all(userId);
    return respond(res, 200, { reminders, completions, categories, today, settings, demo: demoMode });
  }
  if (req.method === 'PUT' && url.pathname === '/api/settings') {
    try {
      saveSettings(db, userId, await readJson(req));
      return respond(res, 200, getSettings(db, userId, defaults));
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return respond(res, inputErrorStatus(error), { error: error.message });
    }
  }
  if (req.method === 'POST' && url.pathname === '/api/reminders') {
    try {
      const id = createReminder(db, userId, await readJson(req));
      return respond(res, 201, { id });
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return respond(res, inputErrorStatus(error), { error: error.message });
    }
  }
  const categoryMatch = url.pathname.match(/^\/api\/categories(?:\/(\d+))?$/);
  if (categoryMatch && ((req.method === 'POST' && !categoryMatch[1]) || (req.method === 'PUT' && categoryMatch[1]))) {
    try {
      saveCategory(db, userId, await readJson(req), categoryMatch[1] ? Number(categoryMatch[1]) : null);
      return respond(res, 200, { ok: true });
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return respond(res, inputErrorStatus(error), { error: error.message });
    }
  }
  const editMatch = url.pathname.match(/^\/api\/reminders\/(\d+)$/);
  if (req.method === 'PUT' && editMatch) {
    try {
      editReminder(db, userId, Number(editMatch[1]), await readJson(req));
      return respond(res, 200, { ok: true });
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return respond(res, inputErrorStatus(error), { error: error.message });
    }
  }
  const stepMatch = url.pathname.match(/^\/api\/routines\/(\d+)\/steps\/(\d+)$/);
  if (req.method === 'POST' && stepMatch) {
    try {
      const body = await readJson(req);
      toggleRoutineStep(db, userId, Number(stepMatch[1]), Number(stepMatch[2]), body?.checked, body?.version, today,
        body?.startNextCycle ?? false, body?.dueDate);
      return respond(res, 200, { ok: true });
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return respond(res, inputErrorStatus(error), { error: error.message });
    }
  }
  const completeMatch = url.pathname.match(/^\/api\/reminders\/(\d+)\/(complete|uncheck)$/);
  if (req.method === 'POST' && completeMatch) {
    try {
      const body = await readJson(req);
      if (!validDate(body?.dueDate)) throw new InputError('Некорректная дата');
      if (!Number.isSafeInteger(body.version) || body.version < 0) throw new InputError('Некорректная версия напоминания');
      const dueDate = completeMatch[2] === 'complete'
        ? completeReminder(db, userId, Number(completeMatch[1]), body.dueDate, today, body.version, body.startNextCycle ?? false)
        : uncheckReminder(db, userId, Number(completeMatch[1]), body.dueDate, today, body.version);
      return respond(res, 200, { dueDate });
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return respond(res, inputErrorStatus(error), { error: error.message });
    }
  }
  const deleteMatch = url.pathname.match(/^\/api\/reminders\/(\d+)$/);
  if (req.method === 'DELETE' && deleteMatch) {
    const result = db.prepare('DELETE FROM reminders WHERE id = ? AND user_id = ?').run(Number(deleteMatch[1]), userId);
    if (!result.changes) return respond(res, 404, { error: 'Напоминание не найдено' });
    return respond(res, 200, { ok: true });
  }
  return respond(res, 404, { error: 'Not found' });
}

const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('content-security-policy', "default-src 'self'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org");
  handle(req, res).catch(error => {
    console.error('Request failed:', error);
    if (!res.headersSent) respond(res, 500, { error: 'Ошибка сервера' });
    else res.destroy();
  });
});
server.headersTimeout = 10000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 5000;
server.listen(port, listenHost, () => console.log(`Listening on ${server.address().port}`));

if (!demoMode) {
  void pollBot();
  void sendNotifications();
  setInterval(() => { void sendNotifications(); }, 60000);
}
