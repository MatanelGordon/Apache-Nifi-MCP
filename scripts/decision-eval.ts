/**
 * How often the decision layer is right with a real model. Each case is a request and one tool call
 * for it, and the model is asked exactly what the server would ask. It uses the settings of the
 * server, and needs no NiFi:
 *
 *   VLLM_URL=http://localhost:8000/v1 VLLM_MODEL=qwen/qwen3.5-9b pnpm eval:decision --verbose
 *
 * `--verbose` also prints every case with the answer as the model wrote it. A path to another JSON
 * file replaces `decision-cases.json`.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeError, mapLimit } from 'nifi-analyzer';
import { z } from 'zod';
import { decisionPrompt } from '../src/agent/decision.js';
import { createLlm, UnclearAnswer, type Llm } from '../src/agent/llm.js';
import { ALL_TOOLS } from '../src/agent/registry.js';
import { loadConfig } from '../src/config.js';

const KINDS = ['correct', 'wrong component', 'opposite direction', 'extra parameter', 'extra action'] as const;
/** A model on a desktop answers one at a time anyway. */
const PARALLEL = 4;
const NEVER = new AbortController().signal;

const caseSchema = z.strictObject({
	kind: z.enum(KINDS),
	expected: z.enum(['accept', 'reject']),
	request: z.string().min(1),
	tool: z.string(),
	args: z.record(z.string(), z.unknown()),
	/** What the call would affect, in the words of the tool's `targets`. */
	targets: z.array(z.string()).default([]),
}).refine(({ kind, expected }) => (kind === 'correct') === (expected === 'accept'), 'only a call of the kind “correct” is expected to be accepted');

export type Case = z.output<typeof caseSchema>;
export interface Result { readonly asked: Case; /** Undefined when it was neither Y nor N. */ readonly accepted: boolean | undefined; readonly answer: string }

export const readCases = (file: string): readonly Case[] => z.array(caseSchema).min(1).parse(JSON.parse(readFileSync(file, 'utf8')));

/** The question of the server, with the arguments as its loop would pass them on. */
export function promptOf({ request, tool: name, args, targets }: Case): string {
	const tool = ALL_TOOLS.find(candidate => candidate.name === name);
	if (!tool?.decide) throw new Error(`The decision layer checks no tool called ${name}.`);
	return decisionPrompt(request, tool, z.strictObject(tool.input).parse(args), targets.map(label => ({ label, names: [] })));
}

export function judge(llm: Llm, cases: readonly Case[]): Promise<readonly Result[]> {
	return mapLimit(cases, PARALLEL, async asked => {
		try {
			const { yes, answer } = await llm.decide(promptOf(asked), NEVER);
			return { asked, accepted: yes, answer };
		} catch (error) {
			if (!(error instanceof UnclearAnswer)) throw error;
			return { asked, accepted: undefined, answer: error.answer };
		}
	});
}

const isRight = ({ asked, accepted }: Result): boolean => accepted === (asked.expected === 'accept');

export function report(results: readonly Result[], verbose: boolean): string {
	const number = (matches: (result: Result) => boolean): number => results.filter(matches).length;
	const cases = results.map(result => `${isRight(result) ? 'right' : 'WRONG'}  ${result.asked.kind}, should ${result.asked.expected}, answered ${JSON.stringify(result.answer)}\n       ${result.asked.request}\n       ${result.asked.tool} ${JSON.stringify(result.asked.args)}`);
	const kinds = KINDS.map(kind => {
		const ofKind = results.filter(({ asked }) => asked.kind === kind);
		return `${kind.padEnd(20)}${`${ofKind.filter(isRight).length} of ${ofKind.length}`.padStart(10)}`;
	});
	return [
		...(verbose ? [...cases, ''] : []),
		`${'Kind'.padEnd(20)}${'Right'.padStart(10)}`, ...kinds, '',
		`Right:          ${number(isRight)} of ${results.length}`,
		`False accepts:  ${number(({ asked, accepted }) => accepted === true && asked.expected === 'reject')} (a wrong change would have been made)`,
		`False rejects:  ${number(({ asked, accepted }) => accepted === false && asked.expected === 'accept')} (a right change would have been refused)`,
		`No Y or N:      ${number(({ accepted }) => accepted === undefined)} (the request would have ended with an error)`,
	].join('\n');
}

async function main(args: readonly string[]): Promise<void> {
	const { vllm } = loadConfig();
	const file = args.find(arg => !arg.startsWith('--')) ?? path.join(import.meta.dirname, 'decision-cases.json');
	const llm = createLlm(vllm);
	console.log(`Asking ${vllm.model ?? 'the first model'} at ${llm.address}\n`);
	console.log(report(await judge(llm, readCases(file)), args.includes('--verbose')));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main(process.argv.slice(2)).catch((error: unknown) => {
		console.error(describeError(error));
		process.exitCode = 1;
	});
}
