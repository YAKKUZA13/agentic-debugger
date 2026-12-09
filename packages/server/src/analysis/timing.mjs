export function transformClock(evidence, from, to) {
  const left = evidence.clocks.find(clock => clock.clockId === from);
  const right = evidence.clocks.find(clock => clock.clockId === to);
  if (!left || !right) return undefined;
  if (from === to) return { offsetMs: 0, uncertaintyMs: 0 };
  if (left.status !== 'verified' || right.status !== 'verified') return undefined;
  if (left.referenceClockId === to) return { offsetMs: left.offsetMs, uncertaintyMs: left.uncertaintyMs };
  if (right.referenceClockId === from) return { offsetMs: -right.offsetMs, uncertaintyMs: right.uncertaintyMs };
  if (left.referenceClockId && left.referenceClockId === right.referenceClockId) {
    return { offsetMs: left.offsetMs - right.offsetMs, uncertaintyMs: left.uncertaintyMs + right.uncertaintyMs };
  }
  return undefined;
}

export function intervalUnionMs(intervals) {
  const ordered = intervals.filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort(([aStart, aEnd], [bStart, bEnd]) => aStart - bStart || aEnd - bEnd);
  let total = 0;
  let end = -Infinity;
  for (const [start, stop] of ordered) {
    total += Math.max(0, stop - Math.max(start, end));
    end = Math.max(end, stop);
  }
  return total;
}
