/** Design study only (#5189). No app imports, provider, audio or call actions. */
import { useEffect, useRef } from 'react';
import { drawAvatarDisc, drawDustBucket, sceneForV2 } from '../CosmicIndicatorV2';
import { evaluatePoses } from '../indicator-v2-orbit';
import { paletteV2FromColor, rgbCss } from '../indicator-v2-palette';
import { createClock, stepClock } from '../../indicator/indicator-state';

const people = [
  { name: 'Atlas', initials: 'AT', color: '#87c9ff' },
  { name: 'Nova', initials: 'NO', color: '#d6b2ff' },
  { name: 'Sage', initials: 'SA', color: '#8be0bd' },
  { name: 'Ember', initials: 'EM', color: '#ffbb91' },
];

/** Deterministic shared stage, also used by the headless capture harness. */
export function createGroupStudy(count: 2 | 3 | 4 = 4) {
  const scenes = people.slice(0, count).map((_, i) => sceneForV2(410, 310, 1, 1208 + i)!);
  const clocks = scenes.map((_, i) => createClock(i === count - 1 ? 'connecting' : 'listen'));
  const discs = scenes.map((scene, i) => {
    const c = document.createElement('canvas'); c.width = 410; c.height = 310;
    drawAvatarDisc(c.getContext('2d')!, scene.layout, paletteV2FromColor(people[i].color), null, people[i].initials);
    return c;
  });
  return (ctx: CanvasRenderingContext2D, t: number) => {
    const W = 1200, H = 760;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#0b1724'; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#a6b9cc'; ctx.font = '12px system-ui';
    ctx.fillText('DESIGN STUDY   /   GROUP COSMIC', 48, 44);
    ctx.fillStyle = '#f0f5ff'; ctx.font = '28px system-ui'; ctx.fillText('A shared space to think aloud', 48, 88);
    const speaker = t < 6 ? 0 : 1;
    const arriving = count - 1;
    const positions = count === 2 ? [[380, 375], [820, 375]] : count === 3 ? [[300, 375], [600, 375], [900, 375]] : [[300, 300], [900, 300], [300, 550], [900, 550]];
    const focus = positions[speaker];
    // A single continuous field flows toward the floor holder across the full pane.
    for (let i = 0; i < 1100; i++) {
      const phase = (i * 0.61803398875 + t * 0.045) % 1;
      const angle = i * 2.39996;
      const x0 = 600 + Math.cos(angle) * (220 + i % 380);
      const y0 = 405 + Math.sin(angle) * (100 + i % 190);
      const x = x0 + (focus[0] - x0) * phase * 0.78;
      const y = y0 + (focus[1] - y0) * phase * 0.78;
      const edge = Math.min(x / 80, (W - x) / 80, (y - 110) / 70, (680 - y) / 70, 1);
      ctx.globalAlpha = Math.max(0, edge) * Math.sin(phase * Math.PI) * 0.34;
      ctx.fillStyle = i % 3 ? '#95bddd' : '#c7b7ed';
      ctx.fillRect(x, y, 1.25, 1.25);
    }
    ctx.globalAlpha = 1;
    scenes.forEach((scene, i) => {
      const person = people[i], [x, y] = positions[i];
      const joining = i === arriving && t < 4;
      const muted = i === 2;
      const active = i === speaker;
      clocks[i] = stepClock(clocks[i], t * 1000, { state: joining ? 'connecting' : active ? 'listen' : 'idle', muted: false, level: 0, reducedMotion: false });
      const L = scene.layout;
      const pal = paletteV2FromColor(person.color);
      evaluatePoses(scene.dust, scene.poses, L, clocks[i], 1);
      const emphasis = active ? 1 : muted ? 0.22 : 0.52;
      scene.poses.forEach(p => { p.alpha *= emphasis; });
      ctx.save(); ctx.translate(x - L.cx, y - L.cy);
      drawDustBucket(ctx, scene, pal, null, 'rear');
      // Avatar materializes with the same arrival, rather than popping in.
      ctx.globalAlpha = joining ? Math.min(1, t / 2) : 1;
      ctx.drawImage(discs[i], 0, 0);
      ctx.globalAlpha = 1;
      drawDustBucket(ctx, scene, pal, null, 'front');
      ctx.restore();
      if (muted) { ctx.fillStyle = '#263548'; ctx.beginPath(); ctx.arc(x + 22, y + 22, 13, 0, 7); ctx.fill(); ctx.strokeStyle = '#dce6f3'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.roundRect(x + 19, y + 15, 6, 10, 3); ctx.moveTo(x + 16, y + 21); ctx.lineTo(x + 16, y + 27); ctx.lineTo(x + 28, y + 27); ctx.lineTo(x + 28, y + 21); ctx.moveTo(x + 22, y + 27); ctx.lineTo(x + 22, y + 31); ctx.moveTo(x + 14, y + 14); ctx.lineTo(x + 30, y + 30); ctx.stroke(); }
      ctx.textAlign = 'center'; ctx.fillStyle = active ? '#ecf6ff' : '#9bacc1'; ctx.font = '600 16px system-ui';
      ctx.fillText(person.name, x, y + 60);
      ctx.font = '12px system-ui'; ctx.fillStyle = active ? rgbCss(pal.primary) : '#8193aa';
      ctx.fillText(joining ? 'Joining · gathering' : active ? 'Speaking · holds the floor' : muted ? 'Listen only · mic off' : 'Listening', x, y + 80);
      ctx.strokeStyle = '#34465e'; ctx.strokeRect(x - 46, y + 94, 92, 28);
      ctx.fillStyle = '#b7c6d8'; ctx.fillText(muted ? 'Unmute agent' : 'Mute agent', x, y + 112);
      ctx.textAlign = 'left';
    });
    ctx.fillStyle = '#142438'; ctx.fillRect(400, 698, 400, 42);
    ctx.fillStyle = '#e0eafa'; ctx.font = '14px system-ui'; ctx.textAlign = 'center';
    ctx.fillText('Mute yourself     ·     Add agent     ·     Leave', 600, 724);
    ctx.textAlign = 'left'; ctx.font = '11px system-ui'; ctx.fillStyle = '#73869e'; ctx.fillText('PROTOTYPE ONLY · mock controls', 48, 730);
  };
}

export function GroupCosmicPrototype({ count = 4 }: { count?: 2 | 3 | 4 }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = canvas.current, ctx = el?.getContext('2d');
    if (!el || !ctx) return;
    const draw = createGroupStudy(count);
    let raf = 0, time = 0, last: number | null = null, onscreen = true;
    const frame = (now: number) => {
      if (!document.hidden && onscreen) { time += last === null ? 0 : Math.min(0.14, (now - last) / 1000); draw(ctx, time); last = now; }
      else last = null;
      raf = requestAnimationFrame(frame);
    };
    const observer = new IntersectionObserver(entries => { onscreen = entries[0]?.isIntersecting ?? false; });
    observer.observe(el); raf = requestAnimationFrame(frame);
    return () => { cancelAnimationFrame(raf); observer.disconnect(); };
  }, [count]);
  return <canvas ref={canvas} width={1200} height={760} style={{ width: '100%' }} aria-label="Group cosmic design study with mock mute controls" />;
}
