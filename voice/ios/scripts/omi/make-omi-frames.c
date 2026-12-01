/* make-omi-frames.c: Opus frames exactly as the Omi CV1 firmware makes them (BasedHardware/omi,
 * tag Omi_CV1_v3.0.24, omi/firmware/omi/src/lib/core/codec.c and config.h): 16 kHz mono,
 * 320-sample (20 ms) frames, OPUS_APPLICATION_RESTRICTED_LOWDELAY, 32 kbps, VBR unconstrained,
 * complexity 3, signal voice, LSB depth 16, no DTX, no FEC. The input is 1 s of a 440 Hz tone
 * then 1 s of a 300 Hz tone with a 3 Hz wobble (speech-like level), at about -12 dBFS.
 * With a file argument, its raw 16 kHz mono Int16 little-endian samples instead (the simulator
 * check streams a spoken sentence this way).
 * Output (stdout): for each frame, a little-endian uint16 length then the frame's bytes.
 * Build: cc -O2 make-omi-frames.c -I/opt/homebrew/include -L/opt/homebrew/lib -lopus -lm */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <opus/opus.h>

int main(int argc, char **argv) {
    FILE *in = argc > 1 ? fopen(argv[1], "rb") : NULL;
    if (argc > 1 && !in) return 3;
    int err = 0;
    OpusEncoder *e = opus_encoder_create(16000, 1, OPUS_APPLICATION_RESTRICTED_LOWDELAY, &err);
    if (err != OPUS_OK) return 1;
    opus_encoder_ctl(e, OPUS_SET_BITRATE(32000));
    opus_encoder_ctl(e, OPUS_SET_VBR(1));
    opus_encoder_ctl(e, OPUS_SET_VBR_CONSTRAINT(0));
    opus_encoder_ctl(e, OPUS_SET_COMPLEXITY(3));
    opus_encoder_ctl(e, OPUS_SET_SIGNAL(OPUS_SIGNAL_VOICE));
    opus_encoder_ctl(e, OPUS_SET_LSB_DEPTH(16));
    opus_encoder_ctl(e, OPUS_SET_DTX(0));
    opus_encoder_ctl(e, OPUS_SET_INBAND_FEC(0));
    opus_encoder_ctl(e, OPUS_SET_PACKET_LOSS_PERC(0));
    int16_t pcm[320];
    unsigned char out[160];
    for (int f = 0; in || f < 100; f++) {
        if (in) {
            size_t got = fread(pcm, 2, 320, in);
            if (got == 0) break;
            for (size_t i = got; i < 320; i++) pcm[i] = 0;
        } else for (int i = 0; i < 320; i++) {
            double t = (f * 320 + i) / 16000.0;
            double v = f < 50 ? sin(2 * M_PI * 440 * t) : sin(2 * M_PI * 300 * t) * (0.6 + 0.4 * sin(2 * M_PI * 3 * t));
            pcm[i] = (int16_t) (v * 8000);
        }
        int n = opus_encode(e, pcm, 320, out, sizeof(out));
        if (n < 0) return 2;
        uint8_t len[2] = {(uint8_t) (n & 0xFF), (uint8_t) (n >> 8)};
        fwrite(len, 1, 2, stdout);
        fwrite(out, 1, (size_t) n, stdout);
    }
    if (in) fclose(in);
    opus_encoder_destroy(e);
    return 0;
}
