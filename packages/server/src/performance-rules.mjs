import ts from 'typescript';

const webglContexts = new Set(['webgl', 'webgl2', 'experimental-webgl']);
const layoutProperties = new Set(['offsetWidth', 'offsetHeight', 'offsetTop', 'offsetLeft', 'clientWidth', 'clientHeight', 'scrollWidth', 'scrollHeight']);
const layoutMethods = new Set(['getBoundingClientRect', 'getClientRects']);
const classWrites = new Set(['add', 'remove', 'replace', 'toggle']);
const glResources = new Set(['Buffer', 'Framebuffer', 'Program', 'Query', 'Renderbuffer', 'Sampler', 'Shader', 'Texture', 'TransformFeedback', 'VertexArray']);
const matrixModules = new Set(['mat2', 'mat2d', 'mat3', 'mat4']);
const matrixMethods = new Set(['add', 'subtract', 'multiply', 'mul', 'transpose', 'invert']);
const bufferWidths = new Map(Object.entries({ ArrayBuffer: 1, Uint8Array: 1, Uint8ClampedArray: 1, Int8Array: 1,
  Uint16Array: 2, Int16Array: 2, Float16Array: 2, Uint32Array: 4, Int32Array: 4, Float32Array: 4, Float64Array: 8,
  BigInt64Array: 8, BigUint64Array: 8 }));

function member(node) {
  if (node && ts.isPropertyAccessExpression(node) && !(node.flags & ts.NodeFlags.OptionalChain)) return node;
}

function method(node) {
  return node && ts.isCallExpression(node) && !(node.flags & ts.NodeFlags.OptionalChain) ? member(node.expression) : undefined;
}

function literal(node) { return node && ts.isStringLiteralLike(node) ? node.text : undefined; }
function identifier(node) { return node && ts.isIdentifier(node) ? node.text : undefined; }
function constructorCall(node) { return node && ts.isNewExpression(node) ? node : undefined; }

function loopBody(node) {
  let child = node;
  for (let parent = node.parent; parent && !ts.isFunctionLike(parent); child = parent, parent = parent.parent) {
    if (ts.isIterationStatement(parent, false) && parent.statement === child) return true;
  }
  return false;
}

function captureOption(node) {
  if (!node || node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (!ts.isObjectLiteralExpression(node)) return undefined;
  let capture = false;
  const seen = new Set();
  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property)) return undefined;
    const key = identifier(property.name) ?? literal(property.name);
    if (!key || seen.has(key) || !['capture', 'once', 'passive'].includes(key)) return undefined;
    seen.add(key);
    const value = property.initializer.kind;
    if (value !== ts.SyntaxKind.TrueKeyword && value !== ts.SyntaxKind.FalseKeyword) return undefined;
    if (key === 'once' && value === ts.SyntaxKind.TrueKeyword) return undefined;
    if (key === 'capture') capture = value === ts.SyntaxKind.TrueKeyword;
  }
  return capture;
}

export function performanceRules(source, checker) {
  const findings = [];
  const functions = [];
  const renderCallbacks = new Set();
  const renderAllocations = [];
  const cacheWrites = [];
  const boundedCaches = new Set();
  const listeners = [];
  const listenerRemovals = new Map();
  const resources = [];
  const resourceDeletes = new Map();
  const layoutReads = [];
  const priorStatements = new Map();
  const symbol = node => identifier(node) ? checker.getSymbolAtLocation(node) : undefined;
  const global = (node, name) => identifier(node) === name && !symbol(node)?.declarations?.length;
  const report = (rule, node, functionIndex) => findings.push({ rule, node, functionIndex });

  function constDeclaration(node) {
    const declaration = symbol(node)?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) &&
        (declaration.parent.flags & ts.NodeFlags.Const) && declaration.getSourceFile() === source) return declaration;
  }

  function constInitializer(node) { return constDeclaration(node)?.initializer; }
  function stableReceiver(node) { return constDeclaration(node) ? symbol(node) : undefined; }

  function webglOrigin(node) { return method(node)?.name.text === 'getContext' && webglContexts.has(literal(node.arguments[0])); }
  function webglReceiver(node) {
    const binding = constInitializer(node);
    return webglOrigin(binding) ? symbol(node) : webglOrigin(constInitializer(binding)) ? symbol(binding) : undefined;
  }

  function stableCallback(node) {
    if (node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node))) return node;
    const declared = symbol(node)?.valueDeclaration;
    const target = declared && ts.isFunctionDeclaration(declared) ? declared : constInitializer(node);
    if (target && target.getSourceFile() === source && ts.isFunctionLike(target) && target.body) return target;
  }

  function moduleCache(node) {
    const binding = constDeclaration(node);
    const allocation = constructorCall(binding?.initializer);
    if (allocation && global(allocation.expression, 'Map') && binding.parent.parent.parent === source &&
        !binding.parent.parent.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) &&
        source.externalModuleIndicator && source.externalModuleIndicator !== true) return symbol(node);
  }

  function layoutWrite(node) {
    const access = method(node);
    if (access && classWrites.has(access.name.text) && member(access.expression)?.name.text === 'classList') {
      return stableReceiver(access.expression.expression);
    }
    if (!node || !ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return undefined;
    const left = member(node.left);
    if (!left) return undefined;
    if (left.name.text === 'className') return stableReceiver(left.expression);
    if (member(left.expression)?.name.text === 'style') return stableReceiver(left.expression.expression);
  }

  function checkLayout(read, receiver, functionIndex) {
    if (!receiver) return;
    // Only the first evaluation of a standalone statement, initializer, or return is in scope.
    const expression = ts.isCallExpression(read.parent) && read.parent.expression === read ? read.parent : read;
    let statement = expression.parent;
    if (ts.isVariableDeclaration(statement) && statement.initializer === expression &&
        statement.parent.declarations.length === 1 && ts.isVariableStatement(statement.parent.parent)) statement = statement.parent.parent;
    else if (!(ts.isExpressionStatement(statement) || ts.isReturnStatement(statement)) || statement.expression !== expression) return;
    layoutReads.push({ read, receiver, statement, functionIndex });
  }

  function matrixSignature(call) {
    const access = method(call);
    const owner = access && symbol(access.expression);
    const binding = owner?.declarations?.[0];
    if (!binding || !ts.isImportSpecifier(binding) || !matrixModules.has((binding.propertyName ?? binding.name).text) ||
        literal(binding.parent.parent.parent.moduleSpecifier) !== 'gl-matrix' || !matrixMethods.has(access.name.text) ||
        call.arguments.length !== (['transpose', 'invert'].includes(access.name.text) ? 2 : 3)) return undefined;
    const args = call.arguments.map(stableReceiver);
    if (args.some(arg => !arg) || args.slice(1).includes(args[0])) return undefined;
    return [owner, access.name.text, ...args];
  }

  function addToSet(map, key, value) {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(value);
  }

  function checkListener(node, access, functionIndex) {
    const receiver = stableReceiver(access.expression);
    const type = literal(node.arguments[0]);
    const callback = identifier(node.arguments[1]) && stableCallback(node.arguments[1]);
    const capture = captureOption(node.arguments[2]);
    if (!receiver || !type || !callback || capture === undefined || node.arguments.length > 3) return;
    const key = JSON.stringify([type, callback.pos, capture]);
    if (access.name.text === 'removeEventListener') addToSet(listenerRemovals, receiver, key);
    else listeners.push({ receiver, key, node, functionIndex });
  }

  function checkResource(node, access, context, functionIndex) {
    const name = access.name.text;
    const kind = name.slice(6);
    if (!glResources.has(kind)) return;
    if (name.startsWith('create') && ts.isVariableDeclaration(node.parent) && constInitializer(node.parent.name) === node) {
      resources.push({ resource: symbol(node.parent.name), context, kind, node, functionIndex });
    }
    if (name.startsWith('delete') && stableReceiver(node.arguments[0])) {
      let kinds = resourceDeletes.get(context);
      if (!kinds) resourceDeletes.set(context, kinds = new Map());
      addToSet(kinds, kind, symbol(node.arguments[0]));
    }
  }

  function largeAllocation(node) {
    const allocation = constructorCall(node);
    if (!allocation) return false;
    const { expression, arguments: args } = allocation;
    const width = bufferWidths.get(identifier(expression));
    const length = args?.length === 1 && ts.isNumericLiteral(args[0]) ? Number(args[0].text) : 0;
    return Boolean(width && global(expression, identifier(expression)) && Number.isSafeInteger(length) && length * width >= 64 * 1024);
  }

  function largeWorkerPayload(node) {
    const payload = constInitializer(node) ?? node;
    return largeAllocation(payload) || Boolean(payload && ts.isObjectLiteralExpression(payload) && payload.properties.some(property => {
      if (ts.isShorthandPropertyAssignment(property)) {
        const declaration = checker.getShorthandAssignmentValueSymbol(property)?.valueDeclaration;
        return declaration && ts.isVariableDeclaration(declaration) && (declaration.parent.flags & ts.NodeFlags.Const) &&
          declaration.getSourceFile() === source && largeAllocation(declaration.initializer);
      }
      return ts.isPropertyAssignment(property) && largeAllocation(constInitializer(property.initializer) ?? property.initializer);
    }));
  }

  function checkCall(node, functionIndex) {
    if (global(node.expression, 'requestAnimationFrame') ||
        (global(method(node)?.expression, 'window') && method(node)?.name.text === 'requestAnimationFrame')) {
      const callback = stableCallback(node.arguments[0]);
      if (callback) renderCallbacks.add(callback);
    }
    const access = method(node);
    if (!access) return;
    const name = access.name.text;
    const context = webglReceiver(access.expression);
    if (context && name === 'readPixels') report('webgl-sync-readback', node, functionIndex);
    if (context && (name.startsWith('create') || name.startsWith('delete'))) checkResource(node, access, context, functionIndex);
    const cache = moduleCache(access.expression);
    if (cache && ['clear', 'delete'].includes(name)) boundedCaches.add(cache);
    if (cache && name === 'set' && node.arguments.length === 2 && functionIndex !== undefined &&
        ts.isIdentifier(node.arguments[0]) && !constDeclaration(node.arguments[0])) cacheWrites.push({ cache, node, functionIndex });
    if (name === 'addEventListener' || name === 'removeEventListener') checkListener(node, access, functionIndex);
    if (name === 'postMessage') {
      const worker = constructorCall(constInitializer(access.expression));
      const transfer = node.arguments[1];
      if (worker && global(worker.expression, 'Worker') && node.arguments.length <= 2 &&
          (!transfer || ts.isArrayLiteralExpression(transfer) && !transfer.elements.length) && largeWorkerPayload(node.arguments[0])) {
        report('worker-message-copy', node, functionIndex);
      }
    }
  }

  function visit(node, functionIndex) {
    if (ts.isFunctionLike(node) && node.body) {
      functionIndex = functions.length;
      functions.push(node);
    }
    if (ts.isNewExpression(node) || ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node)) {
      if (ts.isNewExpression(node) && loopBody(node)) report('allocation-in-loop', node, functionIndex);
      if (functionIndex !== undefined) renderAllocations.push({ node, functionIndex });
    }
    if (ts.isCallExpression(node)) checkCall(node, functionIndex);
    if (member(node)) {
      const name = node.name.text;
      const cache = name === 'size' && moduleCache(node.expression);
      if (cache) boundedCaches.add(cache);
      if (layoutProperties.has(name) || layoutMethods.has(name) && method(node.parent) === node) {
        checkLayout(node, stableReceiver(node.expression), functionIndex);
      }
    }
    const statements = node.statements;
    if (statements) for (let index = 1; index < statements.length; index++) priorStatements.set(statements[index], statements[index - 1]);
    if (ts.isExpressionStatement(node)) {
      const signature = matrixSignature(node.expression);
      if (signature && loopBody(node)) {
        const previous = priorStatements.get(node);
        const prior = previous && ts.isExpressionStatement(previous) && matrixSignature(previous.expression);
        if (prior && prior.every((part, index) => part === signature[index])) report('repeated-matrix-computation', node.expression, functionIndex);
      }
    }
    ts.forEachChild(node, child => { visit(child, functionIndex); });
  }

  visit(source);
  for (const { node, functionIndex } of renderAllocations) {
    if (renderCallbacks.has(functions[functionIndex])) report('render-loop-allocation', node, functionIndex);
  }
  for (const { read, receiver, statement, functionIndex } of layoutReads) {
    const prior = priorStatements.get(statement);
    if (prior && ts.isExpressionStatement(prior) && layoutWrite(prior.expression) === receiver) {
      report('layout-read-after-write', read, functionIndex);
    }
  }
  for (const { cache, node, functionIndex } of cacheWrites) {
    if (!boundedCaches.has(cache)) report('unbounded-cache', node, functionIndex);
  }
  for (const { receiver, key, node, functionIndex } of listeners) {
    if (!listenerRemovals.get(receiver)?.has(key)) report('listener-lifecycle', node, functionIndex);
  }
  for (const { resource, context, kind, node, functionIndex } of resources) {
    if (!resourceDeletes.get(context)?.get(kind)?.has(resource)) report('webgl-resource-lifecycle', node, functionIndex);
  }
  return { findings, functions };
}
