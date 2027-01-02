/**
 * Generates a view-only HTML preview page showing all layout options side by side.
 * No scripts from external sources, no write endpoints, SVG only.
 */
import type { Staying } from './fixed.js';
import type { LayoutOption, Level, LayoutMetrics } from './model.js';
import type { NoteClassification, NotePlacement } from './notes.js';
import { stayingLines } from './options.js';

const COLORS: Readonly<Record<string, string>> = {
	PROCESSOR: '#5b9bd5',
	PROCESS_GROUP: '#70ad47',
	INPUT_PORT: '#ffd966',
	OUTPUT_PORT: '#f4b942',
	FUNNEL: '#ed7d31',
	REMOTE_GROUP: '#a9a9a9',
};

const SCALE = 0.18;
const MAX_SVG_WIDTH = 900;
const MAX_SVG_HEIGHT = 700;

function escape(text: string): string {
	return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function svgForOption(level: Level, option: LayoutOption): string {
	const { nodes, edges, notes } = level;
	const layout = option.layout;

	// Compute bounding box of everything that is placed
	let maxX = -Infinity, maxY = -Infinity, minX = Infinity, minY = Infinity;

	for (const box of [...nodes, ...notes]) {
		const pos = layout.nodes.get(box.key) ?? layout.notes.get(box.key) ?? { x: box.x, y: box.y };

		minX = Math.min(minX, pos.x);
		minY = Math.min(minY, pos.y);
		maxX = Math.max(maxX, pos.x + box.width);
		maxY = Math.max(maxY, pos.y + box.height);
	}

	if (nodes.length === 0) return '<svg width="200" height="100"></svg>';

	const padding = 20;
	const rawW = maxX - minX + 2 * padding;
	const rawH = maxY - minY + 2 * padding;
	const scale = Math.min(SCALE, MAX_SVG_WIDTH / rawW, MAX_SVG_HEIGHT / rawH);
	const svgW = Math.ceil(rawW * scale);
	const svgH = Math.ceil(rawH * scale);

	const cx = (x: number): number => Math.round((x - minX + padding) * scale);
	const cy = (y: number): number => Math.round((y - minY + padding) * scale);
	const cs = (v: number): number => Math.round(v * scale);

	const parts: string[] = [`<svg width="${svgW}" height="${svgH}" xmlns="http://www.w3.org/2000/svg">`, arrowDefs(option.letter)];

	// Notes lie behind everything else, as in NiFi
	for (const note of notes) {
		const pos = layout.notes.get(note.key) ?? { x: note.x, y: note.y };

		parts.push(
			`<rect x="${cx(pos.x)}" y="${cy(pos.y)}" width="${cs(note.width)}" height="${cs(note.height)}" fill="#fff7c9" stroke="#d6c76a"/>`,
			`<text x="${cx(pos.x) + 3}" y="${cy(pos.y) + 9}" font-size="8" fill="#665c1e" font-family="sans-serif">${escape(note.text.slice(0, 24))}</text>`,
		);
	}

	// Draw old positions as faint outlines
	for (const node of nodes) {
		const color = COLORS[node.kind] ?? '#ccc';
		const pos = { x: node.x, y: node.y };

		parts.push(`<rect x="${cx(pos.x)}" y="${cy(pos.y)}" width="${cs(node.width)}" height="${cs(node.height)}" fill="none" stroke="${color}" stroke-dasharray="2,2" opacity="0.35"/>`);
	}

	// Draw connections
	for (const edge of edges) {
		const fromNode = nodes.find(n => n.id === edge.from);
		const toNode = nodes.find(n => n.id === edge.to);

		if (!fromNode || !toNode) continue;

		const fromPos = layout.nodes.get(fromNode.key) ?? { x: fromNode.x, y: fromNode.y };
		const toPos = layout.nodes.get(toNode.key) ?? { x: toNode.x, y: toNode.y };
		const bends = layout.edges.get(edge.key) ?? edge.bends;

		const fx = cx(fromPos.x + fromNode.width / 2);
		const fy = cy(fromPos.y + fromNode.height / 2);
		const tx = cx(toPos.x + toNode.width / 2);
		const ty = cy(toPos.y + toNode.height / 2);

		const bendStr = bends.map(b => `${cx(b.x)},${cy(b.y)}`).join(' ');
		const pathStr = bends.length > 0
			? `M ${fx},${fy} L ${bendStr} L ${tx},${ty}`
			: `M ${fx},${fy} L ${tx},${ty}`;

		parts.push(`<path d="${pathStr}" fill="none" stroke="#555" stroke-width="1.5" marker-end="url(#arrow-${option.letter})"/>`);
	}

	// Draw nodes
	for (const node of nodes) {
		const color = COLORS[node.kind] ?? '#ccc';
		const pos = layout.nodes.get(node.key) ?? { x: node.x, y: node.y };
		const h = cs(node.height), w = cs(node.width), x = cx(pos.x), y = cy(pos.y);
		const label = node.name.slice(0, 20);

		parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3" fill="${color}" stroke="#333" stroke-width="1"/>`);

		if (w > 20 && h > 10) {
			const tx = x + Math.floor(w / 2);
			const ty = y + Math.floor(h / 2) + 3;

			parts.push(`<text x="${tx}" y="${ty}" text-anchor="middle" font-size="9" fill="#111" font-family="sans-serif">${escape(label)}</text>`);
		}
	}

	parts.push('</svg>');

	return parts.join('');
}

function metricsRow(m: LayoutMetrics): string {
	return `${m.overlaps} overlaps · ${m.crossings} crossings · ${m.boxViolations} through boxes · ${m.moved} moved · median ${m.medianMove} px · ${m.canvasWidth}×${m.canvasHeight}`;
}

/** Ids count for the whole page, so each picture has its own. */
function arrowDefs(letter: string): string {
	return `<defs><marker id="arrow-${letter}" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M 0 0 L 6 3 L 0 6 Z" fill="#555"/></marker></defs>`;
}

const CELL = 'style="text-align:left;vertical-align:top;padding:4px 8px"';

/** What the model made of each note, so that the person who chooses can see a wrong guess before anything moves. */
function noteTable({ notes, nodes }: Level, classifications: readonly NoteClassification[], { cannotMove, onFixedBackground }: Staying): string {
	if (classifications.length === 0) return '';

	const rows = classifications.map(({ key, kind, relatedNodeIds, placement, reason, isUnanswered }) => {
		const note = notes.find(candidate => candidate.key === key);
		const isHeld = !note?.canWrite || (kind === 'background' && [...cannotMove, ...onFixedBackground].some(node => relatedNodeIds.includes(node.id)));
		const related = relatedNodeIds.map(id => `${escape(nodes.find(node => node.id === id)?.name ?? '')} <code>${escape(id)}</code>`).join('<br>');
		const cells = [escape((note?.text ?? '').slice(0, 200)), isUnanswered ? 'not classified' : escape(kind), related || 'none', escape(isHeld ? STAYS : suggestion(kind, relatedNodeIds.length, placement)), escape(reason)];

		return `<tr data-note="${escape(note?.id ?? key)}" data-kind="${escape(kind)}">${cells.map(cell => `<td ${CELL}>${cell}</td>`).join('')}</tr>`;
	});

	return `
<h2>Notes, as the model sees them (${classifications.length})</h2>
<table style="border-collapse:collapse;font-size:13px">
  <thead><tr>${['Note', 'Kind', 'Related components', 'Suggested place', 'Reason'].map(title => `<th ${CELL}>${title}</th>`).join('')}</tr></thead>
  <tbody>
  ${rows.join('\n  ')}
  </tbody>
</table>`;
}

const SIDE_WORDS: Readonly<Record<NotePlacement, string>> = { above: 'above', right: 'right of', below: 'below', left: 'left of' };

const STAYS = 'stays where it is';

function suggestion(kind: string, related: number, placement: NotePlacement | undefined): string {
	if (kind === 'uncertain' || related === 0) return STAYS;

	return kind === 'background' ? 'moves with its components, same size' : `${SIDE_WORDS[placement ?? 'right']} the first component, or the next free side`;
}

const NOTHING_STAYS: Staying = { cannotMove: [], onFixedBackground: [] };

export function buildPreviewHtml(
	level: Level,
	currentMetrics: LayoutMetrics,
	options: readonly LayoutOption[],
	noteClassifications: readonly NoteClassification[],
	recommendedLetter: string,
	previewId: string,
	expiresAt: number,
	staying: Staying = NOTHING_STAYS,
): string {
	const expiresIn = Math.max(0, Math.round((expiresAt - Date.now()) / 60_000));

	const optionCards = options.map(opt => {
		const isRec = opt.letter === recommendedLetter;
		const border = isRec ? '2px solid #2e7d32' : '1px solid #ccc';
		const badge = isRec ? ' <span style="color:#2e7d32;font-weight:bold">★ Recommended</span>' : '';

		return `
<div style="border:${border};border-radius:8px;padding:12px;min-width:280px;max-width:920px">
  <h3 style="margin:0 0 4px">${escape(opt.letter)} — ${escape(opt.name)}${badge}</h3>
  <p style="margin:0 0 8px;font-size:13px;color:#555">${escape(metricsRow(opt.metrics))}</p>
  ${svgForOption(level, opt)}
</div>`;
	}).join('\n');

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>NiFi Layout Preview — ${escape(level.name)}</title>
<style>
  body { font-family: sans-serif; margin: 20px; background: #f9f9f9; color: #222; }
  h1 { margin: 0 0 4px }
  .options { display: flex; flex-wrap: wrap; gap: 16px; margin-top: 16px }
</style>
</head>
<body>
<h1>Layout Preview: ${escape(level.name)}</h1>
<p style="color:#666;font-size:13px">
  preview_id: <code>${escape(previewId)}</code> · expires in ${expiresIn} min · view only
</p>
<h2>Current canvas</h2>
<p style="font-size:13px">${escape(metricsRow(currentMetrics))}</p>
${stayingLines(staying).map(line => `<p style="font-size:13px">${escape(line)}</p>\n`).join('')}<h2>Layout options</h2>
<div class="options">
${optionCards}
</div>
${noteTable(level, noteClassifications, staying)}
<p style="margin-top:24px;font-size:12px;color:#999">
  To apply a layout: call <code>nifi_layout_apply</code> with <code>preview_id</code> and your chosen option letter.
  This page is view-only and will expire.
</p>
</body>
</html>`;
}
