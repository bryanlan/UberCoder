import { createInterface } from 'node:readline';

const [configLine] = await new Promise(resolve => {
  createInterface({ input: process.stdin }).once('line', line => resolve([line]));
});
const config = JSON.parse(configLine);
const emit = event => process.stdout.write(JSON.stringify(event) + '\n');
emit({ kind: 'model', model: 'gemini-4-neon', reason: 'router_error' });
if (process.argv[2] === 'hang') {
  setInterval(() => {}, 1000);
} else {
  const base = `${config.url}/api/local/heartbeat-runs/${config.run_id}`;
  const headers = { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' };
  const result = await fetch(base + '/input', { method: 'POST', headers,
    body: JSON.stringify({ text: (config.voice === 'owner' ? 'Bryan: ' : '') + 'what changed?' }) }).then(r => r.json());
  if (!result.delivered) process.exit(2);
  for (;;) {
    const value = await fetch(base + '/reply', { headers }).then(r => r.json());
    if (value.pending) {
      await new Promise(resolve => setTimeout(resolve, 25));
      continue;
    }
    if (value.reply !== 'final answer') process.exit(3);
    emit({ kind: 'verdict', line: 'on track: fixture finished', end_heartbeat: true });
    process.stdin.pause();
    break;
  }
}
