/**
 * In-memory store for layout previews. Each preview holds the computed layout options,
 * the canvas fingerprint, and who requested it. Expires after a configurable TTL, or earlier when
 * newer ones need the room. An undo does not need it: its record is on disk (see `layout/undo.ts`).
 *
 * A preview can be applied once; after that its id only serves to undo. Who applies it claims it
 * first, and gives it back only when nothing can have moved. An undo does not give it back.
 * Shared across all connections to the server (like the plans store).
 */
import { randomUUID } from 'node:crypto';
import type { LayoutPreviewResult } from '../layout/options.js';

/** As many as plans by default. Each preview holds a whole canvas and its page, so these limits are fixed. */
export const MAX_PREVIEWS_PER_USER = 20;
/** For the whole process, whoever asked for them. */
export const MAX_PREVIEWS = 100;

export interface LayoutPreview {
	readonly id: string;
	readonly nifiUrl: string;
	readonly user: string;
	readonly result: LayoutPreviewResult;
	readonly expires: number;
	/** Being applied, or applied before. */
	readonly claimed: boolean;
}

export interface Previews {
	save(nifiUrl: string, user: string, result: LayoutPreviewResult): string;
	get(id: string): LayoutPreview | null;
	/** Reserves the preview for one apply. False when it is unknown, expired or claimed already. */
	claim(id: string): boolean;
	/** Gives a claimed preview back, for a run in which nothing can have moved. */
	release(id: string): void;
	close(): void;
}

/** `onForget` lets go of what else is kept for a preview, such as its page. */
export function createPreviews(ttlMs: number, onForget: (id: string) => void = () => {}): Previews {
	const store = new Map<string, { readonly preview: LayoutPreview; readonly timer: NodeJS.Timeout }>();

	function forget(id: string): void {
		clearTimeout(store.get(id)?.timer);
		store.delete(id);
		onForget(id);
	}

	function get(id: string): LayoutPreview | null {
		const entry = store.get(id);

		if (!entry || entry.preview.expires <= Date.now()) {
			forget(id);

			return null;
		}

		return entry.preview;
	}

	function setClaimed(id: string, claimed: boolean): void {
		const entry = store.get(id);

		if (entry) store.set(id, { ...entry, preview: { ...entry.preview, claimed } });
	}

	return {
		save(nifiUrl, user, result) {
			// As for plans: at both limits, removing this user's oldest one already makes room.
			const own = [...store.values()].filter(({ preview }) => preview.nifiUrl === nifiUrl && preview.user === user);

			if (own.length >= MAX_PREVIEWS_PER_USER) forget(own[0]!.preview.id);

			const oldest = store.keys().next().value;

			if (store.size >= MAX_PREVIEWS && oldest) forget(oldest);

			const id = randomUUID();
			const expires = Date.now() + ttlMs;
			const preview: LayoutPreview = { id, nifiUrl, user, result, expires, claimed: false };
			const timer = setTimeout(() => { forget(id); }, ttlMs).unref();

			store.set(id, { preview, timer });

			return id;
		},

		get,

		// Without an await in it, so two calls at the same time cannot both get it.
		claim(id) {
			const preview = get(id);

			if (!preview || preview.claimed) return false;

			setClaimed(id, true);

			return true;
		},

		release(id) {
			setClaimed(id, false);
		},

		close() {
			for (const id of store.keys()) forget(id);
		},
	};
}
