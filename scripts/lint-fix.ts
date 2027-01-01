import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../node_modules/oxlint/bin/oxlint', import.meta.url));
// Native fixes can introduce new Stylistic diagnostics. Retry safe fixes with the same files.
const attempts = 3;

for (let attempt = 0; attempt < attempts; attempt++) {
	const result = spawnSync(process.execPath, [cli, '--fix', '--deny-warnings', ...process.argv.slice(2)], { stdio: 'inherit' });

	if (result.error) throw result.error;

	process.exitCode = result.status ?? 1;

	if (result.status === 0 || result.signal) break;
}
