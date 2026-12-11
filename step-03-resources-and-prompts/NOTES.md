# Step 03 - Resources and Prompts

Live MCP Server: https://learn-mcp-step-03.babar-learn-mcp.workers.dev/mcp

## MCP Tools
- list_notes: Lists saved notes with pagination.
- get_note: Retrieves a note by UUID.
- create_note: Creates and saves a note.
- delete_note: Deletes a note by UUID.

## MCP Resources
- URI template: note://{id}
- Lists saved notes and reads individual note contents.
- Missing notes return a resource-not-found error.
- Sends resources/list_changed after successful note creation or deletion.

## MCP Prompts
- Prompt: summarize_notes
- Optional tag argument focuses the summary on matching keywords.

## Prompts vs Skills
Prompts are reusable instructions selected by users through compatible MCP clients. Skills package broader instructions and supporting knowledge for agents across workflows.

## Notifications
A subscriptions/listen stream received resources/list_changed after a second curl request created a note. Notifications reach clients listening to the same handler instance through its in-memory event bus.

## Verification
- Automated tests: 13/13 passed.
- TypeScript typecheck: passed.
- MCP Inspector: resources and prompts tested.
- Local notification test: passed.
- Live deployment: successful; tools/list returned HTTP 200.

## Reflection
1. I learned that MCP Resources expose application data through readable URIs.
2. I learned that MCP Prompts provide reusable instructions users can select and customize.
3. I solved the challenge of implementing and verifying resource-change notifications.
