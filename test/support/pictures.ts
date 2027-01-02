/** Reads the pictures of a layout preview page, to tell whether they show all that is drawn. */
export interface Picture { readonly width: number; readonly height: number; readonly xs: readonly number[]; readonly ys: readonly number[] }

/** The size of each picture, and every place it draws at, without the arrow heads. */
export function picturesIn(html: string): readonly Picture[] {
	return [...html.matchAll(/<svg width="(\d+)" height="(\d+)"[^>]*>(.*?)<\/svg>/gs)].map(([, width, height, content = '']) => {
		const drawn = content.replace(/<defs>.*?<\/defs>/s, '');
		const boxes = [...drawn.matchAll(/<rect x="(-?\d+)" y="(-?\d+)" width="(\d+)" height="(\d+)"/g)].map(match => match.slice(1).map(Number) as [number, number, number, number]);
		const points = [...drawn.matchAll(/<path d="([^"]+)"/g)].flatMap(([, line = '']) => [...line.matchAll(/(-?\d+),(-?\d+)/g)].map(match => match.slice(1).map(Number) as [number, number]));

		return {
			width: Number(width), height: Number(height),
			xs: [...boxes.flatMap(([x, , w]) => [x, x + w]), ...points.map(([x]) => x)],
			ys: [...boxes.flatMap(([, y, , h]) => [y, y + h]), ...points.map(([, y]) => y)],
		};
	});
}

/** What is cut off or too large. One pixel has to be left at each side, or half of a line at the edge would still be hidden. */
export const problemsOf = (all: readonly Picture[]): readonly string[] => all.flatMap(({ width, height, xs, ys }) => [
	...Math.min(...xs) < 1 ? [`left: ${Math.min(...xs)}`] : [],
	...Math.min(...ys) < 1 ? [`top: ${Math.min(...ys)}`] : [],
	...Math.max(...xs) > width - 1 ? [`right: ${Math.max(...xs)} of ${width}`] : [],
	...Math.max(...ys) > height - 1 ? [`bottom: ${Math.max(...ys)} of ${height}`] : [],
	...width > 900 || height > 700 ? [`size: ${width}x${height}`] : [],
]);
