import {evaluateWorkLifecycle} from './work-lifecycle.mjs';

const chunks = [];
let size = 0;
try {
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 48_000) throw Error('Input exceeds 48,000 bytes.');
    chunks.push(chunk);
  }
  const result = evaluateWorkLifecycle(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (!result.ok) process.exitCode = 2;
} catch {
  process.stderr.write('Expected one valid JSON record of up to 48,000 bytes on standard input.\n');
  process.exitCode = 2;
}
