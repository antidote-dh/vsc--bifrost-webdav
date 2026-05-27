
const esbuild = require('esbuild');

const watchMode = process.argv.includes('--watch');
const shared = {
  bundle: true,
  external: ['vscode'],
  format: 'cjs',
  sourcemap: true,
};

const buildConfigs = [
  {
    ...shared,
    entryPoints: ['src/extension.ts'],
    platform: 'node',
    outfile: 'dist/node.js',
  },
  {
    ...shared,
    entryPoints: ['src/extension.ts'],
    platform: 'browser',
    mainFields: ['browser', 'module', 'main'],
    outfile: 'dist/web.js',
  },
];

async function run() {
  if (!watchMode) {
    await Promise.all(buildConfigs.map((buildConfig) => esbuild.build(buildConfig)));
    return;
  }

  const contexts = await Promise.all(
    buildConfigs.map((buildConfig) => esbuild.context(buildConfig)),
  );

  console.log('[watch] build started');
  await Promise.all(contexts.map((context) => context.rebuild()));
  console.log('[watch] build finished');
  await Promise.all(contexts.map((context) => context.watch()));
  console.log('[watch] watching for changes');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});