import { fileSlice } from "../lib/range.ts";

/** One per text-encoding byte of an ID3 frame: Latin-1, UTF-16 with a byte-order mark, UTF-16 big-endian, UTF-8. */
const DECODERS = ["latin1", "utf-16", "utf-16be", "utf-8"].map((label) => new TextDecoder(label));

/**
 * What a music app shows for an mp3, read back from the ID3 tag yt-dlp has ffmpeg write into it:
 * artist, album, year, genre and whether the cover went in, as one line. `undefined` without a tag.
 * With a cover yt-dlp leaves the file ID3v2.3, without one ID3v2.4, so both are read.
 * shortcut: no extended header or unsynchronisation, which ffmpeg never writes; upgrade if an mp3
 * ever comes from somewhere other than our own yt-dlp.
 */
export async function mp3Tags(path: string): Promise<string | undefined> {
  /** `length` bytes of the file from `start`, or as many as it has. */
  const part = async (start: number, length: number) =>
    new Uint8Array(await new Response(await fileSlice(path, start, length)).arrayBuffer());
  const head = await part(0, 10);
  if (head.length < 10 || head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return undefined;
  // A "synchsafe" size keeps each of its four bytes to 7 bits.
  const synchsafe = (b: Uint8Array, i: number) =>
    (b[i] << 21) | (b[i + 1] << 14) | (b[i + 2] << 7) | b[i + 3];
  const tag = await part(10, synchsafe(head, 6));
  const v4 = head[3] === 4;
  const text: Record<string, string> = {};
  let cover = false;
  let i = 0;
  // Frames run to the tag's first padding byte.
  while (i + 10 <= tag.length && tag[i]) {
    const id = String.fromCharCode(tag[i], tag[i + 1], tag[i + 2], tag[i + 3]);
    const size = v4
      ? synchsafe(tag, i + 4)
      : ((tag[i + 4] << 24) | (tag[i + 5] << 16) | (tag[i + 6] << 8) | tag[i + 7]) >>> 0;
    if (id === "APIC") cover = true;
    else if (id.startsWith("T")) {
      const body = tag.subarray(i + 10, i + 10 + size);
      text[id] = (DECODERS[body[0]]?.decode(body.subarray(1)) ?? "").replace(/\0+$/, "");
    }
    i += 10 + size;
  }
  return [text.TPE1, text.TALB, text.TYER ?? text.TDRC?.slice(0, 4), text.TCON, cover && "cover art"]
    .filter(Boolean)
    .join(" · ") || undefined;
}
