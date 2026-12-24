import test from 'node:test';
import assert from 'node:assert/strict';
import { calendarEntries, dayEntries } from '../public/day-list.js';

test('day list shows overdue completions on their actual date and early completions on their scheduled date', () => {
  const reminders = [
    { id: 1, kind: 'task', due_date: '2026-01-03' },
    { id: 2, kind: 'routine', due_date: '2026-01-06' },
    { id: 3, kind: 'task', due_date: '2026-01-10' },
    { id: 4, kind: 'routine', due_date: '2026-01-11' },
  ];
  const completions = [
    { id: 1, reminder_id: 3, scheduled_date: '2026-01-06', completed_date: '2026-01-05' },
    { id: 2, reminder_id: 4, scheduled_date: '2026-01-02', completed_date: '2026-01-05' },
    { id: 3, reminder_id: 4, scheduled_date: null, completed_date: '2026-01-04' },
  ];
  const entries = date => dayEntries(reminders, completions, '2026-01-05', date)
    .map(({ reminder, completion }) => [reminder.id, completion?.id ?? null]);
  assert.deepEqual(entries('2026-01-02'), []);
  assert.deepEqual(entries('2026-01-03'), [[1, null]]);
  assert.deepEqual(entries('2026-01-04'), [[4, 3]]);
  assert.deepEqual(entries('2026-01-05'), [[1, null], [4, 2]]);
  assert.deepEqual(entries('2026-01-06'), [[2, null], [3, 1]]);
  assert.deepEqual(entries('2026-01-07'), []);
});

test('late completions remain on their actual day after today changes', () => {
  const reminders = [
    { id: 1, kind: 'task', due_date: '2026-01-12' },
    { id: 2, kind: 'routine', due_date: '2026-01-12' },
  ];
  const completions = reminders.map(reminder => ({
    id: reminder.id, reminder_id: reminder.id, scheduled_date: '2026-01-05', completed_date: '2026-01-07',
  }));
  assert.deepEqual(dayEntries(reminders, completions, '2026-01-08', '2026-01-05'), []);
  assert.deepEqual(dayEntries(reminders, completions, '2026-01-08', '2026-01-07')
    .map(entry => entry.reminder.id), [1, 2]);
});

test('an early completion does not duplicate its next occurrence on the same future date', () => {
  const reminders = [{ id: 1, due_date: '2026-01-06' }];
  const completions = [{ id: 1, reminder_id: 1, scheduled_date: '2026-01-06', completed_date: '2026-01-05' }];
  assert.deepEqual(dayEntries(reminders, completions, '2026-01-05', '2026-01-06')
    .map(entry => entry.completion?.id ?? null), [1]);
  assert.deepEqual(dayEntries(reminders, completions, '2026-01-06', '2026-01-06')
    .map(entry => entry.completion?.id ?? null), [null]);
});

test('future repeats are forecasts including intervals from the current due date', () => {
  const reminders = [
    { id: 1, due_date: '2026-01-05', repeat_mode: 'daily' },
    { id: 2, due_date: '2026-01-05', repeat_mode: 'weekly' },
    { id: 3, due_date: '2026-01-05', repeat_mode: 'weekdays', weekdays: [2, 4] },
    { id: 4, due_date: '2026-01-05', repeat_mode: 'completion', interval_days: 5 },
    { id: 5, due_date: '2026-01-05', repeat_mode: 'once' },
  ];
  const entries = date => dayEntries(reminders, [], '2026-01-05', date).map(entry => [entry.reminder.id, entry.forecast ?? false]);
  assert.deepEqual(entries('2026-01-05'), [[1, false], [2, false], [3, false], [4, false], [5, false]]);
  assert.deepEqual(entries('2026-01-06'), [[1, true], [3, true]]);
  assert.deepEqual(entries('2026-01-07'), [[1, true]]);
  assert.deepEqual(entries('2026-01-10'), [[1, true], [4, true]]);
  assert.deepEqual(entries('2026-01-12'), [[1, true], [2, true]]);
});

test('monthly forecasts use the day of month or the last day of a short month', () => {
  const reminder = { id: 1, due_date: '2026-01-31', repeat_mode: 'monthly', month_day: 31 };
  for (const [date, expected] of [['2026-02-28', true], ['2026-02-27', false], ['2026-03-31', true], ['2026-03-28', false]]) {
    assert.equal(dayEntries([reminder], [], '2026-01-20', date).length === 1, expected, date);
  }
});

test('completion-based forecasts shift with the current due date after early or late completion', () => {
  for (const dueDate of ['2026-01-10', '2026-01-12']) {
    const reminder = { id: 1, due_date: dueDate, repeat_mode: 'completion', interval_days: 5 };
    const dates = dueDate === '2026-01-10' ? ['2026-01-15', '2026-01-17'] : ['2026-01-17', '2026-01-15'];
    assert.equal(dayEntries([reminder], [], '2026-01-07', dates[0])[0].forecast, true);
    assert.deepEqual(dayEntries([reminder], [], '2026-01-07', dates[1]), []);
    assert.equal(calendarEntries([reminder], [], '2026-01-07', dates[0])[0].forecast, true);
  }
});

test('completed one-time reminders appear only as completions and can be found after their due date', () => {
  const reminder = { id: 1, due_date: '2026-01-05', repeat_mode: 'once', is_checked: 1 };
  const completion = { id: 2, reminder_id: 1, scheduled_date: '2026-01-05', completed_date: '2026-01-05' };
  assert.deepEqual(dayEntries([reminder], [completion], '2026-01-10', '2026-01-05').map(entry => entry.completion.id), [2]);
  assert.deepEqual(dayEntries([reminder], [completion], '2026-01-10', '2026-01-10'), []);
  assert.deepEqual(calendarEntries([reminder], [completion], '2026-01-10', '2026-01-05').map(entry => entry.completion.id), [2]);
  assert.deepEqual(calendarEntries([reminder], [completion], '2026-01-10', '2026-01-15'), []);
});

test('calendar shows early one-time completions on their actual date, not as an upcoming event', () => {
  const reminder = { id: 1, due_date: '2026-01-10', repeat_mode: 'once', is_checked: 1 };
  const completion = { id: 2, reminder_id: 1, scheduled_date: '2026-01-10', completed_date: '2026-01-05' };
  assert.equal(calendarEntries([reminder], [completion], '2026-01-06', '2026-01-05')[0].completion.id, 2);
  assert.deepEqual(calendarEntries([reminder], [completion], '2026-01-06', '2026-01-10'), []);
});
