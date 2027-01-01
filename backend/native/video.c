/*
 * Seekable, range-backed video thumbnail sampler.
 *
 * Modes (argv[3], optional):
 *   poster (omitted): legacy preview protocol.
 *   face-v2: legacy detailed face samples, unchanged.
 *   face-events-v1: versioned event-aware face observation protocol.
 *
 * Legacy and face-v2 stdout:
 *   R offset length\n (followed by exactly length bytes on stdin), or
 *   F width height normalized-presentation-time timestamp-ms\n followed by RGBA.
 *
 * face-events-v1 stdout starts with exactly V 1\n before any other output,
 * then uses the same R and F packets plus:
 *   D widthxheight\n (opt-in via NINEDRIVE_VIDEO_DIMENSIONS, as before)
 *   O ordinal region width height normalized-time timestamp-ms short\n
 *     followed by exactly width*height*4 bytes of low-resolution RGBA.
 *   The parent answers every O with one binary decision byte on stdin:
 *     0x00 = skip, 0x01 = promote.
 *   A promoted O emits exactly one paired F packet with the same normalized
 *   time and timestamp (and the detailed RGBA); there is no bare F.  R and D
 *   are never interleaved while a promotion decision is pending, and no
 *   trailing packet type is sent.  Observation width/height fit within 96x54
 *   while preserving display aspect ratio; short is 1 only for a known
 *   duration <= 2 s (0 otherwise) and is constant for the stream.
 *
 * Why bounded decoding is preserved: observations are cheap screening taps
 * inside the existing target/GOP walks.  The event mode keeps the same
 * adaptive target plan, seek count, decode budgets and stopping bounds as
 * face-v2 (tracking equivalent legacy target emission separately from actual
 * promotions), caps observations at 512, and allocates that cap across the
 * existing groups.  Each walk's share reserves target and last-real-PTS
 * observations, then paces cadence and a decisive-change sub-budget over the
 * walk's time progress.  A re-seek into the opening indexed GOP keeps the
 * opening region only when the first decoded frame matches the opening PTS
 * and exact visible-plane fingerprint with no intervening observation; real
 * seek gaps and reorders keep a new region.  Known short videos use a bounded
 * sequential opening walk that only reads already cached native range windows
 * (no extra R or seek).  Unknown-duration videos keep the bounded sequential
 * batches and observe intermediate decoded frames inside them.  No extra
 * decoder surfaces or detailed RGBA canvases are retained; only the current
 * decoded frame is screened, and detailed conversion happens solely for
 * promoted frames.
 *
 * No filename, URL, credentials, or media bytes are passed in argv.  The
 * parent enforces the lease, the shared provider budget, and the wall-clock
 * deadline; EOF on stdin means no more ranges are available.
 *
 * libavformat is given a genuinely seekable AVIOContext, not a concatenation
 * of ranges. Its MOV/Matroska demuxers own index interpretation and sync-point
 * seeking. Cache windows never overlap and remain available after a failed
 * read, so already reachable frames can still be returned on budget exhaustion.
 */
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <math.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <unistd.h>

#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/avutil.h>
#include <libavutil/error.h>
#include <libavutil/frame.h>
#include <libavutil/imgutils.h>
#include <libavutil/mem.h>
#include <libavutil/pixdesc.h>
#include <libavutil/rational.h>
#include <libswscale/swscale.h>

#define RANGE_SIZE (512 * 1024)
/* Tighten the outer read budget to ten disjoint aligned windows. */
#define MAX_RANGES 32
#define AVIO_BUFFER_SIZE (32 * 1024)
#define MAX_STREAMS 32
#define MAX_FRAME_PIXELS INT64_C(40000000)
#define MAX_DECODE_PIXELS INT64_C(160000000)
/* Reserve one maximum-size frame for an external decoder's resolution
   change, which can be discovered only after it has decoded that packet. */
#define MAX_EXTERNAL_PACKET_PIXELS (MAX_DECODE_PIXELS - MAX_FRAME_PIXELS)
#define MAX_VIDEO_PACKETS 120
#define MAX_DECODED_FRAMES 120
/* WHY: Adaptive face sampling walks from sparse keyframes to spread targets
   across the full duration; it needs a larger decode budget than posters. */
#define ADAPTIVE_MAX_VIDEO_PACKETS 12000
#define ADAPTIVE_MAX_DECODED_FRAMES 12000
#define ADAPTIVE_MAX_DEMUX_PACKETS 60000
#define ADAPTIVE_MAX_DECODE_PIXELS INT64_C(60000000000)
#define MAX_DEMUX_PACKETS 2048
#define MAX_PACKET_BYTES (8 * 1024 * 1024)
#define MAX_CANDIDATES 12
#define MAX_ADAPTIVE_TARGETS 12
/* face-events-v1: one version line, then at most 512 O exchanges per stream. */
#define EVENT_PROTOCOL_VERSION "V 1\n"
#define MAX_EVENT_OBSERVATIONS 512
#define EVENT_SCREEN_COLUMNS 12
#define EVENT_SCREEN_ROWS 8
#define EVENT_SCREEN_SAMPLES (EVENT_SCREEN_COLUMNS * EVENT_SCREEN_ROWS)
#define EVENT_OBSERVATION_MAX_WIDTH 96
#define EVENT_OBSERVATION_MAX_HEIGHT 54
#define EVENT_OBSERVATION_INTERVAL_MS INT64_C(125)
#define EVENT_SHORT_DURATION_MS INT64_C(2000)
#define EVENT_SHORT_MAX_FRAMES 240
#define EVENT_SHORT_MAX_PIXELS INT64_C(2000000000)
#define EVENT_DECISION_SKIP 0x00
#define EVENT_DECISION_PROMOTE 0x01

typedef struct {
    uint8_t luma[EVENT_SCREEN_SAMPLES];
    uint8_t cb[EVENT_SCREEN_SAMPLES];
    uint8_t cr[EVENT_SCREEN_SAMPLES];
} ScreenSignature;

typedef struct {
    int64_t start;
    int size;
    uint8_t *bytes;
} Window;

typedef struct {
    int64_t size;
    int64_t pos;
    int count;
    int input_closed;
    int output_closed;
    int cache_only;
    int cache_miss;
    Window windows[MAX_RANGES];
} RangeInput;

typedef struct {
    RangeInput *input;
    AVFormatContext *format;
    AVCodecContext *codec;
    AVStream *stream;
    AVPacket *packet;
    AVFrame *frame;
    int stream_index;
    int output_edge;
    int frames;
    int packets;
    int demux_packets;
    int64_t pixels;
    int allocated_frames;
    int64_t allocated_pixels;
    int64_t packet_pixels;
    int packet_factor;
    int external_decoder;
    int external_width;
    int external_height;
    int decode_fatal;
    int input_eof;
    int allocation_limit;
    int draining;
    int key_packets;
    int64_t seek_key_pos;
    int64_t last_frame_pts;
    int output_count;
    int output_limit;
    int decoded_frame_limit;
    int video_packet_limit;
    int demux_packet_limit;
    int64_t decode_pixel_limit;
    int64_t external_pixel_limit;
    int report_dimensions;
    int64_t emitted_pts[MAX_EVENT_OBSERVATIONS];
    int event_mode;
    int short_video;
    int short_video_known;
    int observation_count;
    int observation_quota;
    int decisive_quota;
    int observation_used;
    int decisive_used;
    int64_t observation_walk_start_ms;
    int64_t observation_walk_end_ms;
    int region_id;
    int region_has_observation;
    int64_t region_next_observation_ms;
    int opening_overlap_pending;
    int64_t opening_pts;
    uint64_t opening_fingerprint;
    int opening_fingerprint_valid;
    int has_last_signature;
    ScreenSignature last_signature;
    int64_t observed_pts[MAX_EVENT_OBSERVATIONS];
    int observed_regions[MAX_EVENT_OBSERVATIONS];
    int legacy_output_count;
    int64_t legacy_emitted_pts[MAX_CANDIDATES];
    int64_t start;
    int64_t duration;
    int infer_start;
    int duration_from_container;
} Sampler;

static int write_all(const void *data, size_t size)
{
    const uint8_t *p = data;
    while (size) {
        ssize_t n = write(STDOUT_FILENO, p, size);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        p += (size_t)n;
        size -= (size_t)n;
    }
    return 0;
}

static int read_all(void *data, size_t size)
{
    uint8_t *p = data;
    while (size) {
        ssize_t n = read(STDIN_FILENO, p, size);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        p += (size_t)n;
        size -= (size_t)n;
    }
    return 0;
}

static int range_read(void *opaque, uint8_t *buffer, int requested)
{
    RangeInput *input = opaque;
    Window *window = NULL;
    int64_t start, left;
    int i, length, available;
    char header[96];
    int header_size;

    if (requested <= 0) return AVERROR(EINVAL);
    if (input->pos >= input->size) return AVERROR_EOF;
    start = (input->pos / RANGE_SIZE) * RANGE_SIZE;
    for (i = 0; i < input->count; i++) {
        if (input->windows[i].start == start) {
            window = &input->windows[i];
            break;
        }
    }
    if (!window) {
        /* face-events-v1 short walk: only already cached native windows may be
           read; a miss ends input without emitting a new R request. */
        if (input->cache_only) {
            input->cache_miss = 1;
            return AVERROR_EOF;
        }
        if (input->input_closed || input->output_closed)
            return AVERROR_EOF;
        if (input->count >= MAX_RANGES) {
            /* Evict the oldest window so later seeks can always fetch new ranges. */
            av_freep(&input->windows[0].bytes);
            memmove(&input->windows[0], &input->windows[1],
                    (MAX_RANGES - 1) * sizeof(Window));
            input->count--;
        }
        left = input->size - start;
        length = left < RANGE_SIZE ? (int)left : RANGE_SIZE;
        window = &input->windows[input->count];
        window->bytes = av_malloc((size_t)length);
        if (!window->bytes) return AVERROR(ENOMEM);
        window->start = start;
        window->size = length;
        /* Charge an attempted request before sending it, even on failure. */
        input->count++;
        header_size = snprintf(header, sizeof(header), "R %" PRId64 " %d\n", start, length);
        if (header_size <= 0 || (size_t)header_size >= sizeof(header) ||
            write_all(header, (size_t)header_size) < 0) {
            input->output_closed = 1;
            window->size = 0;
            return AVERROR(EIO);
        }
        if (read_all(window->bytes, (size_t)length) < 0) {
            input->input_closed = 1;
            window->size = 0;
            return AVERROR_EOF;
        }
    }
    if (window->size <= 0) return AVERROR_EOF;
    available = window->size - (int)(input->pos - window->start);
    if (available <= 0) return AVERROR_EOF;
    if (requested > available) requested = available;
    memcpy(buffer, window->bytes + (size_t)(input->pos - window->start), (size_t)requested);
    input->pos += requested;
    return requested;
}

static int64_t range_seek(void *opaque, int64_t offset, int whence)
{
    RangeInput *input = opaque;
    int64_t base;
    if (whence & AVSEEK_SIZE) return input->size;
    whence &= ~AVSEEK_FORCE;
    if (whence == SEEK_SET) base = 0;
    else if (whence == SEEK_CUR) base = input->pos;
    else if (whence == SEEK_END) base = input->size;
    else return AVERROR(EINVAL);
    if ((offset < 0 && offset < -base) ||
        (offset > 0 && offset > input->size - base)) return AVERROR(EINVAL);
    input->pos = base + offset;
    return input->pos;
}

/* Even formats which support external data references cannot open a path. */
static int deny_open(AVFormatContext *format, AVIOContext **pb, const char *url,
                     int flags, AVDictionary **options)
{
    (void)format; (void)pb; (void)url; (void)flags; (void)options;
    return AVERROR(EACCES);
}

static int supported_codec(enum AVCodecID id)
{
    switch (id) {
    case AV_CODEC_ID_H264: case AV_CODEC_ID_HEVC: case AV_CODEC_ID_MPEG4:
    case AV_CODEC_ID_VP8: case AV_CODEC_ID_VP9: case AV_CODEC_ID_AV1:
    case AV_CODEC_ID_MJPEG:
        return 1;
    default:
        return 0;
    }
}

static int supported_decoder(const AVCodec *codec)
{
    static const char *const names[] = {
        "h264", "hevc", "mpeg4", "vp8", "vp9", "av1", "mjpeg",
        "libdav1d", "libaom-av1", "libvpx", "libvpx-vp9"
    };
    size_t i;
    if (!codec || !codec->name) return 0;
    for (i = 0; i < sizeof(names) / sizeof(names[0]); i++)
        if (!strcmp(codec->name, names[i])) return 1;
    return 0;
}

static const AVCodec *decoder_for_stream(const AVStream *stream)
{
    const AVCodec *codec;
    const AVDictionaryEntry *alpha = av_dict_get(stream->metadata, "alpha_mode", NULL, 0);
    enum AVCodecID id = stream->codecpar->codec_id;
    if (alpha && alpha->value && !strcmp(alpha->value, "1") &&
        (id == AV_CODEC_ID_VP8 || id == AV_CODEC_ID_VP9)) {
        /* The native VP8/VP9 decoders discard Matroska's alpha side stream. */
        codec = avcodec_find_decoder_by_name(id == AV_CODEC_ID_VP8 ? "libvpx" : "libvpx-vp9");
    } else {
        codec = avcodec_find_decoder(id);
    }
    return supported_decoder(codec) && codec->id == id ? codec : NULL;
}

static int valid_dimensions(int width, int height)
{
    return width > 0 && height > 0 &&
           (int64_t)width * height <= MAX_FRAME_PIXELS &&
           av_image_check_size((unsigned)width, (unsigned)height, 0, NULL) >= 0;
}

static int bounded_get_buffer(AVCodecContext *codec, AVFrame *frame, int flags)
{
    Sampler *s = codec->opaque;
    int64_t pixels;
    if (!s || !valid_dimensions(frame->width, frame->height)) return AVERROR(EINVAL);
    pixels = (int64_t)frame->width * frame->height;
    /* Count buffer requests, including frames delayed in the codec or thrown
       away by the next seek, not just frames returned to the application. */
    if (s->allocated_frames >= s->decoded_frame_limit ||
        pixels > s->decode_pixel_limit - s->allocated_pixels) {
        /* Decoder surface alignment can exhaust the budget before the visible
           packet area does. Refuse the allocation, but keep prior valid frames. */
        s->allocation_limit = 1;
        return AVERROR(ENOMEM);
    }
    s->allocated_frames++;
    s->allocated_pixels += pixels;
    return avcodec_default_get_buffer2(codec, frame, flags);
}

static int choose_stream(AVFormatContext *format)
{
    int best = -1, best_default = -1;
    int64_t best_area = -1;
    unsigned i;
    for (i = 0; i < format->nb_streams; i++) {
        AVStream *st = format->streams[i];
        AVCodecParameters *par = st->codecpar;
        int def;
        int64_t area;
        if (!par || par->codec_type != AVMEDIA_TYPE_VIDEO || !supported_codec(par->codec_id) ||
            (st->disposition & (AV_DISPOSITION_ATTACHED_PIC | AV_DISPOSITION_TIMED_THUMBNAILS)))
            continue;
        if ((par->width > 0 || par->height > 0) && !valid_dimensions(par->width, par->height))
            continue;
        if (!decoder_for_stream(st)) continue;
        def = !!(st->disposition & AV_DISPOSITION_DEFAULT);
        area = (int64_t)par->width * par->height;
        if (best < 0 || def > best_default || (def == best_default && area > best_area)) {
            best = (int)i;
            best_default = def;
            best_area = area;
        }
    }
    return best;
}

/*
 * Convert display matrix to normalized source-to-destination basis vectors.
 * This preserves the eight usual rotation/reflection transforms exactly. For
 * non-cardinal rotations, nearest-neighbour output is bounded by the requested edge.
 */
static void orientation(const AVStream *stream, const AVFrame *frame,
                        double *a, double *b, double *c, double *d)
{
    const uint8_t *bytes = NULL;
    size_t size = 0;
    int32_t m[9];
    double x, y, dot;
    AVFrameSideData *side = av_frame_get_side_data(frame, AV_FRAME_DATA_DISPLAYMATRIX);
    int i;
    *a = 1; *b = 0; *c = 0; *d = 1;
    if (side) { bytes = side->data; size = side->size; }
    if (!bytes) {
        const AVCodecParameters *par = stream->codecpar;
        for (i = 0; i < par->nb_coded_side_data; i++) {
            if (par->coded_side_data[i].type == AV_PKT_DATA_DISPLAYMATRIX) {
                bytes = par->coded_side_data[i].data;
                size = par->coded_side_data[i].size;
                break;
            }
        }
    }
    if (!bytes || size < sizeof(m)) return;
    memcpy(m, bytes, sizeof(m));
    /* Ignore perspective and singular/sheared transforms, rather than trusting
       unbounded dimensions from malformed metadata. Translation is immaterial. */
    if (m[2] != 0 || m[5] != 0 || m[8] == 0) return;
    x = hypot((double)m[0], (double)m[1]);
    y = hypot((double)m[3], (double)m[4]);
    if (x < 1 || y < 1) return;
    *a = m[0] / x; *b = m[1] / x;
    *c = m[3] / y; *d = m[4] / y;
    dot = *a * *c + *b * *d;
    if (fabs(dot) > 0.001) { *a = 1; *b = 0; *c = 0; *d = 1; return; }
    /* Snap the usual right angles; avoid floating-point rounding at edges. */
    if (fabs(*a) < 0.0001) *a = 0;
    if (fabs(*b) < 0.0001) *b = 0;
    if (fabs(*c) < 0.0001) *c = 0;
    if (fabs(*d) < 0.0001) *d = 0;
    if (fabs(fabs(*a) - 1) < 0.0001) *a = *a < 0 ? -1 : 1;
    if (fabs(fabs(*b) - 1) < 0.0001) *b = *b < 0 ? -1 : 1;
    if (fabs(fabs(*c) - 1) < 0.0001) *c = *c < 0 ? -1 : 1;
    if (fabs(fabs(*d) - 1) < 0.0001) *d = *d < 0 ? -1 : 1;
}

static int colorspace_coefficients(enum AVColorSpace space)
{
    switch (space) {
    case AVCOL_SPC_BT709: return SWS_CS_ITU709;
    case AVCOL_SPC_FCC: return SWS_CS_FCC;
    case AVCOL_SPC_SMPTE240M: return SWS_CS_SMPTE240M;
    case AVCOL_SPC_BT2020_NCL: return SWS_CS_BT2020;
    case AVCOL_SPC_RGB: case AVCOL_SPC_UNSPECIFIED:
    case AVCOL_SPC_BT470BG: case AVCOL_SPC_SMPTE170M:
        return SWS_CS_DEFAULT;
    default: return -1;
    }
}

static double inverse_transfer(enum AVColorTransferCharacteristic transfer, double value)
{
    switch (transfer) {
    /* SDR preview only: PQ uses absolute nits; HLG uses a nominal 1000-nit
       display with gamma 1.2. Both return linear values in units of 100 nits. */
    case AVCOL_TRC_SMPTE2084: {
        double v = pow(value, 32.0 / 2523.0);
        return 100.0 * pow(fmax(v - 3424.0 / 4096.0, 0.0) /
                           (2413.0 / 128.0 - 2392.0 / 128.0 * v), 16384.0 / 2610.0);
    }
    case AVCOL_TRC_ARIB_STD_B67: {
        double scene = value <= 0.5 ? value * value / 3.0 :
                       (exp((value - 0.55991073) / 0.17883277) + 0.28466892) / 12.0;
        return 10.0 * pow(scene, 1.2);
    }
    case AVCOL_TRC_LINEAR:
        return value;
    case AVCOL_TRC_GAMMA22:
        return pow(value, 2.2);
    case AVCOL_TRC_GAMMA28:
        return pow(value, 2.8);
    case AVCOL_TRC_SMPTE240M:
        return value < 0.0912 ? value / 4.0 : pow((value + 0.1115) / 1.1115, 1.0 / 0.45);
    case AVCOL_TRC_BT709: case AVCOL_TRC_SMPTE170M:
    case AVCOL_TRC_BT2020_10: case AVCOL_TRC_BT2020_12:
    case AVCOL_TRC_IEC61966_2_4: case AVCOL_TRC_BT1361_ECG:
        return value < 0.081 ? value / 4.5 : pow((value + 0.099) / 1.099, 1.0 / 0.45);
    default: /* sRGB, or untagged footage assumed to be sRGB */
        return value <= 0.04045 ? value / 12.92 : pow((value + 0.055) / 1.055, 2.4);
    }
}

/* swscale performs the YUV matrix/range conversion but not transfer/primaries
   conversion. Convert SDR and tone-map common HDR tags before scoring. */
static int convert_to_srgb(const AVStream *stream, const AVFrame *frame,
                           uint8_t *rgba, int width, int height)
{
    static const double rec709[9] = { 1, 0, 0, 0, 1, 0, 0, 0, 1 };
    static const double rec601_ntsc[9] = {
        .939542064, .050181357, .010276579,
        .017772223, .965792862, .016434914,
        -.001621600, -.004369750, 1.005991350
    };
    static const double rec601_pal[9] = {
        1.044043209, -.044043209, 0, 0, 1, 0, 0, .011793378, .988206622
    };
    static const double rec2020[9] = {
        1.660491002, -.587641139, -.072849863,
        -.124550475, 1.132899897, -.008349423,
        -.018150763, -.100578898, 1.118729661
    };
    static const double display_p3[9] = {
        1.224940176, -.224940176, 0,
        -.042056955, 1.042056955, 0,
        -.019637555, -.078636046, 1.098273600
    };
    const double *matrix = rec709;
    enum AVColorTransferCharacteristic transfer = frame->color_trc;
    enum AVColorPrimaries primaries = frame->color_primaries;
    double linear[256];
    uint8_t encode[16385];
    size_t pixel, pixels = (size_t)width * (size_t)height;
    int i, premultiplied = 0;
    if (transfer == AVCOL_TRC_UNSPECIFIED) transfer = stream->codecpar->color_trc;
    if (primaries == AVCOL_PRI_UNSPECIFIED) primaries = stream->codecpar->color_primaries;
    switch (transfer) {
    case AVCOL_TRC_SMPTE2084: case AVCOL_TRC_ARIB_STD_B67:
    case AVCOL_TRC_UNSPECIFIED: case AVCOL_TRC_RESERVED0: case AVCOL_TRC_RESERVED:
    case AVCOL_TRC_IEC61966_2_1: case AVCOL_TRC_LINEAR: case AVCOL_TRC_GAMMA22:
    case AVCOL_TRC_GAMMA28: case AVCOL_TRC_SMPTE240M: case AVCOL_TRC_BT709:
    case AVCOL_TRC_SMPTE170M: case AVCOL_TRC_BT2020_10: case AVCOL_TRC_BT2020_12:
    case AVCOL_TRC_IEC61966_2_4: case AVCOL_TRC_BT1361_ECG:
        break;
    default:
        return 0;
    }
    switch (primaries) {
    case AVCOL_PRI_UNSPECIFIED: case AVCOL_PRI_RESERVED0: case AVCOL_PRI_RESERVED:
    case AVCOL_PRI_BT709: break;
    case AVCOL_PRI_SMPTE170M: case AVCOL_PRI_SMPTE240M: matrix = rec601_ntsc; break;
    case AVCOL_PRI_BT470BG: matrix = rec601_pal; break;
    case AVCOL_PRI_BT2020: matrix = rec2020; break;
    case AVCOL_PRI_SMPTE432: matrix = display_p3; break;
    default: return 0;
    }
#if LIBAVUTIL_VERSION_MAJOR >= 61
    premultiplied = frame->alpha_mode == AVALPHA_MODE_PREMULTIPLIED;
#endif
    if (matrix == rec709 && !premultiplied &&
        (transfer == AVCOL_TRC_UNSPECIFIED || transfer == AVCOL_TRC_RESERVED0 ||
         transfer == AVCOL_TRC_RESERVED || transfer == AVCOL_TRC_IEC61966_2_1)) return 1;
    for (i = 0; i < 256; i++) linear[i] = inverse_transfer(transfer, i / 255.0);
    for (i = 0; i <= 16384; i++) {
        double value = i / 16384.0;
        double encoded = value <= 0.0031308 ? 12.92 * value : 1.055 * pow(value, 1.0 / 2.4) - 0.055;
        encode[i] = (uint8_t)lrint(fmax(0, fmin(255, encoded * 255)));
    }
    for (pixel = 0; pixel < pixels; pixel++) {
        uint8_t *p = rgba + pixel * 4;
        double r, g, b;
        int channel;
        if (premultiplied) {
            for (channel = 0; channel < 3; channel++) {
                unsigned unassociated = p[3] ? ((unsigned)p[channel] * 255U + p[3] / 2U) / p[3] : 0;
                p[channel] = (uint8_t)(unassociated > 255 ? 255 : unassociated);
            }
        }
        r = linear[p[0]]; g = linear[p[1]]; b = linear[p[2]];
        if (transfer == AVCOL_TRC_SMPTE2084 || transfer == AVCOL_TRC_ARIB_STD_B67) {
            /* Reinhard luminance compression preserves RGB ratios. This is a
               small poster, not a mastering or HDR playback transform. */
            double gain = 1.0 / (1.0 + 0.2627 * r + 0.6780 * g + 0.0593 * b);
            r *= gain; g *= gain; b *= gain;
        }
        for (channel = 0; channel < 3; channel++) {
            double value = matrix[channel * 3] * r + matrix[channel * 3 + 1] * g +
                           matrix[channel * 3 + 2] * b;
            int index = (int)lrint(fmax(0, fmin(1, value)) * 16384);
            p[channel] = encode[index];
        }
    }
    return 1;
}

/* Exact presentation start in milliseconds relative to the stream start, or
 * -1 when the frame cannot be timed. pts and start are untrusted container
 * values: saturating subtraction keeps their difference from wrapping, and a
 * saturated or negative result is untimeable rather than a seek target. */
static int64_t frame_timestamp_ms(const Sampler *s, int64_t pts)
{
    AVRational millisecond = { 1, 1000 };
    int64_t relative, timestamp_ms;
    if (pts == AV_NOPTS_VALUE || s->stream->time_base.num <= 0 ||
        s->stream->time_base.den <= 0)
        return -1;
    relative = av_sat_sub64(pts, s->start);
    if (relative < 0 || relative == INT64_MAX) return -1;
    timestamp_ms = av_rescale_q(relative, s->stream->time_base, millisecond);
    /* The parent parses this as a JavaScript safe integer. */
    return timestamp_ms >= 0 && timestamp_ms <= INT64_C(9007199254740991)
               ? timestamp_ms
               : -1;
}

/* The parent parses this as the normalized timeline position used by F and O. */
static long double normalized_time(const Sampler *s, int64_t pts)
{
    long double time = 0;
    if (pts != AV_NOPTS_VALUE && s->duration > 0) {
        time = ((long double)pts - s->start) / s->duration;
        if (time < 0) time = 0;
        if (time > 1) time = 1;
    }
    return time;
}

static int emit_frame(Sampler *s, const AVFrame *frame, int64_t pts)
{
    struct SwsContext *scale = NULL;
    const AVPixFmtDescriptor *desc;
    AVRational sar = frame->sample_aspect_ratio;
    uint8_t *scaled = NULL, *out = NULL;
    uint8_t *planes[4] = { NULL, NULL, NULL, NULL };
    int strides[4] = { 0, 0, 0, 0 };
    double a, b, c, d, display_w, display_h, factor, bbox_w, bbox_h;
    int w, h, ow, oh, x, y, result = 0;
    char header[96];
    int header_size, i, src_range, cs;
    long double time;
    const int *coeff;
    int64_t timestamp_ms;

    if (!valid_dimensions(frame->width, frame->height) || frame->format < 0) return 0;
    if (s->event_mode) {
        /* A promoted observation always emits exactly one F, even past the 12
           legacy detailed slots; the TS reader owns the 12-slot reservoir. */
        if (s->output_count >= MAX_EVENT_OBSERVATIONS) return 0;
    } else if (s->output_count >= s->output_limit) {
        return 0;
    }
    /* Untimeable frames are skipped, never stamped 0: a guessed timestamp
     * would place detection boxes at a presentation time they never had. */
    timestamp_ms = frame_timestamp_ms(s, pts);
    if (timestamp_ms < 0) return 0;
    if (!s->event_mode && pts != AV_NOPTS_VALUE) {
        for (i = 0; i < s->output_count; i++)
            if (s->emitted_pts[i] == pts) return 0;
    }
    if (sar.num <= 0 || sar.den <= 0) sar = s->stream->sample_aspect_ratio;
    if (sar.num <= 0 || sar.den <= 0) sar = (AVRational){ 1, 1 };
    display_w = (double)frame->width * sar.num / sar.den;
    display_h = frame->height;
    if (!isfinite(display_w) || display_w <= 0) return 0;
    orientation(s->stream, frame, &a, &b, &c, &d);
    bbox_w = fabs(a) * display_w + fabs(c) * display_h;
    bbox_h = fabs(b) * display_w + fabs(d) * display_h;
    factor = fmax(bbox_w, bbox_h);
    factor = factor > s->output_edge ? s->output_edge / factor : 1;
    w = (int)fmax(1, floor(display_w * factor));
    h = (int)fmax(1, floor(display_h * factor));
    /* Rounding a tiny axis up to one can add a pixel to a rotated bbox. */
    for (;;) {
        ow = (int)ceil(fabs(a) * w + fabs(c) * h - 1e-9);
        oh = (int)ceil(fabs(b) * w + fabs(d) * h - 1e-9);
        if (ow <= s->output_edge && oh <= s->output_edge) break;
        if (w >= h && w > 1) w--;
        else if (h > 1) h--;
        else return 0;
    }
    if (w <= 0 || h <= 0 || ow <= 0 || oh <= 0) return 0;
    /* SIMD converters can write a full vector at the end of each row.
       Give swscale aligned rows, then pack only real pixels for color conversion. */
    strides[0] = (w * 4 + 63) & ~63;
    scaled = av_malloc((size_t)strides[0] * h + AV_INPUT_BUFFER_PADDING_SIZE);
    out = av_mallocz((size_t)ow * (size_t)oh * 4);
    if (!scaled || !out) goto done;
    scale = sws_getContext(frame->width, frame->height, (enum AVPixelFormat)frame->format,
                           w, h, AV_PIX_FMT_RGBA, SWS_BILINEAR, NULL, NULL, NULL);
    if (!scale) goto done;
    desc = av_pix_fmt_desc_get((enum AVPixelFormat)frame->format);
    src_range = frame->color_range == AVCOL_RANGE_JPEG ||
                (desc && (desc->flags & AV_PIX_FMT_FLAG_RGB));
    cs = colorspace_coefficients(frame->colorspace);
    if (cs < 0) goto done;
    coeff = sws_getCoefficients(cs);
    if (coeff) (void)sws_setColorspaceDetails(scale, coeff, src_range, coeff, 1,
                                             0, 1 << 16, 1 << 16);
    planes[0] = scaled;
    if (sws_scale(scale, (const uint8_t *const *)frame->data, frame->linesize,
                  0, frame->height, planes, strides) != h) goto done;
    if (strides[0] != w * 4) {
        for (y = 1; y < h; y++)
            memmove(scaled + (size_t)y * w * 4, scaled + (size_t)y * strides[0], (size_t)w * 4);
    }
    if (!convert_to_srgb(s->stream, frame, scaled, w, h)) goto done;

    for (y = 0; y < oh; y++) {
        for (x = 0; x < ow; x++) {
            double dx = x + 0.5 - ow / 2.0, dy = y + 0.5 - oh / 2.0;
            int sx = (int)floor(a * dx + b * dy + w / 2.0);
            int sy = (int)floor(c * dx + d * dy + h / 2.0);
            if (sx >= 0 && sx < w && sy >= 0 && sy < h)
                memcpy(out + ((size_t)y * ow + x) * 4,
                       scaled + ((size_t)sy * w + sx) * 4, 4);
        }
    }
    time = normalized_time(s, pts);
    header_size = snprintf(header, sizeof(header), "F %d %d %.9f %" PRId64 "\n", ow, oh, (double)time, timestamp_ms);
    /* Report display dimensions before thumbnail scaling, once per opt-in reader. */
    if (s->report_dimensions && s->output_count == 0 &&
        bbox_w <= 100000 && bbox_h <= 100000) {
        char dimensions[32];
        int length = snprintf(dimensions, sizeof(dimensions), "D %ldx%ld\n",
                              lround(fmax(1, bbox_w)), lround(fmax(1, bbox_h)));
        if (length <= 0 || (size_t)length >= sizeof(dimensions) ||
            write_all(dimensions, (size_t)length) < 0) {
            result = -1;
            goto done;
        }
    }
    if (header_size <= 0 || (size_t)header_size >= sizeof(header) ||
        write_all(header, (size_t)header_size) < 0 ||
        write_all(out, (size_t)ow * (size_t)oh * 4) < 0) {
        result = -1;
        goto done;
    }
    s->emitted_pts[s->output_count++] = pts;
    result = 1;
done:
    sws_freeContext(scale);
    av_free(scaled);
    av_free(out);
    return result;
}

static int read_plane_value(const AVFrame *frame, const AVComponentDescriptor *component,
                             int plane_width, int plane_height, int x, int y, int big_endian)
{
    const uint8_t *row;
    int bytes, value;
    if (!frame->data[component->plane] || x < 0 || y < 0 ||
        x >= plane_width || y >= plane_height || component->step <= 0 ||
        component->offset < 0 || component->depth <= 0 || component->depth > 16 ||
        frame->linesize[component->plane] <= 0) return -1;
    bytes = (component->depth + 7) / 8;
    if (bytes > 2 || component->step < bytes) return -1;
    row = frame->data[component->plane] +
          (ptrdiff_t)y * frame->linesize[component->plane] +
          (ptrdiff_t)x * component->step + component->offset;
    if (bytes == 1) {
        value = row[0];
    } else if (big_endian) {
        value = ((int)row[0] << 8) | row[1];
    } else {
        value = ((int)row[1] << 8) | row[0];
    }
    value >>= component->shift;
    if (component->depth > 8) value >>= component->depth - 8;
    else if (component->depth < 8) value <<= 8 - component->depth;
    if (value < 0) value = 0;
    if (value > 255) value = 255;
    return value;
}

/* Cheap screening reads three planar YUV taps per cell directly from decoded
   planes.  No scaling, color conversion or allocation happen here. */
static int planar_yuv_descriptor(const AVPixFmtDescriptor *desc, const AVFrame *frame)
{
    int i, chroma_width, chroma_height;
    if (!desc || (desc->flags & (AV_PIX_FMT_FLAG_HWACCEL | AV_PIX_FMT_FLAG_PAL |
                                  AV_PIX_FMT_FLAG_BITSTREAM | AV_PIX_FMT_FLAG_RGB)))
        return 0;
    if (desc->nb_components < 3) return 0;
    for (i = 0; i < 3; i++) {
        const AVComponentDescriptor *component = &desc->comp[i];
        if (component->plane != i || component->step <= 0 || component->offset < 0 ||
            component->depth < 8 || component->depth > 16 || !frame->data[i] ||
            frame->linesize[i] <= 0) return 0;
    }
    chroma_width = AV_CEIL_RSHIFT(frame->width, desc->log2_chroma_w);
    chroma_height = AV_CEIL_RSHIFT(frame->height, desc->log2_chroma_h);
    if (chroma_width <= 0 || chroma_height <= 0) return 0;
    if ((int64_t)frame->width * desc->comp[0].step + desc->comp[0].offset >
        frame->linesize[0]) return 0;
    if ((int64_t)chroma_width * desc->comp[1].step + desc->comp[1].offset >
        frame->linesize[1]) return 0;
    if ((int64_t)chroma_width * desc->comp[2].step + desc->comp[2].offset >
        frame->linesize[2]) return 0;
    return 1;
}

static int screen_signature_direct(const AVFrame *frame, const AVPixFmtDescriptor *desc,
                                    ScreenSignature *signature)
{
    int chroma_width = AV_CEIL_RSHIFT(frame->width, desc->log2_chroma_w);
    int chroma_height = AV_CEIL_RSHIFT(frame->height, desc->log2_chroma_h);
    int big_endian = !!(desc->flags & AV_PIX_FMT_FLAG_BE);
    int row, column;
    for (row = 0; row < EVENT_SCREEN_ROWS; row++) {
        int y = (int)(((int64_t)(2 * row + 1) * frame->height) / (2 * EVENT_SCREEN_ROWS));
        int cy = (int)(((int64_t)(2 * row + 1) * chroma_height) / (2 * EVENT_SCREEN_ROWS));
        if (y >= frame->height) y = frame->height - 1;
        if (cy >= chroma_height) cy = chroma_height - 1;
        for (column = 0; column < EVENT_SCREEN_COLUMNS; column++) {
            int x = (int)(((int64_t)(2 * column + 1) * frame->width) /
                          (2 * EVENT_SCREEN_COLUMNS));
            int cx = (int)(((int64_t)(2 * column + 1) * chroma_width) /
                           (2 * EVENT_SCREEN_COLUMNS));
            int index = row * EVENT_SCREEN_COLUMNS + column;
            int luma, cb, cr;
            if (x >= frame->width) x = frame->width - 1;
            if (cx >= chroma_width) cx = chroma_width - 1;
            luma = read_plane_value(frame, &desc->comp[0], frame->width, frame->height,
                                     x, y, big_endian);
            cb = read_plane_value(frame, &desc->comp[1], chroma_width, chroma_height,
                                   cx, cy, big_endian);
            cr = read_plane_value(frame, &desc->comp[2], chroma_width, chroma_height,
                                   cx, cy, big_endian);
            if (luma < 0 || cb < 0 || cr < 0) return 0;
            signature->luma[index] = (uint8_t)luma;
            signature->cb[index] = (uint8_t)cb;
            signature->cr[index] = (uint8_t)cr;
        }
    }
    return 1;
}

/* Fallback for packed or otherwise unsupported pixel formats: a single tiny
   bounded scale into a stack buffer, still far smaller than detailed RGBA. */
static int screen_signature_sws(const AVFrame *frame, ScreenSignature *signature)
{
    struct SwsContext *scale;
    uint8_t *rgba = NULL;
    uint8_t *planes[4] = { NULL, NULL, NULL, NULL };
    /* SIMD swscale may write a full vector at the end of each row: use
       aligned padded rows plus trailing padding, and index the real stride. */
    int stride = (EVENT_SCREEN_COLUMNS * 4 + 63) & ~63;
    int strides[4] = { stride, 0, 0, 0 };
    int row, column;
    scale = sws_getContext(frame->width, frame->height, (enum AVPixelFormat)frame->format,
                            EVENT_SCREEN_COLUMNS, EVENT_SCREEN_ROWS, AV_PIX_FMT_RGBA,
                            SWS_BILINEAR, NULL, NULL, NULL);
    if (!scale) return 0;
    rgba = av_mallocz((size_t)stride * EVENT_SCREEN_ROWS + AV_INPUT_BUFFER_PADDING_SIZE);
    if (!rgba) {
        sws_freeContext(scale);
        return 0;
    }
    planes[0] = rgba;
    if (sws_scale(scale, (const uint8_t *const *)frame->data, frame->linesize,
                  0, frame->height, planes, strides) != EVENT_SCREEN_ROWS) {
        sws_freeContext(scale);
        av_free(rgba);
        return 0;
    }
    sws_freeContext(scale);
    for (row = 0; row < EVENT_SCREEN_ROWS; row++) {
        for (column = 0; column < EVENT_SCREEN_COLUMNS; column++) {
            const uint8_t *pixel = rgba + (size_t)row * stride + (size_t)column * 4;
            int index = row * EVENT_SCREEN_COLUMNS + column;
            double red = pixel[0], green = pixel[1], blue = pixel[2];
            double luma = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
            double cb = 128.0 - 0.168736 * red - 0.331264 * green + 0.5 * blue;
            double cr = 128.0 + 0.5 * red - 0.418688 * green - 0.081312 * blue;
            signature->luma[index] = (uint8_t)lrint(fmax(0, fmin(255, luma)));
            signature->cb[index] = (uint8_t)lrint(fmax(0, fmin(255, cb)));
            signature->cr[index] = (uint8_t)lrint(fmax(0, fmin(255, cr)));
        }
    }
    av_free(rgba);
    return 1;
}

static int build_screen_signature(const AVFrame *frame, ScreenSignature *signature)
{
    const AVPixFmtDescriptor *desc;
    if (!frame || frame->format < 0 || frame->width <= 0 || frame->height <= 0) return 0;
    desc = av_pix_fmt_desc_get((enum AVPixelFormat)frame->format);
    if (planar_yuv_descriptor(desc, frame) &&
        screen_signature_direct(frame, desc, signature)) return 1;
    return screen_signature_sws(frame, signature);
}

static uint64_t hash_bytes(uint64_t hash, const uint8_t *data, size_t size)
{
    size_t i;
    for (i = 0; i < size; i++) {
        hash ^= data[i];
        hash *= UINT64_C(1099511628211);
    }
    return hash;
}

/* Exact visible-plane fingerprint for proving that an immediate re-seek
   decoded the identical opening frame.  Unsupported layouts return 0, which
   makes the caller keep a real region gap rather than assume adjacency. */
static int frame_fingerprint(const AVFrame *frame, uint64_t *out)
{
    const AVPixFmtDescriptor *desc;
    uint64_t hash = UINT64_C(1469598103934665603);
    uint32_t metadata[4];
    int i, chroma_width, chroma_height;
    if (!frame || !out || frame->format < 0) return 0;
    desc = av_pix_fmt_desc_get((enum AVPixelFormat)frame->format);
    if (!planar_yuv_descriptor(desc, frame)) return 0;
    chroma_width = AV_CEIL_RSHIFT(frame->width, desc->log2_chroma_w);
    chroma_height = AV_CEIL_RSHIFT(frame->height, desc->log2_chroma_h);
    metadata[0] = (uint32_t)frame->width;
    metadata[1] = (uint32_t)frame->height;
    metadata[2] = (uint32_t)frame->format;
    metadata[3] = 0;
    hash = hash_bytes(hash, (const uint8_t *)metadata, sizeof(metadata));
    for (i = 0; i < 3; i++) {
        const AVComponentDescriptor *component = &desc->comp[i];
        int plane_width = i == 0 ? frame->width : chroma_width;
        int plane_height = i == 0 ? frame->height : chroma_height;
        int64_t row_bytes = (int64_t)plane_width * component->step + component->offset;
        int y;
        if (row_bytes <= 0 || row_bytes > frame->linesize[i]) return 0;
        for (y = 0; y < plane_height; y++) {
            const uint8_t *row = frame->data[i] + (ptrdiff_t)y * frame->linesize[i];
            hash = hash_bytes(hash, row, (size_t)row_bytes);
        }
    }
    *out = hash;
    return 1;
}

/* Time-progress pacing for a bounded walk: at least one slot is available at
   the start, then allowance grows linearly with timestamp progress up to the
   quota.  A missing span keeps the full quota (short/unknown bounded paths). */
static int paced_allowance(int quota, int64_t timestamp_ms,
                            int64_t start_ms, int64_t end_ms)
{
    int allowed;
    if (quota <= 0) return 0;
    if (start_ms < 0 || end_ms <= start_ms) return quota;
    if (timestamp_ms <= start_ms) return 1;
    if (timestamp_ms >= end_ms) return quota;
    allowed = (int)(((int64_t)quota * (timestamp_ms - start_ms)) / (end_ms - start_ms));
    return allowed > 1 ? allowed : 1;
}

/* Decisive brief changes are screened against the last emitted observation.
   Thresholds mirror the event detector's initial calibration in PLAN.md 2B so
   a cut, local entry/exit or brief strong change is forwarded promptly. */
static int screen_is_decisive(const ScreenSignature *previous,
                               const ScreenSignature *current)
{
    int i, sum_luma = 0, sum_chroma = 0;
    int changed_tiles = 0, max_luma = 0, max_chroma = 0;
    for (i = 0; i < EVENT_SCREEN_SAMPLES; i++) {
        int luma_delta = abs((int)current->luma[i] - (int)previous->luma[i]);
        int cb_delta = abs((int)current->cb[i] - (int)previous->cb[i]);
        int cr_delta = abs((int)current->cr[i] - (int)previous->cr[i]);
        int chroma_delta = cb_delta > cr_delta ? cb_delta : cr_delta;
        sum_luma += luma_delta;
        sum_chroma += cb_delta + cr_delta;
        if (luma_delta >= 18) changed_tiles++;
        if (luma_delta > max_luma) max_luma = luma_delta;
        if (chroma_delta > max_chroma) max_chroma = chroma_delta;
    }
    return sum_luma / EVENT_SCREEN_SAMPLES >= 12 || changed_tiles >= 2 ||
           max_luma >= 32 || sum_chroma / (2 * EVENT_SCREEN_SAMPLES) >= 16 ||
           max_chroma >= 32;
}

static int video_is_short(const Sampler *s)
{
    int64_t threshold;
    if (!s || !s->stream || s->duration <= 0 ||
        s->stream->time_base.num <= 0 || s->stream->time_base.den <= 0) return 0;
    threshold = av_rescale_q(EVENT_SHORT_DURATION_MS, (AVRational){ 1, 1000 },
                              s->stream->time_base);
    return threshold > 0 && s->duration <= threshold ? 1 : 0;
}

/* short is frozen on first use so every O in a stream carries one value. */
static int short_video_flag(Sampler *s)
{
    if (!s->short_video_known) {
        s->short_video = video_is_short(s);
        s->short_video_known = 1;
    }
    return s->short_video;
}

/* Render one low-resolution RGBA observation, aspect-fitted within 96x54
   with the same SAR/orientation/color pipeline as detailed F frames. */
static int render_observation_rgba(const Sampler *s, const AVFrame *frame,
                                    uint8_t **out_rgba, int *out_width, int *out_height)
{
    struct SwsContext *scale = NULL;
    const AVPixFmtDescriptor *desc;
    AVRational sar = frame->sample_aspect_ratio;
    uint8_t *scaled = NULL, *out = NULL;
    uint8_t *planes[4] = { NULL, NULL, NULL, NULL };
    int strides[4] = { 0, 0, 0, 0 };
    double a, b, c, d, display_w, display_h, bbox_w, bbox_h, factor;
    int w, h, ow, oh, x, y, src_range, cs, result = 0;
    const int *coeff;
    if (!out_rgba || !out_width || !out_height ||
        !valid_dimensions(frame->width, frame->height) || frame->format < 0) return 0;
    *out_rgba = NULL;
    if (sar.num <= 0 || sar.den <= 0) sar = s->stream->sample_aspect_ratio;
    if (sar.num <= 0 || sar.den <= 0) sar = (AVRational){ 1, 1 };
    display_w = (double)frame->width * sar.num / sar.den;
    display_h = frame->height;
    if (!isfinite(display_w) || display_w <= 0) return 0;
    orientation(s->stream, frame, &a, &b, &c, &d);
    bbox_w = fabs(a) * display_w + fabs(c) * display_h;
    bbox_h = fabs(b) * display_w + fabs(d) * display_h;
    if (!(bbox_w > 0) || !(bbox_h > 0)) return 0;
    factor = EVENT_OBSERVATION_MAX_WIDTH / bbox_w;
    if (EVENT_OBSERVATION_MAX_HEIGHT / bbox_h < factor)
        factor = EVENT_OBSERVATION_MAX_HEIGHT / bbox_h;
    if (factor > 1) factor = 1;
    w = (int)fmax(1, floor(display_w * factor));
    h = (int)fmax(1, floor(display_h * factor));
    for (;;) {
        ow = (int)ceil(fabs(a) * w + fabs(c) * h - 1e-9);
        oh = (int)ceil(fabs(b) * w + fabs(d) * h - 1e-9);
        if (ow <= EVENT_OBSERVATION_MAX_WIDTH && oh <= EVENT_OBSERVATION_MAX_HEIGHT)
            break;
        if (w >= h && w > 1) w--;
        else if (h > 1) h--;
        else return 0;
    }
    if (w <= 0 || h <= 0 || ow <= 0 || oh <= 0) return 0;
    strides[0] = (w * 4 + 63) & ~63;
    scaled = av_malloc((size_t)strides[0] * h + AV_INPUT_BUFFER_PADDING_SIZE);
    out = av_mallocz((size_t)ow * (size_t)oh * 4);
    if (!scaled || !out) goto done;
    scale = sws_getContext(frame->width, frame->height, (enum AVPixelFormat)frame->format,
                            w, h, AV_PIX_FMT_RGBA, SWS_BILINEAR, NULL, NULL, NULL);
    if (!scale) goto done;
    desc = av_pix_fmt_desc_get((enum AVPixelFormat)frame->format);
    src_range = frame->color_range == AVCOL_RANGE_JPEG ||
                (desc && (desc->flags & AV_PIX_FMT_FLAG_RGB));
    cs = colorspace_coefficients(frame->colorspace);
    if (cs < 0) goto done;
    coeff = sws_getCoefficients(cs);
    if (coeff) (void)sws_setColorspaceDetails(scale, coeff, src_range, coeff, 1,
                                             0, 1 << 16, 1 << 16);
    planes[0] = scaled;
    if (sws_scale(scale, (const uint8_t *const *)frame->data, frame->linesize,
                   0, frame->height, planes, strides) != h) goto done;
    if (strides[0] != w * 4) {
        for (y = 1; y < h; y++)
            memmove(scaled + (size_t)y * w * 4,
                    scaled + (size_t)y * strides[0], (size_t)w * 4);
    }
    if (!convert_to_srgb(s->stream, frame, scaled, w, h)) goto done;
    for (y = 0; y < oh; y++) {
        for (x = 0; x < ow; x++) {
            double dx = x + 0.5 - ow / 2.0, dy = y + 0.5 - oh / 2.0;
            int sx = (int)floor(a * dx + b * dy + w / 2.0);
            int sy = (int)floor(c * dx + d * dy + h / 2.0);
            if (sx >= 0 && sx < w && sy >= 0 && sy < h)
                memcpy(out + ((size_t)y * ow + x) * 4,
                       scaled + ((size_t)sy * w + sx) * 4, 4);
        }
    }
    *out_rgba = out;
    *out_width = ow;
    *out_height = oh;
    out = NULL;
    result = 1;
done:
    sws_freeContext(scale);
    av_free(scaled);
    av_free(out);
    return result;
}

/* Mirror the legacy emit_frame acceptance for planner/coverage/stopping
   equivalence without producing a bare F packet. */
static int record_legacy_emission(Sampler *s, const AVFrame *frame, int64_t pts)
{
    int i;
    if (!valid_dimensions(frame->width, frame->height) || frame->format < 0 ||
        s->legacy_output_count >= s->output_limit) return 0;
    if (frame_timestamp_ms(s, pts) < 0) return 0;
    if (pts != AV_NOPTS_VALUE) {
        for (i = 0; i < s->legacy_output_count; i++)
            if (s->legacy_emitted_pts[i] == pts) return 0;
    }
    s->legacy_emitted_pts[s->legacy_output_count++] = pts;
    return 1;
}

/* Send one versioned observation and synchronously wait for its one-byte
   decision.  A 0x01 reply emits exactly one paired detailed F. */
static int observe_event_frame(Sampler *s, const AVFrame *frame, int64_t pts, int force)
{
    ScreenSignature signature;
    int has_signature = 0, use_decisive = 0;
    int64_t timestamp_ms;
    int ow = 0, oh = 0;
    uint8_t *rgba = NULL;
    char header[160];
    int header_size, ordinal, i;
    long double time;
    uint8_t decision;
    if (!s->event_mode) return 0;
    if (s->observation_count >= MAX_EVENT_OBSERVATIONS) return 0;
    if (!valid_dimensions(frame->width, frame->height) || frame->format < 0) return 0;
    timestamp_ms = frame_timestamp_ms(s, pts);
    /* Untimeable frames are skipped in the events path; never invent PTS. */
    if (timestamp_ms < 0) return 0;
    /* Duplicate suppression is per decode region: a real seek gap must still
       report its new region's first frame even if its PTS matches an old one. */
    for (i = 0; i < s->observation_count; i++) {
        if (s->observed_regions[i] == s->region_id && s->observed_pts[i] == pts)
            return 0;
    }
    if (force) {
        has_signature = build_screen_signature(frame, &signature);
    } else {
        int cadence, decisive, cadence_quota, cadence_used, allowed;
        if (s->observation_quota <= 0) return 0;
        has_signature = build_screen_signature(frame, &signature);
        cadence = !s->region_has_observation ||
                  timestamp_ms >= s->region_next_observation_ms;
        decisive = has_signature && s->has_last_signature &&
                   screen_is_decisive(&s->last_signature, &signature);
        if (!cadence && !decisive) return 0;
        /* Decisive changes draw from a reserved, equally time-paced sub-budget;
           otherwise they can fall back to the cadence budget when allowed. */
        if (decisive && s->decisive_quota > 0) {
            allowed = paced_allowance(s->decisive_quota, timestamp_ms,
                                       s->observation_walk_start_ms,
                                       s->observation_walk_end_ms);
            if (s->decisive_used < allowed) use_decisive = 1;
        }
        if (use_decisive) {
            if (s->observation_used >= s->observation_quota) return 0;
        } else {
            cadence_quota = s->observation_quota - s->decisive_quota;
            cadence_used = s->observation_used - s->decisive_used;
            allowed = paced_allowance(cadence_quota, timestamp_ms,
                                       s->observation_walk_start_ms,
                                       s->observation_walk_end_ms);
            if (s->observation_used >= s->observation_quota ||
                cadence_used >= allowed) return 0;
        }
    }
    if (!render_observation_rgba(s, frame, &rgba, &ow, &oh)) return 0;
    ordinal = s->observation_count;
    if (ordinal == 0) {
        s->opening_pts = pts;
        /* Only a known long stream can enter the adaptive opening-overlap probe;
           short and unknown walks never seek back to the opening GOP. */
        s->opening_fingerprint_valid =
            s->duration > 0 && short_video_flag(s) == 0 &&
            frame_fingerprint(frame, &s->opening_fingerprint);
    }
    time = normalized_time(s, pts);
    header_size = snprintf(header, sizeof(header), "O %d %d %d %d %.9f %" PRId64 " %d\n",
                            ordinal, s->region_id, ow, oh, (double)time,
                            timestamp_ms, short_video_flag(s));
    if (header_size <= 0 || (size_t)header_size >= sizeof(header) ||
        write_all(header, (size_t)header_size) < 0 ||
        write_all(rgba, (size_t)ow * (size_t)oh * 4) < 0) {
        av_free(rgba);
        return -1;
    }
    av_free(rgba);
    s->observed_pts[s->observation_count] = pts;
    s->observed_regions[s->observation_count] = s->region_id;
    s->observation_count++;
    if (!force) {
        s->observation_used++;
        if (use_decisive) s->decisive_used++;
    }
    if (!s->region_has_observation) {
        s->region_has_observation = 1;
        s->region_next_observation_ms = timestamp_ms + EVENT_OBSERVATION_INTERVAL_MS;
    } else if (timestamp_ms >= s->region_next_observation_ms) {
        int64_t steps = (timestamp_ms - s->region_next_observation_ms) /
                         EVENT_OBSERVATION_INTERVAL_MS + 1;
        s->region_next_observation_ms += steps * EVENT_OBSERVATION_INTERVAL_MS;
    }
    if (has_signature) {
        s->last_signature = signature;
        s->has_last_signature = 1;
    }
    if (read_all(&decision, 1) < 0 ||
        (decision != EVENT_DECISION_SKIP && decision != EVENT_DECISION_PROMOTE)) {
        s->decode_fatal = 1;
        return -1;
    }
    if (decision == EVENT_DECISION_PROMOTE) {
        int emitted = emit_frame(s, frame, pts);
        if (emitted != 1) {
            s->decode_fatal = 1;
            return -1;
        }
    }
    return 0;
}

/* Get a decoded frame, limiting packets, frames, pixels, and demux work across
   all seeks. Frames still queued at EOF are drained without new input. */
static int next_frame(Sampler *s)
{
    int ret;
    for (;;) {
        int64_t frame_pixels, expected;
        if (s->decode_fatal || s->allocation_limit || s->frames >= s->decoded_frame_limit ||
            s->pixels >= s->decode_pixel_limit) return 0;
        av_frame_unref(s->frame);
        ret = avcodec_receive_frame(s->codec, s->frame);
        if (s->allocation_limit) return 0;
        if (ret >= 0) {
            if (!valid_dimensions(s->frame->width, s->frame->height)) {
                s->decode_fatal = 1;
                return 0;
            }
            if (s->external_decoder) {
                if (s->external_width > 0 && s->external_height > 0 &&
                    (s->frame->width != s->external_width || s->frame->height != s->external_height)) {
                    s->decode_fatal = 1;
                    return 0;
                }
                s->external_width = s->frame->width;
                s->external_height = s->frame->height;
            }
            frame_pixels = (int64_t)s->frame->width * s->frame->height;
            if (frame_pixels > s->decode_pixel_limit - s->pixels) return 0;
            s->pixels += frame_pixels;
            s->frames++;
            return 1;
        }
        if (ret != AVERROR(EAGAIN)) {
            if (ret != AVERROR_EOF && !(s->input && s->input->cache_miss))
                s->decode_fatal = 1;
            return 0;
        }
        if (s->draining || s->packets >= s->video_packet_limit ||
            s->demux_packets >= s->demux_packet_limit) return 0;
        for (;;) {
            av_packet_unref(s->packet);
            ret = av_read_frame(s->format, s->packet);
            if (ret < 0) {
                if (ret != AVERROR_EOF && !(s->input && s->input->cache_miss)) {
                    s->decode_fatal = 1;
                    return 0;
                }
                s->input_eof = 1;
                s->draining = 1;
                ret = avcodec_send_packet(s->codec, NULL);
                if (s->allocation_limit) return 0;
                if (ret < 0 && ret != AVERROR_EOF &&
                    !(s->input && s->input->cache_miss)) s->decode_fatal = 1;
                break;
            }
            s->demux_packets++;
            if (s->demux_packets > s->demux_packet_limit) return 0;
            if (s->packet->stream_index != s->stream_index || s->packet->size <= 0) continue;
            if (s->packet->size > MAX_PACKET_BYTES) {
                s->decode_fatal = 1;
                return 0;
            }
            if (s->packet->flags & AV_PKT_FLAG_KEY) s->key_packets++;
            /* Some external decoders allocate their own frames instead of
               calling get_buffer2. Charge every submitted video packet as at
               least one decoded frame, conservatively using the pixel cap
               until a trustworthy size is known. */
            expected = (int64_t)s->codec->width * s->codec->height;
            if (!valid_dimensions(s->codec->width, s->codec->height))
                expected = MAX_FRAME_PIXELS;
            expected *= s->packet_factor;
            if (s->packet_factor > s->video_packet_limit - s->packets) return 0;
            if (expected > (s->external_decoder ? s->external_pixel_limit : s->decode_pixel_limit)
                           - s->packet_pixels) return 0;
            s->packets += s->packet_factor;
            s->packet_pixels += expected;
            ret = avcodec_send_packet(s->codec, s->packet);
            av_packet_unref(s->packet);
            if (s->allocation_limit) return 0;
            if (ret < 0) {
                /* A cache-only short walk may end with a truncated packet.
                   End the walk cleanly instead of flagging source corruption. */
                if (s->input && s->input->cache_miss) {
                    s->input_eof = 1;
                    s->draining = 1;
                    (void)avcodec_send_packet(s->codec, NULL);
                    continue;
                }
                s->decode_fatal = 1;
                return 0;
            }
            break;
        }
    }
}

/* Keep only the closest actual displayed frame, not an estimated frame number.
   Bound forward decoding within a GOP so the other targets still get a turn. */
static int sample(Sampler *s, int64_t target, int target_known, int max_frames)
{
    AVFrame *best = av_frame_alloc();
    int64_t best_pts = AV_NOPTS_VALUE;
    long double best_distance = HUGE_VALL;
    int found = 0, n, result = 0;
    if (!best) return 0;
    for (n = 0; n < max_frames && next_frame(s); n++) {
        int64_t pts = s->frame->best_effort_timestamp;
        long double distance;
        if (pts == AV_NOPTS_VALUE) pts = s->frame->pts;
        s->last_frame_pts = pts;
        if (s->infer_start && pts != AV_NOPTS_VALUE) {
            /* Some Matroska streams have no declared start. The first actual
               presentation timestamp is more useful than the audio/container
               start for normalizing this video's timeline. */
            if (s->duration_from_container && s->duration > 0) {
                long double remaining = (long double)s->start + s->duration - pts;
                s->duration = remaining > 0 && remaining < INT64_MAX ? (int64_t)remaining : 0;
            }
            s->start = pts;
            s->infer_start = 0;
        }
        /* An untimed frame can never be a seekable sample; skip it rather
         * than retain it as the latest frame of this batch. */
        if (pts == AV_NOPTS_VALUE) continue;
        if (s->event_mode && observe_event_frame(s, s->frame, pts, 0) < 0) {
            result = -1;
            goto done;
        }
        distance = target_known ? fabsl((long double)pts - target) : 0;
        /* Unknown duration: retain the latest frame in this bounded batch. */
        if (!found || distance < best_distance || !target_known) {
            av_frame_unref(best);
            if (av_frame_ref(best, s->frame) < 0) break;
            found = 1;
            best_pts = pts;
            best_distance = distance;
        }
        if (target_known && pts >= target) break;
    }
    if (found) {
        if (s->event_mode) {
            if (observe_event_frame(s, best, best_pts, 1) < 0) result = -1;
            else record_legacy_emission(s, best, best_pts);
        } else {
            result = emit_frame(s, best, best_pts);
        }
    }
done:
    av_frame_free(&best);
    return result;
}

static int sample_event_short(Sampler *s, RangeInput *input)
{
    AVFrame *last = av_frame_alloc();
    int64_t last_pts = AV_NOPTS_VALUE;
    int64_t start_pixels = s->pixels;
    int frames = 0, result = 0;
    if (!last) {
        s->decode_fatal = 1;
        return 0;
    }
    input->cache_only = 1;
    input->cache_miss = 0;
    /* Reserve a maximum-size next frame before decoding so the short walk's
       pixel subdivision is never overshot.  Existing global caps still apply. */
    while (frames < EVENT_SHORT_MAX_FRAMES &&
           s->pixels - start_pixels <= EVENT_SHORT_MAX_PIXELS - MAX_FRAME_PIXELS &&
           next_frame(s)) {
        int64_t pts = s->frame->best_effort_timestamp;
        if (pts == AV_NOPTS_VALUE) pts = s->frame->pts;
        s->last_frame_pts = pts;
        frames++;
        if (pts == AV_NOPTS_VALUE) continue;
        if (observe_event_frame(s, s->frame, pts, 0) < 0) {
            result = -1;
            goto done;
        }
        av_frame_unref(last);
        if (av_frame_ref(last, s->frame) < 0) {
            s->decode_fatal = 1;
            break;
        }
        last_pts = pts;
    }
    if (result == 0 && last_pts != AV_NOPTS_VALUE && !s->decode_fatal) {
        if (observe_event_frame(s, last, last_pts, 1) < 0) result = -1;
    }
done:
    input->cache_only = 0;
    av_frame_free(&last);
    return result;
}

static int64_t scaled_duration(AVFormatContext *format, AVStream *stream)
{
    if (stream->time_base.num <= 0 || stream->time_base.den <= 0) return 0;
    if (stream->duration != AV_NOPTS_VALUE && stream->duration > 0)
        return stream->duration;
    if (format->duration != AV_NOPTS_VALUE && format->duration > 0) {
        int64_t v = av_rescale_q(format->duration, AV_TIME_BASE_Q, stream->time_base);
        if (v > 0 && v < INT64_MAX) return v;
    }
    return 0;
}

/* Only reuse a decoder when libavformat's index identifies the same sync
   point. No byte position is calculated from the requested time. */
static int64_t sync_position(AVStream *stream, int64_t target)
{
    const AVIndexEntry *entry = avformat_index_get_entry_from_timestamp(
        stream, target, AVSEEK_FLAG_BACKWARD);
    if (!entry || !(entry->flags & AVINDEX_KEYFRAME) || entry->pos < 0) return -1;
    return entry->pos;
}

/* Divide remaining decoded-pixel capacity across as-yet-unvisited targets.
   This matters especially for 4K: spending 20 frames on the first seek would
   otherwise consume the entire 160 MP budget before visiting the late part. */
static int target_frame_limit(const Sampler *s, int remaining_targets)
{
    int limit = 20;
    int available;
    int64_t area, by_pixels, used_pixels = s->pixels;
    int64_t pixel_limit = s->external_decoder ? s->external_pixel_limit : s->decode_pixel_limit;
    available = (s->decoded_frame_limit - s->frames) / remaining_targets;
    if (available < limit) limit = available;
    available = (s->video_packet_limit - s->packets) / remaining_targets;
    if (available < limit) limit = available;
    available = (s->decoded_frame_limit - s->allocated_frames) / remaining_targets;
    if (available < limit) limit = available;
    area = valid_dimensions(s->codec->width, s->codec->height)
        ? (int64_t)s->codec->width * s->codec->height : MAX_FRAME_PIXELS;
    if (area > 0) {
        area *= s->packet_factor;
        if (s->allocated_pixels > used_pixels) used_pixels = s->allocated_pixels;
        if (s->packet_pixels > used_pixels) used_pixels = s->packet_pixels;
        by_pixels = (pixel_limit - used_pixels) / area / remaining_targets;
        if (by_pixels < limit) limit = (int)by_pixels;
    }
    /* If fewer than five frames fit, retain the middle/early/late priority. */
    return limit > 0 ? limit : 1;
}

typedef struct {
    int64_t pts;
    int percent;
    int64_t key_pos;
    int visited;
} AdaptiveTarget;

typedef struct {
    int members[MAX_ADAPTIVE_TARGETS];
    int count;
    int64_t key_pos;
    int known_key;
    int first_percent;
} AdaptiveGroup;

static int adaptive_group_frame_limit(const Sampler *s, int remaining_groups)
{
    int64_t available, by_packet_pixels, by_frame_pixels;
    int64_t area, used_pixels = s->pixels;
    int64_t pixel_limit = s->external_decoder ? s->external_pixel_limit : s->decode_pixel_limit;
    if (remaining_groups <= 0) return 0;
    available = s->decoded_frame_limit - s->frames;
    if ((s->video_packet_limit - s->packets) / s->packet_factor < available)
        available = (s->video_packet_limit - s->packets) / s->packet_factor;
    if (s->decoded_frame_limit - s->allocated_frames < available)
        available = s->decoded_frame_limit - s->allocated_frames;
    area = valid_dimensions(s->codec->width, s->codec->height)
        ? (int64_t)s->codec->width * s->codec->height : MAX_FRAME_PIXELS;
    if (s->allocated_pixels > used_pixels) used_pixels = s->allocated_pixels;
    if (s->packet_pixels > used_pixels) used_pixels = s->packet_pixels;
    if (area > 0) {
        int64_t packet_area = area * s->packet_factor;
        by_packet_pixels = packet_area > 0 ? (pixel_limit - used_pixels) / packet_area : 0;
        by_frame_pixels = (pixel_limit - used_pixels) / area;
        if (by_packet_pixels < available) available = by_packet_pixels;
        if (by_frame_pixels < available) available = by_frame_pixels;
    }
    if (available <= 0) return 0;
    /* Ceil the share so a small remaining budget still reaches later groups. */
    return (int)((available + remaining_groups - 1) / remaining_groups);
}

static int build_adaptive_groups(const AdaptiveTarget *targets, int target_count,
                                 AdaptiveGroup *groups)
{
    int group_count = 0, i, j;
    for (i = 0; i < target_count; i++) {
        AdaptiveGroup *group = NULL;
        if (targets[i].visited) continue;
        if (targets[i].key_pos >= 0) {
            for (j = 0; j < group_count; j++) {
                if (groups[j].known_key && groups[j].key_pos == targets[i].key_pos) {
                    group = &groups[j];
                    break;
                }
            }
        }
        if (!group) {
            group = &groups[group_count++];
            memset(group, 0, sizeof(*group));
            group->known_key = targets[i].key_pos >= 0;
            group->key_pos = targets[i].key_pos;
            group->first_percent = targets[i].percent;
        }
        group->members[group->count++] = i;
        if (targets[i].percent < group->first_percent)
            group->first_percent = targets[i].percent;
    }
    return group_count;
}

static long double group_midpoint_distance(const AdaptiveGroup *group,
                                           const AdaptiveTarget *targets)
{
    long double best = HUGE_VALL;
    int i;
    for (i = 0; i < group->count; i++) {
        long double distance = fabsl((long double)targets[group->members[i]].percent - 50.0L);
        if (distance < best) best = distance;
    }
    return best;
}

static int group_end_distance(const AdaptiveGroup *group, const AdaptiveTarget *targets)
{
    int latest = 0, i;
    for (i = 0; i < group->count; i++) {
        int percent = targets[group->members[i]].percent;
        if (percent > latest) latest = percent;
    }
    return 100 - latest;
}

static long double group_coverage_distance(const AdaptiveGroup *group,
                                           const AdaptiveTarget *targets,
                                           const double *covered, int covered_count)
{
    long double farthest = 0;
    int i, j;
    for (i = 0; i < group->count; i++) {
        long double nearest = HUGE_VALL;
        long double target = targets[group->members[i]].percent;
        for (j = 0; j < covered_count; j++) {
            long double distance = fabsl(target - covered[j] * 100.0L);
            if (distance < nearest) nearest = distance;
        }
        if (nearest > farthest) farthest = nearest;
    }
    return farthest;
}

static int choose_adaptive_group(const AdaptiveGroup *groups, int group_count,
                                 const AdaptiveTarget *targets, int groups_visited,
                                 const double *covered, int covered_count)
{
    int best = 0, i;
    long double best_distance;
    if (group_count <= 1) return 0;
    if (groups_visited == 0) {
        best_distance = group_midpoint_distance(&groups[0], targets);
        for (i = 1; i < group_count; i++) {
            long double distance = group_midpoint_distance(&groups[i], targets);
            if (distance < best_distance ||
                (distance == best_distance && groups[i].first_percent < groups[best].first_percent)) {
                best = i;
                best_distance = distance;
            }
        }
    } else if (groups_visited == 1) {
        best_distance = group_end_distance(&groups[0], targets);
        for (i = 1; i < group_count; i++) {
            long double distance = group_end_distance(&groups[i], targets);
            if (distance < best_distance ||
                (distance == best_distance && groups[i].first_percent < groups[best].first_percent)) {
                best = i;
                best_distance = distance;
            }
        }
    } else {
        best_distance = group_coverage_distance(&groups[0], targets, covered, covered_count);
        for (i = 1; i < group_count; i++) {
            long double distance = group_coverage_distance(&groups[i], targets, covered, covered_count);
            if (distance > best_distance ||
                (distance == best_distance && groups[i].first_percent < groups[best].first_percent)) {
                best = i;
                best_distance = distance;
            }
        }
    }
    return best;
}

static void remember_coverage(const Sampler *s, int64_t pts, double *covered,
                              int *covered_count)
{
    long double fraction;
    int i;
    if (pts == AV_NOPTS_VALUE || s->duration <= 0 || *covered_count >= MAX_ADAPTIVE_TARGETS + 1)
        return;
    fraction = ((long double)pts - s->start) / s->duration;
    if (fraction < 0) fraction = 0;
    if (fraction > 1) fraction = 1;
    for (i = 0; i < *covered_count; i++)
        if (covered[i] == (double)fraction) return;
    covered[(*covered_count)++] = (double)fraction;
}

static int sample_adaptive_group_events(Sampler *s, AdaptiveTarget *targets,
                                        const int *members, int member_count,
                                        int max_frames, double *covered, int *covered_count)
{
    AVFrame *earlier = av_frame_alloc();
    int64_t earlier_pts = AV_NOPTS_VALUE;
    int next_target = 0, n, result = 0;
    if (!earlier) {
        s->decode_fatal = 1;
        return 0;
    }
    for (n = 0; n < max_frames && next_target < member_count && next_frame(s); n++) {
        int64_t pts = s->frame->best_effort_timestamp;
        int ref_result;
        if (pts == AV_NOPTS_VALUE) pts = s->frame->pts;
        s->last_frame_pts = pts;
        if (pts == AV_NOPTS_VALUE) continue;
        if (s->observation_walk_start_ms < 0) {
            int64_t walk_ms = frame_timestamp_ms(s, pts);
            if (walk_ms >= 0) s->observation_walk_start_ms = walk_ms;
        }
        if (s->opening_overlap_pending) {
            uint64_t fingerprint = 0;
            int identical = pts == s->opening_pts &&
                            s->opening_fingerprint_valid &&
                            frame_fingerprint(s->frame, &fingerprint) &&
                            fingerprint == s->opening_fingerprint;
            s->opening_overlap_pending = 0;
            if (!identical) {
                if (s->region_id < INT_MAX) s->region_id++;
                s->region_has_observation = 0;
            }
        }
        av_frame_unref(earlier);
        ref_result = av_frame_ref(earlier, s->frame);
        if (ref_result < 0) {
            s->decode_fatal = 1;
            break;
        }
        earlier_pts = pts;
        if (observe_event_frame(s, s->frame, pts,
                                next_target < member_count &&
                                pts >= targets[members[next_target]].pts ? 1 : 0) < 0) {
            result = -1;
            goto done;
        }
        while (next_target < member_count && pts >= targets[members[next_target]].pts) {
            record_legacy_emission(s, s->frame, pts);
            targets[members[next_target]].visited = 1;
            remember_coverage(s, pts, covered, covered_count);
            next_target++;
            if (s->legacy_output_count >= s->output_limit) break;
        }
        if (s->legacy_output_count >= s->output_limit) break;
    }
    /* A bounded walk may end before its next target; retain the last real PTS. */
    if (earlier_pts != AV_NOPTS_VALUE && !s->decode_fatal) {
        if (next_target < member_count && s->legacy_output_count < s->output_limit &&
            observe_event_frame(s, earlier, earlier_pts, 1) < 0) {
            result = -1;
            goto done;
        }
        while (next_target < member_count && s->legacy_output_count < s->output_limit) {
            record_legacy_emission(s, earlier, earlier_pts);
            targets[members[next_target]].visited = 1;
            remember_coverage(s, earlier_pts, covered, covered_count);
            next_target++;
        }
    }
    for (; next_target < member_count; next_target++) targets[members[next_target]].visited = 1;
done:
    av_frame_free(&earlier);
    return result;
}

static int sample_adaptive_group(Sampler *s, AdaptiveTarget *targets,
                                 const int *members, int member_count,
                                 int max_frames, double *covered, int *covered_count)
{
    if (s->event_mode)
        return sample_adaptive_group_events(s, targets, members, member_count,
                                            max_frames, covered, covered_count);
    AVFrame *earlier = av_frame_alloc();
    int64_t earlier_pts = AV_NOPTS_VALUE;
    int next_target = 0, n, result = 0;
    if (!earlier) {
        s->decode_fatal = 1;
        return 0;
    }
    for (n = 0; n < max_frames && next_target < member_count && next_frame(s); n++) {
        int64_t pts = s->frame->best_effort_timestamp;
        int ref_result;
        if (pts == AV_NOPTS_VALUE) pts = s->frame->pts;
        s->last_frame_pts = pts;
        if (pts == AV_NOPTS_VALUE) continue;
        av_frame_unref(earlier);
        ref_result = av_frame_ref(earlier, s->frame);
        if (ref_result < 0) {
            s->decode_fatal = 1;
            break;
        }
        earlier_pts = pts;
        while (next_target < member_count && pts >= targets[members[next_target]].pts) {
            int emitted = emit_frame(s, s->frame, pts);
            targets[members[next_target]].visited = 1;
            if (emitted < 0) { result = -1; goto done; }
            remember_coverage(s, pts, covered, covered_count);
            next_target++;
            if (s->output_count >= s->output_limit) break;
        }
        if (s->output_count >= s->output_limit) break;
    }
    /* A bounded walk may end before its next target; retain the last real PTS. */
    if (earlier_pts != AV_NOPTS_VALUE && !s->decode_fatal) {
        while (next_target < member_count && s->output_count < s->output_limit) {
            int emitted = emit_frame(s, earlier, earlier_pts);
            targets[members[next_target]].visited = 1;
            if (emitted < 0) { result = -1; goto done; }
            remember_coverage(s, earlier_pts, covered, covered_count);
            next_target++;
        }
    }
    /* Never re-seek a group whose bounded scan produced no timestamped frame. */
    for (; next_target < member_count; next_target++) targets[members[next_target]].visited = 1;
done:
    av_frame_free(&earlier);
    return result;
}

static int adaptive_targets(Sampler *s, AdaptiveTarget *targets)
{
    int count = 0;
    int64_t step, pts;
    AVRational millisecond = { 1, 1000 };
    if (s->duration <= 0 || s->start > INT64_MAX - s->duration) return 0;
    /* The opening decode already covers the zero target. Space the rest at
       least two seconds apart, stretched so they span the full duration. */
    step = av_rescale_q(INT64_C(2000), millisecond, s->stream->time_base);
    if (step <= 0) return 0;
    if (s->duration / (MAX_ADAPTIVE_TARGETS - 1) > step)
        step = s->duration / (MAX_ADAPTIVE_TARGETS - 1);
    for (pts = s->start + step; pts < s->start + s->duration &&
         count < MAX_ADAPTIVE_TARGETS; pts += step) {
        if (count > 0 && targets[count - 1].pts == pts) continue;
        targets[count].pts = pts;
        targets[count].percent = (int)((pts - s->start) / (s->duration / 100 + 1));
        if (targets[count].percent > 100) targets[count].percent = 100;
        targets[count].key_pos = sync_position(s->stream, pts);
        targets[count].visited = 0;
        count++;
    }
    return count;
}

static int sample_adaptive(Sampler *s)
{
    AdaptiveTarget targets[MAX_ADAPTIVE_TARGETS] = { 0 };
    AdaptiveGroup groups[MAX_ADAPTIVE_TARGETS];
    double covered[MAX_ADAPTIVE_TARGETS + 1] = { 0 };
    int covered_count = 0, target_count, groups_visited = 0;
    target_count = adaptive_targets(s, targets);
    if (!target_count) return 0;
    if ((s->event_mode ? s->legacy_output_count : s->output_count) > 0)
        remember_coverage(s, s->last_frame_pts, covered, &covered_count);
    /* Matroska indexes load lazily on the first seek; without this seek every
       target shares the last loaded entry and collapses into one group. */
    {
        int64_t mid = targets[target_count / 2].pts;
        int j;
        if (av_seek_frame(s->format, s->stream_index, mid, AVSEEK_FLAG_BACKWARD) >= 0) {
            avcodec_flush_buffers(s->codec);
            s->draining = 0;
            s->key_packets = 0;
            s->last_frame_pts = AV_NOPTS_VALUE;
            s->seek_key_pos = sync_position(s->stream, mid);
            for (j = 0; j < target_count; j++) {
                int64_t refreshed = sync_position(s->stream, targets[j].pts);
                if (refreshed >= 0) targets[j].key_pos = refreshed;
            }
        }
    }
    while ((s->event_mode ? s->legacy_output_count : s->output_count) < s->output_limit &&
           !s->decode_fatal && !s->allocation_limit) {
        AdaptiveGroup *selected;
        int group_count = build_adaptive_groups(targets, target_count, groups);
        int selected_index, members[MAX_ADAPTIVE_TARGETS], member_count, i;
        int64_t first_pts, key_pos;
        int reuse_state;
        int limit;
        int preserve_opening_region = 0;
        if (!group_count) break;
        selected_index = choose_adaptive_group(groups, group_count, targets, groups_visited,
                                               covered, covered_count);
        selected = &groups[selected_index];
        member_count = selected->count;
        memcpy(members, selected->members, (size_t)member_count * sizeof(members[0]));
        first_pts = targets[members[0]].pts;
        reuse_state = selected->known_key && selected->key_pos >= 0 &&
                      selected->key_pos == s->seek_key_pos && !s->draining &&
                      s->last_frame_pts != AV_NOPTS_VALUE && s->last_frame_pts < first_pts &&
                      s->frame->data[0] != NULL;
        if (!reuse_state) {
            /* Only an immediate re-decode of the identical opening frame from
               the same indexed GOP may stay in the opening region. */
            if (s->event_mode && s->observation_count == 1 &&
                s->opening_fingerprint_valid && s->region_id == 0) {
                int64_t opening_gop = sync_position(s->stream, s->opening_pts);
                int64_t target_gop = sync_position(s->stream, first_pts);
                if (opening_gop >= 0 && target_gop >= 0 && opening_gop == target_gop)
                    preserve_opening_region = 1;
            }
            if (av_seek_frame(s->format, s->stream_index, first_pts, AVSEEK_FLAG_BACKWARD) < 0) {
                for (i = 0; i < member_count; i++) targets[members[i]].visited = 1;
                groups_visited++;
                continue;
            }
            avcodec_flush_buffers(s->codec);
            s->draining = 0;
            s->key_packets = 0;
            s->last_frame_pts = AV_NOPTS_VALUE;
            if (s->event_mode) {
                if (preserve_opening_region) {
                    s->opening_overlap_pending = 1;
                } else {
                    if (s->region_id < INT_MAX) s->region_id++;
                    s->region_has_observation = 0;
                    s->opening_overlap_pending = 0;
                }
            }
        }
        key_pos = sync_position(s->stream, first_pts);
        s->seek_key_pos = key_pos;
        /* MOV/Matroska may expose more index entries only after the first seek. */
        for (i = 0; i < target_count; i++) {
            int64_t refreshed;
            if (targets[i].visited) continue;
            refreshed = sync_position(s->stream, targets[i].pts);
            if (refreshed >= 0) targets[i].key_pos = refreshed;
        }
        member_count = 0;
        if (key_pos >= 0) {
            for (i = 0; i < target_count; i++) {
                if (!targets[i].visited && targets[i].key_pos == key_pos)
                    members[member_count++] = i;
            }
        } else {
            for (i = 0; i < selected->count; i++) {
                int index = selected->members[i];
                if (!targets[index].visited) members[member_count++] = index;
            }
        }
        if (!member_count) {
            groups_visited++;
            continue;
        }
        group_count = build_adaptive_groups(targets, target_count, groups);
        if (s->event_mode) {
            int remaining_slots = MAX_EVENT_OBSERVATIONS - s->observation_count;
            int unvisited_targets = 0;
            int remaining_groups = group_count > 0 ? group_count : 1;
            int remaining_mandatory, regular_total, last_ms;
            for (i = 0; i < target_count; i++)
                if (!targets[i].visited) unvisited_targets++;
            remaining_mandatory = unvisited_targets + remaining_groups;
            regular_total = remaining_slots > remaining_mandatory
                ? remaining_slots - remaining_mandatory : 0;
            s->observation_quota = regular_total / remaining_groups;
            s->decisive_quota = s->observation_quota / 4;
            s->observation_used = 0;
            s->decisive_used = 0;
            s->observation_walk_start_ms = -1;
            last_ms = frame_timestamp_ms(s, targets[members[member_count - 1]].pts);
            if (last_ms < 0 && s->duration > 0 &&
                s->stream->time_base.num > 0 && s->stream->time_base.den > 0) {
                last_ms = av_rescale_q(s->duration, s->stream->time_base,
                                        (AVRational){ 1, 1000 });
            }
            s->observation_walk_end_ms = last_ms;
        }
        limit = adaptive_group_frame_limit(s, group_count);
        if (limit <= 0) break;
        if (sample_adaptive_group(s, targets, members, member_count, limit,
                                  covered, &covered_count) < 0) return -1;
        if (s->event_mode && s->opening_overlap_pending) {
            s->opening_overlap_pending = 0;
            if (s->region_id < INT_MAX) s->region_id++;
            s->region_has_observation = 0;
        }
        groups_visited++;
        if (s->frames >= s->decoded_frame_limit || s->packets >= s->video_packet_limit ||
            s->pixels >= s->decode_pixel_limit || s->allocated_frames >= s->decoded_frame_limit)
            break;
    }
    /* WHY: Input that ends before the last target is truncated, not merely
       budget-limited; never present partial samples as a complete timeline.
       Budget exhaustion above keeps its partial-coverage behavior. */
    if (s->input_eof && !s->decode_fatal && !s->allocation_limit &&
        (s->event_mode ? s->legacy_output_count : s->output_count) < s->output_limit &&
        s->frames < s->decoded_frame_limit && s->packets < s->video_packet_limit &&
        s->pixels < s->decode_pixel_limit && s->allocated_frames < s->decoded_frame_limit) {
        double covered_max = 0;
        int64_t last_target = targets[target_count - 1].pts;
        int i;
        for (i = 0; i < covered_count; i++)
            if (covered[i] > covered_max) covered_max = covered[i];
        if (s->start + covered_max * (double)s->duration < (double)last_target)
            s->decode_fatal = 1;
    }
    return 0;
}

static int parse_size(const char *text, int64_t *value)
{
    int64_t n = 0;
    const unsigned char *p = (const unsigned char *)text;
    if (!*p) return 0;
    for (; *p; p++) {
        int digit;
        if (*p < '0' || *p > '9') return 0;
        digit = *p - '0';
        /* The parent uses JavaScript safe integers for byte ranges. */
        if (n > (INT64_C(9007199254740991) - digit) / 10) return 0;
        n = n * 10 + digit;
    }
    if (!n) return 0;
    *value = n;
    return 1;
}

static int limit_address_space(void)
{
#ifdef RLIMIT_AS
    struct rlimit limit;
    const rlim_t maximum = (rlim_t)768 * 1024 * 1024;
    if (getrlimit(RLIMIT_AS, &limit) < 0) return -1;
    if (limit.rlim_cur == RLIM_INFINITY || limit.rlim_cur > maximum) {
        limit.rlim_cur = maximum;
        if (setrlimit(RLIMIT_AS, &limit) < 0) return -1;
    }
#endif
    return 0;
}

int main(int argc, char **argv)
{
    RangeInput input = { 0 };
    Sampler sampler = { 0 };
    AVIOContext *io = NULL;
    AVFormatContext *format = NULL;
    uint8_t *io_buffer = NULL;
    const AVCodec *decoder;
    AVDictionary *options = NULL;
    static const int poster_targets[] = { 50, 10, 90, 30, 70 };
    static const int face_batches[] = { 4, 8, 12, 16, 20, 24, 28 };
    int i, rc = 0, ret, adaptive_face, event_mode, face_sampling, target_count, batch_count;

    if ((argc != 3 && argc != 4) || !parse_size(argv[1], &input.size)) return 2;
    if (!strcmp(argv[2], "384")) sampler.output_edge = 384;
    else if (!strcmp(argv[2], "1536")) sampler.output_edge = 1536;
    else return 2;
    adaptive_face = argc == 4 && !strcmp(argv[3], "face-v2");
    event_mode = argc == 4 && !strcmp(argv[3], "face-events-v1");
    sampler.event_mode = event_mode;
    sampler.report_dimensions = getenv("NINEDRIVE_VIDEO_DIMENSIONS") != NULL;
    if (argc == 4 && !adaptive_face && !event_mode) return 2;
    face_sampling = adaptive_face || event_mode;
    target_count = FF_ARRAY_ELEMS(poster_targets);
    batch_count = face_sampling ? FF_ARRAY_ELEMS(face_batches) : 4;
    sampler.output_limit = face_sampling ? MAX_CANDIDATES : 8;
    sampler.decoded_frame_limit = face_sampling ? ADAPTIVE_MAX_DECODED_FRAMES : MAX_DECODED_FRAMES;
    sampler.video_packet_limit = face_sampling ? ADAPTIVE_MAX_VIDEO_PACKETS : MAX_VIDEO_PACKETS;
    sampler.demux_packet_limit = face_sampling ? ADAPTIVE_MAX_DEMUX_PACKETS : MAX_DEMUX_PACKETS;
    sampler.decode_pixel_limit = face_sampling ? ADAPTIVE_MAX_DECODE_PIXELS : MAX_DECODE_PIXELS;
    sampler.external_pixel_limit = sampler.decode_pixel_limit - MAX_FRAME_PIXELS;
    sampler.input = &input;
    signal(SIGPIPE, SIG_IGN);
    if (event_mode) {
        if (write_all(EVENT_PROTOCOL_VERSION, sizeof(EVENT_PROTOCOL_VERSION) - 1) < 0)
            return 1;
        sampler.observation_quota = MAX_EVENT_OBSERVATIONS;
        sampler.decisive_quota = MAX_EVENT_OBSERVATIONS / 4;
        sampler.observation_used = 0;
        sampler.decisive_used = 0;
        sampler.region_id = 0;
        sampler.region_has_observation = 0;
    }
    av_log_set_level(AV_LOG_QUIET);
    av_max_alloc(64U * 1024 * 1024);
    if (limit_address_space() < 0) return 1;

    io_buffer = av_malloc(AVIO_BUFFER_SIZE);
    if (!io_buffer) goto done;
    io = avio_alloc_context(io_buffer, AVIO_BUFFER_SIZE, 0, &input, range_read, NULL, range_seek);
    if (!io) goto done;
    io_buffer = NULL; /* owned by io, whose buffer may also be replaced */
    io->seekable = AVIO_SEEKABLE_NORMAL;
    format = avformat_alloc_context();
    if (!format) goto done;
    format->pb = io;
    format->flags |= AVFMT_FLAG_CUSTOM_IO;
    format->io_open = deny_open;
    format->format_whitelist = av_strdup("mov,matroska,webm");
    format->codec_whitelist = av_strdup("h264,hevc,mpeg4,vp8,vp9,av1,mjpeg,libdav1d,libaom-av1,libvpx,libvpx-vp9");
    format->protocol_whitelist = av_strdup("");
    if (!format->format_whitelist || !format->codec_whitelist || !format->protocol_whitelist) goto done;
    format->format_probesize = 64 * 1024;
    format->probesize = RANGE_SIZE;
    format->max_analyze_duration = AV_TIME_BASE;
    format->max_probe_packets = 32;
    format->max_streams = MAX_STREAMS;
    format->max_index_size = 2 * 1024 * 1024;
    format->skip_estimate_duration_from_pts = 1;
    av_dict_set(&options, "enable_drefs", "0", 0);
    av_dict_set(&options, "use_absolute_path", "0", 0);
    ret = avformat_open_input(&format, NULL, NULL, &options);
    av_dict_free(&options);
    if (ret < 0) goto done;
    sampler.format = format;
    sampler.stream_index = choose_stream(format);
    if (sampler.stream_index < 0) goto done;
    sampler.stream = format->streams[sampler.stream_index];
    for (i = 0; i < (int)format->nb_streams; i++)
        if (i != sampler.stream_index) format->streams[i]->discard = AVDISCARD_ALL;
    decoder = decoder_for_stream(sampler.stream);
    if (!decoder) goto done;
    sampler.external_decoder = !strncmp(decoder->name, "lib", 3);
    /* libvpx decodes the WebM alpha side stream in a second decoder. */
    sampler.packet_factor = (!strcmp(decoder->name, "libvpx") ||
                             !strcmp(decoder->name, "libvpx-vp9")) ? 2 : 1;
    if (valid_dimensions(sampler.stream->codecpar->width, sampler.stream->codecpar->height)) {
        sampler.external_width = sampler.stream->codecpar->width;
        sampler.external_height = sampler.stream->codecpar->height;
    }
    sampler.codec = avcodec_alloc_context3(decoder);
    sampler.packet = av_packet_alloc();
    sampler.frame = av_frame_alloc();
    if (!sampler.codec || !sampler.packet || !sampler.frame) goto done;
    if (avcodec_parameters_to_context(sampler.codec, sampler.stream->codecpar) < 0) goto done;
    sampler.codec->thread_count = 1;
    sampler.codec->thread_type = 0;
    sampler.codec->max_pixels = MAX_FRAME_PIXELS;
    sampler.codec->opaque = &sampler;
    sampler.codec->get_buffer2 = bounded_get_buffer;
    if (avcodec_open2(sampler.codec, decoder, NULL) < 0) goto done;
    sampler.seek_key_pos = -1;
    sampler.last_frame_pts = AV_NOPTS_VALUE;
    sampler.duration = scaled_duration(format, sampler.stream);
    sampler.duration_from_container = sampler.stream->duration == AV_NOPTS_VALUE ||
                                      sampler.stream->duration <= 0;
    sampler.infer_start = sampler.stream->start_time == AV_NOPTS_VALUE;
    if (sampler.stream->start_time != AV_NOPTS_VALUE) sampler.start = sampler.stream->start_time;
    else if (format->start_time != AV_NOPTS_VALUE && sampler.stream->time_base.num > 0 &&
             sampler.stream->time_base.den > 0)
        sampler.start = av_rescale_q(format->start_time, AV_TIME_BASE_Q, sampler.stream->time_base);

    /* Always retain an accessible opening before attempting random seeks. */
    if (sample(&sampler, 0, 0, 1) < 0) { rc = 1; goto done; }
    if (event_mode) (void)short_video_flag(&sampler);
    if (event_mode && sampler.duration > 0 &&
        sampler.start <= INT64_MAX - sampler.duration && sampler.short_video) {
        if (sample_event_short(&sampler, &input) < 0) { rc = 1; goto done; }
    } else if (face_sampling && sampler.duration > 0 &&
               sampler.start <= INT64_MAX - sampler.duration) {
        sampler.seek_key_pos = sampler.last_frame_pts == AV_NOPTS_VALUE
            ? -1 : sync_position(sampler.stream, sampler.last_frame_pts);
        if (sample_adaptive(&sampler) < 0) { rc = 1; goto done; }
    } else if (sampler.duration > 0 && sampler.start <= INT64_MAX - sampler.duration) {
        for (i = 0; i < target_count; i++) {
            int64_t target = sampler.start + av_rescale(sampler.duration, poster_targets[i], 100);
            int64_t key_pos = sync_position(sampler.stream, target);
            int limit = target_frame_limit(&sampler, target_count - i);
            if (sampler.decode_fatal || sampler.allocation_limit || sampler.frames >= sampler.decoded_frame_limit || sampler.packets >= sampler.video_packet_limit ||
                sampler.pixels >= sampler.decode_pixel_limit) break;
            if (key_pos >= 0 && key_pos == sampler.seek_key_pos &&
                sampler.last_frame_pts == target && sampler.frame->data[0]) {
                /* The previous bounded decode already reached this target. */
                if (emit_frame(&sampler, sampler.frame, target) < 0) { rc = 1; goto done; }
                continue;
            }
            if (key_pos < 0 || key_pos != sampler.seek_key_pos || sampler.key_packets > 1 ||
                sampler.draining || sampler.last_frame_pts == AV_NOPTS_VALUE ||
                sampler.last_frame_pts >= target) {
                /* The demuxer selects and validates its preceding sync point. */
                if (av_seek_frame(format, sampler.stream_index, target, AVSEEK_FLAG_BACKWARD) < 0)
                    continue;
                avcodec_flush_buffers(sampler.codec);
                sampler.draining = 0;
                sampler.key_packets = 0;
                sampler.last_frame_pts = AV_NOPTS_VALUE;
                /* Matroska may load its cues lazily on the first seek. */
                sampler.seek_key_pos = sync_position(sampler.stream, target);
            }
            if (sample(&sampler, target, 1, limit) < 0) { rc = 1; goto done; }
        }
    } else {
        /* Unknown duration: short early batches, then wider forward-only
           coverage. Frame, packet and pixel budgets still apply to all batches. */
        for (i = 0; i < batch_count; i++) {
            if (sample(&sampler, 0, 0, face_sampling ? face_batches[i] : 12) < 0) {
                rc = 1;
                goto done;
            }
            if (sampler.decode_fatal || sampler.allocation_limit || sampler.frames >= sampler.decoded_frame_limit || sampler.packets >= sampler.video_packet_limit ||
                sampler.pixels >= sampler.decode_pixel_limit) break;
        }
    }
done:
    if (input.output_closed || sampler.decode_fatal) rc = 1;
    av_dict_free(&options);
    av_frame_free(&sampler.frame);
    av_packet_free(&sampler.packet);
    avcodec_free_context(&sampler.codec);
    if (format) avformat_close_input(&format);
    if (io) {
        av_freep(&io->buffer);
        avio_context_free(&io);
    }
    av_free(io_buffer);
    for (i = 0; i < input.count; i++) av_free(input.windows[i].bytes);
    return rc;
}
