/** In-memory model of one NiFi canvas level, used by all layout algorithms. */
import type { Point } from 'nifi-analyzer';
import { MAX_BENDS } from '../nifi/positions.js';

export type NodeKind = 'PROCESSOR' | 'PROCESS_GROUP' | 'INPUT_PORT' | 'OUTPUT_PORT' | 'FUNNEL' | 'REMOTE_GROUP';

export interface Node {
	readonly key: string;
	readonly id: string;
	readonly kind: NodeKind;
	readonly name: string;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly version: number;
	/** Whether this user may change it, which takes the right to read it too. */
	readonly canWrite: boolean;
}

/** A remote process group is nothing `move_components` can move, and neither is what this user may not change. */
export const isMovable = ({ kind, canWrite }: Node): boolean => canWrite && kind !== 'REMOTE_GROUP';

export interface Edge {
	readonly key: string;
	readonly id: string;
	/** ID of the source node on this canvas: the child group when the source is a port in it. */
	readonly from: string;
	/** ID of the destination node on this canvas, in the same way. */
	readonly to: string;
	readonly bends: readonly Point[];
	readonly labelIndex: number;
	readonly version: number;
	/** Whether this user may change it, which takes the right to read it too. */
	readonly canWrite: boolean;
}

/** With more bends than this, `move_components` could change the connection, but an undo could not give them back. */
export const hasTooManyBends = ({ bends }: Edge): boolean => bends.length > MAX_BENDS;

/** Whether a layout may give it other bends. Otherwise it keeps its own, also when an end of it moves. */
export const canBend = (edge: Edge): boolean => edge.canWrite && !hasTooManyBends(edge);

export interface Note {
	readonly key: string;
	readonly id: string;
	readonly text: string;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly version: number;
	/** Whether this user may change it, which takes the right to read it too. */
	readonly canWrite: boolean;
}

/** As it is in the flow, so quote it before you show it. */
export const nameOfNote = ({ text, id }: Note): string => text.slice(0, 40) || id;

export interface Level {
	readonly groupId: string;
	readonly name: string;
	readonly path: string;
	readonly fingerprint: string;
	/** Under version control, itself or as a part of a group that is. */
	readonly isVersioned: boolean;
	readonly nodes: readonly Node[];
	readonly edges: readonly Edge[];
	readonly notes: readonly Note[];
}

/** The result of one layout option: new positions for nodes, edges, and notes. */
export interface Layout {
	/** node.key -> new top-left position */
	readonly nodes: ReadonlyMap<string, Point>;
	/** edge.key -> new bend points */
	readonly edges: ReadonlyMap<string, readonly Point[]>;
	/** note.key -> new top-left position */
	readonly notes: ReadonlyMap<string, Point>;
}

export type OptionLetter = 'B' | 'C' | 'D';

export interface LayoutOption {
	readonly letter: OptionLetter;
	readonly name: string;
	readonly layout: Layout;
	readonly metrics: LayoutMetrics;
}

export interface LayoutMetrics {
	readonly overlaps: number;
	readonly crossings: number;
	readonly boxViolations: number;
	readonly moved: number;
	readonly medianMove: number;
	readonly canvasWidth: number;
	readonly canvasHeight: number;
}
