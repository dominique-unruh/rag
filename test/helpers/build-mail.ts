/**
 * Build fake multipart mails with attachments for tests.
 */
export interface FakeAttachment {
  filename?: string;
  contentType: string;
  data: Uint8Array | string;
  /** Default "attachment". */
  disposition?: string;
}

export function mailWithAttachments(id: string, subject: string, body: string, attachments: FakeAttachment[]): string {
  const boundary = "BOUNDARY-42";
  const parts = attachments.map((a) => {
    const data = typeof a.data === "string" ? Buffer.from(a.data) : Buffer.from(a.data);
    const name = a.filename ? `; filename="${a.filename}"` : "";
    return [
      `--${boundary}`,
      `Content-Type: ${a.contentType}${a.filename ? `; name="${a.filename}"` : ""}`,
      `Content-Disposition: ${a.disposition ?? "attachment"}${name}`,
      "Content-Transfer-Encoding: base64",
      "",
      data.toString("base64").replace(/.{76}/g, "$&\r\n"),
    ].join("\r\n");
  });
  return [
    "From: Clara Test <clara@example.org>",
    "To: Bob Muster <bob@example.org>",
    `Subject: ${subject}`,
    "Date: Tue, 10 Nov 2026 15:30:00 +0100",
    `Message-ID: <${id}>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    body,
    ...parts,
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

/** A minimal ustar archive of regular files. */
export function tar(files: Record<string, string | Uint8Array>): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = typeof content === "string" ? new TextEncoder().encode(content) : content;
    const header = new Uint8Array(512);
    const put = (offset: number, text: string) => header.set(new TextEncoder().encode(text), offset);
    put(0, name);
    put(100, "0000644\0");
    put(108, "0000000\0");
    put(116, "0000000\0");
    put(124, `${data.length.toString(8).padStart(11, "0")}\0`);
    put(136, "00000000000\0");
    put(156, "0");
    put(257, "ustar\0");
    put(263, "00");
    // Checksum: sum of header bytes with the checksum field as spaces.
    put(148, "        ");
    const sum = header.reduce((a, b) => a + b, 0);
    put(148, `${sum.toString(8).padStart(6, "0")}\0 `);
    blocks.push(header, data, new Uint8Array((512 - (data.length % 512)) % 512));
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let offset = 0;
  for (const b of blocks) {
    out.set(b, offset);
    offset += b.length;
  }
  return out;
}

/** Bytes that are not compressible and above the tiny-image threshold. */
export function noise(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x = (x * 1103515245 + 12345) % 2 ** 31;
    out[i] = x & 0xff;
  }
  return out;
}
