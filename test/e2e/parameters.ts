/**
 * The parameter context of the setup, bound to the own group, whose parameter `greeting` the
 * running Greeter refers to. Sensitive values must never show in what a tool says.
 */
import { expect, it } from 'vitest';
import { eventually } from '../../nifi-analyzer/test/e2e/own-group.js';
import { contextOf, stateOf } from './rest.js';
import { PARAMETER, type Called, type Stage } from './stage.js';

const SECRET = 'e2e-secret-token-7f3a9c';

interface ParameterDto { readonly parameter: { readonly name: string; readonly value: string | null; readonly sensitive: boolean } }

export const parametersOf = async (stage: Stage): Promise<ReadonlyMap<string, ParameterDto['parameter']>> => {
	const { parameters } = await contextOf(stage.http, stage.extras.contextId) as { parameters: readonly ParameterDto[] };

	return new Map(parameters.map(({ parameter }) => [parameter.name, parameter]));
};

const withoutSecret = (called: Called): void => {
	expect(called.text).not.toContain(SECRET);

	for (const line of called.changes) expect(line).not.toContain(SECRET);
};

export function parameterTests(stage: () => Stage): void {
	it('lists the parameter contexts with the group that uses each', async () => {
		const { extras, call } = stage();
		const { text } = await call('list_parameter_contexts');

		expect(text).toMatch(new RegExp(`- “${extras.contextName}”: 1 parameter, used by .*e2e .* · id ${extras.contextId}`));
	});

	it('shows a context with its values and the components that use them', async () => {
		const { extras, call } = stage();
		const { text } = await call('show_parameter_context', { context: extras.contextName });

		expect(text).toContain(`# Parameter context “${extras.contextName}”\nid ${extras.contextId}`);
		expect(text).toContain(`- “${PARAMETER.name}”: "${PARAMETER.value}" · used by 1 component`);
		expect(text).toMatch(new RegExp(`- processor “Greeter”( in group “[^”]+”)?: running · uses “${PARAMETER.name}”`));
	});

	it('sets the value of a parameter in use, and NiFi restarts what uses it', async () => {
		const current = stage();
		const called = await current.call('set_parameters', { context: current.extras.contextName, parameters: [{ name: PARAMETER.name, value: 'hello again' }] });

		expect(called.text).toBe(`Done: Set parameter “${PARAMETER.name}” in context “${current.extras.contextName}”; NiFi restarted 1 component.`);
		expect(called.changes).toEqual([called.text.replace(/^Done: /, '')]);
		expect((await parametersOf(current)).get(PARAMETER.name)?.value).toBe('hello again');
		await eventually('the greeter runs again', async () => await stateOf(current.http, current.extras.greeterId) === 'RUNNING');
	});

	it('adds a new parameter and a sensitive one, whose value it never shows', async () => {
		const current = stage();
		const { extras, call } = current;
		const called = await call('set_parameters', {
			context: extras.contextId,
			parameters: [{ name: 'region', value: 'north', description: 'Where orders come from' }, { name: 'api.token', value: SECRET, sensitive: true }],
		});

		expect(called.text).toBe(`Done: Set parameters “region” (new) and “api.token” (new, sensitive) in context “${extras.contextName}”.`);
		withoutSecret(called);
		const parameters = await parametersOf(current);

		expect(parameters.get('region')).toMatchObject({ value: 'north', sensitive: false });
		expect(parameters.get('api.token')).toMatchObject({ sensitive: true });
		expect(parameters.get('api.token')?.value).not.toBe(SECRET);

		const shown = await call('show_parameter_context', { context: extras.contextName });

		withoutSecret(shown);
		expect(shown.text).toContain('- “api.token”: sensitive, set');
		expect(shown.text).toContain('- “region”: "north" · description: Where orders come from');
	});

	it('sets a sensitive value again without showing it, also when NiFi cannot compare it', async () => {
		const { extras, call } = stage();
		const again = await call('set_parameters', { context: extras.contextName, parameters: [{ name: 'api.token', value: `${SECRET}-2` }] });

		withoutSecret(again);
		expect(again.text).toBe(`Done: Set parameter “api.token” (sensitive) in context “${extras.contextName}”.`);
	});
}
