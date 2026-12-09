import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const directory = process.argv[2] ?? 'artifacts/ad-01';
const [capture, trace] = await Promise.all([
  readFile(join(directory, 'observations.json'), 'utf8').then(JSON.parse),
  readFile(join(directory, 'chrome-trace.json.gz')).then(bytes => JSON.parse(gunzipSync(bytes))),
]);
const rows = new Map();
for (const row of trace.traceEvents) {
  if (!rows.has(row.name)) rows.set(row.name, []);
  rows.get(row.name).push(row);
}
const named = name => rows.get(name) ?? [];
const onTrack = (a, b) => a.pid === b.pid && a.tid === b.tid;
const unique = (entries, label) => {
  assert.ok(entries.length <= 1, `Ambiguous trace or API match: ${label}`);
  return entries[0] ?? null;
};
const required = (entries, label) => {
  const entry = unique(entries, label);
  assert.ok(entry, `Missing trace or API anchor: ${label}`);
  return entry;
};

function spans(name) {
  const pending = new Map();
  const intervals = [];
  for (const event of named(name).filter(row => row.ph === 'b' || row.ph === 'e').sort((a, b) => a.ts - b.ts)) {
    const key = JSON.stringify([event.pid, event.tid, event.id2 ?? event.id]);
    if (!pending.has(key)) pending.set(key, []);
    const stack = pending.get(key);
    if (event.ph === 'b') stack.push(event);
    else if (stack.length) {
      const start = stack.pop();
      intervals.push({ ...start, end: event.ts, dur: event.ts - start.ts });
    }
  }
  return intervals;
}

const frames = spans('AnimationFrame');
const renderSpans = spans('AnimationFrame::Render');
const clicks = spans('EventTiming');
const tasks = named('RunTask').filter(row => row.ph === 'X');
const presentation = named('AnimationFrame::Presentation');
const documents = new Map(capture.documents.map(document => [document.trial, document]));

function compareCase({ id, scenario, trial }) {
  const { observations: api } = documents.get(trial);
  const isClick = scenario.startsWith('click-');
  const parts = isClick ? ['handler'] : scenario === 'split-frame' ? ['task', 'raf'] : ['task'];
  const mark = (name, phase) => required(named(name).filter(row => row.cat === 'blink.user_timing' && row.ph === phase), name);
  const firstMark = mark(`${id}:${parts[0]}:start`, 'I');
  const navigationId = firstMark.args.data.navigationId;
  const navigation = required(named('navigationStart').filter(row =>
    onTrack(row, firstMark) && row.args.data.navigationId === navigationId), id);
  required(named('thread_name').filter(row => onTrack(row, firstMark) && row.args.name === 'CrRendererMain'), id);
  const relative = timestamp => (timestamp - navigation.ts) / 1000;
  const locates = (entry, point) => entry.startTime <= point && point <= entry.startTime + entry.duration;
  const contains = (interval, point) => interval.ts <= point && point <= interval.ts + interval.dur;
  const work = parts.map(part => {
    const label = `${id}:${part}`;
    const start = mark(`${label}:start`, 'I');
    const end = mark(`${label}:end`, 'I');
    const midpoint = (start.args.data.callTime + end.args.data.callTime) / 2;
    const measure = required(spans(label).filter(row => onTrack(row, start)), label);
    const task = required(tasks.filter(row => onTrack(row, start) && contains(row, midpoint)), label);
    const longTask = unique(api.longtask.filter(entry => locates(entry, relative(midpoint))), label);
    return {
      part, midpoint, taskStart: relative(task.ts), taskDuration: task.dur / 1000, longTask,
      traceUserTiming: { startMark: relative(start.ts), endMark: relative(end.ts),
        measureStart: relative(measure.ts), measureDuration: measure.dur / 1000 },
      userTiming: {
        startMark: required(api.mark.filter(entry => entry.name === start.name), start.name).startTime,
        endMark: required(api.mark.filter(entry => entry.name === end.name), end.name).startTime,
        measureStart: required(api.measure.filter(entry => entry.name === label), label).startTime,
        measureDuration: required(api.measure.filter(entry => entry.name === label), label).duration,
      },
    };
  });
  const frame = unique(frames.filter(row => onTrack(row, firstMark) &&
    work.every(({ midpoint }) => contains(row, midpoint))), id);
  const loaf = unique(api.loaf.filter(entry =>
    work.every(({ midpoint }) => locates(entry, relative(midpoint)))), id);
  let traceFrame = null;
  if (frame) {
    const render = unique(renderSpans.filter(row => onTrack(row, frame) && row.ts >= frame.ts && row.end === frame.end), id);
    const display = unique(presentation.filter(row => onTrack(row, frame) && row.args.id === frame.args.id), id);
    traceFrame = {
      startTime: relative(frame.ts), duration: frame.dur / 1000,
      renderStart: render ? relative(render.ts) : 0,
      presentationTime: display ? relative(display.ts) : null,
      blockingDurationInteger: frame.args.animation_frame_timing_info.blocking_duration_ms,
    };
  }
  let event = null;
  if (isClick) {
    const dispatch = required(named('EventDispatch').filter(row =>
      onTrack(row, firstMark) && row.args.data.type === 'click' && contains(row, work[0].midpoint)), id);
    const traceEvent = required(clicks.filter(row => onTrack(row, dispatch) &&
      row.args.data.type === 'click' && row.ts <= dispatch.ts && row.end >= dispatch.ts + dispatch.dur), id);
    const data = traceEvent.args.data;
    const apiClick = source => unique(api[source].filter(entry => entry.name === 'click' &&
      Math.abs(entry.startTime - data.timeStamp) <= 1), id);
    event = {
      trace: { startTime: data.timeStamp, duration: traceEvent.dur / 1000, processingStart: data.processingStart,
        processingEnd: data.processingEnd, interactionId: data.interactionId, dispatchDuration: dispatch.dur / 1000 },
      event16: apiClick('event16'), eventDefault: apiClick('eventDefault'),
      firstInput: scenario === 'click-fast' ? unique(api['first-input'].filter(entry =>
        Math.abs(entry.startTime - data.timeStamp) <= 1), id) : null,
    };
  }
  return { id, scenario, trial, work, traceFrame, loaf, event };
}

const cases = capture.cases.map(compareCase);
await writeFile(join(directory, 'comparison.json'), JSON.stringify({ browser: capture.browser, cases }, null, 2));
console.table([...new Set(cases.map(item => item.scenario))].map(scenario => {
  const group = cases.filter(item => item.scenario === scenario);
  return {
    scenario, trials: group.length, tracedClicks: group.filter(item => item.event).length,
    event16: group.filter(item => item.event?.event16).length,
    eventDefault: group.filter(item => item.event?.eventDefault).length,
    firstInput: group.filter(item => item.event?.firstInput).length,
    traceTasks50: group.flatMap(item => item.work).filter(work => work.taskDuration >= 50).length,
    longTasks: group.flatMap(item => item.work).filter(work => work.longTask).length,
    traceFrames50: group.filter(item => item.traceFrame?.duration >= 50).length,
    loaf: group.filter(item => item.loaf).length,
  };
}));
