---
name: lucide-icons
description: "Use for interface icons: navigation, actions, and status cues in UI, dashboards, forms, and controls. Defaults to Lucide outline icons with visible labels; familiar icon-only buttons get accessible names and 44px targets. visual-design routes interface design here. Not for illustrations, isometric scenes, logos, or chart marks."
---

# Lucide icons

Use Lucide icons as the visual cue in interface design. The icon points at the meaning; a visible label says it. `visual-design` loads this skill by default for interface design. Match the product's components, colors and type, and keep Lucide as the icon set.

## Icon rules

- **Set:** [Lucide](https://lucide.dev) outline icons on a 24px grid, with `stroke-width: 1.5`, round caps and joins, `stroke: currentColor`, no fill. Use this one set across the interface.
- **Use by default for:** navigation items, action buttons, and status levels. An icon adds a cue; skip it when it adds nothing.
- **Visible label:** every icon that carries meaning has a visible text label by default. Only a familiar, named icon-only button, such as search, close or refresh, may drop the visible label; give it an accessible name. Status shows its Lucide icon, its status color, and its word together; never depend on color or icon alone. Reuse the status colors and the symbol-plus-word rule in the [visual-design guide](../visual-design/guide.md).
- **Status icons:** use Lucide status icons (`info`, `circle-check`, `triangle-alert`, `circle-x`) for status in place of raw text symbols such as `ⓘ`, `✓`, `▲`, `✕`. Do not mix the two symbol styles in one interface.
- **Sizes:** 16px inline with labels and in buttons, 20px in navigation, 24px standalone. Keep one size per role in a view.
- **Color:** icons inherit their text color. Only the active navigation item's bar is signal; icons are not signal-colored.
- **Icon-only controls:** give each an accessible name with `aria-label` or visually hidden text and a 44px touch target. Add state attributes such as `aria-pressed` or `aria-expanded` only on stateful buttons like toggles and menus. Mark decorative icons `aria-hidden="true"`.
- **Source:** use the project's installed Lucide package, or inline SVG from lucide.dev. Do not add a dependency without Alex's approval.
- **Motion:** follow the motion rules in [visual-design](../visual-design/SKILL.md). Replace icon motion with an immediate state change under `prefers-reduced-motion`; no spinning or bouncing icons.

## Check before delivering

1. Every meaningful icon has a visible label, or is a familiar icon-only button with an accessible name.
2. Status shows icon, word, and status color together, with no mixed symbol styles.
3. Sizes match the 16px, 20px, and 24px roles, with one stroke and one set.
4. Icon-only buttons are familiar, named, and 44px; only stateful buttons carry state attributes.
5. Motion follows visual-design and its reduced-motion rules.
