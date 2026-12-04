import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { startDigestScheduler } from './slack.js';

const cfg = loadConfig();
if (!cfg.dashboardPassword) {
  console.error('Set DASHBOARD_PASSWORD first (copy .env.example to .env and fill it in).');
  process.exit(1);
}
if (!cfg.sessionSecret) console.warn('SESSION_SECRET is not set: dashboard sign-ins will reset when the server restarts.');

const app = createApp(cfg);
app.server.listen(cfg.port, cfg.host, () => {
  console.log(`Teamtally server listening on http://${cfg.host}:${cfg.port}`);
  if (!cfg.publicUrl) console.warn('PUBLIC_URL is not set: join links will use whatever address the dashboard is opened with.');
});
const timer = startDigestScheduler(app.store, cfg);

const stop = () => {
  if (timer) clearInterval(timer);
  app.close().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
