'use strict';
// One command for party night: starts the game server and opens a free Cloudflare "quick tunnel"
// so everyone can join from their own device — no account or hosting needed.
// Usage: npm run share   (keep this window open during the game; Ctrl+C to stop)

process.env.QUIET_BANNER = '1';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const server = require('./server');

const local = `http://localhost:${server.PORT}`;
const hostPath = `/host?key=${server.HOST_KEY}`;

function launchTunnel() {
  // Prefer an installed cloudflared; otherwise fetch it through npx (downloads once, ~30 MB).
  const isWin = process.platform === 'win32';
  const args = ['tunnel', '--no-autoupdate', '--url', local];
  const installed = (process.env.PATH || '')
    .split(path.delimiter)
    .some((dir) => fs.existsSync(path.join(dir, isWin ? 'cloudflared.exe' : 'cloudflared')));
  return installed
    ? spawn('cloudflared', args, { shell: isWin })
    : spawn(isWin ? 'npx.cmd' : 'npx', ['--yes', 'cloudflared', ...args], { shell: isWin });
}

server.ready.then(() => {
  console.log('\n  🎁  Game server is running. Opening a public link (takes ~10–20 seconds)…\n');
  const tunnel = launchTunnel();
  let found = false;
  let lastError = '';
  const timeout = setTimeout(() => {
    if (!found) console.log('  Still waiting on Cloudflare… if this never finishes, check your internet connection and try again.\n');
  }, 45000);

  const onData = (buf) => {
    const text = String(buf);
    for (const line of text.split('\n')) if (/\b(ERR|error|failed)\b/i.test(line)) lastError = line.trim();
    // Quick tunnel names look like https://word-word-word.trycloudflare.com (skip api.trycloudflare.com in errors)
    const m = text.match(/https:\/\/(?!api\.)[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com/);
    if (!m || found) return;
    found = true;
    clearTimeout(timeout);
    const url = m[0];
    server.setPublicUrl(url);
    console.log('  ┌──────────────────────────────────────────────────────────────');
    console.log('  │  📣 Send this to everyone:');
    console.log(`  │     ${url}`);
    console.log('  │');
    console.log('  │  🎩 Your host link (keep it private):');
    console.log(`  │     ${local}${hostPath}`);
    console.log('  └──────────────────────────────────────────────────────────────');
    console.log('\n  Keep this window open for the whole game. Press Ctrl+C to stop.');
    console.log('  (The public link changes each time you restart, so start this right before the call.)\n');
  };
  tunnel.stdout.on('data', onData);
  tunnel.stderr.on('data', onData);
  tunnel.on('exit', (code) => {
    if (!found) {
      console.error(`\n  Couldn't open the public link (cloudflared exited with code ${code}).`);
      if (lastError) console.error(`  Cloudflare said: ${lastError}`);
      console.error(`  The game still works on this computer at ${local}${hostPath}\n`);
    } else {
      console.error('\n  ⚠️  The public link closed. Run "npm run share" again (players will need the new link).\n');
    }
  });
  const stop = () => {
    tunnel.kill();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
});
