package com.conest.voiceterminal;

import com.conest.voiceterminal.VoiceSessionController.EntryKind;
import com.conest.voiceterminal.VoiceSessionController.OrbState;
import com.conest.voiceterminal.VoiceSessionController.VoiceDialogueItem;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

import javax.net.ssl.SSLHandshakeException;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.tls.HandshakeCertificates;
import okhttp3.tls.HeldCertificate;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public class VoiceTerminalTest {

    private static class FakeHost implements VoiceSessionController.HostCallbacks {
        final List<String> outbound = new ArrayList<>();
        final List<String> localSpeeches = new ArrayList<>();
        String savedServerId = "";
        String savedDeviceId = "";
        String savedToken = "";
        int flushCount;
        int clearPairingCount;

        @Override public void sendText(String json) { outbound.add(json); }
        @Override public void savePairing(String serverId, String deviceId, String token) {
            savedServerId = serverId;
            savedDeviceId = deviceId;
            savedToken = token;
        }
        @Override public void updateServerId(String serverId) { savedServerId = serverId; }
        @Override public void clearPairing() {
            clearPairingCount++;
            savedDeviceId = "";
            savedToken = "";
        }
        @Override public void onFlushPlayback() { flushCount++; }
        @Override public void onSpeakLocally(String text, int epoch) { localSpeeches.add(epoch + ":" + text); }
    }

    @Test
    public void pausesMicAndPlaybackButKeepsDeviceSessionWhenVoiceIsDisabled() {
        AtomicLong clock = new AtomicLong(1000L);
        FakeHost host = new FakeHost();
        VoiceSessionController controller = new VoiceSessionController(clock::get, "test terminal", host);
        controller.onSocketOpened();
        controller.onTextMessage("{\"type\":\"auth_ok\",\"serverId\":\"test-server\"}");
        assertTrue(controller.shouldTransmitMicFrame());
        controller.onTextMessage("{\"type\":\"voice_pickup\",\"url\":\"https://conest.example/g/one/#code=test\",\"qr\":\"data:image/png;base64,dGVzdA==\"}");
        assertEquals(1, controller.voicePickups().size());
        controller.onTextMessage("{\"type\":\"voice_availability\",\"enabled\":false,\"generation\":2}");
        assertTrue(controller.isConnected());
        assertTrue(controller.capturePaused());
        assertFalse(controller.shouldTransmitMicFrame());
        assertFalse(controller.shouldAcceptBinaryPlayback(640));
        assertTrue(controller.voicePickups().isEmpty());
        assertEquals(1, host.flushCount);
        controller.onTextMessage("{\"type\":\"voice_availability\",\"enabled\":true,\"generation\":1}");
        assertTrue(controller.capturePaused());
        controller.onTextMessage("{\"type\":\"voice_availability\",\"enabled\":true,\"generation\":3}");
        assertFalse(controller.capturePaused());
        assertTrue(controller.shouldTransmitMicFrame());
        assertTrue(controller.shouldAcceptBinaryPlayback(640));
        assertEquals(0, host.clearPairingCount);
    }

    @Test
    public void pairsOverRealWebSocketAndBlocksMicrophoneUntilPaired() throws Exception {
        AtomicLong clock = new AtomicLong(1000L);
        BlockingQueue<String> serverReceived = new LinkedBlockingQueue<>();
        AtomicReference<WebSocket> serverSocketRef = new AtomicReference<>();
        CountDownLatch serverOpened = new CountDownLatch(1);

        try (MockWebServer server = new MockWebServer()) {
            server.enqueue(new MockResponse().withWebSocketUpgrade(new WebSocketListener() {
                @Override public void onOpen(WebSocket webSocket, Response response) {
                    serverSocketRef.set(webSocket);
                    webSocket.send("{\"type\":\"hello\",\"serverId\":\"srv-lan-01\",\"authRequired\":true}");
                    serverOpened.countDown();
                }

                @Override public void onMessage(WebSocket webSocket, String text) {
                    serverReceived.add(text);
                }
            }));
            server.start();

            OkHttpClient client = new OkHttpClient();
            AtomicReference<WebSocket> clientSocketRef = new AtomicReference<>();
            CountDownLatch pairedLatch = new CountDownLatch(1);
            FakeHost host = new FakeHost() {
                @Override public void sendText(String json) {
                    super.sendText(json);
                    WebSocket ws = clientSocketRef.get();
                    if (ws != null) ws.send(json);
                }

                @Override public void savePairing(String serverId, String deviceId, String token) {
                    super.savePairing(serverId, deviceId, token);
                    pairedLatch.countDown();
                }
            };
            VoiceSessionController controller = new VoiceSessionController(clock::get, "HUAWEI NNE-AN00", host);
            controller.setRecording(true);

            WebSocket clientWs = client.newWebSocket(
                new Request.Builder().url(server.url("/lan/ws")).build(),
                new WebSocketListener() {
                    @Override public void onOpen(WebSocket webSocket, Response response) {
                        clientSocketRef.set(webSocket);
                        controller.onSocketOpened();
                    }

                    @Override public void onMessage(WebSocket webSocket, String text) {
                        controller.onTextMessage(text);
                    }
                }
            );

            assertTrue(serverOpened.await(5, TimeUnit.SECONDS));
            String firstFrame = serverReceived.poll(5, TimeUnit.SECONDS);
            assertEquals(VoiceSessionController.FORMAT_FRAME, firstFrame);

            String pairReqRaw = serverReceived.poll(5, TimeUnit.SECONDS);
            assertNotNull(pairReqRaw);
            JSONObject pairReq = new JSONObject(pairReqRaw);
            assertEquals("pair_request", pairReq.getString("type"));
            assertEquals("HUAWEI NNE-AN00", pairReq.getString("name"));
            assertEquals(5, pairReq.getJSONArray("tools").length());

            // Must NOT transmit any microphone audio while in PAIRING state, even past LEGACY_BRIDGE_GRACE_MS.
            clock.addAndGet(5000L);
            assertEquals(OrbState.PAIRING, controller.currentState());
            assertFalse(controller.shouldTransmitMicFrame());

            WebSocket serverWs = serverSocketRef.get();
            serverWs.send("{\"type\":\"pair_code\",\"code\":\"482915\",\"expiresAt\":999999,\"serverId\":\"srv-lan-01\"}");

            long deadline = System.currentTimeMillis() + 3000L;
            while (System.currentTimeMillis() < deadline && controller.pairingCode().isEmpty()) {
                Thread.sleep(15);
            }
            assertEquals("482 915", controller.pairingCode());
            assertTrue(controller.currentCaption(OrbState.PAIRING).contains("个人空间"));
            assertFalse(controller.shouldTransmitMicFrame());

            // Member claims the 6-digit code in Portal -> server pushes `paired`.
            serverWs.send("{\"type\":\"paired\",\"deviceId\":\"dev-study-01\",\"displayName\":\"书房语音屏\",\"token\":\"tok_secret_1234567890\",\"serverId\":\"srv-lan-01\"}");
            assertTrue(pairedLatch.await(5, TimeUnit.SECONDS));

            assertEquals("srv-lan-01", host.savedServerId);
            assertEquals("dev-study-01", host.savedDeviceId);
            assertEquals("tok_secret_1234567890", host.savedToken);
            assertEquals("", controller.pairingCode());
            assertEquals(OrbState.LISTENING, controller.currentState());
            assertTrue(controller.shouldTransmitMicFrame());

            clientWs.close(1000, null);
            client.dispatcher().executorService().shutdown();
        }
    }

    @Test
    public void handlesMultiTurnRecoverySpeakerEchoGateAndTapInterrupt() {
        AtomicLong clock = new AtomicLong(10_000L);
        FakeHost host = new FakeHost();
        VoiceSessionController controller = new VoiceSessionController(clock::get, "PixelDesk-7", host);
        controller.setRecording(true);
        controller.onSocketOpened();
        controller.onTextMessage("{\"type\":\"auth_ok\",\"deviceId\":\"dev-1\",\"serverId\":\"srv-1\"}");

        assertEquals(OrbState.LISTENING, controller.currentState());
        assertTrue(controller.shouldTransmitMicFrame());

        // Turn 1 enters THINKING with tool_progress.
        controller.onTextMessage("{\"type\":\"voice_state\",\"state\":\"thinking\"}");
        controller.onTextMessage("{\"type\":\"tool_progress\",\"text\":\"正在调节客厅空调…\"}");
        assertEquals(OrbState.THINKING, controller.currentState());
        assertEquals("正在调节客厅空调…", controller.currentCaption(OrbState.THINKING));
        assertTrue(controller.canInterrupt());

        // Server streams subtitle + binary PCM frames -> enters SPEAKING and gates microphone echo!
        controller.onTextMessage("{\"type\":\"subtitle\",\"text\":\"已将客厅空调设为 24 度。\"}");
        assertTrue(controller.shouldAcceptBinaryPlayback(640));
        controller.onPlaybackWritten(220L);
        assertEquals(OrbState.SPEAKING, controller.currentState());
        assertEquals("已将客厅空调设为 24 度。", controller.currentCaption(OrbState.SPEAKING));
        assertFalse("Mic must be gated during active speaker playback", controller.shouldTransmitMicFrame());

        controller.onTextMessage("{\"type\":\"voice_state\",\"state\":\"turn_complete\"}");
        // No local TTS fallback should trigger when binary PCM was already played!
        assertTrue(host.localSpeeches.isEmpty());

        // Advance past playback window (220ms), still inside ECHO_TAIL_MS (240ms) and TURN_COMPLETE_SETTLE_MS (1100ms).
        clock.addAndGet(300L);
        assertEquals(OrbState.TURN_COMPLETE, controller.currentState());
        assertFalse("Mic must remain gated during room-reverb echo tail", controller.shouldTransmitMicFrame());
        // Reply subtitle stays visible during the settle window.
        assertEquals("已将客厅空调设为 24 度。", controller.currentCaption(OrbState.TURN_COMPLETE));

        // Advance past TURN_COMPLETE_SETTLE_MS -> automatically resumes LISTENING for Turn 2!
        clock.addAndGet(1000L);
        assertEquals(OrbState.LISTENING, controller.currentState());
        assertTrue("Mic must automatically re-open for Turn 2", controller.shouldTransmitMicFrame());

        // Turn 2: test tap-to-interrupt mid-playback!
        controller.onTextMessage("{\"type\":\"voice_state\",\"state\":\"thinking\"}");
        assertTrue(controller.shouldAcceptBinaryPlayback(640));
        controller.onPlaybackWritten(220L);
        int epochBefore = controller.playbackEpoch();
        controller.interrupt();

        assertEquals(epochBefore + 1, controller.playbackEpoch());
        assertTrue(host.flushCount > 0);
        assertEquals(VoiceSessionController.INTERRUPT_FRAME, host.outbound.get(host.outbound.size() - 1));
        assertFalse("Trailing frames from interrupted turn must be discarded", controller.shouldAcceptBinaryPlayback(640));
        assertEquals("Must return immediately to LISTENING after user interrupt", OrbState.LISTENING, controller.currentState());
        assertTrue(controller.shouldTransmitMicFrame());
    }

    @Test
    public void triggersLocalTtsFallbackOnlyForSubtitleWithoutBinaryPcm() {
        AtomicLong clock = new AtomicLong(5000L);
        FakeHost host = new FakeHost();
        VoiceSessionController controller = new VoiceSessionController(clock::get, "Nova8SE", host);
        controller.setRecording(true);
        controller.onSocketOpened();
        controller.onTextMessage("{\"type\":\"auth_ok\",\"deviceId\":\"dev-1\",\"serverId\":\"srv-1\"}");

        controller.onTextMessage("{\"type\":\"voice_state\",\"state\":\"thinking\"}");
        controller.onTextMessage("{\"type\":\"subtitle\",\"text\":\"今天下午三点有家庭日程。\"}");
        controller.onTextMessage("{\"type\":\"voice_state\",\"state\":\"turn_complete\"}");

        assertEquals(1, host.localSpeeches.size());
        assertEquals("0:今天下午三点有家庭日程。", host.localSpeeches.get(0));
        assertEquals("今天下午三点有家庭日程。", controller.currentCaption(controller.currentState()));
    }

    @Test
    public void adoptsLegacyPlainPcmBridgeAfterGracePeriod() {
        AtomicLong clock = new AtomicLong(1000L);
        FakeHost host = new FakeHost();
        VoiceSessionController controller = new VoiceSessionController(clock::get, "Nova8SE", host);
        controller.setRecording(true);
        controller.onSocketOpened();

        // Immediately after open, wait for potential CoNest `hello` before transmitting mic audio.
        assertEquals(OrbState.CONNECTING, controller.currentState());
        assertFalse(controller.shouldTransmitMicFrame());

        // After 1.5s without CoNest auth handshake, adopt plain PCM bridge (`bridge/server.js`).
        clock.addAndGet(VoiceSessionController.LEGACY_BRIDGE_GRACE_MS);
        assertEquals(OrbState.LISTENING, controller.currentState());
        assertTrue(controller.shouldTransmitMicFrame());
    }

    @Test
    public void executesAllFiveDeviceMcpToolsAndClearsTokenOn4401() throws Exception {
        AtomicLong clock = new AtomicLong(20_000L);
        FakeHost host = new FakeHost();
        VoiceSessionController controller = new VoiceSessionController(clock::get, "DeskScreen", host);
        controller.setRecording(true);
        controller.onSocketOpened();
        controller.onTextMessage("{\"type\":\"auth_ok\",\"deviceId\":\"dev-desk\",\"serverId\":\"srv-main\"}");
        host.outbound.clear();

        // 1. tools/list
        controller.onTextMessage("{\"type\":\"mcp\",\"payload\":{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/list\",\"params\":{}}}");
        assertEquals(1, host.outbound.size());
        JSONObject listResp = new JSONObject(host.outbound.remove(0));
        JSONArray tools = listResp.getJSONObject("payload").getJSONObject("result").getJSONArray("tools");
        assertEquals(5, tools.length());

        // 2. self.screen.show_notice
        controller.onTextMessage("{\"type\":\"mcp\",\"payload\":{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"self.screen.show_notice\",\"arguments\":{\"text\":\"10分钟后关火\",\"duration_seconds\":60}}}}");
        assertEquals("10分钟后关火", controller.currentCaption(OrbState.LISTENING));
        host.outbound.clear();

        // 3. self.status.get
        controller.onTextMessage("{\"type\":\"mcp\",\"payload\":{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"self.status.get\",\"arguments\":{}}}}");
        JSONObject statusResp = new JSONObject(host.outbound.remove(0));
        String statusText = statusResp.getJSONObject("payload").getJSONObject("result")
            .getJSONArray("content").getJSONObject(0).getString("text");
        JSONObject statusJson = new JSONObject(statusText);
        assertEquals("listening", statusJson.getString("state"));
        assertEquals("10分钟后关火", statusJson.getString("notice"));

        // 4. self.screen.clear_notice
        controller.onTextMessage("{\"type\":\"mcp\",\"payload\":{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"tools/call\",\"params\":{\"name\":\"self.screen.clear_notice\",\"arguments\":{}}}}");
        assertEquals("", controller.currentCaption(OrbState.LISTENING));
        host.outbound.clear();

        // 5. self.audio.set_muted
        controller.onTextMessage("{\"type\":\"mcp\",\"payload\":{\"jsonrpc\":\"2.0\",\"id\":5,\"method\":\"tools/call\",\"params\":{\"name\":\"self.audio.set_muted\",\"arguments\":{\"muted\":true}}}}");
        assertTrue(controller.isMuted());
        assertEquals(OrbState.MUTED, controller.currentState());
        host.outbound.clear();

        // 6. self.audio.speak
        controller.setMuted(false);
        controller.onTextMessage("{\"type\":\"mcp\",\"payload\":{\"jsonrpc\":\"2.0\",\"id\":6,\"method\":\"tools/call\",\"params\":{\"name\":\"self.audio.speak\",\"arguments\":{\"text\":\"早上好，准备出发啦！\"}}}}");
        assertEquals(1, host.localSpeeches.size());
        assertEquals("0:早上好，准备出发啦！", host.localSpeeches.get(0));
        assertEquals("早上好，准备出发啦！", controller.currentCaption(OrbState.LISTENING));

        // 7. Revocation via WebSocket close code 4401 clears stored pairing token immediately.
        host.savedToken = "tok_active";
        controller.onSocketClosed(4401);
        assertEquals(1, host.clearPairingCount);
        assertEquals("", host.savedToken);
    }

    @Test
    public void recordsVoiceDialoguePacketsWaveformsDurationsTranscriptsAndInterrupts() {
        AtomicLong clock = new AtomicLong(1_000L);
        FakeHost host = new FakeHost();
        VoiceSessionController controller = new VoiceSessionController(
            clock::get,
            () -> "15:42:10",
            "PixelDesk-7",
            host
        );
        controller.setRecording(true);
        controller.onSocketOpened();
        controller.onTextMessage("{\"type\":\"auth_ok\",\"deviceId\":\"dev-1\",\"serverId\":\"srv-1\"}");

        // User speaks 40 frames x 20ms = 800ms with rising & falling mic levels.
        for (int i = 0; i < 40; i++) {
            float lvl = 0.20f + 0.65f * (float) Math.sin((Math.PI * i) / 39.0);
            controller.onMicFrameSample(lvl, 20L);
            clock.addAndGet(20L);
        }

        // Server enters THINKING -> commits USER_VOICE packet #1 with real 800ms duration & 12-bar waveform.
        controller.onTextMessage("{\"type\":\"voice_state\",\"state\":\"thinking\"}");
        List<VoiceDialogueItem> afterThinking = controller.dialogueItems();
        assertEquals(1, afterThinking.size());
        VoiceDialogueItem userTurn1 = afterThinking.get(0);
        assertEquals(EntryKind.USER_VOICE, userTurn1.kind);
        assertEquals(1, userTurn1.turn);
        assertEquals(800L, userTurn1.durationMs);
        assertEquals(12, userTurn1.waveform.length);
        assertEquals("15:42:10", userTurn1.timestamp);

        // Optional future user transcript attaches cleanly to the same turn's USER_VOICE packet!
        controller.onTextMessage("{\"type\":\"transcript\",\"role\":\"user\",\"text\":\"帮我查一下今天下午的安排\"}");
        assertEquals(1, controller.dialogueItems().size());
        assertEquals("帮我查一下今天下午的安排", controller.dialogueItems().get(0).text);

        // Tool progress updates in-place within the same turn without duplicating entries.
        controller.onTextMessage("{\"type\":\"tool_progress\",\"text\":\"正在查询日程…\"}");
        controller.onTextMessage("{\"type\":\"tool_progress\",\"text\":\"正在汇总家庭提醒…\"}");
        assertEquals(2, controller.dialogueItems().size());
        assertEquals(EntryKind.TOOL_PROGRESS, controller.dialogueItems().get(1).kind);
        assertEquals("正在汇总家庭提醒…", controller.dialogueItems().get(1).text);
        assertTrue(controller.dialogueItems().get(1).active);

        // Assistant streams subtitle + 30 PCM frames (600ms) -> creates ASSISTANT_VOICE packet and deactivates progress.
        controller.onTextMessage("{\"type\":\"subtitle\",\"text\":\"下午四点有超市采购提醒。\"}");
        assertTrue(controller.shouldAcceptBinaryPlayback(640));
        for (int i = 0; i < 30; i++) {
            controller.onPlaybackSample(0.35f + (i % 5) * 0.12f, 220L, 20L);
            clock.addAndGet(20L);
        }
        List<VoiceDialogueItem> duringReply = controller.dialogueItems();
        assertEquals(3, duringReply.size());
        assertFalse(duringReply.get(1).active);
        VoiceDialogueItem assistantTurn1 = duringReply.get(2);
        assertEquals(EntryKind.ASSISTANT_VOICE, assistantTurn1.kind);
        assertEquals("下午四点有超市采购提醒。", assistantTurn1.text);
        assertEquals(600L, assistantTurn1.durationMs);
        assertTrue(assistantTurn1.active);
        assertFalse(assistantTurn1.interrupted);

        // Interrupting mid-reply marks the assistant voice packet as interrupted and inactive.
        controller.interrupt();
        VoiceDialogueItem afterInterrupt = controller.dialogueItems().get(2);
        assertFalse(afterInterrupt.active);
        assertTrue(afterInterrupt.interrupted);
    }

    @Test
    public void convertsMultiRateStereoAndPaddedWavInto16kMonoFrames() throws Exception {
        // Build a 24 kHz stereo WAV with an odd-length JUNK chunk (testing word-alignment padding) and 480 stereo frames (20ms).
        byte[] wav = buildTestWav(24000, 2, 480, true);
        List<byte[]> frames = WavPcmConverter.wavTo16kMonoFrames(wav);
        // 20ms at 16 kHz mono 16-bit = exactly 320 samples = 640 bytes (1 frame).
        assertEquals(1, frames.size());
        assertEquals(640, frames.get(0).length);

        // Build a 16 kHz mono WAV of 640 samples (40ms = 2 x 640-byte frames).
        List<byte[]> exact = WavPcmConverter.wavTo16kMonoFrames(buildTestWav(16000, 1, 640, false));
        assertEquals(2, exact.size());
        assertEquals(640, exact.get(0).length);
        assertEquals(640, exact.get(1).length);
    }

    @Test
    public void pinsSelfSignedLanTlsCertificateBySha256Fingerprint() throws Exception {
        HeldCertificate genuineCert = new HeldCertificate.Builder()
            .commonName("conest-lan-node")
            .build();
        HeldCertificate rogueCert = new HeldCertificate.Builder()
            .commonName("rogue-lan-node")
            .build();

        String genuineFp = PinnedTls.sha256Hex(genuineCert.certificate().getEncoded()).substring(0, 32);
        String rogueFp = PinnedTls.sha256Hex(rogueCert.certificate().getEncoded()).substring(0, 32);

        HandshakeCertificates serverHandshake = new HandshakeCertificates.Builder()
            .heldCertificate(genuineCert)
            .build();

        try (MockWebServer server = new MockWebServer()) {
            server.useHttps(serverHandshake.sslSocketFactory(), false);
            server.enqueue(new MockResponse().setBody("{\"service\":\"conest-lan\"}"));
            server.enqueue(new MockResponse().setBody("{\"service\":\"conest-lan\"}"));
            server.start();

            // 1. Matching mDNS `fp` pin succeeds over HTTPS even with a self-signed cert whose CN != 127.0.0.1!
            OkHttpClient pinnedOk = PinnedTls.pin(new OkHttpClient.Builder(), genuineFp).build();
            try (Response okResp = pinnedOk.newCall(new Request.Builder().url(server.url("/lan/info")).build()).execute()) {
                assertEquals(200, okResp.code());
            }

            // 2. Mismatched `fp` pin is rejected during TLS handshake!
            OkHttpClient pinnedWrong = PinnedTls.pin(new OkHttpClient.Builder(), rogueFp).build();
            AtomicBoolean rejected = new AtomicBoolean(false);
            assertThrows(SSLHandshakeException.class, () -> {
                try (Response ignored = pinnedWrong.newCall(new Request.Builder().url(server.url("/lan/info")).build()).execute()) {
                    rejected.set(false);
                }
            });
        }
    }

    private static byte[] buildTestWav(int sampleRate, int channels, int frameCount, boolean includeOddJunkChunk) throws Exception {
        int pcmBytesLen = frameCount * channels * 2;
        ByteBuffer pcm = ByteBuffer.allocate(pcmBytesLen).order(ByteOrder.LITTLE_ENDIAN);
        for (int i = 0; i < frameCount; i++) {
            short val = (short) ((i % 2 == 0) ? 4000 : -4000);
            for (int c = 0; c < channels; c++) pcm.putShort(val);
        }

        ByteArrayOutputStream chunks = new ByteArrayOutputStream();
        if (includeOddJunkChunk) {
            chunks.write("JUNK".getBytes(StandardCharsets.US_ASCII));
            chunks.write(int32LE(3));
            chunks.write(new byte[]{1, 2, 3, 0}); // 3 bytes + 1 pad byte
        }
        chunks.write("fmt ".getBytes(StandardCharsets.US_ASCII));
        chunks.write(int32LE(16));
        ByteBuffer fmt = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN);
        fmt.putShort((short) 1); // PCM
        fmt.putShort((short) channels);
        fmt.putInt(sampleRate);
        fmt.putInt(sampleRate * channels * 2);
        fmt.putShort((short) (channels * 2));
        fmt.putShort((short) 16);
        chunks.write(fmt.array());

        chunks.write("data".getBytes(StandardCharsets.US_ASCII));
        chunks.write(int32LE(pcmBytesLen));
        chunks.write(pcm.array());

        byte[] body = chunks.toByteArray();
        ByteArrayOutputStream riff = new ByteArrayOutputStream(12 + body.length);
        riff.write("RIFF".getBytes(StandardCharsets.US_ASCII));
        riff.write(int32LE(4 + body.length));
        riff.write("WAVE".getBytes(StandardCharsets.US_ASCII));
        riff.write(body);
        return riff.toByteArray();
    }

    private static byte[] int32LE(int v) {
        return ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(v).array();
    }
}
