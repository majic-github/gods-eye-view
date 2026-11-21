// Coordinate-only tour. All timings in milliseconds; no routing or provider work.
export const PLAN_PLAYBACK = Object.freeze({ closeMs: 3000, holdMs: 3000, pullBackMs: 3000, travelMs: 10000, closeHeight: 180, wideHeight: 1500 });
export function planPlaybackFrame(points, elapsed) {
  elapsed = Math.max(0, elapsed); // A first RAF timestamp can precede performance.now().
  const t = PLAN_PLAYBACK;
  const cycle = t.closeMs + t.holdMs + t.pullBackMs + t.travelMs;
  const index = Math.min(points.length - 1, Math.floor(elapsed / cycle));
  const local = elapsed - index * cycle;
  const a = points[index], b = points[Math.min(index + 1, points.length - 1)];
  const ease = x => x * x * (3 - 2 * x);
  let height = t.wideHeight, fraction = 0, phase;
  if (local < t.closeMs) { phase = 'close'; height += (t.closeHeight - height) * ease(local / t.closeMs); }
  else if (local < t.closeMs + t.holdMs) { phase = 'hold'; height = t.closeHeight; }
  else if (local < t.closeMs + t.holdMs + t.pullBackMs) { phase = 'pullBack'; height = t.closeHeight + (height - t.closeHeight) * ease((local - t.closeMs - t.holdMs) / t.pullBackMs); }
  else { phase = 'travel'; fraction = ease(Math.min(1, (local - t.closeMs - t.holdMs - t.pullBackMs) / t.travelMs)); }
  const delta = ((b.longitude - a.longitude + 540) % 360) - 180;
  return { latitude: a.latitude + (b.latitude - a.latitude) * fraction, longitude: a.longitude + delta * fraction, height, phase, done: index === points.length - 1 && local >= t.closeMs + t.holdMs + t.pullBackMs };
}
