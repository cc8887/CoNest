// Local multi-turn CoNest LAN Gateway simulator for testing the Android Voice Terminal APK over Wi-Fi or USB.
// Exercises the full v0.8 protocol: 6-digit pairing (auto-confirm after 4s or `--auto-pair`), Bearer token auth,
// device-side MCP `tools/list` & `tools/call` (`self.screen.show_notice` / `self.audio.speak`), multi-turn VAD,
// streaming subtitles + 16kHz PCM tone/voice feedback (or `--text-only` to test Android's built-in local TTS fallback!),
// and instant `interrupt` handling. Holds everything in memory; never saves audio to disk.
const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 18765);
const autoPairMs = Number(process.env.AUTO_PAIR_MS || 3500);
const textOnly = process.argv.includes('--text-only');
const serverId = 'srv-dev-' + crypto.randomBytes(4).toString('hex');
const issuedTokens = new Map(); // token -> { deviceId, name }

function pcmTone(durationMs = 900, freqHz = 440, amplitude = 5000) {
  const samples = Math.floor((16000 * durationMs) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const env = Math.min(1, i / 400, (samples - i) / 400);
    const val = Math.round(Math.sin((2 * Math.PI * freqHz * i) / 16000) * amplitude * env);
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

function frameRms(buf) {
  const count = Math.floor(buf.length / 2);
  if (!count) return 0;
  let sum = 0;
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const s = buf.readInt16LE(i);
    sum += s * s;
  }
  return Math.sqrt(sum / count);
}

const server = http.createServer((req, res) => {
  if (req.url === '/lan/info') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ service: 'conest-lan', version: 1, serverId, wsPath: '/lan/ws', tls: false }));
    return;
  }
  res.writeHead(404).end();
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 131072 });

server.on('upgrade', (req, socket, head) => {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  if (pathname !== '/lan/ws' && pathname !== '/') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

wss.on('connection', (ws, req) => {
  let authed = null;
  let turn = 0;
  let speaking = false;
  let speechFrames = 0;
  let silenceFrames = 0;
  let playbackTimer = null;
  let pairTimer = null;
  let rpcId = 1;

  const send = obj => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  };

  const stopPlayback = () => {
    if (playbackTimer) {
      clearInterval(playbackTimer);
      playbackTimer = null;
    }
  };

  const activate = device => {
    authed = device;
    send({ type: 'auth_ok', deviceId: device.deviceId, displayName: device.name, serverId });
    send({ type: 'mcp', payload: { jsonrpc: '2.0', id: rpcId++, method: 'tools/list', params: {} } });
    send({ type: 'voice_state', state: 'listening' });
    console.log(JSON.stringify({ event: 'authenticated', deviceId: device.deviceId, name: device.name }));
  };

  const authHeader = req.headers.authorization || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (bearer && issuedTokens.has(bearer)) {
    activate(issuedTokens.get(bearer));
  } else if (bearer) {
    send({ type: 'auth_error', reason: 'invalid_or_revoked_token', serverId });
    ws.close(4401, 'Unauthorized');
    return;
  } else {
    send({ type: 'hello', serverId, authRequired: true });
  }

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      if (!authed || playbackTimer) return;
      const rms = frameRms(data);
      if (!speaking) {
        if (rms >= 450) {
          speaking = true;
          speechFrames = 1;
          silenceFrames = 0;
          console.log(JSON.stringify({ event: 'speech_started', rms: Math.round(rms) }));
        }
        return;
      }
      speechFrames++;
      if (rms >= 450) silenceFrames = 0;
      else silenceFrames++;

      // ~600ms of trailing silence (30 x 20ms frames) ends the user's spoken turn.
      if (silenceFrames >= 30 || speechFrames >= 600) {
        const durationSec = ((speechFrames * 20) / 1000).toFixed(1);
        speaking = false;
        speechFrames = 0;
        silenceFrames = 0;
        turn++;
        console.log(JSON.stringify({ event: 'speech_ended', turn, durationSec }));

        send({ type: 'voice_state', state: 'thinking' });
        send({ type: 'tool_progress', text: `CoNest 正在处理第 ${turn} 轮语音（${durationSec}s）…` });

        setTimeout(() => {
          if (ws.readyState !== WebSocket.OPEN || !authed) return;
          const replyText = `第 ${turn} 轮回复：已收到 ${durationSec} 秒语音，终端状态正常。`;
          send({ type: 'subtitle', text: replyText });
          if (textOnly) {
            send({ type: 'voice_state', state: 'turn_complete' });
            return;
          }
          let audio = pcmTone(900, 420 + (turn % 4) * 60);
          stopPlayback();
          playbackTimer = setInterval(() => {
            if (ws.readyState !== WebSocket.OPEN || audio.length === 0) {
              stopPlayback();
              send({ type: 'voice_state', state: 'turn_complete' });
              return;
            }
            const chunk = audio.subarray(0, Math.min(640, audio.length));
            audio = audio.subarray(chunk.length);
            ws.send(chunk, { binary: true });
          }, 20);
        }, 450);
      }
      return;
    }

    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }

    if (msg.type === 'pair_request' && !authed) {
      clearTimeout(pairTimer);
      const code = String(crypto.randomInt(100000, 1000000));
      console.log(JSON.stringify({
        event: 'pair_code_issued',
        code,
        deviceName: msg.name,
        declaredTools: Array.isArray(msg.tools) ? msg.tools.map(t => t.name) : [],
        autoConfirmInMs: autoPairMs,
      }));
      send({ type: 'pair_code', code, expiresAt: Date.now() + 300000, serverId });
      pairTimer = setTimeout(() => {
        if (ws.readyState !== WebSocket.OPEN || authed) return;
        const deviceId = 'dev-' + crypto.randomBytes(4).toString('hex');
        const token = 'tok_' + crypto.randomBytes(18).toString('base64url');
        const record = { deviceId, name: msg.name || 'CoNest 语音终端' };
        issuedTokens.set(token, record);
        send({ type: 'paired', deviceId, displayName: record.name, token, serverId });
        activate(record);
      }, autoPairMs);
      return;
    }

    if (msg.type === 'interrupt') {
      stopPlayback();
      console.log(JSON.stringify({ event: 'interrupted_by_terminal', turn }));
      send({ type: 'voice_state', state: 'listening' });
      return;
    }

    if (msg.type === 'mcp' && msg.payload) {
      console.log(JSON.stringify({ event: 'mcp_response', id: msg.payload.id, result: msg.payload.result }));
      if (msg.payload.id === 1) {
        // Exercise `self.screen.show_notice` once upon initial MCP discovery so the user sees live tool execution!
        send({
          type: 'mcp',
          payload: {
            jsonrpc: '2.0',
            id: rpcId++,
            method: 'tools/call',
            params: {
              name: 'self.screen.show_notice',
              arguments: { text: 'CoNest 本地联调已就绪，请直接说话', duration_seconds: 15 },
            },
          },
        });
      }
    }
  });

  ws.on('close', () => {
    clearTimeout(pairTimer);
    stopPlayback();
    console.log(JSON.stringify({ event: 'disconnected', deviceId: authed?.deviceId || null }));
  });
});

server.listen(port, host, () => {
  console.log(JSON.stringify({
    event: 'conest_dev_bridge_listening',
    url: `ws://${host}:${port}/lan/ws`,
    serverId,
    mode: textOnly ? 'text-only (tests Android local TTS fallback)' : 'pcm-audio + subtitles',
  }));
});
