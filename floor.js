const $ = id => document.getElementById(id);
const states = { idle:'Idle', working:'Working', waiting:'Needs you', unknown:'Unknown' };
let selected;
let snapshot;
let signature;
const orderCards = new Map();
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
  const visible = new Set(floor.units.map(unit => unit.id));
  for (const [id, card] of cards) if (!visible.has(id)) { card.remove(); cards.delete(id); }
  for (const [id, item] of alerts) if (!needed.has(id)) { item.remove(); alerts.delete(id); }
  if (alerts.size) $('attention').replaceChildren(...alerts.values());
  else $('attention').textContent = floor.units.every(unit => unit.activity !== 'unknown')
    ? 'No confirmed requests.' : 'No confirmed requests; some unit states are unknown.';
  renderSelection();
}
function renderOrders(floor) {
  $('open-planner').hidden = !floor.planner;
  const { active, queued, limit } = floor.capacity;
  $('capacity').textContent = `${active} / ${limit} worker slots in use · ${queued} queued`;
  const names = { draft:'Awaiting approval', revision:'With planner for revision', queued:'Queued', launching:'Opening worker',
    unconfirmed:'Handoff unconfirmed', delegated:'Assigned to worker', reported:'Handoff recorded', closed:'Closed' };
  for (const task of floor.tasks) {
    const history = floor.history.filter(event => event.taskId === task.id);
    const key = JSON.stringify([task, history]);
    const previous = orderCards.get(task.id);
    if (previous?.key === key) continue;
    const card = document.createElement('article');
    card.dataset.task = task.id;
    const title = document.createElement('h3');
    title.textContent = task.title;
    const state = document.createElement('p');
    state.className = 'badge';
    const delivery = task.state === 'delegated' && task.delivery && task.delivery !== 'handed'
      ? ' · awaiting inbox confirmation' : '';
    state.textContent = `Plan v${task.revision} · ${names[task.state]}${delivery}`;
    const brief = document.createElement('p');
    brief.className = 'task-text';
    brief.textContent = task.brief;
    card.append(title, state, brief);
    const payload = {id:task.id, revision:task.revision};
    const button = (label, action) => {
      const element = document.createElement('button');
      element.type = 'button';
      element.textContent = label;
      element.addEventListener('click', () => void submitOrder(action, payload, element));
      card.append(element);
    };
    const prompt = (label, verb, action, field) => {
      const form = document.createElement('form');
      const wrapper = document.createElement('label');
      wrapper.textContent = label;
      const input = document.createElement('textarea');
      input.required = true;
      input.maxLength = 4000;
      input.rows = 2;
      wrapper.append(input);
      const send = document.createElement('button');
      send.textContent = verb;
      form.append(wrapper, send);
      form.addEventListener('submit', event => {
        event.preventDefault();
        void submitOrder(action, {...payload, [field]:input.value}, send);
      });
      card.append(form);
    };
    if (task.state === 'draft') {
      button('Approve & dispatch', 'approve');
      if (task.canRevise) prompt('Plan feedback', 'Request plan changes', 'revise', 'feedback');
    }
    if (task.state === 'delegated' && (!task.delivery || task.delivery === 'handed')) {
      prompt('Worker handoff (from its omp conversation)', 'Record handoff', 'report', 'outcome');
    }
    if (task.state === 'reported' && task.canFollowUp) {
      prompt('Implementation feedback', 'Request implementation changes', 'feedback', 'feedback');
    }
    if (task.canInspect) {
      button('Open worker', `/api/open/terminal?unit=${encodeURIComponent(task.id)}`);
      button('Open worktree diff', `/api/open/diff?unit=${encodeURIComponent(task.id)}`);
    }
    if (task.state === 'reported' || task.state === 'unconfirmed') button('Close task', 'close');
    if (task.state === 'revision' || task.state === 'unconfirmed') {
      const note = document.createElement('p');
      note.className = 'note';
      note.textContent = task.state === 'revision' ? 'Open the planner to continue if it is stopped.'
        : `Inspect ${task.workspace} in Orca before closing. Forge will not retry this launch.`;
      card.append(note);
    }
    if (history.length || task.outcome) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = 'History';
      details.append(summary);
      for (const event of history.length ? history : [{label:'Legacy handoff', text:task.outcome}]) {
        const item = document.createElement('p');
        item.className = 'task-text';
        item.textContent = `${event.label}: ${event.text}`;
        details.append(item);
      }
      card.append(details);
    }
    if (previous) previous.card.replaceWith(card); else $('task-list').append(card);
    orderCards.set(task.id, {key, card});
  }
}
async function submitOrder(action, body, button) {
  if (!snapshot?.token || button.disabled) return false;
  button.disabled = true;
  $('order-feedback').textContent = action === 'approve' ? 'Dispatching with Orca…' : 'Saving…';
  try {
    const response = await fetch(action.startsWith('/') ? action : `/api/tasks/${action}`, {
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
    renderOrders(floor);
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
$('open-planner').addEventListener('click', event => void submitOrder('/api/planner/open', {}, event.currentTarget));
$('draft-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const draft = Object.fromEntries(new FormData(form));
  if (await submitOrder('draft', draft, form.querySelector('button'))) form.reset();
});
void refresh();
