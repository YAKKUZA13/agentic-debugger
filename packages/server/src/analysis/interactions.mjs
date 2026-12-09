import { canonicalJson, codepointCompare } from '../evidence/index.mjs';

function measuredMetric(item, metric) {
  const value = item.metrics[metric];
  return value?.status === 'measured' && value.unit === 'ms' && value.value >= 0 ? value : undefined;
}

export function groupInteractions(items) {
  const groups = new Map();
  for (const observation of items) {
    const { documentId, targetId, clockId } = observation.context;
    const id = observation.data?.interactionId;
    const key = id && documentId ? canonicalJson([targetId, documentId, clockId, id]) : observation.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(observation);
  }
  const measuredWork = item => (measuredMetric(item, 'inputDelay')?.value ?? -1) + (measuredMetric(item, 'processing')?.value ?? -1);
  return [...groups.values()].map(group => {
    group.sort((a, b) => (measuredMetric(b, 'duration')?.value ?? -1) -
      (measuredMetric(a, 'duration')?.value ?? -1) || measuredWork(b) - measuredWork(a) || codepointCompare(a.id, b.id));
    return { representative: group[0], members: group };
  }).sort((a, b) => (measuredMetric(b.representative, 'duration')?.value ?? -1) -
    (measuredMetric(a.representative, 'duration')?.value ?? -1) || codepointCompare(a.representative.id, b.representative.id));
}
