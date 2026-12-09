# App UI Design System

> Executable frontend contract for Favbase `app.html`. Visual rationale, the
> adaptation matrix and the reference evidence live in
> `docs/25_app-ui-minimal-alignment-manual-2026-09-01.md` (Step 0-10, the
> current route). `docs/23_favbase-app-minimal-dashboard-v7-adaptation-plan-zh-CN.md`
> is the first round and is history only — docs/25 section 3.1 overturned most
> of its conclusions. There is no root `DESIGN.md`; earlier revisions of this
> line and of `entrypoints/app/index.html` pointed at one that was never
> written (docs/25 appendix D-1).

## 1. Scope

This specification applies to the React/MUI app under `entrypoints/app/**`.
It does not apply to WXT content-script Shadow DOM interfaces.

The system adapts the Minimal Dashboard v7 operational skeleton to Favbase's
own content, routes, product language and states. It is not a copy of the
reference product's business model or palette.

## 2. Source Owners

| Concern | Owner |
| --- | --- |
| Static colors, fonts, schemes | `entrypoints/app/theme/theme-config.ts` |
| Semantic palette roles | `entrypoints/app/theme/core/palette.ts` |
| Typography variants | `entrypoints/app/theme/core/typography.ts` |
| Elevation | `entrypoints/app/theme/core/shadows.ts`, `custom-shadows.ts` |
| MUI defaults | `entrypoints/app/theme/core/components.tsx` |
| Theme creation | `entrypoints/app/theme/create-theme.ts` |
| Shell variables | `entrypoints/app/layouts/core/css-vars.ts`, `dashboard/css-vars.ts` |
| Shared item card | `entrypoints/app/components/collection/collection-card.tsx` |
| Chart primitives | `entrypoints/app/components/chart/` |
| Shared collection page | `entrypoints/app/components/collection/collection-page-scaffold.tsx` |

Do not restate global tokens in page components. Change the owner and let
consumers inherit it.

## 3. Technology Contract

- React 19.
- MUI 9 CSS-variable theme (`@mui/material` 9.x; manifest `minimum_chrome_version` 117 is
  MUI 9's browser floor).
- No system props on `Box`/`Stack`/`Typography`/`Grid`/`Link`: layout and color go through
  `sx`. `Typography color="text.secondary"` type-checks in v9 but applies no style — use
  `sx={{ color: 'text.secondary' }}`.
- Emotion through MUI only.
- `minimal-shared` for `varAlpha`, palette channels and font helpers.
- Iconify through the existing offline registry.
- Hash routing only. Chrome extension pages must not use browser path routing.

Do not add a second component system.

### Heavyweight UI vendors

A package that ships its own DOM layer or stylesheet (`simplebar-react`,
`sonner`) gets exactly one owner directory under `entrypoints/app/components/`.
Callers import the owner's barrel, never the package. `lib/**` and
`entrypoints/app/hooks/**` never see either name.

The guard is one shared table — `VENDOR_RULES` in
`tests/ui-vendor-boundaries.test.ts` — not one guard file per package. Adding a
vendor is one row. Two files enforcing one rule is the rule rotting in one of
them. Each row is asserted in both directions: no importer outside the owner,
and at least one importer inside it, so a rule guarding a package nobody uses
cannot silently stop meaning anything.

The owner barrel re-exports only what callers need. `components/snackbar/`
exports `toast` but deliberately not `Toaster`: a second, unskinned region
would silently swallow half the app's toasts.

## 4. Palette

### Static values

Favbase keeps its coral brand hue and uses the Minimal v7 neutral ramp:

~~~text
primary.lighter      #FEE9E1
primary.light        #FDA48A
primary.main         #FC7E5B
primary.dark         #C4502E
primary.darker       #7A2714
primary.contrastText #1F1B17

grey.50            #FCFDFD
grey.100           #F9FAFB
grey.200           #F4F6F8
grey.300           #DFE3E8
grey.400           #C4CDD5
grey.500           #919EAB
grey.600           #637381
grey.700           #454F5B
grey.800           #1C252E
grey.900           #141A21
~~~

`primary` is **one ramp shared by both schemes** (docs/25 Step 2): the dark
scheme's old `primary.lighter #3A2A24` re-ink is gone, because a per-scheme
constant cannot follow a preset. The appearance drawer's six primary presets
(`theme/with-settings/color-presets.ts`) replace the whole ramp, and two values
are derived from whatever `main`/`darker`/`light` the preset brings:
`contrastText` by `pickContrastText` (ink `#1F1B17` or white, whichever clears
WCAG on `main` — docs/25 D14) and `text.accent` by `accentTextFor` (light
`primary.darker`, dark `primary.light`). Never hard-code a brand shade that a
preset is supposed to move; wash with
`varAlpha(theme.vars.palette.primary.mainChannel, 0.08 / 0.16)` and ink with
`text.accent`. The only brand text that is not `text.accent` is the two
`primary.dark` labels the user accepted: the active nav root title (section 8)
and the Settings tracks' selected tab label (section 11).

### Semantic roles

Component code uses semantic variables:

~~~tsx
color: theme.vars.palette.text.primary
color: theme.vars.palette.text.secondary
color: theme.vars.palette.text.accent
bgcolor: theme.vars.palette.background.default
bgcolor: theme.vars.palette.background.paper
bgcolor: theme.vars.palette.background.neutral
borderColor: theme.vars.palette.divider
~~~

The app canvas is exact and scheme-specific:

~~~text
background.default (light)  #FFFFFF
background.default (dark)   #141A21
~~~

One setting moves it: the appearance drawer's high-contrast option repaints the
**light** canvas with `grey.200` (`#F4F6F8`) and swaps `customShadows.card` for
`z1` (`with-settings/update-core.ts`); the dark canvas is unchanged. Read the
canvas through `background.default`, never through a literal.

Forbidden in component code:

~~~tsx
color: '#1C252E'
bgcolor: '#FFFFFF'
bgcolor: 'grey.100'
backgroundColor: 'rgba(0,0,0,.08)'
~~~

Use `varAlpha(theme.vars.palette.<channel>, alpha)` for transparency.

### Dark mode

`colorSchemes.light` and `colorSchemes.dark` are both mandatory. Dark mode
is not optional just because the free reference is light-only.

- Default: `#141A21`
- Paper: `#1C252E`
- Neutral: `#222B34` (quieter than Minimal's `#28323D`, which drops the dark
  youtube tile to 2.95:1 — docs/25 C-2)
- Text primary: `#FFFFFF`
- Text secondary: `#919EAB` (grey 500; disabled is grey 600 `#637381`)
- Link/action text: `#FDA48A` — that is `text.accent`, i.e. the *preset's*
  `primary.light`, not a constant

The ink values are Minimal's dark ramp (white / grey 500 / grey 600, docs/25
D12). Earlier revisions of this list carried the docs/23 values `#F4F6F8` /
`#C4CDD5`, which the theme has never set (corrected 2026-09-04, docs/25
Step 10); `theme-config.ts` `scheme.dark` is the only owner.

Every app UI change is checked in both schemes.

### Platform identity

`theme.vars.palette.platform[platform]` is the only platform-color source.

- Allowed: platform glyph and platform-owned data graphic.
- Forbidden: body text, panel background, selected navigation, focus ring.
- Black-logo brands declare `palette: 'ink'` in `PLATFORM_META` and resolve to
  the current scheme's text ink in the palette owner; which ones they are is
  read from the descriptor, not listed here.
- Brand values live in `PLATFORM_META.palette` (docs/26 Step 2), one entry per
  platform; `core/palette.ts` derives both schemes from it and never lists
  platforms itself. `core/palette.test.ts` locks every brand hex as a literal.

Brand-colored platforms must retain at least 3:1 contrast on
`background.default` and `background.neutral`.

## 5. Typography

DM Sans Variable is the UI family. Barlow is the display family.

| Variant | Contract |
| --- | --- |
| h1 | Barlow 700, 28px |
| h2 | Barlow 700, 24px |
| h3 | Barlow 600, 20px |
| h4 | DM Sans 600, 16px |
| h5 | DM Sans 600, 14px |
| h6 | DM Sans 600, 14px |
| subtitle1 | DM Sans 600, 16px |
| subtitle2 | DM Sans 600, 14px |
| body1 | DM Sans 400, 16px |
| body2 | DM Sans 400, 14px |
| caption | DM Sans 400, 12px |
| button | DM Sans 600, 14px |

Rules:

- No viewport-fluid type.
- No component-local font family.
- No body text below 12px.
- Dynamic numbers use tabular numerals.
- Each route has one semantic `h1`.
- MUI subtitle variants map to `p` so item titles are not false headings.
- All variants use zero letter spacing; sizes do not scale with the viewport.

One page call site is exempt from the two viewport rules above, and only one:
the Dashboard KPI figure (`[data-slot="kpi-value"]`) follows Minimal's `h4` —
DM Sans 700, line height 1.5, 20px, 24px from `md` (docs/31 Step 5, user
decision 2026-09-28). The override is written at that call site
(`sections/overview/analytics-widget-summary.tsx`) over `variant="h4"`, which
already inherits DM Sans, so the call site sets no `fontFamily`; no variant in
the table changes and the theme does not regain
`responsiveFontSizes`. It is not a precedent: any other element that wants to
scale with the viewport needs its own decision. (The theme's input text,
15px and 16px below `sm` from `core/components/text-field.tsx`, is a
theme-owned Minimal port from docs/25 Step 1, not a page call site.)

> **Warning — a pixel offset in the reference can encode its type scale.** The
> variants above are smaller than Minimal's and do not scale with the viewport,
> so an offset tuned to Minimal's line box is wrong here. Found in welcome's
> `ProductTour` (outside this spec's scope, same typography; docs/35 §7): the
> source centres a 28px icon on an `h3` title with `mt: '10px'`, which is
> (48 − 28) / 2 for Minimal's `h3` at `lg` (32px × 1.5). Here `h3` is
> 20px × 1.3 = 26px, and the copied number put the icon 11px low (measured).
>
> ~~~tsx
> // Wrong: number copied from $MIN/sections/home/home-highlight-features.tsx
> <Iconify width={28} sx={{ mt: '10px' }} />
>
> // Correct: derived from the variant the icon sits beside ((26 − 28) / 2 = −1px)
> <Iconify
>   width={28}
>   sx={(theme) => ({
>     mt: `calc((calc(${theme.typography.h3.fontSize} * ${theme.typography.h3.lineHeight}) - 28px) / 2)`,
>   })}
> />
> ~~~
>
> When porting, read every literal margin, `top` or height that sits beside
> text as a function of a `theme.typography` variant, and recompute it.

## 6. Shape And Elevation

`theme.shape.borderRadius = 8` is the base. Page code grades **down** from it
with a numeric `sx` unit; every step **up** is derived by the theme owner and is
not written in a page (docs/25 Step 1, section 3.1 — docs/23's "8px everywhere"
is overturned):

Page-local units:

- `0.5` unit (4px): embedded media, progress and compact marks.
- `0.75` unit (6px): compact rows and tooltips.
- `1` unit (8px): buttons, fields and panels.
- `2` units (16px): only to match an adjacent Card.
- `50%`: circular or naturally pill-shaped controls only.

Theme-derived surfaces (`core/components/`, do not restate):

| Surface | Radius | Source |
| --- | --- | --- |
| Card, Dialog paper, Skeleton `rounded` | 16px | base x2 |
| Popover / Menu / Autocomplete paper | 10px | base x1.25, `mixins.paperStyles(dropdown)` |
| Avatar `rounded` | 12px | base x1.5 |
| Tooltip, MenuItem | 6px | base x0.75 |
| Chip | 8px small / 10px medium | literal in `chip.tsx`, not base-derived |

Elevation: **both schemes cast a real shadow.** `customShadows.card` is never
`'none'` — light casts the grey 500 channel, dark casts the black channel
(`core/custom-shadows.ts`). docs/23's dark "divider hairline plus `card: 'none'`"
is overturned (docs/25 Step 1); a dark Card that only has a hairline reads as a
flat region, not a card. Floating overlays use `dropdown` or `dialog`.
Clickable cards may raise to `z16` on hover. `MuiCard` reads its radius and
shadow through `var(--card-radius, ...)` / `var(--card-shadow, ...)`, so a
single card can be flattened by setting those two variables on it instead of
re-declaring the surface.

Never combine a full Card border with a broad Card shadow. Never put a Card
inside another Card.

## 7. MUI Defaults

`theme/core/components/` owns one file per MUI family (`index.ts` spreads
them). Values below are the resolved contract after docs/25 Step 1. Most of
them are locked in `theme/theme-contract.test.ts` — but not all: that test
reads Card/CardHeader/CardContent, Button, Chip, Dialog(+Title/Content/
Actions), Drawer, the four input families, InputLabel, List, Menu/MenuItem,
Paper, Popover, Skeleton, Stack, TextField, ToggleButton (selected `primary`
ink only, since 2026-10-02), Tooltip and Typography, and
**does not** assert `MuiTabs`/`MuiTab`, `MuiAvatar` or `MuiTableCell`
(corrected 2026-09-04; the earlier "every one of them is locked" was false).
Treat the three unasserted families as source-of-truth-by-reading until
someone adds the rows:

- `MuiCard`: 16px radius and a real `customShadows.card` in **both** schemes,
  each behind a CSS-var hook (`--card-radius` / `--card-shadow`); no border, no
  background image.
- `MuiCardHeader`: `spacing(3, 3, 0)`; `slotProps.title` is `h6`,
  `slotProps.subheader` is `body2` with `mt: 0.5`.
- `MuiCardContent`: 24px padding.
- `MuiButton`: `color="inherit"` and `disableElevation` by default; four size
  variants with minimum heights 30 / 36 / 48 / 56 (`small` / `medium` /
  `large` / `xLarge`). `contained inherit` inverts the scheme; `outlined` and
  `text` primary ink is `text.accent`. Contained palette buttons hover on
  `main`, not MUI's `.dark`, so hover contrast equals rest contrast for every
  preset.
- Button color by role (user decisions 2026-10-02), written at the call site:
  - **Primary action**: `variant="contained"` + `color="primary"` (the preset's
    `main` under its WCAG-picked `contrastText`).
  - **Secondary action**: `variant="soft"` + `color="primary"` — 16% `main`
    wash under `text.accent`, 24% hovered (`opacity.soft.paletteHoverBg`;
    floor 4.58:1, preset2 dark on `background.neutral`, and it holds over
    paper, neutral and the high-contrast ground for all six presets;
    `theme-contract.test.ts`). Minimal's 32% hover fell to 4.28 (coral dark)
    on neutral; the theme lowered it once in `softStyles` instead of telling
    call sites where not to put a soft control.
    Not `outlined color="primary"`: its light ink is the preset's near-black
    `darker` stage under a faint border, so it still reads black and white.
  - **Inline clear / reset link** (tag filter "clear"): `variant="text"` +
    `color="primary"` (`text.accent` ink, 8% hover wash, floor 5.02 over
    paper).
  - Destructive actions stay `color="error"`; state toggles that already carry
    a semantic color (library gate paused = `warning`) keep it.
  - Stay `inherit`, one line each:
    - Dialog dismissal (Cancel): colorless on purpose, it is not an action.
    - A button inside a tinted Alert / notice inherits the container's ink,
      already colored; brand ink fails there. Error Alert (Agent Skills
      "copy setup to fix"): soft `error` reads 4.34 light at rest / 3.46 dark
      hovered. Warning notice (configuration blocker, on `background.default`):
      soft primary 4.38 at rest / 4.22 hovered (preset2 dark), text primary
      4.18 preset2 dark hovered. (Hover figures at the 24% palette wash; the
      32% era read 3.22 and 3.85.)
    - `IconButton`s: `color="primary"` paints the glyph `primary.main`,
      2.5:1 for coral on white, under the 3:1 non-text floor; the theme has no
      icon-button accent override.
  - The inverted `contained inherit` skin is not used for actions. Do not flip
    `MuiButton.defaultProps.color` to `primary` instead: it would also re-ink
    dismissal and container-tinted buttons.
- `MuiToggleButton`: pass `color="primary"` on the `ToggleButtonGroup`; a
  selected primary toggle inks `text.accent` (favbase override; MUI's own is
  `primary.main`, 2.5:1 as text) on MUI's 8% `main` wash, 16% hovered.
- `MuiInputBase`, `MuiInput`, `MuiFilledInput`, `MuiOutlinedInput`: single-line
  height is **derived**, not declared — a 24px line box plus `INPUT_PADDING`,
  giving outlined 56px medium / 40px small and base 32 / 28 (docs/25 D11,
  which overturned docs/23's 48/40). The theme sets no `minHeight`; label
  offsets come out of the same padding table; multiline stays content-driven.
- `MuiTextField`: outlined variant by default.
- `MuiTabs`: `variant="scrollable"`, `textColor="inherit"`,
  `indicatorColor="inherit"` (so the indicator is `currentColor` ink, not
  `primary.main`), `allowScrollButtonsMobile`. `MuiTab`: `disableRipple`,
  `iconPosition="start"`, `minWidth: 48`, `text.secondary` at rest, semibold
  when selected. MUI's own 48px minimum height is **left alone** — the theme
  does not restate it. `indicatorColor="custom"` selects the segmented-pill
  form (52px rows on a `background.neutral` track, indicator drawn as a z1
  pill); no app surface uses it today. `textColor="primary"` +
  `indicatorColor="primary"` is the brand-ink opt-in (favbase override of MUI's
  `textColorPrimary`, docs/31 Step 7): selected label `primary.dark`, icon and
  indicator `primary.main`, all three `primary.light` in dark. The defaults
  stay `inherit`; only the Settings tracks opt in (section 11). That opt-in is
  locked by computed color in `sections/settings/settings-navigation.test.tsx`,
  not by `theme-contract.test.ts`, which still has no Tabs row.
- `MuiOutlinedInput`: `shared.inputOutlined` hairline, `text.primary` when
  focused.
- `MuiSkeleton`: `animation="wave"` and `variant="rounded"` by default; the
  `rounded` placeholder is 16px on a `grey.400Channel` 0.12 fill.
- `MuiTableCell.head`: neutral surface, 14px semibold secondary text.
- `MuiPaper`: `elevation: 0` by default and `backgroundImage: 'none'`. A border
  belongs to `variant="outlined"` only (`shared.paperOutlined`); the root
  itself is edgeless.
- `MuiPopover`: `mixins.paperStyles(dropdown)` — 10px radius, dropdown shadow,
  `spacing(0.5)` paper inset, blurred 90% paper.
- `MuiDialog`: `fullWidth` + `maxWidth="sm"` defaults, dialog shadow, 16px
  radius, 16px viewport gutters.
- `MuiChip`: `variant="soft"` by default, with its own `deleteIcon`; radius 8px
  small / 10px medium. A clickable soft palette chip hovers to the same 24%
  `paletteHoverBg` wash as the soft button. Keyboard focus keeps the rest
  wash plus the CssBaseline ring: MUI's own focus-visible `.dark` paint loses
  to the soft base re-emitted under `&.MuiChip-clickable` (same specificity,
  later), so soft needs no focus override. A clickable **filled** palette chip
  (the selected `FilterChip`) does: MUI hovers and focuses it to `.dark`, where
  the ink `contrastText` reads 3.69 (coral) / 2.26 (preset1) / 4.06 (preset4) /
  2.60 (preset5), so the theme keeps it on `main` for both states and adds
  `customShadows[color]` on hover, like the contained button. The override is
  three classes against MUI's two; the disabled rule (three) is emitted after
  it and still wins (emitted CSS checked 2026-10-02). While pressed, the hover
  shadow also outranks MUI's `:active` `shadows[1]`, so pressed = hovered plus
  the ripple, as for soft chips and the contained button. An `onDelete`-only
  palette chip of either variant (no clickable class) still focuses to
  `.dark`; none exists in app.html.
- `MuiTooltip`: scheme-aware inverse surface, 6px radius, `arrow`, 400ms enter
  delay.
- `MuiTypography`: `variantMapping` maps `subtitle1` / `subtitle2` to `p`.
- `MuiStack`: `useFlexGap`.
- `MuiCssBaseline`: tabular figures, themed scrollbar, selection, caret and
  focus-visible ring.

Do not duplicate these rules in local `sx`.

## 8. Shell

Shell CSS-variable contract (`layouts/`; nav row geometry is owned by the nav,
see below):

~~~text
--layout-nav-vertical-width      300px vertical / 88px mini (ONE toggling variable)
--layout-nav-mobile-width        288px
--layout-header-desktop-height   72px
--layout-header-mobile-height    64px
--layout-header-blur             8px (scrolled only)
--layout-dashboard-content-pt    8px
--layout-dashboard-content-px    40px (lg+; 24px sm-md, 16px xs from Container)
--layout-dashboard-content-pb    64px
--layout-transition-duration     120ms
~~~

> **Warning — a ported full-viewport sticky stage sits under the header.** The
> header is sticky and translucent, so a stage written as
> `position: sticky; top: 0; height: 100vh` (Minimal's scroll-linked sections)
> has its top 72px (64px below `md`) behind the header. Found in welcome's
> `ProductTour` (outside this spec's scope, same shell variables; docs/35 §7):
> at 1440×900 each item's title measured y = 37 under a header whose bottom
> edge is 72. Minimal's own page overlaps the same way on a short viewport, so
> reading the source does not reveal it.
>
> ~~~tsx
> // Wrong: copied from $MIN/sections/home/home-highlight-features.tsx
> { position: 'sticky', top: 0, height: '100vh' }
>
> // Correct: the stage starts where the header ends
> {
>   position: 'sticky',
>   top: 'var(--layout-header-desktop-height)',
>   height: 'calc(100vh - var(--layout-header-desktop-height))',
> }
> ~~~
>
> Then size what the stage holds from the height that is left, not from the
> reference's breakpoint table alone: the reference's 1140×713 image, its
> 114px title block, the 72px header and 24px of air above and below come to
> 947px, taller than most laptop windows.
> Verify in a built page, not by arithmetic: `getBoundingClientRect` of the
> first and last element inside the stage against the header's bottom edge and
> `innerHeight`, at 1440×900 and at one shorter viewport.

Nav geometry belongs to `components/nav-section/styles/css-vars.ts` (the ported
Minimal nav owns it; the retired `--layout-nav-item-height` /
`-child-item-height` / `-compact-item-size` must not come back):

~~~text
--nav-item-root-height   44px vertical / 56px mini
--nav-item-sub-height    36px vertical / 34px mini
--nav-icon-size          24px vertical / 22px mini
--nav-item-radius        8px base radius
--nav-bullet-size        12px
--nav-bullet-color       palette.divider
~~~

Variables are set on `:root` so `html { scroll-padding-top }` can follow the
Header height. The document is the only page scroll owner; the fixed rail
scrolls its own list (`Scrollbar` when vertical, a `hideScrollY` column when
mini, because a flyout must not be clipped). The Header container uses the same
content gutter from `DASHBOARD_CONTENT_QUERY` (`lg`).
The shell itself switches at `DASHBOARD_LAYOUT_QUERY` (`lg`, Minimal's
`DashboardLayout` default, exported from `layouts/dashboard/layout.tsx`): from
it up, the rail, `NavToggleButton`, the 72px Header and a 72px
`scroll-padding-top`; below it, the hamburger, `NavMobile` and the 64px Header.
It is not the same constant as `DASHBOARD_CONTENT_QUERY`, although both are
`lg`. Anything sized against the Header height (the Chat card's
`calc(100dvh - header)`) keys on the constant, never on a literal breakpoint —
a literal leaves a band of widths where the two disagree. The value was `md`
from 2026-07-06 until docs/31 Step 6; `layout.test.tsx` pins it.
`layouts/dashboard/css-vars.test.ts` locks the shell values and asserts the
retired names stay gone; `components/nav-section/css-vars.test.ts` locks the
nav values. Primary Grid spacing is 3 theme units (24px).

Three nav shapes: vertical rail (300px, titles + two group subheaders), mini
rail (88px, icon tiles whose children open a flyout on hover or `ArrowRight`),
mobile temporary Drawer (288px, always the vertical shape).
`sidebarPinnedStorage` maps to vertical/mini — key, default and watcher
unchanged.

Header right side, in order: background-job indicator, `ThemeModeButton`,
`LanguagePopover`, `SettingsButton` (appearance drawer), `GithubButton`. All
four buttons are `IconButton`s of the same size — no interactive control of a
different species sits in that row; the indicator is a status Chip and is the
element that yields width first at 390px. The desktop collapse control is **not** in the Header:
`NavToggleButton` is fixed to the rail's right edge and tracks
`--layout-nav-vertical-width` with the same easing.

Color mode is split on purpose (2026-09-05): the two-state button in the Header
writes only explicit `light` / `dark`, and `system` — `ThemeProvider`'s default —
stays reachable only from the drawer's three-way Mode block. A two-state control
cannot express a third state, and burying a high-frequency action two levels deep
was the worse trade. Touching the button therefore leaves `system` for good until
the drawer is opened, and the gear's dot lights up because `canReset` counts
"mode is not system"; both are intended, not defects. The button shows the
*target* mode (`custom:moon-color` on light, `custom:sun-color` on dark) and its
Tooltip/`aria-label` say what the click does; it is shared with the welcome top
bar as a leaf module — nothing from `components/settings`, so importing it does
not drag the provider layer into welcome's bundle.

Preserve:

- sidebar pin storage and watcher
- mobile Drawer, closed on pathname change; focus returns to the menu button
  through the Temporary Drawer exit-focus contract (section 12)
- Header background-job indicator, always mounted
- language control in the Header; light/dark button in the Header, `system` only in the appearance drawer
- route-derived navigation
- per-row active resolution (`isNavItemActive`: segment-boundary match plus
  `deepMatch` so a detail route stays on its platform leaf)
- icon-only Header/nav controls carry a translated `aria-label` and Tooltip

Navigation active state — Minimal's two levels (user decision 2026-10-14,
docs/31 Step 7):

~~~tsx
// root row (icon, disclosure arrow inherit the row color)
{
  color: 'var(--nav-item-root-active-color)',          // primary.main; dark: primary.light
  backgroundColor: 'var(--nav-item-root-active-bg)',   // varAlpha(primary.mainChannel, 0.08)
  '&:hover': { backgroundColor: 'var(--nav-item-root-active-hover-bg)' }, // 0.16
}
// root title
{ color: 'var(--nav-item-root-active-title-color)' }   // primary.dark; dark: primary.light
// sub row
{
  color: 'var(--nav-item-sub-active-color)',           // text.primary
  backgroundColor: 'var(--nav-item-sub-active-bg)',    // action.hover (vertical) / action.selected (mini)
}
~~~

The one deviation from Minimal is the root title: coral `primary.main` is
2.4:1 as text on the wash, so the text drops to `primary.dark` (4.3:1) while
the glyphs keep `main`. That is still under the section 12 floor for coral and
the orange preset (4.0:1); the user accepted it for this row and for the
Settings tracks' selected label (section 11), and it is not a precedent. The
dark-scheme values are set inside `nav-section/styles/css-vars.ts`, not in the
components. Platform identity color stays on a platform leaf's icon glyph in
every state.

Tree connectors: a 12px masked bullet per sub row plus a 2px spine drawn by
`NavCollapse`, both `palette.divider`; the spine stops half a bullet short of
the last row so the run closes as an L-corner.

Link and disclosure actions remain sibling controls: a row with children is an
`<a>` plus its own `aria-expanded` disclosure button, never one control that
means both.

## 9. Shared Collection Components

### CollectionPageScaffold

The scaffold remains the sole owner of:

1. page heading
2. pipeline and library gate
3. sync failure
4. search
5. configuration notice
6. platform operation
7. primary category
8. tag filters
9. secondary category
10. content phase

Do not move platform-specific data into the scaffold. Do not copy its phase
ladder into a platform page.

The only heading-owner exception is a platform-specific configuration gate
that returns before the scaffold (currently GitHub token and YouTube API
configuration). It must still render the same `SectionTitleBar` inside
`DashboardContent` before its platform `StateBox`; the gate page has exactly
one `h1`, and the state title remains a paragraph. Do not omit the route title
just because search, sync and the content phase are unavailable. Lock every
new pre-scaffold gate with the same assertion as
`sections/configuration-heading.test.tsx`.

`SectionTitleBar` renders the route's single `h1` (the `h1` variant: Barlow
700, 28px), optional secondary copy (`body2`, `text.secondary`) stacked below
it, and one medium contained primary action on the right. It owns the 24px bottom
margin; the rows under it (pipeline, banner, search, chip rows) all end with
the same 24px so the control stack reads as one rhythm. The sync three-state
(idle / syncing / hard-disabled with countdown label or gate tooltip) stays.

Every collection route carries ancestry: `Home > Collections > platform`, and
one level deeper where the URL genuinely is (bilibili's folder). The trail is
built by `entrypoints/app/hooks/use-collection-breadcrumbs.ts` from
`collection-platform-registry.ts` — pages never hand-write crumbs, and the
platform crumb therefore always reads like the sidebar item that leads to it.
A configuration gate that short-circuits before the scaffold passes the same
`links` as the loaded page: same route, same trail. Crumb hrefs are
router-relative (`'/'`, `'/collections'`).

The trailing crumb is the navigation node's name, which is not always the
page's `h1` verbatim (`/collections` reads `Collections` in the trail and
`All Collections` as the heading). That is deliberate: the crumb names the
place, the heading names the page. What is forbidden is two names for the same
platform — `collections.sidebarTitle` was aligned to `nav.bilibiliFavorites`
for exactly that reason.

Only a real URL level becomes a crumb. A folder that is a chip filter with an
"All" option (bookmarks) does not, even though its id sits in the path.

### Page states

`StateBox` is the one dashed state surface: 1px dashed `divider`, centered
column, 16px gaps, 320px minimum height. Its title is a `subtitle1`
paragraph, never a heading; its description is `body2` in `text.secondary`.
`ErrorState` (48px error glyph + one soft primary retry), `NoMatchesState`
(description only) and the tag no-match state all render through it. State
copy never uses `text.disabled`: an empty result is information.

Platform empty/auth/configuration states follow the same anatomy: 48px
`text.secondary` glyph, structured `title`/`description`/`action` props, and no
caller-owned top/bottom gap. Multi-action groups center and wrap at narrow
widths. Do not use a 64px platform-colored glyph or custom Typography children
to make one platform state visually louder than its siblings.

### Filter chip rows

`ChipRowShell` owns the header icon slot and renders it in `text.secondary`.
Consumers pass only the glyph and size:

~~~tsx
// Correct: one shared color owner.
<CollapsibleChipRow icon={<Iconify icon="mdi:tag" width={18} />} {...props} />

// Wrong: page-local brand/accent color, often below 3:1 on the light canvas.
<CollapsibleChipRow
  icon={<Iconify icon="mdi:tag" width={18} sx={{ color: 'primary.main' }} />}
  {...props}
/>
~~~

Platform identity belongs on item glyphs and platform-owned data graphics, not
filter-row decoration. `chip-row.test.tsx` locks the single icon slot; source
review must find no platform page overriding its color.

Chip variants: the theme's `MuiChip` default is `soft`, so a chip that wants
the ordinary skin writes no `variant` at all. Only two things override it —
`FilterChip` when selected (`filled` + `color="primary"`), and the collapse
toggle in `CollapsibleChipRow` (`outlined`, because it is an action on the row
rather than another selectable value, and the source says so). Tag chips, stat
chips and type stamps all ride the default. `chip-row.test.tsx` locks both
`FilterChip` states.

Chip color is picked by meaning, not by source (user decision 2026-10-02), and
still on the default `soft` skin. The B站 video card's action bar is the
reference (`sections/bilibili/video-card.tsx`, locked by its
`video-card.test.tsx`):

| Chip | Color | Meaning |
| --- | --- | --- |
| Transcribe, Retry (clickable) | `primary` | an action: the secondary-action convention of section 7 |
| CC / ASR source badge | `info` | state: has a transcript (CC vs ASR is in the text; they never co-occur) |
| Indexed badge | `secondary` | state: searchable |

Status badges are never clickable, so only the 16% rest wash counts, but the
card hovers to `background.neutral` under them: floors info 4.66 (light,
neutral), secondary 5.00 (dark, neutral). `success` was rejected for "indexed":
`success.dark` on its own 16% wash is 3.69 on light paper, 3.43 on neutral.
Known, not fixed: under preset2 the `secondary` badge (`#8E33FF`) and the soft
`primary` actions (`#7635dc`) are near-identical hues; the badges still differ
by icon and text, and Favbase never re-colors `secondary` per preset.

### CardGrid

The shared Grid uses `CARD_GRID_SPACING = 3` (24px) and the single breakpoint
map `CARD_GRID_SIZE`:

~~~tsx
{ xs: 12, sm: 6, md: 4, lg: 3 }
~~~

`CardGridSkeleton` puts eight platform-chosen `CollectionCardSkeleton`s on that
same track; platforms do not draw their own skeleton cards.

### CollectionCard

`CollectionCard` remains the only item shell:

- real outbound anchor
- 16:9 top cover, 72px side thumbnail or no media
- failed-media fallback
- 24px content padding (`MuiCardContent` rhythm)
- two/three-line title clamp
- `1fr auto` metadata/date row
- tags and footer outside the anchor, laid out by `CollectionCardRow` (the
  only owner of the inset for rows outside the link)
- equal height
- card elevation, neutral hover wash, inset focus ring (the card clips its
  children, so the baseline's offset ring is drawn 2px inside instead)
- disabled state: `data-disabled`, neutral surface, desaturated media, title
  in `text.secondary` — never a whole-card opacity that drops text contrast

`CollectionCardSkeleton({ media, header, lines })` mirrors that anatomy for
loading. Platform components assemble content. They do not restyle the shell.

## 10. Collection Analytics

Dashboard (`/`, `sections/overview/`) is read-only Collection Analytics.
Implemented state (docs/25 Step 6, 2026-09-03):

- Route title is the shared `SectionTitleBar` (h1 + subtitle caption), with no
  `links` (`/` is the root) and no sync action; the page renders no local
  `<header>`.
- One `Grid container spacing={3}`: four KPI cards `{xs:12,sm:6,md:3}`, the
  library-empty `StateBox` `{xs:12}`, the composition card
  `{xs:12,md:6,lg:4}`, the detail card `{xs:12,md:6,lg:8}`, top tags `{xs:12}`.
- **KPI cards bind `CollectionAnalyticsSnapshot` fields only**, mapped in one
  place (`buildKpis` in `overview-view.tsx`): `totalItems`, platforms with
  items over platform count, `usedTags`, `taggedItems / totalItems`. No data
  means `—`, never a fabricated `0%`. No sparkline and no trend arrow: nothing
  stores a time series, and inventing one lies about the user's own library.
  The card is Minimal's `AnalyticsWidgetSummary` minus ApexCharts — a 135deg
  gradient of two 48% brand tints over a `common.white` base (the base is what
  keeps the dark scheme from going muddy), `<color>.darker` ink, a 48px glyph
  pinned top-right, `subtitle2 component="p"` title and an
  `h4 component="p"` figure carrying `data-slot="kpi-value"`, whose weight and
  size are overridden at the call site to Minimal's `h4` values
  (`fontWeightBold`, 20px, 24px from `md`; the section 5 exception, docs/31
  Step 5). The loading skeleton's figure row
  follows the line box: 30px, 36px from `md`, set through `sx` because the
  `height` prop lands as an inline style that beats `sx`. An optional
  `caption component="p"` carries one honest secondary line (the coverage card's
  `dashboard.noTags` / `dashboard.taggedCount`) and carries **no `opacity`**:
  Minimal dims that line, but on this card's 48% tint over white a 0.72 alpha
  puts the ramps at 3.48-5.12:1 — success (the coverage card's own color),
  warning, primary and the preset4 primary all fall under the 4.5:1 floor in
  section 12. Full `<color>.darker` ink is 6.37-11.40:1; the 12px size already
  makes the line secondary.
- Composition card: `CardHeader` title, a 200px `DonutChart`
  (`components/chart/`) with `totalItems` in the hole, a dashed `Divider`, then
  one legend row per platform — stacked, not side by side, because the card is 4/12 at `lg`
  (~220px inside its padding). The legend **is** the detail selector: vertical
  `Tabs` (indicator hidden) whose `Tab` labels are `ChartLegendItem`
  (phrasing content only — `Tab` renders a `<button>`), each with a 12px
  `palette.platform[platform]` dot matching its own arc and a
  `data-slot="share-label"` share. Rows: `minHeight 44`, `borderRadius 0.75`,
  hover `action.hover`, selected `varAlpha(primary.mainChannel, 0.08)`. A
  `share === 0` platform draws no arc and still shows its row at `0%`. This is
  form (b) of the two vertical `Tabs` forms in section 11; it is not the
  Settings rail's underline skin and must not be "made consistent" with it.
- Detail card keeps the `tabpanel` wiring (`aria-labelledby` ↔ tab id) from a
  sibling card — ARIA relates them by id, not by nesting. `CardHeader` carries
  the 48px platform tile (`avatar`), the platform name (title), the item count
  (`subheader`) and the outlined platform link (`action`). Empty platform →
  `StateBox` (48px glyph); populated without dimensions → one secondary
  sentence; otherwise `AnalyticsDimensionRanking` lists, two-column from `lg`
  (the card is only 6/12 at `md`), bars in secondary ink
  (`grey.500Channel` 0.64), never platform color.
- Library empty (`totalItems === 0`) → `StateBox` with an outlined link to
  `/collections`, under the KPI row; every platform's legend row stays visible with real
  zeros. Top tags render only when non-empty, and that condition lives in the
  orchestrator so no empty card is laid out.
- Card titles are `component="h2" variant="h4"` (16px, the same call as
  `sections/settings/settings-panel.tsx`, closest to Minimal's 17-18px card
  title inside the frozen Favbase scale). Ranking headings are
  `h6 component="h3"`. KPI titles are `<p>`: a metric label is not a section.
  Outline is h1 → h2 → h3 with no skips; the test locks `[1, 2, 2, 3, 2]`
  (the export card lives in Settings, docs/25 C-7).
- Loading is `role="status" aria-busy` with the same grid geometry; error is
  the shared `ErrorState`.
- Graphics never carry meaning alone: the donut is `aria-hidden` as a whole and
  every figure it shows is printed as text by a legend row or a KPI card. All
  figures are tabular (CssBaseline), no page-local `fontVariantNumeric`.
- `docs/ui-baseline/app-runtime-check.mjs` reads the live dashboard through
  `[data-slot="kpi-value"]`; changing the KPI DOM means changing that probe.

No fabricated KPI, chart, queue or account data. Cards are a form, not a
falsehood — docs/23's "no floating metric cards" was overturned by docs/25 §3.1;
what stays forbidden is inventing the numbers on them.

## 11. Settings, Chat, Tabs, And Overlays

### Settings

- Route title uses `SectionTitleBar` with a `links` trail (`breadcrumbs.home`
  then `settings.title`); one route, one `h1`. Crumb hrefs are router-relative
  (`'/'`) -- `RouterLink` adds the hash router's `#`, so a hand-written `'#/'`
  is a broken link, not a shortcut.
- `SettingsTabs({ value, onChange, tabs, ariaLabel })` and
  `SectionRail({ value, onChange, items, ariaLabel })` are the theme's
  underline Tabs in brand ink: both pass `textColor="primary"` and
  `indicatorColor="primary"` and nothing else of skin — no local `variant`,
  `scrollButtons`, indicator or track *skin*, no selected wash, and no
  segmented pill. The selected tab's icon and underline are `primary.main`, its
  label `primary.dark` (coral `main` is 2.5:1 as text on white), all
  `primary.light` in dark; resting tabs stay `text.secondary` (user decision
  2026-10-14, docs/31 Step 7). The label is the same accepted exception as the
  nav root title (section 8): on `background.default` coral reads 4.63:1 but
  orange (preset4) 4.22:1, and on the high-contrast ground 4.28 / 3.89; the
  icon and underline in `main` are under the 3:1 non-text floor for coral
  (2.54) and orange (1.93), and selection is still carried by the label's ink
  and weight. Labels stay on one line (`whiteSpace: 'nowrap'`) and overflow
  into a scroll; never compress four localized labels into equal-width tracks.
- The top `SettingsTabs` track is the one sanctioned exception, and it is
  *positioning*, not skin: `width: 'fit-content'` plus `mx: 'auto'` centers the
  row inside the page (user decision 2026-09-08). The accepted cost is stated
  once, here: the row no longer shares the left baseline of the `Settings` `h1`
  and its breadcrumbs — do not "restore consistency" by deleting it. It is
  `fit-content` rather than `centered` or a centered `MuiTabs-list` because the
  theme's `scrollable` default rules both out. What keeps the track scrolling at
  390px with no breakpoint branch is the `maxWidth: 1` clamp beside it, not
  `fit-content`'s own resolution: whether a flex root whose only child is a
  scroll container degrades on its own has never been measured in a browser, so
  the clamp is load-bearing until it is, and deleting it as redundant during
  cleanup is forbidden (the failure mode is an unreachable leading tab).
  `SectionRail` is **not** centered; a 2026-09-08 attempt to center it was
  reverted by the user as a no-op.
- Beyond that shared `whiteSpace`, `SectionRail` owns exactly two locals:
  orientation (`vertical` at `md+`, `horizontal` below) and, while vertical,
  `justifyContent: 'flex-start'` so the icon column lines up instead of
  centering every row on its own width.
  While vertical it is form (a) of the two vertical `Tabs` forms below: keep
  the underline, do not give it a selected wash.
- Every active rail item renders one `SettingsPanel({ title, description,
  children })`. The panel owns the single Card surface, a semantic `h2` title,
  and theme-owned CardHeader/CardContent spacing. Callers pass fields and
  states, never another Card.
- `SettingsPanel`, not global `MuiCardHeader` defaults, owns Settings heading
  semantics. Changing every CardHeader to `h2` silently changes unrelated
  pages and is forbidden.
- Draft, connection-test, save gating, deep-link, resume, permission, and error
  behavior remain outside visual owners.

~~~tsx
// Wrong: duplicate panel anatomy and globally inferred heading semantics.
<Card><CardHeader title={title} /><CardContent>{fields}</CardContent></Card>

// Correct: one Settings owner, explicit section semantics.
<SettingsPanel title={title} description={description}>{fields}</SettingsPanel>
~~~

Tests assert one route `h1`, one panel `h2`, no nested `.MuiCard-root`, compact
scrollable tab tracks, the selected tab's brand ink in both schemes
(`settings-navigation.test.tsx`), accessible tablist labels, the ancestry
handed to the title bar, and unchanged save/deep-link behavior. The rendered
trail (`nav` plus `aria-current="page"`) is locked once in
`custom-breadcrumbs.test.tsx` and once in `section-title-bar.test.tsx`; page
tests that mock the title bar assert the `links` data, never a mock's DOM.

### Chat

- The route `h1` sits above the card in the shared `SectionTitleBar`, as in
  Minimal; the card header names the open conversation and its model, and the
  card `section` is labelled by `aria-label` (docs/43 D1).
- The workspace is Minimal's chat card (`sections/chat/layout.tsx`): one
  elevated 16px surface holding three slots — rail, 72px header, main. The rail
  is permanent only at `lg+`; below `lg`, history uses a temporary Drawer. The
  card's height comes from the page, not from `flex: 1 1 0` (docs/25 Step 9).
- Conversation rail width is 320px and collapses to 96px (`CHAT_NAV_WIDTH` /
  `CHAT_NAV_COLLAPSE_WIDTH`, owned by `layout.tsx`); message, error, and
  composer share a 760px maximum reading track (`CHAT_READING_WIDTH`). Every
  grid/flex child on that path keeps `minWidth: 0`.
- The history Drawer paper uses `min(320px, calc(100vw - 32px))`, slides in
  from x = 0 (Minimal sets only `width`; the Drawer exists only below `lg`,
  where the dashboard rail does not), and preserves the exit-focus contract in
  section 12.
- The user question takes Minimal's bubble (`p 1.5`, `maxWidth 320`,
  `borderRadius 1`, 16% brand wash); the assistant answer takes Minimal's
  incoming frame (32px avatar, name caption) but stays frameless across the
  full track. A 320px answer cannot hold a markdown table, and
  `ChatMarkdown` already paints code on `background.neutral`.
- The composer is a 56px-floor `InputBase` bar with a top divider. It carries no
  attachment / emoji / microphone control: Minimal's are decorative, and a
  button that does nothing is worse than no button. Send and stop are round
  36px `Button`s (contained / soft primary), named by `aria-label`.
- Row and answer actions (conversation delete, copy answer) rest at
  `opacity: 0` and show on hover or `focus-within`, and always under
  `(hover: none)`; the row's hover and active wash belong to the `li`.
- User messages remain plain text. Completed and streaming assistant messages
  both use `ChatMarkdown`; unclosed fenced code and links must render without
  throwing. Code and table containers own horizontal overflow.
- Tool activity is a named live status; source rows consume neutral/divider/
  action tokens and retain their protected outbound-open behavior.
- Citations are paper style (docs/43 D8): bracketed superscript `[n]` in
  `text.accent`, a tooltip naming the source, and a numbered References list
  under a dashed divider; uncited retrievals sit behind a disclosure. An
  unresolvable marker renders nothing — never a link.

### Vertical Tabs

There are exactly **two** sanctioned vertical `Tabs` forms, and they are
deliberately not the same skin (docs/25 Step 10, user decision 2026-09-04,
resolving the consistency review Step 7 deferred). Pick by what the rows *are*,
not by what the neighbouring page does:

**(a) Secondary navigation** — the theme's underline Tabs in brand ink,
opted in with `textColor="primary"` + `indicatorColor="primary"` and no other
local visual override: the indicator on the trailing edge and the selected
icon are `primary.main`, the selected label `primary.dark` semibold (dark:
`primary.light` for all three), the resting label `text.secondary`; there is
no wash. (The color half supersedes the 2026-09-04 `inherit` / `currentColor`
/ `text.primary` form, user decision 2026-10-14, docs/31 Step 7; the no-wash
half stands.) The only precedent is `sections/settings/section-rail.tsx`,
which owns just orientation and (while vertical) `justifyContent:
'flex-start'`.

**(b) A card's data rows that double as a segment selector** — indicator
hidden (`display: 'none'`), 4px row spacing set through `tabsClasses.list`
(MUI 9 has no `flexContainer` class; the theme's own horizontal `list` gap does
not apply to vertical), rows at `minHeight: 44` and `borderRadius: 0.75`, hover
`action.hover`, selected `varAlpha(theme.vars.palette.primary.mainChannel,
0.08)`. Each `Tab` label is phrasing content only (`Tab` renders a `<button>`)
— for example `ChartLegendItem` with its own color dot and share figure. The
only precedent is `sections/overview/analytics-platform-composition.tsx`.

**Do not unify them.** An underline next to a donut legend marks nothing the
arc and the dot do not already mark, and it fights the selected wash on the same
row. Conversely, the Settings rail already shares the nav root's brand ink;
adding the 8% brand wash would make it identical to `components/nav-section`'s
root active treatment, flattening an in-page secondary rail into something
that reads like primary navigation.

### Overlay Defaults

`theme/core/components.tsx` owns these defaults:

- Popover: `mixins.paperStyles(dropdown)` — dropdown shadow, 10px radius, a
  `spacing(0.5)` (4px) inset on the **paper**, viewport-bounded.
- Menu: there is no `MuiMenu` override at all. Menu inherits that Popover
  paper, and the paper zeroes the inner list's vertical padding
  (`& .MuiList-root { paddingTop: 0; paddingBottom: 0 }`) so the 4px inset is
  the only gutter. Earlier revisions of this line credited the 4px to the list;
  it is the paper's (docs/25 C-4).
- Drawer: only `variant="temporary"` casts `customShadows.dropdown`; permanent
  shell navigation remains flat.
- Dialog: `fullWidth`, `maxWidth="sm"`, 16px viewport gutters, bounded dynamic
  height, 24px title/content/action rhythm, wrapping actions.
- Tooltip: inverse scheme surface, 6px radius, arrow, 400ms enter delay.

Theme contract tests assert these resolved values and distinguish temporary
from permanent Drawer owner state. Escape, focus trap, and focus restoration
remain MUI-native plus the explicit regression tests; do not mutate `aria-hidden`
or `inert` manually.

### One-shot Action Results

`components/snackbar/` is the single toast region, mounted once at the router
root (docs/25 Step 5). It is not a theme default; it is an owner, and the only
sanctioned door to `sonner` (`tests/ui-vendor-boundaries.test.ts`).

Split by lifetime, not by severity (docs/25 D6 plan A):

- **One-shot result** — save, sync, clear remote, export, copy: `toast.*`.
  Nothing is left behind in the card.
- **Persistent state** — saved-at badge, connection status, connection-test
  result, fetch progress, busy flags: stays inline where the user can re-read
  it. A test-connection Alert that vanishes after four seconds is a regression.

A result is reported once. Do not raise a toast and keep an inline Alert for the
same event. The failure copy is the most specific key that exists (section 2 of
`i18n-conventions.md`), and both the region and each toast's close button carry
a translated accessible name.

Callers assert against a mocked `components/snackbar` barrel, plus a negative
assertion that the card body kept nothing (`textContent).not.toContain(...)`,
no `.MuiAlert-root`). Mock the barrel, never `sonner`.

> **Warning**: sonner defers every store update by a *macrotask* — see the
> "Prevent batching, temp solution" `setTimeout` in its `useSonner`. Inside
> `await act(async () => toast.success(...))` only microtasks flush, so the
> region renders empty and the assertion fails with no hint as to why. A test
> that renders the real `Snackbar` must await a `setTimeout(0)` inside the same
> `act` (see the `emit()` helper in `snackbar.test.tsx`).

## 12. Accessibility And States

- Text contrast: 4.5:1 minimum.
- Large text and meaningful graphics: 3:1 minimum.
- Primary interactive target: at least 44x44px.
- Icon-only controls: translated `aria-label` and tooltip.
- Visible focus in both schemes.
- Loading, empty, error and data states remain present.
- Async actions show loading/disabled feedback.
- Page horizontal overflow is forbidden.

> **Warning — the reference source is not a contrast authority.** Minimal puts
> `text.disabled` on text people are meant to read, so a port that keeps its
> tokens brings in a failure. Found in welcome (outside this spec's scope,
> same palette; docs/31 Step 3): `SectionCaption` is 12px `overline` in
> `text.disabled`, which gives 2.7:1 on light `background.default` and 3.6:1
> on dark. `text.secondary` gives 4.9:1 and 6.4:1.
>
> ~~~tsx
> // Wrong: token copied from $MIN/sections/home/components/section-title.tsx
> <Box sx={{ typography: 'overline', color: 'text.disabled' }}>{caption}</Box>
>
> // Correct: same shape, readable token; the deviation is recorded in the port's doc
> <Box sx={{ typography: 'overline', color: 'text.secondary' }}>{caption}</Box>
> ~~~
>
> Before porting a component, compute every text colour × ground pair in both
> schemes, including alpha stacked by `opacity` or a gradient's end stop.
> Minimal's section-title tail stacks `opacity: 0.4` on `text.primary → 20%` and
> starts at 2.4:1. Keep a reference token only where it clears the floor above.
> Anything under it is a user decision, and the ratio goes in the port's doc:
> welcome's neutral tail, for example, still ends at 1.5:1 by that choice.

### Temporary Drawer/Dialog Exit Focus

MUI 9 + React 19 transition ordering is protected by the existing contract:

1. Trigger and modal surface refs remain explicit.
2. `disableRestoreFocus: true` is paired with explicit restoration.
3. Blur a focused modal descendant in `ModalProps.onTransitionExited`.
4. Restore the visible trigger from the transition slot's `onExited`.
5. Never mutate `aria-hidden` or `inert` manually.

Keep its regression test when touching modal ownership.

Scope: those five steps apply when one component owns both refs, whether or not
it renders both elements. `NavMobile` holds them together; chat history now
splits the trigger (`chat-header.tsx`) from the Drawer (`chat-nav-drawer.tsx`)
and `chat-view.tsx` owns the trigger ref and passes it down — the contract is
about explicit refs, not about a single file. The appearance drawer is mounted at
the router root while its trigger sits in the Header, so there is no shared ref
and MUI's own restore-focus is used instead; the outcome the contract protects —
focus back on the trigger, no `aria-hidden` residue — is asserted in
`components/settings/drawer/settings-drawer.test.tsx`.

## 13. Motion

- Standard transition: 120-250ms.
- Motion communicates hover, focus, selection, loading or state change.
- Prefer transform, opacity and shadow.
- Respect `prefers-reduced-motion`.
- Theme View Transition is allowed because it communicates a global state
  change and already has a reduced-motion fallback.

No page-load choreography or decorative looping motion.

The desktop pin/unpin shell has one accepted geometry exception: nav
`width`/`padding` and content `padding-left` transition together for 120ms.
This user-triggered operation changes the real layout width, so replacing it
with `transform` would leave wrapping, Header alignment, and hit geometry
stale. The duration/easing remain owned by `dashboard/css-vars.ts`; revisit
only when a real Chrome performance trace demonstrates dropped frames.

> **Warning — picking a wrapper's element type from a breakpoint remounts
> everything inside it.** React compares element types, not markup: if a
> wrapper renders `motion.div` on one side of a `useMediaQuery` and a plain
> `div` on the other (or `mdUp ? A : B` as the component), crossing the
> breakpoint unmounts and rebuilds the whole subtree. Local state is lost and
> mount effects run again. Nothing fails at a fixed width, so it only shows on
> resize, DevTools device toggling, or rotating a tablet.
>
> Found in welcome (outside this spec's scope, same React mechanics; docs/31
> Step 4): Minimal's `MotionViewport` swaps `m.div` for `div` below `sm` when
> `disableAnimate` is set, and wrapping a band in it would have cleared the
> platform picker's selection and replayed the chat demo at 600px. The port
> deletes the branch.
>
> ~~~tsx
> // Wrong: the element type depends on the breakpoint, so the children remount
> const smDown = useMediaQuery((theme) => theme.breakpoints.down('sm'));
> return <Box {...(smDown ? {} : { component: m.div, whileInView: 'animate' })}>{children}</Box>;
>
> // Correct: one element type at every width; vary props or styles instead
> return <MotionBox initial="initial" whileInView="animate" variants={varContainer()}>{children}</MotionBox>;
> ~~~
>
> Check any responsive switch around stateful children by changing state,
> resizing across the breakpoint and back, and reading the state again (the
> Step 4 check: two picker cards still `aria-pressed="true"` after 1440 → 500
> → 1440).

## 14. Sx Pattern

Use composable arrays when a component exposes `sx`:

~~~tsx
sx={[
  (theme) => ({ color: theme.vars.palette.text.primary }),
  ...(Array.isArray(sx) ? sx : [sx]),
]}
~~~

> **Warning — a scalar override loses to a responsive default.** Appending the
> caller's `sx` last only wins per emitted rule. If the component's own value is
> responsive (`py: { xs: 10, md: 20 }`), MUI emits a base rule plus a
> `@media (min-width: 900px)` rule; a caller's scalar (`pt: 0`) lands in the
> base rule only, so from `md` up the component's media rule still applies.
> Nothing warns: it looks right on a narrow window and wrong on a desktop one.
>
> Found in welcome's `WelcomeSection` (outside this spec's scope, same MUI
> mechanics; docs/31 Step 2): `PlatformRequest` passed `pt: 0`, which never
> applied at `md`+ from the day it was written (160px measured at 1440).
>
> ~~~tsx
> // Wrong: base rule only; the md media rule of `py` still gives 160px
> <WelcomeSection sx={{ pt: 0 }} />
>
> // Correct when the override is real: same shape as the default
> <WelcomeSection sx={{ pt: { xs: 0, md: 0 } }} />
>
> // Better when the band simply isn't on that rhythm: don't use the wrapper
> <Box component="section"><Container maxWidth="lg">…</Container></Box>
> ~~~
>
> Verify an override by measuring `getComputedStyle(el)` for the overridden
> property at a viewport at or above every breakpoint key the default uses, not
> at whatever width the window happens to have.

## 15. Forbidden Patterns

| Pattern | Use instead |
| --- | --- |
| Raw neutral hex in component | semantic `theme.vars.palette` role |
| `rgba()` | `varAlpha(channel, alpha)` |
| `theme.palette.*` in variable theme code | `theme.vars.palette.*` |
| Local Card radius/shadow repeated everywhere | global MUI override |
| Border plus broad shadow | one elevation mechanism |
| Nested Cards | spacing, Grid, Stack or neutral section |
| Per-platform card shell | `CollectionCard` |
| Platform `if` color branch | `palette.platform[platform]` |
| `window.open` for Collection Item | real anchor |
| `createBrowserRouter` | `createHashRouter` |
| Block descendants inside Tab/Button | `component="span"` |
| Placeholder as field label | visible label |
| Demo account/KPI content | real Favbase data |
| Chart library (ApexCharts, recharts) | native SVG in `components/chart/` |
| Meaning carried by a graphic alone | print the figure as text too |
| `variant="outlined"` on a Chip to mean "not selected" | omit `variant` (theme default `soft`) |
| Hand-written breadcrumb array in a page | `useCollectionBreadcrumbs` |
| Unifying the two vertical `Tabs` forms | pick by row semantics (section 11) |

Scoped exception: the appearance drawer's option tiles (`OptionButton`,
`BaseOption`) keep Minimal's 1px 8% hairline together with a lifted shadow on
the selected state. "Border plus broad shadow" is a Card rule; these 64px tiles
need the edge to read as a tile at all, and docs/25 adopts Minimal's drawer
verbatim.

## 16. Verification

For shared app UI changes:

1. Run focused tests for changed owners.
2. Run full TypeScript compile.
3. Run full test suite and WXT build.
4. Run `git diff --check`.
5. Inspect 1440px and 390px representative routes.
6. Inspect light and dark modes.
7. Check console, focus, overflow, loading, empty and error states.
8. Run the Impeccable detector over changed UI files.

Runtime verification tooling is part of the shell contract, not a bystander.
`docs/ui-baseline/app-runtime-check.mjs` drives the built page over raw CDP and
addresses the shell by DOM shape, so any change to Header/rail/drawer
composition must update its selectors in the same change. docs/25 Step 4 moved
the rail toggle out of the Header and deleted the Header theme pill without
touching the script: `header button[aria-expanded]` and
`header input[type="checkbox"]` both went dead, and because each was called as
`?.click()` the run degraded to a silent no-op whose downstream assertion blamed
the layout instead. (A 2026-09-04 attempt brought the control back as a
`Switch` and did restore the script's `header input[type="checkbox"]` path — in
the working tree only. It was never committed, and the whole attempt, script
edit included, was reverted on 2026-09-05 when the shape decision changed to an
icon button; git therefore holds no trace of either, and the note here is the
only record. What landed instead is `ThemeModeButton`, which adds a control
without killing a selector: the reduced-motion
block still drives gear → drawer → Dark tile → close, and that path stays valid
because the drawer keeps the three-way Mode block over the same
`theme/mode-transition.ts` seam.) Selector lookups in that script now throw on a miss rather
than optional-chain past it, and the toggle's "exactly one `aria-expanded`
control outside `header` and `nav`" contract is mirrored in
`layouts/dashboard/layout.test.tsx` so the fast suite catches the drift first
(happy-dom cannot parse a `:not()` with a descendant combinator, so the unit
test filters in JS instead of reusing the selector string).

The same rule applies to what the script *measures*. Its contrast audit folds
the ancestor chain's `opacity` into the foreground alpha (`cumulativeOpacity`)
instead of reading `getComputedStyle().color` at face value and skipping
anything under 0.5 — CSS `opacity` never reaches the computed color, so dimmed
text used to be scored at full ink and a faded caption could not fail. It still
reads only `background-color`, so text over a `background-image` gradient is
scored against the layer underneath; a card that paints its tint as a gradient
must have its ink checked by hand. The live-data probe asserts its own shape
(four `[data-slot="kpi-value"]` figures, legend tabs present) rather than recording
whatever the selector happened to find. Any audit that can only pass is not an
audit.

The whole Minimal alignment (docs/25 Step 0-10) was rechecked on 2026-09-04
from the main worktree at the Step 10 close-out: focused
`theme/theme-contract.test.ts` + `components/label/` passed (2 files /
45 tests); `pnpm compile` passed; `pnpm test` passed with the root suite at
194 files / 1,413 tests and the workspace package suite at 10 files /
55 tests; `pnpm build` passed with the background contract at 11 modules /
939,265 bytes and app chunks at 91,617 / 122,157 / 56,544 gzip bytes
(app / shared MUI `Container` / `jsx-runtime`, plus the chat route chunk at
54,162); `pnpm zip` produced `.output/favbase-0.0.5-chrome.zip` (17,563,875
bytes after the check pass's `index.html` comment edit, 17,563,798 before it —
the delta is that HTML comment, not code; packaging trial only, never
uploaded); `git diff --check` clean.

Chunk figures in docs/25's progress table are `gzip -c <chunk>` at the default
level. Compress *the file*, not stdin: `gzip -c file` writes the original name
into the header, so `cat file | gzip -c` reports 16 bytes less and the rows stop
being comparable. A one- or two-byte "drift" between adjacent rows is never
noise — gzip is deterministic. It means one of the two rows was measured on a
build that is not the tree it claims; check out the commit and rebuild before
explaining it away (that is how the Step 9 row's app/chat numbers were found to
predate its own commit).

The full suite is timing-sensitive under CPU contention: three of six
consecutive `pnpm test` runs went red with one to three failures at the Step 10
close-out, and one of two more at the check pass, always async ordering or a
5s `testTimeout` in `lib/**` (`lib/database/proxy-db.test.ts`,
`lib/database/db.test.ts`, `lib/bilibili/transcribe-utils.test.ts`) — a
different file each run, each passing in isolation in about 1.5s, and none of
them touched by that day's edits. A red full suite on a loaded machine is not a
verdict — re-run the failing file in isolation, and the suite idle, before
treating it as a regression.

The production build reports the existing PGlite direct-eval and large-chunk
warnings; these are dependency/build warnings, not new app console findings.
Runtime approval still requires the user's loaded extension profile and is not
inferred from these commands. The Step 10 screenshot baseline
(`docs/ui-baseline/2026-09-04/minimal-alignment/`) was **not** captured: the
running Chrome had no `--remote-debugging-port` (the `DevToolsActivePort` file
was left over from 09-01 and nothing listened on 9222), so
`app-runtime-check.mjs` could not attach. That step is handed to the user per
"Hand-off before finish-work" below rather than skipped silently.

### Runtime inspection uses the user's running Chrome

Runtime screenshots and measurements are taken in the user's own running
Chrome profile: it holds the real cookies, the local PGlite data and the
collected items, so cards, filters and pipelines render with real content.

Two transports have been used, and only one is currently available:

- **`docs/ui-baseline/app-runtime-check.mjs` (available).** Zero-dependency raw
  CDP over the `DevToolsActivePort` browser endpoint. It requires Chrome to be
  started with `--remote-debugging-port` and an `app.html` tab already open on
  the target build, attaches to that page, runs the theme x viewport x locale
  matrix plus the interaction contracts, and restores URL, theme, locale,
  sidebar preference and emulation overrides before detaching. A stale
  `DevToolsActivePort` file left by a previous Chrome session will hang the
  handshake — check the file's mtime before blaming the script.
- **`chrome-devtools` MCP (not available).** Earlier revisions of this section
  prescribed `list_extensions` -> `reload_extension` -> `new_page` ->
  `resize_page` / `emulate` / `take_screenshot`. That server is not present in
  the current agent environment, so no session should plan around it. A browser
  automation *skill* is also not a substitute here: Chrome forbids one
  extension from scripting another extension's `chrome-extension://` pages, and
  `<all_urls>` does not cover that scheme.

The script's matrix has no vertical/mini dimension yet: `configure()` accepts
`pinned` but `runGroup()` never forwards it, so a mini-rail group has to be
added before the rail can be captured in both shapes.

Do not launch a separate Chrome with a fresh profile for UI verification: it
has no data and no login, so it can only show empty and configuration states
and proves nothing about cards, grids or pipelines. The unpacked extension is
loaded from the active worktree's `.output/chrome-mv3`, so run `pnpm build`
and `reload_extension` before inspecting.

Representative routes: `/collections/bilibili` and `/collections/bookmarks`
(the two pages with platform-specific composition); the other platform pages
share the same scaffold template and only need a spot check.

### Hand-off before finish-work

A UI change is not finished when the agent's own screenshots pass. Before
`/trellis:finish-work` (and before any commit plan), the agent must:

1. Run `pnpm build` after the last source edit, so `.output/chrome-mv3` is
   the reviewed state — check the build timestamp against the newest source
   file and rebuild if it is older.
2. Tell the user the absolute local path of that unpacked build — always the
   working tree the change was made in, `<worktree>\.output\chrome-mv3`, not a
   path copied from an older run of this section (`C:\tmp\favbase-minimal-v7-phase2`
   was the Phase 2 worktree, not where later steps were built). After a rebuild
   the loaded extension needs a manual reload on `chrome://extensions`.
3. Stop and wait for the user's manual review of that build. Archive and
   session journal come after their verdict, never before.
