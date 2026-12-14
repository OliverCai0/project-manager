import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./markdown";

const render = (md: string) => renderToStaticMarkup(<Markdown>{md}</Markdown>);

describe("Markdown sanitization", () => {
  it("renders normal markdown and GFM", () => {
    const html = render("**bold** and a list:\n\n- [x] done\n- item\n\n| a | b |\n|---|---|\n| 1 | 2 |");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<li");
    expect(html).toContain("<table>");
  });

  it("drops raw HTML instead of injecting it", () => {
    const html = render(
      'hello <script>alert(1)</script> <img src=x onerror="alert(1)"> <b onclick="x">b</b>',
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("<img");
  });

  it("neutralizes javascript: and data: links", () => {
    const html = render("[click](javascript:alert(1)) [d](data:text/html;base64,PHNjcmlwdD4=)");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text/html");
  });

  it("renders images as links, never <img>", () => {
    const html = render("![pixel](https://example.com/p.png)");
    expect(html).not.toContain("<img");
    expect(html).toContain('href="https://example.com/p.png"');
  });

  it("hardens external links", () => {
    expect(render("[x](https://example.com)")).toContain('rel="noopener noreferrer nofollow"');
  });

  it("renders nothing for empty input", () => {
    expect(render("   ")).toBe("");
  });
});
