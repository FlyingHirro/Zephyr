---
title: "Q3 plan: search rewrite"
status: active # since June
owners:
  - Ada
  - Grace
summary: |
  Replace the search backend.
  Keep the API stable.
tags: [project, search]
---
# Q3 plan

| Area | Owner | Notes |
|:-----|:-----:|------:|
| Index | Ada | uses `a|b` and \| pipes |
| Query | [[Grace]] | **bold** and [[Specs#Query]] |

## Tasks

1. Design
   - [ ] Draft [[RFC 12]] 📅 2026-07-01
   - [x] Review with #team/search
     1. nested ordered
     2. second
2. Build
   - [ ] Ship

   A paragraph that belongs to item 2.

````markdown
```js
const s = "[[Not a link]]"; // #not-a-tag
```
- [ ] not a task
````

> [!note] Callout
> With a [[Callout Link]] and `code [[nope]]`.

Text with <script>alert(1)</script> and [bad](javascript:alert(1)) and [ok](https://example.com "Title").
