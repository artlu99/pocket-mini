/** An inclusive byte range. */
export interface ByteRange {
  start: number;
  end: number;
}

/**
 * Parse a single-range `Range: bytes=…` header against a file size.
 * `null`: send the whole file (no header, or one we ignore, as RFC 9110 allows).
 * "unsatisfiable": answer 416.
 */
export function parseRange(
  header: string | null | undefined,
  size: number,
): ByteRange | "unsatisfiable" | null {
  if (!header) return null;
  const unit = /^bytes=(.*)$/i.exec(header.trim());
  if (!unit || unit[1].includes(",")) return null;
  const spec = /^(\d*)-(\d*)$/.exec(unit[1].trim());
  if (!spec || (!spec[1] && !spec[2])) return null;
  if (size === 0) return "unsatisfiable";
  if (!spec[1]) {
    const suffix = Number(spec[2]);
    return suffix === 0 ? "unsatisfiable" : { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(spec[1]);
  if (start >= size) return "unsatisfiable";
  if (!spec[2]) return { start, end: size - 1 };
  const end = Number(spec[2]);
  return start > end ? null : { start, end: Math.min(end, size - 1) };
}

/** Stream `length` bytes of a file from `start`. The file closes at the end, or when the client goes away. */
export async function fileSlice(
  path: string,
  start: number,
  length: number,
): Promise<ReadableStream<Uint8Array>> {
  const file = await Deno.open(path);
  try {
    await file.seek(start, Deno.SeekMode.Start);
  } catch (e) {
    file.close();
    throw e;
  }
  const reader = file.readable.getReader();
  let remaining = length;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (remaining <= 0) return controller.close();
      const { done, value } = await reader.read();
      if (done) return controller.close();
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      remaining -= chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}
