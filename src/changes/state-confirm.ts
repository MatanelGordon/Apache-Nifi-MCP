/**
 * NiFi does not always carry out a start, stop, enable or disable at the first request, and some
 * take a while: a thread finishes its task, a service connects. So every component that was asked
 * to change is read back until it reports the state it was asked for, what did not get there is
 * asked again, and in the end the result says what happened to each (ADR-0003).
 */
import { mapLimit, NiFiError, sleep } from 'nifi-analyzer';
import type { RunState } from '../nifi/mutations.js';
import { ChangeError, quoteName, shownName } from './resolve.js';

/** The state a component is asked to reach. A processor or port is enabled by stopping it. */
export type Target = RunState | 'ENABLED';

/** Where a component stands on its way to the target, and why it is not there yet. */
export type Progress =
	| { readonly kind: 'there' }
	/** NiFi is still at it: a thread that finishes, settings that are checked, a service that enables. Waiting helps. */
	| { readonly kind: 'underway'; readonly why: string }
	/** It still reports what it was before, as if NiFi missed the request. Asking again helps. */
	| { readonly kind: 'behind'; readonly why: string }
	/** Neither helps, such as for a processor that cannot start while its settings are invalid. */
	| { readonly kind: 'stuck'; readonly why: string };

export const THERE: Progress = { kind: 'there' };

export interface Reading {
	readonly id: string;
	readonly name: string;
	/** NiFi only takes a request again with the latest revision. */
	readonly revision: number;
	/** What NiFi reports now, in one word such as “stopped”. */
	readonly state: string;
	readonly progress: Progress;
}

export interface Confirmation {
	/** Reads these components as they are now. Fails when NiFi cannot be read. */
	readonly read: (ids: readonly string[]) => Promise<readonly Reading[]>;
	/** Asks NiFi again for one component that is behind. */
	readonly resend: (behind: Reading) => Promise<void>;
}

export interface Timing {
	readonly intervalMs: number;
	/** How long one round waits for the components to get there. */
	readonly roundMs: number;
	/** The first request included. */
	readonly rounds: number;
}

export const TIMING: Timing = { intervalMs: 1000, roundMs: 20_000, rounds: 3 };

export interface Confirmed {
	/** The last reading of every component, in the order they were asked for. */
	readonly readings: readonly Reading[];
	/** How often NiFi was asked, the first request included. */
	readonly tries: number;
}

const MAX_PARALLEL_SENDS = 6;

/**
 * Call right after the first request for `ids` was sent. Every round waits until nothing is behind
 * or underway any more; then those that are behind are asked again. Throws when NiFi cannot be read.
 */
export async function confirm(ids: readonly string[], confirmation: Confirmation, timing: Timing = TIMING): Promise<Confirmed> {
	let refused: ReadonlyMap<string, string> = new Map();
	let readings = await watch(ids, confirmation.read, refused, timing);
	let tries = 1;

	for (let round = 2; round <= timing.rounds && readings.some(isWaitedFor); round++) {
		const behind = readings.filter(reading => reading.progress.kind === 'behind');

		if (behind.length > 0) {
			refused = new Map([...refused, ...await resendAll(behind, confirmation.resend)]);
			tries++;
		}

		readings = merge(readings, await watch(pendingIds(readings), confirmation.read, refused, timing));
	}

	return { readings, tries };
}

const isWaitedFor = ({ progress }: Reading): boolean => progress.kind === 'underway' || progress.kind === 'behind';
const pendingIds = (readings: readonly Reading[]): readonly string[] => readings.filter(reading => reading.progress.kind !== 'there').map(reading => reading.id);

function merge(all: readonly Reading[], fresh: readonly Reading[]): readonly Reading[] {
	const byId = new Map(fresh.map(reading => [reading.id, reading]));

	return all.map(reading => byId.get(reading.id) ?? reading);
}

/** One round: reads until every component is there or stuck, or the round is over. */
async function watch(ids: readonly string[], read: Confirmation['read'], refused: ReadonlyMap<string, string>, timing: Timing): Promise<readonly Reading[]> {
	const deadline = Date.now() + timing.roundMs;
	const readNow = async (some: readonly string[]): Promise<readonly Reading[]> => (await read(some)).map(reading => withRefusal(reading, refused));
	let readings = await readNow(ids);

	while (readings.some(isWaitedFor) && Date.now() < deadline) {
		await sleep(timing.intervalMs);
		readings = merge(readings, await readNow(pendingIds(readings)));
	}

	return readings;
}

/** NiFi said no to asking again, so asking once more would not help either. */
function withRefusal(reading: Reading, refused: ReadonlyMap<string, string>): Reading {
	const why = refused.get(reading.id);

	return why !== undefined && reading.progress.kind === 'behind' ? { ...reading, progress: { kind: 'stuck', why } } : reading;
}

/** Each is sent alone, so that one NiFi refuses does not hold back the others. Returns why NiFi refused, by id. */
async function resendAll(behind: readonly Reading[], resend: Confirmation['resend']): Promise<ReadonlyMap<string, string>> {
	const refusals = await mapLimit(behind, MAX_PARALLEL_SENDS, async reading => {
		try {
			await resend(reading);

			return [];
		} catch (error) {
			if (!(error instanceof NiFiError)) throw error;

			return [[reading.id, refusal(error)] as const];
		}
	});

	return new Map(refusals.flat());
}

function refusal(error: NiFiError): string {
	return error.kind === 'forbidden' ? 'this NiFi user may not operate it' : `NiFi refused to do it again: ${shownName(error.message)}`;
}

// --- What happened, in words -------------------------------------------------------

const WORDS: Readonly<Record<Target, { readonly done: string; readonly missed: string }>> = {
	RUNNING: { done: 'Started', missed: 'did not start' },
	STOPPED: { done: 'Stopped', missed: 'did not stop' },
	ENABLED: { done: 'Enabled', missed: 'was not enabled' },
	DISABLED: { done: 'Disabled', missed: 'was not disabled' },
};
/** Components named one by one when they did not get there. */
const MAX_EXPLAINED = 5;
/** Validation errors named for one component. */
const MAX_PROBLEMS = 3;

export const amount = (count: number, what: string): string => `${count} ${what}${count === 1 ? '' : 's'}`;

/** One sentence, whether or not NiFi's text ends with a full stop. */
const sentence = (text: string): string => `${text.replace(/[.\s]+$/, '')}.`;
const tookTries = (tries: number): string => tries > 1 ? `. It took ${tries} tries.` : '';
const afterTries = (tries: number): string => tries > 1 ? ` after ${tries} tries` : '';
const whyOf = ({ progress }: Reading): string => progress.kind === 'there' ? '' : progress.why;

/** The validation errors of NiFi, each on one line and in quotes that a name cannot close. */
export function listProblems(problems: readonly string[]): string {
	const shown = problems.slice(0, MAX_PROBLEMS).map(shownName);

	return [...shown, ...(problems.length > MAX_PROBLEMS ? [`and ${problems.length - MAX_PROBLEMS} more`] : [])].join('; ');
}

/**
 * What happened to one component, such as “Processor “A” in NiFi Flow is now stopped”.
 * `subject` names it, starting with a capital. Fails when it did not get there.
 */
export function oneResult(subject: string, target: Target, { readings, tries }: Confirmed): string {
	const [reading] = readings;

	if (!reading) throw new Error('Nothing was read back.');

	if (reading.progress.kind === 'there') return `${subject} is now ${reading.state}${tookTries(tries)}`;

	throw new ChangeError(`${subject} ${WORDS[target].missed}${afterTries(tries)}: ${sentence(whyOf(reading))}`);
}

/**
 * What happened in a group, such as “Started 11 of 12 components in process group “Sales”. “Call API”
 * did not start: …”. Fails when not a single component got there.
 */
export function groupResult(place: string, target: Target, { readings, tries }: Confirmed): string {
	const { done, missed: didNot } = WORDS[target];
	const missed = readings.filter(reading => reading.progress.kind !== 'there');
	const total = amount(readings.length, 'component');
	const head = `${done} ${missed.length === 0 ? total : `${readings.length - missed.length} of ${total}`} in ${place}`;

	if (missed.length === 0) return `${head}${tookTries(tries)}`;

	const named = missed.slice(0, MAX_EXPLAINED).map(reading => `${quoteName(reading.name)} ${didNot}: ${sentence(whyOf(reading))}`);
	const more = missed.length > MAX_EXPLAINED ? [`${missed.length - MAX_EXPLAINED} more ${didNot}.`] : [];
	const text = [`${head}${afterTries(tries)}.`, ...named, ...more].join(' ');

	if (missed.length === readings.length) throw new ChangeError(text);

	return text;
}
