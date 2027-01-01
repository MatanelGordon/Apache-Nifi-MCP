/** The model server cannot be used. The message says why in plain words and names its address, never the token. */
export class LlmError extends Error {
	override readonly name: string = 'LlmError';
}
