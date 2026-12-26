"""Combine validated single-image predictions into one bounded wire result."""

import math

from . import PluginError


def _unit(vector):
    norm = math.hypot(*vector)
    if not math.isfinite(norm) or norm < 1e-12:
        raise PluginError('INFERENCE_FAILED')
    return [x / norm for x in vector]


def _embedding(results):
    vectors = [_unit(result['vector']) for result in results]
    if len({len(v) for v in vectors}) != 1:
        raise PluginError('INFERENCE_FAILED')
    return {'vector': _unit([math.fsum(column) / len(vectors) for column in zip(*vectors)])}


def _rank(nodes):
    # Third-party plugins only expose selected labels. Missing scores are unknown.
    scores = {}
    for node in nodes:
        scores.setdefault(node['label'], []).append(node['score'])
    ranked = []
    for label, values in scores.items():
        best = sorted(values, reverse=True)[:2]
        ranked.append({'label': label, 'score': sum(best) / len(best)})
    return sorted(ranked, key=lambda node: -node['score'])


def _classification(results, doc):
    roots = [node for result in results for node in result['labels']]
    doc = doc or {}
    catalogue = {node['label']: node for node in doc.get('roots', [])}
    concrete = [node for node in roots if not catalogue.get(node['label'], {}).get('terminal')]
    remaining = doc.get('maxNodesPerImage', 64)
    labels = []
    for root in _rank(concrete or roots)[:doc.get('maxRoots', 12)]:
        label = root['label']
        if remaining < 1 + int(catalogue.get(label, {}).get('requiresChild', False)):
            continue
        children = _rank(child for node in roots if node['label'] == label
                         for child in node.get('children', []))
        children = children[:min(remaining - 1, doc.get('maxChildrenPerRoot', 4))]
        if children:
            root['children'] = children
        remaining -= 1 + len(children)
        labels.append(root)
    return {'taxonomyVersion': results[0]['taxonomyVersion'], 'labels': labels}


def _ocr(results):
    lines, seen, size = [], set(), 0
    for index, result in enumerate(results):
        source = result.get('lines')
        if source is None:
            source = [{'text': text} for text in result['text'].splitlines()]
        for line in source:
            key = ' '.join(line['text'].split())
            if not key or key in seen:
                continue
            size += len(line['text'].encode('utf-16-le')) // 2 + bool(lines)
            if size > 8192 or len(lines) == 256:
                break
            seen.add(key)
            lines.append({**line, 'frameIndex': index})
    result = {'text': '\n'.join(line['text'] for line in lines)}
    if lines and all('box' in line for line in lines):
        result['lines'] = lines
    return result


def _iou(a, b):
    def area(box):
        return (box[2] - box[0]) * (box[3] - box[1])
    overlap = math.prod(max(0, min(a[i+2], b[i+2]) - max(a[i], b[i])) for i in (0, 1))
    return overlap / (area(a) + area(b) - overlap) if overlap else 0


def _same(a, b):
    if 'label' in a:
        return a['label'] == b['label'] and _iou(a['box'], b['box']) >= 0.75
    x, y = a['vector'], b['vector']
    return (len(x) == len(y) and _iou(a['box'], b['box']) >= 0.5
            and math.fsum(i*j for i, j in zip(_unit(x), _unit(y))) >= 0.95)


def _regions(results, field):
    candidates = [{**item, 'frameIndex': index} for index, result in enumerate(results)
                  for item in result[field]]
    kept, hits = [], []
    cap = 16 if field == 'faces' else 64
    for item in sorted(candidates, key=lambda item: -item['score']):
        # One observation per frame per group: never collapse co-visible instances.
        index = item['frameIndex']
        for other, used in zip(kept, hits):
            if index in used:
                continue
            try:
                matches = _same(item, other)
            except PluginError:
                # The old selection stopped at the cap; these comparisons are optional.
                if len(kept) < cap:
                    raise
                continue
            if matches:
                used[index] = item
                break
        else:
            if len(kept) < cap:
                kept.append(item)
                hits.append({index: item})
    for item, group in zip(kept, hits):
        if len(group) > 1:
            item['observations'] = [
                {key: group[index][key] for key in ('frameIndex', 'box', 'score')}
                for index in sorted(group)
            ]
    return {field: kept}


def aggregate(results, job):
    if not 1 <= len(results) <= 4:
        raise PluginError('INVALID_INPUT')
    if len(results) == 1:
        result = results[0]
        for field in ('faces', 'objects', 'lines'):
            if field in result:
                return {**result, field: [{**item, 'frameIndex': 0} for item in result[field]]}
        return result
    if job.task == 'image.embedding':
        return _embedding(results)
    if job.task == 'image.classification':
        return _classification(results, job._taxonomy)
    if job.task == 'image.ocr':
        return _ocr(results)
    return _regions(results, 'faces' if job.task == 'face.analysis' else 'objects')
