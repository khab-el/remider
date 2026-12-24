import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { addDays, createReminder, localDate, openDatabase, saveSettings } from '../src/core.js';
import { createGroup, createInvite, joinGroup, saveProfile } from '../src/groups.js';

function auth(userId) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId }) });
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update('test-token').digest();
  params.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return params.toString();
}

test('shared group joins through the bot, isolates members, and notifies each participant', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'reminder-groups-test-'));
  const database = join(dir, 'db.sqlite');
  const telegramLog = join(dir, 'telegram.log');
  const updates = join(dir, 'updates.json');
  await writeFile(updates, '[]');
  const today = localDate(new Date(), 'UTC');
  const db = openDatabase(database);
  saveProfile(db, { id: 201, first_name: 'Аня' });
  saveProfile(db, { id: 202, first_name: 'Борис' });
  const group = createGroup(db, 201, 'Семья');
  joinGroup(db, createInvite(db, group, 201), 202);
  const id = createReminder(db, -group, { title: 'Корм', intervalDays: 5, dueDate: today });
  const fallbackId = createReminder(db, 204, { title: 'Запасной текст', intervalDays: 5, dueDate: today });
  for (const userId of [202, 204]) saveSettings(db, userId, { notifyTime: '00:00', timeZone: 'UTC', notifyFormat: 'voice' });
  const year = Number(today.slice(0, 4));
  const insertCompletion = db.prepare('INSERT INTO completions (reminder_id, completed_date, completed_by) VALUES (?, ?, ?)');
  insertCompletion.run(id, `${year - 1}-12-31`, 202);
  insertCompletion.run(id, `${year + 1}-01-01`, 202);
  db.close();
  const synthesisRequests = [];
  const tts = createServer(async (req, res) => {
    let text = '';
    req.setEncoding('utf8');
    for await (const chunk of req) text += chunk;
    synthesisRequests.push({ path: req.url, text });
    if (text.includes('Запасной текст')) {
      res.writeHead(503).end();
    } else {
      res.writeHead(200, { 'content-type': 'audio/ogg' }).end('OggS fixture');
    }
  });
  await new Promise(resolve => tts.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => tts.close(resolve)));
  const child = spawn(process.execPath, ['--import', './test-support/mock-telegram.js', 'src/server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, BOT_TOKEN: 'test-token', WEB_APP_URL: 'https://example.com', DATABASE_PATH: database,
      TELEGRAM_LOG: telegramLog, TELEGRAM_UPDATES: updates, TELEGRAM_BOT_USERNAME: 'example_bot', TELEGRAM_GETME_FAILURES: '1',
      TIME_ZONE: 'UTC', NOTIFY_TIME: '00:00', PORT: '0', TTS_URL: `http://127.0.0.1:${tts.address().port}/synthesize` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise(resolve => child.once('exit', resolve));
    }
    await rm(dir, { recursive: true, force: true });
  });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server did not start: ${errors}`)), 5000);
    child.stdout.on('data', chunk => {
      const match = String(chunk).match(/Listening on (\d+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Server exited ${code}: ${errors}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const request = (path, userId, options = {}, scope = null) => fetch(base + path, {
    ...options, headers: { 'x-telegram-init-data': auth(userId), 'content-type': 'application/json',
      ...(scope === null ? {} : { 'x-group-id': String(scope) }) },
  });
  async function waitFor(predicate) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    throw new Error(`Timed out: ${errors}`);
  }
  await waitFor(async () => {
    try { return (await readFile(telegramLog, 'utf8')).trim().split('\n').length >= 3; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  });
  const sent = (await readFile(telegramLog, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(sent.map(message => [Number(message.body.chat_id), message.url.split('/').at(-1)]).sort((a, b) => a[0] - b[0]),
    [[201, 'sendMessage'], [202, 'sendVoice'], [204, 'sendMessage']]);
  const text = sent.find(message => message.body.chat_id === 201).body;
  const voice = sent.find(message => message.body.chat_id === '202').body;
  assert.equal(voice.caption.replaceAll('\r\n', '\n'), text.text);
  assert.match(text.text, /^На сегодня дело из общей группы «Семья»:\n- Корм$/);
  assert.deepEqual(voice.reply_markup, text.reply_markup);
  assert.deepEqual(voice.voice, { name: 'reminder.ogg', type: 'audio/ogg', contents: 'OggS fixture' });
  assert.match(sent.find(message => message.body.chat_id === 204).body.text, /Запасной текст/);
  assert.deepEqual(synthesisRequests.sort((a, b) => a.text.localeCompare(b.text)), [
    { path: '/synthesize', text: 'На сегодня дело из общей группы «Семья». Корм' },
    { path: '/synthesize', text: 'На сегодня личное дело. Запасной текст' },
  ]);
  const deliveries = new DatabaseSync(database, { readOnly: true });
  try {
    const personal = deliveries.prepare('SELECT notified_date FROM reminders WHERE id = ?');
    const shared = deliveries.prepare('SELECT user_id, notified_date FROM group_notifications WHERE reminder_id = ? ORDER BY user_id');
    await waitFor(() => personal.get(fallbackId).notified_date === today &&
      shared.all(id).filter(row => row.notified_date === today).length === 2);
  } finally {
    deliveries.close();
  }
  assert.deepEqual((await (await request('/api/reminders', 201)).json()).reminders, []);
  assert.equal((await request('/api/reminders', 203, {}, group)).status, 403);
  assert.equal((await request(`/api/reminders/${id}/complete`, 202, {
    method: 'POST', body: JSON.stringify({ dueDate: today, version: 0 }),
  })).status, 400);
  assert.equal((await request(`/api/reminders/${id}/complete`, 203, {
    method: 'POST', body: JSON.stringify({ dueDate: today, version: 0 }),
  }, group)).status, 403);
  assert.equal((await request(`/api/reminders/${id}/complete`, 202, {
    method: 'POST', body: JSON.stringify({ dueDate: today, version: 0 }),
  }, group)).status, 200);
  const shared = await (await request('/api/reminders', 201, {}, group)).json();
  assert.equal(shared.voiceAvailable, true);
  const memberSettings = await (await request('/api/reminders', 202, {}, group)).json();
  assert.equal(memberSettings.settings.notifyFormat, 'voice');
  assert.equal(shared.reminders[0].is_checked, 1);
  assert.equal(shared.completions[0].completed_by, 202);
  assert.equal(shared.completions.length, 1);
  assert.equal(shared.stats.total, 3);
  assert.equal(shared.stats.members.find(member => member.user_id === 202).completed, 3);
  assert.equal((await request(`/api/reminders/${id}/complete`, 201, {
    method: 'POST', body: JSON.stringify({ dueDate: today, version: 0 }),
  }, group)).status, 400);
  assert.equal((await request(`/api/reminders/${id}`, 203, { method: 'DELETE' }, group)).status, 403);
  assert.equal((await request(`/api/groups/${group}`, 202, { method: 'DELETE' })).status, 400);
  const failedInvite = await request(`/api/groups/${group}/invite`, 202, { method: 'POST' });
  assert.equal(failedInvite.status, 503);
  assert.match((await failedInvite.json()).error, /Не удалось получить данные бота/);
  const inviteResponse = await request(`/api/groups/${group}/invite`, 202, { method: 'POST' });
  assert.equal(inviteResponse.status, 201);
  const inviteUrl = new URL((await inviteResponse.json()).url);
  assert.equal(inviteUrl.hostname, 't.me');
  const start = inviteUrl.searchParams.get('start');
  await writeFile(`${updates}.new`, JSON.stringify([{ update_id: 1, message: {
    from: { id: 203, first_name: 'Вера' }, chat: { id: 203, type: 'private' }, text: `/start ${start}`,
  } }]));
  await rename(`${updates}.new`, updates);
  await waitFor(async () => (await request('/api/reminders', 203, {}, group)).status === 200);
  const third = await (await request('/api/reminders', 203, {}, group)).json();
  assert.equal(third.reminders[0].title, 'Корм');
  assert.ok(third.stats.members.some(member => member.name === 'Вера'));
  assert.equal((await request(`/api/groups/${group}/leave`, 203, { method: 'POST' })).status, 200);
  assert.equal((await request('/api/reminders', 203, {}, group)).status, 403);
  const created = await request('/api/reminders', 201, {
    method: 'POST', body: JSON.stringify({ title: 'Один раз', repeatMode: 'once', dueDate: today }),
  }, group);
  assert.equal(created.status, 201);
  const once = (await created.json()).id;
  assert.equal((await request(`/api/reminders/${once}/complete`, 202, {
    method: 'POST', body: JSON.stringify({ dueDate: today, version: 0 }),
  }, group)).status, 200);
  const completed = await (await request('/api/reminders', 201, {}, group)).json();
  assert.equal(completed.completions.find(item => item.reminder_id === once).completed_by, 202);
  assert.equal((await request(`/api/reminders/${once}/complete`, 201, {
    method: 'POST', body: JSON.stringify({ dueDate: today, version: 1, startNextCycle: true }),
  }, group)).status, 400);
  assert.equal((await request(`/api/reminders/${once}/uncheck`, 201, {
    method: 'POST', body: JSON.stringify({ dueDate: today, version: 1 }),
  }, group)).status, 200);
  const restored = await (await request('/api/reminders', 201, {}, group)).json();
  assert.equal(restored.reminders.find(item => item.id === once).is_checked, 0);
  assert.ok(!restored.completions.some(item => item.reminder_id === once));
});

test('HTTP API isolates users, completes reminders once, and sends due notifications', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'reminder-test-'));
  const database = join(dir, 'db.sqlite');
  const telegramLog = join(dir, 'telegram.log');
  const today = localDate(new Date(), 'UTC');
  const db = openDatabase(database);
  createReminder(db, 101, { title: 'На сегодня', intervalDays: 5, dueDate: today });
  const overdueId = createReminder(db, 103, { title: 'Просроченное дело', intervalDays: 5, dueDate: addDays(today, -2) });
  const secondDueId = createReminder(db, 103, { title: 'Ещё сегодня', intervalDays: 5, dueDate: today });
  saveSettings(db, 103, { notifyTime: '00:00', timeZone: 'UTC', notifyFormat: 'voice' });
  const alreadyNotifiedId = createReminder(db, 104, { title: 'Уже напомнили', intervalDays: 5, dueDate: addDays(today, -1) });
  createReminder(db, 105, { title: 'Будущее дело', intervalDays: 5, dueDate: addDays(today, 1) });
  const year = Number(today.slice(0, 4));
  const historyId = createReminder(db, 108, { title: 'История', intervalDays: 5, dueDate: addDays(today, 30) });
  const insertHistory = db.prepare('INSERT INTO completions (reminder_id, completed_date) VALUES (?, ?)');
  for (const date of [`${year - 1}-12-31`, `${year}-01-01`, `${year}-12-31`, `${year + 1}-01-01`]) insertHistory.run(historyId, date);
  db.prepare('UPDATE reminders SET notified_date = ? WHERE id = ?').run(addDays(today, -1), overdueId);
  db.prepare('UPDATE reminders SET notified_date = ? WHERE id = ?').run(today, alreadyNotifiedId);
  db.close();
  const child = spawn(process.execPath, ['--import', './test-support/mock-telegram.js', 'src/server.js'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, BOT_TOKEN: 'test-token', WEB_APP_URL: 'https://example.com', DATABASE_PATH: database,
      TELEGRAM_LOG: telegramLog, TIME_ZONE: 'UTC', NOTIFY_TIME: '00:00', PORT: '0', TTS_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errors = '';
  child.stderr.on('data', chunk => { errors += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise(resolve => child.once('exit', resolve));
    }
    await rm(dir, { recursive: true, force: true });
  });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server did not start: ${errors}`)), 5000);
    child.stdout.on('data', chunk => {
      const match = String(chunk).match(/Listening on (\d+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Server exited ${code}: ${errors}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const request = (path, userId, options = {}) => fetch(base + path, {
    ...options, headers: { 'x-telegram-init-data': auth(userId), 'content-type': 'application/json' },
  });
  const html = await fetch(base + '/');
  assert.equal(html.status, 200);
  assert.equal(html.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(html.headers.get('referrer-policy'), 'no-referrer');
  assert.match(html.headers.get('content-security-policy'), /frame-ancestors 'self' https:\/\/web\.telegram\.org/);
  assert.match(html.headers.get('content-security-policy'), /script-src 'self' https:\/\/telegram\.org/);
  assert.equal((await fetch(base + '/api/reminders')).status, 401);
  assert.equal((await fetch(base + '/api/reminders', { headers: { 'x-telegram-init-data': auth(102).replace('102', '101') } })).status, 401);
  assert.deepEqual((await (await request('/api/reminders', 102)).json()).reminders, []);
  const history = await (await request('/api/reminders', 108)).json();
  assert.deepEqual(history.completions.map(item => item.completed_date), [`${year}-12-31`, `${year}-01-01`]);
  const persisted = new DatabaseSync(database, { readOnly: true });
  assert.equal(persisted.prepare('SELECT COUNT(*) AS count FROM completions WHERE reminder_id = ?').get(historyId).count, 4);
  persisted.close();
  const foreignOrigin = await fetch(base + '/api/reminders', { method: 'POST', headers: {
    'x-telegram-init-data': auth(101), 'content-type': 'application/json', origin: 'https://other.example',
  }, body: JSON.stringify({ title: 'Не должно сохраниться', intervalDays: 1, dueDate: today }) });
  assert.equal(foreignOrigin.status, 403);
  const wrongContentType = await fetch(base + '/api/reminders', { method: 'POST', headers: {
    'x-telegram-init-data': auth(101), 'content-type': 'text/plain',
  }, body: '{}' });
  assert.equal(wrongContentType.status, 415);
  const oversized = await fetch(base + '/api/reminders', { method: 'POST', headers: {
    'x-telegram-init-data': auth(101), 'content-type': 'application/json', origin: 'https://example.com',
  }, body: JSON.stringify({ title: 'я'.repeat(8200) }) });
  assert.equal(oversized.status, 413);
  const chunkedStatus = await new Promise((resolve, reject) => {
    const req = httpRequest(`${base}/api/reminders`, { method: 'POST', headers: {
      'x-telegram-init-data': auth(101), 'content-type': 'application/json',
    } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
    req.on('error', reject);
    req.write('a'.repeat(9000));
    req.end('b'.repeat(9000));
  });
  assert.equal(chunkedStatus, 413);
  const list = await (await request('/api/reminders', 101)).json();
  assert.equal(list.reminders.length, 1);
  const id = list.reminders[0].id;
  assert.equal((await request(`/api/reminders/${id}/complete`, 102, { method: 'POST', body: JSON.stringify({ dueDate: today, version: 0 }) })).status, 400);
  assert.equal((await request(`/api/reminders/${id}/complete`, 101, { method: 'POST', body: JSON.stringify({ dueDate: today, version: 0 }) })).status, 200);
  assert.equal((await request(`/api/reminders/${id}/complete`, 101, { method: 'POST', body: JSON.stringify({ dueDate: today, version: 0 }) })).status, 400);
  const updated = await (await request('/api/reminders', 101)).json();
  assert.equal(updated.completions.length, 1);
  assert.notEqual(updated.reminders[0].due_date, today);
  const secondCreation = await request('/api/reminders', 102, {
    method: 'POST', body: JSON.stringify({ title: 'Дело другого пользователя', group: 'Личное', intervalDays: 3, dueDate: today }),
  });
  assert.equal(secondCreation.status, 201);
  const secondId = (await secondCreation.json()).id;
  assert.equal((await request(`/api/reminders/${secondId}/complete`, 102, {
    method: 'POST', body: JSON.stringify({ dueDate: today, version: 0 }),
  })).status, 200);
  const firstUser = await (await request('/api/reminders', 101)).json();
  const secondUser = await (await request('/api/reminders', 102)).json();
  assert.deepEqual(firstUser.reminders.map(reminder => reminder.title), ['На сегодня']);
  assert.deepEqual(firstUser.completions.map(completion => completion.title), ['На сегодня']);
  assert.deepEqual(secondUser.reminders.map(reminder => [reminder.title, reminder.group_name]), [['Дело другого пользователя', 'Личное']]);
  assert.deepEqual(secondUser.completions.map(completion => completion.title), ['Дело другого пользователя']);
  assert.equal((await request(`/api/reminders/${id}/uncheck`, 102, {
    method: 'POST', body: JSON.stringify({ dueDate: firstUser.reminders[0].due_date, version: 1 }),
  })).status, 400);
  assert.equal((await request(`/api/reminders/${id}`, 102, { method: 'DELETE' })).status, 404);
  assert.equal((await request(`/api/reminders/${secondId}`, 101, { method: 'DELETE' })).status, 404);
  assert.equal((await request(`/api/reminders/${secondId}`, 101, {
    method: 'PUT', body: JSON.stringify({ title: 'Чужое', intervalDays: 3, dueDate: secondUser.reminders[0].due_date, version: 1 }),
  })).status, 400);
  const secondCategory = secondUser.categories.find(category => category.name === 'Личное');
  assert.equal((await request(`/api/categories/${secondCategory.id}`, 101, {
    method: 'PUT', body: JSON.stringify({ name: 'Чужая', color: '#123456' }),
  })).status, 400);
  const settings = { notifyTime: '18:45', timeZone: 'Asia/Tokyo', notifyFormat: 'voice' };
  assert.equal((await request('/api/settings', 101, { method: 'PUT', body: JSON.stringify(settings) })).status, 200);
  const firstUserSettings = await (await request('/api/reminders', 101)).json();
  assert.deepEqual(firstUserSettings.settings, settings);
  assert.equal(firstUserSettings.today, localDate(new Date(), 'Asia/Tokyo'));
  assert.equal(firstUserSettings.voiceAvailable, false);
  assert.deepEqual((await (await request('/api/reminders', 102)).json()).settings, { notifyTime: '00:00', timeZone: 'UTC', notifyFormat: 'text' });
  assert.equal((await request('/api/settings', 101, { method: 'PUT', body: JSON.stringify({ notifyTime: '20:00', timeZone: 'invalid' }) })).status, 400);
  assert.deepEqual((await (await request('/api/reminders', 101)).json()).settings, settings);
  for (let i = 0; i < 120; i++) assert.equal((await request('/api/reminders', 106)).status, 200);
  const limited = await request('/api/reminders', 106);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await request('/api/reminders', 107)).status, 200);
  const sent = (await readFile(telegramLog, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(sent.length, 2);
  assert.match(sent.find(message => message.body.chat_id === 101).body.text, /^На сегодня личное дело:\n- На сегодня$/);
  assert.match(sent.find(message => message.body.chat_id === 103).body.text, /^У вас просрочено личное дело:\n- Просроченное дело\n\nНа сегодня личное дело:\n- Ещё сегодня$/);
  const updatedDb = openDatabase(database);
  assert.equal(updatedDb.prepare('SELECT notified_date FROM reminders WHERE id = ?').get(overdueId).notified_date, today);
  assert.equal(updatedDb.prepare('SELECT notified_date FROM reminders WHERE id = ?').get(secondDueId).notified_date, today);
  updatedDb.close();
});
