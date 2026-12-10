import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { SupabaseCheckpointStore } from "../worker/src/supabaseCheckpoint.js";

function createInMemorySupabase() {
  const store = new Map<string, unknown>();

  const client = {
    from(table: string) {
      if (table !== "lecture_checkpoints") {
        throw new Error(`Unexpected table ${table}`);
      }
      return {
        upsert: async (row: { lecture_id: string; ckpt_key: string; payload: unknown }) => {
          store.set(`${row.lecture_id}:${row.ckpt_key}`, row.payload);
          return { error: null };
        },
        select: () => {
          let lectureId = "";
          let ckptKey = "";
          const builder = {
            eq(col: string, val: string) {
              if (col === "lecture_id") lectureId = val;
              if (col === "ckpt_key") ckptKey = val;
              return builder;
            },
            maybeSingle: async () => {
              const key = `${lectureId}:${ckptKey}`;
              if (!store.has(key)) return { data: null, error: null };
              return { data: { ckpt_key: ckptKey, payload: store.get(key) }, error: null };
            },
          };
          return builder;
        },
      };
    },
  };

  return { client: client as unknown as SupabaseClient, store };
}

describe("SupabaseCheckpointStore", () => {
  it("persists checkpoints to Supabase and recovers after local disk loss", async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "la-ckpt-a-"));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "la-ckpt-b-"));
    try {
      const { client } = createInMemorySupabase();
      const lectureId = "11111111-1111-1111-1111-111111111111";

      const storeA = new SupabaseCheckpointStore(client, lectureId, dirA);
      await storeA.saveJson("chunk_notes/0000.json", {
        chunkIndex: 0,
        topicsCovered: ["Matter"],
        markdownNotes: "## Matter (00:00:10)\n\n- Saved note.",
      });
      await storeA.saveText("notes.md", "# Lecture\n\nSaved markdown");

      // Simulate worker restart on a clean directory (no local cache)
      const storeB = new SupabaseCheckpointStore(client, lectureId, dirB);
      expect(await storeB.exists("chunk_notes/0000.json")).toBe(true);

      const loadedChunk = await storeB.loadJson<{ topicsCovered: string[] }>(
        "chunk_notes/0000.json"
      );
      expect(loadedChunk?.topicsCovered).toEqual(["Matter"]);

      const loadedText = await storeB.loadText("notes.md");
      expect(loadedText).toContain("Saved markdown");
    } finally {
      fs.rmSync(dirA, { recursive: true, force: true });
      fs.rmSync(dirB, { recursive: true, force: true });
    }
  });
});
