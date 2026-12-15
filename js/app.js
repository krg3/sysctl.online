import { GROUPS, QUESTIONS, defaults, sanitize, parseKernel } from './questions.js';
import { generate, renderLines, renderText, activeSettings, modulesFor, isEnabled, SECTIONS, FILE_NAME } from './engine.js';
import { DETECT_COMMAND, parseDetection } from './detect.js';
import { steps, heredoc } from './install.js';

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
let result = null;
let previous = null;

function readHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  if (!p.has('role')) return false;
  answers = sanitize(Object.fromEntries(p));
  overrides = {};
  for (const key of (p.get('off') ?? '').split(',').filter(Boolean)) overrides[key] = false;
  for (const key of (p.get('on') ?? '').split(',').filter(Boolean)) overrides[key] = true;
  return true;
}

function shareUrl() {
  const p = new URLSearchParams();
  for (const q of QUESTIONS) p.set(q.id, String(answers[q.id]));
  const pick = (want) => result.settings.filter((x) => overrides[x.key] === want).map((x) => x.key).join(',');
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
    el('section', { className: 'group', 'aria-labelledby': `g-${g.id}` },
      el('h2', { id: `g-${g.id}` }, g.title),
      ...g.questions.map(buildQuestion))));
}

function fillForm() {
  for (const q of QUESTIONS) {
    for (const input of document.getElementsByName(q.id)) {
      if (q.type === 'radio') input.checked = input.value === answers[q.id];
      else if (q.type === 'checks') input.checked = answers[q.id].includes(input.value);
      else { input.value = answers[q.id]; markValid(q, input, true); }
    }
  }
}

function markValid(q, input, ok) {
  if (ok) input.removeAttribute('aria-invalid');
  else input.setAttribute('aria-invalid', 'true');
  const problem = q.type === 'number'
    ? `Enter a number from ${q.min} to ${q.max}. Using ${answers[q.id]} ${q.unit} for now.`
    : `Enter a version such as 6.8. Using ${answers[q.id]} for now.`;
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
    const text = event.target.value.trim().replace(',', '.');
    const n = Number(text);
    const ok = q.type === 'kernel' ? Boolean(parseKernel(text)) : text !== '' && n >= q.min && n <= q.max;
    if (ok) answers[name] = q.type === 'kernel' ? parseKernel(text).join('.') : n;
    markValid(q, event.target, ok);
  }
  update();
}

// ---- Output ---------------------------------------------------------------

const labelOf = (id) => QUESTIONS.find((q) => q.id === id).options.find(([v]) => v === answers[id])[1];

function summary() {
  return `For: ${labelOf('role')}, ${answers.ram} GB RAM, Linux ${answers.kernel}, ${labelOf('storage')}, ${labelOf('speed')}`;
}

const options = () => ({ overrides, comments: $('comments').checked, summary: summary() });
const fileText = () => renderText(result, options());

function renderConfig() {
  const lines = renderLines(result, options());
  const now = new Map(lines.filter((l) => l.key).map((l) => [l.key, l.value]));
  let firstChange = null;
  const rows = lines.map((l) => {
    if (l.type !== 'setting') return el('span', { className: `row ${l.type}` }, l.text);
    const changed = previous && previous.get(l.key) !== l.value;
    const row = el('span', { className: changed ? 'row changed' : 'row' },
      el('span', { className: 'key' }, l.key), ' = ', el('span', { className: 'value' }, l.value));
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
  previous = now;
  // A shared link can arrive with settings switched off, so always say so.
  const off = result.settings.filter((x) => !x.optional && !isEnabled(x, overrides)).map((x) => x.key);
  $('switched').hidden = !off.length;
  $('switched').textContent = `Switched off: ${off.join(', ')}`;
  $('count').textContent = `${now.size} settings`;
  $('jump').textContent = `See your config (${now.size} settings)`;
}

function renderTable() {
  $('table').replaceChildren(...SECTIONS.flatMap(([id, title]) => {
    const group = result.settings.filter((x) => x.section === id);
    if (!group.length) return [];
    return [el('h3', {}, title), ...group.map((x) => {
      const on = isEnabled(x, overrides);
      const cid = `s-${x.key}`;
      return el('div', { className: on ? 'set' : 'set off' },
        el('input', { type: 'checkbox', id: cid, checked: on, 'data-key': x.key }),
        el('div', {},
          el('label', { for: cid }, `${x.key} = `, el('b', {}, x.value)),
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
  $('steps').replaceChildren(...steps(answers, modulesFor(activeSettings(result, overrides))).map((s) =>
    el('li', {}, el('div', {}, el('h3', {}, s.title), el('p', {}, s.body), codeBlock(s.code)))));
}

const pairs = (items) => items.map(([t, d]) => el('div', {}, el('dt', {}, t), el('dd', {}, d)));

function update() {
  for (const q of QUESTIONS) {
    if (q.showIf) document.querySelector(`[data-q="${q.id}"]`).hidden = !q.showIf(answers);
  }
  // A hidden question must not keep influencing the file.
  const effective = { ...answers };
  for (const q of QUESTIONS) if (q.showIf && !q.showIf(answers)) effective[q.id] = q.def;

  result = generate(effective);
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
  const a = el('a', { href: url, download: FILE_NAME });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`Downloaded ${FILE_NAME}`);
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
  copy(`${heredoc(fileText(), answers.distro === 'alpine' ? 'doas' : 'sudo')}\n`, 'Command copied. Paste it into your terminal.'));
$('comments').addEventListener('change', renderConfig);
$('table').addEventListener('change', (e) => {
  const { key } = e.target.dataset;
  if (!key) return;
  overrides[key] = e.target.checked;
  e.target.closest('.set').classList.toggle('off', !e.target.checked);
  renderConfig();
  renderSteps();
});
$('share').addEventListener('click', () => copy(shareUrl(), 'Link copied'));
$('reset').addEventListener('click', () => {
  answers = defaults();
  overrides = {};
  history.replaceState(null, '', location.pathname);
  $('detect-in').value = '';
  $('detect-out').textContent = '';
  fillForm();
  update();
  window.scrollTo(0, 0);
});
window.addEventListener('hashchange', () => { if (readHash()) { fillForm(); update(); } });
new IntersectionObserver(([e]) => $('jump').classList.toggle('away', e.isIntersecting || e.boundingClientRect.top < 0)).observe($('config'));
