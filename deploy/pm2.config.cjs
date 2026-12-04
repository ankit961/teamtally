// pm2 process file for the Teamtally server.
// Start:   pm2 start deploy/pm2.config.cjs && pm2 save      (pm2 save brings it back after a reboot)
// Update:  pm2 restart teamtally
// Logs:    pm2 logs teamtally
// The server needs Node 22.13+. If the system Node is older, set TEAMTALLY_NODE to the path of a newer one.
const path = require('node:path');

module.exports = {
  apps: [{
    name: 'teamtally',
    cwd: path.join(__dirname, '..', 'server'),
    script: 'src/server.js',
    interpreter: process.env.TEAMTALLY_NODE || 'node',
    node_args: '--disable-warning=ExperimentalWarning --env-file=.env',
    autorestart: true,
    max_memory_restart: '300M',
    time: true,
  }],
};
