import { fileURLToPath } from 'node:url';

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 8787),
    host: env.HOST || '0.0.0.0',
    dbPath: env.DB_PATH || fileURLToPath(new URL('../data/usage.db', import.meta.url)),
    dashboardPassword: env.DASHBOARD_PASSWORD || '',
    joinCode: env.JOIN_CODE || '',
    sessionSecret: env.SESSION_SECRET || '',
    publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),
    slackWebhookUrl: env.SLACK_WEBHOOK_URL || '',
    slackDigestTime: /^\d{1,2}:\d{2}$/.test(env.SLACK_DIGEST_TIME || '') ? env.SLACK_DIGEST_TIME : '09:30',
    slackShowPeople: env.SLACK_SHOW_PEOPLE !== '0',
    liveMinutes: Math.max(1, Number(env.LIVE_WINDOW_MINUTES || 15)),
    trustProxy: env.TRUST_PROXY === '1',
    trackerPath: env.TRACKER_PATH || fileURLToPath(new URL('../../tracker/tracker.py', import.meta.url)),
  };
}
