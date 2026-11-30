import { readdir, access } from "node:fs/promises";
import { type Tool, type ToolResult, str, strOpt } from "./types.ts";
import { resolveWorkspacePath } from "./workspace.ts";
import { formatError } from "../utils/errors.ts";

/** A directory past this size is a traversal, not a listing: the map below is one synchronous
 * pass, and a million entries made it a multi-second one (2026-11-30 freeze audit). */
const MAX_LS_ENTRIES = 5000;

export const lsTool: Tool = {
  name: "ls",
  description: "List directory contents",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Directory path" },
    },
    required: ["path"],
  },
  async execute(args): Promise<ToolResult> {
    const path = str(args, "path");
    if (!path.trim()) {
      return { success: false, output: "path is required and cannot be empty." };
    }
    const resolved = resolveWorkspacePath(path, strOpt(args, "__workspaceDir"));
    try {
      await access(resolved);
    } catch {
      return { success: false, output: `Directory not found: ${resolved}. Check the path exists.` };
    }
    try {
      const entries = await readdir(resolved, { withFileTypes: true });
      if (entries.length === 0) {
        return { success: true, output: "(empty directory)" };
      }
      const shown = entries.length > MAX_LS_ENTRIES ? entries.slice(0, MAX_LS_ENTRIES) : entries;
      const output =
        shown
          .map((e) => `${e.isDirectory() ? "d" : "f"} ${e.name}`)
          .join("\n") +
        (entries.length > MAX_LS_ENTRIES ? `\n(${entries.length} entries; showing the first ${MAX_LS_ENTRIES}. Search or glob for the rest.)` : "");
      return { success: true, output };
    } catch (e) {
      return { success: false, output: "", error: formatError(`Failed to list "${resolved}"`, e) };
    }
  },
};
