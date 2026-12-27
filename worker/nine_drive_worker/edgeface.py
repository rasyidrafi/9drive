"""YuNet + EdgeFace-S GAMMA intra-video adapter (not identity matching)."""

import math

KEY = ('face.analysis', 'nine-drive/yunet-edgeface-s-gamma', 'yunet23mar-edgeface-s-gamma-v1')
ADAPTER = 'yunet-edgeface-s-gamma-v1'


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


def link_frames(previous, current):
    # Heuristic gates: never break a plausible tie using geometry, detector
    # score, or iteration order.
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
