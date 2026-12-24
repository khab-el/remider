import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InputError, completeMissed, completeReminder, createReminder, dueNotifications, editReminder, getSettings, localDate, missedOccurrences, notificationText, openDatabase, resetDueRoutines, routineStatistics, saveCategory, saveSettings, scheduledNotification, toggleRoutineStep, uncheckReminder, validDate, verifyTelegramData } from './core.js';
import { createGroup, createInvite, deleteGroup, groupStats, joinGroup, leaveGroup, listGroups, requireMembership, saveProfile } from './groups.js';
import { RateLimiter } from './rate-limit.js';
import { deleteWish, fetchPreview, insertWish, listWishes, setWishBought, validateWish, wishImage } from './wishes.js';

const token = process.env.BOT_TOKEN;
const webAppUrl = process.env.WEB_APP_URL;
const demoMode = process.env.DEMO_MODE === '1';
const demoHost = process.env.DEMO_LISTEN_HOST || '127.0.0.1';
const listenHost = demoMode ? demoHost : process.env.LISTEN_HOST || '127.0.0.1';
const timeZone = process.env.TIME_ZONE || 'Europe/Moscow';
const notifyTime = process.env.NOTIFY_TIME || '09:00';
const defaults = { notifyTime, timeZone };
const ttsUrl = !demoMode && process.env.TTS_URL ? new URL(process.env.TTS_URL) : null;
const port = Number(process.env.PORT || 3000);
if (!demoMode && (!token || !webAppUrl)) throw new Error('Set BOT_TOKEN and WEB_APP_URL');
if (!demoMode && new URL(webAppUrl).protocol !== 'https:') throw new Error('WEB_APP_URL must use HTTPS');
if (demoMode && !['127.0.0.1', '0.0.0.0'].includes(demoHost)) throw new Error('Invalid DEMO_LISTEN_HOST');
if (!demoMode && !['127.0.0.1', '0.0.0.0'].includes(listenHost)) throw new Error('Invalid LISTEN_HOST');
if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(notifyTime)) throw new Error('Invalid NOTIFY_TIME');
if (ttsUrl && !['http:', 'https:'].includes(ttsUrl.protocol)) throw new Error('TTS_URL must use HTTP or HTTPS');
new Intl.DateTimeFormat('en', { timeZone });
const databasePath = demoMode ? './data/demo.sqlite' : process.env.DATABASE_PATH || './data/reminder.sqlite';
await mkdir(dirname(databasePath), { recursive: true });
const db = openDatabase(databasePath);
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const publicOrigin = demoMode ? null : new URL(webAppUrl).origin;
const userRateLimit = new RateLimiter(120, 60000, 10000);
const previewRateLimit = new RateLimiter(20, 60000, 10000);
const maxBodyBytes = 16384;

class PayloadTooLargeError extends InputError {}
class UnsupportedMediaTypeError extends InputError {}

async function telegram(method, body, signal) {
  const multipart = body instanceof FormData;
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', signal,
    ...(multipart ? { body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(`Telegram ${method}: ${result.description || response.status}`);
  return result.result;
}

const keyboard = { inline_keyboard: [[{ text: 'Открыть напоминания', web_app: { url: webAppUrl } }]] };
let botUsername;
async function getBotUsername() {
  if (!botUsername) {
    const bot = await telegram('getMe', {}, AbortSignal.timeout(10000));
    if (typeof bot.username !== 'string' || !/^[A-Za-z0-9_]{5,32}$/.test(bot.username)) throw new Error('Telegram did not return a valid bot username');
    botUsername = bot.username;
  }
  return botUsername;
}

async function pollBot() {
  let offset = 0;
  while (true) {
    try {
      const updates = await telegram('getUpdates', { offset, timeout: 30, allowed_updates: ['message'] });
      for (const update of updates) {
        const message = update.message;
        if (message?.chat?.type === 'private' && Number.isSafeInteger(message.from?.id) &&
            message.from.id > 0 && message.chat.id === message.from.id && /^\/start(?:@\w+)?(?:\s|$)/.test(message.text || '')) {
          saveProfile(db, message.from);
          let text = 'Привет! Здесь можно вести повторяющиеся дела. Следующий срок считается от дня выполнения.';
          const parameter = message.text.trim().split(/\s+/)[1];
          if (parameter?.startsWith('g_')) {
            try {
              const group = joinGroup(db, parameter.slice(2), message.from.id);
              text = group.joined ? `Вы вступили в группу «${group.name}». Откройте приложение и выберите её.` :
                `Вы уже состоите в группе «${group.name}».`;
            } catch (error) {
              if (!(error instanceof InputError)) throw error;
              text = error.message;
            }
          }
          await telegram('sendMessage', {
            chat_id: message.chat.id,
            text,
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

async function synthesizeNotification(text) {
  const response = await fetch(ttsUrl, {
    method: 'POST',
    headers: { 'content-type': 'text/plain; charset=utf-8' },
    body: text.replace(/:?\n+(?:- )?/g, '. '),
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok || response.headers.get('content-type') !== 'audio/ogg') {
    await response.body?.cancel();
    throw new Error(`TTS returned HTTP ${response.status} instead of Ogg audio`);
  }
  const audio = Buffer.from(await response.arrayBuffer());
  if (audio.subarray(0, 4).toString() !== 'OggS') {
    throw new Error('TTS returned invalid Ogg audio');
  }
  return new Blob([audio], { type: 'audio/ogg' });
}

function pendingNotification({ id, recipient_id: recipientId }) {
  const current = db.prepare(`SELECT r.*, s.notify_time, s.time_zone, s.notify_format FROM reminders r
    LEFT JOIN user_settings s ON s.user_id = ? WHERE r.id = ?`).get(recipientId, id);
  if (!current || (current.user_id > 0 && current.user_id !== recipientId)) return null;
  if (current.user_id < 0) {
    const member = db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?').get(-current.user_id, recipientId);
    if (!member) return null;
    current.notified_date = db.prepare(`SELECT notified_date FROM group_notifications
      WHERE reminder_id = ? AND user_id = ? AND cycle = ?`)
      .get(current.id, recipientId, current.notification_cycle)?.notified_date ?? null;
  }
  const reminder = scheduledNotification(current, new Date(), defaults);
  if (!reminder) return null;
  const sharedGroup = reminder.user_id < 0
    ? db.prepare('SELECT name FROM shared_groups WHERE id = ?').get(-reminder.user_id)?.name
    : null;
  return { ...reminder, recipient_id: recipientId, overdue: reminder.due_date < reminder.today, sharedGroup };
}

function pendingNotifications(candidates) {
  const reminders = candidates.map(pendingNotification).filter(Boolean);
  return { reminders, text: notificationText(reminders) };
}

function splitMessage(text, limit = 4096) {
  const parts = [];
  let part = '';
  for (const line of text.split('\n')) {
    const next = part ? `${part}\n${line}` : line;
    if (next.length <= limit) {
      part = next;
    } else {
      if (part) parts.push(part);
      part = line.slice(0, limit);
    }
  }
  if (part) parts.push(part);
  return parts;
}

function markNotified(reminder) {
  if (reminder.user_id > 0) {
    db.prepare('UPDATE reminders SET notified_date = ? WHERE id = ? AND due_date = ? AND version = ?')
      .run(reminder.today, reminder.id, reminder.due_date, reminder.version);
  } else {
    db.prepare(`INSERT INTO group_notifications (reminder_id, user_id, cycle, notified_date)
      SELECT id, ?, notification_cycle, ? FROM reminders
      WHERE id = ? AND user_id = ? AND due_date = ? AND version = ?
        AND EXISTS (SELECT 1 FROM group_members WHERE group_id = -reminders.user_id AND user_id = ?)
      ON CONFLICT(reminder_id, user_id, cycle) DO UPDATE SET notified_date = excluded.notified_date`)
      .run(reminder.recipient_id, reminder.today, reminder.id, reminder.user_id, reminder.due_date,
        reminder.version, reminder.recipient_id);
  }
}

async function sendRecipientNotifications(recipientId, candidates) {
  let pending = pendingNotifications(candidates);
  if (!pending.reminders.length) return;
  const voiceFormat = () => db.prepare('SELECT notify_format FROM user_settings WHERE user_id = ?').get(recipientId)?.notify_format === 'voice';
  let voice;
  if (ttsUrl && voiceFormat()) {
    const caption = pending.text;
    try {
      voice = await synthesizeNotification(caption);
    } catch (error) {
      console.error(`Notification for ${recipientId} synthesis failed; using text:`, error.message);
    }
    // Reminders, group membership, or the delivery preference can change during synthesis.
    pending = pendingNotifications(candidates);
    if (!pending.reminders.length) return;
    if (!voiceFormat() || pending.text !== caption) voice = undefined;
  }
  const messages = splitMessage(pending.text);
  if (voice) {
    const form = new FormData();
    form.set('chat_id', String(recipientId));
    form.set('voice', voice, 'reminder.ogg');
    if (pending.text.length <= 1024) {
      form.set('caption', pending.text);
      form.set('reply_markup', JSON.stringify(keyboard));
      messages.length = 0;
    }
    await telegram('sendVoice', form, AbortSignal.timeout(20000));
  }
  for (const text of messages) {
    await telegram('sendMessage', { chat_id: recipientId, text, reply_markup: keyboard });
  }
  for (const reminder of pending.reminders) markNotified(reminder);
}

let sending = false;
async function sendNotifications() {
  if (sending) return;
  sending = true;
  try {
    const recipients = Map.groupBy(dueNotifications(db, new Date(), defaults), candidate => candidate.recipient_id);
    for (const [recipientId, candidates] of recipients) {
      try {
        await sendRecipientNotifications(recipientId, candidates);
      } catch (error) {
        console.error(`Notifications for ${recipientId} failed:`, error);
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
  let user = { id: userId, first_name: 'Демо' };
  if (!demoMode) {
    try {
      userId = verifyTelegramData(req.headers['x-telegram-init-data'] || '', token);
      user = JSON.parse(new URLSearchParams(req.headers['x-telegram-init-data']).get('user'));
    } catch {
      return respond(res, 401, { error: 'Откройте приложение через Telegram' });
    }
  }
  const retryAfter = userRateLimit.retryAfter(userId);
  if (retryAfter) {
    res.setHeader('retry-after', String(retryAfter));
    return respond(res, 429, { error: 'Слишком много запросов. Попробуйте позже' });
  }
  saveProfile(db, user);
  const groupMatch = url.pathname.match(/^\/api\/groups(?:\/(\d+)(?:\/(invite|leave|stats))?)?$/);
  if (groupMatch) {
    const groupId = groupMatch[1] ? Number(groupMatch[1]) : null;
    try {
      if (req.method === 'POST' && groupId === null) {
        const id = createGroup(db, userId, (await readJson(req))?.name);
        return respond(res, 201, { id });
      }
      if (req.method === 'POST' && groupId && groupMatch[2] === 'invite') {
        requireMembership(db, groupId, userId);
        if (demoMode) throw new InputError('Приглашения доступны только в Telegram');
        let username;
        try {
          username = await getBotUsername();
        } catch (error) {
          console.error('Telegram getMe failed:', error);
          return respond(res, 503, { error: 'Не удалось получить данные бота из Telegram. Проверьте токен и подключение сервера к Telegram, затем повторите.' });
        }
        const invite = createInvite(db, groupId, userId);
        return respond(res, 201, { url: `https://t.me/${username}?start=g_${invite}` });
      }
      if (req.method === 'POST' && groupId && groupMatch[2] === 'leave') {
        leaveGroup(db, groupId, userId);
        return respond(res, 200, { ok: true });
      }
      if (req.method === 'DELETE' && groupId && !groupMatch[2]) {
        deleteGroup(db, groupId, userId);
        return respond(res, 200, { ok: true });
      }
      if (req.method === 'GET' && groupId && groupMatch[2] === 'stats') {
        return respond(res, 200, groupStats(db, groupId, userId));
      }
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return respond(res, inputErrorStatus(error), { error: error.message });
    }
    return respond(res, 404, { error: 'Not found' });
  }
  // Positive workspace IDs are personal; negative IDs identify shared groups.
  let scopeId = userId;
  const groupHeader = req.headers['x-group-id'];
  if (groupHeader !== undefined) {
    try {
      if (typeof groupHeader !== 'string' || !/^[1-9]\d*$/.test(groupHeader)) throw new InputError('Некорректная группа');
      const groupId = Number(groupHeader);
      requireMembership(db, groupId, userId);
      scopeId = -groupId;
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return respond(res, 403, { error: error.message });
    }
  }
  const settings = getSettings(db, userId, defaults);
  const today = localDate(new Date(), settings.timeZone);
  resetDueRoutines(db, scopeId, today);
  if (req.method === 'GET' && url.pathname === '/api/reminders') {
    const reminders = db.prepare(`SELECT id, title, group_name, interval_days, due_date, is_checked, version,
      kind, repeat_mode, weekdays, reminder_time, missed_policy, month_day, last_completion_id
      FROM reminders WHERE user_id = ? ORDER BY due_date, id`).all(scopeId);
    const steps = db.prepare(`SELECT s.id, s.reminder_id, s.title, s.is_checked FROM routine_steps s
      JOIN reminders r ON r.id = s.reminder_id WHERE r.user_id = ? ORDER BY s.position, s.id`).all(scopeId);
    const routineStats = new Map(routineStatistics(db, scopeId, today).map(({ id, week, streak }) => [id, { week, streak }]));
    for (const reminder of reminders) {
      reminder.weekdays = JSON.parse(reminder.weekdays);
      reminder.steps = steps.filter(step => step.reminder_id === reminder.id);
      if (reminder.kind === 'routine') reminder.stats = routineStats.get(reminder.id);
    }
    const categories = db.prepare('SELECT id, name, color FROM categories WHERE user_id = ? ORDER BY name').all(scopeId);
    const year = Number(today.slice(0, 4));
    const completions = db.prepare(`SELECT c.id, c.reminder_id, c.completed_date, c.scheduled_date, c.completed_by,
      p.display_name AS completed_by_name, r.title, r.group_name, r.kind FROM completions c
      JOIN reminders r ON r.id = c.reminder_id LEFT JOIN telegram_profiles p ON p.user_id = c.completed_by
      WHERE r.user_id = ? AND c.completed_date >= ? AND c.completed_date < ?
      ORDER BY c.completed_date DESC, c.id DESC`).all(scopeId, `${year}-01-01`, `${year + 1}-01-01`);
    const groups = listGroups(db, userId);
    const stats = scopeId < 0 ? groupStats(db, -scopeId, userId) : null;
    const missed = missedOccurrences(db, scopeId, today, `${year}-01-01`);
    return respond(res, 200, { reminders, completions, missed, categories, wishes: listWishes(db, scopeId), today, settings, groups, stats, userId, demo: demoMode, voiceAvailable: Boolean(ttsUrl) });
  }
  if (req.method === 'POST' && url.pathname === '/api/wishes') {
    try {
      const wish = validateWish(db, scopeId, await readJson(req));
      const retry = previewRateLimit.retryAfter(userId);
      if (retry) {
        res.setHeader('retry-after', String(retry));
        return respond(res, 429, { error: 'Слишком много ссылок подряд. Попробуйте через минуту' });
      }
      let preview = {};
      try {
        preview = await fetchPreview(wish.url);
      } catch (error) {
        console.error('Wish preview failed:', error.code || error.message);
      }
      return respond(res, 201, { id: insertWish(db, scopeId, wish, preview) });
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return respond(res, inputErrorStatus(error), { error: error.message });
    }
  }
  const wishMatch = url.pathname.match(/^\/api\/wishes\/(\d+)(?:\/(bought|image))?$/);
  if (wishMatch) {
    const wishId = Number(wishMatch[1]);
    if (req.method === 'GET' && wishMatch[2] === 'image') {
      const image = wishImage(db, scopeId, wishId);
      if (!image) return respond(res, 404, { error: 'Картинка не найдена' });
      res.writeHead(200, { 'content-type': image.image_type, 'content-length': image.image.length, 'cache-control': 'private, max-age=86400' });
      return res.end(image.image);
    }
    try {
      if (req.method === 'PUT' && wishMatch[2] === 'bought') {
        if (!setWishBought(db, scopeId, wishId, (await readJson(req))?.bought)) return respond(res, 404, { error: 'Хотелка не найдена' });
        return respond(res, 200, { ok: true });
      }
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return respond(res, inputErrorStatus(error), { error: error.message });
    }
    if (req.method === 'DELETE' && !wishMatch[2]) {
      if (!deleteWish(db, scopeId, wishId)) return respond(res, 404, { error: 'Хотелка не найдена' });
      return respond(res, 200, { ok: true });
    }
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
      const id = createReminder(db, scopeId, await readJson(req));
      return respond(res, 201, { id });
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return respond(res, inputErrorStatus(error), { error: error.message });
    }
  }
  const categoryMatch = url.pathname.match(/^\/api\/categories(?:\/(\d+))?$/);
  if (categoryMatch && ((req.method === 'POST' && !categoryMatch[1]) || (req.method === 'PUT' && categoryMatch[1]))) {
    try {
      saveCategory(db, scopeId, await readJson(req), categoryMatch[1] ? Number(categoryMatch[1]) : null);
      return respond(res, 200, { ok: true });
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return respond(res, inputErrorStatus(error), { error: error.message });
    }
  }
  const editMatch = url.pathname.match(/^\/api\/reminders\/(\d+)$/);
  if (req.method === 'PUT' && editMatch) {
    try {
      editReminder(db, scopeId, Number(editMatch[1]), await readJson(req));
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
      toggleRoutineStep(db, scopeId, Number(stepMatch[1]), Number(stepMatch[2]), body?.checked, body?.version, today,
        body?.startNextCycle ?? false, body?.dueDate, userId);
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
        ? completeReminder(db, scopeId, Number(completeMatch[1]), body.dueDate, today, body.version, body.startNextCycle ?? false, userId)
        : uncheckReminder(db, scopeId, Number(completeMatch[1]), body.dueDate, today, body.version);
      return respond(res, 200, { dueDate });
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return respond(res, inputErrorStatus(error), { error: error.message });
    }
  }
  const missedMatch = url.pathname.match(/^\/api\/reminders\/(\d+)\/missed$/);
  if (req.method === 'POST' && missedMatch) {
    try {
      const body = await readJson(req);
      const dueDate = completeMissed(db, scopeId, Number(missedMatch[1]), body?.scheduledDate, body?.completedDate, today, body?.version, userId);
      return respond(res, 200, { dueDate });
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      return respond(res, inputErrorStatus(error), { error: error.message });
    }
  }
  const deleteMatch = url.pathname.match(/^\/api\/reminders\/(\d+)$/);
  if (req.method === 'DELETE' && deleteMatch) {
    const result = db.prepare('DELETE FROM reminders WHERE id = ? AND user_id = ?').run(Number(deleteMatch[1]), scopeId);
    if (!result.changes) return respond(res, 404, { error: 'Напоминание не найдено' });
    return respond(res, 200, { ok: true });
  }
  return respond(res, 404, { error: 'Not found' });
}

const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('content-security-policy', "default-src 'self'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org");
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
