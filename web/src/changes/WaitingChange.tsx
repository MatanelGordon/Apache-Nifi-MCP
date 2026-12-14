import { plural } from '@analyzer/format.js';
import { Icon } from '@analyzer/icons.js';
import type { ReactElement } from 'react';
import type { ChangeRequest } from '../../../src/shared/api.js';
import { linkTo } from '../pages.js';

/** Shown on every page, because the AI client is waiting for an answer. */
export function WaitingChange({ change, others }: { readonly change: ChangeRequest; readonly others: number }): ReactElement {
	const [first] = change.steps;
	const more = change.steps.length - 1;
	return (
		<section className="waiting-banner" aria-live="polite">
			<Icon name="clock" size={18} />
			<p>
				<strong>The AI client “{change.requestedBy}” asks to change NiFi.</strong>{' '}
				{first?.summary}{more > 0 && ` and ${plural(more, 'more step')}`}{others > 0 && ` (${plural(others, 'more request')})`}
			</p>
			<a className="button small" {...linkTo('changes')}>Review</a>
		</section>
	);
}
