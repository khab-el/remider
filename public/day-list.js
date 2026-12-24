function isFutureRepeat(reminder, date) {
  if (date <= reminder.due_date) return false;
  if (reminder.repeat_mode === 'daily') return true;
  const day = new Date(`${date}T00:00:00Z`);
  if (reminder.repeat_mode === 'weekly') {
    return day.getUTCDay() === new Date(`${reminder.due_date}T00:00:00Z`).getUTCDay();
  }
  if (reminder.repeat_mode === 'monthly') {
    const last = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate();
    return day.getUTCDate() === Math.min(reminder.month_day, last);
  }
  if (reminder.repeat_mode === 'completion' && Number.isInteger(reminder.interval_days) && reminder.interval_days > 0) {
    const elapsed = day.valueOf() - new Date(`${reminder.due_date}T00:00:00Z`).valueOf();
    return elapsed % (reminder.interval_days * 86400000) === 0;
  }
  return reminder.repeat_mode === 'weekdays' && reminder.weekdays.includes(day.getUTCDay());
}

export function completionDisplayDate(completion) {
  return completion.scheduled_date > completion.completed_date ? completion.scheduled_date : completion.completed_date;
}

export function dayEntries(reminders, completions, today, selectedDate) {
  const entries = [];
  const byId = new Map(reminders.map(reminder => [reminder.id, reminder]));
  for (const reminder of reminders) {
    if (reminder.repeat_mode === 'once' && reminder.is_checked) continue;
    const alreadyShown = completions.some(completion => completion.reminder_id === reminder.id &&
      completionDisplayDate(completion) === reminder.due_date && reminder.due_date === selectedDate &&
      (selectedDate > today || completion.completed_date === today));
    if (!alreadyShown && (reminder.due_date === selectedDate || (selectedDate === today && reminder.due_date < today))) {
      entries.push({ reminder, completion: null });
    } else if (selectedDate > today && isFutureRepeat(reminder, selectedDate) &&
        !completions.some(completion => completion.reminder_id === reminder.id && completion.scheduled_date === selectedDate)) {
      entries.push({ reminder, completion: null, forecast: true });
    }
  }
  for (const completion of completions) {
    const displayDate = completionDisplayDate(completion);
    const reminder = byId.get(completion.reminder_id);
    if (reminder && reminder.repeat_mode !== 'once' && reminder.due_date === selectedDate && displayDate === selectedDate &&
        selectedDate <= today && completion.completed_date < today) continue;
    if (displayDate === selectedDate) {
      if (reminder) entries.push({ reminder, completion });
    }
  }
  return entries;
}

export function calendarEntries(reminders, completions, today, date) {
  const entries = dayEntries(reminders, completions, today, date).filter(entry => !entry.completion);
  const byId = new Map(reminders.map(reminder => [reminder.id, reminder]));
  for (const completion of completions) {
    const reminder = byId.get(completion.reminder_id);
    if (reminder && completion.completed_date === date) entries.push({ reminder, completion });
  }
  return entries;
}
