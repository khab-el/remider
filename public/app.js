import { calendarEntries, completionDisplayDate, dayEntries } from './day-list.js';

const tg = window.Telegram?.WebApp;
tg?.ready();
tg?.expand();

const $ = selector => document.querySelector(selector);
const form = $('#add-form');
const dialog = $('#add-dialog');
const settingsForm = $('#settings-form');
const categoryDialog = $('#category-dialog');
const categoryForm = $('#category-form');
const groupForm = $('#group-form');
const scopeSelect = $('#scope-select');
const wishForm = $('#wish-form');
const wishImages = new Map();
function updateVisibleViewport() {
  const viewport = window.visualViewport;
  if (!viewport) return;
  document.documentElement.style.setProperty('--viewport-height', `${viewport.height}px`);
  document.documentElement.style.setProperty('--viewport-top', `${viewport.offsetTop}px`);
}
// On touch screens autofocus opens the keyboard and makes iOS scroll the sheet away.
function openDialog(target, field) {
  target.showModal();
  target.scrollTop = 0;
  if (matchMedia('(pointer: fine)').matches) field.focus({ preventScroll: true });
}
window.visualViewport?.addEventListener('resize', updateVisibleViewport);
window.visualViewport?.addEventListener('scroll', updateVisibleViewport);
updateVisibleViewport();
let state = { reminders: [], completions: [], missed: [], wishes: [], today: '' };
let selectedGroup = '';
let selectedDate = '';
let month = '';
let settingsInitialized = false;
let reloadSequence = 0;
const groupInvitations = new Map();

function showError(message) {
  const element = $('#error');
  element.textContent = message;
  element.hidden = !message;
}

function requestHeaders() {
  return { 'x-telegram-init-data': tg?.initData || '', ...(selectedGroup ? { 'x-group-id': selectedGroup } : {}) };
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'content-type': 'application/json', ...requestHeaders() },
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Ошибка запроса');
  return result;
}

async function reload() {
  const sequence = ++reloadSequence;
  const group = selectedGroup;
  const nextState = await api('/api/reminders');
  if (sequence !== reloadSequence || group !== selectedGroup) return;
  state = nextState;
  $('#demo-notice').hidden = !state.demo;
  settingsForm.querySelector('option[value="voice"]').disabled = !state.voiceAvailable;
  $('#voice-unavailable').hidden = state.voiceAvailable;
  if (!settingsInitialized) {
    settingsForm.elements.notifyTime.value = state.settings.notifyTime;
    settingsForm.elements.timeZone.value = state.settings.timeZone;
    settingsForm.elements.notifyFormat.value = state.settings.notifyFormat;
    settingsInitialized = true;
  }
  if (!selectedDate) selectedDate = state.today;
  if (!month) month = state.today.slice(0, 7);
  if (!form.elements.dueDate.value) form.elements.dueDate.value = state.today;
  render();
}

function text(tag, value, className = '') {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  return element;
}

function formatDate(date) {
  return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${date}T00:00:00Z`));
}

function renderList() {
  const root = $('#reminder-list');
  root.replaceChildren();
  const groups = new Map();
  const entries = dayEntries(state.reminders, state.completions, state.today, selectedDate);
  $('#reminder-count').textContent = `${entries.length} всего`;
  for (const entry of entries) {
    const { reminder } = entry;
    const group = reminder.group_name;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(entry);
  }
  $('#group-options').replaceChildren(...state.categories
    .map(category => { const option = document.createElement('option'); option.value = category.name; return option; }));
  if (!groups.size) root.append(text('p', 'На этот день дел и рутин нет', 'empty'));
  for (const [group, items] of groups) {
    const heading = text('h2', '', 'group-title');
    const category = state.categories.find(item => item.name === group);
    if (category) {
      const dot = text('span', '', 'category-dot');
      dot.style.backgroundColor = category.color;
      heading.append(dot);
    }
    heading.append(document.createTextNode(group || 'Без группы'));
    root.append(heading);
    for (const { reminder, completion, forecast } of items) {
      root.append(reminder.kind === 'routine'
        ? routineCard(reminder, forecast ? 'forecast' : completion ? 'completed' : 'pending', completion)
        : taskCard(reminder, completion, forecast));
    }
  }
}

function canUndo(reminder, completion) {
  return Boolean(completion && reminder.is_checked && reminder.last_completion_id === completion.id &&
    (reminder.repeat_mode === 'once' || state.today < reminder.due_date));
}

function taskCard(reminder, completion, forecast = false, management = false) {
  const card = document.createElement('article');
  card.className = 'card routine-card';
  const heading = document.createElement('div');
  heading.className = 'routine-heading';
  const title = document.createElement('div');
  title.className = 'item-main';
  title.append(text('h2', reminder.title));
  const due = forecast ? selectedDate : completion && !management ? completionDisplayDate(completion) : reminder.due_date;
  const prefix = (!completion || management) && !(reminder.repeat_mode === 'once' && reminder.is_checked) && due < state.today ? 'Просрочено · ' : '';
  title.append(text('div', `${prefix}${formatDate(due)} · ${repeatDescription(reminder)}${reminder.reminder_time ? ` · ${reminder.reminder_time}` : ''}`, `item-detail${prefix ? ' overdue' : ''}`));
  const edit = text('button', 'Изменить', 'edit-button');
  edit.type = 'button';
  edit.setAttribute('aria-label', `Изменить: ${reminder.title}`);
  edit.addEventListener('click', () => openForm(reminder));
  heading.append(title, edit);
  card.append(heading);
  const line = document.createElement('div');
  line.className = 'routine-step task-status';
  const checked = management ? Boolean(reminder.is_checked) : Boolean(completion);
  const check = text('button', checked ? '✓' : '', 'check');
  check.type = 'button';
  check.setAttribute('role', 'checkbox');
  check.setAttribute('aria-checked', String(checked));
  const action = checked ? (management && due <= state.today && reminder.repeat_mode !== 'once' ? 'Начать новый цикл' : 'Отменить выполнение') : 'Отметить выполненным';
  check.setAttribute('aria-label', `${action}: ${reminder.title}`);
  check.disabled = forecast || (!management && Boolean(completion) && !canUndo(reminder, completion));
  check.addEventListener('click', async () => {
    if (checked) return uncheck(reminder);
    check.disabled = true;
    try {
      await api(`/api/reminders/${reminder.id}/complete`, { method: 'POST', body: JSON.stringify({
        dueDate: reminder.due_date, version: reminder.version, startNextCycle: Boolean(reminder.is_checked),
      }) });
      showError('');
      await reload();
    } catch (error) {
      showError(error.message);
      check.disabled = false;
    }
  });
  line.append(check, text('span', forecast ? 'Прогноз повтора — пока нельзя выполнить' : checked ? 'Выполнено' : 'Отметить выполненным'));
  card.append(line);
  if (management && checked && due <= state.today && reminder.repeat_mode !== 'once') {
    card.append(text('div', 'Снимите галочку, чтобы начать новый цикл', 'item-detail'));
  }
  const remove = text('button', 'Удалить дело', 'delete-text');
  remove.type = 'button';
  remove.setAttribute('aria-label', `Удалить: ${reminder.title}`);
  remove.addEventListener('click', () => removeReminder(reminder));
  card.append(remove);
  return card;
}

function repeatDescription(reminder) {
  if (reminder.repeat_mode === 'once') return 'без повторения';
  if (reminder.repeat_mode === 'daily') return 'каждый день';
  if (reminder.repeat_mode === 'weekly') return 'каждую неделю';
  if (reminder.repeat_mode === 'monthly') return `каждый месяц ${reminder.month_day}-го`;
  if (reminder.repeat_mode === 'weekdays') {
    const days = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
    return reminder.weekdays.map(day => days[day]).join(', ');
  }
  return `каждые ${reminder.interval_days} дн. после выполнения`;
}

function renderOverview() {
  const selected = state.groups.find(group => String(group.id) === selectedGroup);
  $('#today-label').textContent = selected ? `${selected.name} · ${formatDate(state.today)}` : formatDate(state.today);
  $('#scope-heading').textContent = selected ? `Дела группы «${selected.name}»` : 'Мои дела';
  $('#selected-day-label').textContent = formatDate(selectedDate);
  const next = $('#next-card');
  next.replaceChildren(text('p', 'Ближайший срок', 'eyebrow'));
  const reminder = state.reminders.find(item => item.repeat_mode !== 'once' || !item.is_checked);
  if (reminder) {
    next.append(text('p', reminder.title, 'next-title'));
    next.append(text('div', `${formatDate(reminder.due_date)}${reminder.group_name ? ` · ${reminder.group_name}` : ''}`, 'next-detail'));
  } else {
    next.append(text('p', 'Пока всё свободно', 'next-title'));
    next.append(text('div', 'Добавьте первое напоминание', 'next-detail'));
  }
  const strip = $('#week-strip');
  strip.replaceChildren();
  const selectedDay = new Date(`${selectedDate}T00:00:00Z`);
  const first = (selectedDay.getUTCDay() + 6) % 7;
  for (let i = 0; i < 7; i++) {
    const date = new Date(selectedDay);
    date.setUTCDate(date.getUTCDate() - first + i);
    const key = date.toISOString().slice(0, 10);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'week-day';
    button.setAttribute('aria-label', formatDate(key));
    button.setAttribute('aria-pressed', String(key === selectedDate));
    if (key === state.today) button.classList.add('today');
    if (key === selectedDate) button.classList.add('selected');
    if (dayEntries(state.reminders, state.completions, state.today, key).length) button.classList.add('has-events');
    button.append(text('span', new Intl.DateTimeFormat('ru-RU', { weekday: 'short', timeZone: 'UTC' }).format(date)),
      text('strong', String(date.getUTCDate())), text('span', '', 'week-dot'));
    button.addEventListener('click', () => {
      selectedDate = key;
      month = key.slice(0, 7);
      renderOverview();
      renderList();
      renderCalendar();
    });
    strip.append(button);
  }
}

function renderCalendar() {
  $('#calendar-history-note').textContent = `Выполнения показаны только за ${state.today.slice(0, 4)} год.`;
  const [year, monthNumber] = month.split('-').map(Number);
  $('#month-label').textContent = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(Date.UTC(year, monthNumber - 1, 1)));
  const calendar = $('#calendar');
  calendar.replaceChildren(...['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'].map(day => text('div', day, 'weekday')));
  const firstDay = new Date(Date.UTC(year, monthNumber - 1, 1)).getUTCDay();
  for (let i = 0; i < (firstDay + 6) % 7; i++) calendar.append(document.createElement('div'));
  const days = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  for (let day = 1; day <= days; day++) {
    const date = `${month}-${String(day).padStart(2, '0')}`;
    const button = text('button', String(day), 'day');
    button.type = 'button';
    if (date === state.today) button.classList.add('today');
    if (date === selectedDate) button.classList.add('selected');
    if (calendarEntries(state.reminders, state.completions, state.today, date).length) button.classList.add('has-events');
    button.addEventListener('click', () => { selectedDate = date; renderOverview(); renderList(); renderCalendar(); });
    calendar.append(button);
  }
  const summary = $('#day-summary');
  summary.replaceChildren(text('h2', formatDate(selectedDate)));
  const entries = calendarEntries(state.reminders, state.completions, state.today, selectedDate);
  if (!entries.length) summary.append(text('p', 'Нет событий', 'empty'));
  for (const { reminder, completion, forecast } of entries) {
    summary.append(text('p', `${completion ? '✓' : '○'} ${reminder.title}${reminder.group_name ? ` · ${reminder.group_name}` : ''}${forecast ? ' · прогноз' : ''}`));
  }
}

function renderRoutines() {
  const root = $('#routine-list');
  root.replaceChildren();
  const tasks = state.reminders.filter(item => item.kind === 'task');
  const routines = state.reminders.filter(item => item.kind === 'routine');
  if (!tasks.length && !routines.length) root.append(text('p', 'Пока нет дел и рутин', 'empty'));
  if (tasks.length) {
    root.append(text('h2', 'Базовые дела', 'group-title'));
    for (const reminder of tasks) root.append(taskCard(reminder, null, false, true));
  }
  if (routines.length) root.append(text('h2', 'Рутины', 'group-title'));
  for (const reminder of routines) root.append(routineCard(reminder, 'management'));
}

function routineCard(reminder, mode, completion = null) {
    const card = document.createElement('article');
    card.className = 'card routine-card';
    const heading = document.createElement('div');
    heading.className = 'routine-heading';
    const title = document.createElement('div');
    title.className = 'item-main';
    const due = mode === 'forecast' ? selectedDate : completion ? completionDisplayDate(completion) : reminder.due_date;
    const prefix = mode === 'pending' && due < state.today ? 'Просрочено · ' : '';
    title.append(text('h2', reminder.title), text('div', `${prefix}${formatDate(due)} · ${repeatDescription(reminder)}${reminder.reminder_time ? ` · ${reminder.reminder_time}` : ''}`, `item-detail${prefix ? ' overdue' : ''}`));
    const edit = text('button', 'Изменить', 'edit-button');
    edit.type = 'button';
    edit.setAttribute('aria-label', `Изменить рутину: ${reminder.title}`);
    edit.addEventListener('click', () => openForm(reminder));
    heading.append(title, edit);
    card.append(heading);
    const stats = reminder.stats;
    card.append(text('div', `Последние 7 дней: ${stats.week} · Серия: ${stats.streak} дн.`, 'routine-stats'));
    if (mode === 'forecast') card.append(text('div', 'Прогноз повтора — пока нельзя выполнить', 'item-detail'));
    const steps = document.createElement('div');
    steps.className = 'routine-steps';
    const showSteps = mode !== 'completed' || (reminder.is_checked && reminder.last_completion_id === completion.id);
    for (const step of showSteps ? reminder.steps : []) {
      const line = document.createElement('div');
      line.className = 'routine-step';
      const stepChecked = mode === 'forecast' || (mode === 'pending' && reminder.is_checked) ? false : Boolean(step.is_checked);
      const check = text('button', stepChecked ? '✓' : '', 'check');
      check.type = 'button';
      check.setAttribute('role', 'checkbox');
      check.setAttribute('aria-checked', String(stepChecked));
      check.setAttribute('aria-label', `${step.title}: ${reminder.title}`);
      check.disabled = mode === 'completed' || mode === 'forecast' || (mode === 'management' && Boolean(reminder.is_checked));
      check.addEventListener('click', async () => {
        check.disabled = true;
        try {
          await api(`/api/routines/${reminder.id}/steps/${step.id}`, {
            method: 'POST', body: JSON.stringify({ checked: !stepChecked, version: reminder.version,
              startNextCycle: mode === 'pending' && Boolean(reminder.is_checked), dueDate: reminder.due_date }),
          });
          showError('');
          await reload();
        } catch (error) {
          showError(error.message);
          check.disabled = false;
        }
      });
      line.append(check, text('span', step.title));
      steps.append(line);
    }
    if (showSteps) card.append(steps);
    else card.append(text('div', 'Выполнено', 'item-detail'));
    if ((mode === 'management' && reminder.is_checked && (reminder.repeat_mode === 'once' || state.today < reminder.due_date)) || canUndo(reminder, completion)) {
      const undo = text('button', 'Отменить выполнение', 'restore-button');
      undo.type = 'button';
      undo.addEventListener('click', () => uncheck(reminder));
      card.append(undo);
    }
    const remove = text('button', 'Удалить рутину', 'delete-text');
    remove.type = 'button';
    remove.addEventListener('click', () => removeReminder(reminder));
    card.append(remove);
    return card;
}

async function uncheck(reminder) {
  try {
    await api(`/api/reminders/${reminder.id}/uncheck`, {
      method: 'POST', body: JSON.stringify({ dueDate: reminder.due_date, version: reminder.version }),
    });
    showError('');
    await reload();
  } catch (error) { showError(error.message); }
}

async function removeReminder(reminder) {
  if (!window.confirm('Удалить напоминание и историю его выполнения?')) return;
  try {
    await api(`/api/reminders/${reminder.id}`, { method: 'DELETE' });
    showError('');
    await reload();
  } catch (error) { showError(error.message); }
}

function missedItem(missed) {
  const reminder = state.reminders.find(r => r.id === missed.reminder_id);
  const item = document.createElement('div');
  item.className = 'item history-item missed-item';
  const details = document.createElement('div');
  details.className = 'item-main';
  details.append(text('div', reminder?.title || 'Удалённое дело', 'item-title'));
  details.append(text('div', `Пропущено · ${reminder?.kind === 'routine' ? 'Рутина' : 'Дело'}${reminder?.group_name ? ` · ${reminder.group_name}` : ''}`, 'item-detail'));
  const weekAgo = new Date(`${state.today}T00:00:00Z`);
  weekAgo.setUTCDate(weekAgo.getUTCDate() - 7);
  if (reminder && missed.scheduled_date >= weekAgo.toISOString().slice(0, 10)) {
    const row = document.createElement('div');
    row.className = 'missed-actions';
    const date = document.createElement('input');
    date.type = 'date';
    date.min = missed.scheduled_date;
    date.max = state.today;
    date.value = missed.scheduled_date;
    date.setAttribute('aria-label', `Дата выполнения: ${reminder.title}`);
    const done = text('button', 'Выполнено', 'restore-button');
    done.type = 'button';
    done.addEventListener('click', async () => {
      done.disabled = true;
      try {
        await api(`/api/reminders/${reminder.id}/missed`, { method: 'POST', body: JSON.stringify({
          scheduledDate: missed.scheduled_date, completedDate: date.value, version: reminder.version,
        }) });
        showError('');
        await reload();
      } catch (error) {
        showError(error.message);
        done.disabled = false;
      }
    });
    row.append(date, done);
    details.append(row);
  }
  item.append(text('span', '✕', 'missed-mark'), details);
  return item;
}

function renderHistory() {
  $('#history-period').textContent = `История за ${state.today.slice(0, 4)} год`;
  const root = $('#history-list');
  root.replaceChildren();
  const entries = [
    ...state.completions.map(completion => ({ date: completion.completed_date, completion })),
    ...state.missed.map(missed => ({ date: missed.scheduled_date, missed })),
  ].sort((a, b) => b.date.localeCompare(a.date));
  if (!entries.length) root.append(text('p', 'Здесь появятся выполненные и пропущенные дела и рутины', 'empty'));
  let day = '';
  for (const { date, completion, missed } of entries) {
    if (day !== date) {
      day = date;
      root.append(text('h2', formatDate(day), 'group-title'));
    }
    if (missed) {
      root.append(missedItem(missed));
      continue;
    }
    const item = document.createElement('div');
    item.className = 'item history-item';
    const details = document.createElement('div');
    details.className = 'item-main';
    details.append(text('div', completion.title, 'item-title'));
    details.append(text('div', `${completion.kind === 'routine' ? 'Рутина' : 'Дело'}${completion.group_name ? ` · ${completion.group_name}` : ''}${selectedGroup && completion.completed_by_name ? ` · ${completion.completed_by_name}` : ''}${completion.scheduled_date && completion.scheduled_date !== completion.completed_date ? ` · срок ${formatDate(completion.scheduled_date)}` : ''}`, 'item-detail'));
    item.append(text('span', '✓'), details);
    const reminder = state.reminders.find(r => r.id === completion.reminder_id);
    if (reminder && canUndo(reminder, completion)) {
      const restore = text('button', 'Отменить', 'restore-button');
      restore.type = 'button';
      restore.setAttribute('aria-label', `Отменить выполнение: ${completion.title}`);
      restore.addEventListener('click', () => uncheck(reminder));
      item.append(restore);
    }
    root.append(item);
  }
}

function openCategory(category = null) {
  categoryForm.reset();
  categoryForm.dataset.id = category?.id || '';
  categoryForm.elements.name.value = category?.name || '';
  categoryForm.elements.color.value = category?.color || '#8e6eeb';
  $('#category-error').hidden = true;
  openDialog(categoryDialog, categoryForm.elements.name);
}

function renderCategories() {
  const root = $('#category-list');
  root.replaceChildren();
  if (!state.categories.length) root.append(text('p', 'Категорий пока нет', 'empty'));
  for (const category of state.categories) {
    const item = document.createElement('div');
    item.className = 'item history-item';
    const dot = text('span', '', 'category-dot');
    dot.style.backgroundColor = category.color;
    const name = text('span', category.name, 'item-main');
    const edit = text('button', 'Изменить', 'edit-button');
    edit.type = 'button';
    edit.setAttribute('aria-label', `Изменить категорию: ${category.name}`);
    edit.addEventListener('click', () => openCategory(category));
    item.append(dot, name, edit);
    root.append(item);
  }
}

function renderGroups() {
  const personal = document.createElement('option');
  personal.value = '';
  personal.textContent = 'Личные дела';
  const options = state.groups.map(group => {
    const option = document.createElement('option');
    option.value = String(group.id);
    option.textContent = group.name;
    return option;
  });
  scopeSelect.replaceChildren(personal, ...options);
  scopeSelect.value = selectedGroup;
  const root = $('#shared-group-list');
  root.replaceChildren();
  if (!state.groups.length) root.append(text('p', 'Общих групп пока нет', 'empty'));
  for (const group of state.groups) {
    const card = document.createElement('div');
    card.className = 'card shared-group';
    const info = text('div', `${group.name} · участников: ${group.member_count}`, 'item-title');
    const actions = document.createElement('div');
    actions.className = 'group-actions';
    const open = text('button', 'Открыть', 'edit-button');
    open.type = 'button';
    open.addEventListener('click', () => switchGroup(String(group.id)));
    const invite = text('button', 'Пригласить', 'edit-button');
    invite.type = 'button';
    const invitation = groupInvitations.get(group.id) ?? { pending: false, url: '', error: '' };
    groupInvitations.set(group.id, invitation);
    invite.disabled = invitation.pending;
    invite.addEventListener('click', async () => {
      invitation.pending = true;
      invitation.error = '';
      renderGroups();
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      try {
        const result = await api(`/api/groups/${group.id}/invite`, {
          method: 'POST', signal: controller.signal,
        });
        invitation.url = result.url;
      } catch (error) {
        invitation.error = error.name === 'AbortError'
          ? 'Сервер не ответил. Проверьте соединение и попробуйте ещё раз.'
          : error.message;
      } finally {
        clearTimeout(timeout);
        invitation.pending = false;
        renderGroups();
      }
    });
    const owner = group.owner_id === state.userId;
    const remove = text('button', owner ? 'Удалить группу' : 'Выйти', 'delete-text');
    remove.type = 'button';
    remove.addEventListener('click', async () => {
      const message = owner ? 'Удалить группу, все её дела и историю для всех участников?' : 'Выйти из группы? Её дела больше не будут вам доступны.';
      if (!window.confirm(message)) return;
      remove.disabled = true;
      try {
        await api(owner ? `/api/groups/${group.id}` : `/api/groups/${group.id}/leave`, { method: owner ? 'DELETE' : 'POST' });
        if (selectedGroup === String(group.id)) selectedGroup = '';
        showError('');
        await reload();
      } catch (error) { showError(error.message); remove.disabled = false; }
    });
    actions.append(open, invite, remove);
    const inviteArea = document.createElement('div');
    inviteArea.className = 'invite-area';
    if (invitation.pending) inviteArea.append(text('p', 'Создаём приглашение…', 'hint'));
    if (invitation.error) {
      const error = text('p', invitation.error, 'error');
      error.setAttribute('role', 'alert');
      inviteArea.append(error);
    }
    if (invitation.url) {
      const field = document.createElement('input');
      field.readOnly = true;
      field.value = invitation.url;
      field.setAttribute('aria-label', 'Одноразовая ссылка-приглашение');
      const note = text('p', 'Одноразовая ссылка действует 7 дней. Передайте её одному участнику.', 'hint');
      const share = text('button', 'Поделиться в Telegram', 'edit-button');
      share.type = 'button';
      share.addEventListener('click', () => {
        const url = `https://t.me/share/url?url=${encodeURIComponent(invitation.url)}`;
        if (tg?.openTelegramLink) tg.openTelegramLink(url);
        else window.open(url, '_blank', 'noopener,noreferrer');
      });
      inviteArea.append(note, field, share);
    }
    card.append(info, actions, inviteArea);
    root.append(card);
  }
  const statistics = $('#group-statistics');
  statistics.replaceChildren();
  if (state.stats) {
    statistics.append(text('h2', 'Статистика группы', 'group-title'),
      text('p', `Всего выполнений: ${state.stats.total}`));
    for (const member of state.stats.members) {
      statistics.append(text('p', `${member.name}${member.is_member ? '' : ' (вышел)'}: ${member.completed}`));
    }
    statistics.append(text('p', 'Рутина засчитывается участнику, отметившему последний шаг.', 'hint'));
  }
}

function loadWishImage(wish, image) {
  if (!wishImages.has(wish.id)) {
    wishImages.set(wish.id, fetch(`/api/wishes/${wish.id}/image`, { headers: requestHeaders() }).then(async response => {
      if (!response.ok) throw new Error('Картинка недоступна');
      return URL.createObjectURL(await response.blob());
    }));
  }
  wishImages.get(wish.id).then(url => { image.src = url; }, () => {
    wishImages.delete(wish.id);
    image.remove();
  });
}

function wishCard(wish) {
  const card = document.createElement('article');
  card.className = `card wish-card${wish.is_bought ? ' bought' : ''}`;
  const main = document.createElement('div');
  main.className = 'wish-main';
  if (wish.has_image) {
    const image = document.createElement('img');
    image.className = 'wish-image';
    image.alt = '';
    main.append(image);
    loadWishImage(wish, image);
  }
  const details = document.createElement('div');
  details.className = 'item-main';
  const link = text('a', wish.title, 'wish-title');
  link.href = wish.url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.addEventListener('click', event => {
    if (!tg?.openLink) return;
    event.preventDefault();
    tg.openLink(wish.url);
  });
  details.append(link, text('div', wish.site_name || new URL(wish.url).hostname, 'item-detail'));
  main.append(details);
  const line = document.createElement('div');
  line.className = 'routine-step task-status';
  const bought = Boolean(wish.is_bought);
  const check = text('button', bought ? '✓' : '', 'check');
  check.type = 'button';
  check.setAttribute('role', 'checkbox');
  check.setAttribute('aria-checked', String(bought));
  check.setAttribute('aria-label', `${bought ? 'Снять отметку покупки' : 'Отметить купленным'}: ${wish.title}`);
  check.addEventListener('click', async () => {
    check.disabled = true;
    try {
      await api(`/api/wishes/${wish.id}/bought`, { method: 'PUT', body: JSON.stringify({ bought: !bought }) });
      showError('');
      await reload();
    } catch (error) {
      showError(error.message);
      check.disabled = false;
    }
  });
  const remove = text('button', 'Удалить', 'delete-text');
  remove.type = 'button';
  remove.setAttribute('aria-label', `Удалить хотелку: ${wish.title}`);
  remove.addEventListener('click', async () => {
    if (!window.confirm('Удалить хотелку?')) return;
    remove.disabled = true;
    try {
      await api(`/api/wishes/${wish.id}`, { method: 'DELETE' });
      showError('');
      await reload();
    } catch (error) {
      showError(error.message);
      remove.disabled = false;
    }
  });
  line.append(check, text('span', bought ? 'Куплено' : 'Отметить купленным', 'item-main'), remove);
  card.append(main, line);
  return card;
}

function renderWishes() {
  const wishes = state.wishes || [];
  for (const [id, url] of wishImages) {
    if (!wishes.some(wish => wish.id === id && wish.has_image)) {
      url.then(URL.revokeObjectURL, () => {});
      wishImages.delete(id);
    }
  }
  const left = wishes.filter(wish => !wish.is_bought).length;
  $('#wish-count').textContent = wishes.length ? `${left} из ${wishes.length} не куплено` : '';
  const root = $('#wish-list');
  root.replaceChildren(...wishes.map(wishCard));
  if (!wishes.length) root.append(text('p', 'Добавьте ссылку на то, что хотите', 'empty'));
}

function render() { renderOverview(); renderList(); renderCalendar(); renderHistory(); renderRoutines(); renderWishes(); renderCategories(); renderGroups(); }

async function switchGroup(groupId) {
  const previous = selectedGroup;
  selectedGroup = groupId;
  scopeSelect.disabled = true;
  try {
    await reload();
    showError('');
  } catch (error) {
    selectedGroup = previous;
    scopeSelect.value = previous;
    showError(error.message);
  } finally { scopeSelect.disabled = false; }
}

scopeSelect.addEventListener('change', () => switchGroup(scopeSelect.value));
groupForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = groupForm.querySelector('button[type=submit]');
  button.disabled = true;
  try {
    const result = await api('/api/groups', { method: 'POST', body: JSON.stringify({ name: groupForm.elements.name.value }) });
    groupForm.reset();
    selectedGroup = String(result.id);
    showError('');
    await reload();
  } catch (error) { showError(error.message); }
  finally { button.disabled = false; }
});

function updateFormFields() {
  const isRoutine = form.dataset.kind === 'routine';
  const repeat = form.elements.repeatMode.value;
  const fixed = !['once', 'completion'].includes(repeat);
  $('#interval-field').hidden = repeat !== 'completion';
  form.elements.intervalDays.required = repeat === 'completion';
  $('#weekdays-field').hidden = form.elements.repeatMode.value !== 'weekdays';
  $('#steps-field').hidden = !isRoutine;
  $('#missed-field').hidden = !isRoutine || !fixed;
  form.elements.steps.required = isRoutine;
  $('#form-hint').textContent = form.dataset.checked === '1'
    ? 'Чтобы изменить расписание или шаги, сначала снимите галочку.'
    : repeat === 'once' ? 'После выполнения повторений не будет.'
      : repeat === 'monthly' ? 'Повтор каждый месяц в число первого срока. Если такого дня нет, срок — последний день месяца.'
      : fixed ? 'Следующий срок сохраняет выбранное расписание.' : 'Следующий срок считается от дня выполнения.';
}

function openForm(reminder = null, kind = 'task') {
  form.reset();
  form.dataset.id = reminder?.id || '';
  form.dataset.version = reminder?.version ?? '';
  form.dataset.kind = reminder?.kind || kind;
  form.dataset.checked = reminder?.is_checked ? '1' : '0';
  $('#form-eyebrow').textContent = reminder ? 'РЕДАКТИРОВАНИЕ' : form.dataset.kind === 'routine' ? 'НОВАЯ РУТИНА' : 'НОВОЕ ДЕЛО';
  $('#add-title').textContent = form.dataset.kind === 'routine' ? 'Рутина' : 'Напоминание';
  form.elements.title.value = reminder?.title || '';
  form.elements.group.value = reminder?.group_name || '';
  form.elements.intervalDays.value = reminder?.interval_days ?? 5;
  form.elements.dueDate.value = reminder?.due_date || (!$('#list-view').hidden ? selectedDate : state.today);
  form.elements.repeatMode.value = reminder?.repeat_mode || 'completion';
  form.elements.reminderTime.value = reminder?.reminder_time || '';
  form.elements.missedPolicy.value = reminder?.missed_policy || 'skip';
  form.elements.steps.value = reminder?.steps.map(step => step.title).join('\n') || '';
  for (const checkbox of form.querySelectorAll('input[name="weekday"]')) {
    checkbox.checked = reminder?.weekdays.includes(Number(checkbox.value)) || false;
    checkbox.disabled = Boolean(reminder?.is_checked);
  }
  for (const name of ['intervalDays', 'dueDate', 'repeatMode', 'missedPolicy', 'steps']) {
    form.elements[name].disabled = Boolean(reminder?.is_checked);
  }
  $('#form-error').hidden = true;
  updateFormFields();
  openDialog(dialog, form.elements.title);
}

$('#add-toggle').addEventListener('click', () => openForm());
$('#add-routine').addEventListener('click', () => openForm(null, 'routine'));
form.elements.repeatMode.addEventListener('change', updateFormFields);
$('#add-close').addEventListener('click', () => dialog.close());
form.addEventListener('submit', async event => {
  event.preventDefault();
  const button = form.querySelector('button[type=submit]');
  button.disabled = true;
  try {
    const data = {
      title: form.elements.title.value, group: form.elements.group.value,
      intervalDays: form.elements.repeatMode.value === 'once' && !form.elements.intervalDays.value
        ? 1 : Number(form.elements.intervalDays.value), dueDate: form.elements.dueDate.value,
      kind: form.dataset.kind, repeatMode: form.elements.repeatMode.value,
      weekdays: [...form.querySelectorAll('input[name="weekday"]:checked')].map(input => Number(input.value)),
      reminderTime: form.elements.reminderTime.value,
      missedPolicy: form.dataset.kind === 'routine' && !['once', 'completion'].includes(form.elements.repeatMode.value) ? form.elements.missedPolicy.value : 'skip',
      steps: form.dataset.kind === 'routine' ? form.elements.steps.value.split('\n').map(step => step.trim()).filter(Boolean) : [],
    };
    if (form.dataset.id) data.version = Number(form.dataset.version);
    await api(form.dataset.id ? `/api/reminders/${form.dataset.id}` : '/api/reminders', {
      method: form.dataset.id ? 'PUT' : 'POST', body: JSON.stringify(data),
    });
    form.reset();
    dialog.close();
    showError('');
    await reload();
  } catch (error) {
    $('#form-error').textContent = error.message;
    $('#form-error').hidden = false;
  }
  finally { button.disabled = false; }
});
function selectTab(name) {
  document.querySelectorAll('[data-tab]').forEach(tab => {
    const active = tab.dataset.tab === name;
    tab.classList.toggle('active', active);
    if (active) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  });
  for (const view of ['list', 'calendar', 'history', 'routines', 'wishes', 'settings']) $(`#${view}-view`).hidden = name !== view;
}
wishForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = wishForm.querySelector('button[type=submit]');
  const error = $('#wish-error');
  button.disabled = true;
  button.textContent = 'Загружаю превью…';
  error.hidden = true;
  try {
    await api('/api/wishes', { method: 'POST', body: JSON.stringify({
      url: wishForm.elements.url.value, title: wishForm.elements.title.value,
    }) });
    wishForm.reset();
    showError('');
    await reload();
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = 'Добавить';
  }
});
document.querySelectorAll('[data-tab]').forEach(button => button.addEventListener('click', () => selectTab(button.dataset.tab)));
$('#add-category').addEventListener('click', () => openCategory());
$('#category-close').addEventListener('click', () => categoryDialog.close());
categoryForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = categoryForm.querySelector('button[type=submit]');
  button.disabled = true;
  try {
    const id = categoryForm.dataset.id;
    await api(id ? `/api/categories/${id}` : '/api/categories', {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify({ name: categoryForm.elements.name.value, color: categoryForm.elements.color.value }),
    });
    categoryDialog.close();
    showError('');
    await reload();
  } catch (error) {
    $('#category-error').textContent = error.message;
    $('#category-error').hidden = false;
  } finally { button.disabled = false; }
});
const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
$('#time-zones').replaceChildren(...['UTC', ...zones].map(zone => {
  const option = document.createElement('option');
  option.value = zone;
  return option;
}));
settingsForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = settingsForm.querySelector('button[type=submit]');
  const message = $('#settings-message');
  button.disabled = true;
  message.hidden = true;
  try {
    const settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify({
      notifyTime: settingsForm.elements.notifyTime.value,
      timeZone: settingsForm.elements.timeZone.value,
      notifyFormat: settingsForm.elements.notifyFormat.value,
    }) });
    settingsForm.elements.notifyTime.value = settings.notifyTime;
    settingsForm.elements.timeZone.value = settings.timeZone;
    settingsForm.elements.notifyFormat.value = settings.notifyFormat;
    selectedDate = '';
    month = '';
    await reload();
    message.textContent = 'Настройки сохранены';
    message.classList.remove('error');
  } catch (error) {
    message.textContent = error.message;
    message.classList.add('error');
  } finally {
    message.hidden = false;
    button.disabled = false;
  }
});
function shiftMonth(delta) {
  const [year, monthNumber] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, monthNumber - 1 + delta, 1));
  month = date.toISOString().slice(0, 7);
  selectedDate = `${month}-01`;
  renderOverview();
  renderList();
  renderCalendar();
}
$('#previous-month').addEventListener('click', () => shiftMonth(-1));
$('#next-month').addEventListener('click', () => shiftMonth(1));
function shiftDay(delta) {
  const date = new Date(`${selectedDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  selectedDate = date.toISOString().slice(0, 10);
  month = selectedDate.slice(0, 7);
  renderOverview();
  renderList();
  renderCalendar();
}
$('#previous-day').addEventListener('click', () => shiftDay(-1));
$('#next-day').addEventListener('click', () => shiftDay(1));
function refreshSharedGroup() {
  if (selectedGroup && !document.hidden && !scopeSelect.disabled &&
      !document.querySelector('dialog[open]') && !document.querySelector('.invite-area input')) {
    reload().catch(error => showError(error.message));
  }
}
document.addEventListener('visibilitychange', refreshSharedGroup);
setInterval(refreshSharedGroup, 30000);
reload().catch(error => showError(error.message));
