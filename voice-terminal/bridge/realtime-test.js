// One short Realtime voice test. Key is read from OPENAI_API_KEY or one stdin line.
// Audio and the key are held only in memory; no recording or transcript is saved.
const { WebSocketServer, WebSocket } = require('ws');
const readline = require('readline');

function resampler(sourceRate, targetRate) {
  let pending = [], cursor = 0;
  return input => {
    for (let i = 0; i + 1 < input.length; i += 2) pending.push(input.readInt16LE(i));
    const out = [];
    const step = sourceRate / targetRate;
    while (cursor + 1 < pending.length) {
      const n = Math.floor(cursor), fraction = cursor - n;
      out.push(Math.max(-32768, Math.min(32767, Math.round(pending[n] * (1 - fraction) + pending[n + 1] * fraction))));
      cursor += step;
    }
    const consumed = Math.floor(cursor);
    if (consumed) { pending = pending.slice(consumed); cursor -= consumed; }
    const result = Buffer.allocUnsafe(out.length * 2);
    out.forEach((value, i) => result.writeInt16LE(value, i * 2));
    return result;
  };
}

function start(apiKey) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 18765, maxPayload: 65536 });
  let phone, upstream, ready = false, acceptAudio = false, completed = false, generating = false;
  let fromPhone = 0, toPhone = 0, upstreamAudioBytes = 0, outputBuffer = Buffer.alloc(0);
  let transcript = '', lastSubtitle = '', lastSubtitleAt = 0;
  const inResample = resampler(16000, 24000), outResample = resampler(24000, 16000);
  let timeout;
  let playback;
  const voiceState = state => {
    if (phone?.readyState === WebSocket.OPEN) phone.send(JSON.stringify({ type: 'voice_state', state }));
  };
  const finish = (reason, exitCode = 0) => {
    if (completed) return;
    completed = true; acceptAudio = false;
    clearTimeout(timeout); clearInterval(playback);
    console.log(JSON.stringify({ event: 'finished', reason, input_bytes_16k: fromPhone, output_bytes_24k: upstreamAudioBytes, sent_bytes_16k: toPhone }));
    if (exitCode) voiceState('error');
    if (upstream && upstream.readyState === WebSocket.OPEN) upstream.close(1000, 'test finished');
    if (phone) phone.close(1000, 'test finished');
    server.close(() => process.exit(exitCode));
    setTimeout(() => process.exit(exitCode), 1500).unref();
  };
  server.on('error', e => { console.error('local server error:', e.message); process.exit(1); });
  server.on('listening', () => console.log('Waiting for phone to reconnect...'));
  server.on('connection', ws => {
    if (phone) { ws.close(1008, 'one test device only'); return; }
    phone = ws;
    voiceState('connecting');
    console.log('Phone connected; connecting to OpenAI...');
    upstream = new WebSocket('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1', {
      headers: { Authorization: `Bearer ${apiKey}` }, handshakeTimeout: 20000
    });
    upstream.on('open', () => {
      upstream.send(JSON.stringify({ type: 'session.update', session: {
        type: 'realtime', output_modalities: ['audio'], instructions: '请使用简体中文简短回答。',
        audio: { input: { format: { type: 'audio/pcm', rate: 24000 },
          turn_detection: { type: 'server_vad', threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 700, create_response: true } },
          output: { format: { type: 'audio/pcm', rate: 24000 }, voice: 'marin' } }
      }}));
    });
    upstream.on('unexpected-response', (request, response) => { console.error('OpenAI HTTP status:', response.statusCode); response.resume(); finish('OpenAI connection rejected', 1); });
    upstream.on('error', e => { console.error('OpenAI connection error:', e.message); finish('OpenAI connection failed', 1); });
    upstream.on('close', (code) => { if (!completed) finish(`OpenAI disconnected (${code})`, 1); });
    upstream.on('message', data => {
      let event;
      try { event = JSON.parse(data.toString()); } catch { return; }
      if (event.type === 'error') { console.error('OpenAI error:', event.error?.message || 'unknown'); finish('OpenAI API error', 1); }
      if (event.type === 'session.updated') {
        ready = true; acceptAudio = true;
        voiceState('listening');
        console.log('READY_SPEAK: 请现在在手机附近说一句简短的话，完成后稍作停顿。');
        clearTimeout(timeout);
        timeout = setTimeout(() => finish('no response within 90 seconds', 1), 90000);
      }
      if (event.type === 'input_audio_buffer.speech_started') console.log('Speech detected.');
      if (event.type === 'input_audio_buffer.speech_stopped') {
        acceptAudio = false;
        voiceState('thinking');
        console.log('Speech ended; waiting for reply.');
      }
      if (event.type === 'response.created') generating = true;
      if (event.type === 'response.output_audio.delta') {
        const audio = Buffer.from(event.delta, 'base64'); upstreamAudioBytes += audio.length;
        outputBuffer = Buffer.concat([outputBuffer, outResample(audio)]);
        if (outputBuffer.length > 480000) finish('playback buffer exceeded limit', 1);
      }
      if (event.type === 'response.output_audio_transcript.delta' && typeof event.delta === 'string') {
        transcript = (transcript + event.delta).slice(-256);
      }
      if (event.type === 'response.output_audio_transcript.done' && typeof event.transcript === 'string') {
        transcript = event.transcript.slice(-256);
        console.log('Assistant:', event.transcript);
      }
      if (event.type === 'response.done') {
        generating = false;
        console.log('Response status:', event.response?.status);
        if (event.response?.status !== 'completed') { finish('response failed', 1); return; }
        ready = false;
        const waitForPlayback = setInterval(() => {
          if (completed) return clearInterval(waitForPlayback);
          if (outputBuffer.length === 0) {
            clearInterval(waitForPlayback);
            voiceState('turn_complete');
            setTimeout(() => finish('response received and forwarded'), 800);
          }
        }, 100);
      }
    });
    ws.on('message', (data, binary) => {
      if (!binary) {
        let command;
        try { command = JSON.parse(data.toString()); } catch { return; }
        if (command?.type !== 'interrupt' || completed) return;
        outputBuffer = Buffer.alloc(0);
        if (generating && upstream.readyState === WebSocket.OPEN) {
          upstream.send(JSON.stringify({ type: 'response.cancel' }));
        }
        voiceState('turn_complete');
        finish('interrupted by phone');
        return;
      }
      if (!ready || !acceptAudio || upstream.readyState !== WebSocket.OPEN) return;
      fromPhone += data.length;
      if (upstream.bufferedAmount > 256000) return;
      upstream.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: inResample(data).toString('base64') }));
    });
    ws.on('close', () => { if (!completed) finish('phone disconnected', 1); });
    ws.on('error', () => finish('phone connection error', 1));
    playback = setInterval(() => {
      if (!outputBuffer.length || ws.readyState !== WebSocket.OPEN) return;
      const frame = outputBuffer.subarray(0, Math.min(640, outputBuffer.length));
      outputBuffer = outputBuffer.subarray(frame.length);
      const now = Date.now();
      if (transcript !== lastSubtitle && now - lastSubtitleAt >= 120) {
        ws.send(JSON.stringify({ type: 'subtitle', text: [...transcript.trim()].slice(-52).join('') }));
        lastSubtitle = transcript;
        lastSubtitleAt = now;
      }
      ws.send(frame, { binary: true }); toPhone += frame.length;
    }, 20);
    timeout = setTimeout(() => finish('session initialization timeout', 1), 30000);
  });
}

if (process.env.OPENAI_API_KEY) start(process.env.OPENAI_API_KEY);
else {
  console.log('Waiting for API key on stdin (input is not printed or saved).');
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  const input = readline.createInterface({ input: process.stdin, terminal: false });
  input.once('line', line => { input.close(); if (process.stdin.isTTY) process.stdin.setRawMode(false); if (!line.trim()) process.exit(1); start(line.trim()); });
}
