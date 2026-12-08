# Clubhouse Voice Indicator — Cosmic V1 Shared Visual Contract

- **Contract Version:** `cosmic-v1-1208`
- **Canonical Direction:** Smooth volumetric layered cosmic dust cloud, depth parallax, coherent curl-noise fluid advection, subtle emissive glow/lighting, dark orbital sanctuary (Dispatcher picture or initials + luminous harmonic waveform), organic audio responsiveness. Supersedes visible-pixel Bayer dithering.
- **Target Consumers:** Desktop Electron (`src/renderer/features/dispatcher/voice/indicator/{CosmicIndicator.tsx,indicator-state.ts,indicator-palette.ts,shaders,tests}`) and Mobile (SwiftUI `Canvas` / Metal).
- **Scope Boundary:** Visual state, palette, waveform, phase/timebase, and quality-target contract ONLY. No new voice-approval mechanics, no network/mic capture APIs, no forced session-state schema changes.

---

## 1. Canonical Input Contract & State Mapping

```ts
export type VoiceIndicatorState = 'idle' | 'think' | 'listen' | 'speak';
// Explicit mapping (no session-state churn):
// 'idle' -> IDLE | 'think' -> THINKING | 'listen' -> LISTENING | 'speak' -> SPEAKING

export interface VoiceIndicatorInput {
  state: VoiceIndicatorState;
  muted: boolean;                 // Visual-only mic-muted modifier (suppresses listen amp)
  level: number;                  // Normalized active audio level [0..1] (input in listen, output in speak)
  inputLevel?: number;            // Optional split mic level [0..1] (overrides level in listen)
  outputLevel?: number;           // Optional split TTS level [0..1] (overrides level in speak)
  approvalPending?: boolean;      // Optional visual-only attention beacon modifier (never alters approval logic)
  reducedMotion: boolean;         // OS prefers-reduced-motion or user toggle
  highContrast?: boolean;         // OS prefers-contrast: more or user toggle
  picture?: {
    cacheKey: string;             // Stable key (file hash or mtime+size) for memoized extraction
    source: unknown;              // Local cached bitmap/Image/CGImage only (no upload/network)
  } | null;
  initials?: string;              // 1-2 char fallback monogram when picture is absent
  fallbackColor: string;          // Agent.color hex via getAgentColorHex(agent.color)
  seed?: number;                  // Optional uint32 PRNG seed (default 1208)
}
```

### Visual Semantics (Non-Color Redundancy Required)
Every state MUST be readable via **geometry + motion + waveform + explicit text/ARIA**, never hue alone:

| State / Flag | Cloud & Sanctuary Geometry | Fluid / Orbital Motion | Waveform Core | Energy |
|---|---|---|---|---|
| `idle` | Calm wide circular dust veil, soft resting glow, serene void | Very slow drift (`orbit 0.35`, `fluid 0.30`) | Quiet alive carrier (`0.15–0.20`) | Quiet |
| `listen` | Gentle inward focus (`rScale ~0.94`), radial reception filaments, focused inner rim | Attentive inward curl (`orbit 0.72 + 0.35·envSlow`) | Nimble 9-bar (7-bar compact) + decaying peaks from `inputLevel`/`level` | Responsive |
| `think` | Quiet focused orbital ring with twin soft luminous dust streams | Coherent vortex (`orbit 1.15`, `fluid 0.75`) | Smooth travelling harmonic sine phase wave | Quiet / focused |
| `speak` | Organic radial expansion (`rScale ~1.03 + 0.06·envSlow + 0.04·envFast`), luminous inner rim & billowing dust plumes | Buoyant curl turbulence (`orbit 0.95 + 0.65·envSlow`, `fluid 0.85 + 0.90·envFast`) | Expressive symmetric bars + glowing crests + subtle ribbon from `outputLevel`/`level` | Expressive |
| `muted` | Dims `listen` outer corona `~45%` & suppresses `listen` amp to `0`; **`speak` is unaffected by local mic mute** | Calms `listen` turbulence; `speak` motion unaffected | Flat muted baseline in `listen` (overrides alive breathing carrier) + explicit muted slash/icon cue | Subdued (`listen`) |
| `approvalPending` | Slow breathing concentric warm-amber beacon arc strictly inside safe bounds | Calm `0.65 Hz` pulse (`pulsePhase`) | Preserves active waveform + explicit attention label | Attentive |

---

## 2. Smoothed Envelopes, Silence Hold & Timebase (Visual Invariants)

All time values are **seconds (`float64`)**; amplitudes are **`[0.0, 1.0]`**.

1. **Active Raw Level:** `listen` uses `muted ? 0 : clamp(inputLevel ?? level, 0, 1)`; `speak` uses `clamp(outputLevel ?? level, 0, 1)`; `idle`/`think` use `0`.
2. **Separated Real vs. Visual Clocks (Mandatory — prevents B2 time-loss bug):**
   - When `reducedMotion === true`, throttle draws to **`<= 12 fps`** (`minInterval = 1/12 s ≈ 83.33 ms`). **Return BEFORE updating `lastTimestamp`** so skipped frames never lose real elapsed time.
   - Clamp `realDt = clamp(elapsedSec, 0.0, 0.14)` (`0.14 s` preserves `100%` real wall time at `12 fps` while bounding stalls).
   - On hidden tab / offscreen / app background / pause: stop ticking (`0%` active draw) and set `wasSuspended = true`; on resume, re-anchor `lastTimestamp = now` with **`0.00 s` catch-up jump**.
   - Advance `realClock += realDt` (`1.00×` elapsed time during active regular cadence in both normal and `<= 12 fps` reduced motion; pauses while suspended and clamps stalls to `0.14 s`) and `visualDt = realDt * (reducedMotion ? 0.22 : 1.0)`, `visualTime += visualDt`.
3. **Frame-Rate-Invariant Smoothing (driven strictly by `realDt`, `alpha = 1 - exp(-realDt / tau)`):**
   - `envFast`: `tauAttack = 0.042 s`, `tauRelease = 0.165 s`
   - `envSlow`: `tauAttack = 0.175 s`, `tauRelease = 0.620 s`
   - `stateWeights[idle, listen, think, speak]`: approach `{0, 1}` with `tau = 0.160 s` (~95% settled in `480 ms`), re-normalized to sum `1.0`.
   - `mutedWeight`, `approvalWeight`, `motionAmp` (`1.0` normal / `0.22` reduced): `tau = 0.180 s`.
4. **Silence Hold Hysteresis:** In `listen` or `speak` when `!muted` and `rawAmp < 0.04` for `silenceSeconds >= 0.45 s` (real time), set `inSilenceHold = true`. Keep waveform alive floor `>= 0.15` and active state perimeter; silence NEVER auto-changes `state`.

---

## 3. Continuous Phase Integration & Fluid Advection (Visual Invariants)

> **Mandatory Invariant (prevents B1 phase-whip bug):** NEVER multiply global `time * stateOrAmpDependentRate`. Every variable-speed phase MUST integrate `visualDt * rate` per step.

```ts
const yawRate   = 0.05 + wT * 0.14 + wS * 0.05;
const orbitRate = wI * 0.35 + wL * (0.72 + envSlow * 0.35) + wT * 1.15 + wS * (0.95 + envSlow * 0.65);
const fluidRate = wI * 0.30 + wL * (0.55 + envFast * 0.50) + wT * 0.75 + wS * (0.85 + envFast * 0.90);

yawPhase   = (yawPhase   + visualDt * yawRate)   % TAU;
orbitPhase =  orbitPhase + visualDt * orbitRate;        // strictly monotonic (> 0)
fluidPhase =  fluidPhase + visualDt * fluidRate;        // strictly monotonic (> 0)
thinkPhase = (thinkPhase + visualDt * 1.25)      % TAU;
pulsePhase = (pulsePhase + visualDt * 0.65 * TAU) % TAU;
```
- **Deterministic PRNG:** `mulberry32(seed)` initializes particle orbits, depth layers (`bg/mid/fg`), sizes, and tint offsets once (zero per-frame `Math.random()`).
- **Keplerian Orbit:** Per-particle angular velocity constant `keplerK_i = (0.14 / r_i^1.5) * (0.85 + 0.30 * jitter_i)`; instantaneous angle `theta_i = theta0_i + keplerK_i * orbitPhase` (smooth, monotonic, identical delta at `0s` and `600s+`).
- **Coherent Curl Advection:** Analytical divergence-free 2D streamfunction `ψ(x, y, fluidPhase)` with finite-difference curl `(∂ψ/∂y, -∂ψ/∂x)` scaled by depth layer and smoothed `motionAmp`, creating fluid cosmic swirling without chaotic jitter.
- **Waveform:** 9 centered vertical capsules (`7` when `<= 140px`), alive floor `>= 0.15`, `tauBar = 0.055s`, decaying peak-hold ticks (`tauPeak = 0.48s`), subtle harmonic trace on `>= 220px`.

---

## 4. Palette Extraction, Fallback & Caching (`indicator-palette.ts`)

1. **Bounded Memoization:** Cache key MUST include **all four** dimensions: `(picture?.cacheKey ?? 'none') + '|' + fallbackColor + '|' + (highContrast ? 'hc' : 'std') + '|cosmic-v1-1208'`. Including `fallbackColor` even when `picture` is present prevents returning a stale `Agent.color` if an achromatic/unreadable picture stays mounted while `fallbackColor` changes. Back with a **bounded LRU cache** (owners choose cap, e.g. 16–32 entries; never an unbounded `Map`), and release/dispose cached offscreen dust sprites or GPU textures/framebuffers on palette eviction or component unmount. Never re-sample pixels per frame.
2. **Extraction (local cached picture only):** Downsample to `48×48` RGBA in memory; skip `alpha < 128`; center-weighted 24-bin (`15°`) circular hue histogram (`maskW = r <= 0.75 ? 1.0 : 0.35`; `midW = (L < 0.08 || L > 0.92) ? 0.18 : 1.0`; `weight = maskW * midW * (0.12 + 0.88 * chroma^1.35)`).
3. **Achromatic Fallback:** If `meanChroma < 0.08` or picture absent/unreadable, use `fallbackColor` (`Agent.color`) and tag `source = 'agent_color_fallback'`.
4. **Derived Cosmic Palette Tokens (on `#000000` void):**
   - `primary`: circular mean of peak 3-bin cluster (blue/indigo `H ∈ [210°,285°]` perceptually lifted), clamped to WCAG contrast `>= 4.6:1` (std) or `>= 7.0:1` (`highContrast`).
   - `secondary`: secondary histogram cluster (`>= 45°` away if `>= 22%` weight) else analogous `+30°` nebula harmony.
   - `deep`: deep volumetric shadow (`L ~ 16–22%`, rich saturation) for background dust cloud.
   - `flare`: incandescent core highlight (`L ~ 88–92%`, slight hue shift `-6°`).
   - `attention`: `#f5b942` (warm amber, WCAG `> 11:1` on `#000000`) for `approvalPending` beacon.

---

## 5. Visual Invariants vs. Configurable Quality Targets

### Must-Match Visual Invariants (Desktop & Mobile)
- **Zero-Clipping Radial Containment:** All emissive glow gradients and billowing outer dust MUST fade smoothly to `alpha === 0` by normalized radius **`r = 0.88`** in NDC `[-1, 1]` (`12%` of half-width radius = `6%` of full canvas width/height margin on each of the 4 sides at peak `speak` `level = 1.0`). No square glow edge, no hard canvas crop, no labels overlapping artwork.
- **Responsive Fit:** Fits `320px / 390px / 430px` mobile and desktop viewports cleanly (`max-width: 100%; aspect-ratio: 1/1; min-width: 0; scrollWidth <= innerWidth`).
- **Dark Center Sanctuary:** Clear dark aperture framing Dispatcher picture/initials + luminous waveform with generous separation (zero peak-cap collision).
- **Phase, Timebase & High-Contrast Rules:** Sections 2–4 invariants are non-negotiable across implementations.

### Configurable Quality Targets *(Unverified Engineering Targets — NOT GPU/Device Claims)*
Implementations may scale these knobs per device tier and profile on real Electron/iOS hardware:

| Tier | Surface Size | DPR Cap | Particle Count Target | Volumetric Nebula Layers | Frame Budget Target |
|---|---|---:|---:|---:|---|
| **`S` (Compact)** | `<= 140 pt` | `2.0×` | `320 – 500` | `2` radial layers | `<= 2.0 ms` CPU (target) |
| **`M` (Mobile)** | `220 – 390 pt` | `2.0×` | `900 – 1,400` | `3` radial + rim pass | `<= 2.5 ms` GPU @ 60Hz (target) |
| **`L` (Desktop)** | `320 – 540 px` | `2.0×` | `1,600 – 2,400` | `4` radial + additive rim | `<= 2.5 ms` GPU @ 60Hz (target) |

- **Canvas2D Hint:** Pre-render 3 soft radial dust sprites (`deep`, `primary`, `flare`) offscreen and stamp with `globalCompositeOperation = 'lighter'` for fast, smooth volumetric glow without per-particle `createRadialGradient`.
- **WebGL2 / Metal Hint:** Depth-layered instanced point sprites + single fullscreen radial nebula pass consuming `{ stateWeights, envelopes, phases, palette, modifiers }` uniforms.
