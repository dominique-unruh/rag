import { describe, expect, it } from "vitest";
import {
  neutraliseHtml,
  neutraliseMarkdown,
  neutraliseRemoteImages,
  remoteImageFormat,
} from "../../src/shared/ragflow/remote-images.ts";

const DATA_PNG = "data:image/png;base64,iVBORw0KGgo=";

describe("neutraliseMarkdown", () => {
  it("replaces remote inline images by their alt text and keeps data: images", () => {
    const md = `Text ![Chart](https://t.example.org/c.png "title") and ![](http://x/p.gif) and ![local](${DATA_PNG}).`;
    const out = neutraliseMarkdown(md);
    expect(out.removed).toBe(2);
    expect(out.text).toBe(`Text (image: Chart) and  and ![local](${DATA_PNG}).`);
  });

  it("handles reference-style images and protocol-relative URLs", () => {
    const md = "See ![Logo][l] and ![x][d].\n\n[l]: //cdn.example.org/l.png\n[d]: data:image/png;base64,AAAA\n";
    const out = neutraliseMarkdown(md);
    expect(out.removed).toBe(1);
    expect(out.text).toContain("See (image: Logo) and ![x][d].");
  });

  it("neutralises raw HTML media tags inside Markdown", () => {
    const md = 'Hi <img src="https://t.example.org/p.gif" alt="pixel"> there\n\n<picture><source srcset="https://x/a.webp"><img src="https://x/a.jpg" alt="A"></picture>\n';
    const out = neutraliseMarkdown(md);
    expect(out.text).not.toMatch(/https:\/\//);
    expect(out.text).toContain("Hi (image: pixel) there");
    expect(out.text).toContain("<picture>(image: A)</picture>");
  });

  it("does not touch code spans, code blocks or plain links", () => {
    const md = "`![a](https://x/a.png)`\n\n```\n<img src=\"https://x/b.png\">\n```\n\n[link](https://example.org/page)\n";
    expect(neutraliseMarkdown(md)).toEqual({ text: md, removed: 0 });
  });

  it("uses the alt text as plain text and escapes it so it cannot form new Markdown", () => {
    const out = neutraliseMarkdown("![a [b] *c*](https://x/y.png)");
    expect(out.text).toBe("(image: a \\[b\\] c)");
  });
});

describe("neutraliseHtml", () => {
  it("replaces remote <img> by alt text in any attribute style, drops other remote media", () => {
    const html = `<p><IMG SRC=https://t/p.gif ALT='Tracker'><img alt="Foto &amp; mehr" src = "http://x/f.jpg"/>
<img src="${DATA_PNG}" alt="inline"><video poster="https://x/v.jpg"></video><input type="image" src="https://x/b.png"><input type="text" value="https://x"></p>`;
    const out = neutraliseHtml(html);
    expect(out.removed).toBe(4);
    expect(out.text).toContain("<p>(image: Tracker)(image: Foto &amp; mehr)");
    expect(out.text).toContain(`<img src="${DATA_PNG}" alt="inline">`);
    expect(out.text).toContain('<input type="text" value="https://x">');
    expect(out.text).not.toMatch(/https?:\/\/(t|x)\/[a-z]+\.(gif|jpg|png)/);
  });

  it("keeps links", () => {
    const html = '<a href="https://example.org">Seite</a>';
    expect(neutraliseHtml(html)).toEqual({ text: html, removed: 0 });
  });
});

describe("neutraliseRemoteImages (bytes)", () => {
  it("preserves non-UTF-8 bytes outside and inside alt text", () => {
    // ISO-8859-1: "Grüße" with ü = 0xFC, ß = 0xDF.
    const latin1 = Buffer.from('<meta charset="iso-8859-1"><p>Grüße <img src="https://t/p.gif" alt="Münster"></p>', "latin1");
    const out = neutraliseRemoteImages(new Uint8Array(latin1), "html");
    expect(Buffer.from(out.data).toString("latin1")).toBe('<meta charset="iso-8859-1"><p>Grüße (image: Münster)</p>');
  });

  it("preserves UTF-8", () => {
    const md = new TextEncoder().encode("Grüße ![Münster](https://t/p.gif) 😀");
    const out = neutraliseRemoteImages(md, "markdown");
    expect(new TextDecoder().decode(out.data)).toBe("Grüße (image: Münster) 😀");
  });

  it("returns the same bytes when nothing is remote", () => {
    const md = new TextEncoder().encode("# nothing here");
    expect(neutraliseRemoteImages(md, "markdown").data).toBe(md);
  });

  it("converts UTF-16 to UTF-8 before rewriting", () => {
    const html = '<img src="https://t/p.gif" alt="Bild">';
    const utf16 = new Uint8Array([0xff, 0xfe, ...Buffer.from(html, "utf16le")]);
    const out = neutraliseRemoteImages(utf16, "html");
    expect(new TextDecoder().decode(out.data)).toBe("(image: Bild)");
  });

  it("knows which file names RAGFlow parses as HTML or Markdown", () => {
    expect(remoteImageFormat("a.HTM")).toBe("html");
    expect(remoteImageFormat("2026 Mail — X.md")).toBe("markdown");
    expect(remoteImageFormat("notes.mdx")).toBe("markdown");
    expect(remoteImageFormat("report.pdf")).toBeUndefined();
    expect(remoteImageFormat("README")).toBeUndefined();
  });
});
