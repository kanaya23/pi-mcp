# Pi-MCP Mediator Design Direction

> Reading this as: Windows local AI mediator desktop utility for power users, in a Google Material You (M3) tonal design language, dial ENERGY 2 / RHYTHM 2 / MOTION 1.

## 1. Identity & Visual Motif

- **Product Role**: A focused Windows desktop mediator between remote AI clients (Gemini, Claude, ChatGPT) and the local workstation via Tailscale Funnel and Antigravity CLI skills.
- **Identity Motif**: Material You tonal surface layering paired with a 3-segment security posture switcher as the visual anchor, using real Material Symbols Outlined vector paths rather than generic icon sets.
- **Typography**: `"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif` for clean native Windows legibility; `"Cascadia Mono", "Consolas", monospace` strictly for command previews, paths, and skill inspection.

## 2. Color Tokens (WCAG AA Verified)

### Light Theme (Default on Windows Light)
- `--md-bg`: `#F8F9FA` (window canvas)
- `--md-surface-low`: `#FFFFFF` (elevated primary surfaces & modal sheet)
- `--md-surface`: `#EFF3F8` (tonal container fill)
- `--md-surface-high`: `#E3E9F0` (active hover / nested code wells)
- `--md-outline`: `#747775` (control borders)
- `--md-outline-variant`: `#C4C7C5` (hairline dividers)
- `--md-on-surface`: `#1F1F1F` (primary text, >15:1 on `#F8F9FA`)
- `--md-on-surface-variant`: `#444746` (secondary text, >8:1 on `#F8F9FA`)
- `--md-primary`: `#0B57D0` (single deliberate Google Blue accent; `#FFFFFF` text gives 6.6:1)
- `--md-on-primary`: `#FFFFFF`
- `--md-primary-container`: `#D3E3FD` (active segmented chip / tonal button)
- `--md-on-primary-container`: `#041E49` (>12:1 on `#D3E3FD`)
- `--md-error`: `#B3261E`
- `--md-error-container`: `#F9DEDC`
- `--md-on-error-container`: `#410E0B`
- `--md-warn-container`: `#FEF0C7`
- `--md-on-warn-container`: `#5C3400`

### Dark Theme (Default on Windows Dark)
- `--md-bg`: `#111318`
- `--md-surface-low`: `#191C22`
- `--md-surface`: `#1E2128`
- `--md-surface-high`: `#282C34`
- `--md-outline`: `#8E9099`
- `--md-outline-variant`: `#44474F`
- `--md-on-surface`: `#E3E2E6` (>13:1 on `#111318`)
- `--md-on-surface-variant`: `#C4C6D0` (>9:1 on `#111318`)
- `--md-primary`: `#A8C7FA` (`#062E6F` text gives >9:1)
- `--md-on-primary`: `#062E6F`
- `--md-primary-container`: `#0842A0`
- `--md-on-primary-container`: `#D3E3FD` (>9:1 on `#0842A0`)
- `--md-error`: `#F2B8B5`
- `--md-error-container`: `#8C1D18`
- `--md-on-error-container`: `#F9DEDC`
- `--md-warn-container`: `#4E3400`
- `--md-on-warn-container`: `#FFDDA1`

## 3. Shape, Elevation & Motion

- **Radius Hierarchy**:
  - `9999px` (pill): strictly for the primary CTA (`Start Funnel` / `Stop Funnel`), the M3 segmented security switcher, and tonal action buttons.
  - `16px`: surface containers (security card, activity/skills panel).
  - `12px`: list items, code previews, inputs, search field.
  - `28px`: modal dialogs (Settings / Connection, Skill Reader).
- **Elevation**: Tonal color steps for resting containers (zero drop shadows). Subtle elevation shadow reserved strictly for modal dialogs and active approval prompts requiring immediate user action.
- **Motion (Dial 1)**: Crisp `150ms cubic-bezier(0.2, 0, 0, 1)` hover/selection transitions only. No floating, bounce, or decorative animations.

## 4. Functional & Copy Economy

- **Silent Readiness**: Zero persistent `[Ready]` or `[Connected]` pills. Healthy operation stays quiet; status badges appear only during active transitions (`Starting Funnel...`, `Stopping...`) or actionable failures (`Funnel offline` + `Retry`).
- **Zero Plumbing Noise**: No PIDs, port numbers, or thread metrics on the main view.
- **Single Primary Action**: `Start Funnel` / `Stop Funnel` is the sole high-emphasis filled button on the resting workspace.
- **Progressive Disclosure**: OAuth credentials, Establish Gate re-arm button, global `~/.agents/skills` toggle, auto-start Funnel toggle, theme selector, and Quit action reside inside the Settings dialog.
- **Copy Discipline**: Zero em-dash characters anywhere in UI, HTML, or docs. Every label names an immediate concrete action or state.
