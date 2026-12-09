import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const contexts = new Set(['webgl', 'webgl2', 'experimental-webgl']);
const allocationRule = 'allocation-in-loop';
const readbackRule = 'webgl-sync-readback';
const extensions = /\.[cm]?[jt]sx?$/u;
const [engine, directory, repeats = '1'] = process.argv.slice(2);
const passes = Number(repeats);
assert.ok(['eslint', 'typescript'].includes(engine) && Number.isInteger(passes) && passes > 0);

const root = resolve(directory);
const inputStart = performance.now();
const files = readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && extensions.test(entry.name))
  .map(entry => join(entry.parentPath, entry.name)).sort();
function portable(file) {
  return relative(root, file).split(sep).join('/');
}
const inputMs = performance.now() - inputStart;

async function loadEslint() {
  const { Linter } = await import('eslint');
  const parser = await import('@typescript-eslint/parser');
  const linter = new Linter({ cwd: root });
  const loops = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement']);
  const functions = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

  const rules = {
    [allocationRule]: {
      create: context => ({
        NewExpression(node) {
          let child = node;
          for (let parent = child.parent; parent; child = parent, parent = parent.parent) {
            if (functions.has(parent.type)) return;
            if (loops.has(parent.type) && parent.body === child) {
              context.report({ node, message: 'Constructor call in a loop body.' });
              return;
            }
          }
        },
      }),
    },
    [readbackRule]: {
      create(context) {
        function constInitializer(node) {
          if (node?.type !== 'Identifier') return undefined;
          const scope = context.sourceCode.getScope(node);
          const reference = scope.references.find(item => item.identifier === node);
          const definitions = reference?.resolved?.defs;
          if (definitions?.length !== 1) return undefined;
          const [definition] = definitions;
          if (definition.type === 'Variable' && definition.parent.kind === 'const' && definition.node.id.type === 'Identifier') {
            return definition.node.init;
          }
        }

        function method(call, name) {
          return call?.type === 'CallExpression' && call.callee.type === 'MemberExpression' &&
            !call.callee.computed && call.callee.property.name === name;
        }

        function contextOrigin(node) {
          return method(node, 'getContext') && node.arguments[0]?.type === 'Literal' && contexts.has(node.arguments[0].value);
        }

        return {
          CallExpression(node) {
            if (!method(node, 'readPixels')) return;
            const init = constInitializer(node.callee.object);
            if (contextOrigin(init) || contextOrigin(constInitializer(init))) {
              context.report({ node, message: 'Readback on a local WebGL context.' });
            }
          },
        };
      },
    },
  };
  const config = file => ({
    files: ['**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}'],
    languageOptions: { parser, ecmaVersion: 'latest', sourceType: file.endsWith('.cjs') ? 'commonjs' : 'module' },
    plugins: { ad36: { rules } },
    rules: { [`ad36/${allocationRule}`]: 'error', [`ad36/${readbackRule}`]: 'error' },
  });
  return {
    version: Linter.version,
    scan() {
      return files.flatMap(file => linter.verify(readFileSync(file, 'utf8'), [config(file)], file).map(message => {
        assert.ok(message.ruleId, `${portable(file)}:${message.line}: ${message.message}`);
        return { rule: message.ruleId.slice('ad36/'.length), file: portable(file), line: message.line, column: message.column };
      }));
    },
  };
}

async function loadTypeScript() {
  const { default: ts } = await import('typescript');

  function inLoop(node) {
    let child = node;
    for (let parent = child.parent; parent; child = parent, parent = parent.parent) {
      if (ts.isFunctionLike(parent)) return false;
      if (ts.isIterationStatement(parent, false) && parent.statement === child) return true;
    }
    return false;
  }

  function method(call, name) {
    return call && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === name;
  }

  function contextOrigin(node) {
    const arg = node?.arguments?.[0];
    return method(node, 'getContext') && arg && ts.isStringLiteral(arg) && contexts.has(arg.text);
  }

  return {
    version: ts.version,
    scan() {
      const program = ts.createProgram(files, {
        allowJs: true, noResolve: true, noLib: true,
        target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve,
      });
      const checker = program.getTypeChecker();
      const findings = [];

      function constInitializer(node) {
        if (!node || !ts.isIdentifier(node)) return undefined;
        const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
        if (declaration && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) &&
            declaration.getSourceFile() === node.getSourceFile() && (declaration.parent.flags & ts.NodeFlags.Const)) return declaration.initializer;
      }

      for (const file of files) {
        const source = program.getSourceFile(file);
        assert.ok(source, `Missing source file ${portable(file)}`);
        const diagnostics = program.getSyntacticDiagnostics(source);
        assert.equal(diagnostics.length, 0, `Syntactic diagnostics in ${portable(file)}`);
        function emit(node, rule) {
          const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
          findings.push({ rule, file: portable(file), line: line + 1, column: character + 1 });
        }
        function visit(node) {
          if (ts.isNewExpression(node) && inLoop(node)) emit(node, allocationRule);
          if (method(node, 'readPixels')) {
            const init = constInitializer(node.expression.expression);
            if (contextOrigin(init) || contextOrigin(constInitializer(init))) emit(node, readbackRule);
          }
          ts.forEachChild(node, visit);
        }
        visit(source);
      }
      return findings;
    },
  };
}

const loadStart = performance.now();
const analyzer = await (engine === 'eslint' ? loadEslint() : loadTypeScript());
const loadMs = performance.now() - loadStart;
const samples = Array.from({ length: passes }, () => {
  const start = performance.now();
  const findings = analyzer.scan();
  const scanMs = performance.now() - start;
  return { scanMs, findings };
});
console.log(JSON.stringify({ engine, version: analyzer.version, files: files.length, inputMs, loadMs, samples }));
