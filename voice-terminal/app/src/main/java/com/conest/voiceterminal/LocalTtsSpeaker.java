package com.conest.voiceterminal;

import android.content.Context;
import android.os.Bundle;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Log;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.util.List;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Lazy Android `TextToSpeech` synthesizer that renders text replies / proactive alerts to temporary WAV in cache,
 * converts them into 16 kHz PCM frames via `WavPcmConverter`, and feeds `VoiceService`'s unified playback stream.
 * Temp WAV files are deleted immediately after reading so no spoken text or audio persists on storage.
 */
final class LocalTtsSpeaker {
    private static final String TAG = "CoNestLocalTts";

    interface FrameSink {
        boolean isEpochCurrent(int epoch);
        void enqueuePcmFrame(byte[] frame, int epoch) throws InterruptedException;
    }

    private final Context appContext;
    private final FrameSink sink;
    private final ExecutorService executor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "voice-local-tts");
        t.setDaemon(true);
        return t;
    });
    private final Object ttsLock = new Object();
    private TextToSpeech tts;
    private CountDownLatch initLatch;
    private volatile boolean ttsAvailable;
    private volatile boolean shutDown;

    LocalTtsSpeaker(Context context, FrameSink sink) {
        this.appContext = context.getApplicationContext();
        this.sink = sink;
    }

    void speak(String text, int epoch) {
        if (shutDown || text == null || text.trim().isEmpty()) return;
        executor.execute(() -> synthesizeAndEnqueue(text.trim(), epoch));
    }

    private TextToSpeech ensureTts() throws InterruptedException {
        CountDownLatch latch;
        synchronized (ttsLock) {
            if (shutDown) return null;
            if (tts != null && initLatch != null && initLatch.getCount() == 0) {
                return ttsAvailable ? tts : null;
            }
            if (initLatch == null) {
                initLatch = new CountDownLatch(1);
                tts = new TextToSpeech(appContext, status -> {
                    if (status == TextToSpeech.SUCCESS && tts != null) {
                        int lang = tts.setLanguage(Locale.SIMPLIFIED_CHINESE);
                        if (lang == TextToSpeech.LANG_MISSING_DATA || lang == TextToSpeech.LANG_NOT_SUPPORTED) {
                            tts.setLanguage(Locale.getDefault());
                        }
                        ttsAvailable = true;
                    } else {
                        ttsAvailable = false;
                        Log.w(TAG, "Android TextToSpeech unavailable status=" + status);
                    }
                    initLatch.countDown();
                });
            }
            latch = initLatch;
        }
        latch.await(5, TimeUnit.SECONDS);
        return ttsAvailable ? tts : null;
    }

    private void synthesizeAndEnqueue(String text, int epoch) {
        if (!sink.isEpochCurrent(epoch) || shutDown) return;
        File tempWav = null;
        try {
            TextToSpeech engine = ensureTts();
            if (engine == null || !sink.isEpochCurrent(epoch)) return;

            String utteranceId = "conest-" + UUID.randomUUID();
            tempWav = new File(appContext.getCacheDir(), utteranceId + ".wav");
            CountDownLatch done = new CountDownLatch(1);
            AtomicBoolean ok = new AtomicBoolean(false);

            engine.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override public void onStart(String id) {}
                @Override public void onDone(String id) {
                    if (utteranceId.equals(id)) { ok.set(true); done.countDown(); }
                }
                @Override @Deprecated public void onError(String id) {
                    if (utteranceId.equals(id)) done.countDown();
                }
                @Override public void onError(String id, int errorCode) {
                    if (utteranceId.equals(id)) done.countDown();
                }
            });

            int rc = engine.synthesizeToFile(text, new Bundle(), tempWav, utteranceId);
            if (rc != TextToSpeech.SUCCESS) {
                Log.w(TAG, "synthesizeToFile returned " + rc);
                return;
            }
            if (!done.await(15, TimeUnit.SECONDS) || !ok.get() || !sink.isEpochCurrent(epoch)) {
                engine.stop();
                return;
            }
            byte[] wavBytes = readBoundedFile(tempWav, 8 * 1024 * 1024);
            List<byte[]> frames = WavPcmConverter.wavTo16kMonoFrames(wavBytes);
            for (byte[] frame : frames) {
                if (!sink.isEpochCurrent(epoch) || shutDown) break;
                sink.enqueuePcmFrame(frame, epoch);
            }
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        } catch (Exception e) {
            Log.w(TAG, "local TTS playback skipped: " + e.getMessage());
        } finally {
            if (tempWav != null && tempWav.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tempWav.delete();
            }
        }
    }

    private static byte[] readBoundedFile(File file, int maxBytes) throws IOException {
        long len = file.length();
        if (len <= 0 || len > maxBytes) throw new IOException("Unexpected WAV size=" + len);
        byte[] buf = new byte[(int) len];
        try (FileInputStream in = new FileInputStream(file)) {
            int offset = 0;
            while (offset < buf.length) {
                int n = in.read(buf, offset, buf.length - offset);
                if (n < 0) break;
                offset += n;
            }
        }
        return buf;
    }

    void shutdown() {
        shutDown = true;
        executor.shutdownNow();
        synchronized (ttsLock) {
            if (tts != null) {
                try { tts.stop(); tts.shutdown(); } catch (Exception ignored) {}
                tts = null;
            }
        }
    }
}
