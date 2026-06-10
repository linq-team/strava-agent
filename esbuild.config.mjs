/**
 * Build Lambda handler bundles.
 *   - @aws-sdk/* — included in the Lambda runtime
 *   - @anthropic-ai/sdk — deployed as a Lambda layer
 */
import { execSync } from 'child_process';
import { mkdirSync } from 'fs';

mkdirSync('dist/handlers', { recursive: true });

const externals = [
  '"--external:@aws-sdk/client-dynamodb"',
  '"--external:@aws-sdk/lib-dynamodb"',
  '"--external:@aws-sdk/client-sqs"',
  '"--external:@anthropic-ai/sdk"',
].join(' ');

const shared = `--bundle --platform=node --target=node20 --format=cjs ${externals}`;

for (const name of ['receiver', 'processor', 'reminder']) {
  console.log(`Building ${name}...`);
  execSync(`npx esbuild src/handlers/${name}.ts --outfile=dist/handlers/${name}.js ${shared}`, { stdio: 'inherit' });
}

console.log('✓ Lambda handlers bundled (receiver, processor, reminder)');
