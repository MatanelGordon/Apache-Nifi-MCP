/** Everything that has a place on one level of the canvas, and how it can be named. Groups inside it count as one box. */
import type { Endpoint, GroupFlow, Point } from 'nifi-analyzer';
import { ChangeError, kindName, quoteName } from '../changes/resolve.js';
import { showBends, showPoint, type MovableKind } from '../nifi/positions.js';
import { arrow, groupNames } from './format.js';

interface Item {
	readonly id: string;
	/** Such as processor “Slow enrich”, without the group, which is the same for all of them. */
	readonly text: string;
	/** What it can be called, besides its id. */
	readonly names: readonly string[];
}
export interface PlacedItem extends Item { readonly kind: MovableKind; readonly position: Point; readonly isRunning: boolean }
export interface ArrowItem extends Item {
	readonly kind: 'CONNECTION';
	readonly bends: readonly Point[];
	/** The names of both ends. */
	readonly ends: readonly [readonly string[], readonly string[]];
}
export type CanvasItem = PlacedItem | ArrowItem;

const MAX_LISTED = 10;

/** A name this user may not view is no name, so only the id leads to such a component. */
const nameOf = ({ readable, name }: { readonly readable: boolean; readonly name: string }): readonly string[] => readable ? [name] : [];

export function canvasItems(flow: GroupFlow): readonly CanvasItem[] {
	const groups = groupNames(flow);
	const endNames = (end: Endpoint): string[] => [groups.get(end.groupId), end.name].filter(part => part !== undefined);

	return [
		...flow.groups.map((g): PlacedItem => ({ kind: g.kind, id: g.id, names: nameOf(g), text: `${kindName(g.kind)} ${quoteName(g.name)}`, position: g.position, isRunning: g.running > 0 })),
		...[...flow.processors, ...flow.ports].map((c): PlacedItem => ({ kind: c.kind, id: c.id, names: nameOf(c), text: `${kindName(c.kind)} ${quoteName(c.name)}`, position: c.position, isRunning: c.status === 'Running' })),
		...flow.funnels.map(({ id, position }): PlacedItem => ({ kind: 'FUNNEL', id, names: ['funnel'], text: `funnel (id ${id})`, position, isRunning: false })),
		...flow.labels.map(({ id, text, x, y }): PlacedItem => ({ kind: 'LABEL', id, names: ['label', text], text: `label ${quoteName(text)} (id ${id})`, position: { x, y }, isRunning: false })),
		...flow.connections.map((c): ArrowItem => {
			const from = endNames(c.source);
			const to = endNames(c.destination);
			const [source, destination] = [from.join(' / '), to.join(' / ')];

			return {
				kind: 'CONNECTION', id: c.id, bends: c.bends, ends: [[...from, c.source.id], [...to, c.destination.id]],
				// As show_group prints it, and as people write it.
				names: c.readable ? [arrow({ ...c, queuedCount: 0 }, groups), `${source} -> ${destination}`, `${source} to ${destination}`] : [],
				text: `connection from ${quoteName(source)} to ${quoteName(destination)} (id ${c.id})`,
			};
		}),
	];
}

/** Lower case, with one way to write the slashes of a path. */
const plain = (text: string): string => text.trim().toLowerCase().split(/\s*\/\s*/).join(' / ');

/**
 * Exactly one thing on this level, by id, name or path. Looked up only here, so that a name somewhere
 * else in the flow is never taken for it.
 */
export function findOnCanvas(flow: GroupFlow, items: readonly CanvasItem[], reference: string): CanvasItem {
	const wanted = plain(reference);
	const byId = items.find(item => item.id === reference.trim().toLowerCase());

	if (byId) return byId;

	const exact = items.filter(item => item.names.some(name => name.trim().toLowerCase() === reference.trim().toLowerCase()));
	const matches = exact.length > 0 ? exact : items.filter(item => item.names.some(name => isPathTo(flow, name, wanted)));
	const [first, ...others] = matches;

	if (first && others.length === 0) return first;

	if (first) throw new ChangeError(`${quoteName(reference)} fits several things here. Use the id: ${matches.slice(0, MAX_LISTED).map(item => `${item.text}, id ${item.id}`).join('; ')}${matches.length > MAX_LISTED ? '; and more' : ''}`);

	throw new ChangeError(`There is no ${quoteName(reference)} directly in this group. Look with show_group, and give the group it is in as group.`);
}

/** “Deliver / Slow enrich”, “NiFi Flow / Deliver / Slow enrich” and “root / Deliver / Slow enrich” all lead to it. */
function isPathTo(flow: GroupFlow, name: string, wanted: string): boolean {
	const [root = '', ...inner] = flow.path.map(crumb => crumb.name);

	return [root, 'root'].some(top => ` / ${plain([top, ...inner, name].join(' / '))}`.endsWith(` / ${wanted}`));
}

/** Where everything is, for whoever wants to move it. */
export function canvasOutline(flow: GroupFlow): string {
	const lines = canvasItems(flow).map(item => `- ${item.text}: ${item.kind === 'CONNECTION' ? `bends ${showBends(item.bends)}` : showPoint(item.position)}`);

	return lines.length === 0 ? '' : `## Positions (x, y of the top left corner)\n${lines.join('\n')}`;
}
