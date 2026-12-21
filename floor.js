const $ = id => document.getElementById(id);
const states = { idle:'Idle', working:'Working', waiting:'Needs you', unknown:'Unknown' };
let selected;
let snapshot;
let scope = new URLSearchParams(location.search).get('project') ?? '';
let optionsSignature;
let signature;
const orderCards = new Map();
let busy = false;
const cards = new Map();
const districts = new Map();
const pending = new WeakSet();
const startingApprovals = new Map();
const alerts = new Map();
let instructionRequest;
let planningRequest;
const reviewRequests = new Map();
const reviewFeedback = new Map();
const reviewPending = new Set();
const keyFor = (project, id) => JSON.stringify([project, id]);
const inScope = project => !scope || scope === project.id;
const targetProject = () => scope
  ? snapshot?.projects.find(project => project.id === scope)
  : snapshot?.projects.length === 1 ? snapshot.projects[0] : undefined;
const navigation = (action, project, unit) => `/api/open/${action}?${new URLSearchParams({project, unit})}`;

function punctuate(unit) {
  return `${states[unit.activity]} · ${unit.lifetime === 'persistent' ? 'Persistent' : 'Task session'}`;
}
function pick(project, unit) {
  selected = { project, unit, key:keyFor(project, unit) };
  $('feedback').textContent = '';
  renderSelection();
}
function renderSelection() {
  const project = snapshot?.projects.find(row => row.id === selected?.project && inScope(row));
  const unit = project?.units.find(row => row.id === selected.unit);
  for (const [key, card] of cards) card.setAttribute('aria-pressed', String(key === selected?.key));
  $('unit-heading').textContent = unit?.label ?? 'Select a unit';
  $('unit-project').textContent = unit ? project.label : '';
  const badge = $('unit-state');
  badge.className = 'badge';
  badge.dataset.activity = unit?.activity ?? 'unknown';
  badge.textContent = unit ? `${unit.role} · ${punctuate(unit)}` : '';
  $('worktree').textContent = unit ? (unit.worktree ? `Worktree: ${unit.worktree}` : 'Worktree not confirmed') : '';
  $('open-terminal').disabled = busy || !unit?.canOpenTerminal;
  $('open-diff').disabled = busy || !unit?.canOpenDiff;
}
function renderMap() {
  const projects = snapshot.projects;
  const visible = new Set();
  const needed = new Set();
  let first;
  let unknown = false;
  for (const project of projects) {
    let district = districts.get(project.id);
    if (!district) {
      district = document.createElement('section');
      district.className = 'district';
      const heading = document.createElement('h3');
      const units = document.createElement('div');
      units.className = 'units';
      district.append(heading, units);
      districts.set(project.id, district);
      $('districts').append(district);
    }
    district.firstElementChild.textContent = project.label;
    district.hidden = !inScope(project);
    if (district.hidden) continue;
    for (const unit of project.units) {
      const key = keyFor(project.id, unit.id);
      first ??= { project:project.id, unit:unit.id, key };
      visible.add(key);
      let card = cards.get(key);
      if (!card) {
        card = document.createElement('button');
        card.type = 'button';
        card.className = 'unit';
        const title = document.createElement('strong');
        const badge = document.createElement('span');
        badge.className = 'badge';
        card.append(title, badge);
        card.addEventListener('click', () => pick(project.id, unit.id));
        cards.set(key, card);
        district.lastElementChild.append(card);
      }
      card.firstElementChild.textContent = unit.label;
      card.lastElementChild.dataset.activity = unit.activity;
      card.lastElementChild.textContent = punctuate(unit);
      unknown ||= unit.activity === 'unknown';
      if (unit.activity !== 'waiting') continue;
      needed.add(key);
      let item = alerts.get(key);
      if (!item) {
        item = document.createElement('button');
        item.type = 'button';
        item.addEventListener('click', () => pick(project.id, unit.id));
        alerts.set(key, item);
        $('alert-list').append(item);
      }
      item.textContent = `${project.label}: ${unit.label}`;
    }
  }
  const enrolled = new Set(projects.map(project => project.id));
  for (const [id, district] of districts) if (!enrolled.has(id)) { district.remove(); districts.delete(id); }
  for (const [key, card] of cards) if (!visible.has(key)) { card.remove(); cards.delete(key); }
  for (const [key, item] of alerts) if (!needed.has(key)) { item.remove(); alerts.delete(key); }
  $('attention-status').textContent = alerts.size ? '' : unknown
    ? 'No confirmed requests; some unit states are unknown.' : 'No confirmed requests.';
  if (!visible.has(selected?.key)) {
    selected = first;
    $('feedback').textContent = '';
  }
  renderSelection();
}

function renderFilter() {
  const projects = snapshot.projects;
  if (scope && !projects.some(project => project.id === scope)) scope = '';
  const next = JSON.stringify(projects.map(({id, label}) => [id, label]));
  const select = $('project-filter');
  if (optionsSignature !== next) {
    select.replaceChildren(new Option('All projects', ''), ...projects.map(project => new Option(project.label, project.id)));
    optionsSignature = next;
  }
  select.value = scope;
  select.disabled = !projects.length;
}

function renderOrderActions() {
  const project = targetProject();
  const planner = $('open-planner');
  const save = $('save-draft');
  planner.disabled = !snapshot?.token || !project?.planner || pending.has(planner);
  $('request-plan').disabled = !snapshot?.token || !project?.planner || pending.has($('request-plan'));
  save.disabled = !snapshot?.token || !project || pending.has(save);
  $('project-hint').textContent = project
    ? `New drafts and planning requests go to ${project.label}.`
    : 'Select a project to save a draft or request a plan.';
}
function setApprovalLoading(button, loading) {
  button.disabled = loading;
  button.textContent = loading ? 'Starting your task…' : 'Approve & dispatch';
  button.classList.toggle('task-loading', loading);
  if (loading) button.setAttribute('aria-busy', 'true');
  else button.removeAttribute('aria-busy');
}
function renderOrders(floor) {
  renderOrderActions();
  const { active, queued, limit } = floor.capacity;
  $('capacity').textContent = `${active} / ${limit} execution slots in use · ${queued} queued`;
  $('planning-requests').replaceChildren(...floor.orchestrator.handoffs.filter(item => !scope || item.project === scope).map(item => {
    const row = document.createElement('li');
    row.textContent = `${item.label} · Planning request ${item.state}${item.detail ? `: ${item.detail}` : ''}`;
    return row;
  }));
  const names = { draft:'Awaiting approval', revision:'With planner for revision', queued:'Queued for a worker', launching:'Starting your task…',
    unconfirmed:'Handoff unconfirmed', delegated:'Assigned to worker', reported:'Handoff recorded', closed:'Closed' };
  const present = new Set();
  let visibleOrders = false;
  for (const project of floor.projects) for (const task of project.tasks) {
    const id = keyFor(project.id, task.id);
    present.add(id);
    const starting = task.state === 'draft' && startingApprovals.get(id) === task.revision;
    if (!starting) startingApprovals.delete(id);
    const visible = inScope(project);
    visibleOrders ||= visible;
    const history = project.history.filter(event => event.taskId === task.id);
    const key = JSON.stringify([task, history, project.label, floor.token, floor.capacity, reviewPending.has(id)]);
    const previous = orderCards.get(id);
    if (previous?.key === key) {
      previous.card.hidden = !visible;
      continue;
    }
    const card = document.createElement('article');
    card.hidden = !visible;
    const title = document.createElement('h3');
    title.textContent = `${project.label}: ${task.title}`;
    const state = document.createElement('p');
    state.className = task.state === 'launching' ? 'badge task-loading' : 'badge';
    const delivery = task.state === 'delegated' && task.delivery && task.delivery !== 'handed'
      ? ' · awaiting inbox confirmation' : '';
    state.textContent = `Plan v${task.revision} · ${names[task.state]}${delivery}`;
    const brief = document.createElement('p');
    brief.className = 'task-text';
    brief.textContent = task.brief;
    card.append(title, state, brief);
    if (task.state !== 'closed') {
      const label = document.createElement('label');
      label.className = 'auto-review';
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.checked = !!task.autoReview?.enabled;
      toggle.addEventListener('change', async () => {
        const enabled = toggle.checked;
        if (!await submitOrder('auto-review', {...payload, enabled}, toggle)) toggle.checked = !enabled;
      });
      label.append(toggle, document.createTextNode(' Automatically review once and return requested changes'));
      card.append(label);
      if (task.autoReview?.enabled) {
        const note = document.createElement('p');
        note.className = 'note';
        const phase = task.autoReview.phase === 'finished' ? 'finished (one round)' : task.autoReview.phase;
        note.textContent = `Automatic review: ${phase}${task.autoReview.reason ? ` · ${task.autoReview.reason}` : ''}`;
        card.append(note);
      }
    }
    const payload = {project:project.id, id:task.id, revision:task.revision};
    const button = (label, action) => {
      const element = document.createElement('button');
      element.type = 'button';
      element.textContent = label;
      if (action === 'approve') {
        element.dataset.approve = '';
        setApprovalLoading(element, starting);
      }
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
      if (previous?.state === task.state && previous.revision === task.revision) {
        input.value = previous.card.querySelector('textarea')?.value ?? '';
      }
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
    const feedbackStatus = document.createElement('p');
    feedbackStatus.className = 'review-feedback';
    feedbackStatus.setAttribute('role', 'status');
    feedbackStatus.textContent = reviewFeedback.get(id) ?? '';
    if (task.state === 'reported') {
      const request = document.createElement('button');
      request.type = 'button';
      request.textContent = 'Request review';
      const activeReview = task.reviews?.some(review => ['launching', 'unconfirmed', 'reviewing'].includes(review.state));
      const reason = !floor.token ? 'Dashboard disconnected.'
        : task.reviewEvidence !== 'current' ? `Change evidence is not confirmed: ${task.reviewDetail}`
        : activeReview && !reviewRequests.has(id) ? 'A review is already active or its launch is unconfirmed.'
        : active >= limit && !reviewRequests.has(id) ? 'No review capacity is available.'
        : '';
      request.disabled = !!reason || reviewPending.has(id);
      if (reason) {
        const note = document.createElement('p');
        note.className = 'note';
        note.textContent = `Review unavailable: ${reason}`;
        card.append(note);
      }
      request.addEventListener('click', async () => {
        const requestId = reviewRequests.get(id) ?? crypto.randomUUID();
        reviewRequests.set(id, requestId);
        await submitOrder('review', {...payload, attemptId:requestId}, request);
      });
      card.append(request);
    }
    if (task.reviews?.length) {
      const renderReview = (review, container) => {
        const item = document.createElement('p');
        item.className = 'task-text';
        const outcome = review.outcome === 'changes_requested' ? 'Changes requested'
          : review.outcome === 'no_findings' ? 'No findings' : 'No outcome yet';
        const evidence = review.evidence === 'current' ? 'Current: matches the confirmed plan and change'
          : review.evidence === 'stale' ? 'Stale: the reviewed plan or change is no longer current'
          : 'Unknown: a match to the current plan and change cannot be confirmed';
        item.textContent = `${outcome} · ${review.state}\nEvidence ${evidence} · session ${review.session ?? 'unknown'}${review.delivery ? ` · findings delivery ${review.delivery}` : ''}${review.detail ? `\n${review.detail}` : ''}${review.findings ? `\n${review.findings}` : ''}`;
        container.append(item);
        if (review.canOpen) {
          const open = document.createElement('button');
          open.type = 'button';
          open.textContent = 'Open reviewer';
          open.addEventListener('click', () => void submitOrder(navigation('terminal', project.id, `review-${review.id}`), payload, open));
          container.append(open);
        }
        if (review.state === 'reported' && review.outcome === 'changes_requested' && review.evidence === 'current') {
          const send = document.createElement('button');
          send.type = 'button';
          send.textContent = 'Send findings to worker';
          send.disabled = !floor.token || reviewPending.has(id);
          send.addEventListener('click', () => void submitOrder('review-feedback', {...payload, attemptId:review.id}, send));
          container.append(send);
        }
      };
      const current = task.reviews.find(review => review.evidence === 'current');
      const featured = current ?? task.reviews[0];
      {
        const panel = document.createElement('section');
        panel.className = 'review-current';
        const heading = document.createElement('h4');
        heading.textContent = current ? 'Current review' : 'Latest review (not confirmed current)';
        panel.append(heading);
        renderReview(featured, panel);
        card.append(panel);
      }
      const older = task.reviews.filter(review => review !== featured);
      if (older.length) {
        const details = document.createElement('details');
        details.className = 'review-history';
        details.open = previous?.card.querySelector('.review-history')?.open ?? false;
        const summary = document.createElement('summary');
        summary.textContent = current ? 'Other review history' : 'Review history (no confirmed current review)';
        details.append(summary);
        for (const review of older) renderReview(review, details);
        card.append(details);
      }
    }
    card.append(feedbackStatus);
    if (task.canInspect) {
      button('Open worker', navigation('terminal', project.id, task.id));
      button('Open worktree diff', navigation('diff', project.id, task.id));
    }
    if (task.state === 'reported' || task.state === 'unconfirmed') button('Close task', 'close');
    if (task.state === 'revision' || task.state === 'unconfirmed') {
      const note = document.createElement('p');
      note.className = 'note';
      note.textContent = task.state === 'revision' ? 'Open the planner to continue if it is stopped.'
        : `Couldn’t confirm the task started. Check the task workspace (${task.workspace}) before closing. Forge won’t retry automatically.`;
      card.append(note);
    }
    if (history.length || task.outcome) {
      const details = document.createElement('details');
      details.open = previous?.card.querySelector('.task-history')?.open ?? false;
      details.className = 'task-history';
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
    orderCards.set(id, {key, card, state:task.state, revision:task.revision});
  }
  for (const [id, {card}] of orderCards) if (!present.has(id)) {
    card.remove();
    orderCards.delete(id);
    startingApprovals.delete(id);
  }
  $('empty-orders').hidden = visibleOrders;
}
async function submitOrder(action, body, button) {
  if (!snapshot?.token || button.disabled) return false;
  const reviewAction = action === 'review' || action === 'review-feedback';
  const approval = action === 'approve';
  const id = keyFor(body.project, body.id);
  if ((reviewAction && reviewPending.has(id)) || (approval && startingApprovals.has(id))) return false;
  pending.add(button);
  if (reviewAction) reviewPending.add(id);
  if (approval) {
    startingApprovals.set(id, body.revision);
    setApprovalLoading(button, true);
  } else button.disabled = true;
  const project = snapshot.projects.find(row => row.id === body.project);
  const feedback = message => {
    if (reviewAction) {
      const text = `${action === 'review' ? 'Review request' : 'Send findings'}: ${message}`;
      reviewFeedback.set(id, text);
      const status = orderCards.get(id)?.card.querySelector('.review-feedback');
      if (status) status.textContent = text;
    } else if (inScope(project)) $('order-feedback').textContent = `${project.label}: ${message}`;
  };
  const navigates = action.startsWith('/api/open/');
  feedback(action === 'review' ? 'Requesting review…' : action === 'review-feedback' ? 'Sending findings…'
    : approval ? 'Starting your task…' : navigates ? 'Asking Orca…' : 'Saving…');
  let accepted = false;
  try {
    const headers = { 'x-forge-token':snapshot.token };
    if (!navigates) headers['Content-Type'] = 'application/json';
    const response = await fetch(action.startsWith('/') ? action : `/api/tasks/${action}`, {
      method:'POST', headers, body:navigates ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    accepted = response.ok;
    feedback(approval
      ? accepted ? 'Task approved. Follow its progress in Orders.'
        : 'Couldn’t start your task. Recheck Orders before trying again.'
      : result.error ?? result.message);
    if (action === 'review' && accepted) reviewRequests.delete(id);
    return accepted;
  } catch {
    feedback(approval
      ? 'Couldn’t confirm the task started. Recheck Orders before trying again.'
      : 'Dashboard request unconfirmed. Recheck Orders before sending again.');
    return false;
  } finally {
    pending.delete(button);
    if (reviewAction) {
      reviewPending.delete(id);
      const card = orderCards.get(id);
      if (card) card.key = null;
      renderOrders(snapshot);
    } else if (approval) {
      // Keep an accepted approval locked until a floor update shows the new task state.
      if (!accepted && startingApprovals.get(id) === body.revision) {
        startingApprovals.delete(id);
        const current = orderCards.get(id)?.card.querySelector('[data-approve]');
        if (current) setApprovalLoading(current, false);
      }
    } else button.disabled = false;
    renderOrderActions();
  }
}
function renderOrchestrator() {
  const {configured, handoffs, instructions, instructionLaunchError} = snapshot.orchestrator;
  const button = $('open-orchestrator');
  button.disabled = !configured || !snapshot.token || pending.has(button);
  $('send-instruction').disabled = !configured || !snapshot.token || pending.has($('send-instruction'));
  $('orchestrator-status').textContent = !configured
    ? 'Orchestrator is not configured.'
    : !snapshot.token ? 'Dashboard disconnected; orchestrator status may be out of date.'
      : instructionLaunchError ? `Orchestrator launch unconfirmed: ${instructionLaunchError}`
        : 'Orchestrator is configured.';
  $('orchestrator-instructions').replaceChildren(...instructions.map(instruction => {
    const item = document.createElement('li');
    const text = document.createElement('span');
    text.textContent = instruction.text;
    const state = document.createElement('span');
    state.className = 'badge';
    state.textContent = instruction.state === 'uncertain'
      ? 'Delivery unconfirmed — inspect the native session before resending'
      : instruction.state;
    item.append(text, state);
    return item;
  }));
  const list = $('orchestrator-handoffs');
  const items = handoffs.map(handoff => {
    const item = document.createElement('li');
    const title = document.createElement('strong');
    title.textContent = `${handoff.label} (${handoff.project}) · ${handoff.id}`;
    const state = document.createElement('span');
    state.className = 'badge';
    state.textContent = handoff.state;
    item.append(title, state);
    if (handoff.detail) {
      const detail = document.createElement('p');
      detail.className = 'note';
      detail.textContent = handoff.detail;
      item.append(detail);
    }
    return item;
  });
  list.replaceChildren(...items);
  $('empty-handoffs').hidden = handoffs.length > 0;
}

async function openOrchestrator() {
  const button = $('open-orchestrator');
  if (button.disabled || !snapshot?.token) return;
  pending.add(button);
  renderOrchestrator();
  $('orchestrator-feedback').textContent = 'Asking Orca…';
  try {
    const response = await fetch('/api/orchestrator/open', {
      method:'POST', headers:{'x-forge-token':snapshot.token},
    });
    const result = await response.json();
    $('orchestrator-feedback').textContent = result.error ?? result.message ?? (response.ok
      ? 'Orchestrator opened.' : 'Could not open orchestrator.');
  } catch {
    $('orchestrator-feedback').textContent = 'Could not reach the dashboard service. The open request was not confirmed.';
  } finally {
    pending.delete(button);
    renderOrchestrator();
  }
}

function render(floor) {
  snapshot = floor;
  renderOrchestrator();
  renderFilter();
  const next = JSON.stringify([scope, floor.projects.map(({id, label, units}) => [id, label, units])]);
  if (signature !== next) { signature = next; renderMap(); }
  renderOrders(floor);
}

async function refresh() {
  try {
    const response = await fetch('/api/floor');
    if (!response.ok) throw new Error();
    const floor = await response.json();
    render(floor);
    const total = floor.projects.length;
    const ready = floor.projects.filter(project => project.source === 'ready').length;
    const connecting = floor.projects.some(project => project.source === 'connecting');
    const status = $('connection');
    status.dataset.source = total && ready === total ? 'ready' : connecting ? 'connecting' : 'unavailable';
    status.textContent = !total ? 'No enrolled projects'
      : total === 1 ? {ready:'Orca connected',connecting:'Connecting to Orca…',unavailable:'Orca not confirmed'}[floor.projects[0].source]
      : `Orca connected: ${ready} / ${total} projects${connecting ? ' · Connecting…' : ''}`;
  } catch {
    $('connection').dataset.source = 'unavailable';
    $('connection').textContent = 'Dashboard disconnected';
    if (snapshot?.token) render({ ...snapshot, token:null, projects:snapshot.projects.map(project => ({
      ...project, units:project.units.map(unit => ({...unit, activity:'unknown', canOpenTerminal:false, canOpenDiff:false})),
    })) });
  } finally { setTimeout(refresh, 2_500); }
}
async function open(action) {
  if (busy || !selected || !snapshot?.token) return;
  const { project, unit, key } = selected;
  busy = true;
  renderSelection();
  $('feedback').textContent = 'Asking Orca…';
  try {
    const result = await fetch(navigation(action, project, unit), {
      method:'POST', headers:{ 'x-forge-token':snapshot.token },
    });
    const data = await result.json();
    if (selected?.key === key) $('feedback').textContent = data.error ?? data.message;
  } catch {
    if (selected?.key === key) $('feedback').textContent = 'Could not reach the dashboard service.';
  } finally { busy = false; renderSelection(); }
}
$('open-terminal').addEventListener('click', () => open('terminal'));
$('open-diff').addEventListener('click', () => open('diff'));
$('open-orchestrator').addEventListener('click', () => void openOrchestrator());
$('orchestrator-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('send-instruction');
  const field = $('orchestrator-instruction');
  const text = field.value.trim();
  if (!text || button.disabled || !snapshot?.token) return;
  if (!instructionRequest || instructionRequest.text !== text) instructionRequest = {id:crypto.randomUUID(), text};
  const request = instructionRequest;
  pending.add(button);
  renderOrchestrator();
  $('orchestrator-feedback').textContent = 'Queueing instruction…';
  try {
    const response = await fetch('/api/orchestrator/instruct', {
      method:'POST', headers:{'Content-Type':'application/json', 'x-forge-token':snapshot.token}, body:JSON.stringify(request),
    });
    const result = await response.json();
    $('orchestrator-feedback').textContent = result.error ?? result.message;
    if (response.ok) {
      if (field.value.trim() === text) field.value = '';
      instructionRequest = undefined;
    }
  } catch {
    $('orchestrator-feedback').textContent = 'Request unconfirmed. Retry the same instruction or check its status below.';
  } finally {
    pending.delete(button);
    renderOrchestrator();
  }
});
$('project-filter').addEventListener('change', event => {
  scope = event.currentTarget.value;
  const url = new URL(location.href);
  if (scope) url.searchParams.set('project', scope); else url.searchParams.delete('project');
  history.replaceState(null, '', url);
  $('order-feedback').textContent = '';
  render(snapshot);
});
$('open-planner').addEventListener('click', event => {
  const project = targetProject();
  if (project?.planner) void submitOrder('/api/planner/open', {project:project.id}, event.currentTarget);
});
$('plan-form').addEventListener('submit', async event => {
  event.preventDefault();
  const project = targetProject();
  if (!project?.planner) return;
  const form = event.currentTarget;
  const title = form.elements.title.value.trim();
  const criteria = form.elements.criteria.value.trim();
  if (!title || !criteria) return;
  if (!planningRequest || planningRequest.project !== project.id || planningRequest.title !== title || planningRequest.criteria !== criteria) {
    planningRequest = {id:crypto.randomUUID(), project:project.id, title, criteria};
  }
  const request = planningRequest;
  if (await submitOrder('/api/planner/request', request, $('request-plan'))) {
    if (form.elements.title.value.trim() === title && form.elements.criteria.value.trim() === criteria) form.reset();
    if (planningRequest === request) planningRequest = undefined;
  }
});
$('draft-form').addEventListener('submit', async event => {
  event.preventDefault();
  const project = targetProject();
  if (!project) return;
  const form = event.currentTarget;
  const draft = Object.fromEntries(new FormData(form));
  if (await submitOrder('draft', {...draft, project:project.id}, $('save-draft')) &&
      form.elements.title.value === draft.title && form.elements.brief.value === draft.brief) form.reset();
});
void refresh();
