import type { SKRSContext2D } from "@napi-rs/canvas";

export const FRAME_WIDTH = 1920;
export const FRAME_HEIGHT = 1080;
export const FONT_FAMILY = "Noto Sans CJK SC";
export const DISPLAY = `"${FONT_FAMILY}", sans-serif`;
export const MONO = '"JetBrains Mono", "DejaVu Sans Mono", monospace';

export const INK = "#f2f5f2";
export const MUTED = "#9baeb7";
export const FAINT = "#8499a5";
export const LIME = "#d9fb86";
export const GOLD = "#ffce76";
export const LINE = "#263a43";

export const BOARD = { x: 252, y: 125, size: 832 };
export const RAIL = { x: 1292, width: 580 };
export const EDGE = 48;
export const TAU = Math.PI * 2;

export const label = (
  ctx: SKRSContext2D,
  text: string,
  x: number,
  y: number,
  color = MUTED,
  size = 15,
  spacing = 2,
): void => {
  ctx.font = `600 ${String(size)}px ${MONO}`;
  ctx.letterSpacing = `${String(spacing)}px`;
  ctx.fillStyle = color;
  ctx.fillText(text, x, y);
  ctx.letterSpacing = "0px";
};

export const headline = (
  ctx: SKRSContext2D,
  text: string,
  x: number,
  y: number,
  size: number,
  color = INK,
  maxWidth?: number,
): void => {
  ctx.font = `900 ${String(size)}px ${DISPLAY}`;
  ctx.fillStyle = color;
  if (maxWidth === undefined || ctx.measureText(text).width <= maxWidth) {
    ctx.fillText(text, x, y);
    return;
  }
  const characters = Array.from(text);
  while (characters.length > 0 && ctx.measureText(`${characters.join("")}…`).width > maxWidth) {
    characters.pop();
  }
  ctx.fillText(`${characters.join("")}…`, x, y);
};

export const polygon = (
  ctx: SKRSContext2D,
  points: readonly (readonly [number, number])[],
): void => {
  ctx.beginPath();
  points.forEach(([x, y], index) => {
    if (index === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.closePath();
};

/** Panel with a cut at the top right and bottom left. Also used as a clipping path. */
export const plate = (
  ctx: SKRSContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  cut: number,
): void =>
  polygon(ctx, [
    [x, y],
    [x + width - cut, y],
    [x + width, y + cut],
    [x + width, y + height],
    [x + cut, y + height],
    [x, y + height - cut],
  ]);

export const rule = (
  ctx: SKRSContext2D,
  x: number,
  y: number,
  width: number,
  color = LINE,
): void => {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, width, 1);
};

export const mark = (
  ctx: SKRSContext2D,
  x: number,
  y: number,
  size: number,
  seat: number,
  color: string,
): void => {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size, size);
  ctx.fillStyle = color;
  switch (seat) {
    case 0:
      polygon(ctx, [
        [-1, 0.68],
        [0, -1],
        [1, 0.68],
        [0.32, 0.68],
        [0, 0.14],
        [-0.32, 0.68],
      ]);
      ctx.fill();
      break;
    case 1:
      polygon(ctx, [
        [0, -1],
        [1, 0],
        [0, 1],
        [-1, 0],
      ]);
      ctx.moveTo(0, -0.32);
      ctx.lineTo(0.32, 0);
      ctx.lineTo(0, 0.32);
      ctx.lineTo(-0.32, 0);
      ctx.closePath();
      ctx.fill("evenodd");
      break;
    case 2:
      polygon(ctx, [
        [-1, -0.76],
        [-0.27, -0.76],
        [-0.27, 0.76],
        [-1, 0.76],
      ]);
      ctx.fill();
      polygon(ctx, [
        [0.27, -0.76],
        [1, -0.76],
        [1, 0.76],
        [0.27, 0.76],
      ]);
      ctx.fill();
      break;
    default:
      polygon(ctx, [
        [-1, -0.68],
        [-0.64, -0.96],
        [0, -0.36],
        [0.64, -0.96],
        [1, -0.68],
        [0, 1],
      ]);
      ctx.fill();
  }
  ctx.restore();
};
