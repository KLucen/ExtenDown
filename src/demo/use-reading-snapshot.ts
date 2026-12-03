import { useEffect, useRef, useState } from 'react';

export interface ReadingSnapshot {
  readonly documentKey: number;
  readonly revision: number;
  readonly source: string;
}

const LARGE_DOCUMENT_LENGTH = 16_000;
const INPUT_PAUSE_MS = 80;
const MAX_WAIT_MS = 400;

/** Let source typing paint before rebuilding a large document's reading view. */
export function useReadingSnapshot(current: ReadingSnapshot, immediate: boolean): ReadingSnapshot {
  const [published, setPublished] = useState(current);
  const waitingSince = useRef<number | null>(null);
  const defer = !immediate && current.source.length >= LARGE_DOCUMENT_LENGTH &&
    current.documentKey === published.documentKey;

  useEffect(() => {
    if (!defer || published === current) {
      waitingSince.current = null;
      if (published !== current) setPublished(current);
      return;
    }
    const now = performance.now();
    waitingSince.current ??= now;
    const delay = Math.min(INPUT_PAUSE_MS, Math.max(0, waitingSince.current + MAX_WAIT_MS - now));
    const timer = window.setTimeout(() => {
      waitingSince.current = null;
      setPublished(current);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [current, defer, published]);

  return defer ? published : current;
}
