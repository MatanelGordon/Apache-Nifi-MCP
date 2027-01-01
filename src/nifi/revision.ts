/**
 * What every change to NiFi needs: the latest revision of what it changes, and care with an
 * answer that got lost on the way back.
 */
import { randomUUID } from 'node:crypto';
import { mayHaveHappened, type NiFiClient, NiFiError } from 'nifi-analyzer';

/** Names this server in NiFi's revisions, so NiFi can tell its own edits from those of others. */
export const CLIENT_ID = randomUUID();

/** The revision of something that does not exist yet. */
export const NEW_REVISION = { version: 0, clientId: CLIENT_ID } as const;

export interface Revision { readonly version: number; readonly clientId: string }
export interface RevisionedEntity { readonly id?: string; readonly revision?: { readonly version?: number } }

/** NiFi rejects a change that does not carry the latest revision, so it is read right before. */
export async function currentRevision(client: NiFiClient, path: string): Promise<Revision> {
	const { revision } = await client.get<RevisionedEntity>(path);

	return { version: revision?.version ?? 0, clientId: CLIENT_ID };
}

/** The answer to a change can get lost on the way back. Then nobody should simply try it again. */
export async function change<T>(work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (error) {
		if (!(error instanceof NiFiError) || !mayHaveHappened(error)) throw error;

		throw new NiFiError(error.kind, `${error.message} NiFi may have made this change all the same. Look in NiFi before you repeat it.`, error.status, { cause: error });
	}
}

/** A confirmed change must use the checked revision so an intervening edit causes a conflict. */
export async function putWithRevision<T>(client: NiFiClient, path: string, body: object, target = path, checked?: number): Promise<T> {
	const revision = checked === undefined ? await currentRevision(client, path) : { version: checked, clientId: CLIENT_ID };

	return change(client.put<T>(target, { ...body, revision }));
}
