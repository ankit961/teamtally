export function fmt(n) {
  const v = Number(n) || 0;
  for (const [div, unit] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']]) {
    if (v >= div) return `${(v / div).toFixed(1).replace(/\.0$/, '')}${unit}`;
  }
  return String(Math.round(v));
}

const TOOL_NAMES = { claude_code: 'Claude Code', codex: 'Codex' };
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function yesterdayRange(now = new Date()) {
  const end = new Date(now);
  end.setHours(0, 0, 0, 0);
  const start = new Date(end);
  start.setDate(start.getDate() - 1);
  return { dayStart: start.getTime(), dayEnd: end.getTime(), tzo: -start.getTimezoneOffset() };
}

export function digest(store, { dayStart, dayEnd, tzo, showPeople = true, dashboardUrl = '' }) {
  const s = store.stats({
    fromHour: Math.floor(dayStart / 3600000), toHour: Math.ceil(dayEnd / 3600000), tzo, split: 'tool', bucket: 'day',
  });
  const day = new Date(dayStart).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  const lines = [`*Teamtally: AI usage for ${day}*`];
  const t = s.totals;
  if (!t.total) {
    lines.push('No Claude Code or Codex usage was recorded.');
  } else {
    lines.push(`Team total: *${fmt(t.total)} tokens* (${fmt(t.output)} output) · ${t.sessions} sessions · `
      + `${t.people} ${t.people === 1 ? 'person' : 'people'}`);
    const perTool = {};
    for (const m of s.by_model) perTool[m.tool] = (perTool[m.tool] || 0) + m.total;
    lines.push(Object.entries(perTool).sort((a, b) => b[1] - a[1])
      .map(([tool, v]) => `${TOOL_NAMES[tool] ?? tool} ${fmt(v)}`).join(' · '));
    lines.push(`Top models: ${s.by_model.slice(0, 3).map((m) => `${esc(m.model)} ${fmt(m.total)}`).join(' · ')}`);
    if (s.by_team.length) {
      lines.push('', '*By team*');
      for (const tm of s.by_team) {
        lines.push(`• ${esc(tm.name)}: ${fmt(tm.total)} (${tm.people} ${tm.people === 1 ? 'person' : 'people'})`);
      }
    }
    if (showPeople && s.by_person.length) {
      lines.push('', '*By person*');
      for (const p of s.by_person.slice(0, 20)) {
        lines.push(`• ${esc(p.name)}${p.team ? ` (${esc(p.team)})` : ''}: ${fmt(p.total)}`
          + `${p.top_model ? `, mostly ${esc(p.top_model)}` : ''}`);
      }
    }
  }
  if (dashboardUrl) lines.push('', `<${dashboardUrl}|Open the dashboard>`);
  return lines.join('\n');
}

export async function postToSlack(url, text) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Slack answered ${res.status}`);
}

// Posts yesterday's summary once a day, at SLACK_DIGEST_TIME in the server's time zone.
export function startDigestScheduler(store, cfg, log = console) {
  if (!cfg.slackWebhookUrl) return null;
  const [hh, mm] = cfg.slackDigestTime.split(':').map(Number);
  let busy = false;
  let lastFailure = 0;
  const tick = async () => {
    const now = new Date();
    if (busy || now.getHours() * 60 + now.getMinutes() < hh * 60 + mm) return;
    if (Date.now() - lastFailure < 15 * 60000) return;
    const key = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
    if (store.getMeta('slack_last_sent') === key) return;
    busy = true;
    try {
      const text = digest(store, { ...yesterdayRange(now), showPeople: cfg.slackShowPeople, dashboardUrl: cfg.publicUrl });
      await postToSlack(cfg.slackWebhookUrl, text);
      store.setMeta('slack_last_sent', key);
      log.log(`Slack summary posted for the day before ${key}.`);
    } catch (e) {
      lastFailure = Date.now();
      log.error(`Slack summary failed (will retry in 15 minutes): ${e.message}`);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, 60000);
  timer.unref?.();
  tick();
  return timer;
}
