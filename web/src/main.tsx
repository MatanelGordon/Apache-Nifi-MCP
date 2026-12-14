import '@analyzer/styles/common.js';
import './styles.css';
import { ErrorBoundary } from '@analyzer/components/error-boundary.js';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.js';

const root = document.getElementById('root');
if (!root) throw new Error('The page has no #root element.');
createRoot(root).render(
	<StrictMode>
		<ErrorBoundary><App /></ErrorBoundary>
	</StrictMode>
);
