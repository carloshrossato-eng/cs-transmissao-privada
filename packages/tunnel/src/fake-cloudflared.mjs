// cloudflared FALSO usado só nos testes. Comportamento controlado por FAKE_MODE.
const mode = process.env.FAKE_MODE ?? 'ok';
const log = (s) => process.stderr.write(`2026-12-01T00:00:00Z INF ${s}\n`);

if (mode === 'rate-limited') {
  log('Requesting new quick Tunnel on trycloudflare.com...');
  process.stderr.write('quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed\n');
  process.exit(1);
}
if (mode === 'exit') {
  log('erro simulado');
  process.exit(3);
}
if (mode === 'silent') {
  setInterval(() => {}, 1000);
} else {
  setTimeout(() => {
    log('|  https://fake-tunnel-abc.trycloudflare.com                                |');
    log('Registered tunnel connection connIndex=0 location=gru01 protocol=quic');
  }, 50);
  if (mode === 'die-later') setTimeout(() => process.exit(1), 400);
  else setInterval(() => {}, 1000);
}
