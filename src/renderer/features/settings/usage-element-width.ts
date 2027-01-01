import { useCallback, useEffect, useState } from 'react';

/** The drawn width of the element given `ref`, 0 until it can be measured. */
export function useElementWidth(): [ref: (node: Element | null) => void, width: number] {
  const [node, setNode] = useState<Element | null>(null);
  const [width, setWidth] = useState(0);
  const ref = useCallback((next: Element | null) => setNode(next), []);

  useEffect(() => {
    if (!node) return;
    const measure = () => setWidth(node.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);

  return [ref, width];
}
