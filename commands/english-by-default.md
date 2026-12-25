---
name: english-by-default
description: Show or switch the English by Default mode (block, warn or log)
argument-hint: "[block|warn|log|status]"
disable-model-invocation: true
---

The english-by-default hook has already handled this command. Its result is in the hook context that starts with "english-by-default command result:". Any mode change is already saved and applies from the user's next prompt.

Relay that result to the user in one or two short sentences, in the language they have been using: the current mode, and the valid options or the error if there is one. If there is no such result, tell the user that the english-by-default hook did not run and the mode was not changed. Do not run any tools and do not change anything else.
