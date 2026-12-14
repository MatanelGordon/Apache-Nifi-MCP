import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { WEB_ALIAS } from './aliases.js';

const SERVER = process.env.NIFI_MCP_SERVER ?? 'http://localhost:3001';
const folder = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
	root: folder('web'),
	plugins: [react()],
	resolve: {
		alias: WEB_ALIAS,
		dedupe: ['react', 'react-dom'],
	},
	build: {
		outDir: folder('dist/web'),
		emptyOutDir: true,
		// Small files would otherwise become data: addresses, which the page's security policy refuses for fonts.
		assetsInlineLimit: 0,
	},
	server: {
		port: 5174,
		proxy: Object.fromEntries(['/api', '/mcp'].map(path => [path, SERVER])),
		fs: { allow: [folder('.')] },
	},
});
