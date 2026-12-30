---
title: VBC-063-B - empty-block
editLink: false
---

# VBC-063-B: empty-block

<badge type="warning" text="warning" />

**Category:** clean-code  
**Analysis:** `AST`  
**Tags:** `clean-code`

## What it reports

Empty block detected at line {line}. This code does nothing.

## Flagged

```ts
function noop() {}
```

```ts
player.play().catch(function () {});
```

## Not flagged

```ts
function run() { start(); }
```

```ts
player.play().catch(function () { /* autoplay blocked: the user presses play */ });
```

```ts
function onAbort() {
  // the request owns its cleanup
}
```

## AST check

- **Type:** `empty-block`
