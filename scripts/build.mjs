import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const distDir = path.resolve('dist');
rmSync(distDir, { recursive: true, force: true });

const esbuildBin = path.resolve('node_modules/.bin/esbuild');
const tscBin = path.resolve('node_modules/.bin/tsc');

execFileSync(
  esbuildBin,
  [
    'src/index.ts',
    'src/standalone.ts',
    '--bundle',
    '--format=esm',
    '--platform=node',
    '--outdir=dist',
    '--external:@e2e-dev/mobile',
  ],
  { stdio: 'inherit' },
);

cpSync(path.resolve('src/addon.py'), path.join(distDir, 'addon.py'));

execFileSync(tscBin, ['-p', 'tsconfig.build.json'], { stdio: 'inherit' });

const RELATIVE_TS_SPECIFIER = /(from\s+['"])(\.\.?\/[^'"]+)\.ts(['"])/g;
for (const name of readdirSync(distDir)) {
  if (!name.endsWith('.d.ts')) continue;
  const filePath = path.join(distDir, name);
  const content = readFileSync(filePath, 'utf8');
  const rewritten = content.replace(RELATIVE_TS_SPECIFIER, '$1$2.js$3');
  if (rewritten !== content) writeFileSync(filePath, rewritten);
}
