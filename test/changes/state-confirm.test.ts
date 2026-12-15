import { NiFiError, type RunStatus } from 'nifi-analyzer';
import { describe, expect, it } from 'vitest';
import { confirm, type Confirmation, groupResult, listProblems, oneResult, type Progress, type Reading, type Target } from '../../src/changes/state-confirm.js';
import { groupReader, runnableProgress, type ServiceDto, serviceProgress, serviceReading } from '../../src/changes/state-readings.js';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { clientFor, failureOf } from '../../nifi-analyzer/test/support/client.js';
import { addSampleFlow } from '../../nifi-analyzer/test/support/sample-flow.js';

const resources = useResources();
const FAST = { intervalMs: 5, roundMs: 50, rounds: 3 };

const now = (status: RunStatus, threads = 0, problems: readonly string[] = []) => ({ id: 'p', name: 'P', status, threads, problems, revision: 1 });
const reading = (id: string, progress: Progress): Reading => ({ id, name: `Component ${id}`, revision: 1, state: 'stopped', progress });

describe('how far a processor or port got', () => {
	it.each<[Target, ReturnType<typeof now>, Progress]>([
		['RUNNING', now('Running'), { kind: 'there' }],
		['RUNNING', now('Invalid', 0, ['A', 'B', 'C', 'D']), { kind: 'stuck', why: 'A; B; C; and 1 more' }],
		['RUNNING', now('Disabled'), { kind: 'stuck', why: 'it is disabled' }],
		['RUNNING', now('Stopped', 2), { kind: 'underway', why: '2 threads are still running' }],
		['RUNNING', now('Validating'), { kind: 'underway', why: 'NiFi is still checking its settings' }],
		['RUNNING', now('Stopped'), { kind: 'behind', why: 'NiFi still reports it as stopped' }],
		['STOPPED', now('Running', 1), { kind: 'behind', why: 'NiFi still reports it as running' }],
		['STOPPED', now('Unknown'), { kind: 'behind', why: 'NiFi still reports it as unknown' }],
		['STOPPED', now('Stopped', 1), { kind: 'underway', why: '1 thread is still running' }],
		['STOPPED', now('Validating'), { kind: 'there' }],
		['STOPPED', now('Invalid'), { kind: 'there' }],
		['DISABLED', now('Disabled'), { kind: 'there' }],
		['DISABLED', now('Stopped', 1), { kind: 'underway', why: '1 thread is still running' }],
		['DISABLED', now('Running'), { kind: 'stuck', why: 'it is running, and NiFi only disables what is stopped' }],
		['DISABLED', now('Stopped'), { kind: 'behind', why: 'NiFi still reports it as stopped' }],
		['ENABLED', now('Stopped'), { kind: 'there' }],
		['ENABLED', now('Disabled'), { kind: 'behind', why: 'NiFi still reports it as disabled' }],
	])('to %s from %j', (target, current, progress) => {
		expect(runnableProgress(target, current)).toEqual(progress);
	});
});

describe('how far a controller service got', () => {
	const service = (state: string | undefined, more: Partial<NonNullable<ServiceDto['component']>> = {}, bulletins: ServiceDto['bulletins'] = []): ServiceDto =>
		({ component: { ...(state && { state }), ...more }, bulletins });

	it.each<['ENABLED' | 'DISABLED', ServiceDto, Progress]>([
		['ENABLED', service('ENABLED'), { kind: 'there' }],
		['ENABLED', service('DISABLED'), { kind: 'behind', why: 'NiFi still reports it as disabled' }],
		['ENABLED', service(undefined), { kind: 'behind', why: 'NiFi still reports it as unknown' }],
		['ENABLED', service('ENABLING', { validationErrors: ['URL is required'] }), { kind: 'stuck', why: 'it is still enabling, but it is invalid: URL is required' }],
		['ENABLED', service('ENABLING', {}, [{ bulletin: { message: 'old' } }, { bulletin: {} }, { bulletin: { message: 'No “route”\nto host' } }]),
			{ kind: 'underway', why: "it is still enabling. Its last bulletin: “No 'route' to host”" }],
		['DISABLED', service('DISABLING'), { kind: 'underway', why: 'it is still disabling' }],
		['DISABLED', service('ENABLING'), { kind: 'behind', why: 'NiFi still reports it as enabling' }],
	])('to %s from %j', (target, entity, progress) => {
		expect(serviceProgress(target, entity)).toEqual(progress);
	});

	it('is named by its id when NiFi does not show it', () => {
		expect(serviceReading('s-1', {}, 'ENABLED')).toMatchObject({ id: 's-1', name: 's-1', revision: 0, state: 'unknown' });
	});
});

describe('what happened, in words', () => {
	it('names at most five components that did not get there, and counts the rest', () => {
		const readings = [reading('ok', { kind: 'there' }), ...['1', '2', '3', '4', '5', '6', '7'].map(id => reading(id, { kind: 'underway', why: 'it is busy.' }))];
		const text = groupResult('process group “G”', 'STOPPED', { readings, tries: 1 });
		expect(text).toMatch(/^Stopped 1 of 8 components in process group “G”\. “Component 1” did not stop: it is busy\. .* “Component 5” did not stop: it is busy\. 2 more did not stop\.$/);
	});

	it('keeps NiFi texts on one line, and says when more are left out', () => {
		expect(listProblems(['first\nline', 'second'])).toBe('first line; second');
	});

	it('fails without anything that was read back', () => {
		expect(() => oneResult('Processor “P”', 'RUNNING', { readings: [], tries: 1 })).toThrow('Nothing was read back.');
	});
});

describe('the rounds of reading back', () => {
	it('end at once when nothing can get there any more', async () => {
		let reads = 0;
		const stuck: Confirmation = { read: async ids => { reads++; return ids.map(id => reading(id, { kind: 'stuck', why: 'invalid' })); }, resend: async () => undefined };
		expect(await confirm(['a', 'b'], stuck, FAST)).toMatchObject({ tries: 1, readings: [{ id: 'a' }, { id: 'b' }] });
		expect(reads).toBe(1);
	});

	it('wait out a component that is underway, without asking again', async () => {
		let sent = 0;
		let reads = 0;
		const slow: Confirmation = {
			read: async ids => ids.map(id => reading(id, ++reads < 4 ? { kind: 'underway', why: 'busy' } : { kind: 'there' })),
			resend: async () => { sent++; },
		};
		expect(await confirm(['a'], slow, FAST)).toMatchObject({ tries: 1, readings: [{ progress: { kind: 'there' } }] });
		expect(sent).toBe(0);
	});

	it('pass on what is not a refusal of NiFi', async () => {
		const broken: Confirmation = { read: async ids => ids.map(id => reading(id, { kind: 'behind', why: 'old' })), resend: () => Promise.reject(new TypeError('a bug')) };
		expect(await failureOf(confirm(['a'], broken, FAST))).toBeInstanceOf(TypeError);
	});

	it('fail when NiFi cannot be read', async () => {
		const unreadable: Confirmation = { read: () => Promise.reject(new NiFiError('server', 'busy', 503)), resend: async () => undefined };
		expect((await failureOf(confirm(['a'], unreadable, FAST))).message).toBe('busy');
	});
});

describe('reading back a group', () => {
	it('reads every level once, and after that only the levels of what is not there yet', async () => {
		const nifi = await resources.nifi();
		const ids = addSampleFlow(nifi);
		const inner = nifi.flow.addGroup({ groupId: ids.deliverId, name: 'Inner' });
		const deep = nifi.flow.addProcessor({ groupId: inner.id, name: 'Deep', state: 'RUNNING' });
		const read = groupReader(clientFor(nifi), ids.deliverId, 'STOPPED', [{ id: deep.id, name: 'Deep' }, { id: 'removed', name: 'Removed meanwhile' }]);
		const levels = (): number => nifi.count('GET', /^\/flow\/process-groups\//);

		expect((await read([deep.id, 'removed'])).map(({ name, state, progress }) => [name, state, progress.kind])).toEqual([
			['Deep', 'running', 'behind'], ['Removed meanwhile', 'gone', 'stuck'],
		]);
		expect(levels()).toBe(2);
		await read([deep.id]);
		expect(nifi.requests.filter(request => request.path.startsWith('/flow/process-groups/')).at(-1)?.path).toBe(`/flow/process-groups/${inner.id}`);
		expect(levels()).toBe(3);
	});
});
