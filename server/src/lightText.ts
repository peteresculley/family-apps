// Words for a light's state, used by the server (MCP tools) and the Family app. Shared like recipeText.ts.

export interface LightStateLike {
  on: boolean;
  brightness: number;
  hue: number | null;
  saturation: number | null;
  colorTemp: number | null;
}

/** Colours to pick by name (the Family app's swatches, the set_light tool). */
export const COLOURS: Record<string, { hue: number; saturation: number } | { colorTemp: number }> = {
  'warm white': { colorTemp: 2700 },
  white: { colorTemp: 4000 },
  'cool white': { colorTemp: 6500 },
  red: { hue: 0, saturation: 100 },
  orange: { hue: 30, saturation: 100 },
  yellow: { hue: 55, saturation: 100 },
  green: { hue: 120, saturation: 80 },
  'light blue': { hue: 200, saturation: 55 },
  blue: { hue: 230, saturation: 100 },
  purple: { hue: 275, saturation: 80 },
  pink: { hue: 320, saturation: 60 },
};

/** A name for a colour: the preset when it is one, else roughly what it looks like. */
export function colourName(s: Pick<LightStateLike, 'hue' | 'saturation' | 'colorTemp'>): string {
  for (const [name, c] of Object.entries(COLOURS)) {
    if ('colorTemp' in c ? c.colorTemp === s.colorTemp : c.hue === s.hue && c.saturation === s.saturation) return name;
  }
  if (s.colorTemp !== null) return s.colorTemp < 3300 ? `warm white (${s.colorTemp} K)` : s.colorTemp < 5000 ? `white (${s.colorTemp} K)` : `cool white (${s.colorTemp} K)`;
  const h = s.hue ?? 0;
  if ((s.saturation ?? 0) < 15) return 'white';
  const name = h < 15 || h >= 340 ? 'red' : h < 45 ? 'orange' : h < 70 ? 'yellow' : h < 165 ? 'green' : h < 215 ? 'light blue' : h < 255 ? 'blue' : h < 290 ? 'purple' : 'pink';
  return `${name} (hue ${h}, ${s.saturation}%)`;
}

/** "off", or "on, 60%, light blue". */
export function describeLight(s: LightStateLike | null): string {
  if (!s) return 'unknown';
  return s.on ? `on, ${s.brightness}%, ${colourName(s)}` : 'off';
}

/** A CSS colour that looks like the light (for swatches and the history's timeline). */
export function cssColour(s: Pick<LightStateLike, 'hue' | 'saturation' | 'colorTemp'>): string {
  if (s.colorTemp !== null) {
    // 2500 K: amber; 6500 K: bluish white.
    const t = Math.min(1, Math.max(0, (s.colorTemp - 2500) / 4000));
    return `hsl(${Math.round(35 + t * 175)} ${Math.round(90 - t * 60)}% ${Math.round(75 + t * 12)}%)`;
  }
  return `hsl(${s.hue ?? 0} ${s.saturation ?? 0}% ${Math.round(85 - (s.saturation ?? 0) * 0.3)}%)`;
}
