import { h } from './charts.js';

const root = document.getElementById('join');
const code = new URLSearchParams(window.location.hash.slice(1)).get('code') || '';

async function post(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Something went wrong (${res.status})`);
  return data;
}

let toastTimer = null;
function toast(message, isError = false) {
  const t = document.getElementById('toast');
  t.textContent = message;
  t.classList.toggle('error', isError);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

function copyText(text) {
  const fallback = () => {
    const ta = h('textarea', { class: 'offscreen', 'aria-hidden': 'true' });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    try { document.execCommand('copy'); toast('Copied'); } catch { toast('Select the command and copy it by hand.', true); }
    ta.remove();
  };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(() => toast('Copied'), fallback);
  else fallback();
}

function brand() {
  return h('div', { class: 'brand' }, h('img', { src: '/favicon.svg', alt: '', width: 22, height: 22 }), h('span', { text: 'Teamtally' }));
}

function privacy() {
  return h('details', { class: 'privacy' },
    h('summary', { text: 'What gets tracked?' }),
    h('p', { text: 'Claude Code and Codex already keep usage numbers on your computer. The tracker reads them and sends your team dashboard: which model, how many tokens, when, the project folder name, which app, and which account (scrambled, shown as a masked email like as•••@example.com).' }),
    h('p', { text: 'It never sends your prompts, replies, code, file contents, file paths, passwords or sign-in tokens.' }));
}

function showError(message) {
  root.replaceChildren(brand(), h('h1', { text: 'This link does not work' }),
    h('p', { class: 'muted', text: message }),
    h('p', { class: 'muted', text: 'Ask whoever shared it for the current invite link.' }));
}

function form(teams) {
  const name = h('input', { class: 'input', id: 'name', autocomplete: 'name', maxlength: 80, required: true });
  const team = h('select', { class: 'select', id: 'team' },
    h('option', { value: '', text: 'Choose your team' }),
    teams.map((t) => h('option', { value: t, text: t })),
    h('option', { value: '\u0000new', text: 'New team…' }));
  const newTeam = h('input', { class: 'input', id: 'new-team', maxlength: 60, placeholder: 'Team name, for example iOS', 'aria-label': 'New team name', hidden: true });
  team.addEventListener('change', () => {
    newTeam.hidden = team.value !== '\u0000new';
    if (!newTeam.hidden) newTeam.focus();
  });
  if (!teams.length) {
    team.value = '\u0000new';
    newTeam.hidden = false;
  }
  const err = h('p', { class: 'error', role: 'alert' });
  const btn = h('button', { class: 'btn primary block', type: 'submit', text: 'Get my install command' });
  const f = h('form', { class: 'join-card-form', novalidate: true },
    h('div', { class: 'row-stack' }, h('label', { class: 'field-label', for: 'name', text: 'Your name' }), name),
    h('div', { class: 'row-stack' }, h('label', { class: 'field-label', for: 'team', text: 'Your team' }), team, newTeam),
    btn, err);
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    const teamName = team.value === '\u0000new' ? newTeam.value.trim() : team.value;
    if (!name.value.trim()) { err.textContent = 'Please enter your name.'; name.focus(); return; }
    if (!teamName) { err.textContent = 'Please choose your team, or add a new one.'; return; }
    btn.disabled = true;
    try {
      done(await post('/api/v1/join', { code, name: name.value, team: teamName }));
    } catch (x) {
      err.textContent = x.message;
      btn.disabled = false;
    }
  });
  root.replaceChildren(brand(), h('h1', { text: 'Track your AI usage' }),
    h('p', { class: 'muted', text: 'Join your team\'s Claude Code and Codex usage dashboard. It takes about a minute.' }),
    f, privacy());
  name.focus();
}

function done(r) {
  const expires = new Date(r.expires_at).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  let os = /Windows/i.test(navigator.userAgent) ? 'windows' : 'mac';
  const tabs = h('div', { class: 'seg-control os-tabs', role: 'group', 'aria-label': 'Your computer' });
  const steps = h('ol', { class: 'steps' });
  const cmd = h('div', { class: 'cmd' });
  const draw = () => {
    cmd.textContent = os === 'windows' ? r.install_command_windows : r.install_command;
    steps.replaceChildren(...(os === 'windows'
      ? [h('li', { text: 'Open PowerShell (press the Windows key, type PowerShell, press Enter).' }),
        h('li', { text: 'Paste this command and press Enter. If it says Python is needed, run the winget command it shows, open a new PowerShell window, and paste this again.' })]
      : [h('li', { text: 'Open Terminal (on a Mac, press ⌘ Space, type Terminal, press Return).' }),
        h('li', { text: 'Paste this command and press Return.' })]));
    tabs.replaceChildren(...[['mac', 'Mac or Linux'], ['windows', 'Windows']].map(([k, label]) => h('button', {
      class: os === k ? 'on' : null, 'aria-pressed': String(os === k), text: label,
      onclick: () => { os = k; draw(); },
    })));
  };
  draw();
  root.replaceChildren(brand(),
    h('h1', { text: `You're in, ${r.person.name}` }),
    h('p', { class: 'muted', text: `Team: ${r.person.team}. One last step, on the computer where you use Claude Code or Codex:` }),
    tabs, steps, cmd,
    h('div', { class: 'row' }, h('button', { class: 'btn primary', text: 'Copy command', onclick: () => copyText(cmd.textContent) })),
    h('p', { class: 'note', text: `The command works once and expires ${expires}. Using more than one computer? Open the invite link again on each one. After that there is nothing to do: every Claude Code session is tracked from the moment it starts, Codex is checked every 5 minutes (also after restarts), and your past usage is sent too.` }),
    privacy());
}

function askForCode() {
  const input = h('input', { class: 'input', id: 'link', placeholder: 'Paste the invite link', 'aria-label': 'Invite link' });
  const f = h('form', { class: 'row' }, input, h('button', { class: 'btn primary', type: 'submit', text: 'Continue' }));
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    const m = /code=([^&\s]+)/.exec(input.value);
    if (m) {
      window.location.hash = `code=${m[1]}`;
      window.location.reload();
    } else {
      toast('That does not look like an invite link.', true);
    }
  });
  root.replaceChildren(brand(), h('h1', { text: 'Join your team on Teamtally' }),
    h('p', { class: 'muted', text: 'Open the invite link your team shared, or paste it here.' }), f);
}

async function start() {
  if (!code) return askForCode();
  try {
    form((await post('/api/v1/join/teams', { code })).teams);
  } catch (e) {
    showError(e.message);
  }
  return null;
}

start();
