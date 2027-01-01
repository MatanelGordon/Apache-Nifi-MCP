import { describe, expect, it } from 'vitest';
import type { GroupFlow, Point } from 'nifi-analyzer';
import { freePosition } from '../../src/changes/layout.js';
import { aFlow, aGroup, aPort, aProcessor } from '../../nifi-analyzer/test/support/models.js';

const GROUP = { width: 384, height: 176 };
const PROCESSOR = { width: 352, height: 128 };

const covers = (a: Point, aSize: typeof GROUP, b: Point, bSize: typeof GROUP): boolean =>
	a.x < b.x + bSize.width && b.x < a.x + aSize.width && a.y < b.y + bSize.height && b.y < a.y + aSize.height;

describe('the spot for a new component', () => {
	it('is the origin of an empty canvas', () => {
		expect(freePosition(aFlow(), 'group')).toEqual({ x: 0, y: 0 });
	});

	it('is next to what is there, in reading order', () => {
		const first = aGroup({ id: 'a', position: { x: 100, y: 200 } });
		const second = freePosition(aFlow({ groups: [first] }), 'group');

		expect(second.y).toBe(200);
		expect(second.x).toBeGreaterThan(100 + GROUP.width);
	});

	it('never covers another component, however many are added', () => {
		let flow: GroupFlow = aFlow({ processors: [aProcessor({ id: 'p', position: { x: -300, y: -50 } }), aProcessor({ id: 'q', position: { x: 433, y: 333 } })] });

		for (let i = 0; i < 20; i++) {
			const spot = freePosition(flow, 'group');

			expect(flow.groups.some(group => covers(spot, GROUP, group.position, GROUP))).toBe(false);
			expect(flow.processors.some(processor => covers(spot, GROUP, processor.position, PROCESSOR))).toBe(false);
			flow = { ...flow, groups: [...flow.groups, aGroup({ id: `g${i}`, position: spot })] };
		}
	});

	it('puts processors on a grid of 400 by 200 pixels, left to right, four in a row', () => {
		let flow: GroupFlow = aFlow();

		for (let i = 0; i < 6; i++) flow = { ...flow, processors: [...flow.processors, aProcessor({ id: `p${i}`, position: freePosition(flow, 'processor') })] };

		expect(flow.processors.map(({ position }) => [position.x, position.y])).toEqual([[0, 0], [400, 0], [800, 0], [1200, 0], [0, 200], [400, 200]]);
	});

	it('never lets a processor cover what somebody placed off the grid, such as a wide label', () => {
		const label = { id: 'l', x: 350, y: 100, text: '', width: 300, height: 90, color: null };
		const group = aGroup({ id: 'g', position: { x: 799, y: -10 } });
		let flow: GroupFlow = aFlow({ groups: [group], labels: [label] });

		for (let i = 0; i < 12; i++) {
			const spot = freePosition(flow, 'processor');

			expect(covers(spot, PROCESSOR, label, label)).toBe(false);
			expect(covers(spot, PROCESSOR, group.position, GROUP)).toBe(false);
			expect(flow.processors.some(processor => covers(spot, PROCESSOR, processor.position, PROCESSOR))).toBe(false);
			flow = { ...flow, processors: [...flow.processors, aProcessor({ id: `p${i}`, position: spot })] };
		}
	});

	it('also avoids ports, funnels, labels and remote groups', () => {
		const occupied = { x: 0, y: 0 };
		const flows: readonly GroupFlow[] = [
			aFlow({ ports: [aPort({ id: 'p', position: occupied })] }),
			aFlow({ funnels: [{ id: 'f', position: occupied }] }),
			aFlow({ labels: [{ id: 'l', ...occupied, text: '', width: 150, height: 150, color: null }] }),
			aFlow({ remoteGroups: [{ id: 'r', readable: true, name: 'r', position: occupied, targetUri: '', transmitting: false }] }),
		];

		for (const flow of flows) expect(freePosition(flow, 'port')).not.toEqual(occupied);
	});

	it('is below everything when the whole grid is taken', () => {
		const wall = { id: 'l', x: 0, y: 0, text: '', width: 100_000, height: 1_000_000, color: null };

		expect(freePosition(aFlow({ labels: [wall] }), 'group').y).toBeGreaterThan(1_000_000);
	});
});
