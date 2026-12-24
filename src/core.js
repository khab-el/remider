import { createHmac, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export class InputError extends Error {}

export function localDate(now, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = type => parts.find(part => part.type === type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function localTime(now, timeZone) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(now);
}

export function addDays(date, days) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

// Months without the anchor day use their last day; later months return to the anchor.
export function monthlyDate(year, monthIndex, day) {
  const last = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, monthIndex, Math.min(day, last))).toISOString().slice(0, 10);
}

export function validDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === date;
}

export function verifyTelegramData(initData, token, now = Date.now()) {
  const params = new URLSearchParams(initData);
  const hashes = params.getAll('hash');
  if (hashes.length !== 1 || !/^[a-f0-9]{64}$/.test(hashes[0])) throw new Error('Invalid authentication');
  params.delete('hash');
  const pairs = [...params.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const check = pairs.map(([key, value]) => `${key}=${value}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const expected = createHmac('sha256', secret).update(check).digest();
  if (!timingSafeEqual(expected, Buffer.from(hashes[0], 'hex'))) throw new Error('Invalid authentication');
  const authDate = Number(params.get('auth_date'));
  if (!Number.isInteger(authDate) || authDate > now / 1000 + 60 || now / 1000 - authDate > 86400) {
    throw new Error('Expired authentication');
  }
  const user = JSON.parse(params.get('user'));
  if (!Number.isSafeInteger(user?.id) || user.id <= 0) throw new Error('Invalid user');
  return user.id;
}

export function openDatabase(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS reminders (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      group_name TEXT NOT NULL DEFAULT '',
      interval_days INTEGER NOT NULL,
      due_date TEXT NOT NULL,
      notified_date TEXT,
      is_checked INTEGER NOT NULL DEFAULT 0,
      previous_due_date TEXT,
      previous_notified_date TEXT,
      last_completion_id INTEGER,
      version INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS reminders_user ON reminders(user_id);
    CREATE TABLE IF NOT EXISTS completions (
      id INTEGER PRIMARY KEY,
      reminder_id INTEGER NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
      completed_date TEXT NOT NULL,
      scheduled_date TEXT
    );
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id INTEGER PRIMARY KEY,
      notify_time TEXT NOT NULL,
      time_zone TEXT NOT NULL,
      notify_format TEXT NOT NULL DEFAULT 'text' CHECK (notify_format IN ('text', 'voice'))
    );
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY,
      user_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT '#8e6eeb',
      UNIQUE(user_id, name)
    );
    CREATE TABLE IF NOT EXISTS routine_steps (
      id INTEGER PRIMARY KEY,
      reminder_id INTEGER NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      is_checked INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS shared_groups (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      owner_id INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS group_members (
      group_id INTEGER NOT NULL REFERENCES shared_groups(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      PRIMARY KEY (group_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS group_members_user ON group_members(user_id);
    CREATE TABLE IF NOT EXISTS group_invites (
      token_hash TEXT PRIMARY KEY,
      group_id INTEGER NOT NULL REFERENCES shared_groups(id) ON DELETE CASCADE,
      created_by INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_by INTEGER
    );
    CREATE TABLE IF NOT EXISTS telegram_profiles (
      user_id INTEGER PRIMARY KEY,
      display_name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS group_notifications (
      reminder_id INTEGER NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL,
      cycle INTEGER NOT NULL,
      notified_date TEXT NOT NULL,
      PRIMARY KEY (reminder_id, user_id, cycle)
    );
    CREATE TABLE IF NOT EXISTS wishes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      url TEXT NOT NULL,
      title TEXT NOT NULL,
      site_name TEXT NOT NULL DEFAULT '',
      image BLOB,
      image_type TEXT,
      is_bought INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS wishes_user_bought ON wishes(user_id, is_bought, id);
    CREATE TABLE IF NOT EXISTS missed (
      reminder_id INTEGER NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
      scheduled_date TEXT NOT NULL,
      PRIMARY KEY (reminder_id, scheduled_date)
    );
  `);
  const columns = new Set(db.prepare('PRAGMA table_info(reminders)').all().map(column => column.name));
  for (const [name, definition] of [
    ['is_checked', 'INTEGER NOT NULL DEFAULT 0'],
    ['previous_due_date', 'TEXT'],
    ['previous_notified_date', 'TEXT'],
    ['last_completion_id', 'INTEGER'],
    ['version', 'INTEGER NOT NULL DEFAULT 0'],
    ['kind', "TEXT NOT NULL DEFAULT 'task'"],
    ['repeat_mode', "TEXT NOT NULL DEFAULT 'completion'"],
    ['weekdays', "TEXT NOT NULL DEFAULT '[]'"],
    ['reminder_time', 'TEXT'],
    ['missed_policy', "TEXT NOT NULL DEFAULT 'skip'"],
    ['last_completed_step_id', 'INTEGER'],
    ['notification_cycle', 'INTEGER NOT NULL DEFAULT 0'],
    ['month_day', 'INTEGER'],
  ]) {
    if (!columns.has(name)) db.exec(`ALTER TABLE reminders ADD COLUMN ${name} ${definition}`);
  }
  if (!db.prepare('PRAGMA table_info(routine_steps)').all().some(column => column.name === 'position')) {
    db.exec('ALTER TABLE routine_steps ADD COLUMN position INTEGER NOT NULL DEFAULT 0');
  }
  if (!db.prepare('PRAGMA table_info(completions)').all().some(column => column.name === 'scheduled_date')) {
    db.exec('ALTER TABLE completions ADD COLUMN scheduled_date TEXT');
  }
  if (!db.prepare('PRAGMA table_info(completions)').all().some(column => column.name === 'completed_by')) {
    db.exec('ALTER TABLE completions ADD COLUMN completed_by INTEGER');
  }
  if (!db.prepare('PRAGMA table_info(group_invites)').all().some(column => column.name === 'used_by')) {
    db.exec('ALTER TABLE group_invites ADD COLUMN used_by INTEGER');
  }
  if (!db.prepare('PRAGMA table_info(user_settings)').all().some(column => column.name === 'notify_format')) {
    db.exec("ALTER TABLE user_settings ADD COLUMN notify_format TEXT NOT NULL DEFAULT 'text' CHECK (notify_format IN ('text', 'voice'))");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS reminders_user_due ON reminders(user_id, due_date);
    CREATE INDEX IF NOT EXISTS reminders_routine_due ON reminders(user_id, kind, is_checked, due_date);
    CREATE INDEX IF NOT EXISTS completions_reminder_actor ON completions(reminder_id, completed_by);
    CREATE INDEX IF NOT EXISTS completions_reminder_date ON completions(reminder_id, completed_date);
    CREATE INDEX IF NOT EXISTS routine_steps_reminder_position ON routine_steps(reminder_id, position);
    CREATE INDEX IF NOT EXISTS group_invites_group_creator ON group_invites(group_id, created_by);
    CREATE INDEX IF NOT EXISTS group_invites_expiry ON group_invites(expires_at);
  `);
  db.exec(`INSERT OR IGNORE INTO categories (user_id, name)
    SELECT DISTINCT user_id, group_name FROM reminders WHERE group_name != ''`);
  return db;
}

export function getSettings(db, userId, defaults) {
  const row = db.prepare('SELECT notify_time, time_zone, notify_format FROM user_settings WHERE user_id = ?').get(userId);
  return row ? { notifyTime: row.notify_time, timeZone: row.time_zone, notifyFormat: row.notify_format }
    : { ...defaults, notifyFormat: 'text' };
}

export function routineStatistics(db, userId, today) {
  return db.prepare(`SELECT r.id,
    (SELECT COUNT(DISTINCT c.completed_date) FROM completions c
      WHERE c.reminder_id = r.id AND c.completed_date BETWEEN ? AND ?) AS week,
    (WITH RECURSIVE streak(day) AS (
      SELECT CASE WHEN EXISTS (SELECT 1 FROM completions c WHERE c.reminder_id = r.id AND c.completed_date = ?)
        THEN ? ELSE ? END
      UNION ALL SELECT date(day, '-1 day') FROM streak
        WHERE EXISTS (SELECT 1 FROM completions c WHERE c.reminder_id = r.id AND c.completed_date = streak.day)
    ) SELECT COUNT(*) - 1 FROM streak) AS streak
    FROM reminders r WHERE r.user_id = ? AND r.kind = 'routine'`)
    .all(addDays(today, -6), today, today, today, addDays(today, -1), userId);
}

export function saveSettings(db, userId, input) {
  if (!input || typeof input !== 'object' ||
      typeof input.notifyTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.notifyTime) ||
      typeof input.timeZone !== 'string' || !input.timeZone.trim() || input.timeZone.length > 100) {
    throw new InputError('Укажите время и часовой пояс');
  }
  if (input.notifyFormat !== undefined && !['text', 'voice'].includes(input.notifyFormat)) {
    throw new InputError('Выберите текстовый или голосовой формат');
  }
  const timeZone = input.timeZone.trim();
  try {
    new Intl.DateTimeFormat('en', { timeZone });
  } catch (error) {
    if (error instanceof RangeError) throw new InputError('Неизвестный часовой пояс');
    throw error;
  }
  const notifyFormat = input.notifyFormat ?? null;
  db.prepare(`INSERT INTO user_settings (user_id, notify_time, time_zone, notify_format) VALUES (?, ?, ?, COALESCE(?, 'text'))
    ON CONFLICT(user_id) DO UPDATE SET notify_time = excluded.notify_time, time_zone = excluded.time_zone,
      notify_format = COALESCE(?, user_settings.notify_format)`)
    .run(userId, input.notifyTime, timeZone, notifyFormat, notifyFormat);
}

export function scheduledNotification(reminder, now, defaults, times = new Map()) {
  if (reminder.repeat_mode === 'once' && reminder.is_checked) return null;
  const timeZone = reminder.time_zone ?? defaults.timeZone;
  if (!times.has(timeZone)) times.set(timeZone, { today: localDate(now, timeZone), time: localTime(now, timeZone) });
  const { today, time } = times.get(timeZone);
  if (time < (reminder.reminder_time ?? reminder.notify_time ?? defaults.notifyTime) ||
      reminder.due_date > today || reminder.notified_date === today) return null;
  return { ...reminder, today };
}

function taskCount(count) {
  const tens = count % 100;
  const ones = count % 10;
  const word = tens >= 11 && tens <= 14 ? 'дел' : ones === 1 ? 'дело' : ones >= 2 && ones <= 4 ? 'дела' : 'дел';
  return count === 1 ? word : `${count} ${word}`;
}

export function notificationText(items) {
  const sections = new Map();
  for (const item of items) {
    const key = `${item.overdue ? 0 : 1}:${item.sharedGroup ?? ''}`;
    if (!sections.has(key)) sections.set(key, { ...item, titles: [] });
    sections.get(key).titles.push(item.title);
  }
  return [...sections.entries()]
    .sort(([a], [b]) => a[0].localeCompare(b[0]) || (b.length > 2) - (a.length > 2))
    .map(([, { overdue, sharedGroup, titles }]) => {
      const count = titles.length;
      const header = sharedGroup
        ? `${overdue ? 'У вас просрочено' : 'На сегодня'} ${taskCount(count)} из общей группы «${sharedGroup}»:`
        : overdue
          ? `У вас ${count === 1 ? 'просрочено личное дело' : 'просрочены личные дела'}:`
          : `На сегодня ${count === 1 ? 'личное дело' : 'личные дела'}:`;
      return [header, ...titles.map(title => `- ${title}`)].join('\n');
    })
    .join('\n\n');
}

export function dueNotifications(db, now, defaults) {
  const reminders = db.prepare(`SELECT r.*, r.user_id AS recipient_id, s.notify_time, s.time_zone
    FROM reminders r LEFT JOIN user_settings s ON s.user_id = r.user_id WHERE r.user_id > 0
    UNION ALL
    SELECT r.*, m.user_id AS recipient_id, s.notify_time, s.time_zone
    FROM reminders r JOIN group_members m ON m.group_id = -r.user_id
    LEFT JOIN user_settings s ON s.user_id = m.user_id WHERE r.user_id < 0`).all();
  const delivery = db.prepare(`SELECT notified_date FROM group_notifications
    WHERE reminder_id = ? AND user_id = ? AND cycle = ?`);
  const times = new Map();
  return reminders.map(reminder => {
    if (reminder.user_id < 0) reminder.notified_date = delivery.get(reminder.id, reminder.recipient_id, reminder.notification_cycle)?.notified_date ?? null;
    return scheduledNotification(reminder, now, defaults, times);
  }).filter(Boolean);
}

function validateReminder(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InputError('Проверьте данные напоминания');
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  const group = typeof input.group === 'string' ? input.group.trim() : '';
  const kind = input.kind ?? 'task';
  const repeatMode = input.repeatMode ?? 'completion';
  const intervalDays = repeatMode === 'once' && input.intervalDays == null ? 1 : input.intervalDays;
  const missedPolicy = input.missedPolicy ?? 'skip';
  const weekdays = input.weekdays ?? [];
  const reminderTime = input.reminderTime === '' || input.reminderTime == null ? null : input.reminderTime;
  if (!title || title.length > 120 || group.length > 60 ||
      !Number.isInteger(intervalDays) || intervalDays < 1 || intervalDays > 3650 ||
      !validDate(input.dueDate) || !['task', 'routine'].includes(kind) ||
      !['once', 'completion', 'daily', 'weekly', 'weekdays', 'monthly'].includes(repeatMode) ||
      !['skip', 'queue'].includes(missedPolicy) || (kind === 'task' && missedPolicy !== 'skip') ||
      !Array.isArray(weekdays) || weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6) ||
      new Set(weekdays).size !== weekdays.length || (repeatMode === 'weekdays' && !weekdays.length) ||
      (reminderTime !== null && (typeof reminderTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(reminderTime)))) {
    throw new InputError('Проверьте название, расписание, дату и время');
  }
  const steps = input.steps ?? [];
  if (kind === 'routine' && (!Array.isArray(steps) || steps.length < 1 || steps.length > 30 ||
      steps.some(step => typeof step !== 'string' || !step.trim() || step.trim().length > 120) ||
      new Set(steps.map(step => step.trim())).size !== steps.length)) {
    throw new InputError('Добавьте от 1 до 30 неповторяющихся шагов');
  }
  return { title, group, kind, repeatMode, missedPolicy, weekdays: JSON.stringify([...weekdays].sort((a, b) => a - b)),
    reminderTime, intervalDays, dueDate: input.dueDate,
    monthDay: repeatMode === 'monthly' ? Number(input.dueDate.slice(8)) : null,
    steps: kind === 'routine' ? steps.map(step => step.trim()) : [] };
}

function ensureCategory(db, userId, group) {
  if (group) db.prepare('INSERT OR IGNORE INTO categories (user_id, name) VALUES (?, ?)').run(userId, group);
}

function saveSteps(db, reminderId, steps) {
  const existing = db.prepare('SELECT id, title FROM routine_steps WHERE reminder_id = ?').all(reminderId);
  const byTitle = new Map(existing.map(step => [step.title, step.id]));
  for (const step of existing) {
    if (!steps.includes(step.title)) db.prepare('DELETE FROM routine_steps WHERE id = ?').run(step.id);
  }
  for (const [position, title] of steps.entries()) {
    if (byTitle.has(title)) db.prepare('UPDATE routine_steps SET position = ? WHERE id = ?').run(position, byTitle.get(title));
    else db.prepare('INSERT INTO routine_steps (reminder_id, title, position) VALUES (?, ?, ?)').run(reminderId, title, position);
  }
}

export function createReminder(db, userId, input) {
  const item = validateReminder(input);
  db.exec('BEGIN IMMEDIATE');
  try {
    ensureCategory(db, userId, item.group);
    const result = db.prepare(`INSERT INTO reminders
      (user_id, title, group_name, interval_days, due_date, kind, repeat_mode, weekdays, reminder_time, missed_policy, month_day)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(userId, item.title, item.group, item.intervalDays, item.dueDate, item.kind, item.repeatMode,
        item.weekdays, item.reminderTime, item.missedPolicy, item.monthDay);
    const id = Number(result.lastInsertRowid);
    if (item.kind === 'routine') saveSteps(db, id, item.steps);
    db.exec('COMMIT');
    return id;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function editReminder(db, userId, id, input) {
  const item = validateReminder(input);
  if (!Number.isSafeInteger(input.version) || input.version < 0) throw new InputError('Некорректная версия напоминания');
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = db.prepare('SELECT * FROM reminders WHERE id = ? AND user_id = ?').get(id, userId);
    if (!current) throw new InputError('Напоминание не найдено');
    if (current.version !== input.version) throw new InputError('Напоминание уже изменилось. Обновите список');
    if (current.kind !== item.kind) throw new InputError('Нельзя изменить тип напоминания');
    const currentSteps = current.kind === 'routine'
      ? db.prepare('SELECT title FROM routine_steps WHERE reminder_id = ? ORDER BY position, id').all(id).map(step => step.title)
      : [];
    if (current.is_checked && (current.due_date !== item.dueDate || current.interval_days !== item.intervalDays ||
        current.repeat_mode !== item.repeatMode || current.weekdays !== item.weekdays ||
        current.missed_policy !== item.missedPolicy || JSON.stringify(currentSteps) !== JSON.stringify(item.steps))) {
      throw new InputError('Чтобы изменить расписание или шаги, сначала снимите галочку');
    }
    if (current.kind === 'routine' && !current.is_checked) {
      const completedSteps = new Set(db.prepare('SELECT title FROM routine_steps WHERE reminder_id = ? AND is_checked = 1').all(id).map(step => step.title));
      if (item.steps.every(step => completedSteps.has(step))) {
        throw new InputError('Сначала снимите отметку с одного из оставшихся шагов');
      }
    }
    // A due date moved to a month's last day must not overwrite the original day, e.g. the 31st.
    if (item.repeatMode === 'monthly' && current.repeat_mode === 'monthly' && current.due_date === item.dueDate) {
      item.monthDay = current.month_day;
    }
    ensureCategory(db, userId, item.group);
    db.prepare(`UPDATE reminders SET title = ?, group_name = ?, interval_days = ?, due_date = ?, repeat_mode = ?,
      weekdays = ?, reminder_time = ?, missed_policy = ?, month_day = ?, version = version + 1 WHERE id = ?`)
      .run(item.title, item.group, item.intervalDays, item.dueDate, item.repeatMode, item.weekdays,
        item.reminderTime, item.missedPolicy, item.monthDay, id);
    if (item.kind === 'routine' && !current.is_checked) saveSteps(db, id, item.steps);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function saveCategory(db, userId, input, id = null) {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  const color = input?.color;
  if (!name || name.length > 60 || typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color)) {
    throw new InputError('Укажите название и цвет категории');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const old = id === null ? null : db.prepare('SELECT * FROM categories WHERE id = ? AND user_id = ?').get(id, userId);
    if (id !== null && !old) throw new InputError('Категория не найдена');
    const duplicate = db.prepare('SELECT id FROM categories WHERE user_id = ? AND name = ?').get(userId, name);
    if (duplicate && duplicate.id !== id) throw new InputError('Такая категория уже существует');
    if (old) {
      db.prepare('UPDATE categories SET name = ?, color = ? WHERE id = ?').run(name, color, id);
      if (old.name !== name) db.prepare('UPDATE reminders SET group_name = ?, version = version + 1 WHERE user_id = ? AND group_name = ?').run(name, userId, old.name);
    } else {
      db.prepare('INSERT INTO categories (user_id, name, color) VALUES (?, ?, ?)').run(userId, name, color);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function nextDue(reminder, today) {
  if (reminder.repeat_mode === 'once') return reminder.due_date;
  if (reminder.repeat_mode === 'completion') return addDays(today, reminder.interval_days);
  const base = reminder.missed_policy === 'queue' || reminder.due_date > today ? reminder.due_date : today;
  if (reminder.repeat_mode === 'daily') return addDays(base, 1);
  if (reminder.repeat_mode === 'monthly') {
    const [year, month] = base.split('-').map(Number);
    const sameMonth = monthlyDate(year, month - 1, reminder.month_day);
    return sameMonth > base ? sameMonth : monthlyDate(year, month, reminder.month_day);
  }
  if (reminder.repeat_mode === 'weekly') {
    const delta = (new Date(`${reminder.due_date}T00:00:00Z`).getUTCDay() - new Date(`${base}T00:00:00Z`).getUTCDay() + 7) % 7;
    return addDays(base, delta || 7);
  }
  const weekdays = JSON.parse(reminder.weekdays);
  for (let offset = 1; offset <= 7; offset++) {
    const day = addDays(base, offset);
    if (weekdays.includes(new Date(`${day}T00:00:00Z`).getUTCDay())) return day;
  }
  throw new Error('No scheduled weekdays');
}

const fixedModes = ['daily', 'weekly', 'weekdays', 'monthly'];

function scheduleAfter(reminder, date) {
  return nextDue({ ...reminder, due_date: date, missed_policy: 'queue' }, date);
}

// Scheduled dates starting at `from` and before `until`; only fixed schedules repeat without a completion.
function occurrences(reminder, from, until, since = from) {
  const dates = [];
  for (let date = from, step = 0; date < until && step < 1000; step++) {
    if (date >= since) dates.push(date);
    if (!fixedModes.includes(reminder.repeat_mode)) break;
    date = scheduleAfter(reminder, date);
  }
  return dates;
}

function recordMissed(db, reminder, from, until) {
  const insert = db.prepare('INSERT OR IGNORE INTO missed (reminder_id, scheduled_date) VALUES (?, ?)');
  for (const date of occurrences(reminder, from, until)) insert.run(reminder.id, date);
}

// Fixed-schedule dates skipped between the completed occurrence and the completion day.
function recordSkipped(db, reminder, scheduledDate, completedDate, dueDate) {
  if (fixedModes.includes(reminder.repeat_mode)) {
    recordMissed(db, reminder, scheduleAfter(reminder, scheduledDate), dueDate < completedDate ? dueDate : completedDate);
  }
}

export function missedOccurrences(db, userId, today, since) {
  const stored = db.prepare(`SELECT m.reminder_id, m.scheduled_date FROM missed m JOIN reminders r ON r.id = m.reminder_id
    WHERE r.user_id = ? AND m.scheduled_date >= ? AND m.scheduled_date < ?`).all(userId, since, today);
  const overdue = db.prepare(`SELECT * FROM reminders WHERE user_id = ? AND due_date < ?
    AND NOT (repeat_mode = 'once' AND is_checked = 1)`).all(userId, today);
  for (const reminder of overdue) {
    for (const date of occurrences(reminder, reminder.due_date, today, since)) stored.push({ reminder_id: reminder.id, scheduled_date: date });
  }
  return stored.sort((a, b) => b.scheduled_date.localeCompare(a.scheduled_date) || a.reminder_id - b.reminder_id);
}

export function completeMissed(db, userId, id, scheduledDate, completedDate, today, expectedVersion, actorId = userId) {
  if (!validDate(scheduledDate) || !validDate(completedDate) || scheduledDate < addDays(today, -7) || scheduledDate >= today ||
      completedDate < scheduledDate || completedDate > today) {
    throw new InputError('Отметить можно пропуски за последние 7 дней датой от срока до сегодня');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const reminder = db.prepare('SELECT * FROM reminders WHERE id = ? AND user_id = ?').get(id, userId);
    if (!reminder) throw new InputError('Напоминание не найдено');
    const insertCompletion = db.prepare('INSERT INTO completions (reminder_id, completed_date, scheduled_date, completed_by) VALUES (?, ?, ?, ?)');
    if (db.prepare('DELETE FROM missed WHERE reminder_id = ? AND scheduled_date = ?').run(id, scheduledDate).changes) {
      insertCompletion.run(id, completedDate, scheduledDate, actorId);
      db.exec('COMMIT');
      return reminder.due_date;
    }
    if (reminder.version !== expectedVersion) throw new InputError('Напоминание уже изменилось. Обновите список');
    if ((reminder.repeat_mode === 'once' && reminder.is_checked) ||
        !occurrences(reminder, reminder.due_date, today).includes(scheduledDate)) {
      throw new InputError('Пропуск не найден. Обновите список');
    }
    recordMissed(db, reminder, reminder.due_date, scheduledDate);
    const completion = insertCompletion.run(id, completedDate, scheduledDate, actorId);
    const dueDate = nextDue({ ...reminder, due_date: scheduledDate }, completedDate);
    recordSkipped(db, reminder, scheduledDate, completedDate, dueDate);
    // A next due date that has already come stays pending instead of looking completed.
    const checked = reminder.repeat_mode === 'once' || dueDate > today;
    let lastStep = null;
    if (reminder.kind === 'routine') {
      db.prepare('UPDATE routine_steps SET is_checked = ? WHERE reminder_id = ?').run(Number(checked), id);
      lastStep = db.prepare('SELECT id FROM routine_steps WHERE reminder_id = ? ORDER BY position DESC, id DESC').get(id)?.id ?? null;
    }
    db.prepare(`UPDATE reminders SET due_date = ?, notified_date = ?, is_checked = ?,
      previous_due_date = ?, previous_notified_date = ?, last_completion_id = ?, last_completed_step_id = ?,
      notification_cycle = notification_cycle + ?, version = version + 1 WHERE id = ?`)
      .run(dueDate, checked ? null : reminder.notified_date, Number(checked),
        checked ? reminder.due_date : null, checked ? reminder.notified_date : null,
        checked ? Number(completion.lastInsertRowid) : null, checked ? lastStep : null, Number(checked), id);
    db.exec('COMMIT');
    return dueDate;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function completeReminder(db, userId, id, expectedDueDate, today, expectedVersion, startNextCycle = false, actorId = userId) {
  if (typeof startNextCycle !== 'boolean') throw new InputError('Некорректное состояние напоминания');
  db.exec('BEGIN IMMEDIATE');
  try {
    const reminder = db.prepare('SELECT * FROM reminders WHERE id = ? AND user_id = ?').get(id, userId);
    if (!reminder) throw new InputError('Напоминание не найдено');
    if (reminder.due_date !== expectedDueDate || reminder.version !== expectedVersion) throw new InputError('Напоминание уже изменилось. Обновите список');
    if (Boolean(reminder.is_checked) !== startNextCycle) {
      throw new InputError(startNextCycle ? 'Напоминание уже изменилось. Обновите список' : 'Напоминание уже выполнено. Обновите список');
    }
    if (reminder.repeat_mode === 'once' && startNextCycle) throw new InputError('Одноразовое дело уже выполнено');
    if (reminder.kind === 'routine') throw new InputError('Отметьте все шаги рутины');
    const completion = db.prepare('INSERT INTO completions (reminder_id, completed_date, scheduled_date, completed_by) VALUES (?, ?, ?, ?)')
      .run(id, today, reminder.due_date, actorId);
    const dueDate = nextDue(reminder, today);
    recordSkipped(db, reminder, reminder.due_date, today, dueDate);
    db.prepare(`UPDATE reminders SET due_date = ?, notified_date = NULL, is_checked = 1,
      previous_due_date = ?, previous_notified_date = ?, last_completion_id = ?, notification_cycle = notification_cycle + 1,
      version = version + 1 WHERE id = ?`)
      .run(dueDate, reminder.due_date, reminder.notified_date, Number(completion.lastInsertRowid), id);
    db.exec('COMMIT');
    return dueDate;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function uncheckReminder(db, userId, id, expectedDueDate, today, expectedVersion) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const reminder = db.prepare('SELECT * FROM reminders WHERE id = ? AND user_id = ?').get(id, userId);
    if (!reminder) throw new InputError('Напоминание не найдено');
    if (reminder.due_date !== expectedDueDate || reminder.version !== expectedVersion || !reminder.is_checked) {
      throw new InputError('Напоминание уже изменилось. Обновите список');
    }
    let dueDate = reminder.due_date;
    let notifiedDate = reminder.notified_date;
    const undoCompletion = reminder.repeat_mode === 'once' || today < reminder.due_date;
    if (undoCompletion) {
      if (!reminder.previous_due_date || !reminder.last_completion_id) throw new Error('Missing completion history for undo');
      const deleted = db.prepare('DELETE FROM completions WHERE id = ? AND reminder_id = ?')
        .run(reminder.last_completion_id, id);
      if (deleted.changes !== 1) throw new Error('Completion history not found for undo');
      if (userId < 0) db.prepare('DELETE FROM group_notifications WHERE reminder_id = ? AND cycle = ?').run(id, reminder.notification_cycle);
      db.prepare('DELETE FROM missed WHERE reminder_id = ? AND scheduled_date >= ?').run(id, reminder.previous_due_date);
      dueDate = reminder.previous_due_date;
      notifiedDate = reminder.previous_notified_date;
    }
    if (reminder.kind === 'routine') {
      if (undoCompletion) {
        const result = db.prepare('UPDATE routine_steps SET is_checked = 0 WHERE id = ? AND reminder_id = ?')
          .run(reminder.last_completed_step_id, id);
        if (result.changes !== 1) throw new Error('Completed routine step not found for undo');
      } else {
        db.prepare('UPDATE routine_steps SET is_checked = 0 WHERE reminder_id = ?').run(id);
      }
    }
    db.prepare(`UPDATE reminders SET due_date = ?, notified_date = ?, is_checked = 0,
      previous_due_date = NULL, previous_notified_date = NULL, last_completion_id = NULL,
      last_completed_step_id = NULL, notification_cycle = MAX(0, notification_cycle - ?), version = version + 1 WHERE id = ?`)
      .run(dueDate, notifiedDate, Number(undoCompletion), id);
    db.exec('COMMIT');
    return dueDate;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function resetDueRoutines(db, userId, today) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`UPDATE routine_steps SET is_checked = 0 WHERE reminder_id IN
      (SELECT id FROM reminders WHERE user_id = ? AND kind = 'routine' AND repeat_mode != 'once' AND is_checked = 1 AND due_date <= ?)`)
      .run(userId, today);
    db.prepare(`UPDATE reminders SET is_checked = 0, previous_due_date = NULL, previous_notified_date = NULL,
      last_completion_id = NULL, last_completed_step_id = NULL, version = version + 1
      WHERE user_id = ? AND kind = 'routine' AND repeat_mode != 'once' AND is_checked = 1 AND due_date <= ?`).run(userId, today);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function toggleRoutineStep(db, userId, id, stepId, checked, expectedVersion, today, startNextCycle = false, expectedDueDate = null, actorId = userId) {
  if (typeof checked !== 'boolean' || typeof startNextCycle !== 'boolean' ||
      !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
    throw new InputError('Некорректное состояние шага');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const reminder = db.prepare("SELECT * FROM reminders WHERE id = ? AND user_id = ? AND kind = 'routine'").get(id, userId);
    if (!reminder) throw new InputError('Рутина не найдена');
    if (reminder.repeat_mode === 'once' && startNextCycle) throw new InputError('Одноразовая рутина уже выполнена');
    if (reminder.version !== expectedVersion || Boolean(reminder.is_checked) !== startNextCycle ||
        (startNextCycle && (!checked || reminder.due_date !== expectedDueDate))) {
      throw new InputError('Рутина уже изменилась. Обновите список');
    }
    const step = db.prepare('SELECT * FROM routine_steps WHERE id = ? AND reminder_id = ?').get(stepId, id);
    if (!step) throw new InputError('Шаг не найден');
    if (startNextCycle) {
      db.prepare('UPDATE routine_steps SET is_checked = 0 WHERE reminder_id = ?').run(id);
      db.prepare(`UPDATE reminders SET is_checked = 0, previous_due_date = NULL, previous_notified_date = NULL,
        last_completion_id = NULL, last_completed_step_id = NULL WHERE id = ?`).run(id);
    } else if (Boolean(step.is_checked) === checked) throw new InputError('Шаг уже изменился. Обновите список');
    db.prepare('UPDATE routine_steps SET is_checked = ? WHERE id = ?').run(Number(checked), stepId);
    const remaining = db.prepare('SELECT COUNT(*) AS count FROM routine_steps WHERE reminder_id = ? AND is_checked = 0').get(id).count;
    if (remaining === 0) {
      const completion = db.prepare('INSERT INTO completions (reminder_id, completed_date, scheduled_date, completed_by) VALUES (?, ?, ?, ?)')
        .run(id, today, reminder.due_date, actorId);
      const dueDate = nextDue(reminder, today);
      recordSkipped(db, reminder, reminder.due_date, today, dueDate);
      db.prepare(`UPDATE reminders SET due_date = ?, notified_date = NULL, is_checked = 1,
        previous_due_date = ?, previous_notified_date = ?, last_completion_id = ?, last_completed_step_id = ?,
        notification_cycle = notification_cycle + 1, version = version + 1 WHERE id = ?`)
        .run(dueDate, reminder.due_date, reminder.notified_date, Number(completion.lastInsertRowid), stepId, id);
    } else {
      db.prepare('UPDATE reminders SET version = version + 1 WHERE id = ?').run(id);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
