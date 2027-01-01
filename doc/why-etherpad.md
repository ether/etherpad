# Why Etherpad?

*An honest comparison with the alternatives. Where Etherpad is stronger, where
it isn't, and which one you should use.*

Most product comparison pages exist to win the click. This one doesn't.
Etherpad isn't the right tool for everyone, and pretending otherwise would
betray our first principle: honesty.

Here's an honest read on how Etherpad compares with the major collaborative
editors in 2026.

## Capability comparison

| Capability | Etherpad | Google Docs | MS Word/365 | Notion | CryptPad | HedgeDoc |
| --- | --- | --- | --- | --- | --- | --- |
| Real-time multi-user editing | Yes | Yes | Yes | Yes | Yes | Yes |
| Per-character authorship visible by default | **Yes** | No (hidden) | No (hidden) | No | Partial | No |
| Full history, scrubbable character by character | **Yes** | No (snapshots) | No (snapshots) | Limited | Limited | Limited |
| Open source | **Yes** | No | No | No | Yes | Yes |
| Self-hostable | **Yes** | No | No | No | Yes | Yes |
| No corporate owner | **Yes** | No | No | No | Yes (foundation) | Yes |
| Apache 2.0 / permissive licence | **Yes** | No | No | No | AGPL | AGPL |
| 15+ years stable, no pivots | **Yes** | N/A | N/A | No | ~10 years | ~7 years |
| End-to-end encryption | No | No | No | No | **Yes** | No |
| Multiple document types (sheets, slides, etc.) | No | **Yes** | **Yes** | **Yes** | **Yes** | No |
| Mobile-first experience | No | **Yes** | **Yes** | **Yes** | Limited | Limited |

## When you should use something else

**Use CryptPad if** end-to-end encryption is non-negotiable for your threat
model. CryptPad encrypts in the browser and even the server operator cannot
read your documents. Etherpad does not.

**Use HedgeDoc if** you want a Markdown-first collaborative editor with native
rendering, slides mode and code highlighting built in. Etherpad can do Markdown
with a plugin, but HedgeDoc is purpose-built for it.

**Use ONLYOFFICE or Collabora if** you need a full office suite (documents,
spreadsheets, slides) with formatting compatible with Microsoft Office.
Etherpad has one editor type.

**Use Google Docs or Notion if** you want polished mobile apps, integrated
suites and modern AI features that you don't mind running on a third-party
model. Both are more polished than Etherpad and have more features. They are
also more expensive in ways that don't show up on the bill.

**Use Git if** the document is code, the history needs cryptographic
integrity, and you don't need real-time collaboration.

## When you should use Etherpad

Etherpad is the right choice when:

- You need **real-time collaborative editing** with no setup friction for editors.
- You need **visible, per-character authorship** as the default, not buried in a menu.
- You need to **self-host** for sovereignty, GDPR, regulatory or institutional reasons.
- You need a tool with **no corporate owner**: one that cannot be acquired and
  shut down, and that has a track record of holding the line.
- You need **opt-in AI** rather than forced AI, or no AI at all.
- You need to **extend the editor** to fit a specific workflow without forking,
  without enterprise contracts and without permission from a vendor.
- You value **boring stability** over novelty. Etherpad has been doing the same
  thing well since 2009.

If most of those apply, you're probably in the right place.
