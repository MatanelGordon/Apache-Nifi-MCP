/**
 * A flow of four processors built from nothing with the tools of the model: looked up, created,
 * connected and moved, then found in NiFi with the right types and places. Nothing is started.
 */
import { beforeAll, expect, it } from 'vitest';
import type { Resources } from '../../nifi-analyzer/test/support/cleanup.js';
import { disableService, flowOf, type Http, named, processorOf } from './rest.js';
import type { Stage } from './stage.js';

const GROUP = 'Built from nothing';
const STANDARD = 'org.apache.nifi.processors.standard';
const SCHEMA = '{"type":"record","name":"order","fields":[{"name":"id","type":"int"}]}';

interface Place { readonly x: number; readonly y: number }
interface Relationship { readonly name: string; readonly autoTerminate: boolean }
const serviceOf = async (http: Http, id: string) => (await http.get(`/controller-services/${id}`)).data;
/** Every line of the change log about something new ends its first sentence with the id. */
const idIn = (line: string | undefined): string => /, id ([0-9a-f-]{36})\./.exec(line ?? '')?.[1] ?? '';

export function creatingTests(stage: () => Stage, resources: Resources): void {
	let groupId = '';
	const ids: Record<'reader' | 'writer', string> = { reader: '', writer: '' };
	const inGroup = (...names: readonly string[]): string => stage().path(GROUP, ...names);
	const placeOf = async (name: string): Promise<Place> => {
		const { http } = stage();

		return (await processorOf(http, named((await flowOf(http, groupId)).processors, name).id)).position as Place;
	};

	beforeAll(async () => {
		const { own, http, call, path } = stage();

		await call('create_group', { name: GROUP, parent: path() });
		groupId = named((await flowOf(http, own.id)).processGroups, GROUP).id;
	});

	it('finds the types NiFi can create', async () => {
		const { call } = stage();

		expect((await call('find_processor_types', { query: 'GenerateRecord' })).text).toContain(`“${STANDARD}.GenerateRecord” · bundle “org.apache.nifi:`);
		expect((await call('find_service_types', { query: 'json', api: 'RecordSetWriter' })).text).toContain('“org.apache.nifi.json.JsonRecordSetWriter”');
	});

	it('creates a record reader and writer, disabled', async () => {
		const { http, call } = stage();
		const reader = await call('create_controller_service', { type: 'JsonTreeReader', name: 'Built reader', group: inGroup() });
		const writer = await call('create_controller_service', { type: 'JsonRecordSetWriter', name: 'Built writer', group: inGroup(), properties: { 'Pretty Print JSON': 'true' } });

		expect([...reader.changes, ...writer.changes]).toHaveLength(2);
		ids.reader = idIn(reader.changes[0]);
		ids.writer = idIn(writer.changes[0]);
		resources.defer(() => disableService(http, ids.writer));
		expect((await serviceOf(http, ids.reader)).component).toMatchObject({ name: 'Built reader', type: 'org.apache.nifi.json.JsonTreeReader', state: 'DISABLED', parentGroupId: groupId });
		const { component } = await serviceOf(http, ids.writer);

		expect(component).toMatchObject({ name: 'Built writer', type: 'org.apache.nifi.json.JsonRecordSetWriter', state: 'DISABLED', parentGroupId: groupId });
		expect(component.properties['Pretty Print JSON']).toBe('true');
	});

	it('creates four processors with their settings, stopped, side by side', async () => {
		const { http, call } = stage();
		const records = { 'Record Reader': 'Built reader', 'Record Writer': 'Built writer' };
		const wanted = [
			{ type: 'GenerateRecord', properties: { 'Record Writer': 'Built writer', 'Number of Records': '10', 'Schema Text': SCHEMA }, scheduling: { period: '1 sec' } },
			{ type: 'SplitRecord', properties: { ...records, 'Records Per Split': '1' }, auto_terminate: ['failure', 'original'] },
			{ type: 'UpdateAttribute', properties: { origin: 'built' } },
			{ type: 'LogAttribute', auto_terminate: ['success'] },
		];

		for (const processor of wanted) {
			const { text, changes } = await call('create_processor', { ...processor, group: inGroup() });

			expect(changes).toHaveLength(1);
			expect(text).not.toContain('not everything was set');
		}

		const { processors } = await flowOf(http, groupId);
		const found = await Promise.all(wanted.map(async ({ type }) => processorOf(http, named(processors, type).id)));

		expect(found.map(({ component }) => [component.type, component.state])).toEqual([
			[`${STANDARD}.GenerateRecord`, 'STOPPED'], [`${STANDARD}.SplitRecord`, 'STOPPED'], ['org.apache.nifi.processors.attributes.UpdateAttribute', 'STOPPED'], [`${STANDARD}.LogAttribute`, 'STOPPED'],
		]);
		expect(found.map(({ position }) => position)).toEqual([{ x: 0, y: 0 }, { x: 400, y: 0 }, { x: 800, y: 0 }, { x: 1200, y: 0 }]);
		expect(found[0]?.component.config.schedulingPeriod).toBe('1 sec');
		expect(Object.values(found[0]?.component.config.properties as Record<string, string | null>)).toEqual(expect.arrayContaining([ids.writer, '10']));
		const relationships = found[1]?.component.relationships as readonly Relationship[] | undefined;

		expect(relationships?.filter(r => r.autoTerminate).map(r => r.name).sort()).toEqual(['failure', 'original']);
	});

	it('refuses a name that is taken and a type that does not exist, and creates nothing', async () => {
		const { http, refusal } = stage();

		expect((await refusal('create_processor', { type: 'LogAttribute', group: inGroup() })).text).toContain('There already is a component called “LogAttribute”');
		expect((await refusal('create_processor', { type: 'LogAttributes', group: inGroup() })).text).toContain('This NiFi has no processor type “LogAttributes”');
		expect((await refusal('create_processor', { type: 'LogAttribute', name: 'Other', properties: { Nope: '1' }, group: inGroup() })).text).toContain('“Nope”');
		expect((await flowOf(http, groupId)).processors).toHaveLength(4);
	});

	it('connects them', async () => {
		const { http, call } = stage();

		for (const [from, to, relationship] of [['GenerateRecord', 'SplitRecord', 'success'], ['SplitRecord', 'UpdateAttribute', 'splits'], ['UpdateAttribute', 'LogAttribute', 'success']] as const) {
			await call('connect', { from: inGroup(from), to: inGroup(to), relationships: [relationship] });
		}

		expect((await flowOf(http, groupId)).connections.map(({ component }) => `${component.source.name} -> ${component.destination.name}`).sort())
			.toEqual(['GenerateRecord -> SplitRecord', 'SplitRecord -> UpdateAttribute', 'UpdateAttribute -> LogAttribute']);
	});

	it('moves one of them, bends a connection, and leaves the rest where it is', async () => {
		const { http, call } = stage();
		const [connection] = (await flowOf(http, groupId)).connections;
		const { text, changes } = await call('move_components', {
			group: inGroup(), components: [{ component: 'LogAttribute', x: 800, y: 300 }, { component: connection?.id, bends: [{ x: 380, y: -60 }] }, { component: 'Nowhere', x: 0, y: 0 }],
		});

		expect(changes).toHaveLength(2);
		expect(text).toContain('processor “LogAttribute”: from 1200, 0 to 800, 300');
		expect(text).toContain('“Nowhere” was not moved');
		expect(await placeOf('LogAttribute')).toEqual({ x: 800, y: 300 });
		expect(await placeOf('UpdateAttribute')).toEqual({ x: 800, y: 0 });
		expect((await http.get(`/connections/${connection?.id ?? ''}`)).data.bends).toEqual([{ x: 380, y: -60 }]);
	});

	it('enables and disables a service by the name list_services shows', async () => {
		const { http, call } = stage();
		const component = 'Built writer (JsonRecordSetWriter)';

		expect((await call('list_services', { group: inGroup() })).text).toContain(component);
		await call('set_state', { component, action: 'enable' });
		expect((await serviceOf(http, ids.writer)).component.state).toBe('ENABLED');
		await call('set_state', { component, action: 'disable' });
		expect((await serviceOf(http, ids.writer)).component.state).toBe('DISABLED');
	});
}
