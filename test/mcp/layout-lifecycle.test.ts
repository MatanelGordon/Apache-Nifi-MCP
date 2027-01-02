/** How often a layout preview can be applied and undone, as an AI client sees it. */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { useResources } from '../../nifi-analyzer/test/support/cleanup.js';
import { setUpLayoutTools } from '../support/layout-tools.js';

const resources = useResources();

describe('the life of a layout preview: the tools', () => {
	it('apply a preview once, and not again after its undo, which can still be repeated', async () => {
		const { preview, apply, nifi } = await setUpLayoutTools(resources);
		const { id } = await preview();

		expect(await apply(id, 'B')).toMatchObject({ isError: false });
		expect(await apply(id, 'original')).toMatchObject({ isError: false });
		const sent = nifi.changes.length;

		for (const option of ['B', 'C']) expect(await apply(id, option)).toMatchObject({ isError: true, text: expect.stringContaining('already used') });

		expect(await apply(id, 'original')).toMatchObject({ isError: false });
		expect(nifi.changes).toHaveLength(sent);
		expect(await apply((await preview()).id, 'B')).toMatchObject({ isError: false });
	});

	it('not apply a preview again after a run that stopped halfway was undone', async () => {
		const { preview, apply, nifi, ids } = await setUpLayoutTools(resources);
		const { id } = await preview();

		nifi.fail({ method: 'PUT', path: new RegExp(`/${ids.auditId}$`), status: 403, body: 'No.' });
		const stopped = await apply(id, 'B');

		expect(stopped).toMatchObject({ isError: true, text: expect.stringMatching(/^- Moved /m) });
		nifi.recover();
		expect(await apply(id, 'original')).toMatchObject({ isError: false });
		const sent = nifi.changes.length;

		expect(await apply(id, 'B')).toMatchObject({ isError: true, text: expect.stringContaining('already used') });
		expect(nifi.changes).toHaveLength(sent);
	});

	it('let only one of two calls at the same time apply a preview, and undo that one completely', async () => {
		const { preview, apply, nifi, services } = await setUpLayoutTools(resources);
		const first = await preview();
		const fingerprintOf = (id: string) => services.previews.get(id)?.result.level.fingerprint;
		const before = fingerprintOf(first.id);

		// Slow enough that both would read the canvas before either moves anything.
		nifi.fail({ method: 'GET', path: /^\/flow\/process-groups\//, delayMs: 50 });
		const answers = await Promise.all([apply(first.id, 'B'), apply(first.id, 'C')]);

		expect(answers.filter(({ isError }) => !isError)).toHaveLength(1);
		expect(answers.find(({ isError }) => isError)?.text).toContain('already used');
		nifi.recover();
		expect(await apply(first.id, 'original')).toMatchObject({ isError: false });
		expect(before).toBeDefined();
		expect(fingerprintOf((await preview()).id)).toBe(before);
	});

	it('leave a preview usable when nothing moved, and offer no undo for it', async () => {
		const { preview, apply, nifi, ids } = await setUpLayoutTools(resources);
		const { id } = await preview();

		nifi.fail({ method: 'PUT', path: /./, status: 403, body: 'No.' });
		const refused = await apply(id, 'B');

		expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('Nothing was moved') });
		expect(refused.text).not.toMatch(/undo/i);
		expect(await apply(id, 'original')).toMatchObject({ isError: true, text: expect.stringContaining('No undo record') });
		nifi.recover();

		nifi.fail({ method: 'GET', path: new RegExp(`^/flow/process-groups/${ids.deliverId}$`), status: 403, body: 'No.' });
		expect(await apply(id, 'B')).toMatchObject({ isError: true });
		nifi.recover();
		expect(await apply(id, 'B')).toMatchObject({ isError: false });
	});

	it('count a move whose answer got lost as one: the preview is used, and can be undone', async () => {
		const { preview, apply, nifi } = await setUpLayoutTools(resources);
		const { id } = await preview();

		nifi.fail({ method: 'PUT', path: /./, status: 504, body: 'Too slow.' });
		expect(await apply(id, 'B')).toMatchObject({ isError: true, text: expect.stringContaining('option "original"') });
		nifi.recover();
		expect(await apply(id, 'B')).toMatchObject({ isError: true, text: expect.stringContaining('already used') });
		expect(await apply(id, 'original')).toMatchObject({ isError: false });
	});

	it('say that nothing moved when everything is in its place already', async () => {
		const { preview, apply, nifi } = await setUpLayoutTools(resources);

		await apply((await preview()).id, 'B');
		const { id } = await preview();
		const sent = nifi.changes.length;
		const again = await apply(id, 'B');

		expect(again).toMatchObject({ isError: false, text: expect.stringContaining('Nothing was moved') });
		expect(again.text).not.toMatch(/undo/i);
		expect(nifi.changes).toHaveLength(sent);
		expect(await apply(id, 'C')).toMatchObject({ isError: false });
	});

	it('refuse a damaged undo file and move nothing', async () => {
		const { preview, apply, nifi, ids, services } = await setUpLayoutTools(resources);
		const { id } = await preview();

		await apply(id, 'B');
		const sent = nifi.changes.length;

		writeFileSync(join(services.config.dataDir, `layout-undo-${id}.json`), JSON.stringify({
			previewId: id, groupId: ids.deliverId, nifiUrl: nifi.url, user: '', createdAt: Date.now(), nodes: [{ nodeId: ids.slowId, x: 1, y: 2 }, null], connections: [], notes: [],
		}));
		expect(await apply(id, 'original')).toMatchObject({ isError: true, text: expect.stringContaining('No undo record') });
		expect(nifi.changes).toHaveLength(sent);
	});
});
