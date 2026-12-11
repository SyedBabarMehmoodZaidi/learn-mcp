# Good vs Bad MCP Tool Design

## Bad Design: `manage_stuff`

The bad tool uses a vague name and description. Its generic `action` and `data` fields do not clearly explain what the tool can do or what input it expects.

Problems:
- The model cannot easily understand when to call it.
- The loose schema accepts unclear or invalid input.
- Different operations share one tool, making safety annotations difficult.
- The tool provides no structured output schema.

## Good Design: Notes Toolset

The notes toolset uses four separate tools:

- `list_notes`: Lists notes with pagination and short summaries.
- `get_note`: Retrieves one complete note using its UUID.
- `create_note`: Creates a note with validated title and body.
- `delete_note`: Deletes a note using its UUID.

Benefits:
- Clear names and descriptions help the model select the right tool.
- Zod schemas validate inputs.
- Structured output provides machine-readable results.
- Annotations distinguish read operations from destructive operations.
- Recoverable errors help the model understand what went wrong.
- Workers KV stores notes outside Worker memory.

## Conclusion

Good MCP tool design makes tools easier for models to discover, understand and call correctly. Separate tools, precise schemas, structured outputs and safety annotations make the notes toolset more reliable than the generic `manage_stuff` design.