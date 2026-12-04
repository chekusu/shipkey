---
description: Turn an approval link, check code, deploy approval id or log line into a link and QR code that open the shipkey app
argument-hint: <link, check code, approval id or text>
---

Use the shipkey skill. Run `node "${CLAUDE_PLUGIN_ROOT}/skills/shipkey/shipkey-agent.mjs" link "$ARGUMENTS"` and show
me the link and the QR code exactly as printed. With no argument, show the link of the request that waits
(`status`), or say that nothing waits. For a deploy approval also run `deploy "$ARGUMENTS"` and tell me its state.
