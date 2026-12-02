import { PluginValidationError } from './validation.ts';

export const MASCOT_HOST_API = '1.2.0';
export const MAX_MASCOT_ATLAS_BYTES = 512 * 1024;

const MAX_STAGE_SIDE = 1024;
const MAX_ATLAS_SIDE = 2048;
const LAYER_IDS = [
  'rear-hair', 'tail', 'body', 'face', 'eye-left', 'eye-right', 'pupil-left', 'pupil-right',
  'blink-left', 'blink-right', 'brows', 'front-hair', 'accessories',
] as const;

export type MascotLayerId = (typeof LAYER_IDS)[number];

export interface MascotLayer {
  readonly id: MascotLayerId;
  readonly source: readonly [x: number, y: number, width: number, height: number];
  readonly position: readonly [x: number, y: number];
}

export interface ThemeMascot {
  readonly schemaVersion: 1;
  readonly width: number;
  readonly height: number;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly headPivot: readonly [x: number, y: number];
  /** Painted from back to front. */
  readonly layers: readonly MascotLayer[];
}

function object(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new PluginValidationError(`${label} 含有未支持的角色配置。`);
  }
  return value as Record<string, unknown>;
}

function integer(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new PluginValidationError(`${label} 超出角色坐标范围。`);
  }
  return value;
}

function point(value: unknown, width: number, height: number, label: string): [number, number] {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new PluginValidationError(`${label} 须包含两个坐标。`);
  }
  return [integer(value[0], 0, width, label), integer(value[1], 0, height, label)];
}

export function validateThemeMascot(value: unknown): ThemeMascot {
  const model = object(value, ['schemaVersion', 'width', 'height', 'atlasWidth', 'atlasHeight', 'headPivot', 'layers'], 'mascot.json');
  if (model.schemaVersion !== 1) throw new PluginValidationError('角色模型须使用 schemaVersion 1。');
  const width = integer(model.width, 1, MAX_STAGE_SIDE, '角色宽度');
  const height = integer(model.height, 1, MAX_STAGE_SIDE, '角色高度');
  const atlasWidth = integer(model.atlasWidth, 1, MAX_ATLAS_SIDE, '图集宽度');
  const atlasHeight = integer(model.atlasHeight, 1, MAX_ATLAS_SIDE, '图集高度');
  const headPivot = point(model.headPivot, width, height, '头部锚点');
  if (!Array.isArray(model.layers) || model.layers.length < 3 || model.layers.length > LAYER_IDS.length) {
    throw new PluginValidationError('角色图层数量无效。');
  }
  const ids = new Set<MascotLayerId>();
  const layers = model.layers.map((candidate): MascotLayer => {
    const layer = object(candidate, ['id', 'source', 'position'], '角色图层');
    const id = LAYER_IDS.find(item => item === layer.id);
    if (!id || ids.has(id)) throw new PluginValidationError('角色图层 ID 未知或重复。');
    ids.add(id);
    if (!Array.isArray(layer.source) || layer.source.length !== 4) {
      throw new PluginValidationError('角色图层须声明图集裁切区。');
    }
    const layerWidth = integer(layer.source[2], 1, Math.min(width, atlasWidth), '图层宽度');
    const layerHeight = integer(layer.source[3], 1, Math.min(height, atlasHeight), '图层高度');
    const x = integer(layer.source[0], 0, atlasWidth - layerWidth, '图集横坐标');
    const y = integer(layer.source[1], 0, atlasHeight - layerHeight, '图集纵坐标');
    return { id, source: [x, y, layerWidth, layerHeight],
      position: point(layer.position, width - layerWidth, height - layerHeight, '图层位置') };
  });
  if (!ids.has('body') || !ids.has('pupil-left') || !ids.has('pupil-right')) {
    throw new PluginValidationError('角色模型须包含身体和双眼虹膜图层。');
  }
  return { schemaVersion: 1, width, height, atlasWidth, atlasHeight, headPivot, layers };
}

interface WebPDimensions {
  readonly width: number;
  readonly height: number;
}

function sameDimensions(left: WebPDimensions, right: WebPDimensions): boolean {
  return left.width === right.width && left.height === right.height;
}

/** Read the bounded canvas and actual frame headers before asking WebView to decode pixels. */
function webpDimensions(bytes: Uint8Array): WebPDimensions | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const textAt = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (bytes.length < 20 || textAt(0) !== 'RIFF' || view.getUint32(4, true) !== bytes.length - 8 || textAt(8) !== 'WEBP') return;

  let canvas: WebPDimensions | undefined;
  let frame: WebPDimensions | undefined;
  let alpha = false;
  let expectsAlpha = false;
  for (let offset = 12; offset < bytes.length;) {
    if (frame || offset + 8 > bytes.length) return;
    const chunk = textAt(offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + size + (size & 1);
    if (end > bytes.length || (size & 1) && bytes[end - 1] !== 0) return;
    if (chunk === 'VP8X') {
      if (offset !== 12 || size !== 10 || (view.getUint32(start, true) & ~0x10) !== 0) return;
      expectsAlpha = bytes[start] === 0x10;
      const uint24 = (at: number) => bytes[at] + bytes[at + 1] * 256 + bytes[at + 2] * 65536;
      canvas = { width: uint24(start + 4) + 1, height: uint24(start + 7) + 1 };
    } else if (chunk === 'ALPH') {
      if (!canvas || !expectsAlpha || alpha || size <= 1) return;
      alpha = true;
    } else if (chunk === 'VP8L') {
      if (alpha || size <= 5 || bytes[start] !== 0x2f) return;
      const bits = view.getUint32(start + 1, true);
      if (bits >>> 29) return;
      frame = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    } else if (chunk === 'VP8 ') {
      if (size <= 10 || (bytes[start] & 1) !== 0 || bytes[start + 3] !== 0x9d ||
          bytes[start + 4] !== 0x01 || bytes[start + 5] !== 0x2a || expectsAlpha !== alpha) return;
      frame = { width: view.getUint16(start + 6, true) & 0x3fff, height: view.getUint16(start + 8, true) & 0x3fff };
    } else {
      // Animated WebP, metadata and unknown chunks are outside the atlas format.
      return;
    }
    offset = end;
  }
  return frame && (!canvas || sameDimensions(frame, canvas)) ? frame : undefined;
}

export function validateMascotAtlas(value: unknown, model: ThemeMascot): Uint8Array<ArrayBuffer> {
  if (!(value instanceof Uint8Array) || value.byteLength > MAX_MASCOT_ATLAS_BYTES) {
    throw new PluginValidationError('角色图集须为受大小限制的 WebP 文件。');
  }
  const dimensions = webpDimensions(value);
  if (!dimensions || dimensions.width !== model.atlasWidth || dimensions.height !== model.atlasHeight ||
      dimensions.width > MAX_ATLAS_SIDE || dimensions.height > MAX_ATLAS_SIDE) {
    throw new PluginValidationError('角色图集须为与模型尺寸匹配的静态 WebP 文件。');
  }
  return value.slice();
}
