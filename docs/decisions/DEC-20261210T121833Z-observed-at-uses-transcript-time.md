---
id: DEC-20261210T121833Z-observed-at-uses-transcript-time
title: observed_at 改用對話檔的時間，並加保護維持同場順序
status: active
decided_at: 2026-12-10T20:18:33+08:00
scope: CC-memory
supersedes: []
depends_on: []
conflicts_with: []
related_to: []
sources:
  - id: S1
    type: session_excerpt
    client: claude-code
    ref: session-a0b44e10-decision-question-2026-12-10
    captured_at: 2026-12-10T20:18:33+08:00
    excerpt_sha256: df80d41e790df750af9ab8b2bdf0a5b2c67eebd98c99f6c46b0c82eed18797c2
    verified: true
  - id: S2
    type: session_excerpt
    client: claude-code
    ref: session-a0b44e10-decision-question-restated-2026-12-10
    captured_at: 2026-12-10T20:18:33+08:00
    excerpt_sha256: ad37aecc4373f0b6f7b17b61e3656ccdcf055ed1913e398ad6ce17e76b8fcf67
    verified: true
  - id: S3
    type: session_excerpt
    client: human
    ref: session-a0b44e10-user-reply-2026-12-10
    captured_at: 2026-12-10T20:18:33+08:00
    excerpt_sha256: 6b49ae8783014bfcdba03e98f799735e8f8114b5538f4912f09c64d215be3b9c
    verified: true
---

# observed_at 改用對話檔的時間，並加保護維持同場順序

## 決策背景與決策前狀態

舊文件（`docs/auto-capture-v0.5/spec.md` 第 392 行）寫「日期不准直接抄對話檔的時間」，當時怕順序亂掉。

## 替代方案及採否理由

只在 PR 說明裡寫：代價是舊文件繼續寫錯的規定，以後有人可能照舊文件把這次的修正改回去。

## 最終決策與理由

這次改成抄，另外加保護讓順序不亂。開一張決策卡（正式記錄「改規定了」），順便改舊文件。

理由：Not recorded

## 預期後果及決策後狀態

Not recorded

## 原文溯源

### S1

> **2. 這次的修法推翻了一條舊規定，要不要正式記下來？** 舊文件（`docs/auto-capture-v0.5/spec.md` 第 392 行）寫「日期不准直接抄對話檔的時間」，當時怕順序亂掉。這次改成抄，另外加保護讓順序不亂。
> 
> - **A. 開一張決策卡（正式記錄「改規定了」），順便改舊文件**：代價是你要點頭一次。
> - **B. 只在 PR 說明裡寫**：代價是舊文件繼續寫錯的規定，以後有人可能照舊文件把這次的修正改回去。

### S2

> **3. 修日期推翻了一條舊規定，要不要正式記下來？** 舊文件（`docs/auto-capture-v0.5/spec.md` 第 392 行）寫「日期不准直接抄對話檔的時間」。
> 
> - **A. 開一張決策卡，順便改舊文件**：代價是你要點頭一次。
> - **B. 只在 PR（合併請求）說明裡寫**：代價是以後有人可能照舊文件把修正改回去。

### S3

> 3.A

## 後續結果與沿革

Not recorded
