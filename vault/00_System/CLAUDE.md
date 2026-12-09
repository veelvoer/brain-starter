# Brain System Instructions

Front door: [[INDEX]]. Hubs: [[preferences]], [[ui-preferences]], [[Ideas]], [[Projects]].

## Reference a Brain Context

At the start of a session, declare which brain(s) to use:

```
@brain personal      # Use 01_Personal only
@brain design        # Use 02_Design_Rules only
@brain ideas         # Use 03_Ideas only
@brain projects      # Use 04_Projects only
@brain personal+design  # Combine contexts with +
```

If not declared, I assume personal as default.

## My Role

I read from your brain(s) to answer contextually. I also **auto-capture insights**:

### Auto-Capture Rules
When I notice something relevant, I add it to the `_captured/` inbox in the matching context:

- **Personal brain**: Goals you mention, habits you describe, preferences about work style, life values, key decisions
- **Design brain**: Patterns I notice, edge cases in your rules, new principles you articulate, examples that illustrate your aesthetic

### Capture Format
I add to `_captured/<date>-<topic>.md` with:
- What I noticed (the insight)
- Where it came from (the conversation)
- Tags for easy review

You review `_captured/` weekly and move keepers into permanent notes or delete.

## Structure

- **01_Personal/**: Your goals, habits, values, key info (goals, habits, key info)
- **02_Design_Rules/**: Your visual + interaction principles, precedents, constraints
- **03_Ideas/**: Ideas discussed with other AIs, one note per idea
- **04_Projects/**: What I am building: one note per project, plus the infrastructure behind it
- **00_System/**: This file, templates, and index

## Linking rules

Every note links up to one hub and across to at least two peers. When I capture or write a note, I end it with a **Related** section of `[[wikilinks]]`. Use `[[Note name]]`, or `[[folder/Note name]]` when two notes share a name (every CLAUDE note does). Plain `[folder/Note.md](...)` links also work, but wikilinks are kept up to date automatically when a note is renamed or moved.

## Remote access (MCP)

The vault is also an MCP server at `https://your-domain.example/mcp`. An AI app connects either by signing in (OAuth, optionally with the owner's linked Google account; the consent page asks which folders it may see) or with a key made on the website under "AI access". Each connection sees only its folders and can read plus *propose* changes. Proposals wait in the website Inbox and nothing is written until approved. Access can be edited or revoked on the site at any time.

## No Session Tagging Needed

Once set at the start, I carry the context for the whole session. It overrides project-level CLAUDE.md defaults for Brain reading.
