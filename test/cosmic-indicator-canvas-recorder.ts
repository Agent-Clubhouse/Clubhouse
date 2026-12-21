/** Test-only Canvas2D operation recorder shared by the V2 and V3 render suites. */
interface Grad {
  kind: 'grad';
  x: number;
  y: number;
  r1: number;
  stops: Array<{ at: number; alpha: number; css: string }>;
}

interface RecordedOp {
  index: number;
  kind: 'stamp' | 'image' | 'fill' | 'stroke' | 'rect' | 'text';
  x: number;
  y: number;
  r: number;
  alpha: number;
  composite: string;
  style: string | Grad;
  isSprite: boolean;
  /** True when the stamp used a defocus (soft) sprite. */
  soft: boolean;
}

const alphaOf = (style: string | Grad): number => {
  if (typeof style !== 'string') return Math.max(0, ...style.stops.map((s) => s.alpha));
  const m = /rgba\(([^)]+)\)/.exec(style);
  return m ? Number(m[1].split(',')[3]) : 1;
};

export function createRecorder(width: number, height: number) {
  const ops: RecordedOp[] = [];
  let pathArcs: Array<{ x: number; y: number; r: number }> = [];
  const sprites = new Set<unknown>();
  const softSprites = new Set<unknown>();
  const ctx = {
    canvas: { width, height },
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    lineWidth: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    fillStyle: '#000' as string | Grad,
    strokeStyle: '#000' as string | Grad,
    setTransform() {},
    clearRect() {},
    setLineDash() {},
    beginPath() { pathArcs = []; },
    closePath() {},
    save() {},
    restore() {},
    clip() {},
    arc(x: number, y: number, r: number) { pathArcs.push({ x, y, r }); },
    createRadialGradient(_x0: number, _y0: number, _r0: number, x: number, y: number, r1: number): Grad {
      const g: Grad & { addColorStop: (at: number, css: string) => void } = {
        kind: 'grad',
        x,
        y,
        r1,
        stops: [],
        addColorStop: (at, css) => { g.stops.push({ at, alpha: alphaOf(css), css }); },
      };
      return g;
    },
    fill() {
      const a = pathArcs[0] ?? { x: 0, y: 0, r: 0 };
      ops.push({
        index: ops.length,
        kind: 'fill',
        x: a.x,
        y: a.y,
        r: a.r,
        alpha: ctx.globalAlpha * alphaOf(ctx.fillStyle),
        composite: ctx.globalCompositeOperation,
        style: ctx.fillStyle,
        isSprite: false,
        soft: false,
      });
    },
    stroke() {
      const a = pathArcs[0] ?? { x: 0, y: 0, r: 0 };
      ops.push({
        index: ops.length,
        kind: 'stroke',
        x: a.x,
        y: a.y,
        r: a.r + ctx.lineWidth / 2,
        alpha: ctx.globalAlpha * alphaOf(ctx.strokeStyle),
        composite: ctx.globalCompositeOperation,
        style: ctx.strokeStyle,
        isSprite: false,
        soft: false,
      });
    },
    fillRect(x: number, y: number, w: number, h: number) {
      ops.push({
        index: ops.length,
        kind: 'rect',
        x: x + w / 2,
        y: y + h / 2,
        r: Math.hypot(w, h) / 2,
        alpha: ctx.globalAlpha * alphaOf(ctx.fillStyle),
        composite: ctx.globalCompositeOperation,
        style: ctx.fillStyle,
        isSprite: false,
        soft: false,
      });
    },
    fillText(_t: string, x: number, y: number) {
      ops.push({
        index: ops.length,
        kind: 'text',
        x,
        y,
        r: 10,
        alpha: ctx.globalAlpha * alphaOf(ctx.fillStyle),
        composite: ctx.globalCompositeOperation,
        style: ctx.fillStyle,
        isSprite: false,
        soft: false,
      });
    },
    drawImage(img: unknown, x: number, y: number, w: number, h: number) {
      const isSprite = sprites.has(img);
      ops.push({
        index: ops.length,
        kind: isSprite ? 'stamp' : 'image',
        x: x + w / 2,
        y: y + h / 2,
        r: w / 2,
        alpha: ctx.globalAlpha,
        composite: ctx.globalCompositeOperation,
        style: '',
        isSprite,
        soft: softSprites.has(img),
      });
    },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, ops, sprites, softSprites };
}
