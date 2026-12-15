package com.conest.voiceterminal;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.media.audiofx.NoiseSuppressor;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import com.conest.voiceterminal.VoiceSessionController.OrbState;
import com.conest.voiceterminal.VoiceSessionController.VoiceDialogueItem;

import java.time.LocalTime;
import java.time.format.DateTimeFormatter;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

public class VoiceService extends Service {
    private static final String TAG = "CoNestVoice";
    private static final String STOP = "com.conest.voiceterminal.STOP";
    private static final DateTimeFormatter CLOCK_FMT = DateTimeFormatter.ofPattern("HH:mm:ss");
    private static volatile VoiceService active;
    private static volatile boolean startFailed;

    private final ScheduledExecutorService scheduler = Executors.newSingleThreadScheduledExecutor();
    private final OkHttpClient baseClient = new OkHttpClient.Builder().pingInterval(20, TimeUnit.SECONDS).build();
    private final ArrayBlockingQueue<byte[]> playback = new ArrayBlockingQueue<>(96);
    private final Object captureGate = new Object();
    private final Object playbackGate = new Object();
    private final Object connectionGate = new Object();

    private boolean flushReply;
    private volatile WebSocket connectedSocket;
    private volatile boolean running;
    private volatile boolean recording;
    private volatile float microphoneLevel;
    private volatile float playbackLevel;
    private int consecutiveDisconnects;

    private VoiceSessionController controller;
    private LocalTtsSpeaker localTts;
    private AudioRecord recorder;
    private PowerManager.WakeLock wakeLock;
    private WifiManager.WifiLock wifiLock;
    private ConnectivityManager connectivity;
    private boolean watchingNetwork;

    // Guarded by connectionGate.
    private String currentUrl;
    private String currentCertPin = "";
    private Request request;
    private Network defaultNetwork;
    private WebSocket socket;

    private final ConnectivityManager.NetworkCallback networkCallback = new ConnectivityManager.NetworkCallback() {
        @Override public void onAvailable(Network network) {
            synchronized (connectionGate) {
                if (!running || network.equals(defaultNetwork)) return;
                defaultNetwork = network;
                Log.i(TAG, "default network available, reconnecting");
                teardownSocketLocked(1001);
                scheduleConnect(0);
            }
        }

        @Override public void onLost(Network network) {
            synchronized (connectionGate) {
                if (!running || !network.equals(defaultNetwork)) return;
                defaultNetwork = null;
                Log.i(TAG, "default network lost");
                teardownSocketLocked(1001);
                scheduleReconnect();
            }
        }
    };

    static OrbState orbState() {
        VoiceService service = active;
        if (service == null || service.controller == null) return startFailed ? OrbState.ERROR : OrbState.IDLE;
        return service.controller.currentState();
    }

    static boolean isRunning() {
        return active != null;
    }

    static boolean isConnected() {
        VoiceService service = active;
        return service != null && service.controller != null && service.controller.isConnected();
    }

    static String pairingCode() {
        VoiceService service = active;
        return (service != null && service.controller != null) ? service.controller.pairingCode() : "";
    }

    static void refreshPairingCode() {
        VoiceService service = active;
        if (service != null && service.controller != null) {
            service.controller.requestFreshPairingCode();
        }
    }

    static boolean toggleMute() {
        VoiceService service = active;
        if (service == null || service.controller == null) return false;
        boolean nowMuted = service.controller.toggleMute();
        service.applyMuteState(nowMuted);
        return true;
    }

    private void applyMuteState(boolean targetMuted) {
        synchronized (captureGate) {
            if (targetMuted) microphoneLevel = 0;
            captureGate.notifyAll();
        }
        NotificationManager manager = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (manager != null) manager.notify(101, captureNotification());
        Log.i(TAG, "mic muted=" + targetMuted);
    }

    static boolean canInterruptReply() {
        VoiceService service = active;
        return service != null && service.controller != null && service.controller.canInterrupt();
    }

    static void interruptReply() {
        VoiceService service = active;
        if (service == null || service.controller == null) return;
        service.controller.interrupt();
        Log.i(TAG, "reply interrupted");
    }

    static float orbLevel(OrbState state) {
        VoiceService service = active;
        if (service == null) return -1;
        if (state == OrbState.LISTENING) return service.microphoneLevel;
        if (state == OrbState.SPEAKING) return service.playbackLevel;
        return -1;
    }

    static String orbCaption(OrbState state) {
        VoiceService service = active;
        if (service == null || service.controller == null) return "";
        return service.controller.currentCaption(state);
    }

    static List<VoiceDialogueItem> dialogueItems() {
        VoiceService service = active;
        if (service == null || service.controller == null) return Collections.emptyList();
        return service.controller.dialogueItems();
    }

    static List<VoiceSessionController.VoicePickup> voicePickups() {
        VoiceService service = active;
        return service == null || service.controller == null ? Collections.emptyList() : service.controller.voicePickups();
    }

    static String speakerLabel() {
        VoiceService service = active;
        return service == null || service.controller == null ? "" : service.controller.speakerLabel();
    }

    static int currentTurn() {
        VoiceService service = active;
        if (service == null || service.controller == null) return 0;
        return service.controller.currentTurn();
    }

    @Override public void onCreate() {
        super.onCreate();
        localTts = new LocalTtsSpeaker(this, new LocalTtsSpeaker.FrameSink() {
            @Override public boolean isEpochCurrent(int epoch) {
                return running && controller != null && controller.playbackEpoch() == epoch;
            }

            @Override public void enqueuePcmFrame(byte[] frame, int epoch) throws InterruptedException {
                while (running && controller != null && controller.playbackEpoch() == epoch) {
                    if (playback.offer(frame, 40, TimeUnit.MILLISECONDS)) return;
                }
            }
        });

        controller = new VoiceSessionController(
            SystemClock::elapsedRealtime,
            () -> LocalTime.now().format(CLOCK_FMT),
            Build.MODEL,
            new VoiceSessionController.HostCallbacks() {
                @Override public void sendText(String json) {
                    WebSocket ws = connectedSocket;
                    if (ws != null) ws.send(json);
                }

                @Override public void savePairing(String serverId, String deviceId, String token) {
                    DeviceStore.savePairing(VoiceService.this, serverId, deviceId, token);
                }

                @Override public void updateServerId(String serverId) {
                    DeviceStore.updateServerId(VoiceService.this, serverId);
                }

                @Override public void clearPairing() {
                    DeviceStore.clearPairing(VoiceService.this);
                }

                @Override public void onFlushPlayback() {
                    synchronized (playbackGate) {
                        flushReply = true;
                        playback.clear();
                        playbackLevel = 0;
                    }
                }

                @Override public void onSpeakLocally(String text, int epoch) {
                    if (localTts != null) localTts.speak(text, epoch);
                }
            }
        );
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || STOP.equals(intent.getAction())) { stopSelf(); return START_NOT_STICKY; }
        if (running) return START_NOT_STICKY;
        startFailed = false;
        DeviceConfig cfg = DeviceStore.read(this);
        String url = intent.getStringExtra("url");
        if (url == null || url.trim().isEmpty()) url = cfg.getUrl();
        try {
            currentUrl = url;
            currentCertPin = cfg.getCertFingerprint();
            request = buildRequest(url, cfg.getDeviceToken());
        } catch (IllegalArgumentException e) {
            startFailed = true;
            Log.e(TAG, "invalid URL", e);
            stopSelf();
            return START_NOT_STICKY;
        }
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        nm.createNotificationChannel(new NotificationChannel("voice", "语音采集", NotificationManager.IMPORTANCE_LOW));
        startForeground(101, captureNotification());
        running = true;
        active = this;
        wakeLock = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "CoNest:VoiceCapture");
        wakeLock.acquire();
        boolean local = isLoopbackUrl(request) && !cfg.getAutoDiscover();
        synchronized (connectionGate) {
            if (!local) monitorNetwork();
        }
        scheduleConnect(0);
        new Thread(this::captureLoop, "voice-capture").start();
        new Thread(this::playbackLoop, "voice-playback").start();
        return START_NOT_STICKY;
    }

    private static boolean isLoopbackUrl(Request req) {
        String host = req.url().host();
        return "localhost".equals(host) || "::1".equals(host) || host.matches("127(?:\\.\\d{1,3}){3}");
    }

    private static Request buildRequest(String url, String token) {
        Request.Builder builder = new Request.Builder().url(url);
        if (token != null && !token.trim().isEmpty()) {
            builder.header("Authorization", "Bearer " + token.trim());
        }
        return builder.build();
    }

    private OkHttpClient clientFor(Request req, String certPin) {
        if ("https".equalsIgnoreCase(req.url().scheme()) && PinnedTls.isValidPin(certPin)) {
            return PinnedTls.pin(baseClient.newBuilder(), certPin).build();
        }
        return baseClient;
    }

    @SuppressWarnings("deprecation")
    private void monitorNetwork() {
        if (Build.VERSION.SDK_INT < 34) {
            WifiManager wifi = getApplicationContext().getSystemService(WifiManager.class);
            if (wifi != null) {
                try {
                    wifiLock = wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "CoNest:VoiceWiFi");
                    wifiLock.acquire();
                } catch (RuntimeException e) {
                    Log.w(TAG, "Wi-Fi lock unavailable", e);
                }
            }
        }
        connectivity = getSystemService(ConnectivityManager.class);
        try {
            defaultNetwork = connectivity.getActiveNetwork();
            connectivity.registerDefaultNetworkCallback(networkCallback);
            watchingNetwork = true;
        } catch (RuntimeException e) {
            Log.w(TAG, "network callback unavailable", e);
        }
    }

    private Notification captureNotification() {
        boolean mutedNow = controller != null && controller.isMuted();
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, VoiceService.class).setAction(STOP), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new Notification.Builder(this, "voice")
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle(mutedNow ? "语音终端麦克风已静音" : "CoNest 语音终端正在运行")
            .setContentText(mutedNow ? "点击停止可结束会话" : "实时语音交互与设备工具已就绪；点击停止结束会话")
            .setContentIntent(open).setOngoing(true)
            .addAction(new Notification.Action.Builder(null, "停止", stop).build()).build();
    }

    private void scheduleConnect(long delayMs) {
        if (!running) return;
        scheduler.schedule(this::resolveAndConnect, delayMs, TimeUnit.MILLISECONDS);
    }

    private void resolveAndConnect() {
        if (!running) return;
        DeviceConfig cfg = DeviceStore.read(this);
        boolean shouldDiscover = cfg.getAutoDiscover() && (
            consecutiveDisconnects > 0 || DeviceStore.DEFAULT_URL.equals(currentUrl) && cfg.getServerId().isEmpty()
        );
        if (shouldDiscover) {
            String targetSid = cfg.getServerId().isEmpty() ? null : cfg.getServerId();
            List<DiscoveredGateway> found = LanLocator.discoverBlocking(this, 3000L, targetSid);
            DiscoveredGateway chosen = pickGateway(found, targetSid);
            if (chosen != null) {
                DeviceStore.updateResolvedUrl(this, chosen.getUrl(), chosen.getServerId(), chosen.getCertFingerprint());
                cfg = DeviceStore.read(this);
                currentUrl = chosen.getUrl();
            }
        }
        synchronized (connectionGate) {
            if (!running || socket != null) return;
            try {
                currentCertPin = cfg.getCertFingerprint();
                request = buildRequest(currentUrl, cfg.getDeviceToken());
            } catch (IllegalArgumentException e) {
                Log.w(TAG, "invalid resolved URL: " + currentUrl, e);
                return;
            }
            connectLocked();
        }
    }

    private static DiscoveredGateway pickGateway(List<DiscoveredGateway> gateways, String targetSid) {
        if (gateways == null || gateways.isEmpty()) return null;
        if (targetSid != null && !targetSid.isEmpty()) {
            for (DiscoveredGateway gw : gateways) {
                if (targetSid.equals(gw.getServerId())) return gw;
            }
            return null;
        }
        return gateways.get(0);
    }

    private void connectLocked() {
        if (!running || socket != null) return;
        OkHttpClient httpClient = clientFor(request, currentCertPin);
        socket = httpClient.newWebSocket(request, new WebSocketListener() {
            @Override public void onOpen(WebSocket ws, Response response) {
                synchronized (connectionGate) {
                    if (ws != socket) return;
                    consecutiveDisconnects = 0;
                    connectedSocket = ws;
                    controller.onSocketOpened();
                    synchronized (captureGate) { captureGate.notifyAll(); }
                    Log.i(TAG, "websocket connected to " + currentUrl);
                }
            }

            @Override public void onMessage(WebSocket ws, String text) {
                if (ws != connectedSocket) return;
                boolean wasMuted = controller.isMuted();
                boolean wasPaused = controller.capturePaused();
                controller.onTextMessage(text);
                boolean nowMuted = controller.isMuted();
                if (wasMuted != nowMuted) applyMuteState(nowMuted);
                if (wasPaused != controller.capturePaused()) synchronized (captureGate) { captureGate.notifyAll(); }
            }

            @Override public void onMessage(WebSocket ws, ByteString bytes) {
                if (ws != connectedSocket) return;
                if (!controller.shouldAcceptBinaryPlayback(bytes.size())) return;
                synchronized (playbackGate) {
                    if (!playback.offer(bytes.toByteArray())) {
                        Log.w(TAG, "playback queue full, frame dropped");
                    }
                }
            }

            @Override public void onClosing(WebSocket ws, int code, String reason) {
                if (code == 4401) DeviceStore.clearPairing(VoiceService.this);
                ws.close(1000, null);
            }

            @Override public void onClosed(WebSocket ws, int code, String reason) {
                disconnected(ws, code, "closed " + code);
            }

            @Override public void onFailure(WebSocket ws, Throwable t, Response response) {
                disconnected(ws, 1006, "failure " + t.getClass().getSimpleName() + ": " + t.getMessage());
            }
        });
    }

    private void disconnected(WebSocket ws, int code, String reason) {
        synchronized (connectionGate) {
            if (ws != socket) return;
            consecutiveDisconnects++;
            Log.w(TAG, "websocket " + reason);
            teardownSocketLocked(code);
            scheduleReconnect();
        }
    }

    private void teardownSocketLocked(int code) {
        connectedSocket = null;
        if (controller != null) controller.onSocketClosed(code);
        synchronized (captureGate) { captureGate.notifyAll(); }
        WebSocket old = socket;
        socket = null;
        if (old != null) old.cancel();
    }

    private void scheduleReconnect() {
        if (running) scheduleConnect(3000);
    }

    private void captureLoop() {
        try {
            int consecutiveFailures = 0;
            while (running) {
                long started = SystemClock.elapsedRealtime();
                if (!captureRecorder() || !running) return;
                if (SystemClock.elapsedRealtime() - started >= 5000) consecutiveFailures = 0;
                if (++consecutiveFailures > 3) throw new IllegalStateException("AudioRecord repeatedly lost");
                Log.w(TAG, "audio input lost, recreating recorder");
                Thread.sleep(1000);
            }
        } catch (Exception e) {
            if (running) {
                startFailed = true;
                Log.e(TAG, "capture failed", e);
                stopSelf();
            }
        }
    }

    private boolean captureRecorder() throws InterruptedException {
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            throw new SecurityException("Microphone permission not granted");
        }
        AcousticEchoCanceler aec = null; NoiseSuppressor ns = null; AudioRecord local = null;
        try {
            int min = AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            if (min <= 0) throw new IllegalStateException("Unsupported recording format: " + min);
            local = new AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, 16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min, 6400));
            synchronized (captureGate) {
                if (!running) return false;
                recorder = local;
            }
            if (local.getState() != AudioRecord.STATE_INITIALIZED) throw new IllegalStateException("AudioRecord initialization failed");
            if (AcousticEchoCanceler.isAvailable()) { aec = AcousticEchoCanceler.create(local.getAudioSessionId()); if (aec != null) aec.setEnabled(true); }
            if (NoiseSuppressor.isAvailable()) { ns = NoiseSuppressor.create(local.getAudioSessionId()); if (ns != null) ns.setEnabled(true); }
            Log.i(TAG, "audio initialized aec=" + (aec != null && aec.getEnabled()) + " ns=" + (ns != null && ns.getEnabled()));
            byte[] data = new byte[640];
            long bytes = 0, sentFrames = 0, readFrames = 0, nextLog = SystemClock.elapsedRealtime() + 5000;
            while (running) {
                synchronized (captureGate) {
                    if (controller.capturePaused() && recording) {
                        local.stop();
                        recording = false;
                        microphoneLevel = 0;
                        controller.setRecording(false);
                        Log.i(TAG, "mic capture paused");
                    }
                    while (running && controller.capturePaused()) captureGate.wait(250L);
                    if (!running) break;
                    if (!recording) {
                        local.startRecording();
                        if (local.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                            throw new IllegalStateException("AudioRecord did not start");
                        }
                        recording = true;
                        controller.setRecording(true);
                        Log.i(TAG, "mic capture started");
                    }
                }
                int count = local.read(data, 0, data.length);
                synchronized (captureGate) {
                    if (!running) break;
                    if (count == AudioRecord.ERROR_DEAD_OBJECT) return true;
                    if (controller.capturePaused()) continue;
                    if (count <= 0) throw new IllegalStateException("audio read error=" + count);
                    readFrames++;
                    microphoneLevel = microphoneLevel * 0.65f + pcmLevel(data, 0, count) * 0.35f;
                    long frameMs = Math.max(5L, (count / 2L) * 1000L / 16000L);
                    controller.onMicFrameSample(microphoneLevel, frameMs);
                    WebSocket ws = connectedSocket;
                    if (ws != null && controller.shouldTransmitMicFrame()
                        && ws.queueSize() < 256000 && ws.send(ByteString.of(data, 0, count))) {
                        bytes += count;
                        sentFrames++;
                    }
                }
                if (SystemClock.elapsedRealtime() >= nextLog) {
                    Log.i(TAG, "capture read_frames=" + readFrames + " sent_frames=" + sentFrames
                        + " sent_bytes=" + bytes + " connected=" + (connectedSocket != null));
                    bytes = sentFrames = readFrames = 0;
                    nextLog = SystemClock.elapsedRealtime() + 5000;
                }
            }
            return false;
        } finally {
            recording = false;
            if (controller != null) controller.setRecording(false);
            microphoneLevel = 0;
            synchronized (captureGate) { recorder = null; }
            if (aec != null) aec.release(); if (ns != null) ns.release();
            if (local != null) { try { local.stop(); } catch (Exception ignored) {} local.release(); }
        }
    }

    private void playbackLoop() {
        AudioTrack track = null;
        try {
            int min = AudioTrack.getMinBufferSize(16000, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT);
            track = new AudioTrack.Builder()
                .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                .setAudioFormat(new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(16000).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setTransferMode(AudioTrack.MODE_STREAM)
                .setBufferSizeInBytes(Math.max(min, 6400))
                .build();
            track.play();
            while (running) {
                int epoch = controller.playbackEpoch();
                byte[] frame = playback.poll(20, TimeUnit.MILLISECONDS);
                synchronized (playbackGate) {
                    if (flushReply) {
                        track.pause();
                        track.flush();
                        track.play();
                        flushReply = false;
                        Log.i(TAG, "reply playback flushed");
                    }
                }
                if (frame == null) continue;
                for (int offset = 0; offset < frame.length && running;) {
                    int written;
                    synchronized (playbackGate) {
                        if (epoch != controller.playbackEpoch()) break;
                        written = track.write(frame, offset, Math.min(640, frame.length - offset), AudioTrack.WRITE_NON_BLOCKING);
                        if (written < 0) throw new IllegalStateException("audio write error=" + written);
                        if (written > 0) {
                            playbackLevel = playbackLevel * 0.55f + pcmLevel(frame, offset, written) * 0.45f;
                            long frameMs = Math.max(5L, (written / 2L) * 1000L / 16000L);
                            controller.onPlaybackSample(playbackLevel, 220L, frameMs);
                        }
                    }
                    if (written == 0) Thread.sleep(5);
                    offset += written;
                }
            }
        } catch (Exception e) {
            Log.e(TAG, "playback failed", e);
        } finally {
            if (track != null) { try { track.stop(); } catch (Exception ignored) {} track.release(); }
        }
    }

    private static float pcmLevel(byte[] pcm, int offset, int length) {
        long energy = 0;
        for (int i = offset; i + 1 < offset + length; i += 2) {
            int sample = (short) ((pcm[i] & 0xff) | (pcm[i + 1] << 8));
            energy += sample * sample;
        }
        if (length < 2 || energy == 0) return 0;
        double rms = Math.sqrt(energy / (length / 2.0));
        double decibels = 20 * Math.log10(rms / 32768.0);
        return (float) Math.max(0, Math.min(1, (decibels + 68) / 50));
    }

    @Override public void onDestroy() {
        active = null;
        synchronized (connectionGate) {
            running = false;
            teardownSocketLocked(1000);
            scheduler.shutdownNow();
        }
        if (localTts != null) localTts.shutdown();
        if (watchingNetwork) connectivity.unregisterNetworkCallback(networkCallback);
        synchronized (captureGate) {
            captureGate.notifyAll();
            if (recorder != null) { try { recorder.stop(); } catch (Exception ignored) {} }
        }
        if (wifiLock != null && wifiLock.isHeld()) wifiLock.release();
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        baseClient.dispatcher().executorService().shutdown();
        baseClient.connectionPool().evictAll();
        Log.i(TAG, "service stopped");
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
