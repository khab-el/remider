import { createHash, randomBytes } from 'node:crypto';
import { InputError } from './core.js';

const hashToken = token => createHash('sha256').update(token).digest('hex');

export function saveProfile(db, user) {
  const name = [user.first_name, user.last_name].filter(part => typeof part === 'string').join(' ').trim().slice(0, 120);
  if (!name && !user.username && db.prepare('SELECT 1 FROM telegram_profiles WHERE user_id = ?').get(user.id)) return;
  const displayName = name || (typeof user.username === 'string' && user.username ? `@${user.username.slice(0, 100)}` : `Участник ${user.id}`);
  db.prepare(`INSERT INTO telegram_profiles (user_id, display_name) VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET display_name = excluded.display_name`).run(user.id, displayName);
}

export function listGroups(db, userId) {
  return db.prepare(`SELECT g.id, g.name, g.owner_id, COUNT(all_members.user_id) AS member_count
    FROM shared_groups g JOIN group_members m ON m.group_id = g.id AND m.user_id = ?
    JOIN group_members all_members ON all_members.group_id = g.id
    GROUP BY g.id ORDER BY g.name, g.id`).all(userId);
}

export function requireMembership(db, groupId, userId) {
  if (!Number.isSafeInteger(groupId) || groupId <= 0 ||
      !db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?').get(groupId, userId)) {
    throw new InputError('Группа не найдена или у вас нет доступа');
  }
}

export function createGroup(db, userId, name) {
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 60) throw new InputError('Укажите название группы до 60 символов');
  db.exec('BEGIN IMMEDIATE');
  try {
    const id = Number(db.prepare('INSERT INTO shared_groups (name, owner_id) VALUES (?, ?)').run(name.trim(), userId).lastInsertRowid);
    db.prepare('INSERT INTO group_members (group_id, user_id) VALUES (?, ?)').run(id, userId);
    db.exec('COMMIT');
    return id;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function createInvite(db, groupId, userId, now = Date.now()) {
  requireMembership(db, groupId, userId);
  const token = randomBytes(24).toString('base64url');
  db.prepare('DELETE FROM group_invites WHERE expires_at <= ?').run(now);
  db.prepare('INSERT INTO group_invites (token_hash, group_id, created_by, expires_at) VALUES (?, ?, ?, ?)')
    .run(hashToken(token), groupId, userId, now + 7 * 86400000);
  return token;
}

export function joinGroup(db, token, userId, now = Date.now()) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(token)) throw new InputError('Приглашение недействительно или истекло');
  db.exec('BEGIN IMMEDIATE');
  try {
    const invite = db.prepare(`SELECT i.group_id, i.used_by, g.name FROM group_invites i JOIN shared_groups g ON g.id = i.group_id
      WHERE i.token_hash = ? AND i.expires_at > ? AND (i.used_by IS NULL OR i.used_by = ?)`).get(hashToken(token), now, userId);
    if (!invite) throw new InputError('Приглашение недействительно или истекло');
    if (invite.used_by !== null && !db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?').get(invite.group_id, userId)) {
      throw new InputError('Приглашение недействительно или истекло');
    }
    const result = db.prepare('INSERT OR IGNORE INTO group_members (group_id, user_id) VALUES (?, ?)').run(invite.group_id, userId);
    if (result.changes) db.prepare('UPDATE group_invites SET used_by = ? WHERE token_hash = ?').run(userId, hashToken(token));
    db.exec('COMMIT');
    return { group_id: invite.group_id, name: invite.name, joined: Boolean(result.changes) };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function leaveGroup(db, groupId, userId) {
  requireMembership(db, groupId, userId);
  const group = db.prepare('SELECT owner_id FROM shared_groups WHERE id = ?').get(groupId);
  if (group.owner_id === userId) throw new InputError('Создатель может удалить группу, но не выйти из неё');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM group_notifications WHERE user_id = ? AND reminder_id IN (SELECT id FROM reminders WHERE user_id = ?)')
      .run(userId, -groupId);
    db.prepare('DELETE FROM group_invites WHERE group_id = ? AND created_by = ?').run(groupId, userId);
    db.prepare('DELETE FROM group_members WHERE group_id = ? AND user_id = ?').run(groupId, userId);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function deleteGroup(db, groupId, userId) {
  requireMembership(db, groupId, userId);
  if (db.prepare('SELECT owner_id FROM shared_groups WHERE id = ?').get(groupId).owner_id !== userId) {
    throw new InputError('Удалить группу может только её создатель');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM reminders WHERE user_id = ?').run(-groupId);
    db.prepare('DELETE FROM categories WHERE user_id = ?').run(-groupId);
    db.prepare('DELETE FROM wishes WHERE user_id = ?').run(-groupId);
    db.prepare('DELETE FROM shared_groups WHERE id = ?').run(groupId);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function groupStats(db, groupId, userId) {
  requireMembership(db, groupId, userId);
  const members = db.prepare(`SELECT people.user_id,
      COALESCE(p.display_name, 'Участник ' || people.user_id) AS name,
      EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = ? AND m.user_id = people.user_id) AS is_member,
      COUNT(c.id) AS completed
    FROM (SELECT user_id FROM group_members WHERE group_id = ?
      UNION SELECT c.completed_by AS user_id FROM completions c JOIN reminders r ON r.id = c.reminder_id
        WHERE r.user_id = ? AND c.completed_by IS NOT NULL) people
    LEFT JOIN telegram_profiles p ON p.user_id = people.user_id
    LEFT JOIN completions c ON c.completed_by = people.user_id AND c.reminder_id IN (SELECT id FROM reminders WHERE user_id = ?)
    GROUP BY people.user_id ORDER BY completed DESC, name`).all(groupId, groupId, -groupId, -groupId);
  return { total: members.reduce((sum, member) => sum + member.completed, 0), members };
}
