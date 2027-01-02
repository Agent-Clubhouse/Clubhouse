import DOMPurify from 'dompurify';

/** SVG elements safe for rendering plugin icons. */
const SVG_ALLOWED_TAGS = [
  'svg', 'path', 'circle', 'rect', 'ellipse', 'line', 'polyline', 'polygon',
  'g', 'defs', 'clipPath', 'mask', 'use',
  'text', 'tspan',
  'linearGradient', 'radialGradient', 'stop',
];

/** SVG presentation attributes safe for plugin icons. */
const SVG_ALLOWED_ATTR = [
  'viewBox', 'width', 'height', 'fill', 'stroke', 'stroke-width',
  'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset',
  'd', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'x1', 'x2', 'y', 'y1', 'y2',
  'points', 'transform', 'opacity', 'fill-opacity', 'stroke-opacity',
  'xmlns', 'clip-path', 'clip-rule', 'fill-rule', 'mask', 'id',
  'offset', 'stop-color', 'stop-opacity', 'gradientUnits', 'gradientTransform',
  'text-anchor', 'font-size', 'font-family', 'font-weight',
];

const SVG_CACHE_MAX = 256;
const SVG_CACHE_MAX_CHARS = 16_384;
const svgCache = new Map<string, string>();

/**
 * Sanitize an SVG string for safe use with dangerouslySetInnerHTML.
 * Uses an allowlist of SVG elements and presentation attributes — blocks
 * foreignObject, script, style, image, a, animate*, and all event handlers.
 * Results for typical icon SVGs are cached (bounded LRU) so repeated renders
 * across canvas cards, menus, and plugin tabs avoid redundant DOMPurify passes.
 */
export function sanitizeSvg(svg: string): string {
  const hit = svgCache.get(svg);
  if (hit !== undefined) {
    svgCache.delete(svg);
    svgCache.set(svg, hit);
    return hit;
  }
  const clean = DOMPurify.sanitize(svg, {
    ALLOWED_TAGS: SVG_ALLOWED_TAGS,
    ALLOWED_ATTR: SVG_ALLOWED_ATTR,
    ALLOW_DATA_ATTR: false,
  });
  if (svg.length <= SVG_CACHE_MAX_CHARS) {
    if (svgCache.size >= SVG_CACHE_MAX) svgCache.delete(svgCache.keys().next().value!);
    svgCache.set(svg, clean);
  }
  return clean;
}

/** For tests. */
export function clearSanitizedSvgCache(): void {
  svgCache.clear();
}
