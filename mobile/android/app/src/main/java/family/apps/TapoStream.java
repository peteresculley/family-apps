package family.apps;

import android.util.SparseArray;
import androidx.annotation.OptIn;
import androidx.media3.common.C;
import androidx.media3.common.Format;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.util.ParsableByteArray;
import androidx.media3.common.util.TimestampAdjuster;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.extractor.Extractor;
import androidx.media3.extractor.ExtractorOutput;
import androidx.media3.extractor.ExtractorsFactory;
import androidx.media3.extractor.TrackOutput;
import androidx.media3.extractor.ts.DefaultTsPayloadReaderFactory;
import androidx.media3.extractor.ts.ElementaryStreamReader;
import androidx.media3.extractor.ts.PesReader;
import androidx.media3.extractor.ts.TsExtractor;
import androidx.media3.extractor.ts.TsPayloadReader;

/**
 * Reads the MPEG-TS from TapoDataSource. The video is H264 without access unit delimiters (so ExoPlayer must find
 * where frames start itself, or it never outputs one), and Tapo puts its sound in the stream with
 * stream types of its own, which ExoPlayer doesn't know: 0x90 = G.711 A-law, 8 kHz, and 0x91 = G.711 μ-law, 16 kHz
 * (our cameras' firmware). Both are decoded here to 16-bit PCM, which plays without a codec.
 */
@OptIn(markerClass = UnstableApi.class)
final class TapoStream {
    private static final int STREAM_TYPE_PCMA = 0x90;
    private static final int STREAM_TYPE_PCMU = 0x91;

    private TapoStream() {}

    static ExtractorsFactory extractors() {
        return () -> new Extractor[] {
            new TsExtractor(TsExtractor.MODE_SINGLE_PMT, new TimestampAdjuster(0), new PayloadReaders(), TsExtractor.DEFAULT_TIMESTAMP_SEARCH_BYTES),
        };
    }

    private static final class PayloadReaders implements TsPayloadReader.Factory {
        // Tapo's H264 has no access unit delimiters, so frames must be found from the slices.
        private final DefaultTsPayloadReaderFactory defaults = new DefaultTsPayloadReaderFactory(DefaultTsPayloadReaderFactory.FLAG_DETECT_ACCESS_UNITS);

        @Override
        public SparseArray<TsPayloadReader> createInitialPayloadReaders() {
            return defaults.createInitialPayloadReaders();
        }

        @Override
        public TsPayloadReader createPayloadReader(int streamType, TsPayloadReader.EsInfo esInfo) {
            if (streamType == STREAM_TYPE_PCMA) return new PesReader(new G711Reader(false, 8000));
            if (streamType == STREAM_TYPE_PCMU) return new PesReader(new G711Reader(true, 16000));
            return defaults.createPayloadReader(streamType, esInfo);
        }
    }

    /** One PES packet of G.711 bytes → one sample of 16-bit little-endian PCM, mono. */
    private static final class G711Reader implements ElementaryStreamReader {
        private final short[] table;
        private final int sampleRate;
        private final ParsableByteArray pcm = new ParsableByteArray();
        private TrackOutput output;
        private long timeUs = C.TIME_UNSET;
        /** Where the next packet starts if it has no time of its own. */
        private long nextTimeUs = C.TIME_UNSET;
        private int size;

        G711Reader(boolean muLaw, int sampleRate) {
            this.table = muLaw ? MU_LAW : A_LAW;
            this.sampleRate = sampleRate;
        }

        @Override
        public void seek() {
            size = 0;
            timeUs = C.TIME_UNSET;
            nextTimeUs = C.TIME_UNSET;
        }

        @Override
        public void createTracks(ExtractorOutput extractorOutput, TsPayloadReader.TrackIdGenerator idGenerator) {
            idGenerator.generateNewId();
            output = extractorOutput.track(idGenerator.getTrackId(), C.TRACK_TYPE_AUDIO);
            output.format(
                new Format.Builder()
                    .setId(idGenerator.getFormatId())
                    .setSampleMimeType(MimeTypes.AUDIO_RAW)
                    .setPcmEncoding(C.ENCODING_PCM_16BIT)
                    .setChannelCount(1)
                    .setSampleRate(sampleRate)
                    .build()
            );
        }

        @Override
        public void packetStarted(long pesTimeUs, int flags) {
            timeUs = pesTimeUs != C.TIME_UNSET ? pesTimeUs : nextTimeUs;
            size = 0;
        }

        @Override
        public void consume(ParsableByteArray data) {
            int n = data.bytesLeft();
            if (n == 0) return;
            pcm.reset(n * 2);
            byte[] out = pcm.getData();
            for (int i = 0; i < n; i++) {
                short s = table[data.readUnsignedByte()];
                out[2 * i] = (byte) s;
                out[2 * i + 1] = (byte) (s >> 8);
            }
            output.sampleData(pcm, n * 2);
            size += n * 2;
        }

        @Override
        public void packetFinished() {
            if (size == 0) return;
            // The bytes are in the track already, so they must be given a sample even without a known time.
            long t = timeUs != C.TIME_UNSET ? timeUs : 0;
            output.sampleMetadata(t, C.BUFFER_FLAG_KEY_FRAME, size, 0, null);
            nextTimeUs = t + (size / 2) * 1_000_000L / sampleRate;
            size = 0;
        }
    }

    private static final short[] MU_LAW = new short[256];
    private static final short[] A_LAW = new short[256];

    static {
        for (int i = 0; i < 256; i++) {
            int u = ~i & 0xff;
            int t = ((u & 0x0f) << 3) + 0x84;
            t <<= (u & 0x70) >> 4;
            MU_LAW[i] = (short) ((u & 0x80) != 0 ? 0x84 - t : t - 0x84);

            int a = i ^ 0x55;
            int seg = (a & 0x70) >> 4;
            int v = (a & 0x0f) << 4;
            if (seg == 0) v += 8;
            else {
                v += 0x108;
                if (seg > 1) v <<= seg - 1;
            }
            A_LAW[i] = (short) ((a & 0x80) != 0 ? v : -v);
        }
    }
}
