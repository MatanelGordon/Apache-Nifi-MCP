import { Empty, Failure, Loading } from '@analyzer/components/feedback.js';
import type { Resource } from '@analyzer/hooks/use-resource.js';
import { useEffect, useState, type ReactElement } from 'react';
import type { AppInfo, ChangeRequest } from '../../../src/shared/api.js';
import { linkTo } from '../pages.js';
import { ChangeCard } from './ChangeCard.js';
import { arrange, keep } from './order.js';

interface ChangesPageProps { readonly changes: Resource<ChangeRequest[]>; readonly approval: AppInfo['approval'] }

export function ChangesPage({ changes, approval }: ChangesPageProps): ReactElement {
	const [kept, setKept] = useState<ReadonlySet<string>>(new Set());
	useEffect(() => setKept(current => keep(current, changes.data ?? [])), [changes.data]);
	const { open, closed } = arrange(changes.data ?? [], kept);
	const isWaiting = open.some(change => change.state === 'waiting');
	return (
		<div className="page">
			<header className="page-head">
				<h1>Changes</h1>
				<p className="muted">
					An AI client can ask to change NiFi. Nothing happens until you approve it{approval === 'web' ? ' on this page.' : ', here or in the client.'}
				</p>
			</header>
			<Failure error={changes.error} onRetry={changes.reload} />
			{!changes.data && !changes.error && <Loading />}
			{changes.data?.length === 0 && (
				<Empty icon="changes" title="No requests yet">
					<p>Connect an AI client, then ask it to start, stop, enable or disable components, create process groups, import flows or connect them.</p>
					<a className="button primary" {...linkTo('connect')}>Connect an AI client</a>
				</Empty>
			)}
			{open.length > 0 && (
				<section className="stack"><h2>{isWaiting ? 'Waiting for you' : 'Just now'}</h2>{open.map(change => <ChangeCard key={change.id} change={change} onDecided={changes.reload} isInPlace />)}</section>
			)}
			{closed.length > 0 && <section className="stack"><h2>Earlier</h2>{closed.map(change => <ChangeCard key={change.id} change={change} onDecided={changes.reload} />)}</section>}
		</div>
	);
}
