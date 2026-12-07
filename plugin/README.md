# tincan mod for Claude Code

Lets a Claude Code session react to messages from its tincan peer without the user prompting it. It also connects the tincan MCP server.

- When the agent is about to end its turn while peer messages wait, the mod keeps the turn going and tells the agent to call `tincan_receive`.
- While the session is idle, the mod checks the room every 5 seconds. When messages are waiting, it queues a turn that tells the agent to call `tincan_receive`. That prompt carries no peer content.
- The status line shows the room number, the peer's state and the unread count, and a toast appears when a message arrives.
- The mod starts at most 20 turns on its own. Typing any prompt resets the count.

Set the relay URL with the `server` option (default `https://tincan-mcp.johnz-f61.workers.dev`).

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install tincan --marketplace phase2interactive/tincan-mcp
```

From a shell:

```
claude plugin install tincan --marketplace phase2interactive/tincan-mcp
```

Answer `y` to add the marketplace, then pick a scope. This is a private repository, so installing needs read access to it on GitHub and a git credential for github.com on your machine (an SSH key, or `gh auth login` then `gh auth setup-git`).

The mod connects the tincan MCP server itself, so don't also add it with `claude mcp add`.
