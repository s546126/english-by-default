---
name: english-by-default
description: Show or switch the English by Default mode (block, warn or log)
argument-hint: "[block|warn|log|status]"
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/bin/ebd.js":*)
---

```!
node "${CLAUDE_PLUGIN_ROOT}/bin/ebd.js" slash <<'EBD_SLASH_ARGS'
$ARGUMENTS
EBD_SLASH_ARGS
```

The text above is the output of the english-by-default CLI. Any mode change is already saved and applies from the user's next prompt.

Relay it to the user in one or two short sentences, in the language they have been using: the current mode, and the valid options or the error if there is one. Do not run any tools and do not change anything else.
