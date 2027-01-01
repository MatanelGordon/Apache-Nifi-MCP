import { getBulletins, getGroupFlow, mapLimit, type Bulletin, type NiFiClient } from 'nifi-analyzer';

const MAX_BULLETINS = 1000;
const MAX_PARALLEL_READS = 6;

/** Messages of a group and of everything inside it. NiFi's own filter only knows the group right around a component. */
export async function getBulletinsWithin(client: NiFiClient, groupId: string, limit: number): Promise<Bulletin[]> {
	const all = await getBulletins(client, { limit: MAX_BULLETINS });
	const places = [...new Set(all.flatMap(bulletin => bulletin.groupId ?? []))];
	const isInside = await mapLimit(places, MAX_PARALLEL_READS, async place =>
		place === groupId || (await getGroupFlow(client, place).catch(() => null))?.path.some(crumb => crumb.id === groupId) === true);
	const inside = new Set(places.filter((_, i) => isInside[i]));

	return all.filter(bulletin => bulletin.groupId !== null && inside.has(bulletin.groupId)).slice(-limit);
}
