import fs from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

const DEFAULT_CHUNK_BYTES = 256 * 1024

/**
 * Iterates lines of an in-memory string without allocating an intermediate `split()` array.
 */
export function forEachStringLine(content: string, onLine: (line: string, lineIndex: number) => void): void {
  const len = content.length
  let start = 0
  let lineIndex = 0
  while (start <= len) {
    let nl = content.indexOf('\n', start)
    if (nl === -1) nl = len
    let end = nl
    if (end > start && content.charCodeAt(end - 1) === 13 /* \r */) {
      end--
    }
    onLine(content.slice(start, end), lineIndex++)
    if (nl === len) break
    start = nl + 1
  }
}

/**
 * Streams a UTF-8 text/JSONL file in bounded binary chunks (256 KiB default) and invokes
 * `onLine` for each line, avoiding multi-megabyte string & split-array allocations in V8 heap.
 */
export function forEachFileLine(
  filePath: string,
  onLine: (line: string, lineIndex: number) => void,
  chunkBytes = DEFAULT_CHUNK_BYTES,
): void {
  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(chunkBytes)
    const decoder = new StringDecoder('utf8')
    let carry = ''
    let lineIndex = 0

    for (;;) {
      const n = fs.readSync(fd, buf, 0, chunkBytes, null)
      if (n <= 0) break
      const text = carry + decoder.write(buf.subarray(0, n))
      let start = 0
      for (;;) {
        const nl = text.indexOf('\n', start)
        if (nl === -1) {
          carry = start === 0 ? text : text.slice(start)
          break
        }
        let end = nl
        if (end > start && text.charCodeAt(end - 1) === 13 /* \r */) {
          end--
        }
        onLine(text.slice(start, end), lineIndex++)
        start = nl + 1
      }
    }

    const tail = carry + decoder.end()
    if (tail.length > 0) {
      const end = tail.charCodeAt(tail.length - 1) === 13 ? tail.length - 1 : tail.length
      onLine(tail.slice(0, end), lineIndex)
    }
  } finally {
    fs.closeSync(fd)
  }
}
