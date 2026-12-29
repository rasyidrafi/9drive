"""Bounded intra-video association, not cross-file identity matching."""

import math

from .edgeface import (
    ADAPTER as EDGEFACE_ADAPTER,
    KEY as EDGEFACE_KEY,
    link_frames,
)

QUALITY_FIELDS = ('size', 'sharpness', 'exposure', 'pose', 'visibility')
MAX_FRAME_CANDIDATES = 64
FRAME_LINKERS = {
    (EDGEFACE_KEY, EDGEFACE_ADAPTER): link_frames,
}


def _rank(face):
    quality = [face['quality'][key] for key in QUALITY_FIELDS]
    return (math.fsum(quality), face['score'], -face['frameIndex'])


def aggregate_faces(results, profile):
    # External profiles only emit single-observation tracks. Do not borrow
    # the EdgeFace adapter's model-specific association rules.
    linker = FRAME_LINKERS.get((profile.key, profile.adapter))
    tracks, previous = [], []
    for index, result in enumerate(results):
        current = [{**face, 'frameIndex': index} for face in result['faces']]
        links = linker(previous, current) if linker else {}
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
    for face, track in representatives[:profile.max_faces]:
        if len(track) > 1:
            face = {**face, 'observations': [
                {key: item[key] for key in ('frameIndex', 'box', 'score')} for item in track
            ]}
        faces.append(face)
    return {'faces': faces}
