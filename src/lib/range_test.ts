import { deepStrictEqual as eq } from "node:assert/strict";
import { fileSlice, parseRange } from "./range.ts";
import { contentDisposition } from "./http.ts";

Deno.test("parseRange: the forms a phone's player sends", () => {
  eq(parseRange(null, 100), null, "no header: the whole file");
  eq(parseRange("", 100), null);
  eq(parseRange("bytes=0-1", 100), { start: 0, end: 1 }, "iOS probes with this first");
  eq(parseRange("bytes=0-0", 100), { start: 0, end: 0 });
  eq(parseRange("bytes=10-", 100), { start: 10, end: 99 }, "to the end");
  eq(parseRange("bytes=99-", 100), { start: 99, end: 99 });
  eq(parseRange("bytes=-5", 100), { start: 95, end: 99 }, "a suffix");
  eq(parseRange("bytes=-500", 100), { start: 0, end: 99 }, "a suffix longer than the file");
  eq(parseRange("bytes=95-200", 100), { start: 95, end: 99 }, "end past the file is clamped");
  eq(parseRange(" bytes=20-30 ", 100), { start: 20, end: 30 });
});

Deno.test("parseRange: what is refused or ignored", () => {
  eq(parseRange("bytes=500-600", 100), "unsatisfiable", "past the end: 416");
  eq(parseRange("bytes=100-", 100), "unsatisfiable");
  eq(parseRange("bytes=-0", 100), "unsatisfiable");
  eq(parseRange("bytes=0-", 0), "unsatisfiable", "an empty file satisfies nothing");
  eq(parseRange("bytes=0-1,5-9", 100), null, "several ranges: ignore, send the whole file");
  eq(parseRange("bytes=5-2", 100), null, "backwards: malformed, ignore");
  eq(parseRange("bytes=", 100), null);
  eq(parseRange("bytes=a-b", 100), null);
  eq(parseRange("items=0-1", 100), null, "another unit: ignore");
});

Deno.test("fileSlice: exactly the asked-for bytes", async () => {
  const path = await Deno.makeTempFile();
  try {
    await Deno.writeFile(path, Uint8Array.from({ length: 100 }, (_, i) => i));
    const bytes = async (
      start: number,
      length: number,
    ) => [...new Uint8Array(await new Response(await fileSlice(path, start, length)).arrayBuffer())];
    eq(await bytes(10, 5), [10, 11, 12, 13, 14]);
    eq(await bytes(97, 10), [97, 98, 99], "past the end: what there is");
    eq(await bytes(0, 0), []);
  } finally {
    await Deno.remove(path);
  }
});

Deno.test("contentDisposition: the real name as UTF-8, plus an ASCII stand-in", () => {
  const value = contentDisposition("inline", "Töne — test.mp3");
  eq(value, "inline; filename=\"T_ne _ test.mp3\"; filename*=UTF-8''T%C3%B6ne%20%E2%80%94%20test.mp3");
  eq(
    contentDisposition("attachment", ""),
    "attachment; filename=\"download.mp3\"; filename*=UTF-8''download.mp3",
  );
  const quoted = contentDisposition("attachment", 'a"b\\c.mp3');
  eq(quoted.includes('filename="a_b_c.mp3"'), true, "no quote or backslash inside the quoted name");
});
