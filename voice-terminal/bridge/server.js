// Local test bridge. Logs aggregated signal metrics, never saves audio.
const { WebSocketServer, WebSocket } = require('ws');
const port = Number(process.env.PORT || 18765);
const host = process.env.HOST || '127.0.0.1';
const server = new WebSocketServer({ host, port, maxPayload: 1024 * 1024 });
server.on('listening', () => console.log(JSON.stringify({ event: 'listening', host, port })));
server.on('connection', ws => {
  let bytes = 0, frames = 0, sumSquares = 0, samples = 0, peak = 0;
  console.log(JSON.stringify({ event: 'connected', time: new Date().toISOString() }));
  const timer = setInterval(() => {
    console.log(JSON.stringify({ event: 'audio', time: new Date().toISOString(), frames, bytes, rms: samples ? Math.round(Math.sqrt(sumSquares / samples)) : 0, peak }));
    frames = bytes = sumSquares = samples = peak = 0;
  }, 5000);
  ws.on('message', (data, binary) => {
    if (!binary) { console.log(JSON.stringify({ event: 'control', value: data.toString().slice(0, 512) })); return; }
    frames++; bytes += data.length;
    for (let i = 0; i + 1 < data.length; i += 2) {
      const s = data.readInt16LE(i); sumSquares += s * s; samples++; peak = Math.max(peak, Math.abs(s));
    }
  });
  ws.on('close', () => { clearInterval(timer); console.log(JSON.stringify({ event: 'disconnected', time: new Date().toISOString() })); });
  ws.on('error', err => console.error('client error:', err.message));
});
server.on('error', err => { console.error('server error:', err.message); process.exitCode = 1; });
