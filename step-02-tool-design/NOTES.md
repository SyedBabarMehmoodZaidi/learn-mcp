# Step 02 - Tool Design

## Live MCP Server

https://learn-mcp-step-02.babar-learn-mcp.workers.dev/mcp

## Implementation

- Implemented four MCP tools: list_notes, get_note, create_note, delete_note.
- Used Cloudflare Workers KV for note storage.
- Added input validation with Zod.
- Added structured responses and tool annotations.
- Added a deliberately bad tool design in src/bad-tool.ts.
- Added tool-design-comparison.md.

## Verification

- TypeScript typecheck: Passed.
- Automated tests: 7 passed.
- MCP Inspector: All four tools tested successfully.
- ChatGPT custom MCP integration: Connected successfully.
- ChatGPT list_notes: Passed.
- ChatGPT create_note: Passed.
- ChatGPT get_note: Passed.
- ChatGPT delete_note: Passed.

## Screenshots

- chatgpt.png: Saved.
- claude.png: Saved.

## Remaining Work

- Claude MCP integration and testing: Completed (all four tools passed).
- Complete final submission checks.
- Commit and push Step 02.
- Create and push tag step-02-done.

## Reflections

- What I learned: How to design, implement, deploy, and test MCP tools using Cloudflare Workers and KV.
- What was difficult and how I overcame it: Configuring the remote MCP server and verifying its tools through MCP Inspector, ChatGPT, and Claude.
- What I want to learn next: More advanced MCP integrations, authentication, and AI agent workflows.