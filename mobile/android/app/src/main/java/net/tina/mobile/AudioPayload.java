package net.tina.mobile;

import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

/** Structural PCM/WAV validation only; no DSP, ASR, channel invention, or time guessing. */
public final class AudioPayload {
    public static final class WavInfo {
        public final int sampleRate, channels, bitsPerSample;
        public final long frames, dataBytes;
        WavInfo(int rate, int channels, int bits, long bytes) { sampleRate = rate; this.channels = channels; bitsPerSample = bits; dataBytes = bytes; frames = bytes / (channels * 2L); }
    }
    public static long inspect(File file, AudioChunk meta) throws IOException {
        if ("pcm_s16le".equals(meta.format)) {
            long bytes = file.length(), frame = meta.channelIds.size() * 2L;
            if (bytes < frame || bytes % frame != 0) throw invalid();
            return bytes / frame;
        }
        WavInfo wav = readWav(file);
        if (wav.sampleRate != meta.sampleRate || wav.channels != meta.channelIds.size() || wav.bitsPerSample != 16) throw invalid();
        return wav.frames;
    }
    public static WavInfo readWav(File file) throws IOException {
        try (RandomAccessFile input = new RandomAccessFile(file, "r")) {
            long length = input.length();
            if (length < 44 || !"RIFF".equals(four(input))) throw invalid();
            long end = u32(input) + 8;
            if (end != length || !"WAVE".equals(four(input))) throw invalid();
            int channels = 0, rate = 0, bits = 0; long dataBytes = -1; boolean fmt = false;
            while (input.getFilePointer() < end) {
                if (end - input.getFilePointer() < 8) throw invalid();
                String kind = four(input); long size = u32(input), start = input.getFilePointer();
                if (size > end - start) throw invalid();
                if ("fmt ".equals(kind)) {
                    if (fmt || size < 16) throw invalid();
                    int tag = u16(input); channels = u16(input); long hz = u32(input), byteRate = u32(input); int align = u16(input); bits = u16(input);
                    if (channels < 1 || channels > 4 || hz < 8000 || hz > 192000 || bits != 16 || align != channels * 2 || byteRate != hz * align) throw invalid();
                    rate = (int) hz;
                    if (tag == 0xfffe) {
                        if (size < 40 || u16(input) < 22 || u16(input) != 16) throw invalid();
                        u32(input); byte[] subtype = new byte[16]; input.readFully(subtype);
                        byte[] pcm = {1,0,0,0,0,0,16,0,(byte)128,0,0,(byte)170,0,56,(byte)155,113};
                        if (!Arrays.equals(subtype, pcm)) throw invalid();
                    } else if (tag != 1) throw invalid();
                    fmt = true;
                } else if ("data".equals(kind)) {
                    if (dataBytes != -1) throw invalid();
                    dataBytes = size;
                }
                long next = start + size + (size & 1);
                if (next > end) throw invalid();
                input.seek(next);
            }
            if (!fmt || dataBytes <= 0 || dataBytes % (channels * 2L) != 0) throw invalid();
            return new WavInfo(rate, channels, bits, dataBytes);
        } catch (java.io.EOFException truncated) { throw invalid(); }
    }
    private static String four(RandomAccessFile in) throws IOException { byte[] bytes = new byte[4]; in.readFully(bytes); return new String(bytes, StandardCharsets.US_ASCII); }
    private static int u16(RandomAccessFile in) throws IOException { return in.readUnsignedByte() | in.readUnsignedByte() << 8; }
    private static long u32(RandomAccessFile in) throws IOException { return (long) in.readUnsignedByte() | (long) in.readUnsignedByte() << 8 | (long) in.readUnsignedByte() << 16 | (long) in.readUnsignedByte() << 24; }
    private static IllegalArgumentException invalid() { return new IllegalArgumentException("AUDIO_PAYLOAD_FORMAT_MISMATCH"); }
}
