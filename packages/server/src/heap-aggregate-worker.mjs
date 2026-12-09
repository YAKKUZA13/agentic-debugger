import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { DebuggerError } from './errors.mjs';
import { namedClassRef, scopedClassRef, scopedNodeRef } from './heap-references.mjs';
import { heapAggregateLimits, heapCategories, memoryAnalysisByteLimit } from './memory-contract.mjs';

const unsafe = () => { throw new DebuggerError('UNSAFE_ARTIFACT'); };
const bound = reason => { throw Object.assign(new DebuggerError('LIMIT_EXCEEDED'), { reason }); };
const integer = value => Number.isSafeInteger(value) && value >= 0;
const digest = value => createHash('sha256').update(value).digest('hex');
const fields = (names, required) => {
  if (!Array.isArray(names) || names.length > 32 || new Set(names).size !== names.length ||
      required.some(name => !names.includes(name))) unsafe();
  return Object.fromEntries(required.map(name => [name, names.indexOf(name)]));
};

function readSnapshot(file, rawLimit) {
  const descriptor = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== file.bytes) unsafe();
    if (stat.size > rawLimit) bound('analysis-raw-bytes');
    const data = Buffer.alloc(stat.size);
    for (let offset = 0; offset < data.length;) {
      const length = readSync(descriptor, data, offset, data.length - offset, offset);
      if (!length) unsafe();
      offset += length;
    }
    if (digest(data) !== file.sha256) unsafe();
    return JSON.parse(data.toString('utf8'));
  } finally { closeSync(descriptor); }
}

const categories = new Set(heapCategories);
const safeEdgeTypes = new Set(['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak', 'invisible']);
const namedEdgeTypes = new Set(['context', 'property', 'internal']);
const missing = reason => ({ status: 'unenriched', reason, items: [] });

function nodeGraph({ nodes, edges, strings, nf, ef, ns, es, edgeTypes, binding, edgeStarts, nodeOffset, args, approved }) {
  const subject = nodeOffset / ns;
  const incoming = new Int32Array(nodes.length / ns).fill(-1);
  const links = new Int32Array(edges.length / es);
  const sources = new Int32Array(edges.length / es);
  const nodeRef = index => scopedNodeRef(binding, nodes[index * ns + nf.id]);
  const start = args.page * args.limit;
  const items = [];
  let total = 0;
  function edgeRow(edge, from, to) {
    const type = edgeTypes[edges[edge * es + ef.type]];
    const name = strings[edges[edge * es + ef.name_or_index]];
    return { fromRef: nodeRef(from), toRef: nodeRef(to), edgeType: safeEdgeTypes.has(type) ? type : 'other',
      ...(namedEdgeTypes.has(type) && approved.has(`edge:${name}`) && { name }) };
  }
  for (let from = 0; from < edgeStarts.length - 1; from++) {
    for (let edge = edgeStarts[from]; edge < edgeStarts[from + 1]; edge++) {
      const to = edges[edge * es + ef.to_node] / ns;
      sources[edge] = from;
      links[edge] = incoming[to];
      incoming[to] = edge;
      if (from !== subject && to !== subject) continue;
      if (total >= start && items.length < args.limit) items.push(edgeRow(edge, from, to));
      total++;
    }
  }

  // Follow strong incoming edges toward V8's synthetic root at table index zero.
  const visited = new Map([[subject, { depth: 0 }]]);
  const queue = [subject];
  const visitLimit = 4096;
  for (let index = 0; index < queue.length && !visited.has(0); index++) {
    const to = queue[index];
    const { depth } = visited.get(to);
    if (depth >= 6) continue;
    for (let edge = incoming[to]; edge !== -1 && visited.size < visitLimit; edge = links[edge]) {
      const from = sources[edge];
      if (visited.has(from) || edgeTypes[edges[edge * es + ef.type]] === 'weak') continue;
      visited.set(from, { edge, to, depth: depth + 1 });
      queue.push(from);
    }
  }
  const path = [];
  const foundRoot = visited.has(0) && args.hasSyntheticRoot;
  if (foundRoot) {
    for (let from = 0; from !== subject;) {
      const { edge, to } = visited.get(from);
      path.push(edgeRow(edge, from, to));
      from = to;
    }
  }
  return { items, total, totalKnown: true, page: args.page, limit: args.limit, more: start + items.length < total,
    retainingPath: foundRoot ? { status: 'resolved', method: 'bounded-non-weak-v8-edges', edges: path }
      : { status: 'unenriched', reason: 'root-not-found-within-search-budget', edges: [] } };
}

function scan(file, rawLimit, args, approved) {
  const { snapshot, nodes, edges, strings } = readSnapshot(file, rawLimit) ?? {};
  const meta = snapshot?.meta;
  const nf = fields(meta?.node_fields, ['type', 'name', 'id', 'self_size', 'edge_count']);
  const ef = fields(meta?.edge_fields, ['type', 'name_or_index', 'to_node']);
  const ns = meta.node_fields.length;
  const es = meta.edge_fields.length;
  const types = meta.node_types?.[nf.type];
  const edgeTypes = meta.edge_types?.[ef.type];
  if (!integer(snapshot.node_count) || !snapshot.node_count || !integer(snapshot.edge_count) ||
      !Array.isArray(nodes) || nodes.length !== snapshot.node_count * ns ||
      !Array.isArray(edges) || edges.length !== snapshot.edge_count * es || !Array.isArray(strings) ||
      !Array.isArray(types) || types.length > 64 || !Array.isArray(edgeTypes) || edgeTypes.length > 64) unsafe();
  if (snapshot.node_count > heapAggregateLimits.maxNodes) bound('node-count');
  if (snapshot.edge_count > heapAggregateLimits.maxEdges) bound('edge-count');
  if (strings.length > heapAggregateLimits.maxStrings) bound('string-count');
  const optIn = rawLimit > memoryAnalysisByteLimit;
  let longStringUnits = 0;
  for (const value of strings) {
    if (typeof value !== 'string') unsafe();
    if (value.length <= heapAggregateLimits.maxStringLength) continue;
    if (!optIn || value.length > heapAggregateLimits.maxOptInStringLength) bound('string-length');
    longStringUnits += value.length;
    if (longStringUnits > heapAggregateLimits.maxOptInLongStringUnits) bound('long-string-budget');
  }
  for (let offset = 0; offset < edges.length; offset += es) {
    const typeIndex = edges[offset + ef.type];
    const type = edgeTypes[typeIndex];
    const to = edges[offset + ef.to_node];
    const name = edges[offset + ef.name_or_index];
    if (!integer(typeIndex) || typeof type !== 'string' || !integer(to) || to >= nodes.length || to % ns ||
        !integer(name) || (type !== 'element' && type !== 'hidden' && name >= strings.length)) unsafe();
  }

  const classes = new Map();
  const classesByIndex = new Map();
  const ids = new Set();
  const selected = [];
  const resolveNode = args.mode === 'resolve' && args.referenceKind === 'node';
  const matchNamedRef = args.classRef && (args.mode === 'search' || args.mode === 'resolve');
  const edgeStarts = resolveNode ? new Uint32Array(snapshot.node_count + 1) : undefined;
  let nodeOffset;
  let totalSelfSize = 0;
  let edgeCount = 0;
  for (let offset = 0; offset < nodes.length; offset += ns) {
    const typeIndex = nodes[offset + nf.type];
    const nameIndex = nodes[offset + nf.name];
    const type = types[typeIndex];
    const name = strings[nameIndex];
    const id = nodes[offset + nf.id];
    const selfSize = nodes[offset + nf.self_size];
    const count = nodes[offset + nf.edge_count];
    if (!integer(typeIndex) || !integer(nameIndex) || typeof type !== 'string' || typeof name !== 'string' || !integer(id) || ids.has(id) ||
        !integer(selfSize) || !integer(count)) unsafe();
    ids.add(id);
    if (resolveNode) edgeStarts[offset / ns] = edgeCount;
    edgeCount += count;
    totalSelfSize += selfSize;
    if (!integer(edgeCount) || !integer(totalSelfSize)) unsafe();
    // V8 snapshot names are private. Group by type and exact name, and emit only scoped references.
    const index = nameIndex * types.length + typeIndex;
    let group = classesByIndex.get(index);
    if (!group) {
      const key = JSON.stringify([type, name]);
      let row = classes.get(key);
      if (!row) {
        if (classes.size >= heapAggregateLimits.maxClasses) bound('class-count');
        row = { classId: classes.size, classRef: scopedClassRef(file.binding, key),
          category: categories.has(type) ? type : 'other',
          ...(type === 'object' && approved.has(`class:${name}`) && { name }),
          ...(matchNamedRef && namedClassRef(file.binding, name) === args.classRef && { namedMatch: true }),
          count: 0, selfSize: 0, matched: args.matchClass === undefined || name === args.matchClass };
        classes.set(key, row);
      }
      group = { row, key };
      classesByIndex.set(index, group);
    }
    const { row, key } = group;
    row.count++;
    row.selfSize += selfSize;
    if (args.mode === 'instances' && (row.classId === args.classId || row.classRef === args.classRef)) {
      selected.push({ id, selfSize });
    }
    if (resolveNode && scopedNodeRef(file.binding, id) === args.nodeRef) {
      nodeOffset = offset;
      selected.push({ id, selfSize, classRef: row.classRef, category: row.category, ...(row.name && { name: row.name }) });
    }
    if (args.mode === 'node' && id === args.nodeId) selected.push({ id, selfSize, classRef: row.classRef });
    // Only odd V8 object IDs are eligible. Synthetic/native even IDs do not identify JS objects.
    if (args.mode === 'survivors' && row.matched && type === 'object' && id % 2 === 1) selected.push({ id, selfSize, key });
  }
  if (edgeCount !== snapshot.edge_count) unsafe();
  if (nodeOffset !== undefined) {
    edgeStarts[snapshot.node_count] = edgeCount;
    return { node: selected[0], ...nodeGraph({ nodes, edges, strings, nf, ef, ns, es, edgeTypes, binding: file.binding,
      edgeStarts, nodeOffset, args: { ...args, hasSyntheticRoot: types[nodes[nf.type]] === 'synthetic' }, approved }) };
  }
  return { classes, selected, totals: { objectCount: snapshot.node_count, edgeCount, totalSelfSize } };
}

function analyze({ files, args, rawLimit, sameNamespace, ownerNames = [] }) {
  const approved = new Set(ownerNames);
  const [before, after] = files.map(file => scan(file, rawLimit, args, approved));
  const { mode, page, limit } = args;
  let items;
  let summary;
  if (mode === 'compare') {
    items = [];
    for (const key of new Set([...before.classes.keys(), ...after.classes.keys()])) {
      const left = before.classes.get(key);
      const right = after.classes.get(key);
      if (!(left ?? right).matched) continue;
      const countDelta = (right?.count ?? 0) - (left?.count ?? 0);
      const sizeDelta = (right?.selfSize ?? 0) - (left?.selfSize ?? 0);
      if (!countDelta && !sizeDelta) continue;
      items.push({ countDelta, sizeDelta, ...(left && { baselineClassRef: left.classRef }),
        ...(right && { currentClassRef: right.classRef }) });
    }
    items.sort((a, b) => Math.abs(b.sizeDelta) - Math.abs(a.sizeDelta) || Math.abs(b.countDelta) - Math.abs(a.countDelta) ||
      ((a.currentClassRef ?? a.baselineClassRef) < (b.currentClassRef ?? b.baselineClassRef) ? -1 : 1));
    summary = { comparison: 'aggregate-only', baselineTotals: before.totals, currentTotals: after.totals };
  } else if (mode === 'resolve') {
    if (args.referenceKind === 'node') {
      if (!before.node) return missing('reference-outside-snapshot');
      const { node, ...graph } = before;
      return { status: 'resolved', node: { ...node, nodeRef: args.nodeRef, alias: args.nodeRef }, ...graph };
    }
    const matches = [...before.classes.values()].filter(row => row.classRef === args.classRef || row.namedMatch);
    if (!matches.length) return missing('reference-outside-snapshot');
    if (matches.length > 1) return missing('ambiguous-class-category');
    const { matched, namedMatch, ...row } = matches[0];
    return { status: 'resolved', class: { ...row, alias: row.classRef } };
  } else if (mode === 'search') {
    items = [...before.classes.values()].filter(row => (!args.category || row.category === args.category) &&
      (!args.classRef || row.classRef === args.classRef || row.namedMatch))
      .map(({ matched, namedMatch, ...row }) => ({ ...row, alias: row.classRef }));
    if (args.classRef && !items.length) return missing('reference-or-category-not-found');
    items.sort((a, b) => b.selfSize - a.selfSize || a.classId - b.classId);
    summary = { status: 'resolved' };
  } else if (mode === 'classes') {
    items = [...before.classes.values()].filter(row => row.matched).map(({ matched, ...row }) => row);
    items.sort((a, b) => b.selfSize - a.selfSize || a.classId - b.classId);
    summary = { totals: before.totals };
  } else if (mode === 'node') {
    if (!before.selected.length) throw new DebuggerError('ARTIFACT_NOT_FOUND');
    return { node: before.selected[0] };
  } else if (mode === 'instances') {
    if (![...before.classes.values()].some(row => row.classId === args.classId || row.classRef === args.classRef)) {
      throw new DebuggerError('ARTIFACT_NOT_FOUND');
    }
    items = before.selected.sort((a, b) => a.id - b.id);
  } else {
    if (!sameNamespace) return { status: 'unavailable', reason: 'heap-namespace-mismatch', items: [] };
    const ids = new Map(before.selected.map(row => [row.id, row.key]));
    items = after.selected.filter(row => ids.get(row.id) === row.key)
      .sort((a, b) => a.id - b.id).map(({ id, selfSize }) => ({ id, selfSize }));
    summary = { status: 'complete', observedCount: items.length };
  }
  return { ...summary, page, limit, totalKnown: true, total: items.length,
    more: (page + 1) * limit < items.length, items: items.slice(page * limit, (page + 1) * limit) };
}

try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  process.stdout.write(JSON.stringify({ value: analyze(input) }));
} catch (error) {
  const code = error instanceof DebuggerError ? error.code : 'UNSAFE_ARTIFACT';
  process.stdout.write(JSON.stringify({ code, reason: error.reason }));
}
