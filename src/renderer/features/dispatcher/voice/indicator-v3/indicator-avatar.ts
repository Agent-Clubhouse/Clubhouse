import { rgbCss } from '../indicator/indicator-palette';
import type { IndicatorV2Palette } from '../indicator-v2/indicator-v2-palette';
import type { IndicatorV2Layout } from '../indicator-v2/indicator-v2-state';

/**
 * Draw the opaque avatar disc (solid backdrop-matched backing so transparent PNGs
 * occlude rear dust completely, followed by the clipped picture or initials and a subtle rim).
 */
export function drawAvatarDisc(
  ctx: CanvasRenderingContext2D,
  L: IndicatorV2Layout,
  pal: IndicatorV2Palette,
  img: HTMLImageElement | null,
  initials?: string,
): void {
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 1;

  // Opaque backing circle: guarantees rear dust never bleeds through transparent PNG avatars.
  ctx.fillStyle = rgbCss(pal.discFill);
  ctx.beginPath();
  ctx.arc(L.cx, L.cy, L.pictureR, 0, Math.PI * 2);
  ctx.fill();

  // Avatar picture or initials clipped cleanly to the disc.
  ctx.save();
  ctx.beginPath();
  ctx.arc(L.cx, L.cy, L.pictureR, 0, Math.PI * 2);
  ctx.clip();
  if (img) {
    ctx.drawImage(img, L.cx - L.pictureR, L.cy - L.pictureR, L.pictureR * 2, L.pictureR * 2);
  } else {
    const letters = (initials ?? '').trim().slice(0, 2);
    if (letters) {
      ctx.fillStyle = rgbCss(pal.mode === 'dark' ? pal.flare : pal.primary);
      ctx.font = `600 ${Math.round(L.pictureR * 0.78)}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(letters, L.cx, L.cy);
    }
  }
  ctx.restore();

  // Subtle 1px rim ring so the avatar edge stays crisp against both rear and front dust.
  ctx.lineWidth = 1;
  ctx.strokeStyle = rgbCss(pal.rimStroke, pal.mode === 'dark' ? 0.34 : 0.42);
  ctx.beginPath();
  ctx.arc(L.cx, L.cy, L.pictureR, 0, Math.PI * 2);
  ctx.stroke();
}
