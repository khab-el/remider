import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { addDays, completeMissed, completeReminder, createReminder, dueNotifications, editReminder, getSettings, localDate, missedOccurrences, notificationText, openDatabase, resetDueRoutines, routineStatistics, saveCategory, saveSettings, toggleRoutineStep, uncheckReminder, validDate, verifyTelegramData } from '../src/core.js';

test('completion restarts the interval from the actual local completion date', () => {
  const db = openDatabase(':memory:');
  const id = createReminder(db, 101, { title: 'Поменять пелёнку', group: 'Дом', intervalDays: 5, dueDate: '2026-01-05' });
  assert.equal(completeReminder(db, 101, id, '2026-01-05', '2026-01-07', 0), '2026-01-12');
  assert.equal(db.prepare('SELECT due_date FROM reminders WHERE id = ?').get(id).due_date, '2026-01-12');
  assert.equal(db.prepare('SELECT completed_date FROM completions WHERE reminder_id = ?').get(id).completed_date, '2026-01-07');
  assert.throws(() => completeReminder(db, 101, id, '2026-01-05', '2026-01-07', 0), /уже изменилось/);
  assert.throws(() => completeReminder(db, 101, id, '2026-01-12', '2026-01-07', 1), /уже выполнено/);
  assert.equal(db.prepare('SELECT count(*) AS count FROM completions').get().count, 1);
  db.close();
});

test('completion can be early, and another user cannot complete it', () => {
  const db = openDatabase(':memory:');
  const id = createReminder(db, 1, { title: 'Дело', intervalDays: 5, dueDate: '2026-03-10' });
  assert.throws(() => completeReminder(db, 2, id, '2026-03-10', '2026-03-07', 0), /не найдено/);
  assert.equal(completeReminder(db, 1, id, '2026-03-10', '2026-03-07', 0), '2026-03-12');
  db.close();
});

test('one-time tasks stop notifications and can be undone days later', () => {
  const db = openDatabase(':memory:');
  const id = createReminder(db, 1, { title: 'Один раз', repeatMode: 'once', dueDate: '2026-01-05' });
  const defaults = { notifyTime: '09:00', timeZone: 'UTC' };
  db.prepare('UPDATE reminders SET notified_date = ? WHERE id = ?').run('2026-01-07', id);
  assert.equal(completeReminder(db, 1, id, '2026-01-05', '2026-01-07', 0), '2026-01-05');
  assert.deepEqual(dueNotifications(db, new Date('2026-01-10T10:00:00Z'), defaults), []);
  assert.throws(() => completeReminder(db, 1, id, '2026-01-05', '2026-01-10', 1, true), /Одноразовое/);
  assert.equal(db.prepare('SELECT completed_date FROM completions WHERE reminder_id = ?').get(id).completed_date, '2026-01-07');
  uncheckReminder(db, 1, id, '2026-01-05', '2026-01-10', 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM completions WHERE reminder_id = ?').get(id).count, 0);
  assert.equal(db.prepare('SELECT notified_date FROM reminders WHERE id = ?').get(id).notified_date, '2026-01-07');
  assert.equal(dueNotifications(db, new Date('2026-01-10T10:00:00Z'), defaults).length, 1);
  db.close();
});

test('one-time routines do not reset and undo restores the last step', () => {
  const db = openDatabase(':memory:');
  const id = createReminder(db, 1, { title: 'Один раз', kind: 'routine', steps: ['Первый', 'Второй'],
    repeatMode: 'once', dueDate: '2026-01-05' });
  const steps = db.prepare('SELECT id FROM routine_steps WHERE reminder_id = ? ORDER BY position').all(id);
  toggleRoutineStep(db, 1, id, steps[0].id, true, 0, '2026-01-07');
  toggleRoutineStep(db, 1, id, steps[1].id, true, 1, '2026-01-07');
  resetDueRoutines(db, 1, '2026-01-10');
  assert.deepEqual(db.prepare('SELECT is_checked FROM routine_steps WHERE reminder_id = ? ORDER BY position').all(id).map(row => row.is_checked), [1, 1]);
  assert.throws(() => toggleRoutineStep(db, 1, id, steps[0].id, true, 2, '2026-01-10', true, '2026-01-05'), /Одноразовая/);
  assert.deepEqual(dueNotifications(db, new Date('2026-01-10T10:00:00Z'), { notifyTime: '09:00', timeZone: 'UTC' }), []);
  uncheckReminder(db, 1, id, '2026-01-05', '2026-01-10', 2);
  assert.deepEqual(db.prepare('SELECT is_checked FROM routine_steps WHERE reminder_id = ? ORDER BY position').all(id).map(row => row.is_checked), [1, 0]);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM completions WHERE reminder_id = ?').get(id).count, 0);
  db.close();
});

test('a subsequent task cycle can be completed early without deleting the previous completion', () => {
  const db = openDatabase(':memory:');
  const id = createReminder(db, 1, { title: 'Дело', intervalDays: 1, dueDate: '2026-01-05' });
  completeReminder(db, 1, id, '2026-01-05', '2026-01-05', 0);
  assert.throws(() => completeReminder(db, 1, id, '2026-01-06', '2026-01-05', 0, true), /уже изменилось/);
  completeReminder(db, 1, id, '2026-01-06', '2026-01-05', 1, true);
  assert.deepEqual(db.prepare('SELECT scheduled_date FROM completions ORDER BY id').all().map(row => row.scheduled_date),
    ['2026-01-05', '2026-01-06']);
  uncheckReminder(db, 1, id, '2026-01-06', '2026-01-05', 2);
  assert.deepEqual(db.prepare('SELECT scheduled_date FROM completions').all().map(row => row.scheduled_date), ['2026-01-05']);
  db.close();
});

test('unchecking before next due undoes completion and restores notification state', () => {
  const db = openDatabase(':memory:');
  const id = createReminder(db, 1, { title: 'Дело', intervalDays: 5, dueDate: '2026-01-05' });
  db.prepare('UPDATE reminders SET notified_date = ? WHERE id = ?').run('2026-01-07', id);
  completeReminder(db, 1, id, '2026-01-05', '2026-01-07', 0);
  assert.throws(() => uncheckReminder(db, 2, id, '2026-01-12', '2026-01-07', 1), /не найдено/);
  assert.equal(uncheckReminder(db, 1, id, '2026-01-12', '2026-01-07', 1), '2026-01-05');
  const reminder = db.prepare('SELECT * FROM reminders WHERE id = ?').get(id);
  assert.equal(reminder.is_checked, 0);
  assert.equal(reminder.notified_date, '2026-01-07');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM completions').get().count, 0);
  assert.throws(() => uncheckReminder(db, 1, id, '2026-01-12', '2026-01-07', 1), /уже изменилось/);
  db.close();
});

test('unchecking on or after the next due starts a new cycle and preserves history', () => {
  for (const today of ['2026-01-12', '2026-01-14']) {
    const db = openDatabase(':memory:');
    const id = createReminder(db, 1, { title: 'Дело', intervalDays: 5, dueDate: '2026-01-05' });
    completeReminder(db, 1, id, '2026-01-05', '2026-01-07', 0);
    db.prepare('UPDATE reminders SET notified_date = ? WHERE id = ?').run(today, id);
    assert.equal(uncheckReminder(db, 1, id, '2026-01-12', today, 1), '2026-01-12');
    assert.equal(db.prepare('SELECT notified_date FROM reminders WHERE id = ?').get(id).notified_date, today);
    assert.equal(completeReminder(db, 1, id, '2026-01-12', today, 2), addDays(today, 5));
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM completions').get().count, 2);
    db.close();
  }
});

test('stale requests cannot change a newly toggled reminder even if the due date is unchanged', () => {
  const db = openDatabase(':memory:');
  const id = createReminder(db, 1, { title: 'Дело', intervalDays: 5, dueDate: '2026-01-12' });
  completeReminder(db, 1, id, '2026-01-12', '2026-01-07', 0);
  uncheckReminder(db, 1, id, '2026-01-12', '2026-01-07', 1);
  assert.throws(() => completeReminder(db, 1, id, '2026-01-12', '2026-01-07', 0), /уже изменилось/);
  assert.equal(completeReminder(db, 1, id, '2026-01-12', '2026-01-07', 2), '2026-01-12');
  assert.throws(() => uncheckReminder(db, 1, id, '2026-01-12', '2026-01-07', 1), /уже изменилось/);
  db.close();
});

test('existing databases migrate without deleting reminder history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'reminder-migration-test-'));
  try {
    const path = join(dir, 'old.sqlite');
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE reminders (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, title TEXT NOT NULL,
      group_name TEXT NOT NULL DEFAULT '', interval_days INTEGER NOT NULL, due_date TEXT NOT NULL, notified_date TEXT);
      CREATE TABLE completions (id INTEGER PRIMARY KEY, reminder_id INTEGER NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
      completed_date TEXT NOT NULL);
      CREATE TABLE routine_steps (id INTEGER PRIMARY KEY, reminder_id INTEGER NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
      title TEXT NOT NULL, is_checked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE user_settings (user_id INTEGER PRIMARY KEY, notify_time TEXT NOT NULL, time_zone TEXT NOT NULL);
      INSERT INTO reminders VALUES (1, 1, 'Дело', 'Дом', 5, '2026-01-12', NULL);
      INSERT INTO completions VALUES (1, 1, '2026-01-07');
      INSERT INTO routine_steps VALUES (1, 1, 'Шаг', 1);
      INSERT INTO user_settings VALUES (1, '08:30', 'Asia/Tokyo');`);
    old.close();
    const db = openDatabase(path);
    assert.equal(db.prepare('SELECT is_checked FROM reminders').get().is_checked, 0);
    assert.deepEqual({ ...db.prepare('SELECT completed_date, scheduled_date FROM completions').get() },
      { completed_date: '2026-01-07', scheduled_date: null });
    assert.equal(db.prepare('SELECT name FROM categories WHERE user_id = 1').get().name, 'Дом');
    assert.equal(db.prepare('SELECT position FROM routine_steps').get().position, 0);
    assert.deepEqual(getSettings(db, 1, {}), { notifyTime: '08:30', timeZone: 'Asia/Tokyo', notifyFormat: 'text' });
    assert.match(db.prepare('EXPLAIN QUERY PLAN SELECT * FROM completions WHERE reminder_id = ? AND completed_by = ?')
      .all(1, 1).map(row => row.detail).join(' '), /SEARCH completions USING INDEX completions_reminder_actor/);
    db.close();
    const reopened = openDatabase(path);
    assert.equal(reopened.prepare('SELECT COUNT(*) AS count FROM completions').get().count, 1);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('indexes support scoped lists, history, routine resets and group invitations', () => {
  const db = openDatabase(':memory:');
  const plan = (sql, ...args) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map(row => row.detail).join(' | ');
  const list = plan('SELECT id, title FROM reminders WHERE user_id = ? ORDER BY due_date, id', 1);
  assert.match(list, /SEARCH reminders USING INDEX reminders_user_due/);
  assert.doesNotMatch(list, /TEMP B-TREE/);
  assert.match(plan(`SELECT c.id FROM completions c JOIN reminders r ON r.id = c.reminder_id
    WHERE r.user_id = ? AND c.completed_date >= ? AND c.completed_date < ?
    ORDER BY c.completed_date DESC, c.id DESC`, 1, '2026-01-01', '2027-01-01'),
  /SEARCH c USING (?:COVERING )?INDEX completions_reminder_date/);
  assert.match(plan(`SELECT s.id FROM routine_steps s JOIN reminders r ON r.id = s.reminder_id
    WHERE r.user_id = ? ORDER BY s.position, s.id`, 1), /SEARCH s USING (?:COVERING )?INDEX routine_steps_reminder_position/);
  assert.match(plan(`SELECT id FROM reminders WHERE user_id = ? AND kind = 'routine' AND repeat_mode != 'once'
    AND is_checked = 1 AND due_date <= ?`, 1, '2026-01-15'), /SEARCH reminders USING INDEX reminders_routine_due/);
  assert.match(plan(`SELECT c.id FROM completions c WHERE c.completed_by = ?
    AND c.reminder_id IN (SELECT id FROM reminders WHERE user_id = ?)`, 1, -1), /SEARCH c USING (?:COVERING )?INDEX completions_reminder_actor/);
  assert.match(plan('DELETE FROM group_invites WHERE expires_at <= ?', 1), /SEARCH group_invites USING (?:COVERING )?INDEX group_invites_expiry/);
  assert.match(plan('DELETE FROM group_invites WHERE group_id = ? AND created_by = ?', 1, 1),
    /SEARCH group_invites USING (?:COVERING )?INDEX group_invites_group_creator/);
  db.close();
});

test('routine statistics include previous years, count each day once, and respect gaps and scope', () => {
  const db = openDatabase(':memory:');
  const create = (userId, title) => createReminder(db, userId, {
    title, kind: 'routine', steps: ['Шаг'], intervalDays: 1, dueDate: '2027-01-02',
  });
  const streak = create(1, 'Серия');
  const yesterday = create(1, 'Вчера');
  const gap = create(1, 'Пропуск');
  const other = create(2, 'Чужая');
  const insert = db.prepare('INSERT INTO completions (reminder_id, completed_date) VALUES (?, ?)');
  for (const date of ['2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-01', '2027-01-02', '2027-01-03']) insert.run(streak, date);
  for (const date of ['2026-12-31', '2027-01-01']) insert.run(yesterday, date);
  insert.run(gap, '2026-12-30');
  insert.run(other, '2027-01-02');
  const stats = routineStatistics(db, 1, '2027-01-02').map(row => ({ ...row }));
  assert.deepEqual(stats, [
    { id: streak, week: 5, streak: 5 },
    { id: yesterday, week: 2, streak: 2 },
    { id: gap, week: 1, streak: 0 },
  ]);
  assert.deepEqual(routineStatistics(db, 2, '2027-01-02').map(row => ({ ...row })), [{ id: other, week: 1, streak: 1 }]);
  db.close();
});

test('dates account for local day, month and leap year boundaries', () => {
  assert.equal(localDate(new Date('2026-01-06T22:00:00Z'), 'Europe/Moscow'), '2026-01-07');
  assert.equal(addDays('2028-02-28', 2), '2028-03-01');
  assert.equal(validDate('2026-02-29'), false);
  assert.equal(validDate('2028-02-29'), true);
});

test('notification schedules use each user’s time zone, including a daylight-saving transition', () => {
  const db = openDatabase(':memory:');
  const defaults = { notifyTime: '09:00', timeZone: 'Europe/Moscow' };
  createReminder(db, 1, { title: 'Нью-Йорк', intervalDays: 5, dueDate: '2026-03-08' });
  createReminder(db, 2, { title: 'Москва', intervalDays: 5, dueDate: '2026-03-08' });
  createReminder(db, 3, { title: 'Завтра', intervalDays: 5, dueDate: '2026-03-09' });
  saveSettings(db, 1, { notifyTime: '02:30', timeZone: 'America/New_York' });
  saveSettings(db, 2, { notifyTime: '10:00', timeZone: 'Europe/Moscow' });
  assert.deepEqual(dueNotifications(db, new Date('2026-03-08T06:59:00Z'), defaults), []);
  const due = dueNotifications(db, new Date('2026-03-08T07:00:00Z'), defaults);
  assert.deepEqual(due.map(reminder => reminder.user_id), [1, 2]);
  db.prepare('UPDATE reminders SET notified_date = ? WHERE user_id = ?').run('2026-03-08', 1);
  assert.deepEqual(dueNotifications(db, new Date('2026-03-08T08:00:00Z'), defaults).map(r => r.user_id), [2]);
  assert.deepEqual(getSettings(db, 3, defaults), { ...defaults, notifyFormat: 'text' });
  db.close();
});

test('settings validate time, time zone and format without changing other users', () => {
  const db = openDatabase(':memory:');
  const defaults = { notifyTime: '09:00', timeZone: 'Europe/Moscow' };
  saveSettings(db, 1, { notifyTime: '19:30', timeZone: 'Asia/Tokyo', notifyFormat: 'voice' });
  saveSettings(db, 1, { notifyTime: '19:40', timeZone: 'Asia/Tokyo' });
  for (const input of [{ notifyTime: '24:00', timeZone: 'UTC' }, { notifyTime: '09:00', timeZone: 'not/a-zone' },
    { notifyTime: '09:00', timeZone: 'UTC', notifyFormat: 'mp3' }]) {
    assert.throws(() => saveSettings(db, 1, input));
  }
  assert.deepEqual(getSettings(db, 1, defaults), { notifyTime: '19:40', timeZone: 'Asia/Tokyo', notifyFormat: 'voice' });
  assert.deepEqual(getSettings(db, 2, defaults), { ...defaults, notifyFormat: 'text' });
  saveSettings(db, 1, { ...defaults, notifyFormat: 'text' });
  assert.deepEqual(getSettings(db, 1, defaults), { ...defaults, notifyFormat: 'text' });
  db.close();
});

test('notification due dates use the user’s calendar day, not the server day', () => {
  const db = openDatabase(':memory:');
  const defaults = { notifyTime: '00:00', timeZone: 'UTC' };
  createReminder(db, 1, { title: 'Токио', intervalDays: 5, dueDate: '2026-03-09' });
  createReminder(db, 2, { title: 'UTC', intervalDays: 5, dueDate: '2026-03-09' });
  saveSettings(db, 1, { notifyTime: '08:00', timeZone: 'Asia/Tokyo' });
  const due = dueNotifications(db, new Date('2026-03-08T23:30:00Z'), defaults);
  assert.deepEqual(due.map(reminder => [reminder.user_id, reminder.today]), [[1, '2026-03-09']]);
  db.close();
});

test('fixed repeat modes preserve cadence after late and early completion', () => {
  const db = openDatabase(':memory:');
  const daily = createReminder(db, 1, { title: 'День', intervalDays: 5, dueDate: '2026-01-05', repeatMode: 'daily' });
  const weekly = createReminder(db, 1, { title: 'Неделя', intervalDays: 5, dueDate: '2026-01-05', repeatMode: 'weekly' });
  const selected = createReminder(db, 1, { title: 'Дни', intervalDays: 5, dueDate: '2026-01-05', repeatMode: 'weekdays', weekdays: [1, 4] });
  assert.equal(completeReminder(db, 1, daily, '2026-01-05', '2026-01-07', 0), '2026-01-08');
  assert.equal(completeReminder(db, 1, weekly, '2026-01-05', '2026-01-07', 0), '2026-01-12');
  assert.equal(completeReminder(db, 1, selected, '2026-01-05', '2026-01-07', 0), '2026-01-08');
  const early = createReminder(db, 1, { title: 'Рано', intervalDays: 1, dueDate: '2026-01-10', repeatMode: 'daily' });
  assert.equal(completeReminder(db, 1, early, '2026-01-10', '2026-01-07', 0), '2026-01-11');
  db.close();
});

test('monthly repeats keep the day of month and clamp it to short months', () => {
  const db = openDatabase(':memory:');
  const tenth = createReminder(db, 1, { title: '10-е', intervalDays: 1, dueDate: '2026-01-10', repeatMode: 'monthly' });
  assert.equal(completeReminder(db, 1, tenth, '2026-01-10', '2026-01-25', 0), '2026-02-10');
  const late = createReminder(db, 1, { title: 'Поздно', intervalDays: 1, dueDate: '2026-01-10', repeatMode: 'monthly' });
  assert.equal(completeReminder(db, 1, late, '2026-01-10', '2026-02-12', 0), '2026-03-10');
  const last = createReminder(db, 1, { title: '31-е', intervalDays: 1, dueDate: '2026-01-31', repeatMode: 'monthly' });
  assert.equal(completeReminder(db, 1, last, '2026-01-31', '2026-01-31', 0), '2026-02-28');
  completeReminder(db, 1, last, '2026-02-28', '2026-02-28', 1, true);
  assert.equal(db.prepare('SELECT due_date FROM reminders WHERE id = ?').get(last).due_date, '2026-03-31');
  db.close();
});

test('routines finish only after all steps and reset on next due while preserving history', () => {
  const db = openDatabase(':memory:');
  const id = createReminder(db, 1, { title: 'Рутина', kind: 'routine', steps: ['Вода', 'Разминка'],
    intervalDays: 5, dueDate: '2026-01-05', repeatMode: 'daily', missedPolicy: 'skip' });
  const steps = db.prepare('SELECT * FROM routine_steps WHERE reminder_id = ? ORDER BY id').all(id);
  assert.throws(() => toggleRoutineStep(db, 2, id, steps[0].id, true, 0, '2026-01-07'), /не найдена/);
  toggleRoutineStep(db, 1, id, steps[0].id, true, 0, '2026-01-07');
  assert.equal(db.prepare('SELECT count(*) AS count FROM completions').get().count, 0);
  toggleRoutineStep(db, 1, id, steps[1].id, true, 1, '2026-01-07');
  assert.equal(db.prepare('SELECT due_date FROM reminders WHERE id = ?').get(id).due_date, '2026-01-08');
  resetDueRoutines(db, 1, '2026-01-07');
  assert.equal(db.prepare('SELECT is_checked FROM reminders WHERE id = ?').get(id).is_checked, 1);
  resetDueRoutines(db, 1, '2026-01-08');
  assert.equal(db.prepare('SELECT SUM(is_checked) AS count FROM routine_steps WHERE reminder_id = ?').get(id).count, 0);
  assert.equal(db.prepare('SELECT count(*) AS count FROM completions').get().count, 1);
  db.close();
});

test('starting the next routine cycle early preserves history and checks only the new step', () => {
  const db = openDatabase(':memory:');
  const id = createReminder(db, 1, { title: 'Рутина', kind: 'routine', steps: ['Вода', 'Разминка'],
    intervalDays: 1, dueDate: '2026-01-05' });
  const steps = db.prepare('SELECT id FROM routine_steps WHERE reminder_id = ? ORDER BY position').all(id);
  toggleRoutineStep(db, 1, id, steps[0].id, true, 0, '2026-01-05');
  toggleRoutineStep(db, 1, id, steps[1].id, true, 1, '2026-01-05');
  assert.throws(() => toggleRoutineStep(db, 1, id, steps[0].id, true, 2, '2026-01-05', true, '2026-01-07'), /уже изменилась/);
  assert.deepEqual(db.prepare('SELECT is_checked FROM routine_steps ORDER BY position').all().map(row => row.is_checked), [1, 1]);
  toggleRoutineStep(db, 1, id, steps[0].id, true, 2, '2026-01-05', true, '2026-01-06');
  assert.deepEqual(db.prepare('SELECT is_checked FROM routine_steps ORDER BY position').all().map(row => row.is_checked), [1, 0]);
  assert.equal(db.prepare('SELECT count(*) AS count FROM completions').get().count, 1);
  toggleRoutineStep(db, 1, id, steps[1].id, true, 3, '2026-01-05');
  assert.deepEqual(db.prepare('SELECT scheduled_date FROM completions ORDER BY id').all().map(row => row.scheduled_date),
    ['2026-01-05', '2026-01-06']);
  db.close();
});

test('routine backlog policy advances by one missed occurrence or skips to the next scheduled date', () => {
  const db = openDatabase(':memory:');
  for (const [policy, expected] of [['queue', '2026-01-06'], ['skip', '2026-01-08']]) {
    const id = createReminder(db, 1, { title: policy, kind: 'routine', steps: ['Шаг'], intervalDays: 1,
      dueDate: '2026-01-05', repeatMode: 'daily', missedPolicy: policy });
    const step = db.prepare('SELECT id FROM routine_steps WHERE reminder_id = ?').get(id);
    toggleRoutineStep(db, 1, id, step.id, true, 0, '2026-01-07');
    assert.equal(db.prepare('SELECT due_date FROM reminders WHERE id = ?').get(id).due_date, expected);
    assert.deepEqual({ ...db.prepare('SELECT completed_date, scheduled_date FROM completions WHERE reminder_id = ?').get(id) },
      { completed_date: '2026-01-07', scheduled_date: '2026-01-05' });
  }
  db.close();
});

test('categories and edits stay user-scoped and preserve existing progress', () => {
  const db = openDatabase(':memory:');
  const input = { title: 'Рутина', group: 'Дом', kind: 'routine', steps: ['Вода', 'Зарядка'], intervalDays: 5, dueDate: '2026-01-05' };
  const id = createReminder(db, 1, input);
  const category = db.prepare('SELECT id FROM categories WHERE user_id = 1 AND name = ?').get('Дом');
  assert.throws(() => saveCategory(db, 2, { name: 'Чужая', color: '#123456' }, category.id), /не найдена/);
  saveCategory(db, 1, { name: 'Домашнее', color: '#123456' }, category.id);
  assert.equal(db.prepare('SELECT group_name FROM reminders WHERE id = ?').get(id).group_name, 'Домашнее');
  const step = db.prepare('SELECT id FROM routine_steps WHERE reminder_id = ? ORDER BY id').get(id);
  toggleRoutineStep(db, 1, id, step.id, true, 1, '2026-01-04');
  assert.throws(() => editReminder(db, 2, id, { ...input, version: 2 }), /не найдено/);
  assert.throws(() => editReminder(db, 1, id, { ...input, group: 'Домашнее', steps: ['Вода'], version: 2 }), /снимите отметку/);
  editReminder(db, 1, id, { ...input, title: 'Утро', group: 'Домашнее', steps: ['Вода', 'Зарядка', 'Завтрак'], version: 2 });
  assert.equal(db.prepare('SELECT is_checked FROM routine_steps WHERE id = ?').get(step.id).is_checked, 1);
  db.close();
});

test('per-reminder notification time overrides the user default', () => {
  const db = openDatabase(':memory:');
  createReminder(db, 1, { title: 'Позже', intervalDays: 5, dueDate: '2026-01-01', reminderTime: '18:00' });
  createReminder(db, 1, { title: 'По умолчанию', intervalDays: 5, dueDate: '2026-01-01' });
  const defaults = { notifyTime: '09:00', timeZone: 'UTC' };
  assert.deepEqual(dueNotifications(db, new Date('2026-01-01T10:00:00Z'), defaults).map(r => r.title), ['По умолчанию']);
  assert.deepEqual(dueNotifications(db, new Date('2026-01-01T18:00:00Z'), defaults).map(r => r.title), ['Позже', 'По умолчанию']);
  db.close();
});

test('invalid reminders are rejected', () => {
  const db = openDatabase(':memory:');
  const input = { title: 'Дело', intervalDays: 5, dueDate: '2026-01-01' };
  for (const change of [{ title: ' ' }, { intervalDays: 0 }, { intervalDays: 1.5 }, { dueDate: '2026-02-30' }]) {
    assert.throws(() => createReminder(db, 1, { ...input, ...change }));
  }
  db.close();
});

function signedData(token, authDate) {
  const params = new URLSearchParams({ auth_date: String(authDate), user: JSON.stringify({ id: 123 }) });
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  params.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return params.toString();
}

test('Telegram authentication rejects tampering, expiration and invalid tokens', () => {
  const now = 1760000000000;
  const data = signedData('test-token', now / 1000);
  assert.equal(verifyTelegramData(data, 'test-token', now), 123);
  assert.throws(() => verifyTelegramData(data.replace('123', '124'), 'test-token', now));
  assert.throws(() => verifyTelegramData(data, 'other-token', now));
  assert.throws(() => verifyTelegramData(data, 'test-token', now + 86401000));
});

test('missed due dates stay in history and can be completed within a week, rescheduling from the chosen date', () => {
  const db = openDatabase(':memory:');
  const due = id => ({ ...db.prepare('SELECT due_date, is_checked, version FROM reminders WHERE id = ?').get(id) });
  const missed = () => missedOccurrences(db, 1, '2026-12-25', '2026-01-01').map(m => `${m.reminder_id}:${m.scheduled_date}`);
  const litter = createReminder(db, 1, { title: 'Пелёнка', intervalDays: 5, dueDate: '2026-12-10' });
  const daily = createReminder(db, 1, { title: 'Вода', intervalDays: 1, dueDate: '2026-12-22', repeatMode: 'daily' });
  assert.deepEqual(missed(), [`${daily}:2026-12-24`, `${daily}:2026-12-23`, `${daily}:2026-12-22`, `${litter}:2026-12-10`]);
  assert.throws(() => completeMissed(db, 1, litter, '2026-12-10', '2026-12-20', '2026-12-25', 0), /7 дней/);

  assert.equal(completeMissed(db, 1, daily, '2026-12-23', '2026-12-24', '2026-12-25', 0), '2026-12-25');
  assert.deepEqual(due(daily), { due_date: '2026-12-25', is_checked: 0, version: 1 });
  assert.deepEqual(missed(), [`${daily}:2026-12-22`, `${litter}:2026-12-10`]);
  assert.deepEqual({ ...db.prepare('SELECT completed_date, scheduled_date FROM completions WHERE reminder_id = ?').get(daily) },
    { completed_date: '2026-12-24', scheduled_date: '2026-12-23' });
  completeMissed(db, 1, daily, '2026-12-22', '2026-12-22', '2026-12-25', 99);
  assert.deepEqual(missed(), [`${litter}:2026-12-10`]);
  assert.equal(due(daily).due_date, '2026-12-25');

  const late = createReminder(db, 1, { title: 'Пелёнка 2', intervalDays: 5, dueDate: '2026-12-19' });
  assert.equal(completeMissed(db, 1, late, '2026-12-19', '2026-12-21', '2026-12-25', 0), '2026-12-26');
  assert.equal(due(late).is_checked, 1);
  assert.equal(uncheckReminder(db, 1, late, '2026-12-26', '2026-12-25', 1), '2026-12-19');
  assert.ok(missed().includes(`${late}:2026-12-19`));
  db.close();
});

test('late completion of a fixed schedule keeps skipped dates as missed and undo removes them', () => {
  const db = openDatabase(':memory:');
  const id = createReminder(db, 1, { title: 'Вода', intervalDays: 1, dueDate: '2026-12-20', repeatMode: 'daily' });
  assert.equal(completeReminder(db, 1, id, '2026-12-20', '2026-12-23', 0), '2026-12-24');
  const dates = () => missedOccurrences(db, 1, '2026-12-23', '2026-01-01').map(m => m.scheduled_date);
  assert.deepEqual(dates(), ['2026-12-22', '2026-12-21']);
  uncheckReminder(db, 1, id, '2026-12-24', '2026-12-23', 1);
  assert.deepEqual(dates(), ['2026-12-22', '2026-12-21', '2026-12-20']);
  db.close();
});

test('notifications for one recipient are combined by status and shared group', () => {
  assert.equal(notificationText([
    { title: 'купить корм', overdue: false, sharedGroup: null },
    { title: 'блабла', overdue: true, sharedGroup: null },
    { title: 'почистить лотки', overdue: true, sharedGroup: 'Куржуки' },
    { title: 'заказать елку', overdue: true, sharedGroup: 'Куржуки' },
    { title: 'полить цветы', overdue: false, sharedGroup: 'Куржуки' },
  ]), [
    'У вас просрочено 2 дела из общей группы «Куржуки»:\n- почистить лотки\n- заказать елку',
    'У вас просрочено личное дело:\n- блабла',
    'На сегодня дело из общей группы «Куржуки»:\n- полить цветы',
    'На сегодня личное дело:\n- купить корм',
  ].join('\n\n'));
  const many = Array.from({ length: 5 }, (_, index) => ({ title: `дело ${index}`, overdue: true, sharedGroup: null }));
  assert.match(notificationText(many), /^У вас просрочены личные дела:\n- дело 0/);
});
