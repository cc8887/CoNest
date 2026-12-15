package com.conest.voiceterminal;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.function.LongSupplier;
import java.util.function.Supplier;

/**
 * Pure, deterministic protocol and state-machine controller for CoNest Voice Terminal sessions.
 * Decouples WebSocket control/MCP/multi-turn/echo-gating/dialogue-stream logic from Android `Service`
 * and hardware audio threads so every transition can be unit-tested on the JVM while driving `VoiceService`.
 */
final class VoiceSessionController {
    static final String FORMAT_FRAME = "{\"type\":\"format\",\"encoding\":\"pcm_s16le\",\"rate\":16000,\"channels\":1}";
    static final String INTERRUPT_FRAME = "{\"type\":\"interrupt\"}";
    /** Room-reverb tail after AudioTrack playback finishes before microphone frames resume uploading to server VAD. */
    static final long ECHO_TAIL_MS = 240L;
    /** Brief settle window for TURN_COMPLETE before automatically returning to active LISTENING for the next turn. */
    static final long TURN_COMPLETE_SETTLE_MS = 1100L;
    /** Plain PCM test bridges never send `hello`/`auth_ok`; adopt them after this grace period without CoNest handshake. */
    static final long LEGACY_BRIDGE_GRACE_MS = 1500L;
    static final int WAVEFORM_BARS = 12;
    static final int MAX_DIALOGUE_ITEMS = 24;

    enum OrbState {
        IDLE("idle"),
        CONNECTING("connecting"),
        PAIRING("connecting"),
        LISTENING("listening"),
        THINKING("thinking"),
        SPEAKING("speaking"),
        TURN_COMPLETE("idle"),
        MUTED("disabled"),
        ERROR("error");

        final String id;
        OrbState(String id) { this.id = id; }
    }

    enum EntryKind {
        USER_VOICE,
        ASSISTANT_VOICE,
        TOOL_PROGRESS,
        SYSTEM_NOTICE
    }

    static final class VoiceDialogueItem {
        final int id;
        final int turn;
        final EntryKind kind;
        final String text;
        final long durationMs;
        final int[] waveform;
        final boolean active;
        final boolean interrupted;
        final String timestamp;

        VoiceDialogueItem(
            int id,
            int turn,
            EntryKind kind,
            String text,
            long durationMs,
            int[] waveform,
            boolean active,
            boolean interrupted,
            String timestamp
        ) {
            this.id = id;
            this.turn = turn;
            this.kind = kind;
            this.text = text != null ? text : "";
            this.durationMs = Math.max(0L, durationMs);
            this.waveform = waveform != null && waveform.length == WAVEFORM_BARS
                ? Arrays.copyOf(waveform, WAVEFORM_BARS)
                : cadenceWaveform(id * 37);
            this.active = active;
            this.interrupted = interrupted;
            this.timestamp = timestamp != null ? timestamp : "00:00";
        }
    }

    private static final class MutableDialogueEntry {
        final int id;
        final int turn;
        final EntryKind kind;
        final String timestamp;
        String text;
        long durationMs;
        int[] waveform;
        boolean active;
        boolean interrupted;
        boolean realPlaybackMeasured;

        MutableDialogueEntry(int id, int turn, EntryKind kind, String text, long durationMs, int[] waveform, boolean active, String timestamp) {
            this.id = id;
            this.turn = turn;
            this.kind = kind;
            this.text = text != null ? text : "";
            this.durationMs = Math.max(0L, durationMs);
            this.waveform = waveform != null ? Arrays.copyOf(waveform, WAVEFORM_BARS) : cadenceWaveform(id * 37);
            this.active = active;
            this.timestamp = timestamp;
        }

        VoiceDialogueItem freeze(boolean stillSpeaking) {
            boolean effectiveActive = kind == EntryKind.ASSISTANT_VOICE ? (active && stillSpeaking) : active;
            return new VoiceDialogueItem(id, turn, kind, text, durationMs, waveform, effectiveActive, interrupted, timestamp);
        }
    }

    private static final class WaveformSampler {
        private static final int CAPACITY = 96;
        private final float[] samples = new float[CAPACITY];
        private int count;
        private int stride = 1;
        private int subTick;
        private long durationMs;

        void reset() {
            count = 0;
            stride = 1;
            subTick = 0;
            durationMs = 0L;
        }

        void add(float level, long frameMs) {
            float clamped = Math.max(0f, Math.min(1f, level));
            durationMs += Math.max(0L, frameMs);
            if (++subTick < stride) return;
            subTick = 0;
            if (count == CAPACITY) {
                int half = CAPACITY / 2;
                for (int i = 0; i < half; i++) {
                    samples[i] = Math.max(samples[i * 2], samples[i * 2 + 1]);
                }
                count = half;
                stride *= 2;
            }
            samples[count++] = clamped;
        }

        long durationMs() {
            return durationMs;
        }

        boolean hasSamples() {
            return count > 0 && durationMs > 0L;
        }

        int[] toTwelveBars(int fallbackSeed) {
            if (count == 0) return cadenceWaveform(fallbackSeed);
            int[] bars = new int[WAVEFORM_BARS];
            for (int b = 0; b < WAVEFORM_BARS; b++) {
                int start = (b * count) / WAVEFORM_BARS;
                int end = Math.max(start + 1, ((b + 1) * count) / WAVEFORM_BARS);
                float peak = 0f;
                float sum = 0f;
                int n = 0;
                for (int i = start; i < end && i < count; i++) {
                    float v = samples[i];
                    if (v > peak) peak = v;
                    sum += v;
                    n++;
                }
                float avg = n > 0 ? sum / n : 0f;
                float blended = peak * 0.65f + avg * 0.35f;
                bars[b] = Math.max(1, Math.min(8, Math.round(1f + blended * 7f)));
            }
            return bars;
        }
    }

    interface HostCallbacks {
        void sendText(String json);
        void savePairing(String serverId, String deviceId, String token);
        void updateServerId(String serverId);
        void clearPairing();
        void onFlushPlayback();
        /** Optional local Android TextToSpeech synthesis when the server delivers a text subtitle without binary PCM audio. */
        void onSpeakLocally(String text, int epoch);
    }

    private final LongSupplier clockMs;
    private final Supplier<String> wallClock;
    private final String deviceModel;
    private final HostCallbacks host;
    private final DeviceMcpResponder.TerminalActions mcpActions;

    private boolean connected;
    private boolean authenticated;
    private boolean voiceEnabled = true;
    private long voiceGeneration;
    private boolean recording;
    private boolean muted;
    private boolean discardReply;
    private boolean turnReceivedBinaryPcm;
    private boolean handshakeSeen;
    private long openedAt;
    private int playbackEpoch;
    private OrbState bridgeState = OrbState.CONNECTING;
    private long playbackActiveUntil;
    private long turnCompleteUntil;
    private long replyVisibleUntil;
    private long noticeActiveUntil;
    private String pairingCode = "";
    private String pairingHint = "";
    private String replyCaption = "";
    private String progressCaption = "";
    private String noticeCaption = "";
    private String speakerLabel = "";
    private final List<VoicePickup> pickups = new ArrayList<>();

    static final class VoicePickup {
        final String url;
        final String qr;
        final long until;

        VoicePickup(String url, String qr, long until) {
            this.url = url;
            this.qr = qr;
            this.until = until;
        }
    }

    private final List<MutableDialogueEntry> dialogueLog = new ArrayList<>();
    private final WaveformSampler micSampler = new WaveformSampler();
    private final WaveformSampler replySampler = new WaveformSampler();
    private boolean micBurstActive;
    private long micTrailingSilenceMs;
    private int nextEntryId = 1;
    private int currentTurn;
    private int dialogueRevision;
    private int cachedSnapshotRevision = -1;
    private boolean cachedSnapshotSpeaking;
    private List<VoiceDialogueItem> cachedSnapshot = Collections.emptyList();

    VoiceSessionController(LongSupplier clockMs, String deviceModel, HostCallbacks host) {
        this(clockMs, null, deviceModel, host);
    }

    VoiceSessionController(LongSupplier clockMs, Supplier<String> wallClock, String deviceModel, HostCallbacks host) {
        this.clockMs = clockMs;
        this.wallClock = wallClock;
        this.deviceModel = (deviceModel != null && !deviceModel.trim().isEmpty()) ? deviceModel.trim() : "CoNest 语音终端";
        this.host = host;
        this.mcpActions = new DeviceMcpResponder.TerminalActions() {
            @Override public String currentStateId() { return currentState().name().toLowerCase(); }
            @Override public boolean isMuted() { return muted; }
            @Override public boolean isConnected() { return VoiceSessionController.this.isConnected(); }
            @Override public String currentNotice() {
                return clockMs.getAsLong() < noticeActiveUntil ? noticeCaption : "";
            }
            @Override public void showNotice(String text, int durationSeconds) {
                String clean = sanitizeCaption(text);
                noticeCaption = clean;
                noticeActiveUntil = clockMs.getAsLong() + durationSeconds * 1000L;
                if (!clean.isEmpty()) {
                    deactivateKind(EntryKind.SYSTEM_NOTICE);
                    appendEntry(new MutableDialogueEntry(
                        nextEntryId++, 0, EntryKind.SYSTEM_NOTICE, clean,
                        durationSeconds * 1000L, cadenceWaveform(clean.hashCode()), true, currentTimeLabel()
                    ));
                }
            }
            @Override public void clearNotice() {
                noticeCaption = "";
                noticeActiveUntil = 0L;
                deactivateKind(EntryKind.SYSTEM_NOTICE);
            }
            @Override public void setMuted(boolean targetMuted) {
                VoiceSessionController.this.setMuted(targetMuted);
            }
            @Override public void speakText(String text) {
                String clean = sanitizeCaption(text);
                if (clean.isEmpty()) return;
                discardReply = false;
                replyCaption = clean;
                long estMs = Math.max(1600L, clean.length() * 155L);
                replyVisibleUntil = clockMs.getAsLong() + Math.max(3500L, estMs);
                replySampler.reset();
                upsertAssistantEntry(0, clean, estMs, cadenceWaveform(clean.hashCode()), true);
                host.onSpeakLocally(clean, playbackEpoch);
            }
        };
    }

    private String currentTimeLabel() {
        if (wallClock != null) {
            String supplied = wallClock.get();
            if (supplied != null && !supplied.isEmpty()) return supplied;
        }
        long elapsedSec = Math.max(0L, (clockMs.getAsLong() - openedAt) / 1000L);
        return String.format(Locale.US, "%02d:%02d", (elapsedSec / 60L) % 60L, elapsedSec % 60L);
    }

    static int[] cadenceWaveform(int seed) {
        int[] out = new int[WAVEFORM_BARS];
        int s = seed == 0 ? 0x5f3759df : seed;
        for (int i = 0; i < WAVEFORM_BARS; i++) {
            s ^= (s << 13);
            s ^= (s >>> 17);
            s ^= (s << 5);
            int arch = (i == 0 || i == WAVEFORM_BARS - 1) ? 2 : (i >= 3 && i <= 8 ? 5 : 3);
            int jitter = Math.abs(s) % 4;
            out[i] = Math.max(2, Math.min(8, arch + jitter - 1));
        }
        return out;
    }

    private void appendEntry(MutableDialogueEntry entry) {
        dialogueLog.add(entry);
        while (dialogueLog.size() > MAX_DIALOGUE_ITEMS) {
            dialogueLog.remove(0);
        }
        dialogueRevision++;
    }

    private void deactivateKind(EntryKind kind) {
        boolean changed = false;
        for (MutableDialogueEntry entry : dialogueLog) {
            if (entry.kind == kind && entry.active) {
                entry.active = false;
                changed = true;
            }
        }
        if (changed) dialogueRevision++;
    }

    private MutableDialogueEntry findTurnEntry(int turn, EntryKind kind) {
        for (int i = dialogueLog.size() - 1; i >= 0; i--) {
            MutableDialogueEntry e = dialogueLog.get(i);
            if (e.turn == turn && e.kind == kind) return e;
        }
        return null;
    }

    private void upsertUserEntry(int turn, String transcript, long explicitDurationMs) {
        MutableDialogueEntry existing = turn > 0 ? findTurnEntry(turn, EntryKind.USER_VOICE) : null;
        long sampledMs = micSampler.hasSamples() ? micSampler.durationMs() : 0L;
        long duration = explicitDurationMs > 0L ? explicitDurationMs : sampledMs;
        if (existing != null) {
            if (transcript != null && !transcript.isEmpty()) existing.text = transcript;
            if (duration > 0L) existing.durationMs = duration;
            if (micSampler.hasSamples()) existing.waveform = micSampler.toTwelveBars(turn * 31);
            existing.active = false;
            dialogueRevision++;
        } else {
            int seed = (transcript != null && !transcript.isEmpty()) ? transcript.hashCode() : (turn * 31 + nextEntryId);
            int[] wave = micSampler.hasSamples() ? micSampler.toTwelveBars(seed) : cadenceWaveform(seed);
            appendEntry(new MutableDialogueEntry(
                nextEntryId++, turn, EntryKind.USER_VOICE,
                transcript != null ? transcript : "",
                duration, wave, false, currentTimeLabel()
            ));
        }
        micSampler.reset();
        micBurstActive = false;
        micTrailingSilenceMs = 0L;
    }

    private void upsertProgressEntry(int turn, String progress) {
        if (progress == null || progress.isEmpty()) return;
        MutableDialogueEntry existing = findTurnEntry(turn, EntryKind.TOOL_PROGRESS);
        if (existing != null) {
            existing.text = progress;
            existing.active = true;
            dialogueRevision++;
        } else {
            appendEntry(new MutableDialogueEntry(
                nextEntryId++, turn, EntryKind.TOOL_PROGRESS, progress,
                0L, cadenceWaveform(progress.hashCode()), true, currentTimeLabel()
            ));
        }
    }

    private MutableDialogueEntry upsertAssistantEntry(int turn, String subtitle, long estDurationMs, int[] wave, boolean active) {
        deactivateKind(EntryKind.TOOL_PROGRESS);
        MutableDialogueEntry existing = turn > 0 ? findTurnEntry(turn, EntryKind.ASSISTANT_VOICE) : null;
        if (existing == null && !dialogueLog.isEmpty()) {
            MutableDialogueEntry tail = dialogueLog.get(dialogueLog.size() - 1);
            if (tail.kind == EntryKind.ASSISTANT_VOICE && tail.active && tail.turn == turn) {
                existing = tail;
            }
        }
        if (existing != null) {
            if (subtitle != null && !subtitle.isEmpty()) existing.text = subtitle;
            if (!existing.realPlaybackMeasured && estDurationMs > existing.durationMs) {
                existing.durationMs = estDurationMs;
            }
            if (wave != null && !existing.realPlaybackMeasured) {
                existing.waveform = Arrays.copyOf(wave, WAVEFORM_BARS);
            }
            existing.active = active;
            dialogueRevision++;
            return existing;
        }
        int seed = (subtitle != null && !subtitle.isEmpty()) ? subtitle.hashCode() : (turn * 53 + nextEntryId);
        MutableDialogueEntry created = new MutableDialogueEntry(
            nextEntryId++, turn, EntryKind.ASSISTANT_VOICE,
            subtitle != null ? subtitle : "",
            estDurationMs,
            wave != null ? wave : cadenceWaveform(seed),
            active,
            currentTimeLabel()
        );
        appendEntry(created);
        return created;
    }

    /**
     * Record outbound microphone energy while actively listening so the user's spoken turn displays an authentic
     * 12-bar pixel voice waveform and duration in the terminal dialogue stream without storing any audio bytes.
     */
    synchronized void onMicFrameSample(float level, long frameMs) {
        if (!shouldTransmitMicFrame()) return;
        if (level >= 0.12f) {
            micBurstActive = true;
            micTrailingSilenceMs = 0L;
            micSampler.add(level, frameMs);
        } else if (micBurstActive) {
            micTrailingSilenceMs += Math.max(0L, frameMs);
            if (micTrailingSilenceMs <= 560L) {
                micSampler.add(level, frameMs);
            } else if (micTrailingSilenceMs >= 1600L) {
                micSampler.reset();
                micBurstActive = false;
                micTrailingSilenceMs = 0L;
            }
        }
    }

    /**
     * Record speaker playback frame energy and duration for the active assistant voice reply.
     */
    synchronized void onPlaybackSample(float level, long activeWindowMs, long frameMs) {
        onPlaybackWritten(activeWindowMs);
        replySampler.add(level, frameMs);
        int targetTurn = currentTurn;
        MutableDialogueEntry entry = upsertAssistantEntry(targetTurn, null, replySampler.durationMs(), null, true);
        entry.realPlaybackMeasured = true;
        entry.durationMs = replySampler.durationMs();
        entry.waveform = replySampler.toTwelveBars(entry.id * 41);
        dialogueRevision++;
    }

    synchronized int currentTurn() {
        return currentTurn;
    }

    synchronized List<VoiceDialogueItem> dialogueItems() {
        long now = clockMs.getAsLong();
        if (now >= noticeActiveUntil) {
            deactivateKind(EntryKind.SYSTEM_NOTICE);
        }
        boolean speakingNow = now < playbackActiveUntil || bridgeState == OrbState.SPEAKING;
        if (cachedSnapshotRevision == dialogueRevision && cachedSnapshotSpeaking == speakingNow) {
            return cachedSnapshot;
        }
        List<VoiceDialogueItem> out = new ArrayList<>(dialogueLog.size());
        for (MutableDialogueEntry entry : dialogueLog) {
            out.add(entry.freeze(speakingNow));
        }
        cachedSnapshot = Collections.unmodifiableList(out);
        cachedSnapshotRevision = dialogueRevision;
        cachedSnapshotSpeaking = speakingNow;
        return cachedSnapshot;
    }

    /**
     * The socket starts unauthenticated: microphone frames stay local until the CoNest gateway confirms `auth_ok`/`paired`,
     * or until a legacy PCM-only bridge is adopted after {@link #LEGACY_BRIDGE_GRACE_MS} without any handshake frame.
     */
    synchronized void onSocketOpened() {
        connected = true;
        authenticated = false;
        voiceEnabled = true;
        voiceGeneration = 0;
        handshakeSeen = false;
        openedAt = clockMs.getAsLong();
        discardReply = false;
        turnReceivedBinaryPcm = false;
        pairingCode = "";
        pairingHint = "";
        bridgeState = OrbState.CONNECTING;
        turnCompleteUntil = 0L;
        micSampler.reset();
        replySampler.reset();
        micBurstActive = false;
        micTrailingSilenceMs = 0L;
        host.sendText(FORMAT_FRAME);
    }

    private void adoptLegacyBridgeIfDue() {
        if (!connected || authenticated || handshakeSeen || bridgeState == OrbState.PAIRING) return;
        if (clockMs.getAsLong() - openedAt >= LEGACY_BRIDGE_GRACE_MS) {
            authenticated = true;
            bridgeState = OrbState.LISTENING;
        }
    }

    synchronized void onSocketClosed(int code) {
        if (code == 4401) {
            host.clearPairing();
        }
        connected = false;
        authenticated = false;
        pickups.clear();
        speakerLabel = "";
        handshakeSeen = false;
        playbackEpoch++;
        playbackActiveUntil = 0L;
        turnCompleteUntil = 0L;
        replyVisibleUntil = 0L;
        pairingCode = "";
        pairingHint = "";
        replyCaption = "";
        progressCaption = "";
        bridgeState = OrbState.CONNECTING;
        micSampler.reset();
        replySampler.reset();
        deactivateKind(EntryKind.TOOL_PROGRESS);
        deactivateKind(EntryKind.ASSISTANT_VOICE);
        host.onFlushPlayback();
    }

    synchronized void setRecording(boolean active) {
        this.recording = active;
    }

    synchronized boolean toggleMute() {
        setMuted(!muted);
        return muted;
    }

    synchronized void setMuted(boolean targetMuted) {
        this.muted = targetMuted;
        if (targetMuted) {
            micSampler.reset();
            micBurstActive = false;
            micTrailingSilenceMs = 0L;
        }
    }

    synchronized boolean isMuted() {
        return muted;
    }

    synchronized boolean isConnected() {
        return connected && bridgeState != OrbState.CONNECTING && bridgeState != OrbState.ERROR;
    }

    synchronized boolean isAuthenticated() {
        adoptLegacyBridgeIfDue();
        return connected && authenticated && bridgeState != OrbState.PAIRING;
    }

    synchronized int playbackEpoch() {
        return playbackEpoch;
    }

    synchronized boolean shouldAcceptBinaryPlayback(int frameBytes) {
        if (frameBytes <= 0 || frameBytes > 64000 || (frameBytes % 2) != 0) return false;
        if (!connected || !authenticated || !voiceEnabled || discardReply) return false;
        turnReceivedBinaryPcm = true;
        return true;
    }

    synchronized void onPlaybackWritten(long activeWindowMs) {
        long now = clockMs.getAsLong();
        playbackActiveUntil = Math.max(playbackActiveUntil, now + activeWindowMs);
        if (!replyCaption.isEmpty()) {
            replyVisibleUntil = Math.max(replyVisibleUntil, playbackActiveUntil + 2200L);
        }
    }

    /**
     * Gate outbound microphone frames while unpaired, muted, or while speaker AudioTrack playback (plus echo tail) is active,
     * preventing the terminal from feeding its own spoken replies back into server-side VAD.
     */
    synchronized boolean shouldTransmitMicFrame() {
        if (capturePaused()) return false;
        long now = clockMs.getAsLong();
        return playbackActiveUntil == 0L || now >= playbackActiveUntil + ECHO_TAIL_MS;
    }

    synchronized boolean capturePaused() {
        adoptLegacyBridgeIfDue();
        return !connected || !authenticated || !voiceEnabled || muted;
    }

    synchronized boolean canInterrupt() {
        long now = clockMs.getAsLong();
        return connected && authenticated && voiceEnabled && (bridgeState == OrbState.THINKING || now < playbackActiveUntil);
    }

    synchronized void interrupt() {
        if (!connected) return;
        discardReply = true;
        playbackEpoch++;
        playbackActiveUntil = 0L;
        turnCompleteUntil = 0L;
        replyVisibleUntil = 0L;
        replyCaption = "";
        progressCaption = "";
        bridgeState = OrbState.LISTENING;
        replySampler.reset();
        deactivateKind(EntryKind.TOOL_PROGRESS);
        for (int i = dialogueLog.size() - 1; i >= 0; i--) {
            MutableDialogueEntry e = dialogueLog.get(i);
            if (e.kind == EntryKind.ASSISTANT_VOICE && (e.turn == currentTurn || e.active)) {
                e.active = false;
                e.interrupted = true;
                dialogueRevision++;
                break;
            }
        }
        host.onFlushPlayback();
        if (authenticated) {
            host.sendText(INTERRUPT_FRAME);
        }
    }

    synchronized void requestFreshPairingCode() {
        if (!connected || bridgeState != OrbState.PAIRING) return;
        pairingHint = "正在刷新 6 位配对码…";
        sendPairRequest();
    }

    synchronized OrbState currentState() {
        adoptLegacyBridgeIfDue();
        long now = clockMs.getAsLong();
        if (connected && bridgeState == OrbState.PAIRING) return OrbState.PAIRING;
        if (muted) return OrbState.MUTED;
        if (now < playbackActiveUntil) return OrbState.SPEAKING;
        if (!connected) return OrbState.CONNECTING;
        if (!voiceEnabled) return OrbState.IDLE;
        if (bridgeState == OrbState.TURN_COMPLETE) {
            if (now >= turnCompleteUntil) {
                bridgeState = OrbState.LISTENING;
            } else {
                return OrbState.TURN_COMPLETE;
            }
        }
        if (bridgeState == OrbState.LISTENING && !recording) return OrbState.CONNECTING;
        return bridgeState;
    }

    synchronized String pairingCode() {
        return bridgeState == OrbState.PAIRING ? pairingCode : "";
    }

    synchronized List<VoicePickup> voicePickups() {
        long now = clockMs.getAsLong();
        pickups.removeIf(item -> item.until <= now);
        return pickups.isEmpty() ? Collections.emptyList() : new ArrayList<>(pickups);
    }

    synchronized String speakerLabel() { return speakerLabel; }

    synchronized String currentCaption(OrbState state) {
        long now = clockMs.getAsLong();
        if (state == OrbState.PAIRING) return pairingHint;
        if (state == OrbState.IDLE && connected && !voiceEnabled) return "语音已关闭";
        if (state == OrbState.THINKING && !progressCaption.isEmpty()) return progressCaption;
        if ((state == OrbState.SPEAKING || now < replyVisibleUntil) && !replyCaption.isEmpty()) {
            return replyCaption;
        }
        if (now < noticeActiveUntil && !noticeCaption.isEmpty()) {
            return noticeCaption;
        }
        return "";
    }

    synchronized void onTextMessage(String rawJson) {
        if (rawJson == null || rawJson.length() > 32768) return;
        try {
            JSONObject message = new JSONObject(rawJson);
            String type = message.optString("type", "");
            if (type.equals("hello") || type.equals("auth_ok") || type.equals("auth_error") || type.startsWith("pair")) {
                handshakeSeen = true;
            }

            if ("hello".equals(type) && message.optBoolean("authRequired", false)) {
                authenticated = false;
                bridgeState = OrbState.PAIRING;
                pairingCode = "";
                pairingHint = "正在申请 6 位配对码…";
                sendPairRequest();
                return;
            }
            if ("pair_code".equals(type)) {
                authenticated = false;
                bridgeState = OrbState.PAIRING;
                String code = message.optString("code", "").trim();
                pairingCode = code.length() == 6 ? code.substring(0, 3) + " " + code.substring(3) : code;
                pairingHint = "在 CoNest 个人空间 → 渠道连接 输入配对码";
                return;
            }
            if ("paired".equals(type)) {
                String deviceId = message.optString("deviceId", "");
                String token = message.optString("token", "");
                String serverId = message.optString("serverId", "");
                if (!token.isEmpty()) {
                    host.savePairing(serverId, deviceId, token);
                }
                authenticated = true;
                pairingCode = "";
                pairingHint = "";
                bridgeState = OrbState.LISTENING;
                host.sendText(FORMAT_FRAME);
                return;
            }
            if ("pair_expired".equals(type)) {
                if (bridgeState == OrbState.PAIRING) {
                    pairingCode = "";
                    pairingHint = "配对码已过期，正在重新获取…";
                    sendPairRequest();
                }
                return;
            }
            if ("pair_error".equals(type)) {
                bridgeState = OrbState.PAIRING;
                pairingHint = sanitizeCaption(message.optString("message", "配对服务繁忙，轻触语音球重试"));
                return;
            }
            if ("auth_ok".equals(type)) {
                String serverId = message.optString("serverId", "");
                if (!serverId.isEmpty()) host.updateServerId(serverId);
                authenticated = true;
                pairingCode = "";
                pairingHint = "";
                bridgeState = OrbState.LISTENING;
                host.sendText(FORMAT_FRAME);
                return;
            }
            if ("auth_error".equals(type)) {
                authenticated = false;
                host.clearPairing();
                return;
            }
            if ("mcp".equals(type)) {
                if (!authenticated) return;
                String response = DeviceMcpResponder.handle(message.optJSONObject("payload"), mcpActions);
                if (response != null) host.sendText(response);
                return;
            }
            if ("voice_availability".equals(type)) {
                long generation = message.optLong("generation", 0L);
                if (!authenticated || generation <= voiceGeneration) return;
                voiceGeneration = generation;
                voiceEnabled = message.optBoolean("enabled", false);
                bridgeState = voiceEnabled ? OrbState.LISTENING : OrbState.IDLE;
                discardReply = !voiceEnabled;
                turnReceivedBinaryPcm = false;
                if (voiceEnabled) {
                    host.sendText(FORMAT_FRAME);
                } else {
                    playbackEpoch++;
                    playbackActiveUntil = turnCompleteUntil = replyVisibleUntil = 0L;
                    replyCaption = progressCaption = "";
                    pickups.clear();
                    speakerLabel = "";
                    deactivateKind(EntryKind.TOOL_PROGRESS);
                    deactivateKind(EntryKind.ASSISTANT_VOICE);
                    host.onFlushPlayback();
                }
                return;
            }
            if (!voiceEnabled) return;
            if ("voice_speaker".equals(type)) {
                if (authenticated) speakerLabel = sanitizeCaption(message.optString("label", ""));
                return;
            }
            if ("voice_pickup".equals(type)) {
                if (!authenticated) return;
                String url = message.optString("url", "");
                String qr = message.optString("qr", "");
                if (url.length() > 512 || !url.startsWith("https://")) return;
                if (!qr.startsWith("data:image/png;base64,") || qr.length() > 24000) qr = "";
                pickups.removeIf(item -> item.url.equals(url) || item.until <= clockMs.getAsLong());
                if (pickups.size() >= 8) pickups.remove(0);
                pickups.add(new VoicePickup(url, qr, clockMs.getAsLong() + 120000L));
                return;
            }
            if ("user_subtitle".equals(type) || "transcript".equals(type)) {
                String role = "user_subtitle".equals(type) ? "user" : message.optString("role", "user");
                String text = sanitizeCaption(message.optString("text", ""));
                long durationMs = Math.max(0L, message.optLong("durationMs", 0L));
                if (!text.isEmpty() || durationMs > 0L) {
                    if ("assistant".equalsIgnoreCase(role)) {
                        if (!discardReply && !text.isEmpty()) {
                            replyCaption = text;
                            long estMs = durationMs > 0L ? durationMs : Math.max(1400L, text.length() * 145L);
                            replyVisibleUntil = clockMs.getAsLong() + Math.max(3500L, text.length() * 150L);
                            upsertAssistantEntry(Math.max(1, currentTurn), text, estMs, null, true);
                        }
                    } else {
                        if (currentTurn == 0 || bridgeState == OrbState.LISTENING || bridgeState == OrbState.TURN_COMPLETE) {
                            currentTurn++;
                        }
                        upsertUserEntry(currentTurn, text, durationMs);
                    }
                }
                return;
            }
            if ("subtitle".equals(type) || "tool_progress".equals(type)) {
                if (!discardReply) {
                    String caption = sanitizeCaption(message.optString("text", ""));
                    if ("subtitle".equals(type)) {
                        if (bridgeState == OrbState.LISTENING || bridgeState == OrbState.TURN_COMPLETE) {
                            turnReceivedBinaryPcm = false;
                        }
                        replyCaption = caption;
                        replyVisibleUntil = clockMs.getAsLong() + Math.max(3500L, caption.length() * 150L);
                        if (!caption.isEmpty()) {
                            if (currentTurn == 0) currentTurn = 1;
                            long estMs = Math.max(1400L, caption.length() * 145L);
                            upsertAssistantEntry(currentTurn, caption, estMs, null, true);
                        }
                    } else {
                        progressCaption = caption;
                        if (!caption.isEmpty()) {
                            if (currentTurn == 0) currentTurn = 1;
                            upsertProgressEntry(currentTurn, caption);
                        }
                    }
                }
                return;
            }
            if ("speak".equals(type)) {
                if (!discardReply) {
                    String text = sanitizeCaption(message.optString("text", ""));
                    if (!text.isEmpty()) {
                        replyCaption = text;
                        long estMs = Math.max(1600L, text.length() * 155L);
                        replyVisibleUntil = clockMs.getAsLong() + Math.max(3500L, estMs);
                        replySampler.reset();
                        upsertAssistantEntry(0, text, estMs, cadenceWaveform(text.hashCode()), true);
                        host.onSpeakLocally(text, playbackEpoch);
                    }
                }
                return;
            }
            if (!"voice_state".equals(type)) return;
            long now = clockMs.getAsLong();
            switch (message.optString("state", "")) {
                case "turn_complete":
                    progressCaption = "";
                    deactivateKind(EntryKind.TOOL_PROGRESS);
                    bridgeState = OrbState.TURN_COMPLETE;
                    turnCompleteUntil = now + TURN_COMPLETE_SETTLE_MS;
                    if (!discardReply && !turnReceivedBinaryPcm && !replyCaption.isEmpty()) {
                        replyVisibleUntil = Math.max(replyVisibleUntil, now + Math.max(3500L, replyCaption.length() * 160L));
                        host.onSpeakLocally(replyCaption, playbackEpoch);
                    }
                    if (!turnReceivedBinaryPcm) {
                        for (int i = dialogueLog.size() - 1; i >= 0; i--) {
                            MutableDialogueEntry e = dialogueLog.get(i);
                            if (e.kind == EntryKind.ASSISTANT_VOICE && e.active) {
                                e.active = false;
                                dialogueRevision++;
                                break;
                            }
                        }
                    }
                    turnReceivedBinaryPcm = false;
                    replySampler.reset();
                    break;
                case "connecting":
                    bridgeState = OrbState.CONNECTING;
                    break;
                case "listening":
                    bridgeState = OrbState.LISTENING;
                    progressCaption = "";
                    deactivateKind(EntryKind.TOOL_PROGRESS);
                    discardReply = false;
                    turnReceivedBinaryPcm = false;
                    break;
                case "thinking":
                    boolean alreadyStartedTurn = bridgeState == OrbState.THINKING;
                    bridgeState = OrbState.THINKING;
                    discardReply = false;
                    turnReceivedBinaryPcm = false;
                    replyCaption = "";
                    replyVisibleUntil = 0L;
                    replySampler.reset();
                    if (!alreadyStartedTurn) {
                        MutableDialogueEntry tail = dialogueLog.isEmpty() ? null : dialogueLog.get(dialogueLog.size() - 1);
                        if (tail == null || tail.kind != EntryKind.USER_VOICE || tail.turn != currentTurn || currentTurn == 0) {
                            currentTurn++;
                        }
                        upsertUserEntry(currentTurn, null, 0L);
                    }
                    break;
                case "error":
                    bridgeState = OrbState.ERROR;
                    progressCaption = "";
                    deactivateKind(EntryKind.TOOL_PROGRESS);
                    break;
                default:
                    break;
            }
        } catch (JSONException ignored) {
            // Legacy PCM-only test bridges may send non-JSON diagnostics.
        }
    }

    private void sendPairRequest() {
        try {
            JSONObject req = new JSONObject()
                .put("type", "pair_request")
                .put("name", deviceModel)
                .put("surfaces", new JSONArray().put("voice"))
                .put("tools", DeviceMcpResponder.toolDescriptors());
            host.sendText(req.toString());
        } catch (JSONException ignored) {}
    }

    static String sanitizeCaption(String raw) {
        if (raw == null) return "";
        String text = raw.replaceAll("[\\p{Cc}\\s]+", " ").trim();
        int length = text.codePointCount(0, text.length());
        return length <= 128 ? text : text.substring(0, text.offsetByCodePoints(0, 128)) + "…";
    }
}
