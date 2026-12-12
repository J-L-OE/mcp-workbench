# MCP Workbench — Multi-IDE Config Manager, Secret Guard & Tool Tester

Manage, audit, and test all your **Model Context Protocol (MCP)** servers across **VS Code, Cursor, Claude Desktop, Claude Code, Windsurf, and Antigravity** from a single Activity Bar workbench.

* **Install Free (VS Code Marketplace):** https://marketplace.visualstudio.com/items?itemName=autonomous-antig.mcp-workbench
* **Product Page & Docs:** https://j-l-oe.github.io/mcp-workbench/
* **Upgrade to Pro ($15 One-Time via Polar.sh):** https://buy.polar.sh/polar_cl_3yhcfjhAhX2Hg0LcC8KaGfR6Gu73ft3iwHOU34Hljfp

## Free Features (Forever Free)

* **Multi-IDE Auto-Discovery:** Automatically scans workspace (`.vscode/mcp.json`, `.mcp.json`, `.cursor/mcp.json`) and global IDE config files (`Claude Desktop`, `Claude Code`, `Cursor`, `Windsurf`, `VS Code`, `Antigravity`).
* **Hardcoded Secret Guard:** Flags accidentally pasted API tokens (`ghp_`, `github_pat_`, `sk-`, `sk-ant-`, `AIza`, `AKIA`, `xoxb-`, `Bearer` headers) before they leak into Git.
* **Live MCP Connection Probe:** Runs a real JSON-RPC 2.0 `initialize` + `tools/list` handshake, reporting latency (ms), tool count, and estimated schema token footprint.

## Pro Features ($15 One-Time License via Polar.sh)

* **Interactive Tool Playground:** Call any discovered MCP tool directly inside VS Code with JSON argument templates, inspect formatted outputs, response latency, and token estimates.
* **One-Click Cross-IDE Sync:** Copy an MCP server definition cleanly from Cursor/Claude/VS Code into any other IDE config (`mcpServers` ↔ `servers` schema handled automatically).
* **One-Click Secret-to-`.env` Extractor:** Moves hardcoded secrets out of `mcp.json` into a `.env` file (`0600` permissions) and replaces them with `${env:VAR_NAME}` references.

## Privacy & Local Execution

MCP Workbench runs **100% locally** on your machine. No configs, prompts, or secrets ever leave your device. The only outbound network call happens when you explicitly activate or re-validate a Polar.sh Pro license key.
