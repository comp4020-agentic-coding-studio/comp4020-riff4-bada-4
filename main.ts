import {
  SCALE,
  KEY_NOTES,
  VIBRATO_RATE_HZ,
  DEFAULT_MAX_VIBRATO_CENTS,
  KEYBOARD_BRIGHTNESS_STEP,
  frequencyForX,
  brightnessForY,
  filterFreqForT,
  vibratoCentsForSpeed,
} from "./synth";

interface Voice {
  osc: OscillatorNode;
  gain: GainNode;
  filter: BiquadFilterNode;
  lfo: OscillatorNode;
  lfoGain: GainNode;
  freq: number;
  // Most recent travel speed in px/ms, kept so a depth-slider turn can
  // recompute vibrato for voices already gliding (0 = still/held).
  lastSpeed: number;
}

function required<T>(value: T | null, message: string): T {
  if (value === null) throw new Error(message);
  return value;
}

const canvas = required(
  document.querySelector<HTMLCanvasElement>("#pad"),
  "missing #pad canvas",
);
const ctx = required(canvas.getContext("2d"), "2d context unavailable");
const hint = document.querySelector<HTMLElement>('[data-testid="hint"]');

let audioCtx: AudioContext | undefined;
let master: GainNode | undefined;

// The sound-shaping values the pad itself can't reach. Everything here used
// to be a constant baked into the graph; the sliders rewrite these live.
const settings = {
  volume: 0.5,
  resonance: 0.8,
  vibratoRateHz: VIBRATO_RATE_HZ,
  vibratoDepthCents: DEFAULT_MAX_VIBRATO_CENTS,
  attackS: 0.04,
  releaseS: 0.08,
};

// The audio graph can only start after a user gesture, so it's built lazily
// on the first pointerdown/keydown rather than at page load.
function getAudio(): { audio: AudioContext; bus: GainNode } {
  if (!audioCtx || !master) {
    audioCtx = new AudioContext();
    const compressor = audioCtx.createDynamicsCompressor();
    compressor.connect(audioCtx.destination);
    master = audioCtx.createGain();
    master.gain.value = settings.volume;
    master.connect(compressor);
  }
  if (audioCtx.state === "suspended") void audioCtx.resume();
  return { audio: audioCtx, bus: master };
}

function resizeCanvas(): void {
  const rect = canvas.getBoundingClientRect();
  canvas.width = Math.round(rect.width);
  canvas.height = Math.round(rect.height);
  ctx.fillStyle = "#0b0b14";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
}

// Before anyone touches it, the pad should look alive rather than dead
// black — a slow drifting glow invites a first touch the way the hint text
// alone can't. Stops for good on first interaction, and never runs at all
// for prefers-reduced-motion.
let interacted = false;
const reducedMotion = window.matchMedia(
  "(prefers-reduced-motion: reduce)",
).matches;

function drawIdleFrame(tMs: number): void {
  ctx.fillStyle = "#0b0b14";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const cx = canvas.width / 2 + Math.sin(tMs / 3100) * canvas.width * 0.25;
  const cy = canvas.height / 2 + Math.cos(tMs / 4300) * canvas.height * 0.2;
  const radius = (40 + Math.sin(tMs / 1300) * 10) * 3;
  const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
  glow.addColorStop(0, "rgba(138, 180, 255, 0.3)");
  glow.addColorStop(1, "rgba(138, 180, 255, 0)");
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fill();
}

function idleLoop(tMs: number): void {
  if (interacted) return;
  drawIdleFrame(tMs);
  requestAnimationFrame(idleLoop);
}

// A one-shot fade+dot, used only under prefers-reduced-motion (see below):
// with no continuous loop, each input event has to carry its own fade.
function drawVoicePointStatic(x: number, y: number, t: number): void {
  ctx.fillStyle = "rgba(11, 11, 20, 0.2)";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  drawDot(x, y, t);
}

function drawDot(x: number, y: number, t: number): void {
  const hue = 210 - t * 170;
  ctx.beginPath();
  ctx.fillStyle = `hsl(${hue} 90% 60%)`;
  ctx.arc(x, y, 26, 0, Math.PI * 2);
  ctx.fill();
}

// Redrawing only on input events meant a released note's trail only ever
// faded on the *next* event, anywhere on the pad — a player who stops
// playing got a glow frozen in place indefinitely instead of watching it
// fade. This loop fades every frame instead, and redraws every currently
// active voice on top so held notes stay lit while everything else decays.
// Runs forever once started, same as the idle loop it replaces, so a trail
// left mid-fade is never abandoned. Skipped under reduced motion, where a
// static frame between events is the intended, gentler behaviour.
const TRAIL_FADE_ALPHA = 0.045;
let playLoopRunning = false;

function drawActiveVoices(): void {
  for (const { x, y } of pointerLast.values()) {
    drawDot(x, y, brightnessForY(y, canvas.height));
  }
  const y = (1 - keyboardBrightness) * canvas.height;
  for (const x of keyPositions.values()) {
    drawDot(x, y, keyboardBrightness);
  }
  if (virtualPointer.voice) {
    const { x, y } = virtualPointerPixel();
    drawDot(x, y, brightnessForY(y, canvas.height));
  }
}

function playLoop(): void {
  ctx.fillStyle = `rgba(11, 11, 20, ${TRAIL_FADE_ALPHA})`;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  drawActiveVoices();
  requestAnimationFrame(playLoop);
}

function startPlayLoop(): void {
  if (playLoopRunning || reducedMotion) return;
  playLoopRunning = true;
  requestAnimationFrame(playLoop);
}

function startVoice(freq: number, t: number): Voice {
  const { audio, bus } = getAudio();
  const osc = audio.createOscillator();
  // Sawtooth, not triangle — a triangle's harmonics fall off too fast
  // (1/n^2) to give the keytracked lowpass below anything to shape, so the
  // "brightness" sweep barely moved the spectral centroid (<4% even at the
  // top note). A sawtooth's harmonics fall off more slowly (1/n), giving the
  // filter real material to remove. See synth.ts for the keytracking itself.
  osc.type = "sawtooth";
  osc.frequency.value = freq;
  const filter = audio.createBiquadFilter();
  filter.type = "lowpass";
  filter.Q.value = settings.resonance;
  filter.frequency.value = filterFreqForT(freq, t);
  const gain = audio.createGain();
  gain.gain.value = 0;
  // Vibrato depth (lfoGain, in cents) starts at zero and is driven by
  // pointer speed — a held key or a still pointer stays pure.
  const lfo = audio.createOscillator();
  lfo.frequency.value = settings.vibratoRateHz;
  const lfoGain = audio.createGain();
  lfoGain.gain.value = 0;
  lfo.connect(lfoGain).connect(osc.detune);
  lfo.start();
  osc.connect(filter).connect(gain).connect(bus);
  osc.start();
  gain.gain.linearRampToValueAtTime(0.35, audio.currentTime + settings.attackS);
  return { osc, gain, filter, lfo, lfoGain, freq, lastSpeed: 0 };
}

function stopVoice(voice: Voice): void {
  if (!audioCtx) return;
  const now = audioCtx.currentTime;
  voice.gain.gain.cancelScheduledValues(now);
  voice.gain.gain.setTargetAtTime(0, now, settings.releaseS);
  const tail = Math.max(0.1, settings.releaseS * 6);
  voice.osc.stop(now + tail);
  voice.lfo.stop(now + tail);
}

function announcePlaying(): void {
  // The idle glow's last frame would otherwise freeze in place forever —
  // drawVoicePoint only ever applies a translucent fade, and the idle loop
  // stops drawing the instant `interacted` flips true, so nothing else ever
  // erases it. One hard clear right at the transition removes it before the
  // first note's point is drawn on top.
  if (!interacted) {
    ctx.fillStyle = "#0b0b14";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  interacted = true;
  hint?.setAttribute("hidden", "");
  startPlayLoop();
}

// Pointer (mouse or touch) — one continuous glide per contact point.
// x = pitch, y = brightness, so different paths across the pad sound
// different and there's no position that sounds "wrong". Speed of travel
// (tracked per contact point below) layers vibrato on top, so the same path
// walked slowly vs. flicked quickly sounds different too.
const pointerVoices = new Map<number, Voice>();
const pointerLast = new Map<number, { x: number; y: number; t: number }>();

function pointerPosition(e: PointerEvent): { x: number; y: number } {
  const rect = canvas.getBoundingClientRect();
  const x = Math.min(Math.max(e.clientX - rect.left, 0), rect.width);
  const y = Math.min(Math.max(e.clientY - rect.top, 0), rect.height);
  return { x, y };
}

canvas.addEventListener("pointerdown", (e) => {
  announcePlaying();
  // Capture keeps the glide going if the pointer drifts outside the pad —
  // a nice-to-have, not a requirement for sound, so a capture failure must
  // never silently swallow the voice it's guarding.
  try {
    canvas.setPointerCapture(e.pointerId);
  } catch {
    // Continue without capture.
  }
  // A second button pressed while the first is still held fires another
  // pointerdown for the *same* pointerId with no pointerup between them —
  // without this, overwriting the map entry orphans the first voice's
  // oscillators, which then drone on with no way for the player to stop
  // them (the map only ever points at the latest voice).
  const existing = pointerVoices.get(e.pointerId);
  if (existing) stopVoice(existing);
  const { x, y } = pointerPosition(e);
  const freq = frequencyForX(x, canvas.width);
  const brightness = brightnessForY(y, canvas.height);
  pointerVoices.set(e.pointerId, startVoice(freq, brightness));
  pointerLast.set(e.pointerId, { x, y, t: e.timeStamp });
  if (reducedMotion) drawVoicePointStatic(x, y, brightness);
});

canvas.addEventListener("pointermove", (e) => {
  const voice = pointerVoices.get(e.pointerId);
  if (!voice || !audioCtx) return;
  const { x, y } = pointerPosition(e);
  const freq = frequencyForX(x, canvas.width);
  const brightness = brightnessForY(y, canvas.height);
  const cutoff = filterFreqForT(freq, brightness);
  voice.freq = freq;
  voice.osc.frequency.setTargetAtTime(freq, audioCtx.currentTime, 0.03);
  voice.filter.frequency.setTargetAtTime(cutoff, audioCtx.currentTime, 0.03);

  const last = pointerLast.get(e.pointerId);
  if (last) {
    const dt = e.timeStamp - last.t;
    const dist = Math.hypot(x - last.x, y - last.y);
    const speed = dt > 0 ? dist / dt : 0;
    voice.lastSpeed = speed;
    const depth = vibratoCentsForSpeed(speed, settings.vibratoDepthCents);
    voice.lfoGain.gain.setTargetAtTime(depth, audioCtx.currentTime, 0.05);
  }
  pointerLast.set(e.pointerId, { x, y, t: e.timeStamp });

  if (reducedMotion) drawVoicePointStatic(x, y, brightness);
});

function releasePointer(e: PointerEvent): void {
  const voice = pointerVoices.get(e.pointerId);
  if (!voice) return;
  stopVoice(voice);
  pointerVoices.delete(e.pointerId);
  pointerLast.delete(e.pointerId);
}

canvas.addEventListener("pointerup", releasePointer);
canvas.addEventListener("pointercancel", releasePointer);

// Keyboard — home row plays the same scale as the pad, one voice per held
// key, so keys held together become a chord. Without a pointer's y-axis,
// that would leave keyboard play with only pitch to shape — so Up/Down
// arrows drive the same brightness dimension, live, even across keys
// already held down.
const keyVoices = new Map<string, Voice>();
const keyPositions = new Map<string, number>();
let keyboardBrightness = 0.5;

// Only needed under reduced motion: with the continuous play loop, held
// keys already redraw at the new brightness on the very next frame.
function redrawKeyboardVoicesStatic(): void {
  const y = (1 - keyboardBrightness) * canvas.height;
  for (const x of keyPositions.values()) {
    drawVoicePointStatic(x, y, keyboardBrightness);
  }
}

// A keyboard-only player gets the pad's continuous glide too: with Ctrl
// held, the arrow keys steer a pointer exactly like a pressed mouse — the
// first press lands it, held-key repeats drag it, releasing Ctrl lifts it.
// Speed of travel drives vibrato through the same mapping as a real pointer,
// so a Ctrl+Arrow sweep and a mouse flick share one expressive language.
const VIRTUAL_POINTER_STEP = 0.04; // fraction of the pad per repeat
const virtualPointer = {
  fx: 0.5,
  fy: 0.5,
  voice: undefined as Voice | undefined,
  last: undefined as { x: number; y: number; t: number } | undefined,
};

function virtualPointerPixel(): { x: number; y: number } {
  return { x: virtualPointer.fx * canvas.width, y: virtualPointer.fy * canvas.height };
}

function moveVirtualPointer(e: KeyboardEvent): void {
  announcePlaying();
  switch (e.code) {
    case "ArrowLeft":
      virtualPointer.fx -= VIRTUAL_POINTER_STEP;
      break;
    case "ArrowRight":
      virtualPointer.fx += VIRTUAL_POINTER_STEP;
      break;
    case "ArrowUp":
      virtualPointer.fy -= VIRTUAL_POINTER_STEP;
      break;
    default:
      virtualPointer.fy += VIRTUAL_POINTER_STEP;
  }
  virtualPointer.fx = Math.min(Math.max(virtualPointer.fx, 0), 1);
  virtualPointer.fy = Math.min(Math.max(virtualPointer.fy, 0), 1);
  const { x, y } = virtualPointerPixel();
  const freq = frequencyForX(x, canvas.width);
  const brightness = brightnessForY(y, canvas.height);
  const voice = virtualPointer.voice;
  if (!voice) {
    virtualPointer.voice = startVoice(freq, brightness);
    virtualPointer.last = { x, y, t: e.timeStamp };
  } else if (audioCtx) {
    const cutoff = filterFreqForT(freq, brightness);
    voice.freq = freq;
    voice.osc.frequency.setTargetAtTime(freq, audioCtx.currentTime, 0.03);
    voice.filter.frequency.setTargetAtTime(cutoff, audioCtx.currentTime, 0.03);
    const last = virtualPointer.last;
    if (last) {
      const dt = e.timeStamp - last.t;
      const dist = Math.hypot(x - last.x, y - last.y);
      const speed = dt > 0 ? dist / dt : 0;
      voice.lastSpeed = speed;
      const depth = vibratoCentsForSpeed(speed, settings.vibratoDepthCents);
      voice.lfoGain.gain.setTargetAtTime(depth, audioCtx.currentTime, 0.05);
    }
    virtualPointer.last = { x, y, t: e.timeStamp };
  }
  if (reducedMotion) drawVoicePointStatic(x, y, brightness);
}

function releaseVirtualPointer(): void {
  if (!virtualPointer.voice) return;
  stopVoice(virtualPointer.voice);
  virtualPointer.voice = undefined;
  virtualPointer.last = undefined;
}

window.addEventListener("keydown", (e) => {
  const isArrow =
    e.code === "ArrowUp" ||
    e.code === "ArrowDown" ||
    e.code === "ArrowLeft" ||
    e.code === "ArrowRight";
  // Arrows under Ctrl/Cmd steer the virtual pointer; plain Up/Down keep
  // their brightness job below, untouched.
  if (isArrow && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    moveVirtualPointer(e);
    return;
  }
  if (e.code === "ArrowUp" || e.code === "ArrowDown") {
    e.preventDefault();
    const delta = e.code === "ArrowUp" ? 1 : -1;
    keyboardBrightness = Math.min(
      Math.max(keyboardBrightness + delta * KEYBOARD_BRIGHTNESS_STEP, 0),
      1,
    );
    if (audioCtx) {
      for (const voice of keyVoices.values()) {
        const cutoff = filterFreqForT(voice.freq, keyboardBrightness);
        voice.filter.frequency.setTargetAtTime(cutoff, audioCtx.currentTime, 0.03);
      }
    }
    if (reducedMotion) redrawKeyboardVoicesStatic();
    return;
  }
  // Modifier chords are browser shortcuts (Ctrl+A select-all, Ctrl+F find),
  // never notes — playing them would both fight the browser and fire notes
  // the player didn't ask for.
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const index = KEY_NOTES[e.code];
  if (index === undefined || e.repeat || keyVoices.has(e.code)) return;
  announcePlaying();
  const freq = SCALE[index];
  const x = (index / (SCALE.length - 1)) * canvas.width;
  const y = (1 - keyboardBrightness) * canvas.height;
  keyVoices.set(e.code, startVoice(freq, keyboardBrightness));
  keyPositions.set(e.code, x);
  if (reducedMotion) drawVoicePointStatic(x, y, keyboardBrightness);
});

window.addEventListener("keyup", (e) => {
  // Either Ctrl key lifting ends the virtual pointer's glide — that's what
  // makes it feel like a held mouse button rather than a stuck note.
  if (e.key === "Control") releaseVirtualPointer();
  const voice = keyVoices.get(e.code);
  if (!voice) return;
  stopVoice(voice);
  keyVoices.delete(e.code);
  keyPositions.delete(e.code);
});

// The browser never delivers keyup for a key released while the window
// isn't focused (alt-tabbing away, say) — without this, a held note drones
// on, and worse, `keyVoices.has` blocks the same key from restarting once
// focus returns, so nothing the player does silences it short of a reload.
// `blur` and `visibilitychange` aren't guaranteed to fire together —
// backgrounding a mobile browser (home button, app switcher) reliably fires
// `visibilitychange` but not always `blur` — so both trigger the same
// release.
function releaseAllVoices(): void {
  for (const voice of keyVoices.values()) stopVoice(voice);
  keyVoices.clear();
  keyPositions.clear();
  for (const voice of pointerVoices.values()) stopVoice(voice);
  pointerVoices.clear();
  pointerLast.clear();
  releaseVirtualPointer();
}

window.addEventListener("blur", releaseAllVoices);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) releaseAllVoices();
});

// Slider wiring — the panel turns constants into performance controls:
// volume, resonance, and vibrato rate reshape running voices immediately;
// vibrato depth re-aims voices mid-glide using their last known speed;
// attack and release shape the next note on and off.
function eachActiveVoice(fn: (voice: Voice) => void): void {
  for (const voice of pointerVoices.values()) fn(voice);
  for (const voice of keyVoices.values()) fn(voice);
  if (virtualPointer.voice) fn(virtualPointer.voice);
}

function applyControl(name: string, value: number): void {
  switch (name) {
    case "volume":
      settings.volume = value / 100;
      if (audioCtx && master) {
        master.gain.setTargetAtTime(settings.volume, audioCtx.currentTime, 0.02);
      }
      break;
    case "resonance":
      settings.resonance = value;
      eachActiveVoice((voice) => {
        voice.filter.Q.value = value;
      });
      break;
    case "vibrato-rate":
      settings.vibratoRateHz = value;
      eachActiveVoice((voice) => {
        voice.lfo.frequency.value = value;
      });
      break;
    case "vibrato-depth":
      settings.vibratoDepthCents = value;
      eachActiveVoice((voice) => {
        if (!audioCtx) return;
        const depth = vibratoCentsForSpeed(voice.lastSpeed, value);
        voice.lfoGain.gain.setTargetAtTime(depth, audioCtx.currentTime, 0.05);
      });
      break;
    case "attack":
      settings.attackS = value;
      break;
    case "release":
      settings.releaseS = value;
      break;
    default:
      return;
  }
}

const CONTROL_FORMATTERS: Record<string, (value: number) => string> = {
  volume: (value) => `${Math.round(value)}%`,
  resonance: (value) => value.toFixed(2),
  "vibrato-rate": (value) => `${value.toFixed(1)} Hz`,
  "vibrato-depth": (value) => `${Math.round(value)}¢`,
  attack: (value) => `${Math.round(value * 1000)} ms`,
  release: (value) => `${Math.round(value * 1000)} ms`,
};

for (const input of document.querySelectorAll<HTMLInputElement>(
  "input[data-sound]",
)) {
  const name = input.dataset.sound;
  if (!name) continue;
  const output = document.querySelector<HTMLOutputElement>(
    `output[for="${input.id}"]`,
  );
  input.addEventListener("input", () => {
    const value = Number(input.value);
    applyControl(name, value);
    const format = CONTROL_FORMATTERS[name];
    if (output && format) output.textContent = format(value);
  });
}

window.addEventListener("resize", resizeCanvas);
resizeCanvas();
if (!reducedMotion) requestAnimationFrame(idleLoop);
