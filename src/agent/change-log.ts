/**
 * What one call of the `nifi` tool changed in NiFi. Change tools write to it after every step
 * that ran, and the server lists it under the answer, so the model can neither claim a change
 * that did not happen nor hide one that did.
 */
export interface ChangeLog {
	record(line: string): void;
	lines(): readonly string[];
}

export function createChangeLog(): ChangeLog {
	let recorded: readonly string[] = [];

	return {
		record(line) {
			recorded = [...recorded, line];
		},
		lines: () => recorded,
	};
}
