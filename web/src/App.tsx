import { ErrorBoundary } from '@analyzer/components/error-boundary.js';
import { useAddress } from '@analyzer/hooks/use-address.js';
import { useResource } from '@analyzer/hooks/use-resource.js';
import { Header } from '@analyzer/shell/Header.js';
import { SessionGate, type Access } from '@analyzer/signin/SessionGate.js';
import { useEffect, type ReactElement } from 'react';
import type { AppInfo } from '../../src/shared/api.js';
import { api } from './api.js';
import { ChangesPage } from './changes/ChangesPage.js';
import { waitingOf } from './changes/order.js';
import { WaitingChange } from './changes/WaitingChange.js';
import { ConnectPage } from './connect/ConnectPage.js';
import { linkTo, pageAt } from './pages.js';

const NAME = 'NiFi MCP';
/** Also in a hidden tab, where the number in its title is what tells a person that an AI client waits. */
const CHANGES = { everyMs: 3000, everyMsWhenHidden: 12_000 };

export function App(): ReactElement {
	return (
		<SessionGate name={NAME} purpose="Let an AI client work with your flow, and approve what it changes." loadApp={api.app}>
			{(app, access) => <SignedIn key={access.session.key} app={app} access={access} />}
		</SessionGate>
	);
}

function SignedIn({ app, access }: { readonly app: AppInfo; readonly access: Access }): ReactElement {
	const page = pageAt(useAddress().pathname);
	const changes = useResource('changes', signal => api.changes(signal), CHANGES);
	const waiting = waitingOf(changes.data);

	useEffect(() => {
		document.title = `${waiting.length > 0 ? `(${waiting.length}) ` : ''}${page === 'changes' ? 'Changes' : 'Connect AI'} · ${NAME}`;
	}, [page, waiting.length]);

	return (
		<div className="shell">
			<Header
				name={NAME} home={linkTo('changes')} access={access}
				items={[
					{ label: 'Changes', icon: 'changes', link: linkTo('changes'), isCurrent: page === 'changes', waiting: waiting.length },
					{ label: 'Connect AI', icon: 'connect', link: linkTo('connect'), isCurrent: page === 'connect' },
				]}
			/>
			{page !== 'changes' && waiting[0] && <WaitingChange change={waiting[0]} others={waiting.length - 1} />}
			<main className="shell-main">
				<ErrorBoundary key={page}>
					{page === 'changes' ? <ChangesPage changes={changes} approval={app.approval} /> : <ConnectPage approval={app.approval} />}
				</ErrorBoundary>
			</main>
		</div>
	);
}
