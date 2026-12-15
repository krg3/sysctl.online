import { GROUPS, QUESTIONS, defaults, sanitize, effective, parseField } from './questions.js';
import { renderLines, renderText, activeSettings, isEnabled, settingId, SECTIONS } from './engine.js';
import { generateAll } from './programs/index.js';
import { formatMb } from './memory.js';
import { DETECT_COMMAND, parseDetection } from './detect.js';
import { heredoc } from './install.js';

const $ = (id) => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === false || v === null || v === undefined) continue;
    if (k in node && typeof v !== 'string') node[k] = v;
    else node.setAttribute(k === 'className' ? 'class' : k, v);
  }
  node.append(...children.filter((c) => c !== null));
  return node;
}

// ---- State: answers, per-setting switches, comment toggle -----------------

let answers = defaults();
let overrides = {};
let files = [];
let plan = null;
let result = null; // the file shown in the open tab
let tab = 'sysctl';
let previous = {}; // last values shown, per tab

function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  if (!p.has('role')) return false;
  answers = sanitize(Object.fromEntries(p));
  tab = p.get('tab') ?? 'sysctl';
  overrides = {};
  for (const key of (p.get('off') ?? '').split(',').filter(Boolean)) overrides[key] = false;
  for (const key of (p.get('on') ?? '').split(',').filter(Boolean)) overrides[key] = true;
  return true;
}

function shareUrl() {
  const p = new URLSearchParams();
  for (const q of QUESTIONS) p.set(q.id, String(answers[q.id] ?? ''));
  if (tab !== 'sysctl') p.set('tab', tab);
  const pick = (want) => files.flatMap((f) => f.settings).map(settingId).filter((id) => overrides[id] === want).join(',');
  if (pick(false)) p.set('off', pick(false));
  if (pick(true)) p.set('on', pick(true));
  return `${location.origin}${location.pathname}#${p}`;
}

// ---- Form -----------------------------------------------------------------

function buildQuestion(q) {
  if (q.type === 'radio' || q.type === 'checks') {
    const opts = q.options.map(([id, label, hint]) =>
      el('label', { className: 'opt' },
        el('input', { type: q.type === 'radio' ? 'radio' : 'checkbox', name: q.id, value: id }),
        el('span', {}, label),
        hint ? el('small', {}, hint) : null));
    return el('fieldset', { 'data-q': q.id },
      el('legend', {}, q.label),
      el('div', { className: q.compact || q.type === 'checks' ? 'opts compact' : 'opts' }, ...opts));
  }
  const id = `q-${q.id}`;
  const input = el('input', {
    id, name: q.id, type: 'text', inputmode: q.type === 'number' ? 'decimal' : 'text', spellcheck: 'false',
    'aria-describedby': `${id}-help`,
  });
  return el('div', { className: 'field', 'data-q': q.id },
    el('label', { for: id }, q.label),
    el('div', { className: 'entry' }, input, q.unit ?? ''),
    el('p', { className: 'help', id: `${id}-help` }, q.help ?? ''));
}

function buildForm() {
  $('form').append(...GROUPS.map((g) =>
    el('section', { className: 'group', 'data-group': g.id, 'aria-labelledby': `g-${g.id}` },
      el('h2', { id: `g-${g.id}` }, g.title),
      ...g.questions.map(buildQuestion))));
}

function fillForm() {
  for (const q of QUESTIONS) {
    for (const input of document.getElementsByName(q.id)) {
      if (q.type === 'radio') input.checked = input.value === answers[q.id];
      else if (q.type === 'checks') input.checked = answers[q.id].includes(input.value);
      else { input.value = answers[q.id] ?? ''; markValid(q, input, true); }
    }
  }
}

function markValid(q, input, ok) {
  if (ok) input.removeAttribute('aria-invalid');
  else input.setAttribute('aria-invalid', 'true');
  const using = answers[q.id] === null ? '' : ` Using ${answers[q.id]}${q.unit ? ` ${q.unit}` : ''} for now.`;
  const problem = (q.type === 'number' ? `Enter a ${q.whole ? 'whole ' : ''}number from ${q.min} to ${q.max}.`
    : q.type === 'kernel' ? 'Enter a version such as 6.8.' : q.problem) + using;
  $(`q-${q.id}-help`).textContent = ok ? q.help ?? '' : problem;
}

function onInput(event) {
  const { name } = event.target;
  const q = QUESTIONS.find((x) => x.id === name);
  if (!q) return;
  if (q.type === 'radio') answers[name] = event.target.value;
  else if (q.type === 'checks') {
    answers[name] = [...document.getElementsByName(name)].filter((i) => i.checked).map((i) => i.value);
  } else {
    const value = parseField(q, event.target.value);
    if (value !== undefined) answers[name] = value;
    markValid(q, event.target, value !== undefined);
  }
  // Show the file being worked on: the program just ticked, or the one whose
  // questions are being answered.
  const group = GROUPS.find((g) => g.questions.includes(q));
  if (name === 'programs' && event.target.checked) tab = event.target.value;
  else if (answers.programs.includes(group.id)) tab = group.id;
  else if (name !== 'programs') tab = 'sysctl';
  update();
}

// ---- Output ---------------------------------------------------------------

const labelOf = (id) => QUESTIONS.find((q) => q.id === id).options.find(([v]) => v === answers[id])[1];

function summary() {
  if (result.id !== 'sysctl') return `For: ${answers.ram} GB RAM, ${answers.cores} CPU cores, ${labelOf('storage')}`;
  return `For: ${labelOf('role')}, ${answers.ram} GB RAM, Linux ${answers.kernel}, ${labelOf('storage')}, ${labelOf('speed')}`;
}

const options = () => ({ overrides, comments: $('comments').checked, summary: summary() });
const fileText = () => renderText(result, options());

function renderTabs() {
  const bar = $('tabs');
  const focused = bar.contains(document.activeElement);
  bar.hidden = files.length < 2;
  bar.replaceChildren(...files.map((f) => el('button', {
    type: 'button', role: 'tab', id: `tab-${f.id}`, 'data-tab': f.id, 'aria-controls': 'out',
    'aria-selected': String(f === result), tabindex: f === result ? '0' : '-1',
  }, f.name)));
  if (focused) $(`tab-${tab}`).focus();
}

function renderPlan() {
  $('plan').hidden = !plan.items.length;
  const rows = [
    ...plan.items.map((x) => [x.name, x.mb, x.manual ? 'your choice' : '']),
    ['Linux itself', plan.system, ''],
    ['Everything else', plan.rest, ''],
  ];
  $('plan-rows').replaceChildren(...rows.map(([name, mb, hint]) => el('div', {},
    el('dt', {}, name, hint ? el('small', {}, ` (${hint})`) : null),
    el('dd', {}, formatMb(mb)),
    el('meter', { min: '0', max: String(plan.total), value: String(Math.min(mb, plan.total)), 'aria-label': `${name}: ${formatMb(mb)} of ${formatMb(plan.total)}` }))));
  $('plan-over').hidden = !plan.over;
  for (const x of plan.items) {
    const input = $(`q-${x.answer}`);
    if (!input.hasAttribute('aria-invalid')) {
      $(`q-${x.answer}-help`).textContent = x.manual ? 'Clear this to split memory automatically.' : `Leave blank to split memory automatically. That is ${formatMb(x.mb)} now.`;
    }
  }
}

function renderConfig() {
  const lines = renderLines(result, options());
  const now = new Map(lines.filter((l) => l.key).map((l) => [l.key, l.value]));
  let firstChange = null;
  const rows = lines.map((l) => {
    if (l.type !== 'setting') return el('span', { className: `row ${l.type}` }, l.text);
    const before = previous[result.id];
    const changed = before && before.get(l.key) !== l.value;
    const row = el('span', { className: changed ? 'row changed' : 'row' },
      l.parts[0], el('span', { className: 'key' }, l.key), l.parts[1], el('span', { className: 'value' }, l.value), l.parts[2]);
    if (changed) firstChange ??= row;
    return row;
  });
  const out = $('out');
  const top = out.scrollTop;
  out.replaceChildren(...rows);
  out.scrollTop = top;
  // Bring the first changed line into view inside the pane only.
  if (firstChange) {
    const y = firstChange.offsetTop - out.offsetTop;
    if (y < out.scrollTop || y > out.scrollTop + out.clientHeight - 40) out.scrollTop = Math.max(0, y - out.clientHeight / 3);
  }
  previous[result.id] = now;
  // A shared link can arrive with settings switched off, so always say so.
  const off = files.flatMap((f) => f.settings.filter((x) => !x.optional && !isEnabled(x, overrides))
    .map((x) => (f === result ? x.key : `${x.key} (${f.name})`)));
  $('switched').hidden = !off.length;
  $('switched').textContent = `Switched off: ${off.join(', ')}`;
  $('count').textContent = `${now.size} ${now.size === 1 ? 'setting' : 'settings'}`;
  $('jump').textContent = files.length > 1 ? `See your ${files.length} files` : `See your config (${now.size} settings)`;
  $('copy-cmd').hidden = !result.cmdPath;
}

function renderTable() {
  $('table').replaceChildren(...(result.format?.sections ?? SECTIONS).flatMap(([id, title]) => {
    const group = result.settings.filter((x) => x.section === id);
    if (!group.length) return [];
    return [el('h3', {}, title), ...group.map((x) => {
      const on = isEnabled(x, overrides);
      const cid = `s-${settingId(x)}`;
      return el('div', { className: on ? 'set' : 'set off' },
        el('input', { type: 'checkbox', id: cid, checked: on, 'data-key': settingId(x) }),
        el('div', {},
          el('label', { for: cid }, `${x.key}${(result.format?.line?.(x) ?? ['', ' = '])[1]}`, el('b', {}, x.value)),
          el('div', { className: 'def' }, `Default: ${x.def}`)),
        el('p', { className: 'about' }, `${x.why} `,
          x.doc ? el('a', { href: x.doc, target: '_blank', rel: 'noopener', 'aria-label': `Documentation for ${x.key}` }, 'Documentation') : null));
    })];
  }));
}

function codeBlock(text) {
  const pre = el('pre', { tabindex: '0' }, text);
  const button = el('button', { type: 'button', className: 'btn small' }, 'Copy');
  button.addEventListener('click', () => copy(text, 'Copied'));
  return el('div', { className: 'code' }, pre, button);
}

function renderSteps() {
  $('steps').replaceChildren(...result.stepsFor(activeSettings(result, overrides)).map((s) =>
    el('li', {}, el('div', {}, el('h3', {}, s.title), el('p', {}, s.body), codeBlock(s.code)))));
}

const pairs = (items) => items.map(([t, d]) => el('div', {}, el('dt', {}, t), el('dd', {}, d)));

function update() {
  for (const q of QUESTIONS) {
    if (q.showIf) document.querySelector(`[data-q="${q.id}"]`).hidden = !q.showIf(answers);
  }
  for (const g of GROUPS) {
    if (g.showIf) document.querySelector(`[data-group="${g.id}"]`).hidden = !g.showIf(answers);
  }
  ({ files, plan } = generateAll(effective(answers)));
  renderPlan();
  showTab();
}

function showTab() {
  result = files.find((f) => f.id === tab) ?? files[0];
  tab = result.id;
  const what = tab === 'sysctl' ? (files.length > 1 ? 'the sysctl file' : 'it') : `the ${result.name} file`;
  $('notes-h').textContent = `Before you apply ${what}`;
  $('apply-h').textContent = `How to apply ${what}`;
  renderTabs();
  renderConfig();
  renderTable();
  renderSteps();
  $('notes-wrap').hidden = !result.notes.length;
  $('notes').replaceChildren(...pairs(result.notes.map((n) => [n.title, n.body])));
  $('untouched').replaceChildren(...pairs(result.untouched.map((u) => [u.key, u.why])));
}

// ---- Actions --------------------------------------------------------------

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').textContent = ''; }, 2600);
}

async function copy(text, done) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Clipboard API is missing on plain http; fall back to a selection.
    const area = el('textarea', { className: 'skip' });
    area.value = text;
    document.body.append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    if (!ok) { toast('Your browser blocked copying. Select the text instead.'); return; }
  }
  toast(done);
}

function download() {
  const url = URL.createObjectURL(new Blob([fileText()], { type: 'application/octet-stream' }));
  const a = el('a', { href: url, download: result.fileName });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`Downloaded ${result.fileName}`);
}

function applyDetection() {
  const text = $('detect-in').value;
  if (!text.trim()) { $('detect-out').textContent = ''; return; }
  const { answers: got, found } = parseDetection(text);
  if (!found.length) {
    $('detect-out').textContent = 'Nothing recognised there. Paste the output of the command, not the command itself.';
    return;
  }
  const { ipv6, ...rest } = got;
  const next = { ...answers, ...rest };
  if (ipv6 !== undefined) {
    next.netopts = answers.netopts.filter((x) => x !== 'ipv6');
    if (ipv6) next.netopts.push('ipv6');
  }
  answers = sanitize(next);
  fillForm();
  update();
  $('detect-out').textContent = `Filled in: ${found.join(', ')}. Check them below, then answer the rest.`;
}

// ---- Start ----------------------------------------------------------------

buildForm();
readHash();
fillForm();
$('detect-cmd').textContent = DETECT_COMMAND;
update();

$('form').addEventListener('input', onInput);
$('form').addEventListener('submit', (e) => e.preventDefault());
$('detect-in').addEventListener('input', applyDetection);
document.querySelector('[data-copy]').addEventListener('click', () => copy(DETECT_COMMAND, 'Command copied'));
$('download').addEventListener('click', download);
$('copy').addEventListener('click', () => copy(fileText(), 'Config copied'));
$('copy-cmd').addEventListener('click', () =>
  copy(`${result.cmdBefore ?? ''}${heredoc(fileText(), answers.distro === 'alpine' ? 'doas' : 'sudo', result.cmdPath)}\n`, 'Command copied. Paste it into your terminal.'));
$('comments').addEventListener('change', renderConfig);
$('table').addEventListener('change', (e) => {
  const { key } = e.target.dataset;
  if (!key) return;
  overrides[key] = e.target.checked;
  e.target.closest('.set').classList.toggle('off', !e.target.checked);
  renderConfig();
  renderSteps();
});
$('tabs').addEventListener('click', (e) => {
  if (!e.target.dataset.tab) return;
  tab = e.target.dataset.tab;
  showTab();
});
$('tabs').addEventListener('keydown', (e) => {
  const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
  if (!step) return;
  e.preventDefault();
  tab = files[(files.indexOf(result) + step + files.length) % files.length].id;
  showTab();
});
$('share').addEventListener('click', () => copy(shareUrl(), 'Link copied'));
$('reset').addEventListener('click', () => {
  answers = defaults();
  overrides = {};
  tab = 'sysctl';
  previous = {};
  history.replaceState(null, '', location.pathname);
  $('detect-in').value = '';
  $('detect-out').textContent = '';
  fillForm();
  update();
  window.scrollTo(0, 0);
});
window.addEventListener('hashchange', () => { if (readHash()) { fillForm(); update(); } });
new IntersectionObserver(([e]) => $('jump').classList.toggle('away', e.isIntersecting || e.boundingClientRect.top < 0)).observe($('config'));
