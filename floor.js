const $ = id => document.getElementById(id);
const states = { idle:'Idle', working:'Working', waiting:'Needs you', unknown:'Unknown' };
let selected;
let snapshot;
let signature;
let taskSignature;
let busy = false;
const cards = new Map();
const alerts = new Map();

function punctuate(unit) {
  return `${states[unit.activity]} · ${unit.lifetime === 'persistent' ? 'Persistent' : 'Task session'}`;
}
function pick(id) {
  selected = id;
  $('feedback').textContent = '';
  renderSelection();
}
function renderSelection() {
  const unit = snapshot?.units.find(row => row.id === selected);
  for (const [id, card] of cards) card.setAttribute('aria-pressed', String(id === selected));
  $('unit-heading').textContent = unit?.label ?? 'Select a unit';
  const badge = $('unit-state');
  badge.className = 'badge';
  badge.dataset.activity = unit?.activity ?? 'unknown';
  badge.textContent = unit ? `${unit.role} · ${punctuate(unit)}` : '';
  $('worktree').textContent = unit ? (unit.worktree ? `Worktree: ${unit.worktree}` : 'Worktree not confirmed') : '';
  $('open-terminal').disabled = busy || !unit?.canOpenTerminal;
  $('open-diff').disabled = busy || !unit?.canOpenDiff;
}
function render(floor) {
  snapshot = floor;
  $('project').textContent = floor.project;
  if (!floor.units.some(row => row.id === selected)) selected = floor.units[0]?.id;
  const needed = new Set();
  for (const unit of floor.units) {
    let card = cards.get(unit.id);
    if (!card) {
      card = document.createElement('button');
      card.type = 'button';
      card.className = 'unit';
      const title = document.createElement('strong');
      const badge = document.createElement('span');
      badge.className = 'badge';
      card.append(title, badge);
      card.addEventListener('click', () => pick(unit.id));
      cards.set(unit.id, card);
      $('units').append(card);
    }
    card.firstElementChild.textContent = unit.label;
    card.lastElementChild.dataset.activity = unit.activity;
    card.lastElementChild.textContent = punctuate(unit);
    if (unit.activity !== 'waiting') continue;
    needed.add(unit.id);
    if (!alerts.has(unit.id)) {
      const item = document.createElement('button');
      item.type = 'button';
      item.textContent = unit.label;
      item.addEventListener('click', () => pick(unit.id));
      alerts.set(unit.id, item);
    }
  }
  for (const [id, item] of alerts) if (!needed.has(id)) { item.remove(); alerts.delete(id); }
  if (alerts.size) $('attention').replaceChildren(...alerts.values());
  else $('attention').textContent = floor.units.every(unit => unit.activity !== 'unknown')
    ? 'No confirmed requests.' : 'No confirmed requests; some unit states are unknown.';
  renderSelection();
}
function renderOrders(tasks) {
  const next = JSON.stringify(tasks);
  if (next === taskSignature) return;
  taskSignature = next;
  const name = { draft:'Awaiting approval', launching:'Launch pending confirmation', unconfirmed:'Handoff unconfirmed', delegated:'Handed to worker', reported:'Handoff recorded' };
  $('task-list').replaceChildren(...tasks.map(task => {
    const card = document.createElement('article');
    const title = document.createElement('h3');
    title.textContent = task.title;
    const state = document.createElement('p');
    state.className = 'badge';
    state.textContent = `${name[task.state]}${task.state === 'draft' ? '' : ` · ${task.workspace}`}`;
    const brief = document.createElement('p');
    brief.className = 'task-text';
    brief.textContent = task.brief;
    card.append(title, state, brief);
    if (task.state === 'draft') {
      const approve = document.createElement('button');
      approve.type = 'button';
      approve.textContent = 'Approve & dispatch';
      approve.addEventListener('click', () => submitOrder('approve', { id:task.id }, approve));
      card.append(approve);
    }
    if (task.state === 'delegated') {
      const form = document.createElement('form');
      const label = document.createElement('label');
      label.textContent = 'Worker handoff (from its omp conversation)';
      const input = document.createElement('textarea');
      input.required = true;
      input.maxLength = 4000;
      input.rows = 2;
      label.append(input);
      const save = document.createElement('button');
      save.textContent = 'Record handoff';
      form.append(label, save);
      form.addEventListener('submit', event => {
        event.preventDefault();
        void submitOrder('report', { id:task.id, outcome:input.value }, save);
      });
      card.append(form);
    }
    if (task.outcome) {
      const outcome = document.createElement('p');
      outcome.className = 'task-text';
      outcome.textContent = `Handoff: ${task.outcome}`;
      card.append(outcome);
    }
    if (task.state === 'unconfirmed' || task.state === 'launching') {
      const warning = document.createElement('p');
      warning.className = 'note';
      warning.textContent = 'If the launch is interrupted or unconfirmed, inspect the named worktree in Orca. It will not be retried automatically.';
      card.append(warning);
    }
    return card;
  }));
}
async function submitOrder(action, body, button) {
  if (!snapshot?.token || button.disabled) return false;
  button.disabled = true;
  $('order-feedback').textContent = action === 'approve' ? 'Dispatching with Orca…' : 'Saving…';
  try {
    const response = await fetch(`/api/tasks/${action}`, {
      method:'POST', headers:{ 'x-forge-token':snapshot.token, 'Content-Type':'application/json' },
      body:JSON.stringify(body),
    });
    const result = await response.json();
    $('order-feedback').textContent = result.error ?? result.message;
    return response.ok;
  } catch {
    $('order-feedback').textContent = 'Dashboard request unconfirmed. Recheck Orders before sending again.';
    return false;
  } finally { button.disabled = false; }
}
async function refresh() {
  try {
    const response = await fetch('/api/floor');
    if (!response.ok) throw new Error();
    const floor = await response.json();
    const next = JSON.stringify([floor.project, floor.units, floor.token]);
    if (signature !== next) { signature = next; render(floor); }
    renderOrders(floor.tasks);
    $('connection').dataset.source = floor.source;
    $('connection').textContent = {ready:'Orca connected',connecting:'Connecting to Orca…',unavailable:'Orca not confirmed'}[floor.source];
  } catch {
    $('connection').dataset.source = 'unavailable';
    $('connection').textContent = 'Dashboard disconnected';
    if (snapshot) render({ ...snapshot, units: snapshot.units.map(unit => ({
      ...unit, activity:'unknown', canOpenTerminal:false, canOpenDiff:false,
    })) });
    signature = undefined;
  } finally { setTimeout(refresh, 2_500); }
}
async function open(action) {
  if (busy) return;
  const id = selected;
  busy = true;
  renderSelection();
  $('feedback').textContent = 'Asking Orca…';
  try {
    const result = await fetch(`/api/open/${action}?unit=${encodeURIComponent(id)}`, {
      method:'POST', headers:{ 'x-forge-token':snapshot.token },
    });
    const data = await result.json();
    if (selected === id) $('feedback').textContent = data.error ?? data.message;
  } catch {
    if (selected === id) $('feedback').textContent = 'Could not reach the dashboard service.';
  } finally { busy = false; renderSelection(); }
}
$('open-terminal').addEventListener('click', () => open('terminal'));
$('open-diff').addEventListener('click', () => open('diff'));
$('draft-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const draft = Object.fromEntries(new FormData(form));
  if (await submitOrder('draft', draft, form.querySelector('button'))) form.reset();
});
void refresh();
