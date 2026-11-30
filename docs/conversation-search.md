# Conversation Search

`conversation_search` is the single read-only tool for searching historical
conversation content. Its corpus is global by design: it is not restricted to
the current channel, session, parent session, or sub-agent.

## Storage

Conversation history is stored separately from long-term memory:

```text
$MY_CLAW_DIR/conversations.db
```

The database uses SQLite WAL mode and an FTS5 `messages_fts` index. It stores
normalized provenance for the app channel, cron, the main orchestrator, and
sub-agent messages. The file is created with mode `0600`.

`memory.db` remains reserved for curated durable facts and is not used as a
raw transcript archive.

## Tool Contract

The tool has one schema and two actions:

```json
{
  "action": "search",
  "query": "deployment decision",
  "include_context": true
}
```

Search returns bounded snippets and a short context window by default. A
larger window uses the returned opaque `hit_id`:

```json
{
  "action": "read",
  "hit_id": "m_42",
  "before": 10,
  "after": 10
}
```

Optional filters include `platform`, `chat_id`, `from`, `to`, `limit`,
`before`, and `after`. The model cannot provide filesystem paths or select a
parent-only scope.

## Compaction archives

A compaction moves finished work out of the summary into an archive block written on the boundary
(`CompactionEntry.archive`, docs/compaction.md). The boundary is the record; `conversations.db`
indexes it in a table of its own, `compaction_archives` with its FTS5 `compaction_archives_fts`. Not a
new `source_kind` of `messages`: a block is not a turn, has no role, and the `CHECK` of an existing
database cannot be widened in place.

```json
{ "action": "search", "source": "archive", "query": "runner rebuild" }
{ "action": "read", "hit_id": "a_12" }
```

`source: "archive"` searches those blocks (same filters as messages) and returns `a_<n>` ids;
`read` on one returns the block whole. A summary keeps a one-line pointer for each archived piece
of work, and this is how the agent follows it, from any conversation.

## Query cost

The query is an OR of quoted terms (`src/utils/fts.ts`), deduplicated and bounded to the first 4 KB
and 32 distinct terms: FTS5 pays per term, and a pasted message is not a search. The ranking happens
inside the virtual table (`ORDER BY rank`, join on rowid afterwards) because bm25 evaluated over a
join costs ~16 ms per term -- the shape that froze the whole instance on a 67 KB paste
(docs/memory.md, "What a recall query is allowed to cost").

## Indexing

The first startup backfills current and archived session JSON files once. The
marker is stored in `archive_meta`, so later startups do not duplicate the
backfill.

Live inbound channel messages are indexed after channel normalization. Main
agent responses are indexed after routing. Persistent and one-shot sub-agent
sessions are indexed from their session data before one-shot cleanup.

Slash commands are excluded because command arguments can contain credentials.
Tool results are not indexed in the first version.
There is no automatic conversation purge in this first version; the archive is
intended to retain historical search data until an explicit lifecycle policy is
added.

History that predates the archive cannot be recovered: only what the server saw
is indexed. Older material can be imported only where a client has
access and, for encrypted rooms, after local decryption.

## Agent Visibility

The tool is available to the main orchestrator and `general`/`research`
sub-agents. It is marked read-only and historical output is treated as
untrusted content before it reaches the model. Cron agents do not receive the
tool by default.

## Future Extensions

The first version is lexical FTS5 search. Local embeddings can be added later
as a second index without changing the tool contract. Semantic recall and
automatic prompt injection should remain separate from exact transcript
search until retrieval quality and data-leak tests are established.
