import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../src', import.meta.url));
const output = fileURLToPath(new URL('../dist', import.meta.url));

for (const name of ['evidence/evidence-v1.schema.json', 'evidence/legacy-v1.schema.json', 'evidence/measurement-v1.schema.json']) {
  const target = join(output, name);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(source, name), target);
}

const skills = fileURLToPath(new URL('../../../skills/', import.meta.url));
const skillOutput = join(output, 'skills');
const { workflowNames } = await import('../../../skills/workflows.mjs');
const files = ['run.mjs', 'mcp-client.mjs', 'workflows.mjs', ...workflowNames.map(name => join(name, 'SKILL.md'))];
for (const file of files) {
  const target = join(skillOutput, file);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(join(skills, file), target);
}
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
writeFileSync(join(skillOutput, 'manifest.json'), JSON.stringify({ version: manifest.version, workflows: workflowNames }) + '\n');

const lock = JSON.parse(readFileSync(new URL('../../../package-lock.json', import.meta.url), 'utf8'));
const pins = Object.fromEntries(Object.entries(manifest.dependencies).map(([name, version]) => {
  const entry = lock.packages['packages/server/node_modules/' + name] ?? lock.packages['node_modules/' + name];
  if (entry?.version !== version || !entry.integrity) throw new Error('Missing lockfile integrity for ' + name);
  return [name, { version, integrity: entry.integrity }];
}));
writeFileSync(join(output, 'dependency-pins.json'), JSON.stringify(pins) + '\n');
