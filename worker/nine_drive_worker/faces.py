"""Bounded intra-video association, not cross-file identity matching."""

import math

MODEL_ID = 'nine-drive/yunet-edgeface-s-gamma'
MODEL_REVISION = 'yunet23mar-edgeface-s-gamma-v1'
VECTOR_DIMENSION = 512
UNIT_NORM_TOLERANCE = 0.001
QUALITY_FIELDS = ('size', 'sharpness', 'exposure', 'pose', 'visibility')
MAX_FRAME_CANDIDATES = 64
MAX_FACES = 16


def _rank(face):
    quality = [face['quality'][key] for key in QUALITY_FIELDS]
    return (math.fsum(quality), face['score'], -face['frameIndex'])


def _nearby(a, b):
    def geometry(box):
        return ((box[0] + box[2]) / 2, (box[1] + box[3]) / 2,
                box[2] - box[0], box[3] - box[1])

    ax, ay, aw, ah = geometry(a['box'])
    bx, by, bw, bh = geometry(b['box'])
    if max(aw, bw) > 2 * min(aw, bw) or max(ah, bh) > 2 * min(ah, bh):
        return False
    return math.hypot(ax - bx, ay - by) <= min(0.35, max(0.12, 2 * max(aw, ah, bw, bh)))


def _similarity(a, b):
    x, y = a['vector'], b['vector']
    return math.fsum(i * j for i, j in zip(x, y)) / (math.hypot(*x) * math.hypot(*y))


def _links(previous, current):
    # Heuristic candidate gates, not calibrated identity thresholds. Never
    # break a plausible tie with distance, detector score, or iteration order.
    outgoing = [[] for _ in previous]
    incoming = [[] for _ in current]
    for i, track in enumerate(previous):
        for j, face in enumerate(current):
            if _nearby(track[-1], face) and _similarity(track[-1], face) >= 0.80:
                outgoing[i].append(j)
                incoming[j].append(i)
    return {j: previous[i] for j, matches in enumerate(incoming) if len(matches) == 1
            for i in matches if len(outgoing[i]) == 1
            and all(_similarity(face, current[j]) >= 0.88 for face in previous[i])}


def aggregate_faces(results):
    tracks, previous = [], []
    for index, result in enumerate(results):
        current = [{**face, 'frameIndex': index} for face in result['faces']]
        links = _links(previous, current)
        previous = []
        for j, face in enumerate(current):
            track = links.get(j)
            if track is None:
                track = []
                tracks.append(track)
            track.append(face)
            previous.append(track)

    representatives = [(max(track, key=_rank), track) for track in tracks]
    representatives.sort(key=lambda pair: _rank(pair[0]), reverse=True)
    faces = []
    for face, track in representatives[:MAX_FACES]:
        if len(track) > 1:
            face = {**face, 'observations': [
                {key: item[key] for key in ('frameIndex', 'box', 'score')} for item in track
            ]}
        faces.append(face)
    return {'faces': faces}
