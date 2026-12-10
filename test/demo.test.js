import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, get } from 'node:http';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addDays } from '../src/core.js';

test('demo works without Telegram, isolates data, and rejects non-local origins', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'reminder-demo-test-'));
  const realDatabase = join(dir, 'real.sqlite');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.js', import.meta.url))], {
    cwd: dir,
    env: { ...process.env, DEMO_MODE: '1', DEMO_LISTEN_HOST: '127.0.0.1', PORT: '0',
      BOT_TOKEN: '', WEB_APP_URL: '', DATABASE_PATH: realDatabase },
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
    const timer = setTimeout(() => reject(new Error(`Demo did not start: ${errors}`)), 5000);
    child.stdout.on('data', chunk => {
      const match = String(chunk).match(/Listening on (\d+)/);
      if (match) { clearTimeout(timer); resolve(match[1]); }
    });
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Demo exited ${code}: ${errors}`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const page = await (await fetch(base)).text();
  assert.doesNotMatch(page, /telegram\.org/);
  const initial = await (await fetch(`${base}/api/reminders`)).json();
  assert.equal(initial.demo, true);
  assert.deepEqual(initial.reminders, []);
  const payload = JSON.stringify({ title: 'Проверка', intervalDays: 5, dueDate: addDays(initial.today, -2) });
  const headers = { origin: base, 'content-type': 'application/json' };
  assert.equal((await fetch(`${base}/api/reminders`, { method: 'POST', headers: { ...headers, origin: 'https://other.example' }, body: payload })).status, 403);
  const foreignHostStatus = await new Promise((resolve, reject) => {
    get(`${base}/api/reminders`, { headers: { host: 'other.example' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(foreignHostStatus, 403);
  const created = await (await fetch(`${base}/api/reminders`, { method: 'POST', headers, body: payload })).json();
  const complete = await fetch(`${base}/api/reminders/${created.id}/complete`, {
    method: 'POST', headers, body: JSON.stringify({ dueDate: addDays(initial.today, -2), version: 0 }),
  });
  assert.equal((await complete.json()).dueDate, addDays(initial.today, 5));
  const updated = await (await fetch(`${base}/api/reminders`)).json();
  assert.equal(updated.completions.length, 1);
  assert.equal(updated.reminders[0].is_checked, 1);
  assert.equal(updated.reminders[0].due_date, addDays(initial.today, 5));
  const undo = await fetch(`${base}/api/reminders/${created.id}/uncheck`, {
    method: 'POST', headers, body: JSON.stringify({ dueDate: updated.reminders[0].due_date, version: updated.reminders[0].version }),
  });
  assert.equal(undo.status, 200);
  const undone = await (await fetch(`${base}/api/reminders`)).json();
  assert.equal(undone.reminders[0].is_checked, 0);
  assert.equal(undone.reminders[0].due_date, addDays(initial.today, -2));
  assert.equal(undone.completions.length, 0);
  assert.equal((await fetch(`${base}/api/categories`, {
    method: 'POST', headers, body: JSON.stringify({ name: 'Дом', color: '#123456' }),
  })).status, 200);
  let data = await (await fetch(`${base}/api/reminders`)).json();
  const categoryId = data.categories[0].id;
  assert.equal((await fetch(`${base}/api/categories/${categoryId}`, {
    method: 'PUT', headers, body: JSON.stringify({ name: 'Быт', color: '#654321' }),
  })).status, 200);
  const routineResponse = await fetch(`${base}/api/reminders`, { method: 'POST', headers, body: JSON.stringify({
    title: 'Утро', group: 'Быт', kind: 'routine', steps: ['Вода', 'Разминка'], intervalDays: 5,
    dueDate: initial.today, repeatMode: 'weekdays', weekdays: [1, 4], missedPolicy: 'skip', reminderTime: '10:30',
  }) });
  assert.equal(routineResponse.status, 201);
  const routineId = (await routineResponse.json()).id;
  data = await (await fetch(`${base}/api/reminders`)).json();
  let routine = data.reminders.find(reminder => reminder.id === routineId);
  assert.equal(routine.reminder_time, '10:30');
  assert.deepEqual(routine.stats, { week: 0, streak: 0 });
  for (const step of routine.steps) {
    assert.equal((await fetch(`${base}/api/routines/${routineId}/steps/${step.id}`, {
      method: 'POST', headers, body: JSON.stringify({ checked: true, version: routine.version }),
    })).status, 200);
    data = await (await fetch(`${base}/api/reminders`)).json();
    routine = data.reminders.find(reminder => reminder.id === routineId);
  }
  assert.equal(routine.is_checked, 1);
  assert.deepEqual(routine.stats, { week: 1, streak: 1 });
  assert.equal(data.completions.filter(completion => completion.reminder_id === routineId).length, 1);
  assert.equal((await fetch(`${base}/api/reminders/${routineId}/uncheck`, {
    method: 'POST', headers, body: JSON.stringify({ dueDate: routine.due_date, version: routine.version }),
  })).status, 200);
  data = await (await fetch(`${base}/api/reminders`)).json();
  routine = data.reminders.find(reminder => reminder.id === routineId);
  assert.deepEqual(routine.steps.map(step => step.is_checked), [1, 0]);
  assert.equal(data.completions.filter(completion => completion.reminder_id === routineId).length, 0);
  assert.equal((await fetch(`${base}/api/reminders/${created.id}`, {
    method: 'PUT', headers, body: JSON.stringify({ title: 'Новое название', group: 'Быт', intervalDays: 5,
      dueDate: addDays(initial.today, -2), version: undone.reminders[0].version }),
  })).status, 200);
  data = await (await fetch(`${base}/api/reminders`)).json();
  assert.equal(data.reminders.find(reminder => reminder.id === created.id).title, 'Новое название');
  let previewRequests = 0;
  const shop = createServer((req, res) => { previewRequests++; res.end('<title>internal</title>'); });
  await new Promise(resolve => shop.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => shop.close(resolve)));
  assert.equal((await fetch(`${base}/api/wishes`, { method: 'POST', headers, body: JSON.stringify({ url: 'javascript:alert(1)' }) })).status, 400);
  const wishResponse = await fetch(`${base}/api/wishes`, { method: 'POST', headers, body: JSON.stringify({
    url: `http://127.0.0.1:${shop.address().port}/ps5`, title: 'PS5',
  }) });
  assert.equal(wishResponse.status, 201);
  const wishId = (await wishResponse.json()).id;
  assert.equal(previewRequests, 0);
  data = await (await fetch(`${base}/api/reminders`)).json();
  assert.deepEqual(data.wishes.map(({ title, has_image, is_bought }) => ({ title, has_image, is_bought })),
    [{ title: 'PS5', has_image: 0, is_bought: 0 }]);
  assert.equal((await fetch(`${base}/api/wishes/${wishId}/image`)).status, 404);
  assert.equal((await fetch(`${base}/api/wishes/${wishId}/bought`, { method: 'PUT', headers, body: JSON.stringify({ bought: 'yes' }) })).status, 400);
  assert.equal((await fetch(`${base}/api/wishes/${wishId}/bought`, { method: 'PUT', headers, body: JSON.stringify({ bought: true }) })).status, 200);
  data = await (await fetch(`${base}/api/reminders`)).json();
  assert.equal(data.wishes[0].is_bought, 1);
  assert.equal((await fetch(`${base}/api/wishes/${wishId}`, { method: 'DELETE', headers })).status, 200);
  assert.equal((await fetch(`${base}/api/wishes/${wishId}`, { method: 'DELETE', headers })).status, 404);
  await access(join(dir, 'data/demo.sqlite'));
  await assert.rejects(access(realDatabase), { code: 'ENOENT' });
});
