import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { MascotLayer, ThemeMascot } from '../core/plugins/mascot-package';
import './theme-companion.css';

export type ThemeCompanionMode = 'dynamic' | 'static' | 'off';

interface Point { x: number; y: number }

const ORIGIN: Point = { x: 0, y: 0 };
const BODY_LAYERS = new Set(['rear-hair', 'tail', 'body']);
const BLINK_LENGTH_MS = 130;

function drawLayer(context: CanvasRenderingContext2D, atlas: HTMLImageElement, layer: MascotLayer, offset = ORIGIN) {
  const [sourceX, sourceY, width, height] = layer.source;
  const [x, y] = layer.position;
  context.drawImage(atlas, sourceX, sourceY, width, height, x + offset.x, y + offset.y, width, height);
}

function step(current: number, next: number, elapsed: number, response: number) {
  const remaining = (current - next) * Math.exp(-elapsed / response);
  return Math.abs(remaining) < 0.003 ? next : next + remaining;
}

function eyeCenter(mascot: ThemeMascot): Point {
  const pupils = mascot.layers.filter(({ id }) => id === 'pupil-left' || id === 'pupil-right');
  return {
    x: pupils.reduce((sum, layer) => sum + layer.position[0] + layer.source[2] / 2, 0) / pupils.length,
    y: pupils.reduce((sum, layer) => sum + layer.position[1] + layer.source[3] / 2, 0) / pupils.length,
  };
}

function paintCompanion(context: CanvasRenderingContext2D, atlas: HTMLImageElement, mascot: ThemeMascot) {
  const layers = new Map(mascot.layers.map(layer => [layer.id, layer]));
  const [pivotX, pivotY] = mascot.headPivot;
  const eyeMask = (id: 'eye-left' | 'eye-right') => {
    const eye = layers.get(id);
    if (!eye) return;
    const canvas = context.canvas.ownerDocument.createElement('canvas');
    canvas.width = eye.source[2];
    canvas.height = eye.source[3];
    const pixels = canvas.getContext('2d');
    if (pixels) return { eye, canvas, pixels };
  };
  const leftMask = eyeMask('eye-left');
  const rightMask = eyeMask('eye-right');
  context.imageSmoothingQuality = 'high';
  return (look: Point, angle: number, blink: boolean) => {
    context.clearRect(0, 0, mascot.width, mascot.height);
    for (const layer of mascot.layers) {
      const { id } = layer;
      if (BODY_LAYERS.has(id)) {
        drawLayer(context, atlas, layer);
        continue;
      }
      const leftEye = id === 'eye-left' || id === 'pupil-left';
      const rightEye = id === 'eye-right' || id === 'pupil-right';
      const hasLid = leftEye && layers.has('blink-left') || rightEye && layers.has('blink-right');
      if (blink && hasLid || !blink && (id === 'blink-left' || id === 'blink-right')) continue;

      context.save();
      context.translate(pivotX, pivotY);
      context.rotate(angle);
      context.translate(-pivotX, -pivotY);
      if (id === 'pupil-left' || id === 'pupil-right') {
        const [,, width, height] = layer.source;
        const x = look.x * Math.min(mascot.width * 0.027, width * 0.34);
        const y = look.y * Math.min(mascot.width * 0.02, height * 0.27);
        const mask = id === 'pupil-left' ? leftMask : rightMask;
        if (mask) {
          const [eyeX, eyeY] = mask.eye.position;
          // Constrain the translated iris to the actual alpha silhouette of the eye.
          mask.pixels.globalCompositeOperation = 'source-over';
          mask.pixels.clearRect(0, 0, mask.canvas.width, mask.canvas.height);
          drawLayer(mask.pixels, atlas, layer, { x: x - eyeX, y: y - eyeY });
          mask.pixels.globalCompositeOperation = 'destination-in';
          drawLayer(mask.pixels, atlas, mask.eye, { x: -eyeX, y: -eyeY });
          context.drawImage(mask.canvas, eyeX, eyeY);
        } else drawLayer(context, atlas, layer, { x, y });
      } else drawLayer(context, atlas, layer);
      context.restore();
    }
  };
}

export function ThemeCompanion({ atlasUrl, mascot, mode, paused = false }: {
  readonly atlasUrl: string;
  readonly mascot: ThemeMascot;
  readonly mode: ThemeCompanionMode;
  readonly paused?: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [loaded, setLoaded] = useState<{ url: string; image: HTMLImageElement }>();
  const enabled = mode !== 'off';

  useEffect(() => {
    if (!enabled) return;
    const image = new Image();
    let current = true;
    image.src = atlasUrl;
    void image.decode().then(() => {
      if (current) setLoaded({ url: atlasUrl, image });
    }, () => {});
    return () => { current = false; };
  }, [atlasUrl, enabled]);

  const atlas = loaded?.url === atlasUrl ? loaded.image : undefined;
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext('2d');
    if (!canvas || !context) return;
    const stage = canvas;
    if (!atlas || atlas.naturalWidth !== mascot.atlasWidth || atlas.naturalHeight !== mascot.atlasHeight) {
      context.clearRect(0, 0, mascot.width, mascot.height);
      return;
    }
    const paint = paintCompanion(context, atlas, mascot);
    paint(ORIGIN, 0, false);
    if (mode !== 'dynamic' || paused) return;

    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
    const finePointer = matchMedia('(any-pointer: fine)');
    const center = eyeCenter(mascot);
    const blinkAvailable = mascot.layers.some(layer => layer.id === 'blink-left' || layer.id === 'blink-right');
    let bounds = stage.getBoundingClientRect();
    let focused = document.hasFocus();
    let modalOpen = Boolean(document.querySelector('dialog[open]'));
    let pointer: Point | undefined;
    let look = ORIGIN;
    let angle = 0;
    let blink = false;
    let frame = 0;
    let blinkTimer = 0;
    let lastFrameTime = 0;

    const active = () => focused && !document.hidden && !modalOpen && !reducedMotion.matches && finePointer.matches &&
      bounds.width > 0 && bounds.height > 0;

    function refresh(time: number) {
      frame = 0;
      if (!active()) return;
      let target = ORIGIN;
      if (pointer) {
        const x = (pointer.x - bounds.left - center.x / mascot.width * bounds.width) / 170;
        const y = (pointer.y - bounds.top - center.y / mascot.height * bounds.height) / 135;
        const distance = Math.max(1, Math.hypot(x, y));
        target = { x: x / distance, y: y / distance };
      }
      const elapsed = lastFrameTime ? Math.min(48, time - lastFrameTime) : 16;
      const targetAngle = target.x * (4 * Math.PI / 180);
      look = { x: step(look.x, target.x, elapsed, 48), y: step(look.y, target.y, elapsed, 48) };
      angle = step(angle, targetAngle, elapsed, 95);
      paint(look, angle, blink);
      lastFrameTime = time;
      if (look.x !== target.x || look.y !== target.y || angle !== targetAngle) scheduleFrame();
      else lastFrameTime = 0;
    }

    function scheduleFrame() {
      if (!frame && active()) frame = requestAnimationFrame(refresh);
    }

    function track(event: PointerEvent) {
      if (event.pointerType !== 'mouse' || !active()) return;
      pointer = { x: event.clientX, y: event.clientY };
      scheduleFrame();
    }

    function leave(event: PointerEvent) {
      if (event.pointerType !== 'mouse' || event.type === 'pointerout' && event.relatedTarget !== null) return;
      pointer = undefined;
      scheduleFrame();
    }

    function scheduleBlink() {
      if (blinkTimer || !blinkAvailable || !active()) return;
      blinkTimer = window.setTimeout(() => {
        if (!active()) { blinkTimer = 0; return; }
        blink = true;
        scheduleFrame();
        blinkTimer = window.setTimeout(() => {
          blinkTimer = 0;
          blink = false;
          scheduleFrame();
          scheduleBlink();
        }, BLINK_LENGTH_MS);
      }, 4400 + Math.random() * 2300);
    }

    function stop() {
      cancelAnimationFrame(frame);
      window.clearTimeout(blinkTimer);
      frame = blinkTimer = lastFrameTime = 0;
      pointer = undefined;
      blink = false;
      look = ORIGIN;
      angle = 0;
    }

    function updateActivity() {
      if (active()) scheduleBlink();
      else {
        stop();
        paint(ORIGIN, 0, false);
      }
    }

    function updateBounds() {
      bounds = stage.getBoundingClientRect();
      updateActivity();
      if (pointer) scheduleFrame();
    }

    function focusWindow() { focused = true; updateActivity(); }
    function blurWindow() { focused = false; updateActivity(); }

    function updateModal() {
      const open = Boolean(document.querySelector('dialog[open]'));
      if (open === modalOpen) return;
      modalOpen = open;
      observeDialogs();
      updateActivity();
    }

    const sizeObserver = new ResizeObserver(updateBounds);
    sizeObserver.observe(stage);
    const dialogObserver = new MutationObserver(records => {
      if (modalOpen || records.some(record => record.target instanceof HTMLDialogElement)) updateModal();
    });
    function observeDialogs() {
      dialogObserver.observe(document.body, { subtree: true, childList: modalOpen, attributes: true, attributeFilter: ['open'] });
    }
    observeDialogs();
    const passiveCapture = { passive: true, capture: true };
    window.addEventListener('pointermove', track, passiveCapture);
    window.addEventListener('pointerout', leave, passiveCapture);
    window.addEventListener('pointercancel', leave, passiveCapture);
    window.addEventListener('resize', updateBounds);
    window.addEventListener('focus', focusWindow);
    window.addEventListener('blur', blurWindow);
    document.addEventListener('visibilitychange', updateActivity);
    reducedMotion.addEventListener('change', updateActivity);
    finePointer.addEventListener('change', updateActivity);
    scheduleBlink();

    return () => {
      stop();
      sizeObserver.disconnect();
      dialogObserver.disconnect();
      window.removeEventListener('pointermove', track, passiveCapture);
      window.removeEventListener('pointerout', leave, passiveCapture);
      window.removeEventListener('pointercancel', leave, passiveCapture);
      window.removeEventListener('resize', updateBounds);
      window.removeEventListener('focus', focusWindow);
      window.removeEventListener('blur', blurWindow);
      document.removeEventListener('visibilitychange', updateActivity);
      reducedMotion.removeEventListener('change', updateActivity);
      finePointer.removeEventListener('change', updateActivity);
    };
  }, [atlas, mascot, mode, paused]);

  if (!enabled) return null;
  return <div className="theme-companion" aria-hidden="true">
    <canvas ref={canvasRef} width={mascot.width} height={mascot.height} />
  </div>;
}
