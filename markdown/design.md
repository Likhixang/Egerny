# Egerny Widget Design System

This document is the single reference for visual consistency across all four Egern-native widgets in this repository: **AI-Usage**, **IPCheck**, **ServiceReach**, and **sub-traffic**. Update this file whenever a design token changes.

---

## 1. Color Tokens

All tokens resolve to a `{ light, dark }` object consumed by the Egern Widget DSL.

### Surface

| Token | Light | Dark | Usage |
|---|---|---|---|
| `widgetBg` | `#FFFFFF` | `#151515` | Fallback flat background (accessory families) |
| `card` / `glass` | `rgba(255,255,255,0.65)` | `rgba(255,255,255,0.08)` | Card / panel background over gradient |
| `cardBorder` / `hairline` | `rgba(0,0,0,0.07)` | `rgba(255,255,255,0.10)` | Card border, `borderWidth: 0.5` |
| `pillBg` | `rgba(0,0,0,0.05)` | `rgba(255,255,255,0.10)` | Badge / pill fill |

### Text

| Token | Light | Dark | Usage |
|---|---|---|---|
| `primary` / `text` / `ink` | `#151515` | `#FFFFFF` | Headline, primary value |
| `secondary` / `dim` / `quiet` | `#6E6E73` | `#98989D` | Labels, timestamps, metadata |
| `tertiary` / `faint` | `#8E8E93` | `#636366` | Tertiary detail, icon tint |

### Semantic

| Token | Light | Dark | Usage |
|---|---|---|---|
| `good` / `green` | `#0F7A3C` | `#52D085` | Healthy, available, sufficient |
| `warning` / `amber` | `#925000` | `#FFBC56` | Degraded, low, slow |
| `danger` / `fail` / `rust` | `#B81E1A` | `#FF7066` | Error, exhausted, unreachable |
| `neutral` | `#8E8E93` | `#636366` | Unknown, disabled, N/A |

> **Contrast:** `primary` on widget background passes WCAG AA (≥4.5:1). `secondary` passes AA for large text (≥3:1). Never encode status with color alone — pair with a label or icon.

---

## 2. Gradient Background

All four main-screen widget families (`systemSmall` through `systemExtraLarge`) use a **shared animated gradient** as the widget background. Accessory / lock-screen families fall back to flat `widgetBg`.

### Parameters

```js
const GRAD_HUE = 220; // cool blue-indigo base; identical across all widgets
```

The hue drifts slowly with the hour of day (`±9°`, sine-shaped over 24 h) and receives a small per-hour deterministic jitter (`±3°`), so each refresh looks slightly different without jarring jumps.

The lightness ramp:
- **Light mode:** `97.6%` (top-left) → `93.6%` (bottom-right)
- **Dark mode:** `14.5%` → `6.8%`

Saturation ramp: `56% → 44%` (light), `38% → 30%` (dark).

Linear direction: top-left `{x:0,y:0}` → bottom-right `{x:1,y:1}`.

### Implementation (copy verbatim into each widget JS)

```js
const GRAD_HUE = 220;
function gradHsl(h, s, l) {
  const hue = ((h % 360) + 360) % 360;
  const amp = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const channel = n => {
    const k = (n + hue / 30) % 12;
    const c = l / 100 - amp * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(Math.max(0, Math.min(1, c)) * 255).toString(16).padStart(2, '0');
  };
  return '#' + channel(0) + channel(8) + channel(4);
}
function softGradient() {
  const now = new Date();
  const hours = now.getHours() + now.getMinutes() / 60;
  const slow = Math.sin((hours / 24) * Math.PI * 2) * 9;
  const jitter = Math.abs((Math.sin(Math.floor(now.getTime() / 3600000) * 12.9898) * 43758.5453) % 1);
  const hue = (GRAD_HUE + slow + (jitter - 0.5) * 6 + 360) % 360;
  const lift = (jitter - 0.5) * 1.8;
  const mix = (a, b, t) => a + (b - a) * t;
  const stop = (dh, t) => ({
    light: gradHsl(hue + dh, mix(56, 44, t), mix(97.6, 93.6, t) + lift * 0.5),
    dark: gradHsl(hue + dh, mix(38, 30, t), mix(14.5, 6.8, t) + lift * 0.6),
  });
  return {
    type: 'linear',
    colors: [stop(0, 0), stop(16, 0.5), stop(-12, 1)],
    stops: [0, 0.55, 1],
    startPoint: { x: 0, y: 0 },
    endPoint: { x: 1, y: 1 },
  };
}
```

> Do **not** change `GRAD_HUE` per widget. Doing so makes widgets look inconsistent when placed side-by-side on the same home screen.

---

## 3. Card / Panel Style

Cards float on the gradient background and use a frosted-glass treatment.

```js
// Canonical card object (spread or extend as needed)
{
  backgroundColor: { light: 'rgba(255,255,255,0.65)', dark: 'rgba(255,255,255,0.08)' },
  borderRadius: 12,
  borderWidth: 0.5,
  borderColor: { light: 'rgba(0,0,0,0.07)', dark: 'rgba(255,255,255,0.10)' },
}
```

- **`borderRadius: 12`** everywhere — do not use 9, 13, or 15.
- **`borderWidth: 0.5`** — a hairline is enough; heavier borders look heavy on gradients.
- Inner content padding: `[6, 8, 6, 8]` (compact/small) or `[8, 10, 8, 10]` (normal).
- Do not apply the card style to the widget root itself; it belongs only to inner panels.

---

## 4. Typography

| Role | Size | Weight | Font | Notes |
|---|---|---|---|---|
| Widget title / name | 13 | `semibold` | system | Header left label |
| Small widget title | 11.5 | `semibold` | system | systemSmall only |
| Primary value / hero | 22–27 | `bold` | system | Main number |
| Small hero | 15–18 | `bold` | system | systemSmall |
| Card label | 12 | `medium` | system | Above a value |
| Monospace value | 12–16 | `bold` | Menlo | IP, latency, quota |
| Caption / timestamp | 10–11 | `medium` | system | Footer, secondary info |
| Status badge text | 9.5–11 | `semibold` | system | Pill / badge |

`minScale` defaults:
- `0.65` for compact info rows
- `0.75` for card labels
- `0.80` for captions
- `0.55` for hero numbers (allow aggressive shrink)

---

## 5. Layout & Spacing

### Widget padding

| Family | Padding |
|---|---|
| `systemSmall` | `[11, 11, 10, 11]` |
| `systemMedium` | `[10, 12, 10, 12]` |
| `systemLarge` | `[13, 13, 12, 13]` |
| `systemExtraLarge` | `[14, 16, 13, 16]` |
| Accessory families | `[2, 4, 2, 4]` or `0` |

### Spacing rhythm

Use multiples of 2 for gaps inside components, multiples of 4 between components:
- Icon-to-label gap: `5`
- Row items: `4`
- Between card rows: `6–8`
- Between header and first card: `6–8`
- Between last card and footer: `4–6`

### Stack defaults

- Row stacks: `alignItems: 'center'`
- Column stacks: `alignItems: 'start'`
- Stretch to fill: add `flex: 1` to the child that should expand, not to both.

---

## 6. Header Pattern

Every widget has a header row:

```
[icon 12-13pt] [gap 5] [widget title semibold flex:1] [optional region/count] [status/score bold 10-11pt]
```

- Icon: SF Symbol, tinted with the current status tone or `secondary`.
- Title: `13` on medium/large, `11.5` on small.
- Right side: a compact summary (count, score, ratio) in `bold 10–11` using status tone.
- Do **not** place a large logo in the header on small families; keep it compact.

---

## 7. Progress Bar

Used in AI-Usage (quota), sub-traffic (meter), and ServiceReach (latency).

```js
// Filled segment
{ type: 'stack', flex: fraction, height: 4, borderRadius: 2, backgroundColor: toneColor, children: [] }
// Track segment
{ type: 'stack', flex: 1 - fraction, height: 4, children: [] }
// Track background container
{ height: 4, backgroundColor: { light: '#DDDEE3', dark: '#444449' }, borderRadius: 2 }
```

- Track height: **4 pt** always.
- Bar `borderRadius`: **2** (half of height).
- Use SVG for bars that need a fixed pixel width (ServiceReach latency bars) since flex bars cannot have known pixel widths in some layout contexts.

---

## 8. Accessory / Lock Screen

- `accessoryInline`: single `text` node, no background, no padding.
- `accessoryRectangular`: `padding: [3, 4, 3, 4]`, max 2 text rows.
- `accessoryCircular`: `padding: 3`, center-aligned column, 2–3 short text nodes.
- Do **not** use gradient or colored backgrounds for accessory families.
- Do not include decorative icons in accessory inline — space is too tight.

---

## 9. Per-Widget Notes

### AI-Usage
- Multi-account list; card-per-account layout.
- Each card: account name + status label row, then metric rows with inline progress bar.
- Small (`systemSmall`): one account, no card chrome (`backgroundColor: transparent`, no border).
- Medium+: full card chrome with `borderRadius: 12`.
- Logo: provider-specific base64 PNG, `12–13 pt`, `borderRadius: 3.5`.

### IPCheck
- Dual-source (Net.Coffee + IPFinal) IP reputation dashboard.
- `systemSmall`: single IP card + source score row.
- `systemMedium`: side-by-side source panels.
- `systemLarge`: full detail — score breakdown, risk factors, ASN.
- Score pill uses `pillBg` with colored text; do not use colored fill on the pill itself.

### ServiceReach
- Concurrent HTTP probe grid.
- `systemSmall`: single-column list with dot indicators.
- `systemMedium`: compact card grid (4 columns max).
- `systemLarge` / `systemExtraLarge`: full card grid with latency bars.
- Latency bar color: green (`#30D158`) when fast, amber (`#FF9F0A`) when slow, red (`#FF453A`) when unreachable. These are fixed SVG colors (not theme-aware) because SVG is rasterized once.
- Accessory circular: ring image showing ok/total fraction.

### sub-traffic
- Single subscription traffic meter.
- `systemSmall`: header + hero value + bar + summary line.
- `systemMedium`: flat text layout (no nested stacks) for performance.
- `systemLarge`: hero + bar + details panel + 7-day history chart + region grid.
- `systemExtraLarge`: two-column split between traffic overview and region inventory.
- History bars: 7-day column chart, `height` proportional to peak, `width: 12`.
- Region inventory: sorted by count descending; "其余" bucket for overflow.

---

## 10. Adding a New Widget

1. Copy the `gradHsl` + `softGradient` block verbatim (Section 2).
2. Use `GRAD_HUE = 220`. Do not change it.
3. Define color tokens using the values in Section 1 (rename to match your local convention, but keep the hex values).
4. Use `backgroundGradient: softGradient()` on the widget root for all main-screen families.
5. Use the canonical card style (Section 3) for all inner panels.
6. Follow the header pattern (Section 6).
7. Add a per-widget note to Section 9 of this document.
