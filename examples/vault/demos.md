---
title: Rendering demos
tags: [demo]
---

# Rendering demos

Everything below is rendered by Zephyr's own parser — no Mermaid, no KaTeX.

> [!note] Callouts
> Seven flavours: note, info, tip, warning, danger, bug, quote.

> [!warning] Watch out
> Nested markdown inside a callout still works — *italic*, `code`, [[projects|active projects]].

## Tables

| Feature | Engine |
| --- | --- |
| Mermaid subset | inline SVG |
| LaTeX subset | spans + CSS |

## Code

```js
const zephyr = openVault("~/notes");
// comments glow, strings glow too
```

## Math

Inline: $E = mc^2$, and $\alpha + \beta \le \gamma$.

$$
\frac{\sqrt{n}}{2} = \sum_{i=1}^{n} i
$$

## Diagram

```mermaid
graph LR
  A[open vault] --> B{indexed?}
  B -->|yes| C[show graph]
  B -->|no| D[rescan] -.-> B
```

- [ ] Click this task in the Tasks panel
- [x] Check the unresolved link: [[does not exist]]
