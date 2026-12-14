package com.conest.voiceterminal;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * Pure Java RIFF WAV parser and linear resampler that converts Android `TextToSpeech.synthesizeToFile` WAV outputs
 * (any sample rate 8kHz..48kHz, mono or stereo 16-bit PCM) into 16 kHz mono s16le 640-byte (20ms) frames
 * so local TTS shares the exact same `AudioTrack` orb-level animation, echo gating, and tap-to-interrupt queue.
 */
final class WavPcmConverter {
    static final int TARGET_RATE = 16000;
    static final int FRAME_BYTES = 640;

    private WavPcmConverter() {}

    static List<byte[]> wavTo16kMonoFrames(byte[] wavBytes) {
        if (wavBytes == null || wavBytes.length < 44) {
            throw new IllegalArgumentException("WAV buffer too short");
        }
        if (!tagEquals(wavBytes, 0, "RIFF") || !tagEquals(wavBytes, 8, "WAVE")) {
            throw new IllegalArgumentException("Not a RIFF/WAVE file");
        }

        int audioFormat = -1;
        int channels = 0;
        int sampleRate = 0;
        int bitsPerSample = 0;
        int dataOffset = -1;
        int dataLength = 0;

        int cursor = 12;
        while (cursor + 8 <= wavBytes.length) {
            int chunkSize = readInt32LE(wavBytes, cursor + 4);
            if (chunkSize < 0) throw new IllegalArgumentException("Negative WAV chunk size");
            int payloadStart = cursor + 8;
            int available = Math.min(chunkSize, wavBytes.length - payloadStart);

            if (tagEquals(wavBytes, cursor, "fmt ")) {
                if (available < 16) throw new IllegalArgumentException("Truncated fmt chunk");
                audioFormat = readUInt16LE(wavBytes, payloadStart);
                channels = readUInt16LE(wavBytes, payloadStart + 2);
                sampleRate = readInt32LE(wavBytes, payloadStart + 4);
                bitsPerSample = readUInt16LE(wavBytes, payloadStart + 14);
            } else if (tagEquals(wavBytes, cursor, "data")) {
                dataOffset = payloadStart;
                dataLength = available;
                break;
            }
            // RIFF chunks are word-aligned (padded to even byte boundary).
            long advance = 8L + chunkSize + (chunkSize % 2);
            if (advance <= 0 || cursor + advance > wavBytes.length) break;
            cursor += (int) advance;
        }

        if (audioFormat != 1) throw new IllegalArgumentException("Unsupported WAV audioFormat=" + audioFormat);
        if (channels < 1 || channels > 2) throw new IllegalArgumentException("Unsupported WAV channels=" + channels);
        if (bitsPerSample != 16) throw new IllegalArgumentException("Unsupported WAV bitsPerSample=" + bitsPerSample);
        if (sampleRate < 4000 || sampleRate > 96000) throw new IllegalArgumentException("Unsupported WAV sampleRate=" + sampleRate);
        if (dataOffset < 0 || dataLength <= 0) return new ArrayList<>();

        int bytesPerSampleFrame = channels * 2;
        int totalInputFrames = dataLength / bytesPerSampleFrame;
        if (totalInputFrames == 0) return new ArrayList<>();

        short[] mono = new short[totalInputFrames];
        for (int i = 0; i < totalInputFrames; i++) {
            int pos = dataOffset + i * bytesPerSampleFrame;
            int left = readInt16LE(wavBytes, pos);
            if (channels == 2) {
                int right = readInt16LE(wavBytes, pos + 2);
                mono[i] = (short) ((left + right) / 2);
            } else {
                mono[i] = (short) left;
            }
        }

        short[] resampled;
        if (sampleRate == TARGET_RATE) {
            resampled = mono;
        } else {
            double step = (double) sampleRate / TARGET_RATE;
            int outLen = Math.max(1, (int) Math.floor((mono.length - 1) / step) + 1);
            resampled = new short[outLen];
            for (int i = 0; i < outLen; i++) {
                double srcPos = i * step;
                int idx = (int) srcPos;
                double frac = srcPos - idx;
                int s0 = mono[Math.min(idx, mono.length - 1)];
                int s1 = mono[Math.min(idx + 1, mono.length - 1)];
                int interpolated = (int) Math.round(s0 * (1.0 - frac) + s1 * frac);
                resampled[i] = (short) Math.max(Short.MIN_VALUE, Math.min(Short.MAX_VALUE, interpolated));
            }
        }

        int totalOutBytes = resampled.length * 2;
        List<byte[]> frames = new ArrayList<>((totalOutBytes + FRAME_BYTES - 1) / FRAME_BYTES);
        byte[] pcm = new byte[totalOutBytes];
        for (int i = 0; i < resampled.length; i++) {
            short s = resampled[i];
            pcm[i * 2] = (byte) (s & 0xff);
            pcm[i * 2 + 1] = (byte) ((s >> 8) & 0xff);
        }
        for (int offset = 0; offset < pcm.length; offset += FRAME_BYTES) {
            int len = Math.min(FRAME_BYTES, pcm.length - offset);
            byte[] slice = new byte[len];
            System.arraycopy(pcm, offset, slice, 0, len);
            frames.add(slice);
        }
        return frames;
    }

    private static boolean tagEquals(byte[] buf, int offset, String ascii4) {
        byte[] expected = ascii4.getBytes(StandardCharsets.US_ASCII);
        if (offset + expected.length > buf.length) return false;
        for (int i = 0; i < expected.length; i++) {
            if (buf[offset + i] != expected[i]) return false;
        }
        return true;
    }

    private static int readUInt16LE(byte[] buf, int offset) {
        return (buf[offset] & 0xff) | ((buf[offset + 1] & 0xff) << 8);
    }

    private static short readInt16LE(byte[] buf, int offset) {
        return (short) ((buf[offset] & 0xff) | (buf[offset + 1] << 8));
    }

    private static int readInt32LE(byte[] buf, int offset) {
        return (buf[offset] & 0xff)
            | ((buf[offset + 1] & 0xff) << 8)
            | ((buf[offset + 2] & 0xff) << 16)
            | ((buf[offset + 3] & 0xff) << 24);
    }
}
