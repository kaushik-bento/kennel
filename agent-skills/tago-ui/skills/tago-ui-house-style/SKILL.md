---
name: tago-ui-house-style
description: Tago (tagohealth) UI house style and Kaushik's design rules. Use for ANY UI, frontend, dashboard, chart, page, component or styling work in Tago / BentoLabs-ai repos (tago-demo, tag, tagohealth-site), before writing UI code and before calling UI work done. Overrides generic design skills (frontend-design, theme-factory) where they conflict.
---

# Tago UI house style

This is a product for medical practices: calm, trustworthy, premium, Stripe/Apple-quiet.
When this conflicts with a generic design skill, this file wins. Do not invent a new
"distinctive" palette or typeface: the brand is already decided.

## Brand (source: tagohealth.com, repo BentoLabs-ai/tagohealth-site, `dist/style.css`)

- Light mode only. Mostly white and grey:
  `--white #fff`, `--soft #f5f5f7` (page/well background), `--hair #e8e8ed` (hairlines),
  `--line #d2d2d7` (borders), `--muted #6e6e73` (secondary text), `--ink #1d1d1f` (text).
- Accent is subtle and used sparingly (one accent per screen region): brand blue `#5b9bff`.
  Category colors exist (`#9b7bff` violet, `#3cbf6a` green, `#ff8a55` orange) for data
  series and status only, never as decoration or large fills. Green means money recovered /
  success only; never show a bad state (blocked, denied, overdue) in green.
- Type: Geist (fallback -apple-system, Helvetica Neue, Arial), Geist Mono for numbers/IDs
  where tabular alignment matters. Use `font-variant-numeric: tabular-nums` for money columns.
- Radius 16px for cards/composer, 999px for pills, 8-12px for small controls.
- Easing `cubic-bezier(.16,.8,.24,1)`. Transitions 200-400ms; nothing snaps, nothing bounces.

## Hard rules (Kaushik)

1. No colored left-border cards (no `border-left: 3px solid <color>` accents). Use a full
   1px hairline border or no border.
2. No decorative shadows. `box-shadow: none` on cards. A single very soft shadow is allowed
   only on true floating layers (popover, menu, modal).
3. Lucide icons only (`lucide-react`), one consistent stroke width (1.75 or 2) and size per
   context. No emoji, no hand-drawn SVG icons, no mixed icon sets.
4. Agents are mascot blobs (reuse the repo's mascot component if one exists; otherwise soft rounded blob shapes in brand colors), not generic avatars, robots or initials.
5. Logos (payers, integrations, EHRs) sit in fixed, equal-size boxes (e.g. 32x32 or 40x40,
   `object-fit: contain`, same inner padding, same gap to the label). Names, numbers and bars
   line up in fixed columns (CSS grid with explicit column widths). No truncated names like
   "UnitedHealt..." - size the column for the longest real name. No irregularities.
6. One obvious focus per screen: one hero element, everything else visibly secondary.
7. Low text. Short labels, no paragraphs on dashboards, no raw data dumps or 10-row tables
   when 3-5 actionable rows will do. Every row should say what is happening and what is next.
8. Spacing on a 4/8px grid (Stripe-like): 8, 12, 16, 24, 32, 48, 64. Consistent gutters,
   no cramped logos, no large dead gaps, no half-empty first fold.
9. Charts must match the numbers shown next to them (same totals, same units, same period).
   If a headline says $103k, the chart's total is $103k. Lines that are meant to show change
   must visibly change (no flat line for a "drop"). Legends toggle series when there are
   several. No chart without labelled axes or values.
10. No placeholder text, "undefined", "NaN", lorem ipsum, raw JSON, or internal names
    (e.g. "keel") in the UI. No empty tabs.
11. Streaming text animates one block at a time; finished blocks never re-animate.

## Before you say a UI change is done

Run the screenshot self-review (Playwright), at BOTH 1440x900 and 1280x800, for every screen
and state you touched (empty, loading, live/mid-animation, populated, error):
- Save under `$SHOTS_DIR` or `<repo>/.agent-shots/` (git-ignored; never commit them).
- Open and look at every PNG yourself. Check: clipping, misalignment, uneven logo boxes,
  overlap, empty space, clutter, wrong colors vs this file, numbers that disagree with charts.
- Fix and re-shoot until both sizes look right. List every screenshot you viewed with a
  one-line verdict in your final report.
