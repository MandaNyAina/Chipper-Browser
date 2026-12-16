export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function contentBounds(
  win: { width: number; height: number },
  chromeHeight: number,
  htmlFullscreen: boolean,
): Bounds {
  if (htmlFullscreen) {
    return { x: 0, y: 0, width: win.width, height: win.height };
  }
  return {
    x: 0,
    y: chromeHeight,
    width: win.width,
    height: Math.max(0, win.height - chromeHeight),
  };
}
