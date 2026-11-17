// Generates inline-images.eml (run: node test/fixtures/mail/make-inline-images.mjs).
//
// The mail contains:
//   - cid:chart  — a 400x240 bar chart (three bars: red, green, blue) with light
//                  noise so it is clearly above the tiny-image threshold; meant to
//                  be recognisable for a vision model;
//   - cid:logo   — a 16x16 image, below the threshold (must be dropped);
//   - photo.png  — inline image NOT referenced by the HTML (counts as attachment);
//   - report.pdf and "Bericht, final.txt" — real attachments.
// Random numbers come from a fixed-seed generator, so the output is reproducible.
import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

let seed = 42;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);

function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

/** Encode an RGB image given as pixel(x, y) -> [r, g, b]. */
function png(width, height, pixel) {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixel(x, y);
      raw.set([r, g, b], y * (width * 3 + 1) + 1 + x * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const noise = (v) => Math.max(0, Math.min(255, v + Math.floor(rand() * 16) - 8));
const bars = [
  { x0: 60, x1: 130, top: 140, color: [220, 40, 40] },
  { x0: 170, x1: 240, top: 60, color: [40, 170, 60] },
  { x0: 280, x1: 350, top: 100, color: [40, 80, 220] },
];
const chart = png(400, 240, (x, y) => {
  if (y === 220 && x >= 40 && x <= 370) return [0, 0, 0]; // axis
  const bar = bars.find((b) => x >= b.x0 && x < b.x1 && y >= b.top && y < 220);
  return (bar ? bar.color : [250, 250, 250]).map(noise);
});
const logo = png(16, 16, () => [0, 90, 160]);
const photo = png(64, 64, (x, y) => [x * 4, y * 4, 128].map(noise));

const b64 = (buf) => buf.toString("base64").replace(/.{76}/g, "$&\r\n");

const eml = `From: Clara Test <clara@example.org>
To: Bob Muster <bob@example.org>
Subject: Quartalszahlen Kaffeeverbrauch
Date: Tue, 10 Nov 2026 15:30:00 +0100
Message-ID: <images-10@example.org>
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary="MIX"

--MIX
Content-Type: multipart/related; boundary="REL"

--REL
Content-Type: text/html; charset=utf-8

<html><body><p><img src="cid:logo" alt="Logo"> Hallo Bob,</p>
<p>hier die Grafik zum Kaffeeverbrauch pro Quartal:</p>
<p><img src="cid:chart" alt="Kaffeeverbrauch"></p>
<p>Gruß, Clara</p></body></html>
--REL
Content-Type: image/png
Content-ID: <chart>
Content-Disposition: inline
Content-Transfer-Encoding: base64

${b64(chart)}
--REL
Content-Type: image/png
Content-ID: <logo>
Content-Disposition: inline
Content-Transfer-Encoding: base64

${b64(logo)}
--REL--
--MIX
Content-Type: image/png; name="photo.png"
Content-Disposition: inline; filename="photo.png"
Content-Transfer-Encoding: base64

${b64(photo)}
--MIX
Content-Type: application/pdf; name="report.pdf"
Content-Disposition: attachment; filename="report.pdf"
Content-Transfer-Encoding: base64

${b64(Buffer.from("%PDF-1.4\n% fake pdf for tests\n"))}
--MIX
Content-Type: text/plain; charset=utf-8; name="Bericht, final.txt"
Content-Disposition: attachment; filename="Bericht, final.txt"

Verbrauch Q3: 1200 Tassen.
--MIX--
`.replace(/\n/g, "\r\n");

writeFileSync(new URL("./inline-images.eml", import.meta.url), eml);
